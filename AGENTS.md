# AGENTS.md

Operating notes for AI agents working in this repo.

## Toolchain

- Node 20 and pnpm 9, matching CI. Use `pnpm` only, never `npm` or `yarn`.
- Server: Elysia on the `@elysiajs/node` adapter, TypeBox validation, PostgreSQL, Redis.
- Web (`web/`): React, Vite, TypeScript, Tailwind v4. It has its own `package.json` and lockfile;
  run its scripts with `pnpm -C web <script>`.
- Formatting and linting are Biome only: tabs, double quotes, no semicolons, line width 100.

## Commands

```bash
pnpm dev                   # API and web together (tsx watch + Vite)
pnpm api:dev               # API only
pnpm web:dev               # web only
pnpm db:migrate            # migrations against DATABASE_URL
pnpm vitest src/utils/lrc.test.ts   # one test file
pnpm test:integration      # integration suite against a local Postgres (DATABASE_URL)
```

## Verification gates

Run these before claiming work is done. CI runs the same checks:

```bash
pnpm typecheck && pnpm test && pnpm lint
pnpm -C web typecheck && pnpm -C web test && pnpm -C web lint && pnpm -C web build
```

## Testing

Unison is test-driven where it counts and test-light everywhere else. The suite exists to catch the
failures that hurt users and the apps that read the API: auth or signature bypasses, a key acting on
another key's lyric, lost or corrupted lyrics and revisions, wrong scores or rankings, bad TTML
accepted or good TTML rejected, broken moderation and votes, and response shapes that break existing
clients. It does not exist to restate the implementation.

### Fewer tests by default

**Adding coverage is not part of "finishing" a change.** Ship the change, run the gates, and leave
the suite alone unless one of these is true:

- The maintainer asked for a test.
- You are fixing a bug whose cause was a non-obvious logic error. One test pins that exact
  regression, named `it("regression: ...")`.
- You are adding or changing logic on a core surface where the invariant cannot be confirmed by
  reading the function: auth and signatures (`eitherAuth`, signed bodies, sessions), ownership and
  permission checks, scoring and ranking, submission and TTML validation, revisions and their
  status, votes and moderation, SQL whose result shape or filtering is easy to get wrong, and any
  change to a response shape an existing client reads.

Never write a test for: thin wrappers and delegation, route wiring that only passes values through,
presentational components, copy, constants and config plumbing, log lines, anything `tsc` already
proves, or an expected value you got by running the code.

If you think something needs coverage and it does not clearly fit above, say what you would assert
and why in your summary, and let the maintainer decide. Do not write it speculatively.

### Test first when you do test

1. Write the test and run it. It must fail, and fail for the reason you expect, not because of a
   typo or a bad import.
2. Write the minimum code that makes it pass.
3. Run it again, then run the gates.

A bug fix starts from a reproduction. If the bug qualifies for a regression test, that test is the
reproduction. If it does not, reproduce it against a running server before you change code.

### How to write one

- Extend the nearest existing test file before creating a new one. One test per behaviour.
- Prefer a unit test on the pure function over a route test. Use `app.handle` route tests when the
  behaviour is the route itself: auth, status codes, response shape.
- No mocks of project code. The in-memory adapters for `env.DB` and `env.CACHE` are the only test
  doubles; do not add new mocking layers. Mock only outbound calls to third-party services.
- Test data is realistic: real `videoId` shapes and TTML cut from real rows
  (`src/utils/__fixtures__/`). Never put real song lyrics in a fixture; invent the lines.

### Failing tests

A failing test is a signal. Never delete it, skip it, or change its assertion to match new behaviour
unless the behaviour changed on purpose and you can say why. Find the cause in production code
first. If you cannot tell why a test fails, stop and say so.

## Code conventions

- Path alias `@/` for imports (`import { config } from "@/config"`). No circular imports: break a
  cycle by moving the shared export to a third module.
- No `any`, `@ts-ignore` or `@ts-expect-error`.
- Comments are rare and explain why, never what. No commented-out code.
- No empty `catch` blocks.
- PR titles use `type(scope): brief description`. PRs are squash-merged, so the title becomes
  the commit.
- Request validation uses Elysia's TypeBox (`t`) in the route options. Signed request payloads are
  validated in the route handler after auth derivation.
- Existing response shapes are frozen: Better Lyrics and many other apps read them. Add optional
  fields and new endpoints; never rename or remove a field.
- Every concept has one owner, listed below. Search for the owner before writing anything new, and
  add a new area to "Where things live" when you create one.

## Where things live

- `src/routes/`: Elysia route handlers. `src/db/`: PostgreSQL reads and writes. `src/services/`:
  work that spans several tables or calls outside services. `src/infra/`: database, cache, rate
  limiter and env adapters. `src/jobs/`: cron and startup jobs. `src/utils/`: pure helpers.
  `src/config.ts`: every tunable value.
- `web/`: the Unison website (SPA). `web/src/lib/` holds pure logic, `web/src/components/ui.ts` the
  shared class recipes.
- `.github/workflows/pr-line-counts.yml` groups changed files by path and updates the PR summary comment.

Every concept has one owner. Some of them, so you know the pattern:

- Reused query plans: `reusePlan` and `readByIds` in `src/infra/database.ts`. Every hot lookup read goes
  through them, because Postgres spends far longer planning these reads than running them. Register
  constant SQL only.
- Ranking: `RANKING_EXPR` in `src/db/lyrics.ts`. Shared SQL predicates (what is hidden, which votes
  count): `src/db/predicates.ts`. Curator board credit: `src/db/board-credit.ts`.
- Reputation: `updateReputations` in `src/db/reputation.ts` is its only writer. XP: the
  `contribution_events` ledger in `src/db/contribution-events.ts`. Tiers and levels:
  `src/utils/tiers.ts`, `src/utils/xp.ts`. Clients read these fields and never recompute them.
- Voter standing and the early-vote rule: `src/db/standing.ts`. Hides, reputation, consensus XP,
  report qualification and the primary slot all read it.
  `hasStanding` and `exemptFromAutoAction` live in `src/db/predicates.ts`.
- Ban settlements: `src/db/ban-settlements.ts`, settled by `settleBans` in `src/jobs/score-updater.ts`.
- Fresh keys (first-day upload hold and limit, vote hold): `config.freshKey`, helpers in `src/db/predicates.ts`, release in `src/jobs/release-fresh-uploads.ts`.
- Cohort case kinds: `src/utils/strike-kinds.ts` (`CASE_EVENT_OF`, SQL lists; the web parity test reads it).
- Vote budgets: `src/db/vote-budget.ts` holds every vote from a key younger than
  `config.freshKey.holdSec` until that age, and spreads downvotes so no 24h counts more than
  `voteBudget.down` (`votes.counts_at`, `vote_budget_ledger`); council members are exempt.
  `resyncVoteCounts` recalculates lyrics once their held votes count.
- Vote cohorts and cliques: `runCohortDetector` and `runCliquePass` in `src/jobs/vote-integrity.ts`
  (reads in `src/db/vote-cohorts.ts`, rules in `src/utils/vote-cohort.ts`, strikes and holds written
  only by `src/db/vote-strikes.ts`).
- Badges: `src/db/badges/`. Committee seals: `src/db/committee.ts`, `src/db/boost.ts`,
  `src/routes/marks.ts`.
- Supporter badge: memberships written only by `src/db/supporters.ts`, standing derived on read by
  `SUPPORTER_STANDING_JOIN` in `src/db/supporter-standing.ts` (never stored in `badge_awards`),
  webhook parsing in `src/utils/bmc-webhook.ts`, the only BMC input. Lapsed periods are evicted
  daily by `evictLapsedSupporters` in `src/jobs/supporter-lapses.ts`.
- Labelled songs: `src/db/ai-songs.ts` (`aiSong`, `uncreditedSince`), checked by
  `src/jobs/check-ai-songs.ts`. Requests never call YouTube.
- Cached lookup misses: `src/utils/lookup-miss.ts` decides which `GET /lyrics` 404s Cloudflare may
  keep and owns their tags, `src/services/lookup-purge.ts` purges them. Any new way for a lyric to
  become findable must call `env.LOOKUP_PURGE?.enqueue` or `enqueueSubmitters` right after it commits.
- Lyric content and revisions: `src/db/lyric-revisions.ts`, `src/services/lyric-revisions.ts`.
  Suggested edits: `src/utils/lyric-patch.ts`.
- Free-text search: `src/db/search.ts` (words first, then typos and lyric lines), query cleanup in
  `src/utils/search-terms.ts`.
- After changing format, sync type or name normalisation rules, run `pnpm backfill:detection` once;
  it never runs on boot.
- Work that must run on one replica only: `src/infra/run-once.ts` (`sharedCron` for every cron,
  `claimBootJobs` for boot jobs, once per deployment). Never call `cron` directly.
- Schema: `schema.sql`, applied on boot by `src/db/apply-schema.ts` only when its text changed. Each
  statement commits on its own and may be retried, so every statement must be safe to rerun.
  Never use `CONCURRENTLY` there, and keep large backfills in `src/jobs/`.
- TTML checks: `src/utils/validation.ts`, repairs in `src/utils/ttml-repair.ts`. Video ids:
  `src/utils/video-id.ts`. ISRCs: `src/utils/isrc.ts`.
- Album art: `src/services/artwork.ts`. Avatars: `src/utils/avatar-url.ts`, joined only through
  `src/db/avatar-join.ts`.
- Share cards: `src/og/`. Share meta tags: `src/share-meta.ts`. Content security policy:
  `src/utils/content-security-policy.ts` (add every new third-party host there).
- Website page loading: `lazyPage` in `web/src/lib/lazy-page.tsx`. Every page but the home page is its own
  chunk; add new pages to `web/src/router.tsx` through it.
- Where the server and web need the same rule, each side has a copy held equal by a parity test in
  `web/src/lib/*.test.ts`. Change both.

## Gotchas

- Bodiless requests never send `content-type: application/json`. On the node adapter, any route whose derive reads `ctx.body` (e.g. `eitherAuth`) parses the empty body and returns 400. `app.handle` tests cannot catch this, since their body is null.
- Fire-and-forget safety nets: When background jobs (e.g., `recalculateScore`) are fire-and-forget with `.catch()`, the cron safety net must cover recently-affected entries, not just never-processed ones. A `WHERE score_updated_at IS NULL` filter misses entries where a previous run succeeded but the latest failed.

## Pull requests

If an AI agent wrote or substantially wrote the change, say so in the PR description, naming the
model and the person it is acting for:

> Opened by `<model name>` working on behalf of `@<github-handle>`.

Both are placeholders. Fill in the model that actually wrote the change and the GitHub handle of the
person it is acting for. Keep the line even when the human reviews and amends the work.
