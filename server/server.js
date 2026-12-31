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
const { createBackup, lastBackupTime, listDays } = require('./backup');
const { sameKey } = require('../online-status/server');
const { getSeats, countAhead, buildSnapshot, checkStatusUrl, createSender } = require('./ticket-status');
const { kioskAheadText, kioskSeatText } = require('../online-status/messages');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const windowLocks = {};

// --- 1. CONFIGURATION ---
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000; 
const LOCAL_MODE = true; // This distribution runs entirely on the local PC/LAN.
const SYSTEM_NAME = process.env.SYSTEM_NAME || process.env.PSA_SYSTEM_NAME || (LOCAL_MODE ? 'PSA Queuing' : 'PSA Queue Management System V2');
const LOCAL_DB_PATH = process.env.LOCAL_DB_PATH || path.join(__dirname, '..', 'data', 'psa-queuing-local.json');
const DB_DRIVER = (process.env.PSA_DB_DRIVER || 'mysql').toLowerCase(); // 'mysql' or 'json'
const MYSQL_CONFIG = {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: process.env.MYSQL_PORT || 3306,
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'psa_queuing'
};
const LOCAL_ADMIN_EMAIL = process.env.LOCAL_ADMIN_EMAIL || 'admin@psa.local';
const PUBLIC_PASSWORD = 'Admin@12345'; // printed in the setup guide, so it only lets its owner choose a new one
const LOCAL_ADMIN_PASSWORD = process.env.LOCAL_ADMIN_PASSWORD || PUBLIC_PASSWORD;
const SEAT_KEY = process.env.SEAT_KEY || '';
const STATUS_PAGE_KEY = process.env.STATUS_PAGE_KEY || '';
const STATUS_PAGE_URL = checkStatusUrl(process.env.STATUS_PAGE_URL, STATUS_PAGE_KEY); // '' keeps online sending off
const uri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017";
const client = LOCAL_MODE ? null : new MongoClient(uri);

let db;
let requeueTimers = {};
const localSessions = new Map();
const LOCAL_SESSION_COOKIE = 'psa_local_session';
const LOCAL_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PH_SG_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
const PH_SG_TIME_ZONE = 'Asia/Manila';
const KIOSK_MEDIA_MANIFEST = process.env.KIOSK_MEDIA_MANIFEST || path.join(__dirname, '..', 'data', 'kiosk-media.json');
const KIOSK_MEDIA_DIRECTORY = process.env.KIOSK_MEDIA_DIRECTORY || path.join(__dirname, '..', 'public', 'uploads', 'kiosk-media');
const KIOSK_MEDIA_LIMIT = 50;
const ANNOUNCEMENTS_FILE = process.env.ANNOUNCEMENTS_FILE || path.join(__dirname, '..', 'data', 'announcements.json');
// Kept beside the records unless BACKUP_DIR names a folder on another drive.
const BACKUP_FOLDER = process.env.BACKUP_DIR || path.join(path.dirname(LOCAL_DB_PATH), 'backups');
const BACKUP_CHECK_MS = 60 * 60 * 1000;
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

// Capital letters do not matter; an exact match wins if old records differ only by them.
async function findAccount(email) {
    const typed = String(email || '').trim();
    const accounts = await db.collection('employee_accounts').find({}).toArray();
    return accounts.find(account => account.email === typed)
        || accounts.find(account => String(account.email).toLowerCase() === typed.toLowerCase())
        || null;
}

function endLocalSessions(email, keptToken) {
    for (const [token, session] of localSessions) {
        if (session.email === email && token !== keptToken) localSessions.delete(token);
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

const ACCOUNT_ROLES = ['controller', 'admin', 'superadmin'];
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function validateStrongPassword(password) {
    const value = String(password || '');
    if (value === PUBLIC_PASSWORD) return 'This password is printed in the setup guide. Choose a different one.';
    if (value.length < 8) return 'Password must be at least 8 characters long.';
    if (!/[A-Z]/.test(value)) return 'Password must contain at least one uppercase letter.';
    if (!/[a-z]/.test(value)) return 'Password must contain at least one lowercase letter.';
    if (!/[0-9]/.test(value)) return 'Password must contain at least one number.';
    if (!/[!@#$%^&*(),.?":{}|<>]/.test(value)) return 'Password must contain at least one special character.';
    return null;
}

// Counted per account and device, so a stranger's guesses do not lock out staff on their own PCs.
const LOGIN_TRIES = 5;
const LOGIN_WAIT_MS = 5 * 60 * 1000;
const failedLogins = new Map();

async function checkPassword(req, email, password) {
    const account = await findAccount(email);
    const now = Date.now();
    for (const [key, failure] of failedLogins) {
        if (now - failure.at >= LOGIN_WAIT_MS) failedLogins.delete(key);
    }
    const key = `${req.ip}|${String(email).trim().toLowerCase().slice(0, 254)}`;
    const count = failedLogins.get(key)?.count || 0;
    if (count >= LOGIN_TRIES) return { status: 429, error: 'Too many wrong passwords. Try again in 5 minutes.' };
    if (!account || account.role === 'banned' || !verifyPassword(password, account.passwordHash)) {
        failedLogins.set(key, { count: count + 1, at: now });
        return { status: 401 };
    }
    failedLogins.delete(key);
    return { account };
}

function sanitizeEmployeeAccount(account) {
    if (!account) return account;
    const { passwordHash, ...safeAccount } = account;
    return safeAccount;
}

async function ensureLocalAdminAccount() {
    if (!LOCAL_MODE || !db) return;

    // With another super admin present, the built-in account stays as they left it: renamed, deleted or demoted.
    // Bringing it back would also bring back its default password.
    const superAdmins = await db.collection('employee_accounts').find({ role: 'superadmin' }).toArray();
    if (superAdmins.some(account => account.passwordHash)) return;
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

// A reset that stopped halfway leaves logs in both collections, so the ones already copied are skipped.
async function copyLogsToHistory(logs) {
    const oldest = logs.reduce((time, log) => Math.min(time, Date.parse(log.iso_timestamp) || time), Infinity);
    const copied = await db.collection('master_history').find({ iso_timestamp: { $gte: new Date(oldest) } }).toArray();
    const copiedIds = new Set(copied.map(log => log._id));
    const missing = logs.filter(log => !copiedIds.has(log._id));
    if (missing.length) await db.collection('master_history').insertMany(missing.map(log => ({ ...log, archivedAt: new Date() })));
}

// One reset at a time: a second one would clear tickets issued after the first.
let dailyReset = null;
function performDailyReset() {
    dailyReset ??= runDailyReset().finally(() => { dailyReset = null; });
    return dailyReset;
}

async function runDailyReset() {
    try {
        const today = getTodayString();
        console.log(`🕛 Performing nightly reset for ${today}...`);

        const cutoff = getPhSgDayStart(today);
        const logsToArchive = await db.collection('ticket_logs')
            .find({ iso_timestamp: { $lt: cutoff } }).toArray();
        if (logsToArchive.length > 0) {
            await copyLogsToHistory(logsToArchive);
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
        await ensureDailyTicketReset(); // does nothing if a ticket already started the new day
        scheduleMidnightReset();
    }, delay);
}

// One backup at a time: two would write the same files.
let runningBackup = null;
let backupError = '';
function backUpNow() {
    runningBackup ??= runBackup().finally(() => { runningBackup = null; });
    return runningBackup;
}

async function runBackup() {
    try {
        if (!process.env.BACKUP_DIR) fs.mkdirSync(BACKUP_FOLDER, { recursive: true });
        await createBackup({
            db, day: getTodayString(), folder: BACKUP_FOLDER, mediaDirectory: KIOSK_MEDIA_DIRECTORY,
            files: { 'kiosk-media.json': KIOSK_MEDIA_MANIFEST, 'announcements.json': ANNOUNCEMENTS_FILE }
        });
        backupError = '';
        console.log(`💾 Backup saved in ${BACKUP_FOLDER}`);
    } catch (error) {
        backupError = error.message;
        console.error('Backup failed:', error.message);
    }
}

// Checked at start and every hour, so a PC that is off at midnight or a drive plugged in late still gets its backup.
async function backUpOncePerDay() {
    const days = await listDays(BACKUP_FOLDER).catch(() => []);
    if (!days.includes(getTodayString())) await backUpNow();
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

// Each window keeps the times of its last completed tickets in queueStore, so the average survives a restart and the daily reset.
const SERVICE_TIMES_KEPT = 20;

function recordServiceTime(dept, window, ticket) {
    if (!ticket.calledAt) return;
    queueStore.serviceTimes ??= {};
    const times = queueStore.serviceTimes[`${dept}:${window}`] ??= [];
    times.push(Date.now() - ticket.calledAt);
    if (times.length > SERVICE_TIMES_KEPT) times.shift();
}

function getAverageServiceMs(dept, window) {
    const times = queueStore.serviceTimes?.[`${dept}:${window}`];
    return times ? times.reduce((sum, time) => sum + time, 0) / times.length : null;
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
app.use((req, res, next) => {
    req.body ??= {};
    next();
});

app.get('/', (req, res) => {
    res.redirect('/login.html');
});

app.get('/stats_Dashboard.html', async (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'stats_Dashboard.html'));
});

app.use('/uploads/kiosk-media', express.static(KIOSK_MEDIA_DIRECTORY, { immutable: true, maxAge: '1d' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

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
let shownSeatText = kioskSeatText(getSeats(null, 0));

function updateSeatText() {
    const text = kioskSeatText(getSeats(seatReading, Date.now()));
    if (text === shownSeatText) return;
    shownSeatText = text;
    io.emit('seat_status', { text });
}

const statusSender = STATUS_PAGE_URL && createSender({
    url: STATUS_PAGE_URL,
    key: STATUS_PAGE_KEY,
    getSnapshot: () => buildSnapshot(queueStore, getSeats(seatReading, Date.now()),
        (dept, windowKey) => `${getDepartmentName(dept)}, ${getWindowName(windowKey)}`)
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

async function sendBackupStatus(req, res) {
    const lastBackup = await lastBackupTime(BACKUP_FOLDER).catch(() => null);
    res.status(req.method === 'POST' && backupError ? 500 : 200)
        .json({ success: !backupError, error: backupError, lastBackup, folder: BACKUP_FOLDER, sameComputer: !process.env.BACKUP_DIR });
}

app.get('/api/backup', requireLocalAdmin, sendBackupStatus);

app.post('/api/backup', requireLocalAdmin, async (req, res) => {
    await backUpNow();
    await sendBackupStatus(req, res);
});

app.post('/api/local-login', async (req, res) => {
    try {
        if (!LOCAL_MODE) return res.status(404).json({ success: false, error: 'Local login is disabled' });

        const password = String(req.body.password || '');
        if (!req.body.email || !password) return res.status(400).json({ success: false, error: 'Email and password are required' });

        const { account, status, error } = await checkPassword(req, req.body.email, password);
        if (!account) return res.status(status).json({ success: false, error: error || 'Invalid email or password' });
        if (password === PUBLIC_PASSWORD) {
            return res.status(403).json({ success: false, mustChangePassword: true, error: 'Choose a new password first' });
        }
        const { email } = account;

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

        const currentPassword = String(req.body.currentPassword || '');
        const newPassword = String(req.body.newPassword || '');
        if (!req.body.email || !currentPassword || !newPassword) {
            return res.status(400).json({ success: false, error: 'Email, current password, and new password are required' });
        }

        const passwordError = validateStrongPassword(newPassword);
        if (passwordError) return res.status(400).json({ success: false, error: passwordError });

        const { account, status, error } = await checkPassword(req, req.body.email, currentPassword);
        if (!account) return res.status(status).json({ success: false, error: error || 'Current password is incorrect' });
        const { email } = account;

        await db.collection('employee_accounts').updateOne(
            { email },
            { $set: { passwordHash: hashPassword(newPassword), updatedAt: new Date() } }
        );
        endLocalSessions(email, getLocalSessionToken(req)); // other devices must log in with the new password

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

// PRE-FLIGHT CHECK: Duplicate validation
app.post('/api/check-user-exists', requireSuperAdmin, async (req, res) => {
    try {
        const { email, employeeId } = req.body;
        
        if (await findAccount(email)) return res.json({ exists: true, field: 'Email' });
        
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

// Admins may delete ticket logs, but not the record of who logged in.
const DELETABLE_LOGS = ['ticket_logs', 'master_history'];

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
        if (!oldEmail || !email || !EMAIL_PATTERN.test(email)) {
            return res.status(400).json({ success: false, error: 'A valid email address is required' });
        }
        if (password) {
            const passwordError = validateStrongPassword(password);
            if (passwordError) return res.status(400).json({ success: false, error: passwordError });
        }

        const account = await db.collection('employee_accounts').findOne({ email: oldEmail });
        if (!account) return res.status(404).json({ success: false, error: 'User account not found' });
        const sameEmail = await findAccount(email);
        if (sameEmail && sameEmail.email !== oldEmail) {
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
        res.json({ success: true, role: user ? user.role : 'unauthorized' });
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
    const refuse = (status, error) => res.status(status).json({ success: false, error });
    const { role } = req.body;
    if (!ACCOUNT_ROLES.includes(role)) return refuse(400, 'Unknown role');

    // Only the create form sends a password; without one, a mistyped email must not make a new account.
    const password = String(req.body.localPassword || '');
    const account = await findAccount(req.body.email);
    if (!account && !password) return refuse(404, 'No account has this email');
    const email = account ? account.email : String(req.body.email || '').trim();
    if (!account && !EMAIL_PATTERN.test(email)) return refuse(400, 'A valid email address is required');

    const updates = { email, role, updatedAt: new Date() };
    for (const field of ['firstName', 'lastName', 'middleInitial', 'employeeId']) {
        if (typeof req.body[field] === 'string') updates[field] = req.body[field].trim();
    }
    if (password) {
        // The printed password is allowed here: its owner must choose another at the first login.
        const passwordError = password !== PUBLIC_PASSWORD && validateStrongPassword(password);
        if (passwordError) return refuse(400, passwordError);
        updates.passwordHash = hashPassword(password);
    }

    await db.collection('employee_accounts').updateOne(
        { email },
        { $set: updates, $setOnInsert: { createdAt: new Date() } },
        { upsert: true }
    );
    res.json({ success: true });
});

app.post('/api/ban-user', requireSuperAdmin, refuseOwnAccount, async (req, res) => {
    try {
        const account = await findAccount(req.body?.email);
        if (!account) return res.status(404).json({ success: false, error: 'No account has this email' });
        await db.collection('employee_accounts').updateOne(
            { email: account.email },
            { $set: { role: 'banned', updatedAt: new Date() } }
        );
        endLocalSessions(account.email);
        io.emit('force_logout_signal', account.email);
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
        
        // liveOnly keeps the admin page fast: the history grows every day.
        if (collectionName === 'ticket_logs' && req.query.liveOnly !== 'true') {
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
    if (!DELETABLE_LOGS.includes(req.params.folder)) return res.status(400).json({ success: false, error: 'Only ticket logs can be deleted' });
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, error: 'Invalid log ID' });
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

        const targets = Array.isArray(collections) && collections.length > 0 ? collections : DELETABLE_LOGS;
        if (!targets.every(name => DELETABLE_LOGS.includes(name))) return res.status(400).json({ success: false, error: 'Only ticket logs can be deleted' });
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

// Express would answer with an HTML page that shows file paths.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || 500;
    if (status >= 500) console.error('Request failed:', err);
    const error = status === 413 ? 'The file is too large' : status < 500 ? 'The request could not be read' : 'Server error';
    res.status(status).json({ success: false, error });
});

// --- 6. SOCKET.IO ---
// The kiosk and public display never log in; every other event needs a staff login.
const PUBLIC_EVENTS = ['issue_ticket', 'request_queue_update'];
const ADMIN_EVENTS = ['reset_system', 'reset_queues', 'reset_Dailyqueues'];
const SUPER_ADMIN_EVENTS = ['kick_user'];
const WINDOW_EVENTS = ['assign_ticket', 'call_next', 'complete_ticket', 'terminate_ticket', 'requeue_ticket', 'register_controller_window'];
const QUEUE_EVENTS = [...WINDOW_EVENTS, 'manual_requeue_waiting_ticket', 'acknowledge_requeue_ticket', 'manual_terminate_waiting_ticket'];

// The kiosk has no login, so any device could fill the queue. A person at a kiosk stays well below this.
const TICKETS_PER_MINUTE = 30;
const ticketTimes = new Map(); // device address -> times of its tickets in the last minute

function mayTakeTicket(address) {
    const since = Date.now() - 60 * 1000;
    for (const [device, times] of ticketTimes) {
        if (times.at(-1) <= since) ticketTimes.delete(device);
    }
    const times = (ticketTimes.get(address) || []).filter(time => time > since);
    if (times.length >= TICKETS_PER_MINUTE) return false;
    ticketTimes.set(address, [...times, Date.now()]);
    return true;
}

// An unknown department or window would stop the server or lose the ticket.
function isValidQueueMessage(event, data) {
    if (!QUEUE_EVENTS.includes(event)) return true;
    if (!Object.hasOwn(queueStore.currentServing, String(data?.dept))) return false;
    return !WINDOW_EVENTS.includes(event)
        || Object.hasOwn(queueStore.currentServing[data.dept], String(data.window ?? data.windowKey));
}

// The TV and kiosk have no login: they learn which windows are open, not who sits there.
function sendActiveUsers(client) {
    const users = [...new Map(Object.values(activeUsers).map(user => [`${user.email}|${user.location}`, user])).values()];
    client.emit('active_users_list', getLocalSessionEmail(client.handshake) ? users : users.map(({ location }) => ({ location })));
}
const broadcastActiveUsers = () => io.sockets.sockets.forEach(sendActiveUsers);

io.on('connection', (socket) => {
    socket.use(async ([event, data], next) => {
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
        if (!isValidQueueMessage(event, data)) return socket.emit('ticket_error', { error: 'Unknown department or window' });
        const holder = event !== 'register_controller_window' && WINDOW_EVENTS.includes(event) && windowLocks[`${data.dept}_${data.window}`];
        if (holder && holder.email !== socket.data.email) return socket.emit('ticket_error', { error: 'This window is controlled by another staff.' });
        next();
    });

    sendActiveUsers(socket);
    socket.emit('seat_status', { text: shownSeatText });

    socket.on('register_active_user', async (data) => {
        const location = typeof data?.location === 'string' ? data.location : '';
        activeUsers[socket.id] = { email: socket.data.email, role: socket.data.role, location, lastSeen: new Date() };
        await logEvent('auth_logs', { email: socket.data.email, action: 'LOGIN', location });
        broadcastActiveUsers();
    });

    socket.on('register_controller_window', (data) => {
        const { dept, windowKey } = data;
        const { email } = socket.data;
        const lockKey = `${dept}_${windowKey}`;

        if (windowLocks[lockKey] && windowLocks[lockKey].email !== email) {
            socket.emit('window_lock_error', { message: `The ${getWindowName(windowKey)} in ${getDepartmentName(dept)} is already controlled by another staff.` });
            return;
        } else {
            windowLocks[lockKey] ??= { email, pages: new Set() };
            windowLocks[lockKey].pages.add(socket.id);
        }
    });

    const syncState = () => io.emit('queue_update', { currentServing: queueStore.currentServing, waitingQueue: queueStore.waiting });
    
    const performSystemReset = async () => {
        try {
            const logs = await db.collection('ticket_logs').find({}).toArray();
            if (logs.length > 0) {
                await copyLogsToHistory(logs);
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

            if (!mayTakeTicket(socket.handshake.address)) {
                socket.emit('ticket_error', { error: 'Too many tickets from this device. Try again in a minute.' });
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
            const ahead = kioskAheadText(countAhead(queueStore.waiting[dept], ticket));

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

    socket.on('assign_ticket', ({ dept, window, ticketId }) =>
        callTicket(dept, window, queueStore.waiting[dept].findIndex(t => t.id === ticketId)));

    // Priority first, then in order of arrival. A ticket with a requeue time belongs to someone who is away.
    socket.on('call_next', ({ dept, window }) => {
        const waiting = queueStore.waiting[dept];
        const priority = waiting.findIndex(t => t.isPriority && !t.requeueTime);
        return callTicket(dept, window, priority !== -1 ? priority : waiting.findIndex(t => !t.requeueTime));
    });

    // The ticket leaves the queue before anything is awaited, so two windows cannot take the same one.
    async function callTicket(dept, window, index) {
        if (index !== -1 && !queueStore.currentServing[dept][window]) {
            const ticket = queueStore.waiting[dept].splice(index, 1)[0];
            cancelRequeueTimer(ticket.label);
            delete ticket.requeueTime;
            ticket.status = 'SERVING';
            ticket.window = window;
            ticket.calledAt = Date.now();
            ticket.averageServiceMs = getAverageServiceMs(dept, window);
            queueStore.currentServing[dept][window] = ticket;
            
            await logEvent('ticket_logs', { ...ticket, action: 'ASSIGNED', window, staff: socket.data.email });
            await saveCurrentState();
            await io.emit('ticket_logs_updated');
            syncState();
        }
    }

    socket.on('complete_ticket', async (data) => {
        const { dept, window } = data;
        const ticket = queueStore.currentServing[dept][window];
        if (ticket) {
            queueStore.currentServing[dept][window] = null; // before anything is awaited, so a second press finds nothing
            cancelRequeueTimer(ticket.label);
            recordServiceTime(dept, window, ticket);

            io.emit('stop_voice', { ticketLabel: ticket.label });

            await logEvent('ticket_logs', { label: ticket.label, department: ticket.department, window, action: 'COMPLETED', staff: socket.data.email });
            await saveCurrentState();
            syncState();
        }
    });

    socket.on('terminate_ticket', async (data) => {
        const { dept, window } = data;
        const ticket = queueStore.currentServing[dept][window];
        if (ticket) {
            queueStore.currentServing[dept][window] = null; // before anything is awaited, so a second press finds nothing
            cancelRequeueTimer(ticket.label);

            io.emit('stop_voice', { ticketLabel: ticket.label });

            await logEvent('ticket_logs', { label: ticket.label, department: ticket.department, window, action: 'TERMINATED', staff: socket.data.email });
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

            queueStore.currentServing[dept][window] = null;
            ticket.status = 'WAITING';
            delete ticket.window;
            ticket.requeueTime = Date.now();
            ticket.requeueCount = (ticket.requeueCount || 0) + 1;
            queueStore.waiting[dept].push(ticket);

            io.emit('stop_voice', { ticketLabel: ticket.label });
            
            await logEvent('ticket_logs', { label: ticket.label, department: ticket.department, window, action: 'PENDING_REQUEUE', staff: socket.data.email });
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
            
            await logEvent('ticket_logs', { label: requeueTicket.label, department: dept, action: 'MANUALLY_REQUEUED', reason: 'Staff requeue', staff: socket.data.email });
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
            await logEvent('ticket_logs', { label: ticket.label, department: dept, action: 'REQUEUED', reason: 'Requeue acknowledged by staff', staff: socket.data.email });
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
            await logEvent('ticket_logs', { label: ticket.label, department: dept, action: 'TERMINATED', reason: 'Manual termination by staff', staff: socket.data.email });
            await saveCurrentState();
            syncState();
        }
    });

    socket.on('update_user_location', (location) => {
        if (activeUsers[socket.id]) {
            activeUsers[socket.id].location = typeof location === 'string' ? location : '';
            activeUsers[socket.id].lastSeen = new Date();
            broadcastActiveUsers();
        }
    });

    socket.on('kick_user', async (email, reply) => {
        const account = await findAccount(email).catch(() => null);
        if (account) {
            endLocalSessions(account.email);
            io.emit('force_logout_signal', account.email);
        }
        if (typeof reply === 'function') reply(Boolean(account));
    });

    socket.on('user_logout', () => {
        if (activeUsers[socket.id]) {
            delete activeUsers[socket.id];
            broadcastActiveUsers();
        }
    });

    socket.on('disconnect', () => {
        for (const [lockKey, { pages }] of Object.entries(windowLocks)) {
            pages.delete(socket.id);
            if (!pages.size) delete windowLocks[lockKey]; // free once every page showing this window is closed
        }
        delete activeUsers[socket.id];
        broadcastActiveUsers();
    });
});

const HOST = process.env.HOST || '0.0.0.0';

console.log("\n=======================================================");
console.log("🚀 BOOTING UP: V2 WITH PROFILE API");
console.log("=======================================================\n");

databaseReady.then(() => server.listen(PORT, HOST, () => {
    backUpOncePerDay();
    setInterval(backUpOncePerDay, BACKUP_CHECK_MS);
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

