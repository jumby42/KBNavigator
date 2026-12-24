# Install KB Navigator on Linux with systemd

Use Ubuntu 24.04 LTS on Linux x64, a local Linux filesystem, and a regular administrator account with `sudo`. This installation downloads the source, Node.js, and locked npm dependencies. The app runs under a dedicated service account and listens on loopback. Run the commands in order in the same Bash terminal. Continue after each block succeeds.

## 1. Check the host and install prerequisites

```bash
uname -m
cat /etc/os-release
```

Look for `x86_64` and `VERSION_ID="24.04"`. This guide uses Ubuntu's systemd and standard account-management tools. On that platform, install the download and verification tools.

```bash
sudo apt-get update &&
sudo apt-get install ca-certificates coreutils curl gpgv openssl tar util-linux xz-utils
```

Confirm the package installation when prompted and check that APT finishes without errors.

## 2. Download and verify KB Navigator

Pick a release from [GitHub Releases](https://github.com/jumby42/KBNavigator/releases). The commands select `v1.0.0`. For a different release, change `version` to its tag without the initial `v` and use the Node.js and npm versions specified by that release's native guide.

```bash
version=1.0.0
download_dir="$HOME/kbnavigator-native-$version"
assets="https://github.com/jumby42/KBNavigator/releases/download/v$version"
SOURCE_ARCHIVE="kbnavigator-$version-source.tar.gz"

mkdir -- "$download_dir" &&
cd -- "$download_dir" &&
curl -fSL -o "$SOURCE_ARCHIVE" "$assets/$SOURCE_ARCHIVE" &&
curl -fSL -o SHA256SUMS "$assets/SHA256SUMS"
```

The named source archive and `SHA256SUMS` should now be in your download directory. If a download fails after the directory was created, stay in that directory and rerun the two `curl` commands after checking the tag.

```bash
checksum=$(awk -v file="$SOURCE_ARCHIVE" '$2 == file { print; count++ } END { if (count != 1) exit 1 }' SHA256SUMS) &&
printf '%s\n' "$checksum" | sha256sum --check --strict
```

Continue only after `kbnavigator-1.0.0-source.tar.gz: OK` (or the matching filename for your release). If the entry is missing or verification fails, download both files again from the same release and repeat the check.

## 3. Download and verify Node.js

Get Node.js 24.22.3 for Linux x64, which includes npm 11.19.1. The block downloads the archive, the signed checksum list, and the Node.js release keyring. It verifies the signature before checking the archive. [Node.js binary verification](https://github.com/nodejs/node/blob/v24.22.3/README.md#verifying-binaries)

```bash
node_dist=https://nodejs.org/dist/v24.22.3
node_archive=node-v24.22.3-linux-x64.tar.xz
(
  set -eu
  curl -fSL -o "$node_archive" "$node_dist/$node_archive"
  curl -fSL -o node-checksums.asc "$node_dist/SHASUMS256.txt.asc"
  curl -fSL -o node-release-keys.kbx https://github.com/nodejs/release-keys/raw/refs/heads/main/gpg/pubring.kbx
  gpgv --keyring ./node-release-keys.kbx --output node-checksums.txt node-checksums.asc
  checksum=$(awk -v file="$node_archive" '$2 == file { print; count++ } END { if (count != 1) exit 1 }' node-checksums.txt)
  printf '%s\n' "$checksum" | sha256sum --check --strict
)
```

Expect a good signature from `gpgv` and `node-v24.22.3-linux-x64.tar.xz: OK`. If either check fails, resolve the download or verification error before extracting the archive.

## 4. Install the app

Use `/opt/kbnavigator` for this fresh installation. Check for an existing service, service account, group or directory before installing. Expect `not-found` on the first line and no other output. If an installation or conflicting account already exists, stop here.

```bash
INSTALL_ROOT=/opt/kbnavigator
systemctl show -p LoadState --value kbnavigator.service
getent passwd kbnavigator || true
getent group kbnavigator || true
ls -ld -- "$INSTALL_ROOT" /etc/systemd/system/kbnavigator.service 2>/dev/null || true
```

From the download directory, run the following block. npm runs as your regular account. Expect `v24.22.3`, `11.19.1`, and a completed `npm ci` with no install error.

```bash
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
    node --version
    npm --version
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

## 5. Configure and start the service

Run this block in the same terminal. It generates the secret without printing it and refuses to overwrite the environment or service file. Expect `active (running)` in the service status.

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

Check that the app is ready.

```bash
curl -fsS --retry 10 --retry-connrefused --retry-delay 2 --max-time 5 \
  http://127.0.0.1:3000/api/ready
```

Expect `{"ready":true}`. If the check fails, run `sudo journalctl -u kbnavigator -n 50 --no-pager` on the Ubuntu host, resolve the startup error, and repeat the check. Readiness can succeed before the Owner account exists.

## 6. Open the app and create the Owner account

- **Linux desktop or VM with a desktop:** Open **http://127.0.0.1:3000** in a browser inside that desktop or VM and skip the SSH steps.
- **Headless VM or server:** Use SSH on a trusted network and keep port 22 off the public internet. If you already have a working SSH login, skip the server setup. On a fresh Ubuntu 24.04 host, use the server or VM console. Install OpenSSH only if `openssh-server` is missing, then enable the listener if SSH is inactive.

  ```bash
  (
    set -e
    if [[ $(dpkg-query -W -f='${db:Status-Status}' openssh-server 2>/dev/null) != installed ]]; then
      sudo apt update
      sudo apt install openssh-server
    fi
    systemctl is-active --quiet ssh.socket ssh.service || sudo systemctl enable --now ssh.socket
  )
  ```

  On the host, run `whoami` as the regular account you will use for SSH and `hostname -I` to list its IP addresses. Use the address reachable from the computer running your browser. On that computer, open a terminal with an SSH client. Replace `ubuntu` with your username and `server.example.com` with the reachable address or hostname.

  ```bash
  ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3000:127.0.0.1:3000 ubuntu@server.example.com
  ```

  After SSH connects, the command stays running without opening a remote shell. Open **http://127.0.0.1:3000** on your browser computer. If local port 3000 is busy, change the first port to 3001 and open **http://127.0.0.1:3001**. Keep the tunnel open while using the app, then press Ctrl+C in the tunnel terminal.

1. Wait for **Setup Owner** in your browser. Return to your private terminal on the Ubuntu host.
2. Stop the service so the account tool can use the data directory. The tool writes one code to a file readable only by the service account and root. The block starts the service again even if the tool reports an error. Continue to the form after the command succeeds.

   ```bash
   INSTALL_ROOT=/opt/kbnavigator
   sudo systemctl stop kbnavigator && (
     issue_status=0
     sudo systemd-run --wait --pipe --collect --uid=kbnavigator --gid=kbnavigator \
       --property="EnvironmentFile=$INSTALL_ROOT/kbnavigator.env" \
       "$INSTALL_ROOT/node/bin/node" "$INSTALL_ROOT/app/server/account-operator.js" \
       issue-setup "$INSTALL_ROOT/data/owner-setup.json" || issue_status=$?
     sudo systemctl start kbnavigator && exit "$issue_status"
   )
   ```

3. Expect the tool to report that it wrote a temporary credential. Display the file only in your private terminal.

   ```bash
   sudo cat "$INSTALL_ROOT/data/owner-setup.json"
   ```

   Paste only the value inside the `token` quotes into **Setup Owner**, enter your new username and password, and create the account. Sign in with those credentials. The knowledge base home page confirms sign-in succeeded.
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

For remote access, follow the [HTTPS proxy guidance](setup.md#optional-https-access). Point the proxy at the existing loopback listener. Keep `BIND_HOST=127.0.0.1`. With a single trusted proxy, enable forwarded headers and restart the service from the Ubuntu host.

```bash
printf '\nTRUST_PROXY=true\n' | sudo tee -a /opt/kbnavigator/kbnavigator.env >/dev/null &&
sudo systemctl restart kbnavigator
```

Open the proxy's HTTPS address and verify that you can sign in.
