# PSA Queuing — local PC and LAN setup

Double-click **start_psa_queuing_local.bat** in the project folder. It starts the local server, opens the login page, and displays the addresses for the kiosk, queue display, and other computers. `start_app.bat` opens the same launcher.

No internet connection, cloud account, or email service is required. Browser libraries, icons, charts, and fonts are included in `public/vendor`. Accounts, passwords, queues, and reports are stored on this PC. This distribution always runs in local mode, including when older cloud environment variables are present.

## MySQL database

PSA Queuing stores its data in the local MySQL server (MySQL Server must be installed and running on this PC). Set the connection in `start_psa_queuing_local.bat`, or as Windows environment variables:

| Variable | Default |
| --- | --- |
| `MYSQL_HOST` | `127.0.0.1` |
| `MYSQL_PORT` | `3306` |
| `MYSQL_USER` | `root` |
| `MYSQL_PASSWORD` | 'Crestia09' |
| `MYSQL_DATABASE` | `psa_queuing` |

The database and its tables are created automatically on first start. If `data/psa-queuing-local.json` exists, its accounts and history are copied into MySQL once on that first start; the JSON file itself is left untouched. Each collection is a table (`employee_accounts`, `ticket_logs`, `master_history`, `auth_logs`, `system_state`) with one row per record in the `doc` JSON column.

To go back to the JSON file, set `PSA_DB_DRIVER=json`.

## First login

- Email: `admin@psa.local`
- Initial password: `Admin@12345`

These defaults apply when creating the local administrator for the first time. Existing local accounts and passwords remain in place. Change the initial password using the account password controls. Create staff accounts from the administrator dashboard; provide their credentials directly, because welcome emails and email password resets are unavailable offline.

## Other devices

Keep the host PC running. Connect controllers, tablets, kiosks, and displays to the same router, Wi-Fi, or Ethernet LAN; the router does not need internet service. Open the LAN address printed by the launcher, using its displayed port. Allow the Node.js server through Windows Firewall on the private network if prompted. `localhost` refers to the device you are using, so use the host PC's LAN address on other devices.

## Voice announcements

Enable audio on the queue display. Announcements use only installed local speech voices. The display PC needs an offline Windows speech voice; install the desired language voice before disconnecting from the internet. If no local voice exists, the display reports that condition and continues showing tickets visually.

## Backups and moving to another PC

Back up the MySQL database with `mysqldump -u root -p psa_queuing > psa_queuing_backup.sql`, and restore it with `mysql -u root -p psa_queuing < psa_queuing_backup.sql`. (When running with `PSA_DB_DRIVER=json`, stop the server and copy `data/psa-queuing-local.json` instead.) A damaged database now stops startup instead of silently replacing saved data.

To move the system offline, copy the entire project folder, including `node_modules`, `public/vendor`, and your `data` folder. The destination PC must already have Node.js installed, or you must bring a Node.js offline installer. Do not run `npm install` on a disconnected PC; the copied dependencies are already included in this workspace.

The alternative launcher in `executables` uses `executables/psa-queue-server`. Its application and browser assets are also updated. Keep the complete project when using it, since dependencies are resolved from the parent `node_modules`. Each launcher's database is stored under its own server folder; consistently use the same launcher to keep working with the same records. Cloud records are not automatically imported.

## Maintenance

Run `npm test` to verify local login, staff accounts, ticket issuance and completion, reports, local asset references, and persistence after restarting. The test uses a temporary database and blocks outbound server connections.

`tools/bundle-offline-assets.ps1` is a maintenance download script for refreshing bundled assets while online; normal startup never invokes it. Bundled versions: Bootstrap 4.6.2, jQuery 3.5.1, Font Awesome Free 5.15.4, Boxicons 2.1.4, Chart.js 4.4.8, chartjs-plugin-datalabels 2.0.0, and Inter/Cinzel fonts. Original license notices in the vendor files are retained.
