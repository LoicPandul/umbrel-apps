#!/usr/bin/env bash
# End-to-end run on testnet, outside umbrelOS, with no real money, in three
# parts.
#
# 1. Installs the app the way umbrelOS does (copy, template pass, hook,
#    compose up), asks the LNURL server for an invoice and for the invoice of
#    a Nostr zap, and has phoenixd decode them. A local stand-in takes the
#    place of the tunnel; no account is needed. The automatic transfer and
#    the page of the app run against that phoenixd, which has no funds.
# 2. Updates an installation that has no directory for the Nostr key nor for
#    Tor, then runs the app with a stand-in for phoenixd that marks an invoice
#    as paid, and with no way to the Internet for the LNURL server: the zap
#    receipt must reach the local relay, signed, through the proxy alone, and
#    must not leave at all while the proxy is stopped.
# 3. Updates an installation that has no directory for the transfer, then
#    runs the app with a stand-in for phoenixd that holds a balance: the
#    transfer must send it once, wait after a failure, and send nothing twice
#    when it is killed in the middle.
#
# Tor itself is not started: a local SOCKS proxy takes its place. The run with
# the real Tor is test/e2e/tor.sh.
#
# Usage: test/e2e/testnet.sh [work-directory]
# Needs docker compose, envsubst, openssl and node. Removes its containers
# and networks on exit, and empties the data directories of phoenixd; the
# rest of the work directory, which must be new, is left in place.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP="pandul-lightning-address"
PROJECT="${E2E_PROJECT:-pandul-lightning-address-e2e}"
export E2E_DIR="${REPO}/test/e2e"
export E2E_TEST_DIR="${REPO}/test"
export E2E_PORT="${E2E_PORT:-18080}"
WORK="${1:-$(mktemp -d)}"
NODE_IMAGE="node:26.14.0-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f"

APP_SEED="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export APP_SEED

# The certificate of the local relay, trusted by the LNURL server of the run.
export E2E_CERTS="${WORK}/certs"
mkdir -p "${E2E_CERTS}"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
  -keyout "${E2E_CERTS}/key.pem" -out "${E2E_CERTS}/cert.pem" \
  -subj "/CN=relay.zaps.test" \
  -addext "subjectAltName=DNS:relay.zaps.test,DNS:decoy.zaps.test" 2> /dev/null
# A key made for this run and its local relay: readable by the user of the
# relay container, whoever that is on the host.
chmod 644 "${E2E_CERTS}/key.pem"

# What umbrelOS does before it starts an app: render the top-level templates
# with envsubst, then run the pre-start hook, whose failure it ignores.
prepare_app() {
  local template
  for template in "${APP_DATA_DIR}"/*.template; do
    cat "${template}" | envsubst > "${template%.template}"
  done
  "${APP_DATA_DIR}/hooks/pre-start" || true
  # On a device Docker runs as root, and the user 1000 of a container is the
  # user 1000 of the host, to whom the hook gives the directories and who
  # owns the one of phoenixd. Rootless Docker maps the users of a container
  # to other ones: there, the same step is done from inside a container.
  if docker info --format '{{.SecurityOptions}}' | grep --quiet rootless; then
    docker run --rm --volume "${APP_DATA_DIR}/data:/data" --entrypoint chown "${NODE_IMAGE}" \
      -R 1000:1000 /data/nostr /data/sweep /data/settings /data/status /data/phoenixd
  fi
  PHOENIXD_DATA+=("${APP_DATA_DIR}/data/phoenixd")
}

# The data directories of phoenixd that the run filled: each holds a test seed.
PHOENIXD_DATA=()

LAYERS=()
compose() {
  local layer files=(--file "${APP_DATA_DIR}/docker-compose.yml")
  for layer in "${LAYERS[@]}"; do files+=(--file "${E2E_DIR}/${layer}"); done
  docker compose --project-name "${PROJECT}" "${files[@]}" "$@"
}

cleanup() {
  local directory
  compose down --volumes --timeout 20 > /dev/null 2>&1 || true
  # No seed outlives the run, not even one of testnet without funds.
  for directory in "${PHOENIXD_DATA[@]}"; do
    docker run --rm --volume "${directory}:/emptied" --entrypoint find "${NODE_IMAGE}" /emptied -mindepth 1 -delete \
      > /dev/null 2>&1 || true
  done
  PHOENIXD_DATA=()
}
trap cleanup EXIT

# --- 1. A new installation, with phoenixd on testnet --------------------------

# What umbrelOS does at install: copy the package into app data.
mkdir -p "${WORK}/app-data"
cp -a "${REPO}/${APP}" "${WORK}/app-data/"
export APP_DATA_DIR="${WORK}/app-data/${APP}"
prepare_app

LAYERS=(docker-compose.testnet.yml)
compose up --detach --quiet-pull
node "${E2E_DIR}/check.mjs" "http://127.0.0.1:${E2E_PORT}" "${PROJECT}" "${APP_DATA_DIR}/docker-compose.yml"
cleanup

# --- 2. An updated installation, and a zap that gets paid ---------------------

# What an update leaves: the data directory of the version before, which has
# no directory for the Nostr key nor for Tor. An update copies none.
mkdir -p "${WORK}/updated/app-data" "${WORK}/updated/not-copied-by-an-update"
cp -a "${REPO}/${APP}" "${WORK}/updated/app-data/"
export APP_DATA_DIR="${WORK}/updated/app-data/${APP}"
mv "${APP_DATA_DIR}/data/nostr" "${APP_DATA_DIR}/data/tor" "${WORK}/updated/not-copied-by-an-update/"
prepare_app

LAYERS=(docker-compose.testnet.yml docker-compose.paid-zap.yml)
compose up --detach --quiet-pull
node "${E2E_DIR}/check-paid-zap.mjs" "http://127.0.0.1:${E2E_PORT}" "${PROJECT}" "${APP_DATA_DIR}"
cleanup

# --- 3. An updated installation, and a balance that gets transferred ----------

# What an update leaves: the data directory of the version before, which has
# no directory for the offer, the threshold or the report of the transfer.
mkdir -p "${WORK}/transfer/app-data" "${WORK}/transfer/not-copied-by-an-update"
cp -a "${REPO}/${APP}" "${WORK}/transfer/app-data/"
export APP_DATA_DIR="${WORK}/transfer/app-data/${APP}"
for name in sweep settings status; do
  mv "${APP_DATA_DIR}/data/${name}" "${WORK}/transfer/not-copied-by-an-update/"
done
prepare_app

LAYERS=(docker-compose.testnet.yml docker-compose.transfer.yml)
compose up --detach --quiet-pull
node "${E2E_DIR}/check-transfer.mjs" "${PROJECT}" "${APP_DATA_DIR}"
