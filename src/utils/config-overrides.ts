import { type TSchema, getSchemaValidator, t } from "elysia"

type Plain = Record<string, unknown>

const isPlain = (value: unknown): value is Plain =>
	typeof value === "object" && value !== null && !Array.isArray(value)

// A default like `1` would otherwise only accept whole numbers; paths listed as real take any number.
function schemaOf(value: unknown, path: string, reals: ReadonlySet<string>, real = false): TSchema {
	const isReal = real || reals.has(path)
	if (typeof value === "number") {
		return t.Number(Number.isInteger(value) && !isReal ? { multipleOf: 1 } : {})
	}
	if (typeof value === "boolean") return t.Boolean()
	if (typeof value === "string") return t.String()
	if (Array.isArray(value)) {
		if (value.length === 0) throw new Error("config overrides cannot type an empty array")
		return t.Array(schemaOf(value[0], path, reals, isReal))
	}
	if (isPlain(value)) {
		const properties = Object.fromEntries(
			Object.entries(value).map(([k, v]) => [
				k,
				schemaOf(v, path ? `${path}.${k}` : k, reals, isReal),
			])
		)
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
	raw: string | undefined,
	realPaths: readonly string[] = []
): { config: T; active: boolean } {
	if (!raw?.trim()) return { config: defaults, active: false }
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new Error(`${name} is not valid JSON`)
	}
	const overridable = Object.fromEntries(sections.map((s) => [s, defaults[s]]))
	const validator = getSchemaValidator(schemaOf(overridable, "", new Set(realPaths)), {
		normalize: false,
	})
	if (!validator.Check(parsed)) {
		const paths = [...validator.Errors(parsed)].map((e) => `${e.path} ${e.message}`)
		throw new Error(`${name} does not match the config: ${paths.join("; ")}`)
	}
	return { config: merge(defaults, parsed) as T, active: true }
}
