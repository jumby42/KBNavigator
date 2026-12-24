# Install KB Navigator v1.0.0 with Docker Compose

Use these three steps in Bash on Ubuntu 24.04 LTS x64 with administrator access. Run one block at a time and continue after it succeeds. On another Linux x64 distribution, see [Docker prerequisites](#docker-prerequisites).

## 1. Prepare Docker

```bash
(
  set -euo pipefail
  fail() { printf '%s\n' "$*" >&2; exit 1; }

  [[ $(uname -m) == x86_64 ]] || fail 'This release requires Linux x64 (x86_64).'
  . /etc/os-release
  if [[ $ID == ubuntu && $VERSION_ID == 24.04 ]]; then
    if ! command -v docker >/dev/null; then
      packages=$(dpkg-query -W -f='${db:Status-Status} ${Package}\n' |
        awk '$1 !~ /^(not-installed|config-files)$/ &&
          $2 ~ /^(docker.*|podman-docker|containerd|containerd\.io|runc|moby-.*)$/ { print $2 }')
      [[ -z $packages ]] || fail "Existing Docker or runtime packages found: $packages. Ask your administrator to finish or repair the existing install."
      if [[ -e /etc/apt/keyrings/docker.asc || -L /etc/apt/keyrings/docker.asc ||
            -e /etc/apt/sources.list.d/docker.sources || -L /etc/apt/sources.list.d/docker.sources ]] ||
         grep -rsqF 'download.docker.com' /etc/apt/sources.list /etc/apt/sources.list.d; then
        fail 'An existing Docker APT configuration was found. Ask your administrator to finish or repair it.'
      fi

      sudo apt-get update
      sudo apt-get install -y --no-remove ca-certificates curl openssl
      sudo install -m 0755 -d /etc/apt/keyrings
      sudo curl -q -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
      sudo chmod a+r /etc/apt/keyrings/docker.asc
      sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: noble
Components: stable
Architectures: amd64
Signed-By: /etc/apt/keyrings/docker.asc
EOF
      sudo apt-get update
      sudo apt-get install -y --no-remove docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
      sudo systemctl start docker
    elif ! command -v curl >/dev/null || ! command -v openssl >/dev/null; then
      sudo apt-get update
      sudo apt-get install -y --no-remove ca-certificates curl openssl
    fi
  fi

  command -v curl >/dev/null && command -v openssl >/dev/null ||
    fail 'Install curl, OpenSSL and CA certificates, then rerun this step.'
  engine=$(sudo docker version --format '{{.Server.Version}}') ||
    fail 'Cannot reach the Docker daemon. Check that Docker is installed and running.'
  compose=$(sudo docker compose version --short) ||
    fail 'Install the Docker Compose plugin, then rerun this step.'
  [[ $engine =~ ^(0|[1-9][0-9]*)\. && ${BASH_REMATCH[1]} -ge 28 ]] ||
    fail "Docker Engine 28 or later is required. Found: $engine."
  [[ $compose =~ ^v?(0|[1-9][0-9]*)\. && ${BASH_REMATCH[1]} -ge 2 ]] ||
    fail "Docker Compose 2 or later is required. Found: $compose."
  sudo docker compose up --help | grep -F -- '--wait' >/dev/null ||
    fail 'This Compose plugin must support up --wait. Update it and rerun this step.'
  printf 'Docker Engine %s and Compose %s are ready.\n' "$engine" "$compose"
)
```

<details>
<summary>What this does</summary>

- The block checks that the computer uses Linux x64. On Ubuntu 24.04, it skips Docker installation if the Docker command is already present and checks the existing installation below. If the command is missing but Docker packages, runtime packages, or repository settings are present, it stops so the existing setup can be repaired without overwriting it.
- `apt-get update` refreshes Ubuntu's package lists so APT knows which versions are available. CA certificates let curl verify HTTPS servers. Curl downloads the Docker signing key and the release files. OpenSSL generates the private session secret in step 2. If Docker is already installed on Ubuntu 24.04, this tool installation runs only when curl or OpenSSL is missing.
- On a fresh Ubuntu installation, the block saves Docker's public signing key and adds [Docker's official APT repository](https://docs.docker.com/engine/install/ubuntu/). The source entry tells APT to use that key to verify Docker's signed package lists. APT refreshes its lists again so it can install packages verified through those lists.
- Docker Engine is the background service that manages containers. The Docker command talks to it, containerd runs the containers, and the Compose plugin reads the app's service configuration and starts it. Buildx supplies Docker's image-building tools. The block starts the Docker service after a fresh install.
- `sudo` grants administrator access for system package changes and access to the Docker service. Enter your own password if prompted. The `-y` flag answers APT's normal confirmation automatically. `--no-remove` still makes APT stop if resolving a conflict would remove an installed package.
- The block checks the running Docker server for Engine 28 or later, checks for Compose 2 or later, and verifies that Compose supports waiting for startup. Engine 28 or later provides the [loopback port publishing behavior](https://docs.docker.com/engine/network/port-publishing/#publishing-ports) used in step 2. The final line prints both versions when the checks pass.

</details>

## 2. Download and start KB Navigator

```bash
(
  set -euo pipefail
  umask 077
  fail() { printf '%s\n' "$*" >&2; exit 1; }
  assets=https://github.com/jumby42/KBNavigator/releases/download/v1.0.0
  image=ghcr.io/jumby42/kbnavigator@sha256:98c910c15aaa2a896da9a515b40de00a9edc003c2fdec043c56c08a747af55fa
  install_dir="$HOME/kbnavigator-docker-1.0.0"
  mkdir -p -- "$install_dir"
  [[ -d $install_dir && ! -L $install_dir && -O $install_dir ]] ||
    fail "Use a regular installation directory owned by you: $install_dir"
  cd -- "$install_dir"
  mode=$(stat -c '%a' .)
  (( (8#$mode & 022) == 0 )) || fail 'Remove group and other write access from the installation directory first.'

  temp=$(mktemp -d ./.download.XXXXXXXX)
  trap 'rm -f -- "$temp/compose.yaml" "$temp/SHA256SUMS" "$temp/.env"; rmdir -- "$temp"' EXIT
  (
    cd -- "$temp"
    curl -q -fsSL --retry 3 -o compose.yaml "$assets/compose.yaml"
    curl -q -fsSL --retry 3 -o SHA256SUMS "$assets/SHA256SUMS"
    checksum=$(awk '$2 == "compose.yaml" { print; count++ } END { if (count != 1) exit 1 }' SHA256SUMS) ||
      fail 'Expected one Compose checksum in the v1.0.0 checksum file.'
    printf '%s\n' "$checksum" | sha256sum --check --strict
  )
  for file in compose.yaml SHA256SUMS; do
    if [[ -e $file || -L $file ]]; then
      [[ -f $file && ! -L $file ]] && cmp -s -- "$temp/$file" "$file" ||
        fail "Existing $file differs from the release. See Recover an interrupted or changed setup."
    else
      ln -T -- "$temp/$file" "$file"
    fi
  done

  if [[ ! -e .env && ! -L .env ]]; then
    secret=$(openssl rand -hex 32) || fail 'Session secret generation failed. Rerun this step after fixing OpenSSL.'
    [[ $secret =~ ^[0-9a-f]{64}$ ]] || fail 'OpenSSL did not produce a valid session secret.'
    printf 'KBNAVIGATOR_IMAGE=%s\nSESSION_SECRET=%s\n' "$image" "$secret" > "$temp/.env"
    ln -T -- "$temp/.env" .env
  fi
  [[ -f .env && ! -L .env && -O .env && $(stat -c '%a' .env) == 600 ]] ||
    fail 'Expected a regular .env owned by you with mode 600. See Recover an interrupted or changed setup.'
  port=$(LC_ALL=C awk -F= -v image="$image" '
    BEGIN { port = 3000 }
    $0 == ("KBNAVIGATOR_IMAGE=" image) && !seen_image++ { next }
    /^SESSION_SECRET=[0-9a-fA-F]+$/ && length($2) == 64 && !seen_secret++ { next }
    /^TRUST_PROXY=(true|false)$/ && !seen_proxy++ { next }
    /^KBNAVIGATOR_PORT=[1-9][0-9]*$/ && $2 + 0 <= 65535 && !seen_port++ {
      port = $2; next
    }
    { invalid = 1 }
    END { if (invalid || !seen_image || !seen_secret) exit 1; print port }
  ' .env) || fail 'The existing .env does not match this setup. See Recover an interrupted or changed setup.'

  unset KBNAVIGATOR_IMAGE SESSION_SECRET TRUST_PROXY KBNAVIGATOR_PORT
  sudo docker compose --env-file .env -f compose.yaml config --quiet
  sudo docker compose --env-file .env -f compose.yaml pull
  sudo docker compose --env-file .env -f compose.yaml up -d --wait
  sudo docker compose --env-file .env -f compose.yaml ps
  curl -q -fsS --retry 10 --retry-connrefused --retry-delay 2 --max-time 5 "http://127.0.0.1:$port/api/ready"
  printf '\nOpen http://127.0.0.1:%s\n' "$port"
)
```

<details>
<summary>What this does</summary>

- The block creates or reuses a dedicated folder named `kbnavigator-docker-1.0.0` under your home directory. It checks that you own the folder and that other users cannot write to it.
- Curl downloads `compose.yaml` and `SHA256SUMS` from the [published v1.0.0 release](https://github.com/jumby42/KBNavigator/releases/tag/v1.0.0) into a temporary folder. The block computes the Compose file's SHA-256 checksum and compares it with the expected value in `SHA256SUMS`. Look for `compose.yaml: OK`. Only after that check passes does the block put the two files in place.
- The image reference includes the exact digest published for v1.0.0. A tag can point to a different image later. The digest identifies the same image on every pull.
- On the first run, OpenSSL generates a random secret the app uses to protect sign-in sessions. The block stores it alongside the image reference in `.env` with mode `600`, which gives only your account read and write permissions. It checks and reuses an existing `.env` without overwriting the file or changing the secret.
- Compose checks its configuration, pulls the pinned image, and starts the service in the background. The app writes its data to a named Docker volume outside the container's filesystem so the data survives a container replacement. See [Maintenance](#maintenance) for the volume and backup details.
- Compose waits for the app's health check and lists the service status. The last request checks readiness at the local web address. Look for a healthy `kbnavigator` service and `{"ready":true}`, followed by the address to open in step 3.
- If a download, image pull, or startup check is interrupted, fix the reported problem and rerun the block. It reuses matching release files and valid settings, cleans up temporary files when the block exits normally or on a command error, and stops if files already in place differ from the release or the configuration fails validation. See [Recover an interrupted or changed setup](#recover-an-interrupted-or-changed-setup) for specific errors.

</details>

<a name="create-the-owner-account"></a>

## 3. Create the Owner account and sign in

Open **http://127.0.0.1:3000** in a browser on the same computer. Use the address printed in step 2 if you changed the port. If your browser runs on another computer, follow [Open the app over SSH](#open-the-app-over-ssh) first.

When you see **Setup Owner**, run this in a private terminal on the computer running Docker.

```bash
cd -- "$HOME/kbnavigator-docker-1.0.0" &&
sudo docker compose --env-file .env -f compose.yaml exec kbnavigator node server/account-operator.js issue-setup-live
```

Paste the code into **Setup Owner**, choose a username and password, and create the account. Sign in with those credentials to open the knowledge base.

<details>
<summary>What this does</summary>

- The command asks the running app for a one-time code that authorizes creation of the first Owner account. Keep the code private. It expires after 15 minutes. If it expires before you create the account, run the command again.
- The app listens on the Docker computer's loopback address by default. If your browser runs on another computer, the [SSH tunnel](#open-the-app-over-ssh) forwards your browser computer's local port to the server's local port without exposing the app's port to the network.

</details>

## Docker prerequisites

On other Linux x64 distributions, follow [Docker's installation instructions](https://docs.docker.com/engine/install/) for your distribution. Install curl, OpenSSL and CA certificates using the distribution's package manager, then run step 1 to check the tools. If an existing Docker installation fails the checks, ask your administrator to repair or update it using the same installation method.

## Recover an interrupted or changed setup

- If a download, checksum check or pull fails, fix the reported error and rerun step 2. Completed release files and a valid `.env` are reused. Temporary downloads are checked before they enter the installation directory.
- If `compose.yaml` or `SHA256SUMS` differs from the release, inspect it. For an interrupted fresh setup, move the mismatched file aside and rerun step 2. For a customized installation, preserve its files and follow the [operations guide](docs/operations.md#backups-and-updates).
- If `.env` fails validation, inspect it privately. For a file you own with loose permissions, run `chmod 600 .env` and retry. Keep the existing session secret and restore the matching v1.0.0 image reference or the correct file from a private backup. The quick start accepts the two generated settings plus the optional port and proxy settings below, with each setting on its own line. Use the [operations guide](docs/operations.md#backups-and-updates) for an existing customized installation.
- If port 3000 is busy, edit `.env` and add `KBNAVIGATOR_PORT=3001` on its own line, or change the existing setting to a free port. Rerun step 2 and use the address it prints.
- If the service fails to start or become ready, run `sudo docker compose logs --tail=50 kbnavigator` from the installation directory.

## Open the app over SSH

If you already have SSH access, run this on the computer with the browser. Replace `user@server.example.com` with your existing SSH login.

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3000:127.0.0.1:3000 user@server.example.com
```

Keep the tunnel open and visit **http://127.0.0.1:3000**. The first port is the browser computer's port. Change it and the browser URL if that port is busy. The second port must match the port printed in step 2. Use a separate terminal on the Docker computer to issue the Owner setup code. Press Ctrl+C in the tunnel terminal when finished.

## Optional HTTPS access

For ongoing remote access, use an HTTPS reverse proxy on the Docker computer with a hostname and a trusted TLS certificate. Keep Compose bound to loopback and point the proxy at `http://127.0.0.1:3000` or your configured port.

With one trusted reverse proxy, configure it to set the forwarded protocol and append the actual client address. In the installation directory, edit `.env` to add or set `TRUST_PROXY=true` on its own line. Run `sudo docker compose up -d --wait`, then verify sign-in at the proxy's HTTPS address.

## Maintenance

Run Compose commands from `$HOME/kbnavigator-docker-1.0.0`.

- **Data.** Compose stores articles, users, settings, drafts, history, backups, audit records, logs and sessions in the named `kbn_data` volume at `/app/data`. Keep the same Compose project name and volume when replacing the image. Run one app instance per volume. A bind mount must be writable by UID and GID 1000. Before restoring, leave enough space on the volume for the expanded archive and a safety backup.
- **Container hardening.** Compose makes the container filesystem read-only, drops optional Linux capabilities, and prevents the process from gaining privileges. The data volume stays writable. The container also has a writable `/tmp` that is cleared when the container stops.
- **Network access.** Keep incoming access limited to the clients or reverse proxy that need it. Use SSH on a trusted network and keep port 22 off the public internet. The app's core features work without internet access. To restrict outgoing internet access, configure the Docker host or network firewall. Compose leaves that restriction to you.
- **Backup and recovery.** Use **Settings → Backup Manager** for an application backup. Keep the download and your private `.env` in protected storage separate from the app. For a full installation backup or rollback, stop the app and preserve the entire volume with the matching image and configuration. Follow [Backups and updates](docs/operations.md#backups-and-updates) for supported formats, update preparation and recovery.
- **Stop or start.** `sudo docker compose stop` keeps the app's container and data. Resume with `sudo docker compose up -d --wait`.
- **Remove.** `sudo docker compose down` removes the container and keeps the data volume. Adding `--volumes` deletes the volume and its data.

### Back up the installation

The data volume is writable even though the container filesystem is read-only. For a full installation backup, run this from the installation directory. Use new output names for each backup.

```bash
sudo docker compose stop kbnavigator && (
  set -euC
  umask 077
  sudo docker compose run --rm --no-deps -T kbnavigator tar -C /app/data -czf - . > kbn-data.tar.gz
  cat .env > kbn-config.env
)
sudo docker compose up -d --wait
```

Check that the backup commands succeeded and list the archive with `tar -tzf kbn-data.tar.gz`. Copy both files to protected storage outside the app.
