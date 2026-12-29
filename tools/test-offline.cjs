const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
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
        resultContent: { innerHTML: '' },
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
    let child, socket, base;
    let output = '';
    async function start() {
        output = '';
        child = spawn(process.execPath, ['--require', path.join(__dirname, 'offline-network-guard.cjs'), 'server.js'], {
            cwd: root, windowsHide: true,
            env: { ...process.env, PORT: '0', HOST: '127.0.0.1', LOCAL_DB_PATH: database,
                KIOSK_MEDIA_MANIFEST: path.join(temporary, 'kiosk-media.json'),
                KIOSK_MEDIA_DIRECTORY: path.join(temporary, 'kiosk-media-files'),
                LOCAL_MODE: '0', PSA_LOCAL_MODE: '0',
                LOCAL_ADMIN_EMAIL: 'offline@test.local', LOCAL_ADMIN_PASSWORD: 'OfflineTest123!', ...databaseEnv },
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
        if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
    }
    async function post(url, body) {
        return fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }
    async function event(name, action, accept = () => true) {
        const pending = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`Missing ${name}`)), 4000);
            const listener = data => {
                if (!accept(data)) return;
                socket.off(name, listener);
                clearTimeout(timeout);
                resolve(data);
            };
            socket.on(name, listener);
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
        await post('/api/set-role', { email: 'edit@test.local', role: 'controller', localPassword: 'InitialTest123!' });
        await post('/api/set-role', { email: 'staff@test.local', role: 'controller', localPassword: 'StaffTest123!' });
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
        await post('/api/set-role', { email: 'staff@test.local', role: 'controller', localPassword: 'StaffTest123!' });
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
        socket = io(base, { transports: ['websocket'], autoConnect: false });
        await event('connect', () => socket.connect());
        const repeatedVoice = await event('repeat_voice', () => socket.emit('repeat_voice', {
            ticketNumber: 'NID-R-001', windowName: 'Window 1'
        }));
        assert.deepEqual(repeatedVoice, { ticketNumber: 'NID-R-001', windowName: 'Window 1' });
        const first = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national' }));
        let state = await event('queue_update', () => socket.emit('request_queue_update'));
        const ticket = state.waitingQueue.national.find(ticket => ticket.label === first.label);
        assert.ok(ticket);
        const nationalCategories = await (await fetch(base + '/api/national-id-ticket-categories?liveOnly=true')).json();
        assert.deepEqual({ regular: nationalCategories.regular, priority: nationalCategories.priority, updating: nationalCategories.updating },
            { regular: 1, priority: 0, updating: 0 });
        const civilCategories = await (await fetch(base + '/api/civil-registration-ticket-categories?liveOnly=true')).json();
        assert.deepEqual({ regular: civilCategories.regular, priority: civilCategories.priority, lcro: civilCategories.lcro },
            { regular: 0, priority: 0, lcro: 0 });
        state = await event('queue_update', () => socket.emit('assign_ticket', { dept: 'national', window: 'window1', ticketId: ticket.id }), state => state.currentServing.national.window1?.label === first.label);
        assert.equal(state.currentServing.national.window1.label, first.label);
        state = await event('queue_update', () => socket.emit('complete_ticket', { dept: 'national', window: 'window1' }));
        assert.equal(state.currentServing.national.window1, null);
        const summary = await (await fetch(base + '/api/admin-dashboard-summary')).json();
        const currentPhMonth = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCMonth();
        assert.equal(summary.success, true);
        assert.equal(summary.nationalToday, 1);
        assert.equal(summary.civilToday, 0);
        assert.equal(summary.servedToday, 1);
        assert.equal(summary.allTimeTransactions, 1);
        assert.equal(summary.monthlyNational[currentPhMonth], 1);
        assert.equal(summary.monthlyCivil[currentPhMonth], 0);
        const logs = await (await fetch(base + '/api/system-logs/ticket_logs')).json();
        assert.match(JSON.stringify(logs), /COMPLETED/);
        const phToday = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const rangedLogs = await (await fetch(`${base}/api/system-logs/ticket_logs?startDate=${phToday}&endDate=${phToday}`)).json();
        assert.equal(rangedLogs.success, true);
        assert.ok(rangedLogs.logs.some(log => log.action === 'COMPLETED'));
        assert.equal((await fetch(`${base}/api/system-logs/ticket_logs?startDate=invalid&endDate=${phToday}`)).status, 400);
        assert.equal((await fetch(`${base}/api/system-logs/ticket_logs?startDate=${phToday}&endDate=2020-01-01`)).status, 400);
        assert.equal((await fetch(base + '/api/daily-transactions')).status, 200);
        await stop();
        await start();
        const restartedAdminLogin = await post('/api/local-login', { email: 'offline@test.local', password: 'OfflineTest123!' });
        const restartedAdminCookie = restartedAdminLogin.headers.get('set-cookie').split(';')[0];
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
        socket = io(base, { transports: ['websocket'], autoConnect: false });
        await event('connect', () => socket.connect());
        const next = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national' }));
        assert.notEqual(next.label, first.label);
        const restartedSummary = await (await fetch(base + '/api/admin-dashboard-summary')).json();
        assert.equal(restartedSummary.nationalToday, 2);
        assert.equal(restartedSummary.servedToday, 1);
        assert.equal(restartedSummary.allTimeTransactions, 2);
        assert.equal(restartedSummary.monthlyNational[currentPhMonth], 2);
        const lcroTicket = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'civil', isLcro: true }));
        assert.match(lcroTicket.label, /^LCRO-Client-/);
        const lcroCategories = await (await fetch(base + '/api/civil-registration-ticket-categories?liveOnly=true')).json();
        assert.deepEqual({ regular: lcroCategories.regular, priority: lcroCategories.priority, lcro: lcroCategories.lcro },
            { regular: 0, priority: 0, lcro: 1 });
        const followUpTicket = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national', isUpdating: true }));
        assert.match(followUpTicket.label, /^NID-F-/);
        const followUpCategories = await (await fetch(base + '/api/national-id-ticket-categories?liveOnly=true')).json();
        assert.equal(followUpCategories.updating, 1);
        assert.doesNotMatch(output, /blocked external|blocked DNS|DB Failed/);
    } finally {
        await stop();
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}

test('damaged local database is preserved and startup fails safely', () => {
    const { createLocalDatabase } = require('../local-database');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'psa-damaged-'));
    const file = path.join(temporary, 'database.json');
    try {
        fs.writeFileSync(file, '{broken');
        assert.throws(() => createLocalDatabase(file), /Restore a valid backup/);
        assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
