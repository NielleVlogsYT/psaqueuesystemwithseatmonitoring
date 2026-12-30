// Turns the live queue into the small snapshot that customers' phones may see, and sends it online.
const SEAT_READING_TTL_MS = 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const REQUEUE_LIMIT_MS = 10 * 60 * 1000;

function getSeats(reading, now) {
    if (!reading || now - reading.at > SEAT_READING_TTL_MS) return { status: 'unavailable', count: 0 };
    return { status: reading.free > 0 ? 'available' : 'full', count: reading.free };
}

function countAhead(queue, ticket) {
    return queue.slice(0, queue.indexOf(ticket)).filter((other) => other.isPriority === ticket.isPriority).length;
}

// Tickets issued before this feature have no code: they are left out, but still count as people ahead.
function buildSnapshot(queueStore, seats, getWindowName) {
    const tickets = {};
    for (const windows of Object.values(queueStore.currentServing)) {
        for (const [windowKey, ticket] of Object.entries(windows)) {
            if (ticket?.code) tickets[ticket.code] = { label: ticket.label, state: 'serving', window: getWindowName(windowKey) };
        }
    }
    // Second, because a ticket being requeued is briefly in both places.
    for (const queue of Object.values(queueStore.waiting)) {
        for (const ticket of queue) {
            if (!ticket.code) continue;
            tickets[ticket.code] = ticket.requeueTime
                ? { label: ticket.label, state: 'missed', returnBy: ticket.requeueTime + REQUEUE_LIMIT_MS }
                : { label: ticket.label, state: 'waiting', ahead: countAhead(queue, ticket) };
        }
    }
    return { seats, tickets };
}

// Returns the address to use, or '' when online sending must stay off.
function checkStatusUrl(url, key, log = console) {
    if (!url || !key) return '';
    if (URL.canParse(url)) {
        const { protocol, hostname } = new URL(url);
        if (protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname))) return url.replace(/\/+$/, '');
    }
    log.warn('Online ticket status is off: STATUS_PAGE_URL must start with https://');
    return '';
}

function createSender({ url, key, getSnapshot, send = fetch, now = Date.now, log = console }) {
    let sending = false;
    let failing = false;
    let accepted = null;
    let acceptedAt = 0;

    async function tick() {
        if (sending) return;
        sending = true;
        try {
            const body = JSON.stringify(getSnapshot());
            const time = now();
            if (body === accepted && time - acceptedAt < HEARTBEAT_MS) return;
            const response = await send(`${url}/api/update`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Status-Key': key },
                body,
                redirect: 'error', // a redirect would hand the key to another address
                signal: AbortSignal.timeout(4000)
            });
            if (!response.ok) throw new Error(`status ${response.status}`);
            accepted = body;
            acceptedAt = time;
            if (failing) log.log('Online ticket status is updating again.');
            failing = false;
        } catch (err) {
            if (!failing) log.warn(`Online ticket status is not updating: ${err.message}`);
            failing = true;
        } finally {
            sending = false;
        }
    }

    return { tick };
}

module.exports = { getSeats, countAhead, buildSnapshot, checkStatusUrl, createSender };
