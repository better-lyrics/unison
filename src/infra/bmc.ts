import { config } from "@/config"
import { Logger } from "@/infra/logger"
import { toEpoch } from "@/utils/bmc-webhook"
import { type Static, getSchemaValidator, t } from "elysia"

const subscriptionSchema = t.Object(
	{
		subscription_id: t.Union([
			t.Number({ minimum: 1, multipleOf: 1 }),
			t.String({ pattern: "^[0-9]+$", maxLength: 255 }),
		]),
		subscription_is_cancelled: t.Optional(t.Unknown()),
		subscription_current_period_end: t.Optional(t.Unknown()),
		subscription_created_on: t.Optional(t.Unknown()),
		subscription_updated_on: t.Optional(t.Unknown()),
		membership_level_id: t.Optional(t.Unknown()),
		is_paused: t.Optional(t.Unknown()),
		payer_name: t.Optional(t.Unknown()),
	},
	{ additionalProperties: true }
)

const pageSchema = t.Object(
	{
		data: t.Array(t.Unknown()),
		next_page_url: t.Optional(t.Union([t.String(), t.Null()])),
	},
	{ additionalProperties: true }
)

const subscriptionValidator = getSchemaValidator(subscriptionSchema, { normalize: false })
const pageValidator = getSchemaValidator(pageSchema, { normalize: false })

const isSubscription = (v: unknown): v is Static<typeof subscriptionSchema> =>
	subscriptionValidator.Check(v)
const isPage = (v: unknown): v is Static<typeof pageSchema> => pageValidator.Check(v)

const log = new Logger("bmc")

const FLAG_SET = new Set<unknown>([true, 1, "1", "true"])

export interface BmcSubscription {
	membershipId: string
	status: "active" | "canceled"
	paused: boolean
	levelId: string | null
	name: string | null
	startedAt: number | null
	updatedAt: number | null
	currentPeriodEnd: number | null
	fetchedAt: number
}

const MAX_NAME_LENGTH = 255

const textOrNull = (v: unknown): string | null =>
	typeof v === "string" && !v.includes("\u0000") && v.length <= MAX_NAME_LENGTH ? v : null

const idOrNull = (v: unknown): string | null =>
	typeof v === "number" || (typeof v === "string" && /^[0-9]+$/.test(v)) ? String(v) : null

export interface SyncCounters {
	invalid: number
}

export async function* activeSubscriptions(
	token: string,
	counters: SyncCounters
): AsyncGenerator<BmcSubscription> {
	const { apiBase, syncMaxPages, requestTimeoutMs } = config.supporters
	for (let page = 1; page <= syncMaxPages; page++) {
		const res = await fetch(`${apiBase}/subscriptions?status=active&page=${page}`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
			signal: AbortSignal.timeout(requestTimeoutMs),
		})
		if (!res.ok) throw new Error(`bmc subscriptions page ${page} answered ${res.status}`)
		const fetchedAt = Math.floor(Date.now() / 1000)
		const body: unknown = await res.json()
		if (!isPage(body)) throw new Error(`bmc subscriptions page ${page} has an unknown shape`)
		for (const item of body.data) {
			if (!isSubscription(item)) {
				counters.invalid++
				continue
			}
			yield {
				membershipId: String(item.subscription_id),
				status: FLAG_SET.has(item.subscription_is_cancelled) ? "canceled" : "active",
				paused: FLAG_SET.has(item.is_paused),
				levelId: idOrNull(item.membership_level_id),
				name: textOrNull(item.payer_name),
				startedAt: toEpoch(item.subscription_created_on),
				updatedAt: toEpoch(item.subscription_updated_on),
				currentPeriodEnd: toEpoch(item.subscription_current_period_end),
				fetchedAt,
			}
		}
		if (body.data.length === 0 || !body.next_page_url) return
		if (page === syncMaxPages)
			log.warn("bmc subscriptions stopped at the page cap", { pages: page })
	}
}
