const TOKEN =
	/(?<comment>--[^\n]*|\/\*[\s\S]*?\*\/)|'(?:[^']|'')*'|"[^"]*"|\$(?<tag>\w*)\$[\s\S]*?\$\k<tag>\$|[\s\S]/g

export function splitStatements(sql: string): string[] {
	const statements = [""]
	for (const { 0: token, groups } of sql.matchAll(TOKEN)) {
		if (groups?.comment) continue
		if (token === ";") statements.push("")
		else statements[statements.length - 1] += token
	}
	return statements.map((statement) => statement.trim()).filter(Boolean)
}
