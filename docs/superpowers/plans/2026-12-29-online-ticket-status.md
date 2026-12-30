# Online Ticket Status Implementation Plan (Part 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A customer scans a QR code on the kiosk screen and follows their ticket and the free-seat status from any phone, with the seat number supplied by hand until the camera exists.

**Architecture:** The queue server builds a small snapshot (random ticket codes, positions, seat status) and pushes it to a separate online server. That online server keeps only the newest snapshot in memory and answers phones. The queue server never accepts connections from customers' phones.

**Tech Stack:** Node.js (CommonJS), Express 5, Socket.IO, `node:test`, new dependency `qrcode`. The online server uses only Node built-ins.

**Spec:** `docs/superpowers/specs/2026-12-29-seat-monitoring-status-page-design.md`

**Not in this part:** printing, camera, detector, choosing and setting up the online host.

## Global Constraints

- Keep the repo CommonJS. Do not add `"type": "module"`.
- `qrcode` is the only new dependency.
- Online sending is off unless both `STATUS_PAGE_URL` and `STATUS_PAGE_KEY` are set. With it off, the kiosk shows no QR code and still closes the result after 5 seconds.
- Only ticket numbers, random codes, windows, seat counts and times leave the office. No ticket `id`, names or emails.
- A camera, internet or QR failure must never stop a ticket from being issued or called.
- Timings: seat result expires after 60 s; send at most every 5 s and at least every 30 s; page checks every 10 s; page is stale after 2 minutes; "come back" at 3 or fewer ahead; a missed ticket expires 10 minutes after `requeueTime`.
- Times shown to customers use `Asia/Manila`.
- Secret keys are compared with `crypto.timingSafeEqual` and never logged.

## Before Task 1

The working copy holds uncommitted login-protection work in `server.js`, `tools/test-offline.cjs` and several pages. It is not part of this plan. Its owner commits it first, so that this plan's commits do not mix with it. `npm test` must pass before starting (6 pass, 1 MySQL test skipped).

## Files

| File | Responsibility |
|---|---|
| `online-status/messages.js` (new) | All customer wording. Used by both servers. |
| `online-status/server.js` (new) | Receives snapshots, answers phones |
| `online-status/index.html` (new) | The customer's page |
| `online-status/package.json` (new) | Lets the folder be hosted by itself |
| `ticket-status.js` (new) | Seat reading, snapshot, sender |
| `server.js` | Ticket codes, seat endpoint, wiring |
| `public/js/kiosk.js`, `public/getTicketNumberV2.html`, `public/css/kiosk.css` | Kiosk display |
| `tools/test-ticket-status.cjs` (new) | Tests for the new modules |
| `tools/test-offline.cjs` | Server and kiosk integration tests |

## Review Focus

1. The phone opens the link before the first update arrives: it is told to wait a few seconds, not that the ticket is dead (Task 1).
2. The online server restarts and has no snapshot: "Not updating", not "not active" (Task 2).
3. The office internet hangs instead of failing: sends time out and never overlap (Task 4).
4. Tickets already waiting before the upgrade have no code: they are left out without an error, but still count as people ahead (Task 3).
5. The kiosk loses its connection to the server: the seat text changes to unavailable (Task 5).

---

### Task 1: Customer messages

**Files:** Create `online-status/messages.js`, `tools/test-ticket-status.cjs`. Modify `package.json`.

**Interfaces, produced:**
- `seatText(seats) -> string`, where `seats = { status: 'available'|'full'|'unavailable', count: number }`
- `aheadText(ahead: number) -> string`
- `ticketMessage(snapshot, receivedAt: number, code: string, now: number) -> { label: string, title: string, detail: string }`
- Snapshot shape used everywhere: `{ seats, tickets: { [code]: { label, state: 'waiting'|'serving'|'missed', ahead?: number, window?: string, returnBy?: number } } }`. Times are epoch milliseconds.

- [ ] **Step 1: Write the failing tests**

```js
const ticket = (fields) => ({ seats: { status: 'available', count: 5 }, tickets: { a: { label: 'NID-R-025', ...fields } } });
const say = (snapshot, age = 0) => { const { title, detail } = ticketMessage(snapshot, 1000, 'a', 1000 + age); return [title, detail]; };

test('seat and people-ahead wording', () => {
    assert.equal(seatText({ status: 'available', count: 1 }), 'At least 1 free seat');
    assert.equal(seatText({ status: 'available', count: 5 }), 'At least 5 free seats');
    assert.equal(seatText({ status: 'full', count: 0 }), 'No free seats right now. You may wait outside.');
    assert.equal(seatText({ status: 'unavailable', count: 0 }), 'Seat information unavailable');
    assert.deepEqual([0, 1, 8].map(aheadText), ['You may be next', 'About 1 person ahead', 'About 8 people ahead']);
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
```

- [ ] **Step 2: Run** `node --test tools/test-ticket-status.cjs`. Expected: FAIL, cannot find `messages.js`.
- [ ] **Step 3: Implement the three functions.** Format times with `Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })`. Replace any narrow no-break space (`\u202f`) in the result with a normal space.
- [ ] **Step 4:** Set the `test` script to `node --test tools/test-offline.cjs tools/test-ticket-status.cjs`. Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add customer ticket status messages`.

---

### Task 2: Online status server and page

**Files:** Create `online-status/server.js`, `online-status/index.html`, `online-status/package.json`. Test in `tools/test-ticket-status.cjs`.

**Interfaces:**
- Consumes: `ticketMessage` from Task 1.
- Produces: `createStatusServer(key: string) -> http.Server`, not yet listening. When run directly, it reads `STATUS_PAGE_KEY` and `PORT` (default 8080), and exits with an error if the key is missing.
- Routes:

| Request | Response |
|---|---|
| `POST /api/update` with header `X-Status-Key` and a snapshot as JSON | 204. Wrong key 401, bad JSON or missing `seats`/`tickets` 400, over 1 MB 413 |
| `GET /api/status/<code>` | 200 with the `ticketMessage` result, `Cache-Control: no-store` |
| `GET /t/<code>` | `index.html` |
| Anything else | 404 |

A code is exactly 16 lowercase hex characters. Anything else is a 404.

- [ ] **Step 1: Write the failing test** `online server accepts only keyed updates and shows one ticket at a time`. Listen on port 0 of `127.0.0.1`, with code `'0123456789abcdef'`, and assert:
  - Status before any update has the title `Not updating`.
  - An update with a wrong key is 401, `{broken` is 400, `{}` is 400, and a body over 1 MB is 413. The title is still `Not updating` after all four.
  - A good update is 204. The status then has the right label and title, and the response text does not contain a second ticket's label from the same snapshot.
  - `GET /api/status/__proto__` and `GET /../messages.js` are 404.
  - `GET /t/0123456789abcdef` is 200 with `text/html`, and the HTML has no `http://` or `https://` script or stylesheet.
- [ ] **Step 2: Run it.** Expected: FAIL, cannot find `server.js`.
- [ ] **Step 3: Implement the server** with `node:http`. Keep the snapshot and its arrival time (`Date.now()` on this server, so a wrong clock on the Pi does not matter) in two variables. Add the comment `// shortcut: memory only, one instance; the Pi refills it within 30 s of a restart`.
- [ ] **Step 4: Implement the page.** Plain HTML, CSS and script in one file, readable on a small phone:
  - Shows the PSA Queuing name, ticket number, title (largest text, `aria-live="polite"`) and detail.
  - Loads `/api/status/<code>` at once, every 10 seconds, and on `visibilitychange` when it becomes visible.
  - Writes values with `textContent` only.
  - If a request fails, keeps the last message and adds `No connection. This may be out of date.`
  - Always shows: `Keep checking this page. It cannot alert you when your phone is locked.` and `If you miss your call, you have 10 minutes to return.`
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: add online ticket status server and page`.

---

### Task 3: Seat reading, ticket codes and snapshot

**Files:** Create `ticket-status.js`. Modify `server.js` (config block, `issue_ticket`, `io.on('connection')`, routes). Test in both test files.

**Interfaces:**
- Consumes: `seatText`, `aheadText` from Task 1.
- Produces, in `ticket-status.js`:
  - `getSeats(reading: { free: number, at: number } | null, now: number) -> seats`
  - `countAhead(queue: ticket[], ticket) -> number`: tickets before it in the array with the same `isPriority`
  - `buildSnapshot(queueStore, seats, getWindowName) -> snapshot`
- Produces, in `server.js`:
  - Every new ticket has `code: crypto.randomBytes(8).toString('hex')`.
  - `ticket_assigned` also carries `aheadText`.
  - `POST /api/seat-count` with header `X-Seat-Key` and body `{ "free": 5 }` -> 204. This is how the seat number is set by hand now, and how the detector will send it later. Wrong key, or no `SEAT_KEY` set: 401. `free` not a whole number from 0 to 500: 400.
  - Socket event `seat_status` with `{ text }`, sent to each new connection and to everyone when the text changes. A 5-second interval catches readings that expire.

- [ ] **Step 1: Write the failing unit tests**

```js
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
        currentServing: { national: { window1: null }, civil: { window2: { id: '5', label: 'CR-R-001', code: 's' } } }
    };
    assert.deepEqual(buildSnapshot(queueStore, seats, () => 'Window 2'), { seats, tickets: {
        p: { label: 'NID-P-001', state: 'waiting', ahead: 0 },
        f: { label: 'NID-F-001', state: 'waiting', ahead: 1 },
        m: { label: 'NID-R-002', state: 'missed', returnBy: 601000 },
        s: { label: 'CR-R-001', state: 'serving', window: 'Window 2' }
    } });
});
```

- [ ] **Step 2: Extend `runOfflineScenario`.** Add `SEAT_KEY: 'seat-test-key'` to the server's environment. Assert:
  - `/api/seat-count` returns 401 without the key, and 400 for `-1`, `1.5`, `'5'` and `501`.
  - With the key and `{ free: 4 }` it returns 204, and the kiosk socket receives `seat_status` with `At least 4 free seats`.
  - `ticket_assigned` has an `aheadText`, and has no `statusUrl` or `qrSvg` (sending is off in this test).
- [ ] **Step 3: Run** `npm test`. Expected: the new assertions FAIL.
- [ ] **Step 4: Implement** `ticket-status.js` and the `server.js` changes. Existing `getWindowName` is the window name source.
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: track free seats and ticket status`.

---

### Task 4: Sending updates and making the QR code

**Files:** Modify `ticket-status.js`, `server.js`, `package.json`, `package-lock.json`, `OFFLINE-SETUP.md`. Test in both test files.

**Interfaces:**
- Consumes: `buildSnapshot`, `getSeats` (Task 3) and `POST /api/update` (Task 2).
- Produces:
  - `createSender({ url, key, getSnapshot, send = fetch, now = Date.now }) -> { tick(): Promise<void> }`. The server calls `tick()` every 5 seconds.
  - `ticket_assigned` also carries `statusUrl` (`<STATUS_PAGE_URL>/t/<code>`) and `qrSvg`, only when sending is on.

`tick()` rules: do nothing while a send is still running; send if the snapshot's JSON differs from the last one accepted, or if 30 seconds have passed since then; count only an `ok` response as accepted; use `AbortSignal.timeout(4000)`; never throw. Log a failure once, and log again when sending recovers. Comparing the JSON means none of the existing queue handlers need changing.

- [ ] **Step 1: Write the failing tests** with a fake `send` and `now`:
  - `sender sends changes, then a heartbeat after 30 seconds`: tick at 0 sends; the same snapshot at 5000 does not; a changed one at 10000 does; unchanged at 39999 does not; unchanged at 40000 does.
  - `sender retries with the newest snapshot after a failure`: a rejected send and a 500 response both leave `tick()` resolved, and the next tick sends the current snapshot.
  - `sender never overlaps`: with a send that has not finished, a second `tick()` makes no second call. The first call was given an `AbortSignal`.
- [ ] **Step 2: Add an integration test** `kiosk ticket reaches the online page`. Start `createStatusServer('status-test-key')` on `127.0.0.1`, start `server.js` with `STATUS_PAGE_URL` and `STATUS_PAGE_KEY` pointing to it, and issue a ticket. Assert that `statusUrl` ends in `/t/` plus 16 hex characters, that `qrSvg` starts with `<svg`, and that within 7 seconds the online status shows that ticket's label. To reuse them, make the scenario's start and stop helpers accept extra environment values.
- [ ] **Step 3: Run** `npm test`. Expected: the new tests FAIL.
- [ ] **Step 4: Run** `npm install qrcode`, then implement. Make the QR code with `await QRCode.toString(statusUrl, { type: 'svg', margin: 4 })` inside its own `try/catch`: if it fails, log it and send the ticket without `statusUrl` and `qrSvg`. At startup, turn sending off and log why if the URL is not `https:`, unless its host is `localhost` or `127.0.0.1`.
- [ ] **Step 5: Document** in `OFFLINE-SETUP.md`: the three variables (`STATUS_PAGE_URL`, `STATUS_PAGE_KEY`, `SEAT_KEY`), that sending is off by default, exactly what leaves the office, and the command for setting a test seat number. Correct the sentence that says no internet is ever required: ticketing needs none, the optional online page does.
- [ ] **Step 6: Run** `npm test`. Expected: PASS, and the offline scenario still reports no blocked external connection.
- [ ] **Step 7: Commit** `feat: send ticket status online and create QR codes`.

---

### Task 5: Kiosk display

**Files:** Modify `public/getTicketNumberV2.html`, `public/js/kiosk.js`, `public/css/kiosk.css`. Test in `tools/test-offline.cjs`.

**Interfaces, consumed:** `seat_status { text }`, and `ticket_assigned { ..., aheadText, statusUrl?, qrSvg? }`.

What the customer sees after getting a ticket:

```
Ticket Issued!
NID-R-025
About 6 people ahead
No free seats right now. You may wait outside.
[QR]  Scan to follow your number.
Please return when 3 people are ahead of you.
If you miss your call, you have 10 minutes to return.
[Done]
```

- [ ] **Step 1: Write the failing test** `kiosk shows seats and keeps the QR code up longer`, using the existing `vm` setup:
  - `seat_status` sets the text of `#seatStatus`; `disconnect` sets it to `Seat information unavailable`.
  - A ticket with `qrSvg` puts the SVG, `aheadText` and the seat text in `resultContent`, and sets a 30000 ms timer.
  - A ticket without `qrSvg` shows no scan text and keeps the 5000 ms timer.
- [ ] **Step 2: Run** `npm test`. Expected: the new test FAILS.
- [ ] **Step 3: Implement.** Add `<p id="seatStatus" class="seat-status" role="status">Seat information unavailable</p>` under the "Select a service" line. The "Resetting in" text shows the real number of seconds. Show the QR code at 200 px or larger on a white background.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Check it for real.** Start the online server and the queue server with a temporary JSON database, set the seat number to 5, then 0, then wait 60 seconds. At 1280x800 and at phone size, check that the kiosk result fits without scrolling, the QR code opens the right page, and calling, requeuing and completing the ticket each change the page.
- [ ] **Step 6: Commit** `feat: show seats and ticket QR code on the kiosk`.

---

## After this part

- Choose a host that keeps one Node process running. Its address goes into `STATUS_PAGE_URL`. Setting it up needs the team's account and PSA's permission to use their internet.
- Update `Projects/PSAQueue/Memory.md` in the Obsidian vault.
