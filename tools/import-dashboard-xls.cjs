// Imports a stats-dashboard Excel export back into the database the server uses:
// the "Activity Log" sheet of a PSA_Queue_Report .xlsx, or the "Transaction Logs"
// sheet of an older PSA_Dashboard_Data .xls. A report made with a department or
// customer type filter only holds those tickets.
//
//   node tools/import-dashboard-xls.cjs <file.xlsx or file.xls> [--dry-run]
//
// Uses the same settings as server.js (PSA_DB_DRIVER, MYSQL_*, LOCAL_DB_PATH).
// Stop the server first. Running the same file twice does not duplicate rows.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createLocalDatabase } = require('../server/local-database');
const { createMysqlDatabase } = require('../server/mysql-database');
const ExcelJS = require('../public/vendor/exceljs.min.js');
const { DEPARTMENTS, WINDOWS } = require('../public/js/stats-data.js');

const PH_SG_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
const EXPECTED_HEADER = ['Timestamp', 'Department', 'Ticket ID', 'Category', 'Status / Action', 'Window / Counter'];
const STAFF_COLUMN = 7; // only in reports made after 2026-12-30
const NO_WINDOW = 'Processing Desk Standby';
// The export prints `status || action`, so issued tickets appear as WAITING
// and assigned tickets as SERVING.
const STATUS_TO_ACTION = { WAITING: 'ISSUED', SERVING: 'ASSIGNED' };
const DEFAULT_REASONS = {
    AUTO_TERMINATED_AFTER_REQUEUE: '10 minute requeue timeout',
    MANUALLY_REQUEUED: 'Staff requeue',
    REQUEUED: 'Requeue acknowledged by staff'
};

async function main() {
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');
    const file = args.find((arg) => !arg.startsWith('--'));
    if (!file) {
        console.error('Usage: node tools/import-dashboard-xls.cjs <PSA_Queue_Report.xlsx> [--dry-run]');
        process.exit(1);
    }

    const source = path.basename(file);
    // Stored oldest-first like the live system does.
    const rows = /\.xlsx$/i.test(file) ? await readReport(file) : readOldExport(file);

    const today = getTodayString();
    const entries = rows.map((row, index) => toLogEntry(row, index, source));
    const live = entries.filter((entry) => entry.day === today);
    const archived = entries.filter((entry) => entry.day !== today);
    for (const entry of archived) entry.doc.archivedAt = getNextPhSgMidnight(entry.day);

    const actions = {};
    for (const entry of entries) actions[entry.doc.action] = (actions[entry.doc.action] || 0) + 1;
    console.log(`${source}: ${entries.length} rows, ${entries[0]?.day} to ${entries[entries.length - 1]?.day}`);
    console.log(`  master_history (before ${today}): ${archived.length}`);
    console.log(`  ticket_logs (today): ${live.length}`);
    console.log(`  actions: ${Object.entries(actions).map(([action, count]) => `${action} ${count}`).join(', ')}`);
    if (dryRun) return;

    const db = await openDatabase();
    try {
        await insertNew(db, 'master_history', archived.map((entry) => entry.doc), source);
        await insertNew(db, 'ticket_logs', live.map((entry) => entry.doc), source);
        if (live.length > 0) await continueTodaysSequences(db, live.map((entry) => entry.doc), today);
    } finally {
        await db.close?.();
    }
}

function toLogEntry(row, index, source) {
    const [readable, department, label, , statusOrAction, windowName, staff] = row.map((cell) => String(cell ?? '').trim());
    const date = row[0] instanceof Date ? new Date(row[0].getTime() - PH_SG_UTC_OFFSET_MS) : parsePhSgTimestamp(readable);
    if (!date) throw new Error(`Row ${index + 2}: cannot read timestamp "${readable}"`);

    const action = STATUS_TO_ACTION[statusOrAction] || statusOrAction;
    const doc = {
        _id: crypto.createHash('sha1').update(`${source}|${index}|${row.join('|')}`).digest('hex').slice(0, 24),
        timestamp_readable: date.toLocaleString('en-PH', { timeZone: 'Asia/Manila' }),
        iso_timestamp: date,
        label,
        department
    };

    if (action === 'ISSUED' || action === 'ASSIGNED') {
        // The label encodes the ticket type the same way the kiosk builds it.
        const isLcro = /^LCRO-/.test(label);
        const isUpdating = /^[A-Z]+-F-\d+$/.test(label);
        const isPriority = /^[A-Z]+-P-\d+$/.test(label);
        Object.assign(doc, {
            id: `${date.getTime()}${String(index % 1000).padStart(3, '0')}`,
            isPriority,
            isUpdating,
            isLcro,
            customerType: isUpdating ? 'Follow Up' : (isLcro ? 'LCRO' : (isPriority ? 'Priority' : 'Regular')),
            status: action === 'ISSUED' ? 'WAITING' : 'SERVING',
            issuedTime: date
        });
    }

    if (windowName && windowName !== NO_WINDOW) doc.window = windowName;
    if (staff) doc.staff = staff;
    doc.action = action;
    if (DEFAULT_REASONS[action]) doc.reason = DEFAULT_REASONS[action];
    if (action === 'TERMINATED' && !doc.window) doc.reason = 'Manual termination by staff';
    doc.importSource = source;

    return { day: toPhSgDay(date), doc };
}

async function insertNew(db, collectionName, docs, source) {
    if (docs.length === 0) return;
    const collection = db.collection(collectionName);
    const existing = new Set((await collection.find({ importSource: source }).toArray()).map((doc) => doc._id));
    const fresh = docs.filter((doc) => !existing.has(doc._id));
    if (fresh.length > 0) await collection.insertMany(fresh);
    console.log(`✅ ${collectionName}: inserted ${fresh.length}, already present ${docs.length - fresh.length}`);
}

// Keeps today's kiosk numbering going after the imported tickets instead of
// restarting at 001 and reusing labels that are already in today's logs.
async function continueTodaysSequences(db, docs, today) {
    const state = await db.collection('system_state').findOne({ id: 'active_queue' });
    const sameDay = state?.ticketSequenceDate === today;
    const sequences = sameDay && state.ticketSequences ? state.ticketSequences : {
        national: { regular: 1, priority: 1, updating: 1 },
        civil: { regular: 1, priority: 1, lcro: 1 }
    };

    for (const doc of docs) {
        if (doc.action !== 'ISSUED' || !sequences[doc.department]) continue;
        const key = doc.isUpdating ? 'updating' : (doc.isLcro ? 'lcro' : (doc.isPriority ? 'priority' : 'regular'));
        const number = Number(/(\d+)$/.exec(doc.label)?.[1]);
        if (number && typeof sequences[doc.department][key] === 'number' && sequences[doc.department][key] <= number) {
            sequences[doc.department][key] = number + 1;
        }
    }

    const changes = { ticketSequences: sequences, ticketSequenceDate: today, lastUpdated: new Date() };
    if (!sameDay) {
        changes.queueStore = {
            waiting: { national: [], civil: [] },
            currentServing: {
                national: { window1: null, window2: null, window3: null, priorityWindow: null },
                civil: { window1: null, window2: null, priorityWindow: null }
            }
        };
    }
    await db.collection('system_state').updateOne({ id: 'active_queue' }, { $set: changes }, { upsert: true });
    console.log(`✅ Today's ticket numbering continues from: ${JSON.stringify(sequences)}`);
}

function openDatabase() {
    const localDbPath = process.env.LOCAL_DB_PATH || path.join(__dirname, '..', 'data', 'psa-queuing-local.json');
    if ((process.env.PSA_DB_DRIVER || 'mysql').toLowerCase() === 'json') {
        console.log(`Database: ${localDbPath}`);
        return createLocalDatabase(localDbPath);
    }
    const config = {
        host: process.env.MYSQL_HOST || '127.0.0.1',
        port: process.env.MYSQL_PORT || 3306,
        user: process.env.MYSQL_USER || 'root',
        password: process.env.MYSQL_PASSWORD || '',
        database: process.env.MYSQL_DATABASE || 'psa_queuing'
    };
    console.log(`Database: MySQL ${config.user}@${config.host}:${config.port}/${config.database}`);
    // Same first-start import as the server, so accounts in the JSON file are not skipped.
    return createMysqlDatabase(config, { importFrom: localDbPath });
}

const keyOf = (names, text) => Object.keys(names).find((key) => names[key] === text) || text;

async function readReport(file) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(fs.readFileSync(file));
    const sheet = workbook.getWorksheet('Activity Log');
    if (!sheet) throw new Error('Worksheet "Activity Log" not found');
    const rows = [];
    sheet.eachRow((row) => rows.push(Array.from({ length: STAFF_COLUMN }, (_, index) => row.getCell(index + 1).value ?? '')));
    const headerIndex = rows.findIndex((row) => EXPECTED_HEADER.every((name, index) => row[index] === name));
    if (headerIndex === -1) throw new Error('Unexpected columns in "Activity Log"');
    // Record ids are made from the row, so older files must keep six columns or a second restore would duplicate them.
    const hasStaff = rows[headerIndex][STAFF_COLUMN - 1] === 'Staff';
    return rows.slice(headerIndex + 1).filter((row) => row[2])
        .map(([time, department, label, type, action, window, staff]) => [time, keyOf(DEPARTMENTS, department), label, type, action, keyOf(WINDOWS, window), ...(hasStaff ? [staff] : [])]);
}

function readOldExport(file) {
    const rows = readWorksheet(fs.readFileSync(file, 'utf8'), 'Transaction Logs');
    const header = rows.shift() || [];
    if (EXPECTED_HEADER.some((name, index) => header[index] !== name)) {
        throw new Error(`Unexpected columns in "Transaction Logs": ${header.join(' | ')}`);
    }
    return rows.reverse(); // the old export is newest-first
}

// Minimal reader for Excel 2003 XML ("SpreadsheetML"), which is what the dashboard exported before 2026-12-30.
function readWorksheet(xml, name) {
    const sheets = [...xml.matchAll(/<(?:ss:)?Worksheet\b[^>]*?(?:ss:)?Name="([^"]*)"[^>]*>([\s\S]*?)<\/(?:ss:)?Worksheet>/g)];
    const sheet = sheets.find((match) => decodeXml(match[1]) === name);
    if (!sheet) throw new Error(`Worksheet "${name}" not found. Sheets: ${sheets.map((match) => decodeXml(match[1])).join(', ') || 'none'}`);

    const rows = [];
    for (const rowMatch of sheet[2].matchAll(/<(?:ss:)?Row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:ss:)?Row>)/g)) {
        const cells = [];
        for (const cellMatch of (rowMatch[1] || '').matchAll(/<(?:ss:)?Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:ss:)?Cell>)/g)) {
            const index = /(?:ss:)?Index="(\d+)"/.exec(cellMatch[1]);
            if (index) while (cells.length < Number(index[1]) - 1) cells.push('');
            const data = /<(?:ss:)?Data\b[^>]*>([\s\S]*?)<\/(?:ss:)?Data>/.exec(cellMatch[2] || '');
            cells.push(data ? decodeXml(data[1].replace(/<[^>]+>/g, '')) : '');
        }
        rows.push(cells);
    }
    return rows;
}

function decodeXml(text) {
    return text
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

// "10/26/2026, 4:38:19 PM" in Philippine time (as written by the server's en-PH locale).
function parsePhSgTimestamp(text) {
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i.exec(text);
    if (!match) return null;
    const [, month, day, year, rawHour, minute, second = '0', meridiem] = match;
    const hour = (Number(rawHour) % 12) + (meridiem.toUpperCase() === 'PM' ? 12 : 0);
    return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), hour, Number(minute), Number(second)) - PH_SG_UTC_OFFSET_MS);
}

function toPhSgDay(date) {
    return new Date(date.getTime() + PH_SG_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

function getTodayString() {
    return toPhSgDay(new Date());
}

function getNextPhSgMidnight(day) {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, date + 1) - PH_SG_UTC_OFFSET_MS);
}

main().catch((err) => {
    console.error(`❌ Import failed: ${err.message}`);
    process.exit(1);
});
