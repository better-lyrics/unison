/**
 * Makes a new identity issuer key (docs/identity-v2.md): an ML-DSA-65 key and a P-384 key, since
 * certificates carry both signatures. Prints Unison's secrets and the public keys that store-api and
 * partners pin. Keep the secrets only in Unison's environment; anyone holding them can mint any
 * identity.
 *
 * pnpm tsx scripts/identity-issuer-keygen.ts unison-1
 */
import { bytesToBase64, generateIssuer } from "@/utils/identity-v2"

const id = process.argv[2]
if (!id) {
	console.error("usage: pnpm tsx scripts/identity-issuer-keygen.ts <issuer id, e.g. unison-1>")
	process.exit(1)
}

async function main(issuerId: string) {
	const { issuer, pqSeed, ecPrivateJwk } = await generateIssuer(issuerId)

	console.log("Unison secrets:")
	console.log(`IDENTITY_ISSUER_ID=${issuerId}`)
	console.log(`IDENTITY_ISSUER_SEED=${bytesToBase64(pqSeed)}`)
	console.log(`IDENTITY_ISSUER_EC_JWK='${JSON.stringify(ecPrivateJwk)}'`)
	console.log("")
	console.log("Public keys to pin (store-api's IDENTITY_ISSUERS in wrangler.toml):")
	console.log(
		JSON.stringify({
			[issuerId]: {
				pqPublicKey: bytesToBase64(issuer.pqPublicKey),
				ecPublicKey: issuer.ecPublicKey,
			},
		})
	)
}

main(id)
