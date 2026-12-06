import { config } from "@/config"
import { applyMembership } from "@/db/supporters"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"
import { parseMembershipEvent, verifyBmcSignature } from "@/utils/bmc-webhook"
import { ErrorCode, buildError } from "@/utils/errors"
import { Elysia, NotFoundError } from "elysia"

const log = new Logger("webhooks")

const tooLarge = () =>
	buildError(ErrorCode.PAYLOAD_TOO_LARGE, {
		error: "Payload too large",
		hint: "The webhook body is larger than the server accepts.",
	})

export const webhookRoutes = (env: Env) =>
	new Elysia({ prefix: "/webhooks" }).decorate("env", env).post(
		"/bmc",
		async ({ env, request, body, status }) => {
			const secret = env.BMC_WEBHOOK_SECRET
			if (!secret) throw new NotFoundError()
			const length = Number(request.headers.get("content-length") ?? 0)
			if (length > config.http.maxBodyBytes) return status(413, tooLarge())
			const raw = typeof body === "string" ? body : ""
			if (raw.length > config.http.maxBodyBytes) return status(413, tooLarge())
			if (!verifyBmcSignature(raw, request.headers.get("x-signature-sha256"), secret)) {
				return status(401, buildError(ErrorCode.AUTH_REQUIRED))
			}
			const event = parseMembershipEvent(raw)
			if (!event) return status(200, { success: true, data: { applied: false } })
			await applyMembership(env, event)
			log.info("membership event applied", {
				membershipId: event.membershipId,
				level: event.levelName,
				status: event.status,
			})
			return status(200, { success: true, data: { applied: true } })
		},
		{ parse: "text" }
	)
