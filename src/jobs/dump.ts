import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, promises as fsPromises } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import pg from "pg"
import { config } from "@/config"
import { aiSong } from "@/db/ai-songs"
import {
	BANNED_SUBMITTER_PREDICATE,
	BANNED_SUBMITTER_PREDICATE_JOINED,
	FRESH_SUBMITTER_PREDICATE,
	FRESH_SUBMITTER_PREDICATE_JOINED,
	editorsSql,
} from "@/db/predicates"
import { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { createStorage, type Storage } from "@/infra/storage"
import type { Env } from "@/types"
import { generatePetName } from "@/utils/petname"
import * as self from "./dump"

const log = new Logger("dump")

export interface RunPgDumpOptions {
	databaseUrl: string
	outPath: string
}

export function runPgDump(opts: RunPgDumpOptions): Promise<void> {
	const args = [
		"-Fc",
		"--no-owner",
		"--no-privileges",
		"--schema=public_dump",
		// The dump's trigram indexes need pg_trgm, which --schema would otherwise leave out.
		"--extension=pg_trgm",
		"-f",
		opts.outPath,
		opts.databaseUrl,
	]
	return new Promise((resolve, reject) => {
		const child = spawn("pg_dump", args, { stdio: ["ignore", "ignore", "pipe"] })
		let stderr = ""
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += chunk.toString()
		})
		child.on("error", reject)
		child.on("close", (code) => {
			if (code === 0) {
				resolve()
				return
			}
			reject(new Error(`pg_dump exit ${code}: ${stderr.trim()}`))
		})
	})
}

export const LYRICS_KEEP_COLUMNS = [
	"id",
	"video_id",
	"song",
	"artist",
	"album",
	"isrc",
	"duration",
	"song_norm",
	"artist_norm",
	"album_norm",
	"lyrics",
	"format",
	"language",
	"sync_type",
	"score",
	"upvotes",
	"downvotes",
	"effective_score",
	"vote_count",
	"diversity_bonus",
	"confidence",
	"score_updated_at",
	"created_at",
	"updated_at",
	"deleted_at",
].join(", ")

export const REQUEST_KEEP_COLUMNS = [
	"id",
	"video_id",
	"requester_type",
	"weight",
	"created_at",
].join(", ")

const SITE = config.og.siteOrigin

export async function materializeDumpSchema(env: Env): Promise<void> {
	await env.DB.transaction(async (tx) => {
		await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run()
		await tx.batch([
			tx.prepare("DROP SCHEMA IF EXISTS public_dump CASCADE"),
			tx.prepare("CREATE SCHEMA public_dump"),
			tx
				.prepare(
					`CREATE TABLE public_dump.lyrics AS SELECT ${LYRICS_KEEP_COLUMNS},
					(SELECT u.key_id FROM public.users u WHERE u.id = lyrics.submitter_id) AS submitter_key_id,
					${aiSong("video_id")} AS ai_generated,
					? || video_id || ? || id AS url
				FROM public.lyrics
				WHERE NOT ${BANNED_SUBMITTER_PREDICATE} AND NOT ${FRESH_SUBMITTER_PREDICATE}`
				)
				.bind(`${SITE}/song/`, "?variantId="),
			tx.prepare(
				"CREATE TABLE public_dump.requested_songs AS SELECT * FROM public.requested_songs"
			),
			tx.prepare(
				`CREATE TABLE public_dump.lyrics_requests AS SELECT ${REQUEST_KEEP_COLUMNS} FROM public.lyrics_requests`
			),
			tx.prepare("CREATE INDEX ON public_dump.lyrics (video_id)"),
			tx.prepare("CREATE INDEX ON public_dump.lyrics (effective_score DESC)"),
			tx.prepare("CREATE INDEX ON public_dump.lyrics USING GIN (song_norm gin_trgm_ops)"),
			tx.prepare("CREATE INDEX ON public_dump.lyrics USING GIN (artist_norm gin_trgm_ops)"),
			tx.prepare("CREATE INDEX ON public_dump.lyrics USING GIN (album_norm gin_trgm_ops)"),
			tx.prepare(
				"CREATE TABLE public_dump.contributors (key_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, profile_url TEXT NOT NULL)"
			),
			tx.prepare("CREATE INDEX ON public_dump.lyrics (submitter_key_id)"),
			tx.prepare(
				`CREATE TABLE public_dump.lyric_editors AS
				SELECT l.id AS lyrics_id, u.key_id, e.last_at AS last_edited_at
				FROM public.lyrics l
				CROSS JOIN LATERAL (${editorsSql("l")}) e
				JOIN public.users u ON u.id = e.author_id
				WHERE NOT ${BANNED_SUBMITTER_PREDICATE_JOINED} AND NOT ${FRESH_SUBMITTER_PREDICATE_JOINED}`
			),
			tx.prepare("CREATE INDEX ON public_dump.lyric_editors (lyrics_id)"),
			tx.prepare("CREATE INDEX ON public_dump.lyric_editors (key_id)"),
		])
		await writeContributors(tx)
	})

	log.info("materialized public_dump schema")
}

async function writeContributors(tx: D1Compat): Promise<void> {
	const { results } = await tx
		.prepare(
			`SELECT u.key_id, u.nickname FROM public.users u
		WHERE u.key_id IN (
			SELECT submitter_key_id FROM public_dump.lyrics UNION SELECT key_id FROM public_dump.lyric_editors
		)`
		)
		.all<{ key_id: string; nickname: string | null }>()
	if (results.length === 0) return

	await tx
		.prepare(
			"INSERT INTO public_dump.contributors SELECT * FROM unnest(?::text[], ?::text[], ?::text[])"
		)
		.bind(
			results.map((r) => r.key_id),
			results.map((r) => r.nickname ?? generatePetName(r.key_id)),
			results.map((r) => `${SITE}/curator/${r.key_id}`)
		)
		.run()
}

export interface VerifyDumpResult {
	sha256: string
	bytes: number
}

export function verifyDump(filePath: string): Promise<VerifyDumpResult> {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256")
		const stream = createReadStream(filePath)
		let bytes = 0
		stream.on("data", (chunk) => {
			hash.update(chunk)
			bytes += chunk.length
		})
		stream.on("error", reject)
		stream.on("end", () => {
			if (bytes < config.dump.minBytes) {
				reject(
					new Error(`dump size ${bytes} bytes is below floor ${config.dump.minBytes} bytes`)
				)
				return
			}
			resolve({ sha256: hash.digest("hex"), bytes })
		})
	})
}

export interface DumpManifest {
	schema_version: 1
	generated_at: string
	sha256: string
	bytes: number
	dump_url: string
	latest_url: string
	row_counts: {
		lyrics: number
		requested_songs: number
		lyrics_requests: number
		contributors: number
		lyric_editors: number
	}
	format: "pg_dump custom (-Fc), Postgres 18"
	license: "LicenseRef-Unison-Community-1.0"
	attribution_text: "Lyrics from Unison (https://unison.betterlyrics.org)"
}

export interface BuildManifestInput {
	sha256: string
	bytes: number
	datedKey: string
	publicBaseUrl: string
	now?: Date
}

type DumpTable =
	| "lyrics"
	| "requested_songs"
	| "lyrics_requests"
	| "contributors"
	| "lyric_editors"

async function countRows(env: Env, table: DumpTable): Promise<number> {
	const row = await env.DB.prepare(
		`SELECT COUNT(*)::INT AS c FROM public_dump.${table}`
	).first<{ c: number }>()
	return row?.c ?? 0
}

export async function buildManifest(
	env: Env,
	input: BuildManifestInput
): Promise<DumpManifest> {
	const [lyrics, requested_songs, lyrics_requests, contributors, lyric_editors] =
		await Promise.all([
			countRows(env, "lyrics"),
			countRows(env, "requested_songs"),
			countRows(env, "lyrics_requests"),
			countRows(env, "contributors"),
			countRows(env, "lyric_editors"),
		])

	const generatedAt = (input.now ?? new Date()).toISOString()

	return {
		schema_version: 1,
		generated_at: generatedAt,
		sha256: input.sha256,
		bytes: input.bytes,
		dump_url: `${input.publicBaseUrl}/${input.datedKey}`,
		latest_url: `${input.publicBaseUrl}/dumps/latest.dump`,
		row_counts: { lyrics, requested_songs, lyrics_requests, contributors, lyric_editors },
		format: "pg_dump custom (-Fc), Postgres 18",
		license: "LicenseRef-Unison-Community-1.0",
		attribution_text: "Lyrics from Unison (https://unison.betterlyrics.org)",
	}
}

export interface UploadDumpInput {
	storage: Storage
	localPath: string
	sha256: string
	bytes: number
	manifest: DumpManifest
	datedKey: string
}

const DATED_DUMP_KEY_PATTERN = /^dumps\/unison-\d{4}-\d{2}-\d{2}\.dump(\.sha256)?$/

export interface PruneOldDumpsInput {
	storage: Storage
	now?: Date
}

export async function pruneOldDumps(
	input: PruneOldDumpsInput
): Promise<{ deleted: string[] }> {
	const now = input.now ?? new Date()
	const cutoff = now.getTime() - config.dump.retentionDays * 24 * 60 * 60 * 1000
	const objects = await input.storage.listObjects("dumps/")
	const deleted: string[] = []
	for (const obj of objects) {
		if (!DATED_DUMP_KEY_PATTERN.test(obj.key)) continue
		if (obj.lastModified.getTime() >= cutoff) continue
		await input.storage.deleteObject(obj.key)
		deleted.push(obj.key)
	}
	return { deleted }
}

export async function uploadDump(input: UploadDumpInput): Promise<void> {
	const datedName = basename(input.datedKey)
	const sidecarKey = `${input.datedKey}.sha256`
	const sidecarBody = `${input.sha256}  ${datedName}\n`
	const latestSidecarBody = `${input.sha256}  latest.dump\n`
	const manifestBody = JSON.stringify(input.manifest, null, 2)

	await input.storage.putObject(
		input.datedKey,
		createReadStream(input.localPath),
		"application/octet-stream",
		input.bytes
	)
	await input.storage.putObject(sidecarKey, Buffer.from(sidecarBody), "text/plain")
	await input.storage.putObject(
		"dumps/manifest.json",
		Buffer.from(manifestBody),
		"application/json"
	)
	await input.storage.putObject(
		"dumps/latest.dump",
		createReadStream(input.localPath),
		"application/octet-stream",
		input.bytes
	)
	await input.storage.putObject(
		"dumps/latest.dump.sha256",
		Buffer.from(latestSidecarBody),
		"text/plain"
	)
}

export type RunDumpJobResult =
	| { status: "skipped"; reason: "disabled" | "no_storage" }
	| { status: "ok"; datedKey: string; sha256: string; bytes: number; deleted: string[] }
	| { status: "failed"; reason: string }

export interface RunDumpJobOptions {
	storage?: Storage | null
	now?: Date
	tmpDir?: string
}

export async function runDumpJob(
	env: Env,
	opts: RunDumpJobOptions = {}
): Promise<RunDumpJobResult> {
	if (!env.DUMPS_ENABLED) {
		return { status: "skipped", reason: "disabled" }
	}

	const storage = opts.storage !== undefined ? opts.storage : createStorage(env.B2)
	if (!storage) {
		return { status: "skipped", reason: "no_storage" }
	}

	const now = opts.now ?? new Date()
	const dateStr = now.toISOString().slice(0, 10)
	const datedKey = `dumps/unison-${dateStr}.dump`
	const localPath = join(opts.tmpDir ?? tmpdir(), `unison-${dateStr}.dump`)

	const dumpDatabaseUrl = env.DUMP_DATABASE_URL ?? process.env.DATABASE_URL ?? null
	let dumpPool: pg.Pool | null = null
	let dumpEnv = env
	let materialized = false

	let result: RunDumpJobResult
	try {
		if (!dumpDatabaseUrl) {
			throw new Error("DATABASE_URL is not set")
		}

		if (env.DUMP_DATABASE_URL) {
			dumpPool = new pg.Pool({ connectionString: env.DUMP_DATABASE_URL })
			dumpPool.on("error", (err) => {
				log.error("dump pool emitted error", { error: err.message })
			})
			dumpEnv = { ...env, DB: new D1Compat(dumpPool) }
		}

		await self.materializeDumpSchema(dumpEnv)
		materialized = true
		await self.runPgDump({ databaseUrl: dumpDatabaseUrl, outPath: localPath })
		const { sha256, bytes } = await self.verifyDump(localPath)
		const manifest = await self.buildManifest(dumpEnv, {
			sha256,
			bytes,
			datedKey,
			publicBaseUrl: env.DUMP_PUBLIC_BASE_URL,
			now,
		})
		await self.uploadDump({ storage, localPath, sha256, bytes, manifest, datedKey })
		const { deleted } = await self.pruneOldDumps({ storage, now })

		log.info("dump complete", {
			datedKey,
			sha256,
			bytes,
			pruned: deleted.length,
		})

		result = { status: "ok", datedKey, sha256, bytes, deleted }
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		log.error("dump failed", { error: message })
		result = { status: "failed", reason: message }
	} finally {
		if (materialized) {
			try {
				await dumpEnv.DB.prepare("DROP SCHEMA IF EXISTS public_dump CASCADE").run()
			} catch (cleanupErr) {
				const message = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
				log.error("dump schema cleanup failed", { error: message })
			}
		}
		if (dumpPool) {
			try {
				await dumpPool.end()
			} catch (cleanupErr) {
				const message = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
				log.error("dump pool cleanup failed", { error: message })
			}
		}
		try {
			await fsPromises.rm(localPath, { force: true })
		} catch (cleanupErr) {
			const message = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
			log.error("dump tempfile cleanup failed", { error: message })
		}
	}

	return result
}
