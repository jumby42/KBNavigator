# Install KB Navigator on Linux with systemd

This guide covers an online source install on Ubuntu 24.04 LTS, Linux x64. Use a regular administrator account with `sudo` and a local Linux filesystem. The app runs under a dedicated account and listens only on the installation computer.

## Download and verify

Create a download folder. Save the versioned source archive and `SHA256SUMS` from the same GitHub Release in that folder.

In your download folder, install the tools and check the source archive. Enter the exact filename you downloaded.

```bash
sudo apt-get update &&
sudo apt-get install -y ca-certificates curl gpgv openssl util-linux xz-utils
read -r -p 'Source archive filename: ' SOURCE_ARCHIVE
awk -v file="$SOURCE_ARCHIVE" '$2 == file { print }' SHA256SUMS | sha256sum --check
```

Continue when the checksum check reports `OK` for your source archive. Get Node.js 24.22.3 for Linux x64, which includes npm 11.19.1. Verify the archive with the published Node.js release keys before extracting it. [Node.js binary verification](https://github.com/nodejs/node/blob/v24.22.3/README.md#verifying-binaries)

```bash
node_dist=https://nodejs.org/dist/v24.22.3
node_archive=node-v24.22.3-linux-x64.tar.xz
(
  set -eu
  curl -fsSLO "$node_dist/$node_archive"
  curl -fsSLo node-checksums.asc "$node_dist/SHASUMS256.txt.asc"
  curl -fsSLo node-release-keys.kbx https://github.com/nodejs/release-keys/raw/refs/heads/main/gpg/pubring.kbx
  gpgv --keyring ./node-release-keys.kbx --output node-checksums.txt node-checksums.asc
  sha256sum --check --ignore-missing node-checksums.txt
)
```

## Install the app

Choose a new absolute directory outside your home directory, under an existing system directory such as `/opt`. Use a path with letters, digits, dots, hyphens, underscores and slashes. Replace the example path below. Keep the same terminal open until setup is complete.

The commands below are for a fresh installation. Stop if an existing `kbnavigator` service or account already uses this computer.

```bash
INSTALL_ROOT=/path/to/your/install
(
  set -eu
  umask 022
  sudo mkdir -m 0755 -- "$INSTALL_ROOT"
  sudo install -d -m 0755 -- "$INSTALL_ROOT/node" "$INSTALL_ROOT/app"
  sudo tar --extract --xz --no-same-owner --same-permissions \
    --file "$node_archive" --strip-components=1 --directory "$INSTALL_ROOT/node"

  mkdir source
  tar --extract --gzip --same-permissions --file "$SOURCE_ARCHIVE" --strip-components=1 --directory source
  (
    cd source
    umask 022
    export PATH="$INSTALL_ROOT/node/bin:$PATH"
    test "$(node --version)" = v24.22.3
    test "$(npm --version)" = 11.19.1
    npm ci --omit=dev --ignore-scripts
  )
  sudo cp -a --no-preserve=ownership -- source/. "$INSTALL_ROOT/app/"
  sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin kbnavigator
  sudo install -d -o kbnavigator -g kbnavigator -m 0700 -- "$INSTALL_ROOT/data"
)
```

The app and Node files belong to root. The service account can write to `data/`, including the SQLite database and attachments under `data/.kbn-persistence/`. Keep that directory when replacing app files. The service configuration and session secret live in the separate root-only `kbnavigator.env` file.

## Configure and start the service

Run this block in the same terminal. It generates the secret without printing it and refuses to overwrite the environment or service file.

```bash
(
set -eu
sudo bash -s -- "$INSTALL_ROOT" <<'SCRIPT'
set -euC
root=$1
umask 077
secret=$(openssl rand -hex 32)
cat > "$root/kbnavigator.env" <<EOF
NODE_ENV=production
BIND_HOST=127.0.0.1
PORT=3000
SESSION_SECRET=$secret
DATA_DIR=$root/data
KB_ROOT=$root/data/Knowledgebase
LOGS_DIR=$root/data/logs
DRAFTS_DIR=$root/data/drafts
SESSIONS_DIR=$root/data/sessions
BACKUPS_DIR=$root/data/backups
AUDIT_DIR=$root/data/audit
FLAGS_FILE=$root/data/flags.json
APPROVALS_FILE=$root/data/approvals.json
USER_PREFERENCES_FILE=$root/data/user-preferences.json
VERSIONS_FILE=$root/data/versions.json
EOF

umask 022
cat > /etc/systemd/system/kbnavigator.service <<EOF
[Unit]
Description=KB Navigator

[Service]
Type=simple
User=kbnavigator
Group=kbnavigator
WorkingDirectory=$root/app
EnvironmentFile=$root/kbnavigator.env
ExecStart=$root/node/bin/node $root/app/server/server.js
Restart=always
RestartSec=2s
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=$root/data

[Install]
WantedBy=multi-user.target
EOF
SCRIPT
sudo systemctl daemon-reload
sudo systemctl enable --now kbnavigator
sudo systemctl status kbnavigator --no-pager
)
```

Open **http://127.0.0.1:3000** in a browser on this computer. The app may take a moment to start before **Setup Owner** appears.

## Create the Owner account

1. Open **Setup Owner** in your browser. Return to your private terminal on the installation computer. If it is a new terminal, set `INSTALL_ROOT` to the absolute directory you chose.
2. Stop the service so the account tool can use the data directory. The tool writes one code to a file readable only by the service account and root. The block starts the service again even if the tool reports an error. Continue to the form after the command succeeds.

   ```bash
   sudo systemctl stop kbnavigator && (
     issue_status=0
     sudo systemd-run --wait --pipe --collect --uid=kbnavigator --gid=kbnavigator \
       --property="EnvironmentFile=$INSTALL_ROOT/kbnavigator.env" \
       "$INSTALL_ROOT/node/bin/node" "$INSTALL_ROOT/app/server/account-operator.js" \
       issue-setup "$INSTALL_ROOT/data/owner-setup.json" || issue_status=$?
     sudo systemctl start kbnavigator && exit "$issue_status"
   )
   ```

3. Run `sudo cat "$INSTALL_ROOT/data/owner-setup.json"` in your private terminal. Paste only the value inside the `token` quotes into the Setup Owner form. Enter your new username and password, create the account, then sign in.
4. Delete the private file with `sudo rm -- "$INSTALL_ROOT/data/owner-setup.json"`. The code works once and expires after 15 minutes. If it expires before use, delete the old file and repeat from step 2. Keep the code out of logs, messages and screenshots.

## Operate the service

```bash
sudo systemctl status kbnavigator --no-pager
sudo journalctl -u kbnavigator -n 50 --no-pager
sudo systemctl restart kbnavigator
sudo systemctl stop kbnavigator
sudo systemctl start kbnavigator
```

The app logs also live in `data/logs/`. Use **Settings → Backup Manager** to download a backup and store it separately from the application.

For compatible formats, update preparation, and recovery, see **Backups and updates** in `docs/operations.md` in the source archive.

For remote access, follow the [HTTPS proxy guidance](setup.md#optional-https-access). Point the proxy at the existing loopback listener. With a single trusted proxy, add `TRUST_PROXY=true` to `kbnavigator.env` and restart the service. Keep `BIND_HOST=127.0.0.1`.
