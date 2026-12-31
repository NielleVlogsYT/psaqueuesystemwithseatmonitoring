const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

// The MySQL login lives in the git-ignored .env file; real environment variables win over it.
try {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

const {
    matchesFilter,
    sortDocuments,
    applyUpdate,
    cloneDocument,
    createLocalId,
    isOperatorObject
} = require('./local-database');

// Each collection is stored as its own table: one row per document, with the
// document kept as JSON so the server's Mongo-style queries behave exactly as
// they did with the JSON file. `ts_ms` mirrors iso_timestamp so date-range
// queries on large log tables use an index instead of scanning every row.
const META_TABLE = '_psa_meta';
const INSERT_CHUNK_SIZE = 500;
const RANGE_OPERATORS = { $gte: '>=', $gt: '>', $lte: '<=', $lt: '<' };

async function createMysqlDatabase(config = {}, options = {}) {
    const database = config.database || 'psa_queuing';
    assertIdentifier(database, 'database name');

    const connection = {
        host: config.host || '127.0.0.1',
        port: Number(config.port) || 3306,
        user: config.user || 'root',
        password: config.password || ''
    };

    const bootstrap = await mysql.createConnection(connection);
    try {
        await bootstrap.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4`);
    } finally {
        await bootstrap.end();
    }

    const pool = mysql.createPool({ ...connection, database, connectionLimit: 10, supportBigNumbers: true });
    await pool.query(
        `CREATE TABLE IF NOT EXISTS \`${META_TABLE}\` (
            name VARCHAR(64) NOT NULL PRIMARY KEY,
            value TEXT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    );

    const [tableRows] = await pool.query(
        'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
        [database]
    );
    const existingTables = new Set(tableRows.map((row) => row.name));
    const tableCreation = new Map();

    const ensureTable = (name) => {
        if (existingTables.has(name)) return Promise.resolve();
        if (!tableCreation.has(name)) {
            tableCreation.set(name, pool.query(
                `CREATE TABLE IF NOT EXISTS \`${name}\` (
                    seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
                    ts_ms BIGINT NULL,
                    doc JSON NOT NULL,
                    UNIQUE KEY uq_id (id),
                    KEY idx_ts_ms (ts_ms)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
            ).then(() => { existingTables.add(name); }));
        }
        return tableCreation.get(name);
    };

    // Run every operation in call order, so a read always sees earlier writes
    // and queue-state saves land in the order the server made them.
    let tail = Promise.resolve();
    const serialize = (task) => {
        const result = tail.then(task);
        tail = result.catch(() => {});
        return result;
    };

    if (options.importFrom) {
        await importJsonFile(pool, options.importFrom, ensureTable);
    }

    return {
        pool,
        database,
        collection(name) {
            assertIdentifier(name, 'collection name');
            if (name === META_TABLE) throw new Error(`Invalid collection name: ${name}`);
            return createCollection(name, { pool, ensureTable, existingTables, serialize });
        },
        close() {
            return pool.end();
        }
    };
}

function createCollection(table, { pool, ensureTable, existingTables, serialize }) {
    const readMatches = async (executor, filter, lock = false) => {
        if (!existingTables.has(table)) return [];
        const { where, params } = buildWhere(filter);
        const [rows] = await executor.query(
            `SELECT seq, doc FROM \`${table}\`${where} ORDER BY seq${lock ? ' FOR UPDATE' : ''}`,
            params
        );
        return rows.filter((row) => matchesFilter(row.doc, filter));
    };

    const inTransaction = async (work) => {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const result = await work(connection);
            await connection.commit();
            return result;
        } catch (err) {
            await connection.rollback().catch(() => {});
            throw err;
        } finally {
            connection.release();
        }
    };

    return {
        find(filter = {}) {
            const snapshot = cloneDocument(filter);
            const matchFilter = restoreDates(filter, snapshot);
            let sortSpec = null;
            return {
                sort(spec = {}) {
                    sortSpec = spec;
                    return this;
                },
                toArray() {
                    return serialize(async () => {
                        const docs = (await readMatches(pool, matchFilter)).map((row) => row.doc);
                        return sortSpec ? sortDocuments(docs, sortSpec) : docs;
                    });
                }
            };
        },

        findOne(filter = {}) {
            const matchFilter = restoreDates(filter, cloneDocument(filter));
            return serialize(async () => {
                const [first] = await readMatches(pool, matchFilter);
                return first ? first.doc : null;
            });
        },

        insertOne(document) {
            const entry = prepareDocument(document);
            return serialize(async () => {
                await ensureTable(table);
                await insertRows(pool, table, [entry]);
                return { acknowledged: true, insertedId: entry._id };
            });
        },

        insertMany(documents) {
            const entries = documents.map(prepareDocument);
            return serialize(async () => {
                await ensureTable(table);
                await inTransaction((connection) => insertRows(connection, table, entries));
                const insertedIds = {};
                entries.forEach((entry, index) => { insertedIds[index] = entry._id; });
                return { acknowledged: true, insertedCount: entries.length, insertedIds };
            });
        },

        updateOne(filter = {}, update = {}, options = {}) {
            // Snapshot now: callers pass live objects (e.g. the queue store)
            // that may change before this queued write runs.
            const matchFilter = restoreDates(filter, cloneDocument(filter));
            const changes = cloneDocument(update);
            return serialize(async () => {
                await ensureTable(table);
                return inTransaction(async (connection) => {
                    const [match] = await readMatches(connection, matchFilter, true);
                    if (match) {
                        applyUpdate(match.doc, changes, false);
                        await connection.query(
                            `UPDATE \`${table}\` SET id = ?, ts_ms = ?, doc = ? WHERE seq = ?`,
                            [String(match.doc._id ?? createLocalId()), timestampOf(match.doc), JSON.stringify(match.doc), match.seq]
                        );
                        return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedId: null };
                    }

                    if (options.upsert) {
                        const entry = {};
                        for (const [key, value] of Object.entries(matchFilter)) {
                            if (!key.startsWith('$') && !isOperatorObject(value)) entry[key] = cloneDocument(value);
                        }
                        applyUpdate(entry, changes, true);
                        if (!entry._id) entry._id = createLocalId();
                        await insertRows(connection, table, [entry]);
                        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: entry._id };
                    }

                    return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: null };
                });
            });
        },

        deleteOne(filter = {}) {
            const matchFilter = restoreDates(filter, cloneDocument(filter));
            return serialize(async () => {
                if (!existingTables.has(table)) return { acknowledged: true, deletedCount: 0 };
                return inTransaction(async (connection) => {
                    const [match] = await readMatches(connection, matchFilter, true);
                    if (!match) return { acknowledged: true, deletedCount: 0 };
                    await connection.query(`DELETE FROM \`${table}\` WHERE seq = ?`, [match.seq]);
                    return { acknowledged: true, deletedCount: 1 };
                });
            });
        },

        deleteMany(filter = {}) {
            const matchFilter = restoreDates(filter, cloneDocument(filter));
            return serialize(async () => {
                if (!existingTables.has(table)) return { acknowledged: true, deletedCount: 0 };
                return inTransaction(async (connection) => {
                    const matches = await readMatches(connection, matchFilter, true);
                    for (let start = 0; start < matches.length; start += INSERT_CHUNK_SIZE) {
                        const seqs = matches.slice(start, start + INSERT_CHUNK_SIZE).map((row) => row.seq);
                        await connection.query(`DELETE FROM \`${table}\` WHERE seq IN (?)`, [seqs]);
                    }
                    return { acknowledged: true, deletedCount: matches.length };
                });
            });
        }
    };
}

// Narrows the rows MySQL returns. It only ever returns a superset of the
// matches; matchesFilter() still makes the final decision on every row.
function buildWhere(filter) {
    const clauses = [];
    const params = [];

    for (const [field, condition] of Object.entries(filter || {})) {
        if (field === '_id' && !isOperatorObject(condition) && condition !== undefined && condition !== null) {
            const id = typeof condition?.toHexString === 'function' ? condition.toHexString() : condition;
            if (typeof id === 'string' || typeof id === 'number') {
                clauses.push('id = ?');
                params.push(String(id));
            }
        }

        if (field === 'iso_timestamp' && isOperatorObject(condition)) {
            for (const [operator, expected] of Object.entries(condition)) {
                if (!RANGE_OPERATORS[operator] || !(expected instanceof Date) || Number.isNaN(expected.getTime())) continue;
                clauses.push(`(ts_ms ${RANGE_OPERATORS[operator]} ? OR ts_ms IS NULL)`);
                params.push(expected.getTime());
            }
        }
    }

    return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

function prepareDocument(document) {
    const entry = cloneDocument(document);
    if (!entry._id) entry._id = createLocalId();
    return entry;
}

async function insertRows(executor, table, entries) {
    for (let start = 0; start < entries.length; start += INSERT_CHUNK_SIZE) {
        const rows = entries.slice(start, start + INSERT_CHUNK_SIZE)
            .map((entry) => [String(entry._id), timestampOf(entry), JSON.stringify(entry)]);
        await executor.query(`INSERT INTO \`${table}\` (id, ts_ms, doc) VALUES ?`, [rows]);
    }
}

function timestampOf(doc) {
    const value = doc?.iso_timestamp;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? null : time;
}

// cloneDocument() turns Date objects into strings; put the originals back so
// range comparisons still see Dates, matching the JSON-file database.
function restoreDates(original, cloned) {
    if (original instanceof Date) return new Date(original.getTime());
    if (original && typeof original === 'object' && typeof original.toHexString === 'function') return original.toHexString();
    if (!original || typeof original !== 'object' || !cloned || typeof cloned !== 'object') return cloned;
    for (const key of Object.keys(cloned)) cloned[key] = restoreDates(original[key], cloned[key]);
    return cloned;
}

async function importJsonFile(pool, filePath, ensureTable) {
    const absolutePath = path.resolve(filePath);
    const [done] = await pool.query(`SELECT value FROM \`${META_TABLE}\` WHERE name = 'json_import'`);
    if (done.length > 0 || !fs.existsSync(absolutePath)) return;

    let store;
    try {
        store = JSON.parse(fs.readFileSync(absolutePath, 'utf8')) || {};
    } catch (err) {
        throw new Error(`Cannot import ${absolutePath} into MySQL. Restore a valid backup before starting. ${err.message}`);
    }

    const collections = Object.entries(store).filter(([name, docs]) => Array.isArray(docs) && /^[A-Za-z0-9_]{1,64}$/.test(name) && name !== META_TABLE);
    for (const [name] of collections) await ensureTable(name);

    const connection = await pool.getConnection();
    try {
        for (const [name] of collections) {
            const [[{ total }]] = await connection.query(`SELECT COUNT(*) AS total FROM \`${name}\``);
            if (Number(total) > 0) {
                await connection.query(
                    `INSERT INTO \`${META_TABLE}\` (name, value) VALUES ('json_import', ?)`,
                    [`skipped ${new Date().toISOString()}: MySQL already had data`]
                );
                console.warn(`⚠️ MySQL already contains data; ${absolutePath} was not imported.`);
                return;
            }
        }

        await connection.beginTransaction();
        let imported = 0;
        for (const [name, docs] of collections) {
            await insertRows(connection, name, docs.map(prepareDocument));
            imported += docs.length;
        }
        await connection.query(
            `INSERT INTO \`${META_TABLE}\` (name, value) VALUES ('json_import', ?)`,
            [`imported ${imported} records from ${absolutePath} at ${new Date().toISOString()}`]
        );
        await connection.commit();
        console.log(`📦 Imported ${imported} records from ${absolutePath} into MySQL.`);
    } catch (err) {
        await connection.rollback().catch(() => {});
        throw err;
    } finally {
        connection.release();
    }
}

function assertIdentifier(name, label) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(name)) {
        throw new Error(`Invalid ${label}: ${name}`);
    }
}

module.exports = { createMysqlDatabase };
