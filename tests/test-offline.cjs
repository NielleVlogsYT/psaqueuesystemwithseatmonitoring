const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createStatusServer } = require('../online-status/server');
// The bundled browser client cannot send headers, so the login cookie is added here.
let socketCookie = '';
const NativeWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url) { super(url, { headers: { Cookie: socketCookie } }); }
};
const { io } = require(path.join(path.dirname(require.resolve('socket.io')), '../client-dist/socket.io.js'));
const root = path.resolve(__dirname, '..');

const mysqlTestPassword = process.env.PSA_TEST_MYSQL_PASSWORD;

test('queue voice announcements omit punctuation from ticket labels', () => {
    const html = fs.readFileSync(path.join(root, 'public/queue_Status.html'), 'utf8');
    const start = html.indexOf('    function buildLocalizedPhrase(');
    const end = html.indexOf('\n    function normalizeWindowName(', start);
    assert.ok(start >= 0 && end > start, 'queue speech phrase builder exists');
    const context = {};
    vm.runInNewContext(`${html.slice(start, end)}\nglobalThis.buildLocalizedPhrase = buildLocalizedPhrase;`, context);

    assert.equal(context.buildLocalizedPhrase('NID-P-001', 'Window 1', 'en-US'),
        'National ID Priority zero zero one. proceed to Window 1. Thank you.');
    assert.equal(context.buildLocalizedPhrase('CR-R-001', 'Window 2', 'en-US'),
        'Civil Registration Regular zero zero one. proceed to Window 2. Thank you.');
    assert.equal(context.buildLocalizedPhrase('LCRO-Client-004', 'Window 1', 'en-US'),
        'LCRO Client zero zero four. proceed to Window 1. Thank you.');
});

test('queue speech chooses local voices instead of remote voices', () => {
    const html = fs.readFileSync(path.join(root, 'public/queue_Status.html'), 'utf8');
    const start = html.indexOf('    function selectTargetDeviceVoice(');
    const end = html.indexOf('\n    if (speechSupported()) {', start);
    assert.ok(start >= 0 && end > start, 'queue voice selector exists');
    const context = {
        speechSupported: () => true,
        window: { speechSynthesis: { getVoices: () => [
            { name: 'Aria Online Natural', lang: 'en-US', localService: false },
            { name: 'English Natural', lang: 'en-US', localService: true },
            { name: 'Desktop English', lang: 'en-US', localService: true }
        ] } }
    };
    vm.runInNewContext(`${html.slice(start, end)}\nglobalThis.selectTargetDeviceVoice = selectTargetDeviceVoice;`, context);
    assert.equal(context.selectTargetDeviceVoice('en-US').name, 'English Natural');
    context.window.speechSynthesis.getVoices = () => [{ name: 'Aria Online Natural', lang: 'en-US', localService: false }];
    assert.equal(context.selectTargetDeviceVoice('en-US'), null);
});

test('the display fits waiting tickets in its rows', () => {
    const html = fs.readFileSync(path.join(root, 'public/queue_Status.html'), 'utf8');
    const start = html.indexOf('    const isWide =');
    const end = html.indexOf('\n    const ticketHtml', start);
    assert.ok(start >= 0 && end > start, 'the display counts the tickets that fit');
    const context = {};
    vm.runInNewContext(`${html.slice(start, end)}\nglobalThis.countThatFit = countThatFit;`, context);
    const regular = count => Array.from({ length: count }, () => ({ label: 'CR-R-001' }));
    const lcro = { label: 'LCRO-Client-001' };

    assert.equal(context.countThatFit([], 3), 0);
    assert.equal(context.countThatFit(regular(6), 3), 6, 'a full list needs no "+N more"');
    assert.equal(context.countThatFit(regular(7), 3), 5, '"+N more" takes the last place');
    assert.equal(context.countThatFit([lcro, lcro, lcro], 3), 3);
    assert.equal(context.countThatFit([lcro, lcro, lcro, lcro], 3), 2);
    assert.equal(context.countThatFit([...regular(1), lcro, ...regular(2)], 3), 4, 'an LCRO ticket starts on a new row');
});

test('kiosk shows uploaded media after five idle minutes and wakes on tap', async () => {
    const timeouts = new Map();
    const listeners = {};
    const socketListeners = {};
    let mediaLoads = 0;
    let nextTimeoutId = 0;
    const elements = {
        kioskIdleScreen: { hidden: true, focus() {} },
        kioskIdleImage: { hidden: true },
        kioskIdleVideo: { hidden: true, pause() {}, load() {}, play: () => Promise.resolve() },
        kioskHome: { hidden: false },
        selectionOverlay: { style: {}, querySelectorAll: () => [] },
        resultOverlay: { style: {}, querySelector: () => ({ focus() {} }) },
        resultContent: { innerHTML: '', style: { setProperty() {} }, getBoundingClientRect: () => ({}), parentElement: { style: {}, getBoundingClientRect: () => ({}) } },
        updatingTicketButton: { style: {} },
        lcroTicketButton: { style: {} }
    };
    const context = {
        io: () => ({ on: (name, listener) => { socketListeners[name] = listener; }, emit() {} }),
        document: {
            activeElement: null,
            getElementById: id => elements[id],
            querySelectorAll: () => [],
            addEventListener: (name, listener) => { listeners[name] = listener; }
        },
        fetch: async () => {
            mediaLoads++;
            return { ok: true, json: async () => ({ media: [{ type: 'image/jpeg', url: '/uploads/kiosk-media/test.jpg' }] }) };
        },
        setTimeout: (callback, delay) => {
            const id = ++nextTimeoutId;
            timeouts.set(id, { callback, delay });
            return id;
        },
        clearTimeout: id => timeouts.delete(id),
        getComputedStyle: () => ({ display: 'block' }),
        console,
        Date,
        Promise
    };

    vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/kiosk.js'), 'utf8'), context);
    assert.ok(socketListeners.connect, `loads media on every connection`);
    socketListeners.connect();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(elements.kioskHome.hidden, false, `starts on ticket selection`);
    const idleTimer = [...timeouts.entries()].find(([, timer]) => timer.delay === 5 * 60 * 1000);
    assert.ok(idleTimer, `starts a five-minute timer`);
    timeouts.delete(idleTimer[0]);
    idleTimer[1].callback();
    assert.equal(elements.kioskIdleScreen.hidden, false, `shows uploaded media after timeout`);
    assert.equal(elements.kioskHome.hidden, true, `hides ticket selection while idle`);
    listeners.pointerdown();
    assert.equal(elements.kioskIdleScreen.hidden, false, `keeps the idle screen up so the tap cannot reach a button below`);
    context.showKioskHome();
    assert.equal(elements.kioskIdleScreen.hidden, true, `hides media after tap`);
    assert.equal(elements.kioskHome.hidden, false, `returns to ticket selection after tap`);
    socketListeners.connect();
    assert.equal(mediaLoads, 2, `reloads media after reconnecting`);
});

test('kiosk ignores a cancelled video but moves on when autoplay is blocked', async () => {
    const html = fs.readFileSync(path.join(root, 'public/getTicketNumberV2.html'), 'utf8');
    assert.match(html, /<section id="kioskIdleScreen"[^>]*\shidden[\s>]/, `idle screen starts hidden`);
    for (const [name, delays] of [['AbortError', []], ['NotAllowedError', [8000]]]) {
        const timers = [];
        const played = [];
        const video = { pause() {}, load() {}, play() { played.push(this.src); return Promise.reject(Object.assign(new Error(name), { name })); } };
        const context = {
            io: () => ({ on() {} }),
            document: { getElementById: id => id === 'kioskIdleVideo' ? video : {}, querySelectorAll: () => [], addEventListener() {} },
            fetch: () => new Promise(() => {}),
            setTimeout: (callback, delay) => timers.push(delay),
            clearTimeout() {},
            console: { warn() {}, error() {} }
        };
        vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/kiosk.js'), 'utf8') + `
            kioskMedia = [{ type: 'video/mp4', url: 'a' }, { type: 'video/mp4', url: 'b' }];
            isKioskActive = false;
            // Cap the calls so a regression fails instead of hanging.
            const showOnce = showIdleMedia; let calls = 0;
            showIdleMedia = () => { if (++calls < 5) showOnce(); };
            showIdleMedia();`, context);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(played, ['a'], `${name} does not skip ahead`);
        assert.deepEqual(timers, delays, `${name} timers`);
    }
});

test('kiosk shows seats and keeps the QR code up longer', () => {
    const listeners = {};
    const timers = [];
    const elements = { seatStatus: {}, resultContent: { style: { setProperty() {} }, getBoundingClientRect: () => ({}), parentElement: { style: {}, getBoundingClientRect: () => ({}) } } };
    const context = {
        io: () => ({ on: (name, listener) => { listeners[name] = listener; } }),
        document: {
            getElementById: id => elements[id] || { style: {}, querySelector: () => ({ focus() {} }) },
            querySelectorAll: () => [], addEventListener() {}
        },
        setTimeout: (callback, delay) => timers.push(delay),
        clearTimeout() {}, console
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/kiosk.js'), 'utf8'), context);
    const ticket = { label: 'NID-R-025', dept: 'national', aheadText: 'Mga 6 tao pa ang nauuna sa iyo' };

    listeners.seat_status({ text: 'May 5 o higit pang bakanteng upuan' });
    assert.equal(elements.seatStatus.textContent, 'May 5 o higit pang bakanteng upuan');
    listeners.ticket_assigned({ ...ticket, statusUrl: 'https://status.example/t/0', qrSvg: '<svg id="qr"></svg>' });
    for (const text of ['<svg id="qr"></svg>', 'Mga 6 tao pa ang nauuna sa iyo', 'May 5 o higit pang bakanteng upuan', 'sa loob ng 30 segundo']) {
        assert.ok(elements.resultContent.innerHTML.includes(text), text);
    }
    assert.deepEqual(timers, [30000]);

    listeners.ticket_assigned(ticket);
    assert.doesNotMatch(elements.resultContent.innerHTML, /<svg|I-scan/);
    assert.match(elements.resultContent.innerHTML, /sa loob ng 5 segundo/);
    assert.deepEqual(timers, [30000, 5000]);

    listeners.disconnect();
    assert.equal(elements.seatStatus.textContent, 'Wala pang info sa mga upuan');
});

test('local assets, accounts, queue operations and restart work without external connections', { timeout: 40000 }, async () => {
    await runOfflineScenario({ PSA_DB_DRIVER: 'json' });
});

test('the same scenario works against MySQL', {
    timeout: 60000,
    skip: mysqlTestPassword === undefined && 'set PSA_TEST_MYSQL_PASSWORD (and optionally PSA_TEST_MYSQL_USER) to run'
}, async () => {
    const mysql = require('mysql2/promise');
    const database = `psa_test_${process.pid}_${Date.now()}`;
    const connection = { host: '127.0.0.1', port: Number(process.env.PSA_TEST_MYSQL_PORT) || 3306,
        user: process.env.PSA_TEST_MYSQL_USER || 'root', password: mysqlTestPassword };
    try {
        await runOfflineScenario({ PSA_DB_DRIVER: 'mysql', MYSQL_HOST: connection.host, MYSQL_PORT: String(connection.port),
            MYSQL_USER: connection.user, MYSQL_PASSWORD: connection.password, MYSQL_DATABASE: database });
    } finally {
        const admin = await mysql.createConnection(connection);
        await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await admin.end();
    }
});

async function runOfflineScenario(databaseEnv) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'psa-offline-'));
    const database = path.join(temporary, 'database.json');
    // Shortens only the 10-minute requeue limit, so the test can see it run out.
    const shortRequeue = path.join(temporary, 'short-requeue.cjs');
    fs.writeFileSync(shortRequeue, 'const wait = setTimeout; globalThis.setTimeout = (run, ms, ...args) => wait(run, ms === 600000 ? 1000 : ms, ...args);');
    let child, socket, kiosk, base;
    let output = '';
    async function start(extraEnv = {}) {
        output = '';
        child = spawn(process.execPath, ['--require', path.join(__dirname, 'offline-network-guard.cjs'), '--require', shortRequeue, 'server/server.js'], {
            cwd: root, windowsHide: true,
            env: { ...process.env, PORT: '0', HOST: '127.0.0.1', LOCAL_DB_PATH: database,
                KIOSK_MEDIA_MANIFEST: path.join(temporary, 'kiosk-media.json'),
                KIOSK_MEDIA_DIRECTORY: path.join(temporary, 'kiosk-media-files'),
                ANNOUNCEMENTS_FILE: path.join(temporary, 'announcements.json'),
                LOCAL_MODE: '0', PSA_LOCAL_MODE: '0',
                LOCAL_ADMIN_EMAIL: 'offline@test.local', LOCAL_ADMIN_PASSWORD: 'OfflineTest123!',
                // Blank values also win over a real .env file, so tests never send anything online.
                BACKUP_DIR: '', SEAT_KEY: 'seat-test-key', STATUS_PAGE_URL: '', STATUS_PAGE_KEY: '', ...databaseEnv, ...extraEnv },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        for (let attempt = 0; attempt < 200; attempt++) {
            const match = output.match(/Listening locally on port (\d+)/);
            if (match) { base = `http://127.0.0.1:${match[1]}`; return; }
            if (child.exitCode !== null) throw new Error(output);
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error(`Startup timed out: ${output}`);
    }
    async function stop() {
        socket?.disconnect();
        kiosk?.disconnect();
        if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
    }
    async function post(url, body, cookie = '') {
        return fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
    }
    async function login(email, password) {
        return (await post('/api/local-login', { email, password })).headers.get('set-cookie').split(';')[0];
    }
    async function connect(cookie) {
        socketCookie = cookie;
        const client = io(base, { transports: ['websocket'], autoConnect: false, forceNew: true });
        await event('connect', () => client.connect(), undefined, client);
        return client;
    }
    async function saveAnnouncements(body, cookie = '') {
        return fetch(base + '/api/announcements', { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
    }
    async function getAnnouncements() {
        return (await (await fetch(base + '/api/announcements')).json()).lines;
    }
    async function checkAccessControl(adminCookie, staffCookie) {
        const get = (url, cookie = '', method = 'GET') => fetch(base + url, { method, headers: { Cookie: cookie } });
        const adminOnly = [
            ['/api/set-role', 'POST'], ['/api/ban-user', 'POST'], ['/api/check-user-exists', 'POST'],
            ['/api/system-logs/delete_range', 'POST'], ['/api/announcements', 'PUT'], ['/api/delete-user/nobody@test.local', 'DELETE'],
            ['/api/system-logs/ticket_logs/000000000000000000000000', 'DELETE'], ['/api/system-logs/roles', 'GET'],
            ['/api/system-logs/ticket_logs', 'GET']
        ];
        for (const [url, method] of adminOnly) {
            for (const [cookie, status] of [['', 401], [staffCookie, 403]]) {
                const response = method === 'POST' ? await post(url, { email: 'nobody@test.local', role: 'admin' }, cookie) : await get(url, cookie, method);
                assert.equal(response.status, status, `${method} ${url}`);
            }
        }
        assert.equal((await get('/api/system-logs/employee_accounts', adminCookie)).status, 404, 'password hashes are not readable as logs');
        assert.equal((await post('/api/log-user-logout', { email: 'offline@test.local' })).status, 401);
        assert.equal((await get('/api/get-employee?email=offline@test.local')).status, 401);
        assert.equal((await get('/api/get-employee?email=offline@test.local', staffCookie)).status, 403);
        assert.equal((await get('/api/get-employee?email=staff@test.local', staffCookie)).status, 200);
        await post('/api/set-role', { email: 'plainadmin@test.local', role: 'admin', localPassword: 'PlainTest123!' }, adminCookie);
        const plainCookie = await login('plainadmin@test.local', 'PlainTest123!');
        for (const [url, method] of [['/api/set-role', 'POST'], ['/api/ban-user', 'POST'], ['/api/check-user-exists', 'POST'],
            ['/api/update-user', 'POST'], ['/api/delete-user/nobody@test.local', 'DELETE'], ['/api/system-logs/roles', 'GET']]) {
            const response = method === 'POST' ? await post(url, { email: 'plainadmin@test.local', role: 'superadmin' }, plainCookie) : await get(url, plainCookie, method);
            assert.equal(response.status, 403, `${method} ${url} needs a super admin`);
        }
        assert.equal((await get('/api/system-logs/ticket_logs', plainCookie)).status, 200, 'admins keep the logs');
        const plain = await connect(plainCookie);
        try {
            await event('login_required', () => plain.emit('kick_user', 'staff@test.local'), undefined, plain);
            await event('reset_queues_success', () => plain.emit('reset_queues'), undefined, plain);
        } finally { plain.disconnect(); }
        for (const response of [
            await post('/api/set-role', { email: 'offline@test.local', role: 'admin' }, adminCookie),
            await post('/api/ban-user', { email: 'Offline@test.local' }, adminCookie),
            await get('/api/delete-user/offline@test.local', adminCookie, 'DELETE')
        ]) assert.equal(response.status, 400, 'super admins cannot lock themselves out');
        const roleOf = async (email, cookie) => (await (await post('/api/get-role', { email }, cookie)).json()).role;
        assert.equal(await roleOf('offline@test.local'), 'unauthorized');
        assert.equal(await roleOf('offline@test.local', adminCookie), 'superadmin');
        assert.equal(await roleOf('plainadmin@test.local', plainCookie), 'admin');
        assert.equal(await roleOf('offline@test.local', staffCookie), 'controller', 'role comes from the login, not the request');

        const { label } = await event('ticket_assigned', () => kiosk.emit('issue_ticket', { dept: 'civil' }), undefined, kiosk);
        const waiting = async () => (await event('queue_update', () => kiosk.emit('request_queue_update'), undefined, kiosk)).waitingQueue.civil;
        const ticketId = (await waiting()).find(ticket => ticket.label === label).id;
        for (const name of ['assign_ticket', 'call_next', 'complete_ticket', 'terminate_ticket', 'requeue_ticket', 'manual_requeue_waiting_ticket',
            'acknowledge_requeue_ticket', 'manual_terminate_waiting_ticket', 'repeat_voice', 'register_active_user', 'register_controller_window',
            'reset_system', 'reset_queues', 'reset_Dailyqueues', 'kick_user']) {
            await event('login_required', () => kiosk.emit(name, { dept: 'civil', window: 'window1', ticketId, ticketNumber: label }), undefined, kiosk);
        }
        const staff = await connect(staffCookie);
        try {
            for (const name of ['reset_system', 'reset_queues', 'reset_Dailyqueues', 'kick_user']) {
                await event('login_required', () => staff.emit(name, 'offline@test.local'), undefined, staff);
            }
            assert.ok((await waiting()).some(ticket => ticket.id === ticketId), 'refused actions leave the queue alone');
            const users = await event('active_users_list', () => staff.emit('register_active_user', { email: 'offline@test.local', location: 'Test' }), undefined, staff);
            assert.deepEqual(users.map(user => user.email), ['staff@test.local'], 'staff cannot appear as someone else');
            await event('reset_queues_success', () => socket.emit('reset_queues'));
            assert.deepEqual(await waiting(), []);
            await event('force_logout_signal', () => socket.emit('kick_user', 'staff@test.local'));
            await event('login_required', () => staff.emit('repeat_voice', { ticketNumber: label }), undefined, staff);
            assert.equal(await roleOf('staff@test.local', staffCookie), 'unauthorized', 'kicking ends the login');
        } finally {
            staff.disconnect();
        }
        const rangeStart = new Date(Date.now() - 86400000).toISOString();
        const rangeEnd = new Date(Date.now() + 86400000).toISOString();
        assert.equal((await post('/api/system-logs/delete_range', { start: rangeStart, end: rangeEnd }, adminCookie)).status, 200);
    }
    async function checkSeatCount() {
        const sendSeats = (free, key) => fetch(base + '/api/seat-count', { method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(key && { 'X-Seat-Key': key }) }, body: JSON.stringify({ free }) });
        assert.equal((await sendSeats(4)).status, 401);
        assert.equal((await sendSeats(4, 'wrong')).status, 401);
        for (const free of [-1, 1.5, '5', 501, null]) assert.equal((await sendSeats(free, 'seat-test-key')).status, 400, String(free));
        const seen = await event('seat_status', async () => assert.equal((await sendSeats(4, 'seat-test-key')).status, 204), undefined, kiosk);
        assert.deepEqual(seen, { text: 'May 4 o higit pang bakanteng upuan' });
        const late = io(base, { transports: ['websocket'], autoConnect: false, forceNew: true });
        try {
            assert.deepEqual(await event('seat_status', () => late.connect(), undefined, late), seen, 'a new screen gets the current seats');
        } finally { late.disconnect(); }
    }
    async function checkOnlineStatus() {
        const online = createStatusServer('status-test-key').listen(0, '127.0.0.1');
        await once(online, 'listening');
        try {
            const statusBase = `http://127.0.0.1:${online.address().port}`;
            await stop();
            await start({ STATUS_PAGE_URL: statusBase, STATUS_PAGE_KEY: 'status-test-key' });
            kiosk = await connect('');
            socket = await connect(await login('staff@test.local', 'StaffTest123!'));
            const ticket = await event('ticket_assigned', () => kiosk.emit('issue_ticket', { dept: 'national' }), undefined, kiosk);
            assert.match(ticket.statusUrl, /\/t\/[0-9a-f]{16}$/);
            assert.ok(ticket.statusUrl.startsWith(statusBase));
            assert.match(ticket.qrSvg, /^<svg/);
            const { waitingQueue } = await event('queue_update', () => socket.emit('request_queue_update'));
            const { id: ticketId } = waitingQueue.national.find(({ label }) => label === ticket.label);
            socket.emit('assign_ticket', { dept: 'national', window: 'window2', ticketId });
            const statusUrl = ticket.statusUrl.replace('/t/', '/api/status/');
            let shown;
            for (let attempt = 0; attempt < 70 && !shown?.title.startsWith('Go to'); attempt++) {
                await new Promise(resolve => setTimeout(resolve, 100));
                shown = await (await fetch(statusUrl)).json();
            }
            assert.equal(shown.label, ticket.label);
            assert.equal(shown.title, 'Go to National ID, Window 2', 'both departments have a Window 2');
        } finally {
            online.closeAllConnections();
            online.close();
        }
    }
    async function event(name, action, accept = () => true, client = socket) {
        const pending = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`Missing ${name}`)), 4000);
            const listener = data => {
                if (!accept(data)) return;
                client.off(name, listener);
                clearTimeout(timeout);
                resolve(data);
            };
            client.on(name, listener);
        });
        action();
        return pending;
    }
    try {
        await start();
        assert.equal((await (await fetch(base + '/api/config')).json()).localMode, true);
        assert.equal((await post('/api/local-login', { email: 'offline@test.local', password: 'wrong' })).status, 401);
        const adminLogin = await post('/api/local-login', { email: 'offline@test.local', password: 'OfflineTest123!' });
        assert.equal((await adminLogin.json()).success, true);
        const adminCookie = adminLogin.headers.get('set-cookie').split(';')[0];
        const kioskMedia = await fetch(base + '/api/kiosk-media');
        assert.deepEqual((await kioskMedia.json()).media, []);
        const png = Buffer.from('89504e470d0a1a0a', 'hex');
        const upload = (headers, body = png) => fetch(base + '/api/kiosk-media', {
            method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Original-Name': 'poster.png', ...headers }, body
        });
        assert.equal((await upload({})).status, 401);
        assert.equal((await upload({ Cookie: adminCookie }, Buffer.from('not a PNG'))).status, 400);
        const mediaUpload = await upload({ Cookie: adminCookie });
        assert.equal(mediaUpload.status, 201);
        const uploadedMedia = (await mediaUpload.json()).media;
        assert.equal(uploadedMedia.name, 'poster.png');
        assert.equal(fs.readFileSync(path.join(temporary, 'kiosk-media-files', `${uploadedMedia.id}.png`)).toString('hex'), png.toString('hex'));
        const servedMedia = await fetch(base + uploadedMedia.url);
        assert.equal(servedMedia.status, 200);
        assert.equal(servedMedia.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await servedMedia.arrayBuffer()), png);
        await post('/api/set-role', { email: 'edit@test.local', role: 'controller', localPassword: 'InitialTest123!' }, adminCookie);
        await post('/api/set-role', { email: 'staff@test.local', role: 'controller', localPassword: 'StaffTest123!' }, adminCookie);
        const staffLogin = await post('/api/local-login', { email: 'staff@test.local', password: 'StaffTest123!' });
        const staffCookie = staffLogin.headers.get('set-cookie').split(';')[0];
        const editRequest = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: JSON.stringify({ oldEmail: 'edit@test.local', email: 'renamed@test.local', password: 'UpdatedTest123!' })
        };
        assert.equal((await fetch(base + '/api/update-user', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: editRequest.body
        })).status, 401);
        assert.equal((await fetch(base + '/api/update-user', {
            ...editRequest,
            headers: { ...editRequest.headers, Cookie: staffCookie }
        })).status, 403);
        const accountUpdate = await fetch(base + '/api/update-user', { ...editRequest, headers: editRequest.headers });
        assert.equal(accountUpdate.status, 200);
        assert.equal((await (await post('/api/local-login', { email: 'renamed@test.local', password: 'UpdatedTest123!' })).json()).success, true);
        assert.equal((await post('/api/local-login', { email: 'edit@test.local', password: 'InitialTest123!' })).status, 401);
        await fetch(base + '/api/local-logout', { method: 'POST', headers: { Cookie: adminCookie } });
        assert.equal((await fetch(base + '/api/update-user', { ...editRequest, headers: editRequest.headers })).status, 401);
        const newAdminCookie = await login('offline@test.local', 'OfflineTest123!');
        assert.equal((await (await post('/api/local-login', { email: 'staff@test.local', password: 'StaffTest123!' })).json()).success, true);
        const files = fs.readdirSync(path.join(root, 'public'), { recursive: true }).filter(file => /\.html$/.test(file));
        for (const file of files) {
            const html = await (await fetch(base + '/' + file.replaceAll('\\', '/'))).text();
            assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i, file);
            for (const match of html.matchAll(/(?:src|href)=["'](\/vendor\/[^"']+)/g)) {
                assert.equal((await fetch(base + match[1])).status, 200, match[1]);
            }
        }
        for (const file of fs.readdirSync(path.join(root, 'public/vendor')).filter(file => file.endsWith('.css'))) {
            const css = fs.readFileSync(path.join(root, 'public/vendor', file), 'utf8');
            for (const match of css.matchAll(/url\(['"]?([^)'"\s]+)/g)) {
                if (match[1].startsWith('data:')) continue;
                assert.ok(fs.existsSync(path.join(root, 'public/vendor', match[1])), match[1]);
            }
        }
        socket = await connect(newAdminCookie);
        kiosk = await connect('');
        await checkAccessControl(newAdminCookie, await login('staff@test.local', 'StaffTest123!'));
        await checkSeatCount();
        const adminHeaders = { headers: { Cookie: newAdminCookie } };
        const repeatedVoice = await event('repeat_voice', () => socket.emit('repeat_voice', {
            ticketNumber: 'NID-R-001', windowName: 'Window 1'
        }));
        assert.deepEqual(repeatedVoice, { ticketNumber: 'NID-R-001', windowName: 'Window 1' });
        const first = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national' }));
        assert.equal(first.aheadText, 'Baka ikaw na ang susunod');
        assert.ok(!('statusUrl' in first) && !('qrSvg' in first), 'no QR code while online sending is off');
        let state = await event('queue_update', () => socket.emit('request_queue_update'));
        const ticket = state.waitingQueue.national.find(ticket => ticket.label === first.label);
        assert.ok(ticket);
        state = await event('queue_update', () => socket.emit('assign_ticket', { dept: 'national', window: 'window1', ticketId: ticket.id }), state => state.currentServing.national.window1?.label === first.label);
        assert.equal(state.currentServing.national.window1.label, first.label);
        assert.equal(state.currentServing.national.window1.averageServiceMs, null, 'no estimate before the first completed ticket');
        state = await event('queue_update', () => socket.emit('complete_ticket', { dept: 'national', window: 'window1' }));
        assert.equal(state.currentServing.national.window1, null);
        const logs = await (await fetch(base + '/api/system-logs/ticket_logs', adminHeaders)).json();
        assert.deepEqual(logs.logs.map(log => [log.label, log.action]).reverse(), [[first.label, 'ISSUED'], [first.label, 'ASSIGNED'], [first.label, 'COMPLETED']]);
        assert.equal(logs.logs.at(-1).customerType, 'Regular');
        const timeOf = action => new Date(logs.logs.find(log => log.action === action && log.label === first.label).iso_timestamp).getTime();
        assert.ok(timeOf('ASSIGNED') > timeOf('ISSUED'), 'the call keeps its own time, not the issue time');
        const defaultLines = await getAnnouncements();
        assert.equal(defaultLines.length, 5);
        assert.match(defaultLines[0], /^Welcome to Philippine Statistics Authority/);
        for (const body of [{}, { lines: 'text' }, { lines: [5] }, { lines: ['x'.repeat(201)] }, { lines: Array(21).fill('x') }]) {
            assert.equal((await saveAnnouncements(body, newAdminCookie)).status, 400);
        }
        assert.deepEqual(await getAnnouncements(), defaultLines, 'refused saves change nothing');
        const savedLines = ['Closed on <b>January 1</b>', 'x'.repeat(200)];
        const announcementSave = await saveAnnouncements({ lines: ['  Closed  on\n<b>January 1</b> ', '   ', savedLines[1]] }, newAdminCookie);
        assert.equal(announcementSave.status, 200);
        assert.deepEqual((await announcementSave.json()).lines, savedLines);
        const phToday = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const rangedLogs = await (await fetch(`${base}/api/system-logs/ticket_logs?startDate=${phToday}&endDate=${phToday}`, adminHeaders)).json();
        assert.equal(rangedLogs.success, true);
        assert.ok(rangedLogs.logs.some(log => log.action === 'COMPLETED'));
        assert.equal((await fetch(`${base}/api/system-logs/ticket_logs?startDate=invalid&endDate=${phToday}`, adminHeaders)).status, 400);
        assert.equal((await fetch(`${base}/api/system-logs/ticket_logs?startDate=${phToday}&endDate=2020-01-01`, adminHeaders)).status, 400);
        for (const [method, name] of [['GET', 'daily-transactions'], ['GET', 'ticket-statistics'], ['GET', 'national-id-ticket-categories'],
            ['GET', 'civil-registration-ticket-categories'], ['GET', 'national-id-ticket-status-summary'], ['GET', 'civil-registration-ticket-status-summary'],
            ['GET', 'ticket-logs-range'], ['GET', 'yearly-ticket-aggregate'], ['GET', 'admin-dashboard-summary'],
            ['POST', 'request-admin-otp'], ['POST', 'verify-admin-otp'], ['POST', 'send-welcome-email']]) {
            assert.equal((await fetch(`${base}/api/${name}`, { method })).status, 404, `${name} is gone`);
        }
        await stop();
        if (databaseEnv.PSA_DB_DRIVER === 'json') {
            // Installs from before the super admin role store the built-in account as a plain admin.
            fs.writeFileSync(database, fs.readFileSync(database, 'utf8').replace('"role": "superadmin"', '"role": "admin"'));
        }
        await start();
        const restartedAdminLogin = await post('/api/local-login', { email: 'offline@test.local', password: 'OfflineTest123!' });
        const restartedAdminCookie = restartedAdminLogin.headers.get('set-cookie').split(';')[0];
        assert.equal((await restartedAdminLogin.json()).user.role, 'superadmin', 'the built-in admin is upgraded at startup');
        const restartedStaffLogin = await post('/api/local-login', { email: 'staff@test.local', password: 'StaffTest123!' });
        const restartedStaffCookie = restartedStaffLogin.headers.get('set-cookie').split(';')[0];
        const persistedMedia = await (await fetch(base + '/api/kiosk-media')).json();
        assert.equal(persistedMedia.media.length, 1);
        assert.equal(persistedMedia.media[0].id, uploadedMedia.id);
        assert.equal((await fetch(base + `/api/kiosk-media/${uploadedMedia.id}`, {
            method: 'DELETE', headers: { Cookie: restartedStaffCookie }
        })).status, 403);
        assert.equal((await fetch(base + `/api/kiosk-media/${uploadedMedia.id}`, {
            method: 'DELETE', headers: { Cookie: restartedAdminCookie }
        })).status, 200);
        assert.deepEqual((await (await fetch(base + '/api/kiosk-media')).json()).media, []);
        assert.equal(fs.existsSync(path.join(temporary, 'kiosk-media-files', `${uploadedMedia.id}.png`)), false);
        assert.equal((await (await post('/api/local-login', { email: 'staff@test.local', password: 'StaffTest123!' })).json()).success, true);
        assert.deepEqual(await getAnnouncements(), savedLines, 'announcements survive a restart');
        socket = await connect(restartedAdminCookie);
        await event('announcements_updated', () => saveAnnouncements({ lines: [] }, restartedAdminCookie));
        assert.deepEqual(await getAnnouncements(), [], 'an emptied list does not bring back the defaults');
        fs.writeFileSync(path.join(temporary, 'announcements.json'), 'damaged');
        assert.equal((await fetch(base + '/api/announcements')).status, 500);
        const next = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national' }));
        assert.notEqual(next.label, first.label);
        const assignNext = async window => {
            const { waitingQueue } = await event('queue_update', () => socket.emit('request_queue_update'));
            const { id } = waitingQueue.national.find(ticket => ticket.label === next.label);
            const { currentServing } = await event('queue_update', () => socket.emit('assign_ticket', { dept: 'national', window, ticketId: id }), state => state.currentServing.national[window]);
            return currentServing.national[window].averageServiceMs;
        };
        const average = await assignNext('window1');
        assert.ok(average > 0 && average < 40000, 'the average of completed tickets survives a restart');
        await event('queue_update', () => socket.emit('requeue_ticket', { dept: 'national', window: 'window1' }), state => !state.currentServing.national.window1);
        assert.equal(await assignNext('window2'), null, 'each window has its own average');
        await event('queue_update', () => socket.emit('terminate_ticket', { dept: 'national', window: 'window2' }), state => !state.currentServing.national.window2);
        const currentLogs = async () => (await (await fetch(base + '/api/system-logs/ticket_logs', { headers: { Cookie: restartedAdminCookie } })).json()).logs;
        assert.deepEqual((await currentLogs()).filter(log => log.action === 'ISSUED').map(log => log.label).reverse(), [first.label, next.label], 'records survive a restart');
        const typeOf = async label => (await currentLogs()).find(log => log.label === label).customerType;
        const lcroTicket = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'civil', isLcro: true }));
        assert.match(lcroTicket.label, /^LCRO-Client-/);
        assert.equal(await typeOf(lcroTicket.label), 'LCRO');
        const followUpTicket = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national', isUpdating: true }));
        assert.match(followUpTicket.label, /^NID-F-/);
        assert.equal(await typeOf(followUpTicket.label), 'Follow Up');
        const requeued = [];
        for (let count = 0; count < 2; count++) {
            const { label } = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'civil' }));
            state = await event('queue_update', () => socket.emit('request_queue_update'));
            requeued.push(state.waitingQueue.civil.find(ticket => ticket.label === label));
        }
        const [returned, missing] = requeued;
        const inQueue = (state, { id }) => state.waitingQueue.civil.find(ticket => ticket.id === id);
        await event('queue_update', () => {
            for (const { id } of requeued) socket.emit('manual_requeue_waiting_ticket', { dept: 'civil', ticketId: id });
            for (let press = 0; press < 2; press++) socket.emit('acknowledge_requeue_ticket', { dept: 'civil', ticketId: returned.id });
        }, state => inQueue(state, missing)?.requeueTime && !inQueue(state, returned)?.requeueTime);
        state = await event('queue_update', () => {}, state => !inQueue(state, missing));
        assert.ok(inQueue(state, returned), 'an acknowledged ticket stays after the requeue limit');
        assert.equal((await currentLogs()).filter(log => log.action === 'REQUEUED').length, 1, 'pressing twice counts once');
        assert.doesNotMatch(output, /blocked external|blocked DNS|DB Failed/);
        await checkOnlineStatus();
        assert.doesNotMatch(output, /blocked external|blocked DNS|DB Failed/);
    } finally {
        await stop();
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}

test('damaged local database is preserved and startup fails safely', () => {
    const { createLocalDatabase } = require('../server/local-database');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'psa-damaged-'));
    const file = path.join(temporary, 'database.json');
    try {
        fs.writeFileSync(file, '{broken');
        assert.throws(() => createLocalDatabase(file), /Restore a valid backup/);
        assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
