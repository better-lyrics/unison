import { type TSchema, getSchemaValidator, t } from "elysia"

type Plain = Record<string, unknown>

const isPlain = (value: unknown): value is Plain =>
	typeof value === "object" && value !== null && !Array.isArray(value)

function schemaOf(value: unknown): TSchema {
	if (typeof value === "number") return t.Number(Number.isInteger(value) ? { multipleOf: 1 } : {})
	if (typeof value === "boolean") return t.Boolean()
	if (typeof value === "string") return t.String()
	if (Array.isArray(value)) {
		if (value.length === 0) throw new Error("config overrides cannot type an empty array")
		return t.Array(schemaOf(value[0]))
	}
	if (isPlain(value)) {
		const properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, schemaOf(v)]))
		return t.Partial(t.Object(properties, { additionalProperties: false }))
	}
	throw new Error(`config overrides cannot type a ${typeof value}`)
}

function merge(base: unknown, override: unknown): unknown {
	if (!isPlain(base) || !isPlain(override)) return override
	const out: Plain = { ...base }
	for (const [key, value] of Object.entries(override)) out[key] = merge(base[key], value)
	return out
}

export function applyOverrides<T extends object, K extends keyof T & string>(
	defaults: T,
	sections: readonly K[],
	name: string,
	raw: string | undefined
): { config: T; active: boolean } {
	if (!raw?.trim()) return { config: defaults, active: false }
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new Error(`${name} is not valid JSON`)
	}
	const overridable = Object.fromEntries(sections.map((s) => [s, defaults[s]]))
	const validator = getSchemaValidator(schemaOf(overridable), { normalize: false })
	if (!validator.Check(parsed)) {
		const paths = [...validator.Errors(parsed)].map((e) => `${e.path} ${e.message}`)
		throw new Error(`${name} does not match the config: ${paths.join("; ")}`)
	}
	return { config: merge(defaults, parsed) as T, active: true }
}
