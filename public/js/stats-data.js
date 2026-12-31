// Ticket calculations for the statistics page and its Excel export. Also loaded by tests/test-stats.cjs.
(function (root) {
    const PH_OFFSET_MS = 8 * 60 * 60 * 1000;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const TYPES = ['Regular', 'Priority', 'Follow Up', 'LCRO'];
    const RESULTS = ['Completed', 'Terminated', 'No-show', 'Unfinished'];
    const DEPARTMENTS = { national: 'National ID', civil: 'Civil Registration' };
    const WINDOWS = { window1: 'Window 1', window2: 'Window 2', window3: 'Window 3', priorityWindow: 'Priority Window' };
    const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const ENDINGS = { COMPLETED: 'Completed', TERMINATED: 'Terminated', AUTO_TERMINATED_AFTER_REQUEUE: 'No-show' };
    const REQUEUES = ['PENDING_REQUEUE', 'MANUALLY_REQUEUED', 'REQUEUED'];

    // Philippine clock time, readable with the getUTC... methods.
    const toPh = time => new Date(new Date(time).getTime() + PH_OFFSET_MS);
    const toPhDay = time => toPh(time).toISOString().slice(0, 10);
    const dayDate = day => new Date(`${day}T00:00:00Z`);
    const addDays = (day, count) => new Date(dayDate(day).getTime() + count * DAY_MS).toISOString().slice(0, 10);
    const weekdayIndex = day => (dayDate(day).getUTCDay() + 6) % 7;
    const formatDay = (day, options) => dayDate(day).toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
    const formatHour = hour => `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;

    function getType(log) {
        const label = String(log.label || '');
        const type = String(log.customerType || '').toLowerCase();
        if (type === 'follow up' || /-[FU]-/i.test(label)) return 'Follow Up';
        if (type === 'lcro' || /^(LCRO|CR-L-)/i.test(label)) return 'LCRO';
        if (type === 'priority' || /-P-/i.test(label)) return 'Priority';
        return 'Regular';
    }

    // Labels restart every day and after a reset, so each ISSUED entry starts a new ticket
    // and later entries belong to the latest ticket with that label.
    function buildTickets(logs) {
        const events = logs
            .map(log => ({ log, time: new Date(log.iso_timestamp).getTime() }))
            .filter(event => !Number.isNaN(event.time))
            .sort((a, b) => a.time - b.time || (b.log.action === 'ISSUED') - (a.log.action === 'ISSUED'));
        const latest = new Map();
        const tickets = [];
        for (const { log, time } of events) {
            const key = `${log.department}|${log.label}`;
            if (log.action === 'ISSUED') {
                const ticket = {
                    label: log.label, department: log.department, type: getType(log), issuedAt: time,
                    day: toPhDay(time), hour: toPh(time).getUTCHours(),
                    calledAt: null, lastCalledAt: null, endedAt: null,
                    window: null, result: 'Unfinished', requeued: false, events: [log]
                };
                latest.set(key, ticket);
                tickets.push(ticket);
                continue;
            }
            const ticket = latest.get(key);
            if (!ticket) continue;
            ticket.events.push(log);
            if (log.window) ticket.window = log.window;
            // Before 2026-12-30 the server saved the issue time as the call time: treat that as unknown.
            if (log.action === 'ASSIGNED' && time > ticket.issuedAt) {
                ticket.calledAt ??= time;
                ticket.lastCalledAt = time;
            }
            if (REQUEUES.includes(log.action)) ticket.requeued = true;
            if (ENDINGS[log.action]) {
                ticket.result = ENDINGS[log.action];
                ticket.endedAt = time;
            }
        }
        for (const ticket of tickets) {
            ticket.waitMinutes = ticket.calledAt === null ? null : (ticket.calledAt - ticket.issuedAt) / 60000;
            ticket.serviceMinutes = ticket.result === 'Completed' && ticket.lastCalledAt !== null
                ? (ticket.endedAt - ticket.lastCalledAt) / 60000 : null;
        }
        return tickets;
    }

    const filterTickets = (tickets, department, type) =>
        tickets.filter(ticket => (!department || ticket.department === department) && (!type || ticket.type === type));

    function percentile(values, share) {
        const sorted = values.filter(value => value !== null).sort((a, b) => a - b);
        if (!sorted.length) return null;
        const position = (sorted.length - 1) * share;
        const low = Math.floor(position);
        return sorted[low] + (sorted[Math.ceil(position)] - sorted[low]) * (position - low);
    }

    function summarize(tickets) {
        const count = result => tickets.filter(ticket => ticket.result === result).length;
        const waits = tickets.map(ticket => ticket.waitMinutes);
        return {
            issued: tickets.length,
            completed: count('Completed'), terminated: count('Terminated'), noShow: count('No-show'), unfinished: count('Unfinished'),
            wait: percentile(waits, 0.5), longWait: percentile(waits, 0.9), waitCount: waits.filter(value => value !== null).length,
            service: percentile(tickets.map(ticket => ticket.serviceMinutes), 0.5)
        };
    }

    // Returns null for an incomplete or reversed custom period.
    function periodRange(name, today, custom = {}) {
        if (name === 'custom') {
            const end = custom.end > today ? today : custom.end;
            return custom.start && end && custom.start <= end ? { start: custom.start, end } : null;
        }
        const start = {
            today, week: addDays(today, -weekdayIndex(today)), month: `${today.slice(0, 7)}-01`,
            year: `${today.slice(0, 4)}-01-01`, all: '2000-01-01'
        }[name];
        return { start, end: today };
    }

    function formatRange({ start, end }) {
        const full = { month: 'short', day: 'numeric', year: 'numeric' };
        if (start === end) return formatDay(start, { weekday: 'long', ...full });
        const sameYear = start.slice(0, 4) === end.slice(0, 4);
        return `${formatDay(start, sameYear ? { month: 'short', day: 'numeric' } : full)} to ${formatDay(end, full)}`;
    }

    function hoursOf(tickets) {
        const used = tickets.map(ticket => ticket.hour);
        const first = used.reduce((low, hour) => Math.min(low, hour), 8);
        const last = used.reduce((high, hour) => Math.max(high, hour), 16);
        return Array.from({ length: last - first + 1 }, (_, index) => first + index);
    }

    function groupByTime(tickets, { start, end }) {
        const length = (dayDate(end) - dayDate(start)) / DAY_MS + 1;
        const unit = length === 1 ? 'hour' : length <= 62 ? 'day' : length <= 731 ? 'month' : 'year';
        const keyOf = { hour: ticket => ticket.hour, day: ticket => ticket.day, month: ticket => ticket.day.slice(0, 7), year: ticket => ticket.day.slice(0, 4) }[unit];
        const byKey = new Map();
        if (unit === 'hour') hoursOf(tickets).forEach(hour => byKey.set(hour, []));
        else for (let day = start; day <= end; day = addDays(day, 1)) byKey.set(keyOf({ day }), []);
        tickets.forEach(ticket => byKey.get(keyOf(ticket))?.push(ticket));
        const labelOf = {
            hour: formatHour,
            day: key => formatDay(key, { weekday: 'short', month: 'short', day: 'numeric' }),
            month: key => formatDay(`${key}-01`, { month: 'short', year: 'numeric' }),
            year: key => key
        }[unit];
        const groups = [...byKey].map(([key, list]) => ({ key, label: labelOf(key), tickets: list }))
            .filter(group => unit !== 'day' || group.tickets.length || weekdayIndex(group.key) < 5);
        return { unit, groups };
    }

    function busyHours(tickets) {
        const hours = hoursOf(tickets);
        const rows = WEEKDAYS.map((day, index) => {
            const list = tickets.filter(ticket => weekdayIndex(ticket.day) === index);
            const openDays = new Set(list.map(ticket => ticket.day)).size;
            return { day, openDays, values: hours.map(hour => openDays ? list.filter(ticket => ticket.hour === hour).length / openDays : 0) };
        }).filter((row, index) => index < 5 || row.openDays);
        return { hours, rows };
    }

    function byWindow(tickets) {
        return Object.keys(DEPARTMENTS).flatMap(department => {
            const own = tickets.filter(ticket => ticket.department === department && ticket.window);
            const known = Object.keys(WINDOWS);
            const used = [...new Set(own.map(ticket => ticket.window))].sort((a, b) => known.indexOf(a) - known.indexOf(b));
            return used.map(window => ({
                department: DEPARTMENTS[department], window: WINDOWS[window] || window,
                ...summarize(own.filter(ticket => ticket.window === window))
            }));
        });
    }

    const api = {
        TYPES, RESULTS, DEPARTMENTS, WINDOWS, toPh, toPhDay, dayDate, formatHour, formatDay, formatRange,
        getType, buildTickets, filterTickets, summarize, periodRange, groupByTime, busyHours, byWindow
    };
    if (typeof module !== 'undefined') module.exports = api;
    else root.Stats = api;
})(globalThis);
