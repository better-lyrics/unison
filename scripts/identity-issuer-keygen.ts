/**
 * Makes a new identity issuer key (docs/identity-v2.md). Prints the secret seed for Unison's
 * IDENTITY_ISSUER_SEED and the public key that store-api and partners pin. Keep the seed only in
 * Unison's secrets; anyone holding it can mint any identity.
 *
 * pnpm tsx scripts/identity-issuer-keygen.ts unison-1
 */
import { bytesToBase64, issuerFromSeed } from "@/utils/identity-v2"

const id = process.argv[2]
if (!id) {
	console.error("usage: pnpm tsx scripts/identity-issuer-keygen.ts <issuer id, e.g. unison-1>")
	process.exit(1)
}

const seed = crypto.getRandomValues(new Uint8Array(32))
const issuer = issuerFromSeed(id, seed)

console.log(`IDENTITY_ISSUER_ID=${id}`)
console.log(`IDENTITY_ISSUER_SEED=${bytesToBase64(seed)}`)
console.log("")
console.log("Pin in store-api's IDENTITY_ISSUERS:")
console.log(JSON.stringify({ [id]: bytesToBase64(issuer.publicKey) }))
