# PSA Queuing — local PC and LAN setup

Double-click **start_psa_queuing_local.bat** in the project folder. It starts the local server, opens the login page, and displays the addresses for the kiosk, queue display, and other computers. `start_app.bat` opens the same launcher. If PSA Queuing is already running, the launcher opens it instead of starting a second copy.

Ticketing needs no internet connection, cloud account, or email service. Only the optional [online ticket page](#online-ticket-page-optional) uses the internet. Browser libraries, icons, charts, and fonts are included in `public/vendor`. Accounts, passwords, queues, and reports are stored on this PC. This distribution always runs in local mode, including when older cloud environment variables are present.

## MySQL database

PSA Queuing stores its data in the local MySQL server (MySQL Server must be installed and running on this PC). Put the login in a file named `.env` in the project folder, for example `MYSQL_PASSWORD='your password'`. Git ignores that file; never write the password in a tracked file. Windows environment variables with the same names take priority:

| Variable | Default |
| --- | --- |
| `MYSQL_HOST` | `127.0.0.1` |
| `MYSQL_PORT` | `3306` |
| `MYSQL_USER` | `root` |
| `MYSQL_PASSWORD` | none, set it in `.env` |
| `MYSQL_DATABASE` | `psa_queuing` |

The database and its tables are created automatically on first start. If `data/psa-queuing-local.json` exists, its accounts and history are copied into MySQL once on that first start; the JSON file itself is left untouched. Each collection is a table (`employee_accounts`, `ticket_logs`, `master_history`, `auth_logs`, `system_state`) with one row per record in the `doc` JSON column.

To go back to the JSON file, set `PSA_DB_DRIVER=json`.

To change the passwords, stop PSA Queuing and run `tools/reset-mysql-root.ps1` from an Administrator PowerShell. It asks for a new root password, gives the `psa` user a random one, and saves that login in `.env`.

## First login

- Email: `admin@psa.local`
- Initial password: `Admin@12345`

These defaults apply when creating the local administrator for the first time. Existing local accounts and passwords remain in place. The initial password only opens a form to choose a new one; no account can be used while it still has `Admin@12345`. After five wrong passwords for an account, that device must wait five minutes before trying that account again. This account is a super admin. Only super admins see **User Management** and **Session Control**; administrators keep everything else on the dashboard. In **Session Control**, **Make Staff** demotes an administrator or lifts a ban. Create staff accounts from the super admin's dashboard; provide their credentials directly, because welcome emails and email password resets are unavailable offline.

The server checks the login for every staff and admin action. Only taking a ticket at the kiosk and viewing the public display work without one. Each device can take up to 30 tickets per minute. A login lasts 12 hours and ends when the server restarts; staff then return to the login page, and the queue is kept.

## Other devices

Keep the host PC running. Connect controllers, tablets, kiosks, and displays to the same router, Wi-Fi, or Ethernet LAN; the router does not need internet service. Open the LAN address printed by the launcher, using its displayed port. Allow the Node.js server through Windows Firewall on the private network if prompted. `localhost` refers to the device you are using, so use the host PC's LAN address on other devices.

## Kiosk idle display

Sign in as an administrator, open **Settings → Kiosk Idle Display**, and upload one or more JPEG, PNG, GIF, WebP, MP4, or WebM files (up to 100 MB each). After five minutes without touch or keyboard activity, the kiosk shows idle media; tap anywhere to return to ticketing. Images rotate every 8 seconds; videos play through, then advance. Open kiosks pick up uploads and removals automatically. Media is stored locally in `public/uploads/kiosk-media` with its list in `data/kiosk-media.json`; include both in backups.

## TV footer announcements

Sign in as an administrator and open **Settings → TV Footer Announcements** to edit, add, remove, or reorder the lines that scroll along the bottom of the TV display (up to 20 lines of 200 characters each). Press **Save to TV**; open displays update right away. The lines are stored in `data/announcements.json`.

## Online ticket page (optional)

Customers can scan a QR code on the kiosk and follow their number from any phone with internet. The page runs from the `online-status` folder on an internet host. This PC sends it updates; phones never connect to this PC. It is **off by default**: without these settings the kiosk shows no QR code and nothing is sent.

Add these to `.env` and restart the server:

| Variable | Meaning |
| --- | --- |
| `STATUS_PAGE_URL` | Address of the online page. Must start with `https://` (`http://localhost` also works, for testing). |
| `STATUS_PAGE_KEY` | Long random secret. The online host needs the same value in its own `STATUS_PAGE_KEY`. |
| `SEAT_KEY` | Long random secret for whatever sends the free-seat number. Without it, seat numbers are refused. |

Make each secret with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

**What leaves the office:** ticket numbers, a random code for each ticket, department and window names, people-ahead counts, the free-seat number, and return times. No names, emails, or photos. If the internet is down, ticketing continues and the page tells customers it is not updating.

The host runs `node server.js` inside `online-status` (Node.js 20 or newer, nothing to install). It must be one process that stays running, because it keeps the latest update in memory only.

Until the seat camera exists, the kiosk shows "Wala pang info sa mga upuan" and the page shows "Seat information unavailable". To test with a number, send one from PowerShell; it expires after 60 seconds:

```powershell
Invoke-RestMethod http://localhost:3000/api/seat-count -Method Post -ContentType application/json -Headers @{ 'X-Seat-Key' = 'your SEAT_KEY' } -Body '{"free":5}'
```

## Voice announcements

Enable audio on the queue display. Announcements use only installed local speech voices. The display PC needs an offline Windows speech voice; install the desired language voice before disconnecting from the internet. If no local voice exists, the display reports that condition and continues showing tickets visually.

## Backups and moving to another PC

The server makes one backup a day by itself: at the first start of the day, or within an hour after midnight if it stays on. It keeps the newest 30 days. Administrators can see the last backup, and make one right away, under **Settings → Daily Backup**.

Without further setup, backups go to `data/backups` on the server computer. That does not help if its disk fails, so use a USB drive:

1. Make a folder on the drive, for example `psa-backups`.
2. Add its path to `.env`: `BACKUP_DIR=E:/psa-backups` on Windows, or `BACKUP_DIR=/media/pi/USB/psa-backups` on a Raspberry Pi.
3. Restart the server and check **Settings → Daily Backup**.

The server never creates that folder itself. If the drive is unplugged, the page shows an error and the server tries again every hour.

Each day has its own folder with `database.json` (accounts, logs and the queue), `announcements.json` and `kiosk-media.json`. The pictures and videos are shared by all days in `kiosk-media-files`. Backups contain staff accounts and scrambled passwords, so keep the drive somewhere safe. `.env` is not included: keep a separate copy of its settings.

**To restore a backup:**

1. Stop the server.
2. Copy the day's `database.json` to `data/psa-queuing-local.json`, replacing any file there. Keep a copy of the old file first.
3. Copy `announcements.json` and `kiosk-media.json` into `data`, and everything in `kiosk-media-files` into `public/uploads/kiosk-media`.
4. With MySQL, the file is only read into an empty database. On a new computer that happens by itself. On the same computer, set a new name in `.env`, for example `MYSQL_DATABASE=psa_queuing_restored`; the old database is left untouched.
5. Start the server and sign in with the passwords from that day.

A damaged database stops startup instead of silently replacing saved data.

To move the system offline, copy the entire project folder, including `node_modules`, `public/vendor`, and your `data` folder. The destination PC must already have Node.js installed, or you must bring a Node.js offline installer. Do not run `npm install` on a disconnected PC; the copied dependencies are already included in this workspace.

The alternative launcher in `executables` runs the same server and pages with the JSON file instead of MySQL. Its records stay in `executables/psa-queue-server/data`, separate from the MySQL records, so consistently use the same launcher. Kiosk idle media is shared by both. Cloud records are not automatically imported.

## Maintenance

Run `npm test` to verify local login, staff accounts, ticket issuance and completion, reports, local asset references, and persistence after restarting. The test uses a temporary database and blocks outbound server connections.

`tools/bundle-offline-assets.ps1` is a maintenance download script for refreshing bundled assets while online; normal startup never invokes it. Bundled versions: Bootstrap 4.6.2, jQuery 3.5.1, Font Awesome Free 5.15.4, Boxicons 2.1.4, Chart.js 4.4.8, chartjs-plugin-datalabels 2.0.0, and Inter/Cinzel fonts. Original license notices in the vendor files are retained.
