import { config } from "@/config"
import { listCreditedSupporters } from "@/db/supporters"
import type { Env } from "@/types"
import { readRateLimit } from "@/utils/read-rate-limit"
import { Elysia } from "elysia"

export const supporterRoutes = (env: Env) =>
	new Elysia({ prefix: "/supporters" })
		.decorate("env", env)
		.use(readRateLimit)
		.get("/", async ({ set }) => {
			set.headers["cache-control"] = `public, max-age=${config.supporters.creditsMaxAgeSeconds}`
			return { success: true, data: { supporters: await listCreditedSupporters(env) } }
		})
