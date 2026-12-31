const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalDatabase } = require('../server/local-database');
const { createBackup, lastBackupTime } = require('../server/backup');
const mysqlTestPassword = process.env.PSA_TEST_MYSQL_PASSWORD;

async function withSample(run) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'psa-backup-'));
    try {
        const at = (...parts) => path.join(temporary, ...parts);
        const db = createLocalDatabase(at('live.json'));
        await db.collection('employee_accounts').insertOne({ email: 'staff@test.local', passwordHash: 'salt:hash' });
        await db.collection('ticket_logs').insertOne({ label: 'NID-R-002', iso_timestamp: new Date() });
        await db.collection('master_history').insertOne({ label: 'NID-R-001', iso_timestamp: new Date() });
        await db.collection('system_state').insertOne({ id: 'active_queue', ticketSequences: { national: { regular: 3 } } });
        fs.mkdirSync(at('media'));
        fs.writeFileSync(at('media', 'a.png'), 'picture');
        fs.writeFileSync(at('announcements.json'), '["Hello"]');
        fs.mkdirSync(at('usb'));
        const backup = (day, extra) => createBackup({ db, day, folder: at('usb'), mediaDirectory: at('media'),
            files: { 'announcements.json': at('announcements.json'), 'kiosk-media.json': at('not-made-yet.json') }, ...extra });
        await run({ at, db, backup });
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

const NAMES = ['employee_accounts', 'ticket_logs', 'master_history', 'system_state'];
const contents = async db => Object.fromEntries(await Promise.all(NAMES.map(async name => [name, await db.collection(name).find({}).toArray()])));

test('a backup opens as a working database with every record', () => withSample(async ({ at, db, backup }) => {
    assert.equal(await lastBackupTime(at('usb')), null);
    await backup('2026-12-30');
    assert.deepEqual(await contents(createLocalDatabase(at('usb', '2026-12-30', 'database.json'))), await contents(db));
    assert.equal(fs.readFileSync(at('usb', '2026-12-30', 'announcements.json'), 'utf8'), '["Hello"]');
    assert.equal(fs.readFileSync(at('usb', 'kiosk-media-files', 'a.png'), 'utf8'), 'picture');
    assert.ok(Date.now() - await lastBackupTime(at('usb')) < 60000);

    // A second one on the same day replaces it, and a picture cut short last time is copied again.
    await db.collection('ticket_logs').insertOne({ label: 'NID-R-003' });
    fs.writeFileSync(at('usb', 'kiosk-media-files', 'a.png'), 'pic');
    await backup('2026-12-30');
    assert.equal((await contents(createLocalDatabase(at('usb', '2026-12-30', 'database.json')))).ticket_logs.length, 2);
    assert.equal(fs.readFileSync(at('usb', 'kiosk-media-files', 'a.png'), 'utf8'), 'picture');
    assert.deepEqual(fs.readdirSync(at('usb')).sort(), ['2026-12-30', 'kiosk-media-files']);
}));

test('only the newest 30 days are kept, and other files on the drive are left alone', () => withSample(async ({ at, backup }) => {
    const old = Array.from({ length: 31 }, (_, index) => `2026-11-${String(index + 1).padStart(2, '0')}`).slice(0, 30);
    for (const day of old) fs.mkdirSync(at('usb', day));
    fs.mkdirSync(at('usb', 'My photos'));
    await backup('2026-12-30');
    assert.deepEqual(fs.readdirSync(at('usb')).sort(), [...old.slice(1), '2026-12-30', 'My photos', 'kiosk-media-files'].sort());
}));

test('a failed backup is reported and keeps the previous one', () => withSample(async ({ at, backup }) => {
    await backup('2026-12-30');
    const before = fs.readFileSync(at('usb', '2026-12-30', 'database.json'), 'utf8');
    const broken = { collection: () => ({ find: () => ({ toArray: async () => { throw new Error('database stopped'); } }) }) };
    await assert.rejects(backup('2026-12-30', { db: broken }), /database stopped/);
    assert.equal(fs.readFileSync(at('usb', '2026-12-30', 'database.json'), 'utf8'), before);
    await assert.rejects(backup('2026-12-31', { folder: at('unplugged') }), /Is the drive connected/);
    assert.equal(fs.existsSync(at('unplugged')), false, 'nothing is written in place of a missing drive');
}));

test('a backup restores into an empty MySQL database', { skip: mysqlTestPassword === undefined && 'set PSA_TEST_MYSQL_PASSWORD to run' }, () => withSample(async ({ at, db, backup }) => {
    const { createMysqlDatabase } = require('../server/mysql-database');
    const database = `psa_test_backup_${process.pid}`;
    await backup('2026-12-30');
    const restored = await createMysqlDatabase({ host: process.env.MYSQL_HOST, port: process.env.MYSQL_PORT, user: process.env.PSA_TEST_MYSQL_USER || 'root',
        password: mysqlTestPassword, database }, { importFrom: at('usb', '2026-12-30', 'database.json') });
    try {
        assert.deepEqual(await contents(restored), await contents(db));
    } finally {
        await restored.pool.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await restored.close();
    }
}));
