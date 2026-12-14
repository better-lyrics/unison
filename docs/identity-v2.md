# Identity v2

Each browser binds a P-384 and ML-DSA-65 key pair to the existing identity. The same
`keyId` keeps votes, submissions and ratings together. Both keys sign the login challenge,
new key bindings and device revocations. Ordinary extension requests use bearer tokens.

## Device sessions

1. Fetch a nonce from **GET /auth/challenge**.
2. Sign the nonce in a v2 body for **POST /auth/device** with audience **unison**.
   Unison consumes the challenge once and returns the identity, device ID and tokens in
   the data object. The access expiry (expiresAt) is in Unix seconds.
3. The background holds the tokens in browser session storage. Before expiry, send
   **POST /auth/refresh** with a JSON body containing only refreshToken. Atomic redemption
   returns a new set. After a 401 or browser restart, sign a fresh challenge.

| Field | Send only to | Lifetime |
| --- | --- | --- |
| accessToken | Unison routes accepting sessions | 15 minutes |
| lyricsToken | Lyric and ranking reads, including through the lyrics Worker | 15 minutes |
| storeToken | Theme Store installs, ratings and personal ratings | 15 minutes |
| refreshToken | Unison refresh endpoint | 30 days, single use |

Unison checks device status, bans and the P-256 cutoff when accepting opaque device tokens.
The Store verifies its ES384 JWT locally with issuer **unison**, audience **theme-store**
and scope **themes**. Revocation reaches the Store at expiry. Only the lyricsToken may
travel through the lyrics Worker. Keep all tokens out of logs, query strings and exports.

The website keeps its origin-bound **POST /auth/session** exchange. The certificate sections
below document the optional compatibility protocol. Token deployments leave its issuer unset.

## Encoding

- **Base64** means standard base64 with padding (what `btoa` produces). JWK coordinates stay
  base64url, as WebCrypto exports them. Public keys must use the one canonical encoding: verifiers
  decode, re-encode and compare, so whitespace or nonzero spare bits are refused. Otherwise one key
  could have several `deviceKeyId`s.
- **Canonical JSON** is the v1 scheme: object keys sorted, no whitespace, `undefined` fields
  dropped, arrays in order. The signed bytes are its UTF-8 encoding.
- Times are Unix milliseconds.

## Keys

| Key | Algorithm | Stored by the client | Public form |
| --- | --- | --- | --- |
| Device EC key | ECDSA P-384, SHA-384 | private JWK | `{ kty: "EC", crv: "P-384", x, y }` |
| Device PQ key | ML-DSA-65 | 32-byte seed | 1,952-byte public key, base64 |
| Issuer key | ML-DSA-65 and ECDSA P-384 | Unison secrets (seed, private JWK) | both pinned by every verifier |

`deviceKeyId` is the lowercase hex SHA-256 of:

```
canonicalJson({ ec: { kty, crv, x, y }, pq: "<base64 ML-DSA public key>" })
```

A brand-new identity (no P-256 key) uses its first device's `deviceKeyId` as its `keyId`.

Never derive device keys from the P-256 key. Whoever breaks P-256 would get them too.

## Signed requests

```jsonc
{
  "payload": {
    // the route's own fields, then:
    "v": 2,
    "aud": "unison", // the service: "unison", "theme-store"
    "route": "POST /identity/bind", // the method and URL path the request is sent to
    "keyId": "<identity, 64 hex>",
    "deviceKeyId": "<64 hex>",
    "timestamp": 1767225600000,
    "nonce": "<at least 16 chars>"
  },
  "ecSignature": "<base64 P-384 signature, 96 bytes r||s>",
  "pqSignature": "<base64 ML-DSA-65 signature, 3,309 bytes>",
  "certificate": { "cert": { ... }, "signature": "..." } // only where the server asks for it
}
```

- `ecSignature`: ECDSA P-384 with SHA-384 over the canonical payload, in WebCrypto's IEEE P1363
  form (`r || s`).
- `pqSignature`: ML-DSA-65 (pure, not HashML-DSA) over the same bytes, with context string
  `better-lyrics/v2/request`.
- `payload.v === 2` marks the body as v2. A server never falls back to v1 checks for a body that
  claims v2, so stripping a field cannot downgrade it.
- `aud` and `route` bind the body to one service and endpoint. Nonces are only tracked per service,
  so without them a body could be replayed to another service (or to a partner) within 5 minutes.
  `route` is `"<METHOD> <path>"`, the path as in `new URL(url).pathname`, without the query.

Verifiers check `aud` and `route` against the request, the timestamp (within ±5 minutes), the device
key (from their own records or the certificate), the P-384 signature, then the ML-DSA signature, and
claim the nonce for this `keyId` (5 minutes). Both signatures are required.

Either order of the nonce claim is safe, since nonces are random and a forger can't guess the ones a
client will use. Store-api claims it last, so a request refused for a missing certificate can be
resent as is. Unison claims it before the signature checks, so a replay is refused before any
signature work.

Unison checks the device key against its own records and ignores `certificate`. Other services need
the certificate: send it on the first request to each service and again after each renewal. A
service that has no cached certificate for the device answers `CERT_REQUIRED`, and the client
retries with it.

## Certificates

```jsonc
{
  "cert": {
    "v": 2,
    "keyId": "<identity>",
    "deviceKeyId": "<device>",
    "ecPublicKey": { "kty": "EC", "crv": "P-384", "x": "...", "y": "..." },
    "pqPublicKey": "<base64>",
    "boundVia": "p256" | "new" | "device" | "export" | "admin",
    "boundAt": 1767225600000, // when the device key was first bound; kept on renewal
    "p256BoundAt": 1767225600000 | null, // see below
    "issuedAt": 1767225600000,
    "notAfter": 1774998000000, // issuedAt + 90 days
    "issuer": "unison-1"
  },
  "ecSignature": "<base64 P-384 (SHA-384, r||s) by the issuer over canonicalJson(cert)>",
  "pqSignature": "<base64 ML-DSA-65 by the issuer over canonicalJson(cert), context better-lyrics/v2/cert>"
}
```

The issuer signs with both algorithms, like requests, so forging a certificate takes breaking both.

`p256BoundAt` is when a P-256 key vouched at the root of this key's chain of bindings. A key bound
`via: "p256"` gets the time of that binding; a key vouched for by a device or export key inherits
the voucher's; a new identity's keys have `null`. Without it, a key bound with a broken P-256 key
could vouch for a second device and the second one would escape the distrust rule.

A verifier accepts a certificate when:

1. `cert.issuer` is a pinned issuer and both signatures verify against its keys.
2. `deviceKeyId` matches `ecPublicKey` and `pqPublicKey`.
3. It is not distrusted: reject when `p256BoundAt !== null` and `p256BoundAt >= p256DistrustAt`.
4. `now <= notAfter`. Otherwise answer `CERT_EXPIRED`, and the client renews and retries.
5. The `deviceKeyId` is not on the revocation list.

Then the request's `payload.keyId` and `payload.deviceKeyId` must equal the certificate's.

Only device keys get certificates. Export keys are only ever checked by Unison.

A certificate stays valid until `notAfter` even if Unison bans the identity in the meantime: bans
stop renewals and Unison's own routes at once, and other services within 90 days. Revoke the
identity's device keys as well to reach other services within the revocation list's cache time.

### Issuer and revocations

- `GET /identity/issuers` lists `{ id, pqPublicKey, ecPublicKey }` for each issuer. Pin these in
  your build or committed config; do not fetch them at request time.
- `GET /identity/revocations` returns `{ revoked: string[], p256DistrustAt: number | null }`.
  `revoked` lists device keys revoked while they could still hold an unexpired certificate. Cache it
  for up to 10 minutes.

`p256DistrustAt` is `null` until P-256 is judged unsafe. Then it is set to the earliest credible
date of a practical attack, and every P-256 binding made on or after it stops working.

## Binding a device key

`POST /identity/bind`

```jsonc
{
  "payload": {
    "action": "bind",
    "v": 2,
    "keyId": "<identity>",
    "deviceKeyId": "<the new device>",
    "kind": "device" | "export",
    "label": "Firefox on Linux", // optional, at most 64 chars, no control or bidi-override chars
    "ecPublicKey": { ... },
    "pqPublicKey": "...",
    "via": "p256" | "new" | "device" | "export",
    "voucherKeyId": "<deviceKeyId>", // only for via device or export
    "timestamp": ..., "nonce": "..."
  },
  "ecSignature": "...", // by the NEW key: proof that the caller holds it
  "pqSignature": "...",
  "voucher": { ... }      // see below
}
```

| `via` | Who vouches | `voucher` |
| --- | --- | --- |
| `p256` | The identity's P-256 key. Migration from v1. | `{ "signature": "<P-256 over the same canonical payload>", "publicKey"?: <P-256 JWK, only if Unison has never seen this keyId> }` |
| `new` | Nobody. A brand-new identity. `keyId` must equal `deviceKeyId` and be unused. | absent |
| `device` | An active device key of the identity. | `{ "ecSignature": "...", "pqSignature": "..." }` by `voucherKeyId` |
| `export` | An active export key of the identity. Only for `kind: "device"`. | `{ "ecSignature": "...", "pqSignature": "..." }` by `voucherKeyId` |

The response is `{ success: true, data: { deviceKeyId, kind, certificate? } }`. `certificate` is
present for `kind: "device"`.

Binding is idempotent. Sending the same device key for the same identity again returns a fresh
certificate and does not add a row. A device key bound to a different identity is refused.

Each identity holds up to 5 active device keys and 3 active export keys. A device key stops
counting once its certificate has expired, about three months after the browser was last opened, so
lost or abandoned browsers can't fill the cap for good. It still works, and renews, if the browser
comes back. Export keys count until revoked.

`p256BoundAt` is set when the key is bound and never changes. A device or export voucher passes its
own on, and a voucher that is itself distrusted is refused.

Labels are user text. Show them as plain text, never as HTML.

## Renewal

`POST /identity/renew` with a v2 signed body (`payload.action: "renew"`) returns
`{ certificate }`. Renewal reads Unison's own record, never the old certificate, so an expired
certificate renews like any other: a browser opened after a year away keeps its identity. Unison
refuses when the device key is revoked, the identity is banned, or the binding fails the date rule.
The new certificate keeps `deviceKeyId`, `boundVia`, `boundAt` and `p256BoundAt`.

Clients renew on startup once 60 of the 90 days have passed, and whenever a server answers
`CERT_EXPIRED`.

## Devices

- `POST /identity/devices` (signed or session) lists the identity's keys: `deviceKeyId`, `kind`,
  `label`, `boundVia`, `boundAt`, `lastUsedAt`, `revokedAt`.
- `POST /identity/devices/revoke` (v2 signed by a device key, `payload.target`) revokes another key
  of the same identity. A device cannot revoke itself, so an identity always keeps one.

Only Unison's answer is authoritative. When another service answers `DEVICE_REVOKED` (from its cached
revocation list), a client confirms with Unison, for example by renewing, before it discards any key
material.

## Known gap: P-256 while migration is open

Until P-256 migration closes, the P-256 key still vouches for new device keys and signs v1 writes,
even for identities that already have device keys. Whoever holds it (a stolen browser profile, a
leaked export file) can bind new browsers after the owner revokes them, up to the cap.

Older exports hold only the P-256 key. New exports can also carry a separately revocable
export key. Disable legacy writes and P-256 migration only after a recovery path is available
for users with older backups.

## Rollout order

1. Apply Unison's schema and deploy the auth routes before updating the extension.
2. Generate a dedicated P-384 signing pair. Configure the Store Worker secret
   STORE_JWT_PUBLIC_KEY with the SPKI public PEM and deploy the Store.
3. Configure STORE_JWT_PRIVATE_KEY with the PKCS#8 private PEM on Unison only.
   Leave IDENTITY_ISSUER_ID, IDENTITY_ISSUER_SEED and IDENTITY_ISSUER_EC_JWK unset.
   Without a signer, binding returns ISSUER_UNAVAILABLE.
4. Release the extension. Deploy the voting endpoints before enabling ranked selection.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `INVALID_SIGNED_BODY` | 400 | Malformed body |
| `WRONG_ENDPOINT` | 401 | `aud` or `route` doesn't match the service and endpoint |
| `TIMESTAMP_EXPIRED` | 401 | Timestamp outside ±5 minutes |
| `NONCE_REPLAY` | 409 | Nonce already used |
| `INVALID_SIGNATURE` | 401 | A signature failed |
| `DEVICE_UNKNOWN` | 401 | Unison has no such device key for this identity: bind it |
| `DEVICE_REVOKED` | 403 | The device key was revoked |
| `CERT_REQUIRED` | 400 | Send the certificate (services other than Unison) |
| `CERT_INVALID` | 401 | The certificate does not verify |
| `CERT_MISMATCH` | 401 | The certificate is for another device or identity than the payload names |
| `CERT_EXPIRED` | 401 | Renew and retry |
| `CERT_DISTRUSTED` | 403 | The key's chain starts with a P-256 binding made after the distrust date |
| `VOUCHER_INVALID` | 403 | The voucher's signature or key is not valid for this identity |
| `DEVICE_KEY_TAKEN` | 409 | The device key is bound to another identity |
| `DEVICE_LIMIT` | 409 | Too many active keys of this kind |
| `IDENTITY_EXISTS` | 409 | `via: "new"` for a `keyId` that is already in use |
| `P256_MIGRATION_CLOSED` | 410 | P-256 is no longer accepted for migration |
| `IDENTITY_BANNED` | 403 | Banned identities cannot bind or renew |
| `ISSUER_UNAVAILABLE` | 503 | The server has no issuer key configured |
