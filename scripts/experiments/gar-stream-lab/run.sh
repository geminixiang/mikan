#!/bin/bash
set -euo pipefail
umask 077
ulimit -c 0
fail() { echo "$1" >&2; exit 1; }
[[ $# -ge 1 && $# -le 3 ]] || fail 'Usage: bash run.sh /path/to/oc [docker-context] [image]'
context=${2:-${DOCKER_CONTEXT:-}}
image=${3:-mikan-sandbox:local}
[[ $image =~ ^[a-zA-Z0-9][a-zA-Z0-9._/:-]*$ ]] || fail 'Invalid image name.'
[[ $context =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || fail 'Specify a local Docker context explicitly.'
[[ $(uname -s) == Darwin ]] && command -v sandbox-exec >/dev/null || fail 'Requires macOS sandbox-exec.'
oc=$(cd -- "$1" && pwd -P)
cd -- "$(dirname "$0")"
repo=$(cd ../../.. && pwd -P)
[[ -f $repo/dist/sandbox/github-attachment.js ]] || fail 'Build Mikan first.'
[[ -r oc-revision.txt ]] || fail 'Missing oc-revision.txt.'
revision=$(<oc-revision.txt)
[[ $revision =~ ^[0-9a-f]{40}$ && $(git -C "$oc" rev-parse HEAD 2>/dev/null) == "$revision" ]] || fail 'OC revision mismatch.'
[[ -d $oc/node_modules/@hono/node-server ]] || fail 'OC dependencies must already be installed.'
work=$(mktemp -d /tmp/mikan-gar.XXXXXXXX)
contextDir=${DOCKER_CONFIG:-$HOME/.docker}
name="mikan-gar-${work##*.}"
profile='(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(deny network-inbound (local ip "*:*"))'
isolated() {
  env -i GIT_NO_LAZY_FETCH=1 PATH="$PATH" HOME="$work" DOCKER_CONFIG="$contextDir" TMPDIR="$work" sandbox-exec -p "$profile" "$@" 2>/dev/null
}
engine() { isolated docker --context "$context" "$@"; }
cleanup() {
  if [[ -f $work/cid ]]; then
    id=$(<"$work/cid")
    [[ $id =~ ^[0-9a-f]{64}$ ]] && engine rm -f "$id" >/dev/null || :
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
endpoint=$(engine context inspect "$context" --format '{{.Endpoints.docker.Host}}') || fail 'Cannot inspect context.'
[[ $endpoint == unix:///* ]] || fail 'Only local Unix socket contexts are allowed.'
[[ $(engine image inspect "$image" --format '{{len .Config.Volumes}}') == 0 ]] || fail 'Need a local image without image volumes.'
cp suite.mjs lab.mjs public.mjs tls.mjs fixture.ts guest.py build.py "$work/"
ln -s "$repo/dist" "$work/dist"
mkdir "$work/oc"
isolated git -C "$oc" archive "$revision" src migrations package.json | tar -xf - -C "$work/oc" 2>/dev/null || fail 'Cannot archive pinned OC source.'
mkdir -p "$work/oc/catalog/apps"
for file in action-contracts.generated.ts registry.generated.ts registry.cloudflare.generated.ts; do
  cp "$oc/src/providers/$file" "$work/oc/src/providers/" || fail 'Generate the OC catalog first.'
done
cp "$oc/catalog/apps/github.json" "$work/oc/catalog/apps/" || fail "Build OC catalog first."
ln -s "$oc/node_modules" "$work/oc/node_modules"
cd "$work"
cert() {
  isolated openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$1.invalid" \
    -addext "subjectAltName=$2" -addext 'basicConstraints=critical,CA:FALSE' \
    -keyout "$1.key" -out "$1.crt" || fail 'Local TLS setup failed.'
}
cert private 'DNS:us-central1-python.pkg.dev,DNS:us-central1-npm.pkg.dev'
cert public 'IP:127.0.0.2'
chmod 644 private.crt public.crt
isolated python3 -I build.py || fail 'Synthetic package build failed.'
isolated node --no-warnings suite.mjs "$context" "$name" "$image" || fail 'Integration failed.'
