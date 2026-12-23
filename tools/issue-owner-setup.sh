#!/usr/bin/env bash
set +x
set -euo pipefail

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# == 0 ]] || die "Usage: bash tools/issue-owner-setup.sh"
[[ -t 0 && -t 1 ]] || die "Run this command from a private interactive terminal without redirecting output."

rows=$(docker container ls --no-trunc --filter status=running \
  --filter label=com.docker.compose.project \
  --filter label=com.docker.compose.service=kbnavigator \
  --filter label=com.docker.compose.oneoff=False \
  --format '{{.ID}}{{"\t"}}{{.Label "com.docker.compose.project"}}{{"\t"}}{{.Names}}') ||
  die "Could not list containers. Check the current Docker connection and your access."

ids=()
projects=()
names=()
commands=()
supported='running ["node","server/server.js","--owner-setup-socket"]'
has_supported=false
if [[ -n $rows ]]; then
  while IFS=$'\t' read -r id project name; do
    [[ $id =~ ^[a-f0-9]{64}$ && $project =~ ^[a-z0-9][a-z0-9_-]*$ && $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] ||
      die "Could not identify the discovered containers. No setup code was issued."
    # Verify the running container has the private Owner setup socket enabled.
    status=$(docker container inspect --format '{{.State.Status}} {{json .Config.Cmd}}' "$id") ||
      die "Could not verify container $name. Run the command again after checking the Docker connection."
    [[ $status == 'running '* ]] || continue
    ids+=("$id")
    projects+=("$project")
    names+=("$name")
    commands+=("$status")
    if [[ $status == "$supported" ]]; then has_supported=true; fi
  done <<< "$rows"
fi

$has_supported ||
  die "No running KB Navigator Compose container with interactive Owner setup support was found on the current Docker connection."

selected=0
if (( ${#ids[@]} > 1 )); then
  printf 'More than one KB Navigator container is running. Choose the installation for this setup code.\n' >&2
  for index in "${!ids[@]}"; do
    note=""
    if [[ ${commands[index]} != "$supported" ]]; then note=" (interactive setup unavailable)"; fi
    printf '  %s) %s / %s%s\n' "$((index + 1))" "${projects[index]}" "${names[index]}" "$note" >&2
  done
  printf 'Enter a number or press Enter to cancel: ' >&2
  if ! read -r choice || [[ -z $choice ]]; then
    die "Selection cancelled. No setup code was issued."
  fi
  selected=""
  for index in "${!ids[@]}"; do
    if [[ $choice == "$((index + 1))" ]]; then
      selected=$index
      break
    fi
  done
  [[ -n $selected ]] || die "Invalid selection. No setup code was issued."
fi
[[ ${commands[selected]} == "$supported" ]] ||
  die "The selected container does not support interactive Owner setup. No setup code was issued."

# Exec on the resolved container ID so a replacement cannot change the target.
exec docker container exec -it "${ids[selected]}" node server/account-operator.js issue-setup-live
