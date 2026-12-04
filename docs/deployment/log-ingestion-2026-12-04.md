# Fieldgrid log ingestion — 4 December 2026

The supplied dashboard shows approximately 1.05GB of log ingestion, split almost
equally between staging and production. Repository inspection found a constant
worker baseline independent of visitors: a timer triggers every 60 seconds and
an idle turn makes 19 Supabase RPC requests on the deployed `main` baseline.
This is a demonstrated source of unnecessary requests, not yet a measured
attribution of the dashboard's ingested bytes.

## Change

Migration `20261204210958_worker_queue_readiness.sql` adds one service-only,
read-only RPC for seven delivery/upload queues. Empty queues no longer need
separate claim/cleanup requests. Planning, maintenance, provider authorization,
leases, batch limits and the one-minute timer remain unchanged. The worker's
existing response counters remain available, with an additional `queueReadiness`
health field. No additional environment variables are required.

An idle turn makes 13 RPC requests instead of 19. At continuous one-minute
operation that saves 8,640 requests per day per environment (31.6% of the idle
baseline), or 259,200 over 30 days. Busy turns can add one readiness read. These
request counts must not be presented as a measured percentage reduction in
Supabase billed log bytes: internal platform logging is separate.

Readiness is advisory and uncached. Concurrent arrivals after its snapshot run
on the next timer tick. CRM-produced notifications and scan-released cleanup
are explicitly processed in the same turn. Invalid/unavailable readiness falls
back to the complete old polling flow and reports HTTP503 for operator visibility.

## Validation and release

Local validation uses fictitious provider responses and an isolated copy of the
local database. No live staging/production records or provider settings change.
The focused route suite covers all seven queue consumers, no-work request
counts, producer dependencies, authentication, failure fallback and fresh reads.
The database suite covers real grants, recovery/expiry predicates and read-only
behavior. Actual local results:

| Check | Result |
| --- | --- |
| `pnpm test` | 2,030 passing tests, including 17 focused worker-route cases |
| New database suite | 27 passing tests against isolated PostgreSQL |
| `pnpm typecheck` and `pnpm build` | Passed |
| `pnpm lint` | 0 errors; 38 existing warnings outside this change |
| Authorization review | 1,503 classified/reviewed surfaces; six updated source/function records |
| Source credential scan | 2,450 text files checked; no recognized credentials found |
| Pinned CLI migration application | 7 actual statements; matching manifest entry captured |
| Local security advisors | 0 findings |

The new migration was applied with the pinned Supabase CLI to an isolated local
schema copy. The copy's older migration history does not cover its complete
schema, so this is not evidence of a complete clean historical replay. The full
database/browser release suite and clean manifest replay remain CI gates.

Deploy the additive migration and application through the existing release
workflow: reviewed `main` commit, green CI, staging promotion and acceptance,
then the accepted exact SHA to production. Old application releases can coexist
with the unused new RPC. No timer, logging-level, audit or provider configuration
change is required.

At investigation start, public health responses were HTTP200/`ok` with:

| Environment | Deployed Git SHA |
| --- | --- |
| Staging | `34d649e2d66e2dc2508289f25c846c26860c1447` |
| Production | `7398d6cb7f2a2cf75eb22a8b33aa7726fa827eb6` |

The available Supabase account connections do not include the Fieldgrid
projects. Live log-source attribution and before/after byte measurements are
therefore outstanding. The last existing GitHub Actions runs also failed before
any step because the account was locked due to a billing issue; a fresh run for
this change must establish whether that external block has been resolved.

After access and deployment, compare equal-duration windows for each project:
API/PostgREST source counts and bytes, RPC path counts, PostgreSQL errors,
expired-lease recovery, worker `queueReadiness`, and notification/scan latency.
The monthly ingestion total is cumulative and cannot immediately decrease after
the fix; verify the new ingestion rate and the next billing cycle separately.

References: [Supabase log ingestion](https://supabase.com/docs/guides/platform/manage-your-usage/logs-ingest),
[Postgres logging](https://supabase.com/docs/guides/database/postgres/postgres-log-config).
