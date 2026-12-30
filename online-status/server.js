// Runs on the internet. The office sends it snapshots; customers' phones read one ticket at a time.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ticketMessage } = require('./messages');

const BODY_LIMIT = 1024 * 1024;
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

function sameKey(given, expected) {
    const digest = (value) => crypto.createHash('sha256').update(String(value || '')).digest();
    return crypto.timingSafeEqual(digest(given), digest(expected));
}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function createStatusServer(key) {
    // shortcut: memory only, one instance; the Pi refills it within 30 s of a restart
    let snapshot = null;
    let receivedAt = 0;

    function receiveUpdate(req, res) {
        if (!sameKey(req.headers['x-status-key'], key)) return res.writeHead(401).end();
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size <= BODY_LIMIT) chunks.push(chunk);
        });
        req.on('end', () => {
            if (size > BODY_LIMIT) return res.writeHead(413).end();
            try {
                const update = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!isObject(update) || !isObject(update.seats) || !isObject(update.tickets)) return res.writeHead(400).end();
                snapshot = update;
                receivedAt = Date.now();
                res.writeHead(204).end();
            } catch {
                res.writeHead(400).end();
            }
        });
    }

    return http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/api/update') return receiveUpdate(req, res);

        const [, route, code] = (req.method === 'GET' && req.url.match(/^\/(api\/status|t)\/([0-9a-f]{16})(?:\?.*)?$/)) || [];
        if (route === 't') {
            return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Referrer-Policy': 'no-referrer' }).end(page);
        }
        if (route) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify(ticketMessage(snapshot, receivedAt, code, Date.now())));
        }
        res.writeHead(404).end();
    });
}

if (require.main === module) {
    const key = process.env.STATUS_PAGE_KEY;
    if (!key) {
        console.error('STATUS_PAGE_KEY is not set.');
        process.exit(1);
    }
    const server = createStatusServer(key).listen(Number(process.env.PORT) || 8080, () => {
        console.log(`Ticket status page listening on port ${server.address().port}`);
    });
}

module.exports = { createStatusServer, sameKey };
