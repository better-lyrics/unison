import type { Env } from "@/types"

export async function runOnce<T>(
	env: Env,
	name: string,
	task: () => Promise<T>
): Promise<T | null> {
	const done = await env.DB.prepare("SELECT 1 AS done FROM boot_tasks WHERE name = ?")
		.bind(name)
		.first<{ done: number }>()
	if (done) return null
	const result = await task()
	await env.DB.prepare("INSERT INTO boot_tasks (name) VALUES (?) ON CONFLICT (name) DO NOTHING")
		.bind(name)
		.run()
	return result
}
