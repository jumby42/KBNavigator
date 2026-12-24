# Install KB Navigator with Docker Compose

Use a Linux x64 computer with administrator access. Run the commands in order in the same Bash terminal on that computer. Continue after each block succeeds. Docker commands use `sudo` because they control the system Docker daemon.

## 1. Check the host and install Docker

```bash
uname -m
cat /etc/os-release
```

Look for `x86_64`. The fresh-host commands below are for Ubuntu 24.04 LTS (`VERSION_ID="24.04"`). On other Linux x64 distributions, use [Docker's installation instructions for your distribution](https://docs.docker.com/engine/install/) and install `curl`, `openssl` and CA certificates with its package manager.

If Docker is already installed, skip the repository and engine installation and go to the version checks. On Ubuntu you can install missing download tools with these commands. APT should finish without errors.

```bash
sudo apt update &&
sudo apt install ca-certificates curl openssl
```

On a fresh Ubuntu host, check for an existing Docker installation, conflicting runtime packages, or an existing Docker repository before adding anything.

```bash
command -v docker || true
dpkg-query -W -f='${db:Status-Status} ${Package}\n' \
  docker-ce docker-ce-cli docker.io docker-compose docker-compose-v2 docker-doc \
  docker-buildx podman-docker containerd.io containerd runc 2>/dev/null |
  awk '$1 == "installed" { print $2 }'
grep -rlF 'download.docker.com' /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null || true
ls /etc/apt/keyrings/docker.asc /etc/apt/sources.list.d/docker.sources 2>/dev/null || true
```

These checks should print nothing on a clean host. If they list an existing installation, use it if it passes the version checks below. If they list conflicting packages or repository files, have the host administrator resolve them before continuing. [Docker's Ubuntu instructions](https://docs.docker.com/engine/install/ubuntu/)

Add Docker's official signing key and APT repository. The second update should show Docker's Ubuntu repository. Confirm the package installation when APT prompts.

```bash
(
  set -eu
  sudo install -d -m 0755 /etc/apt/keyrings
  sudo curl --fail --silent --show-error --location \
    --output /etc/apt/keyrings/docker.asc https://download.docker.com/linux/ubuntu/gpg
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
  sudo apt update
  sudo apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  sudo systemctl start docker
)
```

Check the tools, including on an existing installation.

```bash
sudo docker version
sudo docker compose version
curl --version
openssl version
```

Check **Server → Engine → Version** for 28.0 or later. `docker compose version` should report Compose v2 or a later compatible plugin. `curl` and OpenSSL should print their versions. Engine 28.0 is the minimum for the [localhost port publishing behavior](https://docs.docker.com/engine/network/port-publishing/#publishing-ports) used below. If any check fails, resolve it before continuing.

## 2. Select a release and download Compose

Pick a version from [GitHub Releases](https://github.com/jumby42/KBNavigator/releases). The commands select `v1.0.0`. For a different release, change `version` to its tag without the initial `v`. Use a new directory for a fresh installation.

```bash
version=1.0.0
install_dir="$HOME/kbnavigator-docker-$version"
release_base=https://github.com/jumby42/KBNavigator/releases
release_page="$release_base/tag/v$version"
assets="$release_base/download/v$version"

mkdir -- "$install_dir" &&
cd -- "$install_dir" &&
curl -fSL -o compose.yaml "$assets/compose.yaml" &&
curl -fSL -o SHA256SUMS "$assets/SHA256SUMS" &&
printf 'Release notes: %s\n' "$release_page"
```

The block saves `compose.yaml` and `SHA256SUMS` and prints the exact release page. If a download fails after the directory was created, stay in that directory and rerun the two `curl` commands after checking the tag. Use the named release assets.

Check the Compose file against its entry in the downloaded checksum list.

```bash
checksum=$(awk '$2 == "compose.yaml" { print; count++ } END { if (count != 1) exit 1 }' SHA256SUMS) &&
printf '%s\n' "$checksum" | sha256sum --check --strict
```

Continue only if you see `compose.yaml: OK`. If the entry is missing or verification fails, download both files again from the same release and repeat the check.

## 3. Configure and start KB Navigator

Open the printed release page. Copy the full image reference from its release notes, including `@sha256:` and all 64 hex characters. If you see only a tag or the release gives no digest-qualified image, stop and check the release page. Paste the reference at the prompt below and press Enter. The block creates `.env` with mode `600` and refuses to overwrite an existing file.

```bash
(
  set -euC
  umask 077
  IFS= read -r -p 'Digest-qualified image reference from the release notes: ' image
  if [[ ! $image =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]; then
    printf '%s\n' 'Copy the full ghcr.io image reference ending in @sha256: followed by 64 hex characters.' >&2
    exit 1
  fi
  secret=$(openssl rand -hex 32)
  printf 'KBNAVIGATOR_IMAGE=%s\nSESSION_SECRET=%s\n' "$image" "$secret" > .env
  stat -c '%a %n' .env
)
```

Expect `600 .env`. Keep the file private. It contains the session secret. Start the service from the installation directory.

```bash
sudo docker compose config --quiet &&
sudo docker compose pull &&
sudo docker compose up -d --wait
```

Expect a successful image pull and a started service. The pull uses the digest you entered. If Compose reports that port 3000 is already in use, choose a free loopback port. For example, to use 3001, run these commands and use 3001 in the health check and as the server port in the browser instructions below.

```bash
printf '\nKBNAVIGATOR_PORT=3001\n' >> .env
sudo docker compose up -d --wait
```

Check that the service is healthy before opening the browser.

```bash
sudo docker compose ps
curl -fsS --retry 10 --retry-connrefused --retry-delay 2 --max-time 5 \
  http://127.0.0.1:3000/api/ready
```

Expect `kbnavigator` to be running and healthy, with the port bound to `127.0.0.1`. The HTTP response should be `{"ready":true}`. If the checks fail, inspect the startup logs with `sudo docker compose logs --tail=50 kbnavigator` and repeat the checks after resolving the error. Readiness can succeed before the Owner account exists.

## 4. Open the app and create the Owner account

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

  After SSH connects, the command stays running without opening a remote shell. Open **http://127.0.0.1:3000** on your browser computer. In `-L` the first port is on the browser computer and the second is on the server. If local port 3000 is busy, change the first port to 3001 and open **http://127.0.0.1:3001**. If you changed the server port in step 3, also change the second port to match. Press Ctrl+C in the tunnel terminal when finished.

1. Wait for **Setup Owner** in the browser. Use a private interactive terminal on the Docker host, directly or over SSH. Go back to the installation folder. If you chose a different version, use it in the folder name.

   ```bash
   cd -- "$HOME/kbnavigator-docker-1.0.0" &&
   sudo docker compose exec kbnavigator node server/account-operator.js issue-setup-live
   ```

2. The command prints a setup code. Paste it directly into **Setup Owner**, enter your new username and password, and create the account. Keep the code private. It works once and expires after 15 minutes. Run the same command again if it expires.
3. At the sign-in form, enter the Owner credentials you just created. The knowledge base home page confirms sign-in succeeded.

For more about the Owner account, see `docs/accounts.md` in the source archive.

## Optional HTTPS access

For ongoing access from another computer, use an HTTPS reverse proxy on the Docker host. Keep the Compose port bound to `127.0.0.1` and point the proxy at `http://127.0.0.1:3000` (or your configured port). Set up a hostname and a trusted TLS certificate on the proxy.

With one trusted reverse proxy, have the proxy set the forwarded protocol and append the actual client address. From the installation directory, run:

```bash
printf '\nTRUST_PROXY=true\n' >> .env
sudo docker compose up -d --wait
```

Open the proxy's HTTPS address and verify that you can sign in. The default direct connection uses `TRUST_PROXY=false`.

## Persistent data

Compose stores files in the named volume `kbn_data` at `/app/data`. This includes articles, users, settings, drafts, history, backups, audit records, logs, and sessions. Keep the same Compose project name and volume when replacing the image. Run one app instance per data volume. If you replace the named volume with a Linux bind mount, give the app's runtime UID and GID, both `1000`, write access to that directory.

The hardened Compose file makes the container filesystem read-only, drops its optional Linux capabilities, and prevents the process from gaining privileges. The data volume remains writable. Restore work uses the backup directory on that volume, so leave enough volume space for the expanded archive and a safety backup. The container also has a writable `/tmp` that is cleared when it stops.

Keep inbound access limited to the clients or reverse proxy that need it. The app's core features run without internet access. You can restrict outbound internet access using your Docker host or network firewall. The supplied Compose file leaves that restriction to the operator.

## Back up the installation

Use **Settings → Backup Manager** to create and download an application backup. For a full installation backup, stop the app and copy the entire volume along with your private `.env` file. The in-app restore flow covers the application archive.

```bash
sudo docker compose stop kbnavigator && (
  set -euC
  umask 077
  sudo docker compose run --rm --no-deps -T kbnavigator tar -C /app/data -czf - . > kbn-data.tar.gz
  cat .env > kbn-config.env
)
sudo docker compose up -d --wait
```

Use new output filenames each time. Check the archive with `tar -tzf kbn-data.tar.gz`, then copy both files to protected storage separate from the app.

For compatible formats, update preparation, and recovery, see **Backups and updates** in `docs/operations.md` in the source archive.

## Stop or remove

- `sudo docker compose stop` stops the app and keeps its container and data. Use `sudo docker compose up -d --wait` to start it again.
- `sudo docker compose down` removes the container and keeps the named data volume.
- `sudo docker compose down --volumes` also deletes the project's named data volume. Run it only when you intend to erase the installation.
