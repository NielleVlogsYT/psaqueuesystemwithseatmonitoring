const express = require('express');
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { MongoClient, ObjectId } = require('mongodb');
const QRCode = require('qrcode');
const { createLocalDatabase } = require('./local-database');
const { createMysqlDatabase } = require('./mysql-database');
const { sameKey } = require('./online-status/server');
const { getSeats, countAhead, buildSnapshot, checkStatusUrl, createSender } = require('./ticket-status');
const { aheadText, seatText } = require('./online-status/messages');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const windowLocks = {};

// --- 1. CONFIGURATION ---
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000; 
const LOCAL_MODE = true; // This distribution runs entirely on the local PC/LAN.
const SYSTEM_NAME = process.env.SYSTEM_NAME || process.env.PSA_SYSTEM_NAME || (LOCAL_MODE ? 'PSA Queuing' : 'PSA Queue Management System V2');
const LOCAL_DB_PATH = process.env.LOCAL_DB_PATH || path.join(__dirname, 'data', 'psa-queuing-local.json');
const DB_DRIVER = (process.env.PSA_DB_DRIVER || 'mysql').toLowerCase(); // 'mysql' or 'json'
const MYSQL_CONFIG = {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: process.env.MYSQL_PORT || 3306,
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'psa_queuing'
};
const LOCAL_ADMIN_EMAIL = process.env.LOCAL_ADMIN_EMAIL || 'admin@psa.local';
const LOCAL_ADMIN_PASSWORD = process.env.LOCAL_ADMIN_PASSWORD || 'Admin@12345';
const SEAT_KEY = process.env.SEAT_KEY || '';
const STATUS_PAGE_KEY = process.env.STATUS_PAGE_KEY || '';
const STATUS_PAGE_URL = checkStatusUrl(process.env.STATUS_PAGE_URL, STATUS_PAGE_KEY); // '' keeps online sending off
const uri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017";
const client = LOCAL_MODE ? null : new MongoClient(uri);

let db;
let adminOTPs = {};
let requeueTimers = {};
const localSessions = new Map();
const LOCAL_SESSION_COOKIE = 'psa_local_session';
const LOCAL_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PH_SG_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
const PH_SG_TIME_ZONE = 'Asia/Manila';
const KIOSK_MEDIA_MANIFEST = process.env.KIOSK_MEDIA_MANIFEST || path.join(__dirname, 'data', 'kiosk-media.json');
const KIOSK_MEDIA_DIRECTORY = process.env.KIOSK_MEDIA_DIRECTORY || path.join(__dirname, 'public', 'uploads', 'kiosk-media');
const KIOSK_MEDIA_LIMIT = 50;
const ANNOUNCEMENTS_FILE = process.env.ANNOUNCEMENTS_FILE || path.join(__dirname, 'data', 'announcements.json');
const ANNOUNCEMENT_LINE_LIMIT = 20;
const ANNOUNCEMENT_LENGTH_LIMIT = 200;
const DEFAULT_ANNOUNCEMENTS = [
    'Welcome to Philippine Statistics Authority Provincial Statistical Office - Bulacan',
    'Website : https://rsso03.psa.gov.ph/bulacan',
    'Appointment Website : https://appointment.psa.gov.ph/',
    'Telephone Number : (044)662-3024',
    'Email : bulacan@psa.gov.ph'
];
const KIOSK_MEDIA_TYPES = {
    'image/jpeg': { extension: '.jpg', valid: (file) => file.length >= 3 && file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff },
    'image/png': { extension: '.png', valid: (file) => file.length >= 8 && file.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
    'image/gif': { extension: '.gif', valid: (file) => ['GIF87a', 'GIF89a'].includes(file.toString('ascii', 0, 6)) },
    'image/webp': { extension: '.webp', valid: (file) => file.length >= 12 && file.toString('ascii', 0, 4) === 'RIFF' && file.toString('ascii', 8, 12) === 'WEBP' },
    'video/mp4': { extension: '.mp4', valid: (file) => file.length >= 12 && file.toString('ascii', 4, 8) === 'ftyp' },
    'video/webm': { extension: '.webm', valid: (file) => file.length >= 4 && file.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) }
};

// --- 2. GLOBAL QUEUE STATE ---
function createDefaultTicketSequences() {
    return {
        national: { regular: 1, priority: 1, updating: 1 },
        civil: { regular: 1, priority: 1, lcro: 1 }
    };
}

function normalizeTicketSequences(savedSequences) {
    const normalized = createDefaultTicketSequences();
    for (const dept of Object.keys(normalized)) {
        const categories = Object.keys(normalized[dept]);
        const savedDept = savedSequences?.[dept];

        if (typeof savedDept === 'number') {
            const nextNumber = Math.max(1, Math.floor(savedDept) || 1);
            normalized[dept].regular = nextNumber;
            normalized[dept].priority = nextNumber;
            if ('updating' in normalized[dept]) normalized[dept].updating = nextNumber;
            if ('lcro' in normalized[dept]) normalized[dept].lcro = nextNumber;
            continue;
        }

        if (savedDept && typeof savedDept === 'object') {
            for (const category of categories) {
                const numericValue = Number(savedDept[category]);
                normalized[dept][category] = Number.isFinite(numericValue) && numericValue > 0
                    ? Math.floor(numericValue)
                    : 1;
            }
        }
    }

    return normalized;
}

let ticketSequences = createDefaultTicketSequences();
let ticketSequenceDate = getTodayString();
let queueStore = {
    waiting: { national: [], civil: [] },
    currentServing: {
        national: { window1: null, window2: null, window3: null, priorityWindow: null },
        civil: { window1: null, window2: null, priorityWindow: null }
    }
};
const activeUsers = {};

function getTodayString() {
    return new Date(Date.now() + PH_SG_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

function getPhSgDayStart(dateString = getTodayString()) {
    if (typeof dateString !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateString)) return null;
    const utcMidnight = new Date(`${dateString}T00:00:00Z`);
    if (Number.isNaN(utcMidnight.getTime()) || utcMidnight.toISOString().slice(0, 10) !== dateString) return null;
    return new Date(utcMidnight.getTime() - PH_SG_UTC_OFFSET_MS);
}

function getNextPhSgMidnight(now = new Date()) {
    const phSgNow = new Date(now.getTime() + PH_SG_UTC_OFFSET_MS);
    return new Date(Date.UTC(
        phSgNow.getUTCFullYear(),
        phSgNow.getUTCMonth(),
        phSgNow.getUTCDate() + 1
    ) - PH_SG_UTC_OFFSET_MS);
}

function buildDateFilter(dateString) {
    if (!dateString) return null;
    const start = getPhSgDayStart(dateString);
    if (!start) return null;
    const end = new Date(start.getTime() + 24 * 3600000);
    return { iso_timestamp: { $gte: start, $lt: end } };
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.pbkdf2Sync(String(password), salt, 120000, 32, 'sha256').toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !String(storedHash).includes(':')) return false;
    const [salt, expectedHash] = String(storedHash).split(':');
    const actualHash = crypto.pbkdf2Sync(String(password), salt, 120000, 32, 'sha256').toString('hex');
    const actualBuffer = Buffer.from(actualHash, 'hex');
    const expectedBuffer = Buffer.from(expectedHash, 'hex');
    return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function getLocalSessionToken(req) {
    const cookie = (req.headers.cookie || '').split(';').map(value => value.trim())
        .find(value => value.startsWith(`${LOCAL_SESSION_COOKIE}=`));
    return cookie ? cookie.slice(LOCAL_SESSION_COOKIE.length + 1) : '';
}

function getLocalSessionEmail(req) {
    const token = getLocalSessionToken(req);
    const session = localSessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
        localSessions.delete(token);
        return null;
    }
    return session.email;
}

function readJsonList(filePath, fallback) {
    try {
        const list = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!Array.isArray(list)) throw new Error(`${path.basename(filePath)} must contain an array`);
        return list;
    } catch (error) {
        if (error.code === 'ENOENT') return fallback;
        throw error;
    }
}

function writeJsonList(filePath, list) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
}

const readKioskMedia = () => readJsonList(KIOSK_MEDIA_MANIFEST, []);
const writeKioskMedia = (media) => writeJsonList(KIOSK_MEDIA_MANIFEST, media);

function formatKioskMedia(media) {
    return media.map((item) => {
        const type = KIOSK_MEDIA_TYPES[item.type];
        if (!type || !/^[a-f0-9]{32}$/.test(item.id)) throw new Error('Invalid item in kiosk media manifest');
        return {
            id: item.id,
            name: item.name,
            type: item.type,
            url: `/uploads/kiosk-media/${item.id}${type.extension}`,
            uploadedAt: item.uploadedAt
        };
    });
}

function getKioskMediaName(encodedName) {
    let name;
    try {
        name = decodeURIComponent(encodedName || '');
    } catch {
        return null;
    }
    return path.posix.basename(name.replace(/\\/g, '/'))
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, 120) || 'Kiosk media';
}

// Accepts an HTTP request or a Socket.IO handshake; both carry the login cookie.
async function getLocalAccount(req) {
    const email = getLocalSessionEmail(req);
    const account = email && await db.collection('employee_accounts').findOne({ email });
    return account && account.role !== 'banned' ? account : null;
}

function endLocalSessions(email) {
    for (const [token, session] of localSessions) {
        if (session.email === email) localSessions.delete(token);
    }
}

async function requireLocalLogin(req, res, next) {
    req.account = await getLocalAccount(req);
    if (!req.account) return res.status(401).json({ success: false, error: 'Login required' });
    next();
}

const ADMIN_ROLES = ['admin', 'superadmin'];

const requireRole = (roles, error) => async (req, res, next) => {
    req.account = await getLocalAccount(req);
    if (!req.account) return res.status(401).json({ success: false, error: 'Admin login required' });
    if (!roles.includes(req.account.role)) return res.status(403).json({ success: false, error });
    next();
};
const requireLocalAdmin = requireRole(ADMIN_ROLES, 'Administrator access required');
const requireSuperAdmin = requireRole(['superadmin'], 'Super admin access required');

// Super admins cannot demote, ban or delete themselves, so at least one always remains.
function refuseOwnAccount(req, res, next) {
    const email = String(req.params.email || req.body?.email || '').trim().toLowerCase();
    if (email !== req.account.email.toLowerCase()) return next();
    res.status(400).json({ success: false, error: 'You cannot change your own access or delete your own account.' });
}

function validateStrongPassword(password) {
    const value = String(password || '');
    if (value.length < 8) return 'Password must be at least 8 characters long.';
    if (!/[A-Z]/.test(value)) return 'Password must contain at least one uppercase letter.';
    if (!/[a-z]/.test(value)) return 'Password must contain at least one lowercase letter.';
    if (!/[0-9]/.test(value)) return 'Password must contain at least one number.';
    if (!/[!@#$%^&*(),.?":{}|<>]/.test(value)) return 'Password must contain at least one special character.';
    return null;
}

function sanitizeEmployeeAccount(account) {
    if (!account) return account;
    const { passwordHash, ...safeAccount } = account;
    return safeAccount;
}

async function ensureLocalAdminAccount() {
    if (!LOCAL_MODE || !db) return;

    const existing = await db.collection('employee_accounts').findOne({ email: LOCAL_ADMIN_EMAIL });
    const adminProfile = {
        email: LOCAL_ADMIN_EMAIL,
        role: 'superadmin',
        firstName: 'Local',
        lastName: 'Administrator',
        employeeId: 'LOCAL-ADMIN',
        updatedAt: new Date()
    };

    if (!existing) {
        await db.collection('employee_accounts').insertOne({
            ...adminProfile,
            passwordHash: hashPassword(LOCAL_ADMIN_PASSWORD),
            createdAt: new Date()
        });
        console.log(`🔐 Local admin ready: ${LOCAL_ADMIN_EMAIL}`);
        return;
    }

    if (!existing.passwordHash) {
        await db.collection('employee_accounts').updateOne(
            { email: LOCAL_ADMIN_EMAIL },
            { $set: { ...adminProfile, passwordHash: hashPassword(LOCAL_ADMIN_PASSWORD) } }
        );
        console.log(`🔐 Local admin password initialized: ${LOCAL_ADMIN_EMAIL}`);
    } else if (existing.role === 'admin') {
        // Installs from before the super admin role still have this account as a plain admin.
        await db.collection('employee_accounts').updateOne(
            { email: LOCAL_ADMIN_EMAIL },
            { $set: { role: 'superadmin', updatedAt: new Date() } }
        );
    }
}

async function ensureDailyTicketReset() {
    const today = getTodayString();
    if (ticketSequenceDate !== today) {
        await performDailyReset();
        console.log(`🗓️ Daily ticket sequence reset: ${today} -> 001`);
    }
}

async function performDailyReset() {
    try {
        const today = getTodayString();
        console.log(`🕛 Performing nightly reset for ${today}...`);

        const cutoff = getPhSgDayStart(today);
        const logsToArchive = await db.collection('ticket_logs')
            .find({ iso_timestamp: { $lt: cutoff } }).toArray();
        if (logsToArchive.length > 0) {
            const archivedLogs = logsToArchive.map(l => ({ ...l, archivedAt: new Date() }));
            await db.collection('master_history').insertMany(archivedLogs);
            console.log(`✅ Archived ${logsToArchive.length} ticket log entries to master_history.`);
        }

        await db.collection('ticket_logs')
            .deleteMany({ iso_timestamp: { $lt: cutoff } });
        
        Object.values(requeueTimers).forEach(clearTimeout);
        requeueTimers = {};

        ticketSequences = createDefaultTicketSequences();
        ticketSequenceDate = today;
        queueStore.waiting = { national: [], civil: [] };
        queueStore.currentServing = {
            national: { window1: null, window2: null, window3: null, priorityWindow: null },
            civil: { window1: null, window2: null, priorityWindow: null }
        };

        await saveCurrentState();
        io.emit('queue_update', { currentServing: queueStore.currentServing, waitingQueue: queueStore.waiting });
        io.emit('ticket_logs_updated');
        console.log('🧹 Midnight queue reset complete. Ticket sequence restarted at 001.');
    } catch (err) {
        console.error('Midnight reset failed:', err);
    }
}

async function resetTodayQueueCounters() {
    try {
        Object.values(requeueTimers).forEach(clearTimeout);
        requeueTimers = {};

        ticketSequences = createDefaultTicketSequences();
        ticketSequenceDate = getTodayString();
        queueStore.waiting = { national: [], civil: [] };
        queueStore.currentServing = {
            national: { window1: null, window2: null, window3: null, priorityWindow: null },
            civil: { window1: null, window2: null, priorityWindow: null }
        };

        await saveCurrentState();
        io.emit('queue_update', { currentServing: queueStore.currentServing, waitingQueue: queueStore.waiting });
        io.emit('ticket_logs_updated');
        io.emit('master_history_updated');
        console.log('🔄 Today queue reset after same-day delete_range operation.');
    } catch (err) {
        console.error('Today queue reset failed:', err);
    }
}

function scheduleMidnightReset() {
    const now = new Date();
    const nextMidnight = getNextPhSgMidnight(now);
    const delay = nextMidnight.getTime() - now.getTime();
    console.log(`🕛 Next queue reset scheduled for 12:00 AM PH/SG (${nextMidnight.toISOString()}).`);
    setTimeout(async () => {
        await performDailyReset();
        scheduleMidnightReset();
    }, delay);
}

// --- 3. PERSISTENCE & LOGGING HELPERS ---
async function logEvent(collectionName, data) {
    if (!db) return;
    try {
        // After ...data: a ticket carries its own issue time, which must not replace the time of this event.
        const now = new Date();
        const entry = {
            ...data,
            timestamp_readable: now.toLocaleString('en-PH', { timeZone: PH_SG_TIME_ZONE }),
            iso_timestamp: now
        };
        await db.collection(collectionName).insertOne(entry);
        if (collectionName === 'ticket_logs') {
            io.emit('ticket_logs_updated');
        }
    } catch (err) { console.error("Logging failed:", err); }
}

async function saveCurrentState() {
    if (!db) return;
    try {
        await db.collection('system_state').updateOne(
            { id: 'active_queue' },
            { $set: { queueStore, ticketSequences, ticketSequenceDate, lastUpdated: new Date() } },
            { upsert: true }
        );
    } catch (err) { console.error("Save state failed:", err); }
}

function cancelRequeueTimer(ticketLabel) {
    if (!ticketLabel) return;
    if (requeueTimers[ticketLabel]) {
        clearTimeout(requeueTimers[ticketLabel]);
        delete requeueTimers[ticketLabel];
    }
}

async function processExpiredRequeuedTickets() {
    const now = Date.now();
    let changed = false;
    const expiryMs = 600000;

    for (const dept of ['national', 'civil']) {
        const queue = queueStore.waiting[dept];

        for (let i = queue.length - 1; i >= 0; i--) {
            const ticket = queue[i];
            if (ticket?.requeueTime && now - ticket.requeueTime >= expiryMs) {
                queue.splice(i, 1);
                cancelRequeueTimer(ticket.label);
                await logEvent('ticket_logs', { label: ticket.label, department: dept, action: 'AUTO_TERMINATED_AFTER_REQUEUE', reason: '10 minute requeue timeout' });
                changed = true;
                console.log(`[AUTO-TERMINATE] Expired ticket ${ticket.label} removed from ${dept} waiting queue.`);
            }
        }
    }

    if (changed) {
        await saveCurrentState();
        io.emit('queue_update', { currentServing: queueStore.currentServing, waitingQueue: queueStore.waiting });
    }
}

setInterval(processExpiredRequeuedTickets, 30000); 

// --- 4. DATABASE CONNECTION ---
async function connectDB() {
    try {
        if (LOCAL_MODE && DB_DRIVER === 'json') {
            db = createLocalDatabase(LOCAL_DB_PATH);
            await ensureLocalAdminAccount();
            console.log(`✅ Local database ready: ${LOCAL_DB_PATH}`);
        } else if (LOCAL_MODE) {
            // Existing records in the JSON file are copied into MySQL on first start.
            db = await createMysqlDatabase(MYSQL_CONFIG, { importFrom: LOCAL_DB_PATH });
            await ensureLocalAdminAccount();
            console.log(`✅ MySQL database ready: ${MYSQL_CONFIG.user}@${MYSQL_CONFIG.host}:${MYSQL_CONFIG.port}/${MYSQL_CONFIG.database}`);
        } else {
            await client.connect();
            db = client.db(process.env.MONGODB_DB || 'psa_queue_system');
            console.log("✅ Connected to MongoDB Atlas: Archive & History Ready");
        }

        const saved = await db.collection('system_state').findOne({ id: 'active_queue' }); 
        if (saved) {
            queueStore = saved.queueStore || queueStore;
            queueStore.currentServing = queueStore.currentServing || {};
            queueStore.currentServing.national = {
                window1: null,
                window2: null,
                window3: null,
                priorityWindow: null,
                ...(queueStore.currentServing.national || {})
            };
            queueStore.currentServing.civil = {
                window1: null,
                window2: null,
                priorityWindow: null,
                ...(queueStore.currentServing.civil || {})
            };
            delete queueStore.currentServing.civil.window3;
            ticketSequences = normalizeTicketSequences(saved.ticketSequences);
            ticketSequenceDate = saved.ticketSequenceDate || getTodayString();
            if (ticketSequenceDate !== getTodayString()) {
                await performDailyReset();
                console.log("🗓️ Daily ticket sequence reset after restart");
            }
            console.log("🔄 Persistent State Recovered");
        }
        scheduleMidnightReset();
    } catch (e) { console.error("❌ DB Failed:", e.message); process.exit(1); }
}
const databaseReady = connectDB();

app.use(express.json());

app.get('/', (req, res) => {
    res.redirect('/login.html');
});

app.get('/stats_Dashboard.html', async (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'stats_Dashboard.html'));
});

app.use('/uploads/kiosk-media', express.static(KIOSK_MEDIA_DIRECTORY, { immutable: true, maxAge: '1d' }));
app.use(express.static(path.join(__dirname, 'public')));

const departmentMap = {
    'national': 'National ID',
    'civil': 'Civil Registration'
};

const windowMap = {
    'window1': 'Window 1',
    'window2': 'Window 2',
    'window3': 'Window 3',
    'priorityWindow': 'Priority Window',
};

function getDepartmentName(dept) {
    return departmentMap[dept] || dept;
}

function getWindowName(windowKey) {
    return windowMap[windowKey] || windowKey;
}

// Free seats and the online ticket page. A failure here must never stop ticketing.
let seatReading = null;
let shownSeatText = seatText(getSeats(null, 0));

function updateSeatText() {
    const text = seatText(getSeats(seatReading, Date.now()));
    if (text === shownSeatText) return;
    shownSeatText = text;
    io.emit('seat_status', { text });
}

const statusSender = STATUS_PAGE_URL && createSender({
    url: STATUS_PAGE_URL,
    key: STATUS_PAGE_KEY,
    getSnapshot: () => buildSnapshot(queueStore, getSeats(seatReading, Date.now()), getWindowName)
});

// Every 5 seconds: catches seat readings that expired, and sends queue changes online.
setInterval(() => {
    updateSeatText();
    if (statusSender) statusSender.tick();
}, 5000);

async function getTicketLink(code) {
    if (!STATUS_PAGE_URL) return {};
    try {
        const statusUrl = `${STATUS_PAGE_URL}/t/${code}`;
        return { statusUrl, qrSvg: await QRCode.toString(statusUrl, { type: 'svg', margin: 4 }) };
    } catch (err) {
        console.error('QR code failed:', err);
        return {};
    }
}

// --- 5. API ROUTES ---
app.post('/api/seat-count', (req, res) => {
    if (!SEAT_KEY || !sameKey(req.get('X-Seat-Key'), SEAT_KEY)) return res.sendStatus(401);
    const free = req.body?.free;
    if (!Number.isInteger(free) || free < 0 || free > 500) return res.sendStatus(400);
    seatReading = { free, at: Date.now() };
    updateSeatText();
    res.sendStatus(204);
});

app.get('/api/config', (req, res) => {
    res.json({
        systemName: SYSTEM_NAME,
        localMode: LOCAL_MODE,
        defaultLocalAdminEmail: LOCAL_MODE ? LOCAL_ADMIN_EMAIL : undefined
    });
});

app.get('/api/kiosk-media', (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, media: formatKioskMedia(readKioskMedia()) });
    } catch (error) {
        console.error('Failed to read kiosk media:', error);
        res.status(500).json({ success: false, error: 'Failed to load kiosk media' });
    }
});

app.post('/api/kiosk-media', requireLocalAdmin, express.raw({ type: '*/*', limit: '100mb' }), (req, res) => {
    const file = req.body;
    const contentType = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const mediaType = KIOSK_MEDIA_TYPES[contentType];
    if (!Buffer.isBuffer(file) || !file.length) {
        return res.status(400).json({ success: false, error: 'Choose a non-empty image or video file' });
    }
    if (!mediaType) {
        return res.status(415).json({ success: false, error: 'Use JPEG, PNG, GIF, WebP, MP4, or WebM media' });
    }
    if (!mediaType.valid(file)) {
        return res.status(400).json({ success: false, error: 'The file content does not match its media type' });
    }

    const name = getKioskMediaName(req.get('x-original-name'));
    if (!name) return res.status(400).json({ success: false, error: 'Invalid file name' });

    let createdFile;
    try {
        const media = readKioskMedia();
        if (media.length >= KIOSK_MEDIA_LIMIT) {
            return res.status(400).json({ success: false, error: `A maximum of ${KIOSK_MEDIA_LIMIT} kiosk media files is allowed` });
        }

        const id = crypto.randomBytes(16).toString('hex');
        const fileName = `${id}${mediaType.extension}`;
        fs.mkdirSync(KIOSK_MEDIA_DIRECTORY, { recursive: true });
        const filePath = path.join(KIOSK_MEDIA_DIRECTORY, fileName);
        fs.writeFileSync(filePath, file, { flag: 'wx' });
        createdFile = filePath;
        const item = { id, name, type: contentType, uploadedAt: new Date().toISOString() };
        media.push(item);
        writeKioskMedia(media);
        io.emit('kiosk_media_updated');
        res.status(201).json({ success: true, media: formatKioskMedia([item])[0] });
    } catch (error) {
        if (createdFile && fs.existsSync(createdFile)) fs.unlinkSync(createdFile);
        console.error('Failed to save kiosk media:', error);
        res.status(500).json({ success: false, error: 'Failed to save kiosk media' });
    }
});

app.delete('/api/kiosk-media/:id', requireLocalAdmin, (req, res) => {
    if (!/^[a-f0-9]{32}$/.test(req.params.id)) {
        return res.status(400).json({ success: false, error: 'Invalid kiosk media ID' });
    }

    try {
        const media = readKioskMedia();
        const index = media.findIndex((item) => item.id === req.params.id);
        if (index === -1) return res.status(404).json({ success: false, error: 'Kiosk media not found' });

        const [item] = media.splice(index, 1);
        const type = KIOSK_MEDIA_TYPES[item.type];
        if (!type) throw new Error('Invalid item in kiosk media manifest');
        const filePath = path.join(KIOSK_MEDIA_DIRECTORY, `${item.id}${type.extension}`);
        try {
            fs.unlinkSync(filePath);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        writeKioskMedia(media);
        io.emit('kiosk_media_updated');
        res.json({ success: true });
    } catch (error) {
        console.error('Failed to delete kiosk media:', error);
        res.status(500).json({ success: false, error: 'Failed to delete kiosk media' });
    }
});

app.get('/api/announcements', (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, lines: readJsonList(ANNOUNCEMENTS_FILE, DEFAULT_ANNOUNCEMENTS) });
    } catch (error) {
        console.error('Failed to read announcements:', error);
        res.status(500).json({ success: false, error: 'Failed to load announcements' });
    }
});

app.put('/api/announcements', requireLocalAdmin, (req, res) => {
    const submitted = req.body?.lines;
    if (!Array.isArray(submitted) || !submitted.every((line) => typeof line === 'string')) {
        return res.status(400).json({ success: false, error: 'Announcements must be a list of text lines' });
    }
    const lines = submitted.map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (lines.length > ANNOUNCEMENT_LINE_LIMIT || lines.some((line) => line.length > ANNOUNCEMENT_LENGTH_LIMIT)) {
        return res.status(400).json({ success: false, error: `Use up to ${ANNOUNCEMENT_LINE_LIMIT} lines of ${ANNOUNCEMENT_LENGTH_LIMIT} characters each` });
    }

    try {
        writeJsonList(ANNOUNCEMENTS_FILE, lines);
        io.emit('announcements_updated');
        res.json({ success: true, lines });
    } catch (error) {
        console.error('Failed to save announcements:', error);
        res.status(500).json({ success: false, error: 'Failed to save announcements' });
    }
});

app.post('/api/local-login', async (req, res) => {
    try {
        if (!LOCAL_MODE) return res.status(404).json({ success: false, error: 'Local login is disabled' });

        const email = String(req.body.email || '').trim();
        const password = String(req.body.password || '');
        if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password are required' });

        const account = await db.collection('employee_accounts').findOne({ email });
        if (!account || account.role === 'banned' || !verifyPassword(password, account.passwordHash)) {
            return res.status(401).json({ success: false, error: 'Invalid email or password' });
        }

        for (const [token, session] of localSessions) {
            if (session.expiresAt <= Date.now()) localSessions.delete(token);
        }
        const sessionToken = crypto.randomBytes(32).toString('hex');
        localSessions.set(sessionToken, { email, expiresAt: Date.now() + LOCAL_SESSION_TTL_MS });
        res.setHeader('Set-Cookie', `${LOCAL_SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${LOCAL_SESSION_TTL_MS / 1000}`);

        await logEvent('auth_logs', {
            email,
            userId: email,
            action: 'LOCAL_LOGIN',
            status: 'login',
            windows: 'N/A'
        });

        res.json({
            success: true,
            user: {
                email,
                uid: email,
                role: account.role || 'controller',
                firstName: account.firstName,
                lastName: account.lastName,
                employeeId: account.employeeId
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/local-logout', (req, res) => {
    localSessions.delete(getLocalSessionToken(req));
    res.setHeader('Set-Cookie', `${LOCAL_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    res.json({ success: true });
});

app.post('/api/local-change-password', async (req, res) => {
    try {
        if (!LOCAL_MODE) return res.status(404).json({ success: false, error: 'Local password changes are disabled' });

        const email = String(req.body.email || '').trim();
        const currentPassword = String(req.body.currentPassword || '');
        const newPassword = String(req.body.newPassword || '');
        if (!email || !currentPassword || !newPassword) {
            return res.status(400).json({ success: false, error: 'Email, current password, and new password are required' });
        }

        const passwordError = validateStrongPassword(newPassword);
        if (passwordError) return res.status(400).json({ success: false, error: passwordError });

        const account = await db.collection('employee_accounts').findOne({ email });
        if (!account || account.role === 'banned' || !verifyPassword(currentPassword, account.passwordHash)) {
            return res.status(401).json({ success: false, error: 'Current password is incorrect' });
        }

        await db.collection('employee_accounts').updateOne(
            { email },
            { $set: { passwordHash: hashPassword(newPassword), updatedAt: new Date() } }
        );

        await logEvent('auth_logs', {
            email,
            userId: email,
            action: 'LOCAL_PASSWORD_CHANGED',
            status: 'password_changed',
            windows: 'N/A'
        });

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/send-welcome-email', async (req, res) => {
    if (LOCAL_MODE) return res.json({ success: true, localMode: true });

    const { email, tempPassword, firstName } = req.body;

    const htmlContent = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #ddd; border-radius: 10px;">
            <h2 style="color: #2c5364; text-align: center;">Welcome to PSA Queuing!</h2>
            <p>Hello ${firstName || 'Staff'},</p>
            <p>An administrator has created an account for you. Below are your temporary login credentials:</p>
            <div style="background-color: #f4f4f4; padding: 15px; border-radius: 5px; text-align: center; margin: 20px 0;">
                <p style="margin: 0; color: #333;"><strong>Email:</strong> ${email}</p>
                <p style="margin: 10px 0 0 0; color: #333;"><strong>Temporary Password:</strong> <span style="font-family: monospace; font-size: 1.2em; color: #d9534f;">${tempPassword}</span></p>
            </div>
            <p style="color: #666; font-size: 0.9em;"><em>For security reasons, please log in and change your password immediately.</em></p>
            <br>
            <p style="color: #333;">Best Regards,<br><strong>System Administrator</strong></p>
        </div>
    `;

    try {
        // PASTE YOUR GOOGLE SCRIPT WEB APP URL HERE:
        const scriptUrl = 'https://script.google.com/macros/s/AKfycbxfVjlbaPs6vZPItf_cXPzPcDVFhMDhLbZym3kvV4hb2eOOywa6o7ZLGNGPgLZZ64ztHw/exec'; 

        const response = await fetch(scriptUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                to: email,
                subject: 'Welcome to PSA Queuing - Your Account Details',
                html: htmlContent
            })
        });

        const result = await response.json();
        
        if (result.success) {
            res.json({ success: true });
        } else {
            console.error("Google Script Error:", result.error);
            res.status(500).json({ success: false, error: 'Failed to trigger email via Google' });
        }
    } catch (error) {
        console.error("Bridge connection failed:", error);
        res.status(500).json({ success: false, error: 'Network error reaching email bridge' });
    }
});


// PRE-FLIGHT CHECK: Duplicate validation
app.post('/api/check-user-exists', requireSuperAdmin, async (req, res) => {
    try {
        const { email, employeeId } = req.body;
        
        const existingEmail = await db.collection('employee_accounts').findOne({ email: email });
        if (existingEmail) return res.json({ exists: true, field: 'Email' });
        
        const existingEmpId = await db.collection('employee_accounts').findOne({ employeeId: employeeId });
        if (existingEmpId) return res.json({ exists: true, field: 'Employee ID' });
        
        res.json({ exists: false });
    } catch (err) {
        res.status(500).json({ error: 'Database validation error' });
    }
});

app.use('/api/system-logs', requireLocalAdmin);
app.param('folder', (req, res, next, folder) => {
    if (['ticket_logs', 'master_history', 'auth_logs'].includes(folder)) return next();
    res.status(404).json({ success: false, error: 'Unknown log' });
});

app.get('/api/system-logs/roles', requireSuperAdmin, async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database offline" });
        const roles = (await db.collection('employee_accounts').find({}).toArray()).map(sanitizeEmployeeAccount);
        res.json({ success: true, roles });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/update-user', requireSuperAdmin, async (req, res) => {
    try {
        if (!LOCAL_MODE) return res.status(404).json({ success: false, error: 'Local account updates are disabled' });
        const oldEmail = String(req.body?.oldEmail || '').trim();
        const email = String(req.body?.email || '').trim();
        const password = String(req.body?.password || '');
        if (!oldEmail || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, error: 'A valid email address is required' });
        }
        if (password) {
            const passwordError = validateStrongPassword(password);
            if (passwordError) return res.status(400).json({ success: false, error: passwordError });
        }

        const account = await db.collection('employee_accounts').findOne({ email: oldEmail });
        if (!account) return res.status(404).json({ success: false, error: 'User account not found' });
        if (email !== oldEmail && await db.collection('employee_accounts').findOne({ email })) {
            return res.status(409).json({ success: false, error: 'An account with this email already exists' });
        }

        const updates = { email, updatedAt: new Date() };
        if (password) updates.passwordHash = hashPassword(password);
        const result = await db.collection('employee_accounts').updateOne({ email: oldEmail }, { $set: updates });
        if (!result.matchedCount) return res.status(404).json({ success: false, error: 'User account not found' });

        endLocalSessions(oldEmail);
        io.emit('force_logout_signal', oldEmail);
        res.json({ success: true });
    } catch (err) {
        console.error('Failed to update user account:', err);
        res.status(500).json({ success: false, error: 'Failed to update user account' });
    }
});

app.post('/api/get-role', async (req, res) => {
    try {
        const user = await getLocalAccount(req);
        if (!user) return res.json({ success: true, role: 'unauthorized' });
        const email = user.email;
        
        const masterAdmins = ['akosideynyel@gmail.com', 'marviccanque@gmail.com', 'paultimothy1477@gmail.com']; 
        if (LOCAL_MODE) masterAdmins.push(LOCAL_ADMIN_EMAIL);
        
        let finalRole = user.role;

        if (masterAdmins.includes(email)) {
            finalRole = 'superadmin';
            if (user.role !== 'superadmin') {
                await db.collection('employee_accounts').updateOne(
                    { email: email },
                    { $set: { role: 'superadmin', updatedAt: new Date() } }
                );
            }
        }

        res.json({ success: true, role: finalRole });
    } catch (error) {
        console.error('Role fetch error:', error);
        res.status(500).json({ success: false, error: 'Failed to retrieve role' });
    }
});

// --- GET EMPLOYEE PROFILE ENDPOINT (WITH LOGS) ---
app.get('/api/get-employee', requireLocalLogin, async (req, res) => {
    try {
        console.log(`[SERVER] /api/get-employee requested by: ${req.query.email}`);
        
        if (!db) {
            console.log(`[SERVER] ERROR: Database offline`);
            return res.status(500).json({ success: false, message: "Database offline" });
        }
        
        const userEmail = req.query.email;
        if (!userEmail) return res.status(400).json({ success: false, message: "Email is required" });
        if (userEmail !== req.account.email && !ADMIN_ROLES.includes(req.account.role)) {
            return res.status(403).json({ success: false, message: "Administrator access required" });
        }

        const employee = await db.collection('employee_accounts').findOne({ email: userEmail });

        if (employee) {
            console.log(`[SERVER] Success! Found profile for: ${userEmail}`);
            res.json({ success: true, employee: sanitizeEmployeeAccount(employee) });
        } else {
            console.log(`[SERVER] User not found in database: ${userEmail}`);
            res.json({ success: false, message: "User not found" });
        }
    } catch (error) {
        console.error("[SERVER] Error fetching employee:", error);
        res.status(500).json({ success: false, message: "Server error" });
    }
});

app.post('/api/set-role', requireSuperAdmin, refuseOwnAccount, async (req, res) => {
    const body = { ...req.body };
    if (LOCAL_MODE && body.localPassword) {
        body.passwordHash = hashPassword(body.localPassword);
        delete body.localPassword;
    }

    await db.collection('employee_accounts').updateOne(
        { email: body.email }, 
        { 
            $set: { ...body, updatedAt: new Date() },
            $setOnInsert: { createdAt: new Date() }
        }, 
        { upsert: true }
    );
    res.json({ success: true });
});

app.post('/api/ban-user', requireSuperAdmin, refuseOwnAccount, async (req, res) => {
    try {
        const { email } = req.body;
        await db.collection('employee_accounts').updateOne(
            { email: email },
            { $set: { role: 'banned', updatedAt: new Date() } }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/delete-user/:email', requireSuperAdmin, refuseOwnAccount, async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database offline" });
        const emailToDelete = req.params.email;

        await db.collection('employee_accounts').deleteOne({ email: emailToDelete });
        
        endLocalSessions(emailToDelete);
        io.emit('force_logout_signal', emailToDelete);

        res.json({ success: true });
    } catch (err) {
        console.error(`[SERVER] Failed to delete user:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/request-admin-otp', (req, res) => {
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    adminOTPs[req.body.email] = otp;
    console.log(`\n🔑 ADMIN OTP for ${req.body.email}: ${otp}\n`);
    res.json({ success: true });
});

app.post('/api/verify-admin-otp', (req, res) => {
    const { email, otp } = req.body;
    if (adminOTPs[email] === otp) { delete adminOTPs[email]; res.json({ success: true }); }
    else { res.json({ success: false, error: "Invalid OTP." }); }
});

app.get('/api/system-logs/:folder', async (req, res) => {
    try {
        const collectionName = req.params.folder;
        const filter = {};
        if (req.query.department) filter.department = req.query.department;

        const hasStartDate = req.query.startDate !== undefined;
        const hasEndDate = req.query.endDate !== undefined;
        if (hasStartDate || hasEndDate) {
            if (!hasStartDate || !hasEndDate) {
                return res.status(400).json({ success: false, error: 'startDate and endDate are both required' });
            }
            const start = getPhSgDayStart(req.query.startDate);
            const end = getPhSgDayStart(req.query.endDate);
            if (!start || !end || start > end) {
                return res.status(400).json({ success: false, error: 'Invalid date range' });
            }
            filter.iso_timestamp = { $gte: start, $lt: new Date(end.getTime() + 24 * 3600000) };
        } else {
            const dateFilter = buildDateFilter(req.query.date);
            if (dateFilter) Object.assign(filter, dateFilter);
        }
        
        if (collectionName === 'ticket_logs') {
            const [liveLogs, historyLogs] = await Promise.all([
                db.collection('ticket_logs').find(filter).sort({ iso_timestamp: -1 }).toArray(),
                db.collection('master_history').find(filter).sort({ iso_timestamp: -1 }).toArray()
            ]);
            const combinedLogs = [...liveLogs, ...historyLogs].sort((a, b) => {
                const aTime = new Date(a.iso_timestamp || a.archivedAt || 0).getTime();
                const bTime = new Date(b.iso_timestamp || b.archivedAt || 0).getTime();
                return bTime - aTime;
            });
            const deduplicatedLogs = deduplicateLogs(combinedLogs);
            return res.json({ success: true, logs: deduplicatedLogs, collection: 'combined' });
        }
        
        const logs = await db.collection(collectionName).find(filter).sort({ iso_timestamp: -1 }).toArray();
        res.json({ success: true, logs, collection: collectionName });
    } catch (err) { res.status(500).json({ success: false }); }
});

app.delete('/api/system-logs/:folder/:id', async (req, res) => {
    try {
        await db.collection(req.params.folder).deleteOne({ _id: new ObjectId(req.params.id) });
        io.emit('ticket_logs_updated');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/system-logs/delete_range', async (req, res) => {
    try {
        const { start, end, collections } = req.body || {};
        if (!start || !end) return res.status(400).json({ success: false, error: 'start and end are required in ISO format' });
        const startDate = new Date(start);
        const endDate = new Date(end);
        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime()) || startDate >= endDate) return res.status(400).json({ success: false, error: 'invalid date range' });

        const targets = Array.isArray(collections) && collections.length > 0 ? collections : ['ticket_logs', 'master_history'];
        const filter = { iso_timestamp: { $gte: startDate, $lt: endDate } };

        const results = {};
        for (const col of targets) {
            try {
                const r = await db.collection(col).deleteMany(filter);
                results[col] = r.deletedCount;
            } catch (e) {
                results[col] = 'error';
            }
        }

        const todayStart = getPhSgDayStart();
        const tomorrowStart = new Date(todayStart.getTime() + 24 * 3600000);
        const rangeIncludesToday = startDate < tomorrowStart && endDate > todayStart;

        if (rangeIncludesToday && targets.includes('ticket_logs')) {
            await resetTodayQueueCounters();
        }

        io.emit('ticket_logs_updated');
        io.emit('master_history_updated');
        res.json({ success: true, deleted: results, resetTodayQueue: rangeIncludesToday && targets.includes('ticket_logs') });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/log-user-logout', requireLocalLogin, async (req, res) => {
    try {
        const { email } = req.account;
        await logEvent('auth_logs', {
            email,
            userId: email,
            action: 'LOGOUT',
            status: 'logout',
            windows: 'N/A'
        });
        io.emit('user_account_logs_updated');
        res.json({ success: true });
    } catch (err) {
        console.error('Logout log failed:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ticket-statistics', async (req, res) => {
    try {
        if (!db) return res.json({ success: false, error: "Database not connected" });

        const now = new Date();
        const weekMs = 7 * 24 * 60 * 60 * 1000;
        const oldestWindow = new Date(now.getTime() - (6 * weekMs));
        const dateFilter = { iso_timestamp: { $gte: oldestWindow } };

        const [ticketLogs, masterLogs] = await Promise.all([
            db.collection('ticket_logs').find({ action: 'ISSUED', ...dateFilter }).toArray(),
            db.collection('master_history').find({ action: 'ISSUED', ...dateFilter }).toArray()
        ]);

        const allLogs = [...ticketLogs, ...masterLogs];
        const logs = deduplicateLogs(allLogs);
        const weekData = [];

        for (let i = 5; i >= 0; i--) {
            const weekEnd = new Date(now.getTime() - (i * weekMs));
            const weekStart = new Date(weekEnd.getTime() - weekMs);
            
            weekData.push({
                start: weekStart,
                end: weekEnd,
                label: `${weekStart.toLocaleDateString(undefined, {month:'short', day:'numeric'})} - ${weekEnd.toLocaleDateString(undefined, {month:'short', day:'numeric'})}`,
                national: 0,
                civil: 0
            });
        }

        logs.forEach(log => {
            const timestamp = log.iso_timestamp ? new Date(log.iso_timestamp) : new Date(log.timestamp || log.timestamp_readable || log.archivedAt || Date.now());
            const logTime = timestamp.getTime();
            const bucket = weekData.find(w => logTime >= w.start.getTime() && logTime <= w.end.getTime());
            if (bucket) {
                if (log.department === 'national') bucket.national++;
                else if (log.department === 'civil') bucket.civil++;
            }
        });

        const labels = weekData.map(w => w.label);
        const national = weekData.map(w => w.national);
        const civil = weekData.map(w => w.civil);

        res.json({ success: true, weekLabels: labels, national, civil });
    } catch (err) { 
        res.status(500).json({ success: false, error: err.message }); 
    }
});

app.get('/api/daily-transactions', async (req, res) => {
    try {
        if (!db) return res.json({ success: false, error: "Database not connected" });
        const requestedDate = req.query.date || getTodayString();
        const dateFilter = buildDateFilter(requestedDate) || buildDateFilter(getTodayString());
        const filter = { action: 'ISSUED', ...(dateFilter || {}) };
        
        const liveOnly = req.query.liveOnly === 'true';

        if (liveOnly) {
            // Only retrieve from ticket_logs (live data)
            const logs = await db.collection('ticket_logs').find(filter).toArray();      
            let total = 0, national = 0, civil = 0;
            logs.forEach(log => {
                total++;
                if (log.department === 'national') national++;
                else if (log.department === 'civil') civil++;
            });
            return res.json({ success: true, total, national, civil });
        }

        const [ticketLogs, masterHistory] = await Promise.all([
            db.collection('ticket_logs').find(filter).toArray(),
            db.collection('master_history').find(filter).toArray()
        ]);

        const allLogs = deduplicateLogs([...ticketLogs, ...masterHistory]);
          
        let total = 0, national = 0, civil = 0;
        allLogs.forEach(log => {
            total++;
            if (log.department === 'national') national++;
            else if (log.department === 'civil') civil++;
        });
        
        res.json({ success: true, total, national, civil });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/national-id-ticket-categories', async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database not connected" });
        const requestedDate = req.query.date || getTodayString();
        const dateFilter = buildDateFilter(requestedDate) || buildDateFilter(getTodayString());
        const query = { department: 'national', action: 'ISSUED', ...(dateFilter || {}) };
        
        const liveOnly = req.query.liveOnly === 'true';

        if (liveOnly) {
            const tickets = await db.collection('ticket_logs').find(query).toArray();
            let regularCount = 0, priorityCount = 0, updatingCount = 0;
            tickets.forEach(ticket => {
                if (ticket.isUpdating === true || ticket.isUpdating === 'true' || String(ticket.customerType || ticket.category || '').toLowerCase() === 'follow up' || /-(?:F|U)-/i.test(ticket.label || '')) updatingCount++;
                else if (ticket.isPriority === true || ticket.isPriority === 'true' || String(ticket.customerType || ticket.category || '').toLowerCase() === 'priority' || /-P-/i.test(ticket.label || '')) priorityCount++;
                else regularCount++;
            });
            return res.json({ success: true, regular: regularCount, priority: priorityCount, updating: updatingCount });
        }

        const [liveTickets, historyTickets] = await Promise.all([
            db.collection('ticket_logs').find(query).toArray(),
            db.collection('master_history').find(query).toArray()
        ]);
        
        const nationalIdTickets = deduplicateLogs([...liveTickets, ...historyTickets]);

        let regularCount = 0, priorityCount = 0, updatingCount = 0;
        nationalIdTickets.forEach(ticket => {
            if (ticket.isUpdating === true || ticket.isUpdating === 'true' || String(ticket.customerType || ticket.category || '').toLowerCase() === 'follow up' || /-(?:F|U)-/i.test(ticket.label || '')) updatingCount++;
            else if (ticket.isPriority === true || ticket.isPriority === 'true' || String(ticket.customerType || ticket.category || '').toLowerCase() === 'priority' || /-P-/i.test(ticket.label || '')) priorityCount++;
            else regularCount++;
        });

        res.json({ success: true, regular: regularCount, priority: priorityCount, updating: updatingCount });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/civil-registration-ticket-categories', async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database not connected" });
        const requestedDate = req.query.date || getTodayString();
        const dateFilter = buildDateFilter(requestedDate) || buildDateFilter(getTodayString());
        const query = { department: 'civil', action: 'ISSUED', ...(dateFilter || {}) };
        
        const liveOnly = req.query.liveOnly === 'true';

        if (liveOnly) {
            const tickets = await db.collection('ticket_logs').find(query).toArray();
            let regular = 0, priority = 0, lcro = 0;
            tickets.forEach(t => { 
                const clientType = String(t.customerType || t.category || '').toLowerCase();
                if (t.isLcro === true || t.isLcro === 'true' || clientType === 'lcro' || /^(?:LCRO[-_ ]*CLIENT[-_ ]*|CR-L-)/i.test(t.label || '')) lcro++;
                else if (t.isPriority === true || t.isPriority === 'true' || clientType === 'priority' || /-P-/i.test(t.label || '')) priority++;
                else regular++; 
            });
            return res.json({ success: true, regular, priority, lcro });
        }

        const [liveTickets, historyTickets] = await Promise.all([
            db.collection('ticket_logs').find(query).toArray(),
            db.collection('master_history').find(query).toArray()
        ]);

        const tickets = deduplicateLogs([...liveTickets, ...historyTickets]);
        
        let regular = 0, priority = 0, lcro = 0;
        tickets.forEach(t => { 
            const clientType = String(t.customerType || t.category || '').toLowerCase();
            if (t.isLcro === true || t.isLcro === 'true' || clientType === 'lcro' || /^(?:LCRO[-_ ]*CLIENT[-_ ]*|CR-L-)/i.test(t.label || '')) lcro++;
            else if (t.isPriority === true || t.isPriority === 'true' || clientType === 'priority' || /-P-/i.test(t.label || '')) priority++;
            else regular++; 
        });
        res.json({ success: true, regular, priority, lcro });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/civil-registration-ticket-status-summary', async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database not connected" });
        const requestedDate = req.query.date || getTodayString();
        const dateFilter = buildDateFilter(requestedDate) || buildDateFilter(getTodayString());
        const match = { department: 'civil', action: { $in: ['COMPLETED', 'TERMINATED', 'REQUEUED'] }, ...(dateFilter || {}) };
        
        const liveOnly = req.query.liveOnly === 'true';

        if (liveOnly) {
            // Only retrieve from ticket_logs (live data)
            const docs = await db.collection('ticket_logs').find(match).toArray();
            const summaryMap = { COMPLETED: 0, TERMINATED: 0, REQUEUED: 0 };
            docs.forEach(doc => { if (summaryMap[doc.action] !== undefined) summaryMap[doc.action]++; });
            return res.json({
                success: true,
                completed: summaryMap['COMPLETED'],
                terminated: summaryMap['TERMINATED'],
                requeued: summaryMap['REQUEUED']
            });
        }

        // Original behavior: combine both collections
        const [liveDocs, historyDocs] = await Promise.all([
            db.collection('ticket_logs').find(match).toArray(),
            db.collection('master_history').find(match).toArray()
        ]);

        const allDocs = deduplicateLogs([...liveDocs, ...historyDocs]);
        const summaryMap = { COMPLETED: 0, TERMINATED: 0, REQUEUED: 0 };
        allDocs.forEach(doc => { if (summaryMap[doc.action] !== undefined) summaryMap[doc.action]++; });
        
        res.json({ 
            success: true, 
            completed: summaryMap['COMPLETED'], 
            terminated: summaryMap['TERMINATED'], 
            requeued: summaryMap['REQUEUED'] 
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/national-id-ticket-status-summary', async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database not connected" });
        const requestedDate = req.query.date || getTodayString();
        const dateFilter = buildDateFilter(requestedDate) || buildDateFilter(getTodayString());
        const match = { department: 'national', action: { $in: ['COMPLETED', 'TERMINATED', 'REQUEUED'] }, ...(dateFilter || {}) };
        
        const liveOnly = req.query.liveOnly === 'true';

        if (liveOnly) {
            const docs = await db.collection('ticket_logs').find(match).toArray();
            const summaryMap = { COMPLETED: 0, TERMINATED: 0, REQUEUED: 0 };
            docs.forEach(doc => { if (summaryMap[doc.action] !== undefined) summaryMap[doc.action]++; });
            return res.json({ 
                success: true, 
                completed: summaryMap['COMPLETED'], 
                terminated: summaryMap['TERMINATED'], 
                requeued: summaryMap['REQUEUED'] 
            });
        }

        // Original behavior: combine both collections
        const [liveDocs, historyDocs] = await Promise.all([
            db.collection('ticket_logs').find(match).toArray(),
            db.collection('master_history').find(match).toArray()
        ]);

        const allDocs = deduplicateLogs([...liveDocs, ...historyDocs]);
        const summaryMap = { COMPLETED: 0, TERMINATED: 0, REQUEUED: 0 };
        allDocs.forEach(doc => { if (summaryMap[doc.action] !== undefined) summaryMap[doc.action]++; });
        
        res.json({ 
            success: true, 
            completed: summaryMap['COMPLETED'], 
            terminated: summaryMap['TERMINATED'], 
            requeued: summaryMap['REQUEUED'] 
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

function deduplicateLogs(logs) {
    const seen = new Map();
    const deduplicated = [];
    logs.forEach(log => {
        const key = `${log.iso_timestamp || ''}|${log.label || ''}|${log.department || ''}`;
        if (!seen.has(key)) {
            seen.set(key, true);
            deduplicated.push(log);
        }
    });
    return deduplicated;
}

app.get('/api/ticket-logs-range', requireLocalAdmin, async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database offline" });

        const { start, end, department } = req.query;
        if (!start || !end) return res.status(400).json({ success: false, error: "start and end required" });

        const startDate = new Date(start);
        startDate.setHours(0, 0, 0, 0);
        const endDate = new Date(end);
        endDate.setHours(23, 59, 59, 999);

        const filter = { iso_timestamp: { $gte: startDate, $lte: endDate } };
        if (department) filter.department = department;

        const [live, history] = await Promise.all([
            db.collection('ticket_logs').find(filter).toArray(),
            db.collection('master_history').find(filter).toArray()
        ]);

        const logs = deduplicateLogs([...live, ...history]);
        res.json({ success: true, logs, count: logs.length });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// New endpoint for yearly aggregated ticket statistics (combines both collections, resets yearly)
app.get('/api/yearly-ticket-aggregate', async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: "Database offline" });

        const currentYear = new Date().getFullYear();
        const yearStart = new Date(currentYear, 0, 1);
        const yearEnd = new Date(currentYear, 11, 31, 23, 59, 59, 999);

        const filter = {
            action: 'ISSUED',
            iso_timestamp: { $gte: yearStart, $lte: yearEnd }
        };

        const [live, history] = await Promise.all([
            db.collection('ticket_logs').find(filter).toArray(),
            db.collection('master_history').find(filter).toArray()
        ]);

        const logs = deduplicateLogs([...live, ...history]);

        // Aggregate by month and department
        const monthlyData = {};
        for (let month = 1; month <= 12; month++) {
            monthlyData[month] = { national: 0, civil: 0 };
        }

        logs.forEach(log => {
            const logDate = new Date(log.iso_timestamp || log.archivedAt || new Date());
            const month = logDate.getMonth() + 1;
            
            if (log.department === 'national') {
                monthlyData[month].national++;
            } else if (log.department === 'civil') {
                monthlyData[month].civil++;
            }
        });

        // Format response
        const monthlyNational = Array.from({ length: 12 }, (_, i) => monthlyData[i + 1].national);
        const monthlyCivil = Array.from({ length: 12 }, (_, i) => monthlyData[i + 1].civil);

        res.json({ 
            success: true, 
            year: currentYear,
            monthlyNational, 
            monthlyCivil, 
            totalLogs: logs.length 
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin-dashboard-summary', async (req, res) => {
    try {
        if (!db) return res.status(500).json({ success: false, error: 'Database offline' });

        const today = getTodayString();
        const currentYear = Number(today.slice(0, 4));
        const todayFilter = buildDateFilter(today);
        const [liveIssued, archivedIssued, liveCompletedToday, archivedCompletedToday] = await Promise.all([
            db.collection('ticket_logs').find({ action: 'ISSUED' }).toArray(),
            db.collection('master_history').find({ action: 'ISSUED' }).toArray(),
            db.collection('ticket_logs').find({ action: 'COMPLETED', ...todayFilter }).toArray(),
            db.collection('master_history').find({ action: 'COMPLETED', ...todayFilter }).toArray()
        ]);

        const issuedTickets = deduplicateLogs([...liveIssued, ...archivedIssued]);
        const completedToday = deduplicateLogs([...liveCompletedToday, ...archivedCompletedToday]);
        const monthlyNational = Array(12).fill(0);
        const monthlyCivil = Array(12).fill(0);
        let nationalToday = 0;
        let civilToday = 0;

        issuedTickets.forEach(ticket => {
            const timestamp = new Date(ticket.iso_timestamp || ticket.archivedAt || 0);
            if (Number.isNaN(timestamp.getTime())) return;

            const phDate = new Date(timestamp.getTime() + PH_SG_UTC_OFFSET_MS);
            const ticketDay = phDate.toISOString().slice(0, 10);
            const month = phDate.getUTCMonth();
            const isCurrentYear = phDate.getUTCFullYear() === currentYear;

            if (ticket.department === 'national') {
                if (ticketDay === today) nationalToday++;
                if (isCurrentYear) monthlyNational[month]++;
            } else if (ticket.department === 'civil') {
                if (ticketDay === today) civilToday++;
                if (isCurrentYear) monthlyCivil[month]++;
            }
        });

        const servedToday = completedToday.filter(ticket => {
            const timestamp = new Date(ticket.iso_timestamp || ticket.archivedAt || 0);
            return !Number.isNaN(timestamp.getTime())
                && new Date(timestamp.getTime() + PH_SG_UTC_OFFSET_MS).toISOString().slice(0, 10) === today;
        }).length;

        res.json({
            success: true,
            year: currentYear,
            nationalToday,
            civilToday,
            servedToday,
            allTimeTransactions: issuedTickets.length,
            monthlyNational,
            monthlyCivil
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- 6. SOCKET.IO ---
// The kiosk and public display never log in; every other event needs a staff login.
const PUBLIC_EVENTS = ['issue_ticket', 'request_queue_update'];
const ADMIN_EVENTS = ['reset_system', 'reset_queues', 'reset_Dailyqueues'];
const SUPER_ADMIN_EVENTS = ['kick_user'];

io.on('connection', (socket) => {
    socket.use(async ([event], next) => {
        if (PUBLIC_EVENTS.includes(event)) return next();
        try {
            const account = await getLocalAccount(socket.handshake);
            if (!account
                || (ADMIN_EVENTS.includes(event) && !ADMIN_ROLES.includes(account.role))
                || (SUPER_ADMIN_EVENTS.includes(event) && account.role !== 'superadmin')) {
                return socket.emit('login_required');
            }
            socket.data.email = account.email;
            socket.data.role = account.role;
        } catch (err) {
            console.error('Login check failed:', err);
            return socket.emit('ticket_error', { error: 'Server error checking login' });
        }
        next();
    });

    const uniqueActiveUsers = Array.from(new Map(Object.values(activeUsers).map(u => [u.email, u])).values());
    socket.emit('active_users_list', uniqueActiveUsers);
    socket.emit('seat_status', { text: shownSeatText });

    socket.on('register_active_user', async (data) => {
        activeUsers[socket.id] = { email: socket.data.email, role: socket.data.role, location: data.location, lastSeen: new Date() };
        await logEvent('auth_logs', { email: socket.data.email, action: 'LOGIN', location: data.location });
        broadcastActiveUsers();
    });

    socket.on('register_controller_window', (data) => {
        const { dept, windowKey } = data;
        const { email } = socket.data;
        const lockKey = `${dept}_${windowKey}`;

        if (windowLocks[lockKey] && windowLocks[lockKey] !== email) {
            socket.emit('window_lock_error', { message: `The ${getWindowName(windowKey)} in ${getDepartmentName(dept)} is already controlled by another staff.` });
            return;
        } else {
            windowLocks[lockKey] = email;
        }
    });

    const syncState = () => io.emit('queue_update', { currentServing: queueStore.currentServing, waitingQueue: queueStore.waiting });
    
    const performSystemReset = async () => {
        try {
            const logs = await db.collection('ticket_logs').find({}).toArray();
            if (logs.length > 0) {
                const archivedLogs = logs.map(l => ({ ...l, archivedAt: new Date() }));
                await db.collection('master_history').insertMany(archivedLogs);
            }

            await db.collection('ticket_logs').deleteMany({});
            Object.values(requeueTimers).forEach(clearTimeout);
            requeueTimers = {};

            ticketSequences = createDefaultTicketSequences();
            ticketSequenceDate = getTodayString();
            queueStore.waiting = { national: [], civil: [] };
            queueStore.currentServing = {
                national: { window1: null, window2: null, window3: null, priorityWindow: null },
                civil: { window1: null, window2: null, priorityWindow: null }
            };

            await saveCurrentState();
            syncState();
            io.emit('ticket_logs_updated');
            socket.emit('reset_queues_success');
            socket.emit('reset_Dailyqueues_success'); 
        } catch (err) { console.error("Reset Failed:", err); }
    };

    socket.on('reset_system', performSystemReset);
    socket.on('reset_queues', performSystemReset);
    
    socket.on('reset_Dailyqueues', async () => {
        try {
            const todayStart = getPhSgDayStart();
            const tomorrowStart = new Date(todayStart.getTime() + 24 * 3600000);

            const delFilter = { iso_timestamp: { $gte: todayStart, $lt: tomorrowStart } };
            if (db) {
                const res = await db.collection('ticket_logs').deleteMany(delFilter);
                console.log(`🗑️ Deleted ${res.deletedCount} ticket_logs entries for today.`);
            }

            await resetTodayQueueCounters();
            socket.emit('reset_Dailyqueues_success');
            io.emit('ticket_logs_updated');
            syncState();
        } catch (err) { console.error("Daily reset failed:", err); }
    });

    socket.on('repeat_voice', (data) => {
        if (!data || !data.ticketNumber) return;
        io.emit('repeat_voice', {
            ticketNumber: data.ticketNumber,
            windowName: data.windowName || 'Designated Window'
        });
    });

    socket.on('request_queue_update', () => {
        socket.emit('queue_update', {
            currentServing: queueStore.currentServing,
            waitingQueue: queueStore.waiting
        });
    });

    socket.on('issue_ticket', async (data) => {
        try {
            const { dept, isPriority, isUpdating, isLcro } = data || {};
            if (!dept || !['national', 'civil'].includes(dept)) {
                socket.emit('ticket_error', { error: 'Invalid department' });
                return;
            }
            if (isUpdating && dept !== 'national') {
                socket.emit('ticket_error', { error: 'Follow Up tickets are only available for National ID' });
                return;
            }
            if (isLcro && dept !== 'civil') {
                socket.emit('ticket_error', { error: 'LCRO tickets are only available for Civil Registration' });
                return;
            }

            await ensureDailyTicketReset();

            const prefixes = { national: 'NID', civil: 'CR' };
            const prefix = prefixes[dept] || 'TKT';
            const typeChar = isUpdating ? 'F' : (isLcro ? 'L' : (isPriority ? 'P' : 'R'));
            const sequenceKey = isUpdating ? 'updating' : (isLcro ? 'lcro' : (isPriority ? 'priority' : 'regular'));
            ticketSequences = normalizeTicketSequences(ticketSequences);
            const nextSequenceNumber = ticketSequences[dept][sequenceKey] || 1;
            const number = String(nextSequenceNumber).padStart(3, '0');
            const label = isLcro ? `LCRO-Client-${number}` : `${prefix}-${typeChar}-${number}`;
            const typeCharDept = isUpdating ? 'Follow Up' : (isLcro ? 'LCRO' : (isPriority ? 'Priority' : 'Regular'));

            const ticket = {
                id: Date.now().toString() + Math.floor(Math.random() * 1000),
                code: crypto.randomBytes(8).toString('hex'), // unguessable link to the online ticket page
                label,
                department: dept,
                isPriority: !!isPriority,
                isUpdating: !!isUpdating,
                isLcro: !!isLcro,
                customerType: typeCharDept,
                status: 'WAITING',
                issuedTime: new Date(),
                iso_timestamp: new Date(),
                timestamp_readable: new Date().toLocaleString('en-PH', { timeZone: PH_SG_TIME_ZONE })
            };

            queueStore.waiting[dept].push(ticket);
            ticketSequences[dept][sequenceKey] = nextSequenceNumber + 1;
            const ahead = aheadText(countAhead(queueStore.waiting[dept], ticket));

            await Promise.all([
                logEvent('ticket_logs', { ...ticket, action: 'ISSUED' }),
                saveCurrentState()
            ]);

            socket.emit('ticket_assigned', { label: ticket.label, dept: ticket.department, isPriority: ticket.isPriority, isUpdating: ticket.isUpdating, isLcro: ticket.isLcro, customerType: ticket.customerType, aheadText: ahead, ...await getTicketLink(ticket.code) });
            if (process.env.DEBUG_TICKETS === '1') console.log(`ISSUED ${ticket.label} -> ${dept} priority=${ticket.isPriority}`);
            await io.emit('ticket_logs_updated');
            syncState();
        } catch (err) {
            socket.emit('ticket_error', { error: 'Server error creating ticket' });
        }
    });

    socket.on('assign_ticket', async (data) => {
        const { dept, window, ticketId } = data;
        const index = queueStore.waiting[dept].findIndex(t => t.id === ticketId);
        if (index !== -1 && !queueStore.currentServing[dept][window]) {
            const ticket = queueStore.waiting[dept].splice(index, 1)[0];
            cancelRequeueTimer(ticket.label);
            delete ticket.requeueTime;
            ticket.status = 'SERVING';
            ticket.window = window;
            queueStore.currentServing[dept][window] = ticket;
            
            await logEvent('ticket_logs', { ...ticket, action: 'ASSIGNED', window });
            await saveCurrentState();
            await io.emit('ticket_logs_updated');
            syncState();
        }
    });

    socket.on('complete_ticket', async (data) => {
        const { dept, window } = data;
        const ticket = queueStore.currentServing[dept][window];
        if (ticket) {
            cancelRequeueTimer(ticket.label);

            io.emit('stop_voice', { ticketLabel: ticket.label });

            await logEvent('ticket_logs', { label: ticket.label, department: ticket.department, window, action: 'COMPLETED' });
            queueStore.currentServing[dept][window] = null;
            await saveCurrentState();
            syncState();
        }
    });

    socket.on('terminate_ticket', async (data) => {
        const { dept, window } = data;
        const ticket = queueStore.currentServing[dept][window];
        if (ticket) {
            cancelRequeueTimer(ticket.label);

            io.emit('stop_voice', { ticketLabel: ticket.label });

            await logEvent('ticket_logs', { label: ticket.label, department: ticket.department, window, action: 'TERMINATED' });
            queueStore.currentServing[dept][window] = null;
            await saveCurrentState();
            syncState();
        }
    });

    socket.on('requeue_ticket', async (data) => {
        const { dept, window } = data;
        const ticket = queueStore.currentServing[dept][window];
        if (ticket) {
            if (ticket.requeueCount >= 1) {
                socket.emit('ticket_error', { error: 'Ticket may only be requeued once' });
                return;
            }

            ticket.status = 'WAITING';
            delete ticket.window;
            ticket.requeueTime = Date.now();
            ticket.requeueCount = (ticket.requeueCount || 0) + 1;
            queueStore.waiting[dept].push(ticket);

            io.emit('stop_voice', { ticketLabel: ticket.label });
            
            await logEvent('ticket_logs', { label: ticket.label, department: ticket.department, window, action: 'PENDING_REQUEUE' });
            queueStore.currentServing[dept][window] = null;
            await saveCurrentState();
            syncState();

            const ticketLabel = ticket.label;
            if (requeueTimers[ticketLabel]) clearTimeout(requeueTimers[ticketLabel]);
            requeueTimers[ticketLabel] = setTimeout(async () => {
                const deptQueues = queueStore.waiting[dept];
                const index = deptQueues.findIndex(t => t.label === ticketLabel && t.requeueTime);
                if (index !== -1) {
                    deptQueues.splice(index, 1);
                    await logEvent('ticket_logs', { label: ticketLabel, department: dept, action: 'AUTO_TERMINATED_AFTER_REQUEUE', reason: '10 minute requeue timeout' });
                    await saveCurrentState();
                    syncState();
                }
                delete requeueTimers[ticketLabel];
            }, 600000); 
        }
    });

    socket.on('manual_requeue_waiting_ticket', async (data) => {
        const { dept, ticketId } = data;
        if (!dept || !['national', 'civil'].includes(dept)) return;

        const queue = queueStore.waiting[dept];
        const index = queue.findIndex(t => t.id === ticketId);
        if (index !== -1) {
            const ticket = queue[index];
            if (ticket.requeueCount >= 1) {
                socket.emit('ticket_error', { error: 'Ticket may only be requeued once' });
                return;
            }

            const requeueTicket = queue.splice(index, 1)[0];
            cancelRequeueTimer(requeueTicket.label);
            requeueTicket.requeueTime = Date.now();
            requeueTicket.requeueCount = (requeueTicket.requeueCount || 0) + 1;
            queue.push(requeueTicket);
            
            await logEvent('ticket_logs', { label: requeueTicket.label, department: dept, action: 'MANUALLY_REQUEUED', reason: 'Staff requeue' });
            await saveCurrentState();
            syncState();
            
            const ticketLabel = requeueTicket.label;
            if (requeueTimers[ticketLabel]) clearTimeout(requeueTimers[ticketLabel]);
            requeueTimers[ticketLabel] = setTimeout(async () => {
                const deptQueues = queueStore.waiting[dept];
                const idx = deptQueues.findIndex(t => t.label === ticketLabel && t.requeueTime);
                if (idx !== -1) {
                    deptQueues.splice(idx, 1);
                    await logEvent('ticket_logs', { label: ticketLabel, department: dept, action: 'AUTO_TERMINATED_AFTER_REQUEUE', reason: '10 minute requeue timeout' });
                    await saveCurrentState();
                    syncState();
                }
                delete requeueTimers[ticketLabel];
            }, 600000);
        }
    });

    socket.on('acknowledge_requeue_ticket', async (data) => {
        const { dept, ticketId } = data;
        if (!dept || !['national', 'civil'].includes(dept)) return;

        const queue = queueStore.waiting[dept];
        const ticket = queue.find(t => t.id === ticketId);
        if (ticket?.requeueTime) {
            // The customer is back, so the ticket waits normally again.
            cancelRequeueTimer(ticket.label);
            delete ticket.requeueTime;
            await logEvent('ticket_logs', { label: ticket.label, department: dept, action: 'REQUEUED', reason: 'Requeue acknowledged by staff' });
            await saveCurrentState();
            syncState();
        }
    });

    socket.on('manual_terminate_waiting_ticket', async (data) => {
        const { dept, ticketId } = data;
        if (!dept || !['national', 'civil'].includes(dept)) return;

        const queue = queueStore.waiting[dept];
        const index = queue.findIndex(t => t.id === ticketId);
        if (index !== -1) {
            const ticket = queue.splice(index, 1)[0];
            cancelRequeueTimer(ticket.label);
            await logEvent('ticket_logs', { label: ticket.label, department: dept, action: 'TERMINATED', reason: 'Manual termination by staff' });
            await saveCurrentState();
            syncState();
        }
    });

    socket.on('update_user_location', (location) => {
        if (activeUsers[socket.id]) {
            activeUsers[socket.id].location = location;
            activeUsers[socket.id].lastSeen = new Date();
            broadcastActiveUsers();
        }
    });

    socket.on('kick_user', (email) => {
        if (!email) return;
        endLocalSessions(email);
        io.emit('force_logout_signal', email);
    });

    socket.on('user_logout', () => {
        if (activeUsers[socket.id]) {
            delete activeUsers[socket.id];
            broadcastActiveUsers();
        }
    });

    socket.on('disconnect', () => {
        const userSession = activeUsers[socket.id];
        if (userSession) {
            for (const [lockKey, owner] of Object.entries(windowLocks)) {
                if (owner === userSession.email) {
                    delete windowLocks[lockKey];
                }
            }
        }
        delete activeUsers[socket.id];
        broadcastActiveUsers();
    });

    const broadcastActiveUsers = () => {
        const unique = Array.from(new Map(Object.values(activeUsers).map(u => [u.email, u])).values());
        io.emit('active_users_list', unique);
    };
});

const HOST = process.env.HOST || '0.0.0.0';

console.log("\n=======================================================");
console.log("🚀 BOOTING UP: V2 WITH PROFILE API");
console.log("=======================================================\n");

databaseReady.then(() => server.listen(PORT, HOST, () => {
    console.log(`Listening locally on port ${server.address().port}`);
    const networkInterfaces = os.networkInterfaces();
    const localIp = Object.values(networkInterfaces)
        .flat()
        .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal)
        .map((iface) => iface.address)[0] || 'localhost';

    console.log(`🚀 PSA Unified System Online: http://${localIp}:${PORT}/login.html`);
    console.log(`Kiosk: http://${localIp}:${PORT}/getTicketNumberV2.html`);
    console.log(`Public Display: http://${localIp}:${PORT}/queue_Status.html`);
}));

