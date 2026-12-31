// Daily copy of the records, settings and kiosk media. Restore steps are in docs/OFFLINE-SETUP.md.
// database.json has the same format as the JSON database, so the server can open or import it directly.
const fs = require('fs/promises');
const path = require('path');

// ticket_logs first: a log moved to the history meanwhile is then saved twice, never missed.
const COLLECTIONS = ['employee_accounts', 'system_state', 'ticket_logs', 'master_history', 'auth_logs'];
const DAYS_KEPT = 30;
const MEDIA_FOLDER = 'kiosk-media-files';

const ignoreMissing = (error) => { if (error.code !== 'ENOENT') throw error; };
const sizeOf = async (file) => (await fs.stat(file).catch(ignoreMissing))?.size;

async function listDays(folder) {
    const names = await fs.readdir(folder).catch(ignoreMissing) || [];
    return names.filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
}

async function lastBackupTime(folder) {
    const day = (await listDays(folder)).at(-1);
    const file = day && await fs.stat(path.join(folder, day, 'database.json')).catch(ignoreMissing);
    return file ? file.mtimeMs : null;
}

async function createBackup({ db, day, folder, files, mediaDirectory }) {
    // Never created here: with the drive unplugged, that would quietly fill the computer's own disk.
    await fs.access(folder).catch(() => { throw new Error(`Backup folder not found: ${folder}. Is the drive connected?`); });

    const target = path.join(folder, day);
    const unfinished = `${target}.tmp`;
    await fs.rm(unfinished, { recursive: true, force: true });
    await fs.mkdir(unfinished);

    // shortcut: the whole history is held in memory while saving, write it in parts if it outgrows the Pi
    const store = {};
    for (const name of COLLECTIONS) store[name] = await db.collection(name).find({}).toArray();
    await fs.writeFile(path.join(unfinished, 'database.json'), JSON.stringify(store), { flush: true });
    for (const [name, source] of Object.entries(files)) await fs.copyFile(source, path.join(unfinished, name)).catch(ignoreMissing);

    // Media files never change once uploaded, so all days share one copy.
    const mediaTarget = path.join(folder, MEDIA_FOLDER);
    await fs.mkdir(mediaTarget, { recursive: true });
    for (const name of await fs.readdir(mediaDirectory).catch(ignoreMissing) || []) {
        const source = path.join(mediaDirectory, name);
        if (await sizeOf(source) !== await sizeOf(path.join(mediaTarget, name))) await fs.copyFile(source, path.join(mediaTarget, name));
    }

    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(unfinished, target);
    for (const old of (await listDays(folder)).slice(0, -DAYS_KEPT)) await fs.rm(path.join(folder, old), { recursive: true });
}

module.exports = { createBackup, lastBackupTime, listDays };
