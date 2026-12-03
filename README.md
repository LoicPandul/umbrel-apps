# Pandul's Umbrel app store

A community app store for [umbrelOS](https://umbrel.com). It holds one app.

## Lightning Address

Receives Lightning payments at `sats@pandul.fr` from a home server, with no node to look after.

The app runs two containers:

- [phoenixd](https://phoenix.acinq.co/server), a self-custodial Lightning node that opens channels and buys inbound liquidity on its own.
- A small LNURL-pay server ([LUD-06](https://github.com/lnurl/luds/blob/luds/06.md), [LUD-12](https://github.com/lnurl/luds/blob/luds/12.md), [LUD-16](https://github.com/lnurl/luds/blob/luds/16.md)) that asks phoenixd for an invoice each time a wallet pays the address. It is a single file with no dependency, run by the official Node.js image.

### How a payment reaches the node

1. A wallet fetches `https://pandul.fr/.well-known/lnurlp/sats`, a static file served by the website. It names the callback, `https://ln.pandul.fr/lnurlp/sats/callback`.
2. The wallet calls the callback with an amount. A tunnel carries the request to the LNURL-pay server, which returns an invoice from phoenixd.
3. The wallet pays the invoice over Lightning.

The static file must be the exact answer of the app's own `/.well-known/lnurlp/sats` route: wallets check each invoice against the `metadata` string of that file.

### Security

- phoenixd's API is never published on the host. It sits on a network private to the app, out of reach of the other apps, and requires a password.
- The LNURL-pay server only holds phoenixd's limited-access password, which can create invoices but cannot send payments. The password is derived on the device at install; no secret is stored in this repository.
- The server answers two `GET` routes and nothing else. Logs hold no address, comment, invoice or URL.
- Requests are rate limited per client and globally. The per-client limit relies on the `CF-Connecting-IP` header, which another app on the device could forge, and many addresses together can still use up the global budget: add a rate-limiting rule on the callback host as well.
- Every invoice is checked (network, amount, description hash) before it is handed out.
- Containers run unprivileged, and the LNURL-pay server on a read-only file system.

### Install

1. In umbrelOS, open the App Store, click the menu at the top right, choose **Community App Stores** and add `https://github.com/LoicPandul/umbrel-apps`.
2. Open the new store and install **Lightning Address**.
3. Back up the seed: 12 words in `data/phoenixd/seed.dat`, inside the app's data folder. Never run two nodes with the same seed.
4. Route a tunnel (for example [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/)) from the callback host to `http://pandul-lightning-address-lnurl:8080`, restricted to the path `/lnurlp/sats/callback`. No port has to be opened on the router.
5. Publish the app's `/.well-known/lnurlp/sats` answer at the same path on the domain of the address.

The first payments are kept by phoenixd as a fee credit, which later pays for the first channel. See [auto liquidity](https://phoenix.acinq.co/server/auto-liquidity).

### Use it for another address

Fork the repository, then change `LNURL_IDENTIFIER`, `LNURL_PUBLIC_BASE_URL` and `LNURL_DESCRIPTION` in `pandul-lightning-address/docker-compose.yml`, and the store and app IDs if you rename them.

## Development

```sh
node --test "test/*.test.mjs"   # unit and HTTP tests, no network
test/e2e/testnet.sh             # the same compose stack on testnet, with Docker
node tools/check-address.mjs name@domain.tld   # asks a live address for an invoice and checks it
```

The server lives in `pandul-lightning-address/lnurl-server.mjs.template`. umbrelOS passes it through `envsubst`, so it must not contain a dollar sign followed by a letter, an underscore or an opening brace; the tests enforce it.
