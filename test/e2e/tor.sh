#!/usr/bin/env bash
# The Tor of the app, for real, outside umbrelOS.
#
# Starts the `tor` service of the app as it ships (image, command line, user,
# networks, restrictions), waits for it to join the Tor network, then checks
# from a container that stands where the LNURL server stands, with the code
# of the LNURL server and no way out but the proxy:
#
#   - the relays of the app are reached through Tor (TLS for their name,
#     then the WebSocket handshake), and are sent nothing: no event, no
#     request. A relay may turn the exits of Tor away: that is its choice and
#     not a fault of the app, so the run says which relays it reached and
#     fails only if it reached none;
#   - Tor turns away any other address, and a request that carries an address
#     instead of a name;
#   - Tor listens nowhere else, and has no control port.
#
# Unlike testnet.sh, this run uses the Internet: the machine it runs on
# connects to the Tor network, and Tor connects to the relays of the app.
#
# Usage: test/e2e/tor.sh [work-directory]
# Needs docker compose, envsubst and node. Removes its containers and
# networks on exit; the work directory is left in place.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP="pandul-lightning-address"
PROJECT="${E2E_PROJECT:-pandul-lightning-address-tor}"
export E2E_DIR="${REPO}/test/e2e"
WORK="${1:-$(mktemp -d)}"
NODE_IMAGE="node:26.14.0-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f"
BOOTSTRAP_TIMEOUT_SECONDS=300

# Never used: phoenixd and the LNURL server are not started.
APP_SEED="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export APP_SEED

# What umbrelOS does at install and before a start: copy the package, render
# the templates, run the hook.
mkdir -p "${WORK}/app-data"
cp -a "${REPO}/${APP}" "${WORK}/app-data/"
export APP_DATA_DIR="${WORK}/app-data/${APP}"
for template in "${APP_DATA_DIR}"/*.template; do
  cat "${template}" | envsubst > "${template%.template}"
done
"${APP_DATA_DIR}/hooks/pre-start" || true
# Rootless Docker maps the users of a container to other ones: there, the
# hook's step is done from inside a container (see testnet.sh).
if docker info --format '{{.SecurityOptions}}' | grep --quiet rootless; then
  docker run --rm --volume "${APP_DATA_DIR}/data/tor:/data" --entrypoint chown "${NODE_IMAGE}" 1000:1000 /data
fi

compose() {
  docker compose --project-name "${PROJECT}" \
    --file "${APP_DATA_DIR}/docker-compose.yml" --file "${E2E_DIR}/docker-compose.tor.yml" "$@"
}
cleanup() {
  compose down --volumes --timeout 20 > /dev/null 2>&1 || true
}
trap cleanup EXIT

step() { echo "ok - $*"; }
fail() {
  echo "FAILED - $*" >&2
  exit 1
}
# One field of the JSON line a probe printed.
field() { node -e 'const value = JSON.parse(process.argv[1])[process.argv[2]]; console.log(value === null ? "null" : value);' "$1" "$2"; }

compose up --detach --quiet-pull tor probe outsider
TOR="$(compose ps --quiet tor)"

# 1. The container is the one of the app, and it joins the Tor network.
inspect() { docker inspect --format "$1" "${TOR}"; }
[[ "$(inspect '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.Privileged}}')" == "1000:1000 true [ALL] false" ]] \
  || fail "the Tor container does not run with the restrictions of the app"
[[ "$(inspect '{{range $name, $unused := .NetworkSettings.Networks}}{{$name}} {{end}}')" == "${PROJECT}_tor ${PROJECT}_tor-out " ]] \
  || fail "the Tor container is on other networks than its two"
[[ -z "$(docker port "${TOR}")" ]] || fail "the Tor container publishes a port"
waited=0
until docker logs "${TOR}" 2>&1 | grep --quiet "Bootstrapped 100%"; do
  [[ "$(inspect '{{.State.Running}}')" == "true" ]] || { docker logs "${TOR}" 2>&1 | tail -20 >&2; fail "Tor stopped"; }
  (( waited < BOOTSTRAP_TIMEOUT_SECONDS )) || { docker logs "${TOR}" 2>&1 | tail -20 >&2; fail "Tor did not join the network in ${BOOTSTRAP_TIMEOUT_SECONDS} s"; }
  sleep 2
  waited=$(( waited + 2 ))
done
if docker logs "${TOR}" 2>&1 | grep --quiet --extended-regexp '\[(warn|err)\]'; then
  docker logs "${TOR}" 2>&1 | grep --extended-regexp '\[(warn|err)\]' | head -5 >&2
  fail "Tor warns about its configuration"
fi
step "$(docker logs "${TOR}" 2>&1 | grep --only-matching --max-count 1 'Tor [0-9.]* running') as 1000:1000, read-only, without capabilities, on its two networks: joined the Tor network in about ${waited} s"

# 2. Where the LNURL server stands, there is no way out but the proxy.
probe() { compose exec -T probe node /app/tor-probe.mjs "$@"; }
[[ -z "$(compose exec -T probe ip route | grep '^default' || true)" ]] || fail "the probe has a default route"
unreachable="$(probe port 192.0.2.1 443)"
[[ "$(field "${unreachable}" error)" == "ENETUNREACH" ]] || fail "an address of the Internet can be tried from the probe: ${unreachable}"
step "from the address of the LNURL server on the network of the proxy: no default route, the Internet is unreachable (ENETUNREACH)"

# 3. The relays of the app, read from its compose file, through Tor.
read -r PROXY RELAYS < <(compose config --format json | node -e '
  let text = "";
  process.stdin.on("data", (chunk) => (text += chunk));
  process.stdin.on("end", () => {
    const { environment } = JSON.parse(text).services.lnurl;
    console.log(environment.NOSTR_PROXY + " " + environment.NOSTR_RELAYS);
  });')
# shellcheck disable=SC2086
reached="$(probe reach "${PROXY}" ${RELAYS})"
node -e '
  const results = JSON.parse(process.argv[1]);
  for (const { relay, reached, reason, attempt, ms } of results) {
    console.log((reached ? "ok - " : "note - ") + relay + (reached
      ? " reached through Tor: valid certificate for its name, WebSocket handshake, " + ms + " ms, try " + attempt
      : " NOT reached through Tor in " + attempt + " tries, each on a new circuit: " + reason));
  }
  const count = results.filter(({ reached }) => reached).length;
  console.log((count > 0 ? "ok - " : "FAILED - ") + count + " of " + results.length + " relays of the app reached through Tor");
  process.exit(count > 0 ? 0 : 1);' "${reached}" \
  || fail "no relay of the app can be reached through Tor"

# 4. Tor answers the LNURL server and nobody else, and refuses an address in
# place of a name.
ADDRESS="${PROXY#socks5h://}"
HOST="${ADDRESS%:*}"
PORT="${ADDRESS#*:}"
allowed="$(probe socks "${HOST}" "${PORT}")"
[[ "$(field "${allowed}" greeting)" == "0500" ]] || fail "Tor does not answer the address of the LNURL server: ${allowed}"
refusal="$(field "${allowed}" address)"
[[ "${refusal}" == 05* && "${refusal}" != 0500* ]] || fail "Tor accepts a request that carries an address: ${allowed}"
step "Tor answers the address of the LNURL server, and refuses a request that carries an address instead of a name (reply ${refusal:0:4})"
turned_away="$(compose exec -T outsider node /app/tor-probe.mjs socks "${HOST}" "${PORT}")"
[[ "$(field "${turned_away}" greeting)" == "" ]] || fail "Tor answers another address of its network: ${turned_away}"
step "Tor turns away another container of its own network: ${turned_away}"

# 5. No other door: no control port, and nothing on the side of the Internet.
control="$(probe port "${HOST}" 9051)"
[[ "$(field "${control}" open)" == "false" ]] || fail "something listens on the control port: ${control}"
OUT_ADDRESS="$(inspect "{{(index .NetworkSettings.Networks \"${PROJECT}_tor-out\").IPAddress}}")"
from_out() {
  docker run --rm --network "${PROJECT}_tor-out" --volume "${E2E_DIR}/tor-probe.mjs:/app/tor-probe.mjs:ro" \
    --entrypoint node "${NODE_IMAGE}" /app/tor-probe.mjs port "$@"
}
for port in "${PORT}" 9051; do
  answer="$(from_out "${OUT_ADDRESS}" "${port}")"
  [[ "$(field "${answer}" open)" == "false" ]] || fail "port ${port} is open on the side of the Internet: ${answer}"
done
step "no control port, and no port at all on the network that leads to the Internet (${OUT_ADDRESS})"

# 6. What Tor remembers is in the data directory of the app, for the next start.
kept="$(docker exec "${TOR}" sh -c 'ls /data | tr "\n" " "')"
[[ "${kept}" == *state* ]] || fail "Tor wrote no state: ${kept}"
step "Tor keeps its state in the data directory of the app: ${kept}"
step "memory of the Tor container: $(docker stats --no-stream --format '{{.MemUsage}}' "${TOR}")"

echo "All Tor checks passed."
