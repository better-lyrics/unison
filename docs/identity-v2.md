# Identity v2

Better Lyrics identities are moving off ECDSA P-256. Every browser gets its own **device key**, made
of an ECDSA P-384 key and an ML-DSA-65 key (FIPS 204), and every signed request carries both
signatures. Unison binds device keys to an identity and issues each one a dated **certificate**, so
other services (the Theme Store, partners) can verify requests without calling Unison.

The `keyId` an identity already has does not change. Users, votes and history stay attached to it.

This file is the wire format. `src/utils/identity-v2.ts` is the reference implementation, and
`src/utils/__fixtures__/identity-v2-vectors.json` holds test vectors every signer and verifier
should pass.

## Encoding

- **Base64** means standard base64 with padding (what `btoa` produces). JWK coordinates stay
  base64url, as WebCrypto exports them.
- **Canonical JSON** is the v1 scheme: object keys sorted, no whitespace, `undefined` fields
  dropped, arrays in order. The signed bytes are its UTF-8 encoding.
- Times are Unix milliseconds.

## Keys

| Key | Algorithm | Stored by the client | Public form |
| --- | --- | --- | --- |
| Device EC key | ECDSA P-384, SHA-384 | private JWK | `{ kty: "EC", crv: "P-384", x, y }` |
| Device PQ key | ML-DSA-65 | 32-byte seed | 1,952-byte public key, base64 |
| Issuer key | ML-DSA-65 | Unison secret (seed) | pinned by every verifier |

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

Verifiers check the timestamp (within ±5 minutes), the device key (from their own records or the
certificate), the P-384 signature, then the ML-DSA signature, and claim the nonce for this `keyId`
(5 minutes). Both signatures are required. Claiming the nonce last, as store-api does, means a
request refused for a missing certificate can be resent as is, and forged requests can't use up
nonces.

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
    "issuedAt": 1767225600000,
    "notAfter": 1774998000000, // issuedAt + 90 days
    "issuer": "unison-1"
  },
  "signature": "<base64 ML-DSA-65 by the issuer key over canonicalJson(cert), context better-lyrics/v2/cert>"
}
```

A verifier accepts a certificate when:

1. `cert.issuer` is a pinned issuer and the signature verifies against it.
2. `deviceKeyId` matches `ecPublicKey` and `pqPublicKey`.
3. It is not distrusted: reject when `boundVia === "p256"` and `boundAt >= p256DistrustAt`.
4. `now <= notAfter`. Otherwise answer `CERT_EXPIRED`, and the client renews and retries.
5. The `deviceKeyId` is not on the revocation list.

Then the request's `payload.keyId` and `payload.deviceKeyId` must equal the certificate's.

Only device keys get certificates. Export keys are only ever checked by Unison.

### Issuer and revocations

- `GET /identity/issuers` lists `{ id, publicKey }` for each issuer. Pin these in your build; do
  not fetch them at request time.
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
    "label": "Firefox on Linux", // optional, at most 64 chars, shown in the Devices list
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

Each identity holds up to 5 active device keys and 3 active export keys.

## Renewal

`POST /identity/renew` with a v2 signed body (`payload.action: "renew"`) returns
`{ certificate }`. Renewal reads Unison's own record, never the old certificate, so an expired
certificate renews like any other: a browser opened after a year away keeps its identity. Unison
refuses when the device key is revoked, the identity is banned, or the binding fails the date rule.
The new certificate keeps `deviceKeyId`, `boundVia` and `boundAt`.

Clients renew on startup once 60 of the 90 days have passed, and whenever a server answers
`CERT_EXPIRED`.

## Devices

- `POST /identity/devices` (signed or session) lists the identity's keys: `deviceKeyId`, `kind`,
  `label`, `boundVia`, `boundAt`, `lastUsedAt`, `revokedAt`.
- `POST /identity/devices/revoke` (v2 signed by a device key, `payload.target`) revokes another key
  of the same identity. A device cannot revoke itself, so an identity always keeps one.

## Rollout order

Clients send v2 everywhere once they hold a certificate, with no fallback to v1, so:

1. Deploy Unison without `IDENTITY_ISSUER_SEED`. `/identity/bind` answers `ISSUER_UNAVAILABLE`, so
   nothing migrates yet.
2. Generate the issuer key (`pnpm tsx scripts/identity-issuer-keygen.ts unison-1`), and pin its public key in
   store-api's `IDENTITY_ISSUERS` and deploy store-api.
3. Set `IDENTITY_ISSUER_ID` and `IDENTITY_ISSUER_SEED` on Unison. Binding opens.
4. Release the extension.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `INVALID_SIGNED_BODY` | 400 | Malformed body |
| `TIMESTAMP_EXPIRED` | 401 | Timestamp outside ±5 minutes |
| `NONCE_REPLAY` | 409 | Nonce already used |
| `INVALID_SIGNATURE` | 401 | A signature failed |
| `DEVICE_UNKNOWN` | 401 | Unison has no such device key for this identity: bind it |
| `DEVICE_REVOKED` | 403 | The device key was revoked |
| `CERT_REQUIRED` | 400 | Send the certificate (services other than Unison) |
| `CERT_INVALID` | 401 | The certificate does not verify |
| `CERT_MISMATCH` | 401 | The certificate is for another device or identity than the payload names |
| `CERT_EXPIRED` | 401 | Renew and retry |
| `CERT_DISTRUSTED` | 403 | A P-256 binding made after the distrust date |
| `VOUCHER_INVALID` | 403 | The voucher's signature or key is not valid for this identity |
| `DEVICE_KEY_TAKEN` | 409 | The device key is bound to another identity |
| `DEVICE_LIMIT` | 409 | Too many active keys of this kind |
| `IDENTITY_EXISTS` | 409 | `via: "new"` for a `keyId` that is already in use |
| `P256_MIGRATION_CLOSED` | 410 | P-256 is no longer accepted for migration |
| `IDENTITY_BANNED` | 403 | Banned identities cannot bind or renew |
| `ISSUER_UNAVAILABLE` | 503 | The server has no issuer key configured |
