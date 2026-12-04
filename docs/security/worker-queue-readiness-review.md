# Worker queue readiness review

The worker's seven delivery/upload queues used to be polled every minute even
when empty. One read-only readiness RPC now permits skipping those empty polls.
It returns booleans only: no recipient, message, tenant, file or credential data.

The public RPC is a `SECURITY INVOKER` with an explicit service-role JWT guard.
Both functions deny `PUBLIC`, `anon` and `authenticated` execution. A private,
service-only `SECURITY DEFINER` reads the existing private queues, with an empty
search path and fully qualified names. No table privileges or RLS policies change.
The advisory snapshot never grants delivery rights or creates a lease. Existing
claim/begin functions retain their current authorization, locking, retry and
provider checks.

Predicates include interrupted claims, expired sending leases, notification TTL
expiry and deferred-mail recovery. Signature cleanup intentionally uses a
superset of eligible intents. CRM preparation can create central deliveries, so
the notification consumer also runs whenever CRM is processed. Scanning likewise
forces the subsequent upload-cleanup poll. Concurrent arrivals after a snapshot
are checked on the next existing one-minute tick; snapshots are never cached.

Transport errors, invalid/missing boolean fields and RPC errors fall back to all
seven original polls. The response reports degraded health (HTTP503) without raw
database errors. This prevents a broken optimization from silently losing work.
Planning and maintenance keep their separate transactions and timeout budgets.

Evidence: `app/(workspace)/api/worker/route.test.ts`,
`scripts/test-worker-queue-readiness.mjs`, and the actual validation results in
`docs/deployment/log-ingestion-2026-12-04.md`. Source and SQL were independently
reviewed for missed recovery predicates, producer dependencies and grants.
