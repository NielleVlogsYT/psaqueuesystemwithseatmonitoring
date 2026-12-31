const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const Stats = require('../public/js/stats-data.js');
const { buildWorkbook } = require('../public/js/stats-export.js');
const ExcelJS = require('../public/vendor/exceljs.min.js');

const at = (day, time) => new Date(`${day}T${time}+08:00`).toISOString();
const log = (action, label, when, extra = {}) => ({ action, label, department: label.startsWith('NID') ? 'national' : 'civil', iso_timestamp: when, ...extra });
const visit = (label, day, times, window = 'window1') => [
    log('ISSUED', label, at(day, times[0])),
    log('ASSIGNED', label, at(day, times[1]), { window }),
    log('COMPLETED', label, at(day, times[2]), { window })
];
const DAY = '2026-12-28'; // a Monday

test('the same label on two days, or twice in one day after a reset, is two tickets', () => {
    const tickets = Stats.buildTickets([
        ...visit('NID-R-001', DAY, ['09:00:00', '09:10:00', '09:15:00']),
        ...visit('NID-R-001', DAY, ['13:00:00', '13:20:00', '13:25:00']),
        ...visit('NID-R-001', '2026-12-29', ['09:00:00', '09:30:00', '09:35:00'])
    ].reverse());
    assert.deepEqual(tickets.map(ticket => ticket.waitMinutes), [10, 20, 30]);
    assert.equal(Stats.summarize(tickets).completed, 3);
    assert.equal(Stats.summarize(tickets).wait, 20);
});

test('results, customer types and requeues are read from the log', () => {
    const tickets = Stats.buildTickets([
        log('ISSUED', 'NID-F-001', at(DAY, '09:00:00')),
        log('ASSIGNED', 'NID-F-001', at(DAY, '09:05:00'), { window: 'window1' }),
        log('PENDING_REQUEUE', 'NID-F-001', at(DAY, '09:06:00'), { window: 'window1' }),
        log('ASSIGNED', 'NID-F-001', at(DAY, '09:12:00'), { window: 'window2' }),
        log('COMPLETED', 'NID-F-001', at(DAY, '09:15:00'), { window: 'window2' }),
        log('ISSUED', 'CR-P-001', at(DAY, '09:01:00')),
        log('AUTO_TERMINATED_AFTER_REQUEUE', 'CR-P-001', at(DAY, '09:30:00')),
        log('ISSUED', 'LCRO-Client-001', at(DAY, '09:02:00')),
        log('TERMINATED', 'LCRO-Client-001', at(DAY, '09:40:00')),
        log('ISSUED', 'CR-R-001', at(DAY, '09:03:00')),
        log('COMPLETED', 'CR-R-099', at(DAY, '09:41:00'))
    ]);
    assert.deepEqual(tickets.map(({ type, result }) => [type, result]),
        [['Follow Up', 'Completed'], ['Priority', 'No-show'], ['LCRO', 'Terminated'], ['Regular', 'Unfinished']]);
    const followUp = tickets[0];
    assert.deepEqual([followUp.waitMinutes, followUp.serviceMinutes, followUp.window, followUp.requeued], [5, 3, 'window2', true]);
});

test('System Logs shows the customer type on every row of a ticket', () => {
    const page = fs.readFileSync(path.join(__dirname, '../public/js/admin-dashboard.js'), 'utf8');
    const start = page.indexOf('const formatLogLine =');
    const context = { Stats };
    vm.runInNewContext(`${page.slice(start, page.indexOf('const getFilteredLogs', start))}\nglobalThis.formatLogLine = formatLogLine;`, context);
    const typeOf = (label, extra) => context.formatLogLine(log('COMPLETED', label, at(DAY, '09:00:00'), extra)).customerType;
    assert.deepEqual(['NID-R-001', 'NID-P-001', 'NID-F-001', 'LCRO-Client-001'].map(label => typeOf(label)), ['Regular', 'Priority', 'Follow Up', 'LCRO']);
    assert.equal(typeOf('NID-R-001', { customerType: 'Regular', isPriority: false }), 'Regular');
    const html = fs.readFileSync(path.join(__dirname, '../public/admin_dashboard.html'), 'utf8');
    assert.match(html, /src="\/js\/stats-data\.js"/, 'the admin page loads the shared rule');
});

test('old records whose call time equals the issue time count as not recorded', () => {
    const [ticket] = Stats.buildTickets(visit('CR-R-001', DAY, ['09:00:00', '09:00:00', '09:15:00']));
    assert.deepEqual([ticket.waitMinutes, ticket.serviceMinutes, ticket.result], [null, null, 'Completed']);
    assert.equal(Stats.summarize([ticket]).wait, null);
});

test('days and hours follow Philippine time', () => {
    const tickets = Stats.buildTickets([
        log('ISSUED', 'CR-R-001', at('2026-12-28', '23:59:00')),
        log('ISSUED', 'CR-R-002', at('2026-12-29', '00:01:00'))
    ]);
    assert.deepEqual(tickets.map(ticket => [ticket.day, ticket.hour]), [['2026-12-28', 23], ['2026-12-29', 0]]);
});

test('periods start on Monday, the 1st and January 1, and never pass today', () => {
    assert.deepEqual(Stats.periodRange('week', '2026-12-30'), { start: '2026-12-28', end: '2026-12-30' });
    assert.deepEqual(Stats.periodRange('week', '2027-01-03'), { start: '2026-12-28', end: '2027-01-03' });
    assert.deepEqual(Stats.periodRange('month', '2026-12-30'), { start: '2026-12-01', end: '2026-12-30' });
    assert.deepEqual(Stats.periodRange('year', '2026-12-30'), { start: '2026-01-01', end: '2026-12-30' });
    assert.deepEqual(Stats.periodRange('custom', '2026-12-30', { start: '2026-12-29', end: '2027-02-01' }), { start: '2026-12-29', end: '2026-12-30' });
    assert.equal(Stats.periodRange('custom', '2026-12-30', { start: '2026-12-29', end: '2026-12-01' }), null);
    assert.equal(Stats.periodRange('custom', '2026-12-30', { start: '', end: '' }), null);
});

test('time groups keep empty weekdays, hide empty weekends and match the period length', () => {
    const tickets = Stats.buildTickets(visit('CR-R-001', DAY, ['09:00:00', '09:05:00', '09:10:00']));
    const week = Stats.groupByTime(tickets, { start: '2026-12-26', end: '2026-12-30' });
    assert.deepEqual(week.groups.map(group => [group.key, group.tickets.length]), [['2026-12-28', 1], ['2026-12-29', 0], ['2026-12-30', 0]]);
    assert.equal(Stats.groupByTime(tickets, { start: DAY, end: DAY }).unit, 'hour');
    const year = Stats.groupByTime(tickets, { start: '2026-01-01', end: '2026-12-30' });
    assert.deepEqual([year.unit, year.groups.length, year.groups.at(-1).tickets.length], ['month', 12, 1]);
    assert.deepEqual(Stats.groupByTime(tickets, { start: '2024-01-01', end: '2026-12-30' }).groups.map(group => group.label), ['2024', '2025', '2026']);
});

test('busy hours are averaged over the days that had tickets', () => {
    const { rows, hours } = Stats.busyHours(Stats.buildTickets([
        log('ISSUED', 'CR-R-001', at('2026-12-21', '09:00:00')), log('ISSUED', 'CR-R-002', at('2026-12-21', '09:30:00')),
        log('ISSUED', 'CR-R-001', at('2026-12-28', '09:00:00'))
    ]));
    assert.deepEqual(rows.map(row => row.day), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.equal(rows[0].values[hours.indexOf(9)], 1.5);
});

async function exportSample(logs, range = { start: DAY, end: '2026-12-30' }) {
    const workbook = buildWorkbook(ExcelJS, {
        tickets: Stats.buildTickets(logs), range, department: '', type: '', images: [], generatedAt: new Date(at('2026-12-30', '10:00:00'))
    });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'psa-export-')), 'report.xlsx');
    fs.writeFileSync(file, Buffer.from(await workbook.xlsx.writeBuffer()));
    const saved = new ExcelJS.Workbook();
    await saved.xlsx.load(fs.readFileSync(file));
    return { saved, file };
}

test('the Excel file has real dates and numbers, filters, frozen headings and print setup', async () => {
    const { saved } = await exportSample([
        ...visit('NID-R-001', DAY, ['09:00:00', '09:10:00', '09:15:00']),
        log('ISSUED', 'CR-P-001', at('2026-12-29', '10:00:00'))
    ]);
    assert.deepEqual(saved.worksheets.map(sheet => sheet.name), ['Summary', 'Daily', 'Types and Windows', 'Tickets', 'Activity Log']);
    const tickets = saved.getWorksheet('Tickets');
    assert.equal(tickets.getCell('A5').value.toISOString(), '2026-12-28T00:00:00.000Z');
    assert.equal(tickets.getCell('F5').value.toISOString(), '2026-12-28T09:00:00.000Z', 'shown as Philippine time');
    assert.equal(tickets.getCell('I5').value, 10);
    assert.equal(tickets.getCell('L6').value, 'Unfinished');
    assert.ok(tickets.autoFilter);
    for (const sheet of saved.worksheets) assert.equal(sheet.pageSetup.paperSize, 9);
    assert.equal(tickets.views[0].state, 'frozen');
    const daily = saved.getWorksheet('Daily');
    const total = daily.lastRow.getCell(9).value;
    assert.match(total.formula, /^SUM\(/);
    assert.equal(total.result, 2);
});

test('an empty period still gives a file that opens', async () => {
    const { saved } = await exportSample([]);
    assert.equal(saved.worksheets.length, 5);
    assert.equal(saved.getWorksheet('Tickets').getCell('A5').value, 'No tickets in this period');
});

test('the restore tool reads the Activity Log of an exported file', async () => {
    const { file, saved } = await exportSample([
        ...visit('NID-R-001', DAY, ['09:00:00', '09:10:00', '09:15:00']).map(entry => entry.action === 'ISSUED' ? entry : { ...entry, staff: 'staff@test.local' }),
        ...visit('LCRO-Client-001', '2026-12-29', ['09:00:00', '09:20:00', '09:25:00'], 'priorityWindow')
    ]);
    const database = path.join(path.dirname(file), 'restored.json');
    const restore = from => spawnSync(process.execPath, [path.join(__dirname, '../tools/import-dashboard-xls.cjs'), from],
        { env: { ...process.env, PSA_DB_DRIVER: 'json', LOCAL_DB_PATH: database }, encoding: 'utf8' });
    const run = restore(file);
    assert.equal(run.status, 0, run.stderr);
    const store = JSON.parse(fs.readFileSync(database, 'utf8'));
    const restored = Stats.buildTickets([...(store.master_history || []), ...(store.ticket_logs || [])]);
    assert.deepEqual(restored.map(({ label, department, type, window, waitMinutes, result }) => [label, department, type, window, waitMinutes, result]), [
        ['NID-R-001', 'national', 'Regular', 'window1', 10, 'Completed'],
        ['LCRO-Client-001', 'civil', 'LCRO', 'priorityWindow', 20, 'Completed']
    ]);
    assert.equal(store.master_history.find(entry => entry.action === 'ISSUED').status, 'WAITING');
    assert.deepEqual(store.master_history.map(entry => entry.staff),
        [undefined, 'staff@test.local', 'staff@test.local', undefined, undefined, undefined]);

    // Files made before the Staff column still restore, with the record ids they always had.
    saved.getWorksheet('Activity Log').spliceColumns(7, 1);
    const oldFile = path.join(path.dirname(file), 'old.xlsx');
    fs.writeFileSync(oldFile, Buffer.from(await saved.xlsx.writeBuffer()));
    const oldRun = restore(oldFile);
    assert.equal(oldRun.status, 0, oldRun.stderr);
    const [first] = JSON.parse(fs.readFileSync(database, 'utf8')).master_history.filter(entry => entry.importSource === 'old.xlsx');
    const oldRow = [new Date('2026-12-28T09:00:00Z'), 'national', 'NID-R-001', 'Regular', 'ISSUED', ''];
    assert.equal(first._id, crypto.createHash('sha1').update(`old.xlsx|0|${oldRow.join('|')}`).digest('hex').slice(0, 24));
});
