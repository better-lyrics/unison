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

Unison checks device status and the P-256 cutoff when accepting opaque device tokens.
Shadowbans affect content visibility and vote counts. They leave device sessions active.
The Store verifies its ES384 JWT locally with issuer **unison**, audience **theme-store**
and scope **themes**. Revocation reaches the Store at expiry. Only the lyricsToken may
travel through the lyrics Worker. Keep all tokens out of logs, query strings and exports.

The website keeps its origin-bound **POST /auth/session** exchange.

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
    "aud": "unison", // the service: "unison"
    "route": "POST /identity/bind", // the method and URL path the request is sent to
    "keyId": "<identity, 64 hex>",
    "deviceKeyId": "<64 hex>",
    "timestamp": 1767225600000,
    "nonce": "<at least 16 chars>"
  },
  "ecSignature": "<base64 P-384 signature, 96 bytes r||s>",
  "pqSignature": "<base64 ML-DSA-65 signature, 3,309 bytes>"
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
key from Unison’s device records, the P-384 signature, then the ML-DSA signature, and
claim the nonce for this `keyId` (5 minutes). Both signatures are required.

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

The response is `{ success: true, data: { deviceKeyId, kind } }`. Binding the same device
to the same identity again is idempotent. A device cannot move between identities.

An identity can have five active browsers and three active export keys. A browser frees
its slot after 90 days of inactivity and can still return with the same key. Export keys
count until revoked.

Labels are user text. Show them as plain text, never as HTML.

## Devices

- `POST /identity/devices` (signed or session) lists the identity's keys: `deviceKeyId`, `kind`,
  `label`, `boundVia`, `boundAt`, `lastUsedAt`, `revokedAt`.
- `POST /identity/devices/revoke` (v2 signed by a device key, `payload.target`) revokes another key
  of the same identity. A device cannot revoke itself, so an identity always keeps one.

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
   Without a signer, binding returns DEVICE_AUTH_UNAVAILABLE.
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
| `DEVICE_DISTRUSTED` | 403 | The key's chain starts with a P-256 binding made after the distrust date |
| `VOUCHER_INVALID` | 403 | The voucher's signature or key is not valid for this identity |
| `DEVICE_KEY_TAKEN` | 409 | The device key is bound to another identity |
| `DEVICE_LIMIT` | 409 | Too many active keys of this kind |
| `IDENTITY_EXISTS` | 409 | `via: "new"` for a `keyId` that is already in use |
| `P256_MIGRATION_CLOSED` | 410 | P-256 is no longer accepted for migration |
| `IDENTITY_BANNED` | 403 | Banned identities cannot bind devices |
| `DEVICE_AUTH_UNAVAILABLE` | 503 | Configure the Store JWT signing key before enabling device binding |
