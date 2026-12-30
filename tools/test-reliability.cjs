// Faults seen in office use: lost connections, interrupted resets, bad messages and overlapping voice calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
// The bundled browser client cannot send headers, so the login cookie is added here.
let socketCookie = '';
const NativeWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url) { super(url, { headers: { Cookie: socketCookie } }); }
};
const { io } = require(path.join(path.dirname(require.resolve('socket.io')), '../client-dist/socket.io.js'));
const root = path.resolve(__dirname, '..');
const mysqlTestPassword = process.env.PSA_TEST_MYSQL_PASSWORD;
const DAY_MS = 24 * 60 * 60 * 1000;
const phDay = time => new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

test('a new call waits for the one being spoken', () => {
    const html = fs.readFileSync(path.join(root, 'public/queue_Status.html'), 'utf8');
    const start = html.indexOf('    const speechQueue = [];');
    const end = html.indexOf('\n    function updateTime()', start);
    assert.ok(start >= 0 && end > start, 'the display has a speech queue');
    const spoken = [];
    let current = null;
    let timeLimit = null;
    let voices = [{ name: 'Test voice' }];
    const notice = { hidden: true };
    const navigator = {};
    const context = {
        navigator,
        document: { getElementById: () => notice },
        console: { warn() {}, error() {} },
        setTimeout: run => { timeLimit = run; return 1; },
        clearTimeout: () => { timeLimit = null; },
        speechSupported: () => true,
        selectTargetDeviceVoice: () => null,
        normalizeTicketKey: label => String(label || '').replace(/^CIVILREG/i, 'CR').toUpperCase(),
        SpeechSynthesisUtterance: function (text) { this.text = text; },
        window: { speechSynthesis: {
            getVoices: () => voices,
            resume() {},
            speak(utterance) { current = utterance; spoken.push(utterance.text); },
            cancel() { const stopped = current; current = null; stopped?.onerror({ error: 'interrupted' }); }
        } }
    };
    vm.runInNewContext(`${html.slice(start, end)}\nObject.assign(globalThis, { speakUtterance, stopTicketVoice });`, context);
    const call = ticketNumber => context.speakUtterance({ phrase: ticketNumber, locale: 'en-US', rate: 1, ticketNumber });
    const finish = () => { const done = current; current = null; done.onend(); };

    ['NID-R-001', 'NID-R-002', 'CR-R-003', 'NID-R-004', 'NID-R-004'].forEach(call);
    assert.deepEqual(spoken, ['NID-R-001'], 'the first call is not cut off');
    context.stopTicketVoice('NID-R-002');
    assert.deepEqual(spoken, ['NID-R-001'], 'finishing a waiting ticket does not touch the current call');
    finish();
    assert.deepEqual(spoken, ['NID-R-001', 'CR-R-003'], 'a finished ticket is not called any more');
    context.stopTicketVoice('CIVILREG-R-003');
    assert.deepEqual(spoken.slice(2), ['NID-R-004'], 'stopping the current call moves on to the next');
    call('NID-R-005');
    timeLimit();
    assert.equal(spoken.at(-1), 'NID-R-005', 'a voice that never reports its end does not block later calls');
    finish();
    assert.equal(spoken.length, 4, 'pressing repeat while a ticket still waits does not call it twice');

    // Chrome can list no voices when it opens the display as it starts, and still speaks.
    voices = [];
    call('CR-R-006');
    assert.equal(spoken.pop(), 'CR-R-006', 'Chrome speaks with an empty voice list');
    finish();
    assert.equal(notice.hidden, true);

    // Brave closes completely when asked to speak on a computer without voices.
    navigator.brave = {};
    call('NID-R-006');
    assert.equal(spoken.length, 4, 'nothing is spoken without a voice');
    assert.equal(notice.hidden, false, 'the display says why it is silent');
    voices = [{ name: 'Test voice' }];
    call('NID-R-007');
    assert.deepEqual(spoken.slice(4), ['NID-R-007'], 'later calls are heard once a voice is there, old ones are not');
    assert.equal(notice.hidden, true);
});

test('a staff window registers again after a lost connection', async () => {
    const source = fs.readFileSync(path.join(root, 'public/controller-auth.js'), 'utf8').replace('export async', 'async');
    const sent = [];
    const listeners = {};
    const context = {
        console,
        io: () => ({ connected: true, on: (name, run) => { listeners[name] = run; }, emit: name => sent.push(name) }),
        fetch: async () => ({ ok: true, json: async () => ({ role: 'controller' }) }),
        localStorage: { getItem: () => '{"email":"staff@test.local"}', removeItem() {} },
        document: { getElementById: () => null },
        window: { location: {} }
    };
    vm.runInNewContext(`${source}\nglobalThis.init = initControllerSession;`, context);
    await context.init({ elementId: 'x', pageLocation: 'National ID - Window 1', dept: 'national', windowKey: 'window1' });
    assert.deepEqual(sent, ['register_active_user', 'register_controller_window']);
    listeners.connect();
    assert.deepEqual(sent.slice(2), ['register_active_user', 'register_controller_window']);
});

test('a staff window names its department on repeat and keeps one refresh timer', () => {
    const source = fs.readFileSync(path.join(root, 'public/js/dashboard-controller.js'), 'utf8').replace(/^import .*$/m, '');
    const repeatFrom = (dept, window) => {
        const listeners = {};
        const clicks = {};
        const sent = [];
        let refreshTimers = 0;
        const element = id => ({ innerText: 'CR-R-001', classList: { toggle() {} }, addEventListener: (name, run) => { clicks[id] = run; } });
        const emit = (name, data) => sent.push([name, data]);
        const context = {
            console, window: {}, initControllerSession() {},
            io: () => ({ on: (name, run) => { listeners[name] = run; }, emit, volatile: { emit } }),
            setInterval: (run, ms) => { if (ms === 2000) refreshTimers++; },
            document: {
                body: { dataset: { dept, window, pageLocation: 'Test' } },
                getElementById: element,
                addEventListener: (name, run) => run()
            }
        };
        vm.runInNewContext(source, context);
        for (let connection = 0; connection < 3; connection++) listeners.connect();
        assert.equal(refreshTimers, 1, 'reconnecting does not add timers');
        clicks['btn-repeat-voice']();
        return sent.at(-1)[1].windowName;
    };
    assert.equal(repeatFrom('civil', 'window1'), 'Civil Registration Window 1');
    assert.equal(repeatFrom('national', 'priorityWindow'), 'National ID Priority Window');
});

test('server keeps working through faults (JSON file)', () => runFaults({ PSA_DB_DRIVER: 'json' }));

test('server keeps working through faults (MySQL)', { skip: mysqlTestPassword === undefined && 'set PSA_TEST_MYSQL_PASSWORD to run' }, async () => {
    const mysql = require('mysql2/promise');
    const user = process.env.PSA_TEST_MYSQL_USER || 'root';
    const database = `psa_test_faults_${process.pid}`;
    const admin = await mysql.createConnection({ host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT) || 3306, user, password: mysqlTestPassword });
    try {
        await runFaults({ PSA_DB_DRIVER: 'mysql', MYSQL_USER: user, MYSQL_PASSWORD: mysqlTestPassword, MYSQL_DATABASE: database });
    } finally {
        await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await admin.end();
    }
});

async function runFaults(databaseEnv) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'psa-faults-'));
    const database = path.join(temporary, 'database.json');
    const nextDayFlag = path.join(temporary, 'next-day');
    const clock = path.join(temporary, 'clock.cjs');
    // The server's clock jumps to the next day once the flag file exists; its midnight timer does not run,
    // as on a PC that slept through midnight.
    fs.writeFileSync(clock, `const fs = require('fs'); const Real = Date;
        const now = () => Real.now() + (fs.existsSync(${JSON.stringify(nextDayFlag)}) ? ${DAY_MS} : 0);
        globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(now()); } static now() { return now(); } };`);
    // Yesterday's reset was interrupted: its log is already in the history but not yet removed from the live logs.
    const yesterday = Date.now() - DAY_MS;
    const oldTicket = { id: 'old', label: 'NID-R-006', department: 'national', isPriority: false };
    const oldLog = { ...oldTicket, _id: 'a'.repeat(24), action: 'ISSUED', iso_timestamp: new Date(yesterday).toISOString() };
    const oldState = { waiting: { national: [oldTicket], civil: [] }, currentServing: {} };
    fs.writeFileSync(database, JSON.stringify({
        ticket_logs: [oldLog, { ...oldLog, _id: 'b'.repeat(24), action: 'COMPLETED', iso_timestamp: new Date(yesterday + 1000).toISOString() }],
        master_history: [{ ...oldLog, archivedAt: new Date().toISOString() }],
        system_state: [{ _id: 'c'.repeat(24), id: 'active_queue', queueStore: oldState, ticketSequences: { national: { regular: 7 } }, ticketSequenceDate: phDay(yesterday) }]
    }));

    let child, base, output;
    const clients = [];
    async function start() {
        output = '';
        child = spawn(process.execPath, ['--require', path.join(__dirname, 'offline-network-guard.cjs'), '--require', clock, 'server.js'], {
            cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, PORT: '0', HOST: '127.0.0.1', LOCAL_DB_PATH: database,
                KIOSK_MEDIA_MANIFEST: path.join(temporary, 'media.json'), KIOSK_MEDIA_DIRECTORY: path.join(temporary, 'media'),
                ANNOUNCEMENTS_FILE: path.join(temporary, 'announcements.json'),
                LOCAL_ADMIN_EMAIL: 'default@test.local', LOCAL_ADMIN_PASSWORD: 'DefaultTest123!',
                SEAT_KEY: '', STATUS_PAGE_URL: '', STATUS_PAGE_KEY: '', ...databaseEnv }
        });
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
        for (let attempt = 0; attempt < 400; attempt++) {
            const match = output.match(/Listening locally on port (\d+)/);
            if (match) { base = `http://127.0.0.1:${match[1]}`; return; }
            if (child.exitCode !== null) throw new Error(output);
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error(`Startup timed out: ${output}`);
    }
    async function stop() {
        clients.splice(0).forEach(client => client.disconnect());
        if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
    }
    const post = (url, body, cookie = '') => fetch(base + url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body)
    });
    const login = (email, password) => post('/api/local-login', { email, password });
    const cookieOf = async (email, password) => (await login(email, password)).headers.get('set-cookie').split(';')[0];
    async function connect(cookie = '') {
        socketCookie = cookie;
        const client = io(base, { transports: ['websocket'], autoConnect: false, forceNew: true });
        clients.push(client);
        await event(client, 'connect', () => client.connect());
        return client;
    }
    function event(client, name, action, accept = () => true) {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`Missing ${name}. ${output.slice(-600)}`)), 4000);
            const listen = data => {
                if (!accept(data)) return;
                clearTimeout(timeout);
                client.off(name, listen);
                resolve(data);
            };
            client.on(name, listen);
            action();
        });
    }
    // Everything a client sent before this has been handled once the answer arrives.
    const queueOf = async client => event(client, 'queue_update', () => client.emit('request_queue_update'));
    const issue = client => event(client, 'ticket_assigned', () => client.emit('issue_ticket', { dept: 'national' }));
    const logsOf = async (query, cookie, field = 'logs') => (await (await fetch(`${base}/api/system-logs/${query}`, { headers: { Cookie: cookie } })).json())[field];

    try {
        // An interrupted reset is finished at the next start.
        await start();
        const adminCookie = await cookieOf('default@test.local', 'DefaultTest123!');
        const kiosk = await connect();
        assert.equal((await issue(kiosk)).label, 'NID-R-001', 'numbers restart after an interrupted reset');
        assert.deepEqual((await queueOf(kiosk)).waitingQueue.national.map(ticket => ticket.label), ['NID-R-001']);
        assert.deepEqual((await logsOf('master_history', adminCookie)).map(log => log.action).sort(), ['COMPLETED', 'ISSUED'], 'each old log is kept once');

        // The admin page asks for the live logs only.
        assert.deepEqual((await logsOf('ticket_logs?liveOnly=true', adminCookie)).map(log => log.label), ['NID-R-001']);
        assert.equal((await logsOf('ticket_logs', adminCookie)).length, 3, 'statistics still get the history');

        // Two people cannot hold one window, whatever other pages they open or close.
        for (const name of ['one', 'two']) {
            await post('/api/set-role', { email: `${name}@test.local`, role: 'controller', localPassword: 'StaffTest123!' }, adminCookie);
        }
        const oneCookie = await cookieOf('one@test.local', 'StaffTest123!');
        const twoCookie = await cookieOf('two@test.local', 'StaffTest123!');
        const lock = { dept: 'national', windowKey: 'window1' };
        const open = client => {
            client.emit('register_active_user', { location: 'National ID - Window 1' });
            client.emit('register_controller_window', lock);
        };
        const one = await connect(oneCookie);
        open(one);
        const otherPage = await connect(oneCookie);
        await event(otherPage, 'active_users_list', () => otherPage.emit('register_active_user', { location: 'Queue Control Menu' }));
        await event(one, 'active_users_list', () => otherPage.disconnect());
        const two = await connect(twoCookie);
        await event(two, 'window_lock_error', () => open(two));
        const reconnected = await connect(oneCookie);
        open(reconnected);
        await event(reconnected, 'active_users_list', () => reconnected.emit('update_user_location', 'National ID - Window 1'));
        await event(reconnected, 'active_users_list', () => one.disconnect());
        await event(two, 'window_lock_error', () => open(two));
        await event(two, 'active_users_list', () => reconnected.disconnect(), users => users.every(user => user.email !== 'one@test.local'));
        let refused = false;
        two.on('window_lock_error', () => { refused = true; });
        two.emit('register_controller_window', lock);
        await event(two, 'active_users_list', () => two.emit('update_user_location', 'National ID - Window 1'));
        assert.equal(refused, false, 'the window is free once its pages are closed');

        // Screens without a login learn which windows are open, not who sits there.
        const shownTo = async client => event(client, 'active_users_list', () => two.emit('update_user_location', 'National ID - Window 1'));
        assert.deepEqual(await shownTo(kiosk), [{ location: 'National ID - Window 1' }]);
        assert.deepEqual((await shownTo(two)).map(user => user.email), ['two@test.local']);
        socketCookie = '';
        const newScreen = io(base, { transports: ['websocket'], autoConnect: false, forceNew: true });
        clients.push(newScreen);
        assert.deepEqual(await event(newScreen, 'active_users_list', () => newScreen.connect()), [{ location: 'National ID - Window 1' }]);
        const secondPage = await connect(twoCookie);
        const locations = (await event(kiosk, 'active_users_list', () => secondPage.emit('register_active_user', { location: 'Queue Control Menu' }))).map(user => user.location);
        assert.deepEqual(locations.sort(), ['National ID - Window 1', 'Queue Control Menu'], 'a second page does not hide the open window');
        await event(kiosk, 'active_users_list', () => secondPage.disconnect());

        // A mistyped email is reported, and capital letters do not matter.
        const roles = async () => (await logsOf('roles', adminCookie, 'roles')).map(account => [account.email, account.role]);
        const before = await roles();
        assert.equal((await post('/api/ban-user', { email: 'typo@test.local' }, adminCookie)).status, 404);
        assert.equal((await post('/api/set-role', { email: 'typo@test.local', role: 'superadmin' }, adminCookie)).status, 404);
        assert.equal((await post('/api/ban-user', {}, adminCookie)).status, 404);
        assert.deepEqual(await roles(), before, 'a typo creates and changes nothing');
        assert.equal((await login(' One@Test.local', 'StaffTest123!')).status, 200);
        assert.equal((await post('/api/set-role', { email: 'ONE@test.local', role: 'admin' }, adminCookie)).status, 200);
        assert.deepEqual((await roles()).filter(([email]) => /one/i.test(email)), [['one@test.local', 'admin']]);
        assert.equal((await (await post('/api/check-user-exists', { email: 'ONE@test.local', employeeId: 'none' }, adminCookie)).json()).exists, true);
        assert.equal((await post('/api/update-user', { oldEmail: 'one@test.local', email: 'TWO@test.local' }, adminCookie)).status, 409);
        const banned = await event(kiosk, 'force_logout_signal', () => post('/api/ban-user', { email: 'One@test.local' }, adminCookie));
        assert.equal(banned, 'one@test.local');
        assert.equal((await login('one@test.local', 'StaffTest123!')).status, 401, 'a banned person cannot log in');
        assert.equal((await fetch(base + '/api/system-logs/ticket_logs', { headers: { Cookie: oneCookie } })).status, 401, 'a ban ends the login');

        // Bad messages are refused and change nothing.
        const { id: ticketId } = (await queueOf(two)).waitingQueue.national[0];
        const windowEvents = ['assign_ticket', 'complete_ticket', 'terminate_ticket', 'requeue_ticket'];
        const ticketEvents = ['manual_requeue_waiting_ticket', 'acknowledge_requeue_ticket', 'manual_terminate_waiting_ticket'];
        for (const name of [...windowEvents, ...ticketEvents, 'register_controller_window']) {
            for (const data of [undefined, null, 'text', {}, { dept: 'unknown', window: 'window1', ticketId }, { dept: '__proto__', window: 'window1', ticketId }]) {
                await event(two, 'ticket_error', () => two.emit(name, data));
            }
        }
        for (const window of ['window9', 'constructor', undefined]) {
            await event(two, 'ticket_error', () => two.emit('assign_ticket', { dept: 'national', window, ticketId }));
        }
        for (const data of [null, undefined, { location: { bad: true } }]) {
            const users = await event(two, 'active_users_list', () => two.emit('register_active_user', data));
            assert.ok(users.every(user => typeof user.location === 'string'));
        }
        assert.equal((await queueOf(two)).waitingQueue.national[0].id, ticketId, 'the ticket is still waiting');
        assert.equal(child.exitCode, null, 'the server is still running');

        // Two customers arrive together on a new day that has not been reset yet.
        fs.writeFileSync(nextDayFlag, '');
        const secondKiosk = await connect();
        const labels = (await Promise.all([issue(kiosk), issue(secondKiosk)])).map(ticket => ticket.label).sort();
        assert.deepEqual(labels, ['NID-R-001', 'NID-R-002']);
        assert.deepEqual((await queueOf(kiosk)).waitingQueue.national.map(ticket => ticket.label), labels, 'nobody is dropped from the queue');
        fs.rmSync(nextDayFlag);

        // A renamed built-in admin does not come back with the default password.
        assert.equal((await post('/api/update-user', { oldEmail: 'default@test.local', email: 'boss@test.local', password: 'RenamedTest123!' }, adminCookie)).status, 200);
        await stop();
        await start();
        assert.equal((await login('default@test.local', 'DefaultTest123!')).status, 401, 'the default login stays gone');
        assert.equal((await login('boss@test.local', 'RenamedTest123!')).status, 200);
    } finally {
        await stop();
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}
