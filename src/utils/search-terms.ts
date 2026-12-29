import { normalize } from "@/utils/normalize"

const UPLOAD_NOISE =
	/\b(?:official (?:hd |4k )?(?:music |lyrics? )?(?:video|audio|visuali[sz]er|mv)|(?:music|lyrics?) video)\b|\blyrics?$/g
// A bracket glued to more letters, or around a single one, is part of a name: "(G)I-DLE", "f(x)".
const BRACKETED = /\s*[([][^)\]]{2,}[)\]](?=[\s([]|$)/g
const CONNECTORS = new Set(["and", "feat", "ft", "featuring", "by"])

export interface SearchTerms {
	text: string
	prefixQuery: string
}

export function searchTerms(query: string): SearchTerms {
	const full = normalize(query.replace(BRACKETED, " ")) || normalize(query)
	const trimmed = full.replace(UPLOAD_NOISE, " ").replace(/\s+/g, " ").trim()
	const text = trimmed || full
	const words = [...new Set(text.split(" "))]
	const distinctive = words.filter((word) => !CONNECTORS.has(word))
	return {
		text,
		prefixQuery: (distinctive.length > 0 ? distinctive : words)
			.map((word) => `'${word}':*`)
			.join(" & "),
	}
}
