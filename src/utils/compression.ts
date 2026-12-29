import { promisify } from "node:util"
import { gunzipSync, gzip as gzipCallback } from "node:zlib"

const gzip = promisify(gzipCallback)

export async function compress(data: string): Promise<string> {
	return (await gzip(data)).toString("base64")
}

// Sync, because a lyric unpacks in well under a millisecond, less than a trip to the thread pool costs.
export async function decompress(base64Data: string): Promise<string> {
	return new TextDecoder().decode(gunzipSync(Buffer.from(base64Data, "base64")))
}

export function isCompressed(data: string): boolean {
	if (data.length < 10) return false
	try {
		const decoded = atob(data.slice(0, 10))
		return decoded.charCodeAt(0) === 0x1f && decoded.charCodeAt(1) === 0x8b
	} catch {
		return false
	}
}

export async function decompressIfNeeded(data: string): Promise<string> {
	return isCompressed(data) ? decompress(data) : data
}
