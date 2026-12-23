# Install KB Navigator with Docker Compose

## Before you start

Use a Linux x64 computer with Docker Engine 28.0 or later, the Docker Compose v2 plugin, and OpenSSL. Run `docker version` and `docker compose version` from a terminal on that computer. Check the Docker Engine version under **Server**. [Docker's localhost port guidance](https://docs.docker.com/engine/network/port-publishing/#publishing-ports)

Create a folder for this installation. Download `compose.yaml` and `SHA256SUMS` from the same version on the project's GitHub Releases page and save both in that folder. Use the image reference listed in that version's release notes.

In the installation folder, check the download. The result must include `compose.yaml: OK`.

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

## Configure and start

In the same folder, run this block. Paste the image reference when prompted. The command creates a private `.env` file and stops if one already exists.

```sh
(
  set -euC
  umask 077
  printf 'Image reference from the release notes: '
  IFS= read -r image
  test -n "$image"
  secret=$(openssl rand -hex 32)
  printf 'KBNAVIGATOR_IMAGE=%s\nSESSION_SECRET=%s\n' "$image" "$secret" > .env
)
```

Keep that file private. It contains the secret used for sign-in sessions. Then start KB Navigator.

```sh
docker compose config --quiet
docker compose up -d --wait
```

Open **http://127.0.0.1:3000** in a browser on the Docker computer. The app is reachable only from that computer by default. If port 3000 is in use, set `KBNAVIGATOR_PORT` in `.env` to a free port, run `docker compose up -d --wait` again, and use the new port in your browser.

## Create the Owner account

1. Open the running app in your browser. A fresh installation shows **Setup Owner**.
2. Open a private interactive terminal on the Docker computer, directly or over SSH. Go to the folder containing the downloaded `compose.yaml` and run:

   ```sh
   docker compose exec kbnavigator node server/account-operator.js issue-setup-live
   ```

3. Paste the code directly into **Setup Owner**. Enter your new username and password, create the account, then sign in. Keep the code private. It works once and expires after 15 minutes. If it expires, run the same command again. The app keeps running.

For more about the Owner account, see `docs/accounts.md` in the source archive.

## Optional HTTPS access

For access from another computer, use an HTTPS reverse proxy running on the Docker host. Keep the Compose port bound to `127.0.0.1` and point the proxy at `http://127.0.0.1:3000` (or the port you configured). Set up a hostname and a trusted TLS certificate on the proxy.

With one trusted reverse proxy, add `TRUST_PROXY=true` to `.env` and run `docker compose up -d --wait`. Have the proxy set the forwarded protocol and append the actual client address. Open the app at the proxy's HTTPS address. The default direct connection uses `TRUST_PROXY=false`.

## Check health and persistent data

```sh
docker compose ps
docker compose exec -T kbnavigator node server/healthcheck.js
docker compose logs --tail=50 kbnavigator
```

The health check uses the app's configured port and succeeds when `/api/ready` returns HTTP 200. The app can be ready while the first Owner setup is still pending.

Compose stores files in the named volume `kbn_data` at `/app/data`. This includes articles, users, settings, drafts, history, backups, audit records, logs, and sessions. Keep the same Compose project name and volume when replacing the image. Run one app instance per data volume. If you replace the named volume with a Linux bind mount, give the app's runtime UID and GID, both `1000`, write access to that directory.

The hardened Compose file makes the container filesystem read-only, drops its optional Linux capabilities, and prevents the process from gaining privileges. The data volume remains writable. Restore work uses the backup directory on that volume, so leave enough volume space for the expanded archive and a safety backup. The container also has a writable `/tmp` that is cleared when it stops.

Keep inbound access limited to the clients or reverse proxy that need it. The app's core features run without internet access. You can restrict outbound internet access using your Docker host or network firewall. The supplied Compose file leaves that restriction to the operator.

## Back up the installation

Use **Settings → Backup Manager** to create and download an application backup. For a full installation backup, stop the app and copy the entire volume along with your private `.env` file. The in-app restore flow covers the application archive.

```sh
docker compose stop kbnavigator
(
  set -euC
  umask 077
  docker compose run --rm --no-deps -T kbnavigator tar -C /app/data -czf - . > kbn-data.tar.gz
  < .env cat > kbn-config.env
)
docker compose up -d
```

Use new output filenames each time. Check the archive with `tar -tzf kbn-data.tar.gz`, then copy both files to protected storage separate from the app.

For compatible formats, update preparation, and recovery, see **Backups and updates** in `docs/operations.md` in the source archive.

## Stop or remove

- `docker compose stop` stops the app and keeps its container and data. Use `docker compose up -d` to start it again.
- `docker compose down` removes the container and keeps the named data volume.
- `docker compose down --volumes` also deletes the project's named data volume. Run it only when you intend to erase the installation.
