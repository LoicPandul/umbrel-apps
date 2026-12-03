#!/usr/bin/env bash
# End-to-end run on testnet, outside umbrelOS, with no real money:
# installs the app the way umbrelOS does (copy, template pass, compose up),
# asks the LNURL server for an invoice and has phoenixd decode it.
#
# Usage: test/e2e/testnet.sh [work-directory]
# Needs docker compose, envsubst and node. Removes its containers, network
# and volume on exit; the work directory is left in place.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP="pandul-lightning-address"
PROJECT="${E2E_PROJECT:-pandul-lightning-address-e2e}"
export E2E_PORT="${E2E_PORT:-18080}"
WORK="${1:-$(mktemp -d)}"

# What umbrelOS does at install: copy the package into app data, then render
# the top-level templates with envsubst.
mkdir -p "${WORK}/app-data"
cp -a "${REPO}/${APP}" "${WORK}/app-data/"
export APP_DATA_DIR="${WORK}/app-data/${APP}"
APP_SEED="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export APP_SEED
for template in "${APP_DATA_DIR}"/*.template; do
  cat "${template}" | envsubst > "${template%.template}"
done

compose() {
  docker compose --project-name "${PROJECT}" \
    --file "${APP_DATA_DIR}/docker-compose.yml" \
    --file "${REPO}/test/e2e/docker-compose.testnet.yml" "$@"
}

cleanup() {
  compose down --volumes --timeout 20 > /dev/null 2>&1 || true
}
trap cleanup EXIT

compose up --detach --quiet-pull

node "${REPO}/test/e2e/check.mjs" "http://127.0.0.1:${E2E_PORT}" "${PROJECT}"
