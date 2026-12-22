#!/bin/bash
# REFERENCE COPY. The live file is /opt/skywatch/deploy.sh, owned by root.
#
# The only thing the pipeline's SSH key may run (see deploy/README.md). It takes a commit id and nothing else,
# so a stolen key can start images from the registry but cannot open a shell or change the server.
#   From the pipeline:  ssh server COMMIT  (registry token on stdin)
#   By hand, to go back: /opt/skywatch/deploy.sh COMMIT
set -euo pipefail
umask 077
cd "$(dirname "$(readlink -f "$0")")"

tag=${SSH_ORIGINAL_COMMAND:-${1:-}}
[[ $tag =~ ^[0-9a-f]{40}$ ]] || { echo "usage: deploy.sh <40 character commit id>" >&2; exit 2; }
exec 9>.deploy.lock
flock -w 300 9 || { echo "another deploy is running" >&2; exit 1; }

previous=$(sed -n 's/^IMAGE_TAG=//p' .image-tag 2>/dev/null || true)
dc() { docker compose -p "${PROJECT:-skywatch}" -f docker-compose.prod.yml --env-file .env.prod --env-file .image-tag "$@"; }
start() { echo "IMAGE_TAG=$1" > .image-tag; dc up -d --remove-orphans --wait --wait-timeout 240; }

echo "IMAGE_TAG=$tag" > .image-tag
restore_tag() { if [[ -n $previous ]]; then echo "IMAGE_TAG=$previous" > .image-tag; else rm -f .image-tag; fi; }
if [[ -n ${SSH_ORIGINAL_COMMAND:-} ]]; then
  # A separate login store, so other projects' registry logins on this server stay as they are.
  DOCKER_CONFIG=$(mktemp -d)
  export DOCKER_CONFIG
  trap 'rm -rf "$DOCKER_CONFIG"' EXIT
  if ! { docker login ghcr.io -u skywatch-deploy --password-stdin >/dev/null && dc pull -q web api worker; }; then
    restore_tag
    echo "could not fetch the images; nothing was changed" >&2
    exit 1
  fi
fi

if ! start "$tag"; then
  dc logs --tail 40 api worker web >&2 || true
  if [[ -n $previous && $previous != "$tag" ]]; then
    echo "the new version is not healthy; going back to $previous" >&2
    start "$previous"
  fi
  exit 1
fi

# Keep this version and the one before it. Only this project's images are touched.
docker image ls --format '{{.Repository}}:{{.Tag}}' \
  | grep -E '^ghcr\.io/211abhi/skywatch-(web|server):' \
  | grep -vE ":($tag|${previous:-$tag})\$" \
  | xargs -r docker image rm >/dev/null || true
echo "running $tag"
