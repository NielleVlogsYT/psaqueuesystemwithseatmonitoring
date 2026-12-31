const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { seatText, aheadText, kioskSeatText, kioskAheadText, ticketMessage } = require('../online-status/messages');
const { createStatusServer } = require('../online-status/server');
const { getSeats, buildSnapshot, createSender, checkStatusUrl } = require('../server/ticket-status');

const ticket = (fields) => ({ seats: { status: 'available', count: 5 }, tickets: { a: { label: 'NID-R-025', ...fields } } });
const say = (snapshot, age = 0) => { const { title, detail } = ticketMessage(snapshot, 1000, 'a', 1000 + age); return [title, detail]; };

test('seat and people-ahead wording', () => {
    assert.equal(seatText({ status: 'available', count: 1 }), 'At least 1 free seat');
    assert.equal(seatText({ status: 'available', count: 5 }), 'At least 5 free seats');
    assert.equal(seatText({ status: 'full', count: 0 }), 'No free seats right now. You may wait outside.');
    assert.equal(seatText({ status: 'unavailable', count: 0 }), 'Seat information unavailable');
    assert.deepEqual([0, 1, 8].map(aheadText), ['You may be next', 'About 1 person ahead', 'About 8 people ahead']);
    assert.deepEqual([['available', 5], ['full', 0], ['unavailable', 0]].map(([status, count]) => kioskSeatText({ status, count })),
        ['May 5 o higit pang bakanteng upuan', 'Puno na ang mga upuan. Puwede kang maghintay sa labas.', 'Wala pang info sa mga upuan']);
    assert.deepEqual([0, 1, 8].map(kioskAheadText), ['Baka ikaw na ang susunod', 'Mga isang tao na lang ang nauuna sa iyo', 'Mga 8 tao pa ang nauuna sa iyo']);
});

test('ticket messages follow the priority order in the design', () => {
    const waiting = ticket({ state: 'waiting', ahead: 8 });
    assert.deepEqual(say(waiting), ['About 8 people ahead', 'At least 5 free seats, you can wait inside.']);
    assert.deepEqual(say({ ...waiting, seats: { status: 'full', count: 0 } }), ['About 8 people ahead', 'No free seats right now, you can wait outside.']);
    assert.deepEqual(say({ ...waiting, seats: { status: 'unavailable', count: 0 } }), ['About 8 people ahead', 'Seat information unavailable.']);
    assert.deepEqual(say({ ...ticket({ state: 'waiting', ahead: 3 }), seats: { status: 'full', count: 0 } }), ['Please come back now', 'About 3 people ahead']);
    assert.equal(say(ticket({ state: 'waiting', ahead: 4 }))[0], 'About 4 people ahead');
    assert.equal(say(ticket({ state: 'serving', window: 'Window 2' }))[0], 'Go to Window 2');
    const returnBy = Date.parse('2026-12-29T02:42:00Z');
    assert.deepEqual(say(ticket({ state: 'missed', returnBy })), ['You missed your call', 'Return before 10:42 AM.']);
});

test('stale updates win over ticket state, and unknown tickets are explained', () => {
    const serving = ticket({ state: 'serving', window: 'Window 2' });
    assert.equal(say(serving, 120000)[0], 'Go to Window 2');
    assert.equal(say(serving, 120001)[0], 'Not updating');
    assert.match(say(serving, 120001)[1], /^Please check with the office\. Last update: \d{1,2}:\d{2} [AP]M\.$/);
    assert.deepEqual(ticketMessage(null, 0, 'a', 1000), { label: '', title: 'Not updating', detail: 'Please check with the office.' });
    assert.deepEqual(ticketMessage(serving, 1000, 'b', 1000), { label: '', title: 'This ticket is not active',
        detail: 'If you just got it, wait a few seconds.' });
});

test('online server accepts only keyed updates and shows one ticket at a time', async () => {
    const server = createStatusServer('status-test-key').listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const code = '0123456789abcdef';
    const update = (body, key = 'status-test-key') => fetch(`${base}/api/update`, { method: 'POST', headers: { 'X-Status-Key': key }, body });
    const status = async () => (await fetch(`${base}/api/status/${code}`)).json();
    // fetch tidies ".." out of the address, so this sends the path as written.
    const rawStatus = (path) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    try {
        assert.equal((await status()).title, 'Not updating');
        const snapshot = { seats: { status: 'full', count: 0 }, tickets: {
            [code]: { label: 'NID-R-001', state: 'waiting', ahead: 9 },
            fedcba9876543210: { label: 'CR-R-777', state: 'waiting', ahead: 2 }
        } };
        assert.equal((await update(JSON.stringify(snapshot), 'wrong')).status, 401);
        assert.equal((await update('{broken')).status, 400);
        for (const body of ['{}', 'null', '{"seats":{}}']) assert.equal((await update(body)).status, 400);
        assert.equal((await update('x'.repeat(1024 * 1024 + 1))).status, 413);
        assert.equal((await status()).title, 'Not updating', 'refused updates change nothing');

        assert.equal((await update(JSON.stringify(snapshot))).status, 204);
        const response = await fetch(`${base}/api/status/${code}`);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const text = await response.text();
        assert.equal(JSON.parse(text).label, 'NID-R-001');
        assert.equal(JSON.parse(text).title, 'About 9 people ahead');
        assert.doesNotMatch(text, /CR-R-777/);

        for (const path of ['/api/status/__proto__', '/../messages.js', '/messages.js', '/t/short', '/']) {
            assert.equal(await rawStatus(path), 404, path);
        }
        const page = await fetch(`${base}/t/${code}`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-type'), /text\/html/);
        assert.doesNotMatch(await page.text(), /<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('seat readings expire after 60 seconds', () => {
    assert.deepEqual(getSeats(null, 0), { status: 'unavailable', count: 0 });
    assert.deepEqual(getSeats({ free: 5, at: 0 }, 60000), { status: 'available', count: 5 });
    assert.deepEqual(getSeats({ free: 0, at: 0 }, 60000), { status: 'full', count: 0 });
    assert.deepEqual(getSeats({ free: 5, at: 0 }, 60001), { status: 'unavailable', count: 0 });
});

test('snapshot counts the right list and leaves private fields out', () => {
    const seats = { status: 'full', count: 0 };
    const queueStore = {
        waiting: { civil: [], national: [
            { id: '1', label: 'NID-R-001', isPriority: false },
            { id: '2', label: 'NID-P-001', isPriority: true, code: 'p' },
            { id: '3', label: 'NID-F-001', isPriority: false, code: 'f' },
            { id: '4', label: 'NID-R-002', isPriority: false, code: 'm', requeueTime: 1000 }
        ] },
        currentServing: { national: { window1: null }, civil: { window2: { id: '5', label: 'CR-R-001', code: 's' }, window1: { id: '6', label: 'CR-R-000' } } }
    };
    assert.deepEqual(buildSnapshot(queueStore, seats, (dept, window) => `${dept} ${window}`), { seats, tickets: {
        p: { label: 'NID-P-001', state: 'waiting', ahead: 0 },
        f: { label: 'NID-F-001', state: 'waiting', ahead: 1 },
        m: { label: 'NID-R-002', state: 'missed', returnBy: 601000 },
        s: { label: 'CR-R-001', state: 'serving', window: 'civil window2' }
    } });
});

test('online sending needs a key and a secure address', () => {
    const quiet = { warn() {} };
    assert.equal(checkStatusUrl('', 'key', quiet), '');
    assert.equal(checkStatusUrl('https://status.example', '', quiet), '');
    assert.equal(checkStatusUrl('http://status.example', 'key', quiet), '');
    assert.equal(checkStatusUrl('not a url', 'key', quiet), '');
    assert.equal(checkStatusUrl('https://status.example/', 'key', quiet), 'https://status.example');
    assert.equal(checkStatusUrl('http://127.0.0.1:8080', 'key', quiet), 'http://127.0.0.1:8080');
});

function senderWith(send) {
    const state = { time: 0, value: 1, calls: [] };
    const sender = createSender({ url: 'https://status.example', key: 'k', getSnapshot: () => ({ value: state.value }), now: () => state.time,
        log: { warn() {}, log() {} }, send: (url, options) => { state.calls.push({ url, options }); return send(state.calls.length); } });
    const at = (time) => { state.time = time; return sender.tick(); };
    return { state, sender, at };
}

test('sender sends changes, then a heartbeat after 30 seconds', async () => {
    const { state, at } = senderWith(async () => ({ ok: true }));
    await at(0);
    await at(5000);
    assert.equal(state.calls.length, 1, 'nothing new to send');
    assert.equal(state.calls[0].url, 'https://status.example/api/update');
    assert.equal(state.calls[0].options.headers['X-Status-Key'], 'k');
    state.value = 2;
    await at(10000);
    assert.equal(state.calls.length, 2);
    await at(39999);
    assert.equal(state.calls.length, 2);
    await at(40000);
    assert.equal(state.calls.length, 3);
});

test('sender retries with the newest snapshot after a failure', async () => {
    const { state, at } = senderWith(async (call) => {
        if (call === 1) throw new Error('no internet');
        return { ok: call > 2, status: 500 };
    });
    await at(0);
    state.value = 2;
    await at(5000);
    state.value = 3;
    await at(10000);
    assert.equal(state.calls.length, 3);
    assert.deepEqual(JSON.parse(state.calls[2].options.body), { value: 3 });
});

test('sender never overlaps', async () => {
    let finish;
    const { state, at } = senderWith(() => new Promise(resolve => { finish = resolve; }));
    const first = at(0);
    state.value = 2;
    await at(5000);
    assert.equal(state.calls.length, 1);
    assert.ok(state.calls[0].options.signal instanceof AbortSignal);
    finish({ ok: true });
    await first;
    const second = at(10000);
    assert.equal(state.calls.length, 2, 'sends again once the first has finished');
    finish({ ok: true });
    await second;
});
