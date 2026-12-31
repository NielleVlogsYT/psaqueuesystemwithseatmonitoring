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
    const source = fs.readFileSync(path.join(root, 'public/js/controller-auth.js'), 'utf8').replace('export async', 'async');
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

test('Call Next is offered only when the window is free and someone is here', () => {
    const source = fs.readFileSync(path.join(root, 'public/js/dashboard-controller.js'), 'utf8').replace(/^import .*$/m, '');
    const listeners = {}, elements = {}, sent = [];
    const element = id => elements[id] ??= { classList: { toggle() {} }, addEventListener: (name, run) => { elements[id].click = run; } };
    vm.runInNewContext(source, {
        console, window: {}, initControllerSession() {}, setInterval() {}, Date,
        io: () => ({ on: (name, run) => { listeners[name] = run; }, emit: (name, data) => sent.push([name, data.dept, data.window]) }),
        document: { body: { dataset: { dept: 'civil', window: 'window2', pageLocation: 'Test' } }, getElementById: element, addEventListener: (name, run) => run() }
    });
    const disabledWith = (current, waiting) => {
        listeners.queue_update({ currentServing: { civil: { window2: current } }, waitingQueue: { civil: waiting } });
        return elements['btn-call-next'].disabled;
    };
    const here = { id: '1', label: 'CR-R-001' };
    assert.equal(disabledWith(null, []), true);
    assert.equal(disabledWith(null, [{ ...here, requeueTime: Date.now() }]), true);
    assert.equal(disabledWith({ id: '2', label: 'CR-R-002' }, [here]), true);
    assert.equal(disabledWith(null, [here]), false);
    elements['btn-call-next'].click();
    assert.deepEqual(sent, [['call_next', 'civil', 'window2']]);
    for (const file of ['CR_REG', 'NID_P', 'NID_W1', 'NID_W2']) {
        assert.match(fs.readFileSync(path.join(root, `public/controller/${file}.html`), 'utf8'), /id="btn-call-next"/, file);
    }
});

test('removing a missed ticket asks first, and leaving a window is not a logout', async () => {
    const source = fs.readFileSync(path.join(root, 'public/js/dashboard-controller.js'), 'utf8').replace(/^import .*$/m, '');
    const listeners = {}, elements = {}, sent = [], requests = [];
    const element = id => elements[id] ??= { style: {}, classList: { toggle() {}, add() {}, remove() {} }, contains: () => true, addEventListener: (name, run) => { elements[id].click = run; } };
    const window = { location: {} };
    vm.runInNewContext(source, {
        console, window, initControllerSession() {}, setInterval() {}, Date, fetch: async url => { requests.push(url); },
        io: () => ({ on: (name, run) => { listeners[name] = run; }, emit: (name, data) => sent.push([name, data.ticketId]) }),
        document: { body: { dataset: { dept: 'national', window: 'window1', pageLocation: 'Test' } }, getElementById: element, addEventListener: (name, run) => run() }
    });
    listeners.queue_update({ currentServing: {}, waitingQueue: { national: [{ id: '7', label: 'NID-R-007', requeueTime: Date.now() }] } });
    const button = { getAttribute: name => name === 'data-terminate-id' ? '7' : null };
    elements['queue-items-regular'].click({ target: { closest: () => button } });
    assert.deepEqual(sent, [], 'nothing is removed before the answer');
    assert.match(elements['modal-text'].innerText, /NID-R-007/);
    elements['modal-confirm-btn'].onclick();
    assert.deepEqual(sent, [['manual_terminate_waiting_ticket', '7']]);
    elements['btn-exit'].click({ preventDefault() {} });
    await elements['modal-confirm-btn'].onclick();
    assert.deepEqual([window.location.href, requests], ['/queue-control.html', []]);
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
        globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(now()); } static now() { return now(); } };
        // Saving a record takes a moment, as in MySQL, so presses at the same time overlap.
        const files = require(${JSON.stringify(path.join(root, 'server/local-database.js'))});
        const { createLocalDatabase } = files;
        files.createLocalDatabase = file => {
            const database = createLocalDatabase(file);
            return { collection(name) {
                const collection = database.collection(name);
                const { insertOne } = collection;
                collection.insertOne = async entry => { await new Promise(resolve => setTimeout(resolve, 5)); return insertOne(entry); };
                return collection;
            } };
        };`);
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
        child = spawn(process.execPath, ['--require', path.join(__dirname, 'offline-network-guard.cjs'), '--require', clock, 'server/server.js'], {
            cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, PORT: '0', HOST: '127.0.0.1', LOCAL_DB_PATH: database,
                KIOSK_MEDIA_MANIFEST: path.join(temporary, 'media.json'), KIOSK_MEDIA_DIRECTORY: path.join(temporary, 'media'),
                ANNOUNCEMENTS_FILE: path.join(temporary, 'announcements.json'),
                LOCAL_ADMIN_EMAIL: 'default@test.local', LOCAL_ADMIN_PASSWORD: 'DefaultTest123!',
                BACKUP_DIR: '', SEAT_KEY: '', STATUS_PAGE_URL: '', STATUS_PAGE_KEY: '', ...databaseEnv }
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
        const windowEvents = ['assign_ticket', 'call_next', 'complete_ticket', 'terminate_ticket', 'requeue_ticket'];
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

        // The log says who handled each ticket; the screens do not.
        const act = async (name, data, done) => {
            const state = await event(two, 'queue_update', () => two.emit(name, { dept: 'national', window: 'window1', ...data }), done);
            assert.doesNotMatch(JSON.stringify(state), /@test\.local/);
        };
        const serving = state => state.currentServing.national.window1;
        const free = state => !serving(state);
        const waitingId = async () => (await queueOf(two)).waitingQueue.national[0].id;
        await act('assign_ticket', { ticketId }, serving);
        await act('requeue_ticket', {}, free);
        await act('acknowledge_requeue_ticket', { ticketId }, state => !state.waitingQueue.national[0].requeueTime);
        await act('assign_ticket', { ticketId }, serving);
        await act('complete_ticket', {}, free);
        await issue(kiosk);
        await act('assign_ticket', { ticketId: await waitingId() }, serving);
        await act('terminate_ticket', {}, free);
        await issue(kiosk);
        const lastId = await waitingId();
        await act('manual_requeue_waiting_ticket', { ticketId: lastId }, state => state.waitingQueue.national[0]?.requeueTime);
        await act('manual_terminate_waiting_ticket', { ticketId: lastId }, state => !state.waitingQueue.national.length);
        const handled = (await logsOf('ticket_logs?liveOnly=true', adminCookie)).filter(log => log.action !== 'ISSUED');
        assert.equal(handled.length, 9);
        for (const log of handled) assert.equal(log.staff, 'two@test.local', log.action);

        // Call Next: priority first, then in order of arrival, without customers who are away.
        const issueType = async isPriority => (await event(kiosk, 'ticket_assigned', () => kiosk.emit('issue_ticket', { dept: 'national', isPriority }))).label;
        const callNext = async () => {
            let called;
            await act('call_next', {}, state => { called = serving(state)?.label; return called; });
            await act('complete_ticket', {}, free);
            return called;
        };
        const [away, regular, priority, later] = [await issueType(false), await issueType(false), await issueType(true), await issueType(true)];
        const awayId = await waitingId();
        await act('manual_requeue_waiting_ticket', { ticketId: awayId }, state => state.waitingQueue.national.some(ticket => ticket.requeueTime));
        assert.deepEqual([await callNext(), await callNext(), await callNext()], [priority, later, regular]);
        two.emit('call_next', { dept: 'national', window: 'window1' });
        assert.equal(serving(await queueOf(two)), null, 'nobody is called while the only customer is away');
        await act('acknowledge_requeue_ticket', { ticketId: awayId }, state => !state.waitingQueue.national[0].requeueTime);
        assert.equal(await callNext(), away, 'a customer who came back is called');

        // Two windows and a double press never call one customer twice, or two customers to one window.
        const three = [await issueType(false), await issueType(false), await issueType(false)];
        const both = await event(two, 'queue_update', () => {
            for (const window of ['window1', 'window1', 'window2']) two.emit('call_next', { dept: 'national', window });
        }, state => serving(state) && state.currentServing.national.window2);
        assert.deepEqual([serving(both).label, both.currentServing.national.window2.label], three.slice(0, 2));
        assert.deepEqual((await queueOf(two)).waitingQueue.national.map(ticket => ticket.label), [three[2]]);

        // A window in use obeys only the person who holds it.
        const other = await connect(adminCookie);
        for (const name of windowEvents) {
            await event(other, 'ticket_error', () => other.emit(name, { dept: 'national', window: 'window1', ticketId: 'x' }), data => /another staff/.test(data.error));
        }
        assert.equal(serving(await queueOf(two)).label, three[0]);

        // Presses at the same time end a ticket once.
        const endings = async label => (await logsOf('ticket_logs?liveOnly=true', adminCookie)).filter(log => log.label === label && /COMPLETED|TERMINATED|PENDING_REQUEUE/.test(log.action)).length;
        await event(two, 'queue_update', () => {
            for (const name of ['complete_ticket', 'complete_ticket', 'terminate_ticket', 'requeue_ticket']) two.emit(name, { dept: 'national', window: 'window1' });
        }, free);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(await endings(three[0]), 1);
        assert.deepEqual((await queueOf(two)).waitingQueue.national.map(ticket => ticket.label), [three[2]]);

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

        // A backup is made at start, and admins can see it and make another.
        const backupStatus = (method, cookie) => fetch(base + '/api/backup', { method, headers: { Cookie: cookie } });
        let backup = {};
        for (let attempt = 0; attempt < 100 && !backup.lastBackup; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 20));
            backup = await (await backupStatus('GET', await cookieOf('boss@test.local', 'RenamedTest123!'))).json();
        }
        assert.equal(backup.folder, path.join(temporary, 'backups'));
        assert.equal(backup.sameComputer, true);
        assert.equal((await backupStatus('GET', '')).status, 401);
        assert.equal((await backupStatus('POST', await cookieOf('two@test.local', 'StaffTest123!'))).status, 403);
        const again = await backupStatus('POST', await cookieOf('boss@test.local', 'RenamedTest123!'));
        assert.equal(again.status, 200);
        assert.ok((await again.json()).lastBackup >= backup.lastBackup);
        const saved = JSON.parse(fs.readFileSync(path.join(temporary, 'backups', phDay(Date.now()), 'database.json'), 'utf8'));
        assert.ok(saved.employee_accounts.some(account => account.email === 'boss@test.local' && account.passwordHash));

        // The password printed in the setup guide only lets its owner choose a new one.
        const bossCookie = await cookieOf('boss@test.local', 'RenamedTest123!');
        const change = (email, currentPassword, newPassword) => post('/api/local-change-password', { email, currentPassword, newPassword });
        await post('/api/set-role', { email: 'new@test.local', role: 'admin', localPassword: 'Admin@12345' }, bossCookie);
        const firstLogin = await login('new@test.local', 'Admin@12345');
        assert.equal(firstLogin.status, 403);
        assert.equal(firstLogin.headers.get('set-cookie'), null, 'no login until the password is changed');
        assert.equal((await firstLogin.json()).mustChangePassword, true);
        assert.equal((await change('new@test.local', 'Admin@12345', 'Admin@12345')).status, 400);
        assert.equal((await change('New@test.local', 'Admin@12345', 'ChosenTest123!')).status, 200);
        assert.equal((await login('new@test.local', 'ChosenTest123!')).status, 200);

        // A new password signs out the other devices, not the one that changed it.
        const [here, elsewhere] = [await cookieOf('new@test.local', 'ChosenTest123!'), await cookieOf('new@test.local', 'ChosenTest123!')];
        assert.equal((await post('/api/local-change-password', { email: 'new@test.local', currentPassword: 'ChosenTest123!', newPassword: 'SecondTest123!' }, here)).status, 200);
        assert.deepEqual([(await backupStatus('GET', here)).status, (await backupStatus('GET', elsewhere)).status], [200, 401]);
        assert.equal((await change('new@test.local', 'SecondTest123!', 'ChosenTest123!')).status, 200);

        // The server checks new accounts itself, not only the form, and keeps only the fields it knows.
        for (const account of [
            { email: 'x@test.local', role: 'wizard', localPassword: 'StaffTest123!' },
            { email: 'x@test.local', localPassword: 'StaffTest123!' },
            { email: 'x@test.local', role: 'controller', localPassword: 'a' },
            { email: 'not-an-email', role: 'controller', localPassword: 'StaffTest123!' },
            { email: '<b>x</b>@test.local', role: 'controller', localPassword: 'StaffTest123!' }
        ]) assert.equal((await post('/api/set-role', account, bossCookie)).status, 400, JSON.stringify(account));
        await post('/api/set-role', { email: 'fields@test.local', role: 'controller', localPassword: 'StaffTest123!', firstName: 'Ana', passwordHash: 'x', extra: 'x' }, bossCookie);
        const stored = (await logsOf('roles', bossCookie, 'roles')).find(account => account.email === 'fields@test.local');
        assert.deepEqual([stored.firstName, stored.extra], ['Ana', undefined]);

        // Unreadable requests get a short answer without details of the server.
        const unreadable = await fetch(base + '/api/local-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
        assert.equal(unreadable.status, 400);
        assert.deepEqual(await unreadable.json(), { success: false, error: 'The request could not be read' });
        assert.equal((await fetch(base + '/api/local-login', { method: 'POST' })).status, 400);
        assert.equal((await fetch(base + '/api/system-logs/ticket_logs/bad', { method: 'DELETE', headers: { Cookie: bossCookie } })).status, 400);

        // Five wrong guesses make that account wait, on both addresses that check a password.
        const guesses = await Promise.all([1, 2, 3, 4, 5, 6].map(() => login('NEW@test.local', 'wrong')));
        assert.deepEqual(guesses.map(response => response.status).sort(), [401, 401, 401, 401, 401, 429]);
        assert.equal((await login('new@test.local', 'ChosenTest123!')).status, 429, 'even the right password waits');
        assert.equal((await change('new@test.local', 'ChosenTest123!', 'OtherTest123!')).status, 429);
        assert.equal((await login('boss@test.local', 'RenamedTest123!')).status, 200, 'other accounts are not affected');

        // An account has the role a super admin gave it, whatever its email is, also after a restart.
        const roleOf = async (email, password) => (await (await post('/api/get-role', {}, await cookieOf(email, password))).json()).role;
        const setRole = async (email, role, localPassword) => assert.equal((await post('/api/set-role', { email, role, localPassword }, bossCookie)).status, 200);
        await setRole('marviccanque@gmail.com', 'controller', 'StaffTest123!');
        assert.equal(await roleOf('marviccanque@gmail.com', 'StaffTest123!'), 'controller', 'no email is a super admin by itself');
        await setRole('one@test.local', 'controller');
        assert.equal(await roleOf('one@test.local', 'StaffTest123!'), 'controller', 'a banned person can return as staff');
        await setRole('default@test.local', 'admin', 'BuiltInTest123!');
        assert.equal(await roleOf('default@test.local', 'BuiltInTest123!'), 'admin');

        // Deleting by range reaches ticket logs only, so an admin cannot erase who logged in.
        const plainAdmin = await cookieOf('default@test.local', 'BuiltInTest123!');
        const everything = { start: '2020-01-01', end: '2020-01-02' };
        for (const collections of [['auth_logs'], ['ticket_logs', 'employee_accounts']]) {
            assert.equal((await post('/api/system-logs/delete_range', { ...everything, collections }, plainAdmin)).status, 400);
        }
        assert.equal((await post('/api/system-logs/delete_range', { ...everything, collections: ['master_history', 'ticket_logs'] }, plainAdmin)).status, 200);
        const authLog = (await logsOf('auth_logs', plainAdmin))[0];
        const removal = await fetch(`${base}/api/system-logs/auth_logs/${authLog._id}`, { method: 'DELETE', headers: { Cookie: plainAdmin } });
        assert.equal(removal.status, 400);
        assert.ok((await logsOf('auth_logs', plainAdmin)).some(log => log._id === authLog._id), 'the login record is still there');

        await stop();
        await start();
        assert.equal(await roleOf('default@test.local', 'BuiltInTest123!'), 'admin', 'a restart does not promote the built-in account again');

        // One device cannot fill the queue, also not by connecting again.
        const flood = async client => {
            let taken = 0;
            client.on('ticket_assigned', () => { taken++; });
            for (let i = 0; i < 40; i++) client.emit('issue_ticket', { dept: 'civil' });
            await event(client, 'ticket_error', () => client.emit('issue_ticket', { dept: 'unknown' }), data => data.error === 'Invalid department');
            await new Promise(resolve => setTimeout(resolve, 500));
            return taken;
        };
        assert.equal(await flood(await connect()), 30);
        assert.equal(await flood(await connect()), 0, 'a new connection does not start a new count');
        fs.writeFileSync(nextDayFlag, '');
        assert.equal((await login('new@test.local', 'ChosenTest123!')).status, 200, 'the wait ends');
    } finally {
        await stop();
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}
