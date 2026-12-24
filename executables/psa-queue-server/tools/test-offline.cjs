const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { io } = require(path.join(path.dirname(require.resolve('socket.io')), '../client-dist/socket.io.js'));
const root = path.resolve(__dirname, '..');

test('local assets, accounts, queue operations and restart work without external connections', { timeout: 40000 }, async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'psa-offline-'));
    const database = path.join(temporary, 'database.json');
    let child, socket, base;
    let output = '';
    async function start() {
        output = '';
        child = spawn(process.execPath, ['--require', path.join(__dirname, 'offline-network-guard.cjs'), 'server.js'], {
            cwd: root, windowsHide: true,
            env: { ...process.env, PORT: '0', HOST: '127.0.0.1', LOCAL_DB_PATH: database,
                LOCAL_MODE: '0', PSA_LOCAL_MODE: '0',
                LOCAL_ADMIN_EMAIL: 'offline@test.local', LOCAL_ADMIN_PASSWORD: 'OfflineTest123!' },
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
        await post('/api/set-role', { email: 'staff@test.local', role: 'controller', localPassword: 'StaffTest123!' });
        const staffLogin = await post('/api/local-login', { email: 'staff@test.local', password: 'StaffTest123!' });
        const staffCookie = staffLogin.headers.get('set-cookie').split(';')[0];
        await post('/api/set-role', { email: 'edit@test.local', role: 'controller', localPassword: 'InitialTest123!' });
        const editBody = JSON.stringify({ oldEmail: 'edit@test.local', email: 'renamed@test.local', password: 'UpdatedTest123!' });
        const editRequest = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: editBody
        };
        assert.equal((await fetch(base + '/api/update-user', { ...editRequest, headers: { 'Content-Type': 'application/json' }, })).status, 401);
        assert.equal((await fetch(base + '/api/update-user', { ...editRequest, headers: { ...editRequest.headers, Cookie: staffCookie } })).status, 403);
        assert.equal((await fetch(base + '/api/update-user', editRequest)).status, 200);
        assert.equal((await (await post('/api/local-login', { email: 'renamed@test.local', password: 'UpdatedTest123!' })).json()).success, true);
        assert.equal((await post('/api/local-login', { email: 'edit@test.local', password: 'InitialTest123!' })).status, 401);
        await fetch(base + '/api/local-logout', { method: 'POST', headers: { Cookie: adminCookie } });
        assert.equal((await fetch(base + '/api/update-user', editRequest)).status, 401);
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
        const first = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national' }));
        let state = await event('queue_update', () => socket.emit('request_queue_update'));
        const ticket = state.waitingQueue.national.find(ticket => ticket.label === first.label);
        assert.ok(ticket);
        state = await event('queue_update', () => socket.emit('assign_ticket', { dept: 'national', window: 'window1', ticketId: ticket.id }), state => state.currentServing.national.window1?.label === first.label);
        assert.equal(state.currentServing.national.window1.label, first.label);
        state = await event('queue_update', () => socket.emit('complete_ticket', { dept: 'national', window: 'window1' }));
        assert.equal(state.currentServing.national.window1, null);
        const logs = await (await fetch(base + '/api/system-logs/ticket_logs')).json();
        assert.match(JSON.stringify(logs), /COMPLETED/);
        assert.equal((await fetch(base + '/api/daily-transactions')).status, 200);
        await stop();
        await start();
        assert.equal((await (await post('/api/local-login', { email: 'staff@test.local', password: 'StaffTest123!' })).json()).success, true);
        socket = io(base, { transports: ['websocket'], autoConnect: false });
        await event('connect', () => socket.connect());
        const next = await event('ticket_assigned', () => socket.emit('issue_ticket', { dept: 'national' }));
        assert.notEqual(next.label, first.label);
        assert.doesNotMatch(output, /blocked external|blocked DNS|DB Failed/);
    } finally {
        await stop();
        fs.rmSync(temporary, { recursive: true, force: true });
    }
});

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
