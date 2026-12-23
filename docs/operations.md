# Operating KB Navigator

## Supported installation paths

- [Docker Compose](../setup.md) on Linux x64 with Docker Engine 28.0 or later and the Compose v2 plugin.
- [Native source install](../native-linux.md) on Ubuntu 24.04 LTS x64 with systemd, Node.js 24.22.3 and its bundled npm 11.19.1. The release notes identify the exact environment used for validation.

Both paths require an account and listen on the installation computer by default. Use an [HTTPS proxy](../setup.md#optional-https-access) for remote access. Keep the environment file private, protect Owner credentials, and use one app instance per data directory or volume.

See [Capacity and maintenance measurements](capacity.md) for measured workloads, storage headroom, and guidance on testing larger installations.

## Backups and updates

Use **Settings → Backup Manager** to download an application backup. Keep the archive and a copy of your private environment file in protected storage outside the app. The Owner can restore a compatible archive in Backup Manager. Sign in again after a restore. Backup archives contain private knowledge and account records.

### Supported data formats

KB Navigator uses SQLite schema version 2 for live data. Backup Manager restores whole-instance ZIP archives in the `kbnavigator-sqlite` version 1 format. Each archive contains a standalone SQLite database and its retained attachments. Before restoring, Backup Manager checks the archive and database versions separately and validates the inventory, integrity, accounts, settings, and access rules.

### Before updating

1. Read the target version's release notes. Proceed only if they explicitly support your installed version, installation method, and data formats. Keep the exact currently working image or native app and its matching Node runtime available.
2. Download a completed, verified archive from Backup Manager and keep it privately outside the app's storage. Record which app version produced it. Preserve private configuration separately. For a full installation rollback, first stop the service and preserve a consistent copy of the data directory or volume together with the matching configuration and runtime. Keep the SQLite files and attachments together.
3. For Compose, record the project, exact image digest or image ID, data volume or bind mount, and `.env`. Stop the service with `docker compose stop kbnavigator`. For native Linux, record the app and Node versions, service configuration, `kbnavigator.env`, and data directory. Stop the service with `sudo systemctl stop kbnavigator`. Keep one process per data location.
4. Follow the target release's instructions. Keep user traffic closed while checking readiness, Owner sign-in, representative access restrictions, settings, and an article with an attachment. Check container status and logs with `docker compose ps` and `docker compose logs kbnavigator`. For native Linux, use `systemctl status kbnavigator` and `journalctl -u kbnavigator`.

### If startup or an update fails

If startup reports an unsupported SQLite schema or approval settings version, stop the service and confirm the configured data location and installed app version. Preserve the database, any SQLite sidecar files, and attachments together. Leave the stored version numbers intact.

An older executable may be unable to read data written by a newer one. Use a documented recovery procedure that pairs the appropriate runtime with compatible data and configuration. In-app restore requires a running compatible app. If activation may have accepted writes, preserve the newer state and reconcile those writes with the Owner before restoring an earlier snapshot. If activation was interrupted or its state is uncertain, keep traffic closed until the state is verified. Sign in again after recovery and verify that obsolete sessions have lost access.

## Report a problem

Use **Issues** in the project's GitHub repository to report bugs. Include the version, installation method, Linux distribution, and a short description of what you expected and observed.

Use the repository's **Security → Report a vulnerability** channel to report suspected security issues privately. Include the affected version or image digest and a description of the impact. Keep setup codes, passwords, private knowledge, and backups out of reports.
