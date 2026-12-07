import { config } from "@/config"
import { Logger } from "@/infra/logger"
import { toEpoch } from "@/utils/bmc-webhook"
import { type Static, getSchemaValidator, t } from "elysia"

const subscriptionSchema = t.Object({
	subscription_id: t.Union([t.Number(), t.String({ pattern: "^[0-9]+$" })]),
	subscription_is_cancelled: t.Optional(t.Unknown()),
	subscription_current_period_end: t.Optional(t.Unknown()),
})

const pageSchema = t.Object({
	data: t.Array(t.Unknown()),
	next_page_url: t.Optional(t.Union([t.String(), t.Null()])),
})

const subscriptionValidator = getSchemaValidator(subscriptionSchema, { normalize: false })
const pageValidator = getSchemaValidator(pageSchema, { normalize: false })

const isSubscription = (v: unknown): v is Static<typeof subscriptionSchema> =>
	subscriptionValidator.Check(v)
const isPage = (v: unknown): v is Static<typeof pageSchema> => pageValidator.Check(v)

const log = new Logger("bmc")

const CANCELLED = new Set<unknown>([true, 1, "1", "true"])

export interface BmcSubscription {
	membershipId: string
	status: "active" | "canceled"
	currentPeriodEnd: number | null
}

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
		const body: unknown = await res.json()
		if (!isPage(body)) throw new Error(`bmc subscriptions page ${page} has an unknown shape`)
		for (const item of body.data) {
			if (!isSubscription(item)) {
				counters.invalid++
				continue
			}
			yield {
				membershipId: String(item.subscription_id),
				status: CANCELLED.has(item.subscription_is_cancelled) ? "canceled" : "active",
				currentPeriodEnd: toEpoch(item.subscription_current_period_end),
			}
		}
		if (body.data.length === 0 || !body.next_page_url) return
		if (page === syncMaxPages)
			log.warn("bmc subscriptions stopped at the page cap", { pages: page })
	}
}
