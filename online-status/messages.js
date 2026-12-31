// All customer wording for ticket and seat status, shared by the queue server and the online server.
const STALE_AFTER_MS = 2 * 60 * 1000;
const COME_BACK_AT = 3;
const timeFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });

function formatTime(time) {
    return timeFormat.format(time).replace(/\u202f/g, ' ');
}

function seatText({ status, count }) {
    if (status === 'available') return `At least ${count} free seat${count === 1 ? '' : 's'}`;
    if (status === 'full') return 'No free seats right now. You may wait outside.';
    return 'Seat information unavailable';
}

function aheadText(ahead) {
    if (ahead === 0) return 'You may be next';
    return `About ${ahead} ${ahead === 1 ? 'person' : 'people'} ahead`;
}

// The kiosk speaks casual Tagalog; the online page stays in English.
function kioskSeatText({ status, count }) {
    if (status === 'available') return `May ${count} o higit pang bakanteng upuan`;
    if (status === 'full') return 'Puno na ang mga upuan. Puwede kang maghintay sa labas.';
    return 'Wala pang info sa mga upuan';
}

function kioskAheadText(ahead) {
    if (ahead === 0) return 'Baka ikaw na ang susunod';
    if (ahead === 1) return 'Mga isang tao na lang ang nauuna sa iyo';
    return `Mga ${ahead} tao pa ang nauuna sa iyo`;
}

function ticketMessage(snapshot, receivedAt, code, now) {
    const ticket = snapshot && Object.hasOwn(snapshot.tickets, code) ? snapshot.tickets[code] : null;
    const label = ticket ? ticket.label : '';

    if (!snapshot) return { label, title: 'Not updating', detail: 'Please check with the office.' };
    if (now - receivedAt > STALE_AFTER_MS) {
        return { label, title: 'Not updating', detail: `Please check with the office. Last update: ${formatTime(receivedAt)}.` };
    }
    if (!ticket) return { label, title: 'This ticket is not active', detail: 'If you just got it, wait a few seconds.' };
    if (ticket.state === 'serving') return { label, title: `Go to ${ticket.window}`, detail: 'It is your turn.' };
    if (ticket.state === 'missed') return { label, title: 'You missed your call', detail: `Return before ${formatTime(ticket.returnBy)}.` };
    if (ticket.ahead <= COME_BACK_AT) return { label, title: 'Please come back now', detail: aheadText(ticket.ahead) };

    const { status } = snapshot.seats;
    const detail = status === 'available' ? `${seatText(snapshot.seats)}, you can wait inside.`
        : status === 'full' ? 'No free seats right now, you can wait outside.'
            : 'Seat information unavailable.';
    return { label, title: aheadText(ticket.ahead), detail };
}

module.exports = { seatText, aheadText, kioskSeatText, kioskAheadText, ticketMessage };
