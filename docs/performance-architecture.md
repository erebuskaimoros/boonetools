# BooneTools Performance Architecture

## Request-path rule

Dashboard GET handlers must not contact THORNode, Midgard, Dune, RPC, or chain
indexers. Provider work belongs in scheduled ingestion or snapshot jobs. Public
handlers read a durable Postgres read model, optionally execute a bounded
cursor/page query, and return a compact response.

```text
providers -> scheduled ingestion -> canonical Postgres tables
          -> durable mixed-cadence THORNode core snapshot
          -> scheduled read-model publishers -> api_read_models
          -> short single-flight row cache -> public handlers -> Caddy compression
```

The in-process row cache lasts three seconds and coalesces concurrent reads of
the same model. It never replaces Postgres as source of truth: scheduler reads
bypass it, publication invalidates it, and freshness/age are recomputed for
every response.

Volume-producing read models follow the canonical accounting contract in
[`volume-accounting.md`](./volume-accounting.md). Backend aggregates always use
executed-leg volume; any route-notional UI exception is an explicit,
presentation-only field.

## Durable models

| Public endpoint | Model key | Publisher | Cadence / TTL |
| --- | --- | --- | --- |
| internal + `/network-snapshot` | `thornode-core:v1` | `boonetools-thornode-core-snapshot` | 15s / 45s |
| `/status-live` | `status-live:v1` | `boonetools-status-live` | 15s / 45s |
| `/status-dashboard` | `status-dashboard:v1` | `boonetools-status-dashboard` | 1m / 150s |
| `/treasury-snapshot` | `treasury-snapshot:v1` | `boonetools-treasury-snapshot` | 5m / 10m |
| `/rapid-swaps-summary` | `rapid-swaps-summary:v1` | `boonetools-analytics-read-models` | 1m / 150s |
| `/rapid-swaps-swap-history` | `rapid-swaps-market-history:v1` | `boonetools-rapid-swaps-market-history` | 30m / 60m |
| `/node-votes-summary` | `node-votes-summary:v1` | `boonetools-node-votes-summary` | 1m / 150s |
| `/app-layer-live-state` | `app-layer-live-state:v3` | `boonetools-app-layer-live-state` | 5m / 10m minimum |
| `/app-layer-base-layer-earnings` | `app-layer-base-layer-earnings:v1` | `boonetools-analytics-read-models` | 1m / 330s for publication, 5m / 10m for the live-state source |
| `/app-layer-base-fees` | `app-layer-base-fees:v1` | `boonetools-analytics-read-models` | 1m / 330s |
| `/app-layer-reserve-payments` | `app-layer-reserve-payments:v1` | `boonetools-analytics-read-models` | 1m / 330s |
| `/tc-fee-dash` | `tc-fee-dash:v1` | `boonetools-analytics-read-models` | 1m / 15m |
| `/pool-dislocation` | `pool-dislocation-summary:v1` | `boonetools-pool-dislocation` | exact 5m UTC / 15m |
| `/pool-analysis` | `pool-analysis:v2` | `boonetools-pool-analysis` | 15m / 20m |
| `/pool-analysis-series` | bounded `pool_analysis_daily` query | same canonical writer | lazy public read |
| `/pol-tvl` | `pol-tracker:v3` + current `system-income-pol:v1` headline | `boonetools-pol-tracker` / `boonetools-system-income-pol` | daily history + 2m SIPOL reconcile |
| `/pol-tracker` | `system-income-pol:v1` + block overlay | chain listener / `boonetools-system-income-pol` | every block + 2m reconcile / 5m |
| `/burn-tracker` | `system-income-burn:v1` + block overlay | chain listener / `boonetools-burn-tracker` | every block + 5m reconcile / 15m |

The operator-triggered Pool Dislocation backfill populates canonical
observations before the live sampler's first point and then invokes the normal
publisher. It never runs on a public request path. Reconstructed THORChain pool
and oracle prices share one historical height; reconstructed Binance prices
are provenance-labeled five-minute kline closes rather than live BBO midpoints.

POL TVL uses migrations `046_pol_tracker.sql`,
`047_pol_tracker_pool_breakdown.sql`, and `056_pol_tvl_system_income_pol.sql`
for one same-height snapshot per completed
UTC day plus its per-pool inputs. The scheduled job revisits the latest seven
days, atomically replaces each day, and publishes one bounded read model; the
manual resumable backfill begins on 2025-02-01. Public GETs never query
historical THORNode or RPC providers. Savers and RUNEPool ownership shares are
not public lanes. Provider-owned RUNEPool value is retained in the daily table
solely for reconciliation and is not selected into the read model. The latest
pool breakdown derives each legacy Reserve POL value with THORNode's rounded
safe-share formula and requires the pool sum to equal `runepool.pol.value`.
System Income POL is a separate fourth lane: the collector resolves the
`pol_reserve` module and its deployed-pool LP positions at that same height and
values both sides independently, so it is not folded into legacy Reserve POL.
The handler also adds a current SIPOL headline from the provider-free
`system-income-pol:v1` model, explicitly summing the reconciled RUNE and asset
legs. That current value does not replace or mutate the same-height daily chart.

System Income POL uses migrations `054_system_income_pol.sql` through
`058_system_income_pol_fee_apr.sql`. The consolidated
listener persists exact `rewards.pol_reserve_reward`, `pol_reserve_deploy`, and
paired internal `add_liquidity` units in a durable per-height ledger and emits
a compact block overlay through `/chain-events`. The finalized `rewards` event
also supplies the exact total-system-income denominator. Its two-minute publisher
repairs missing RPC block results from the activation height, compacts UTC flow
history, consumes the shared two-minute core pool snapshot, and makes only the
feature-specific module-balance and deposited-pool LP calls. Position samples
time-weight ownership and reconciled position value against durable hourly
block-fee totals. Completed capital-hours produce non-compounding 24-hour,
7-day, and 30-day estimated fee APR, while seeded and incomplete coverage stays
explicit. The core network RUNE price produces provider-free USD values.
`/pol-tracker` reads only Postgres and overlays committed blocks newer than
`system-income-pol:v1`.

Burn Tracker uses migrations `049_system_income_burn_tracker.sql` and
`050_system_income_burn_blocks.sql`. Its provider job backfills UTC earnings
intervals from Liquify Midgard, selects only the `income_burn` lane, replaces
today's not-yet-final interval with the unbucketed partial-day aggregate, and
reconciles the stored running sum with Midgard's all-time total. Between those
five-minute snapshots, the consolidated chain listener stores the exact
`income_burn` attribute from each `rewards` finalize-block event on the block
header and emits it through `/chain-events`. The public API overlays committed
post-snapshot blocks without contacting a provider; the frontend then applies
each SSE height once. Bank RUNE supply, Mimir, and the compiled burn-rate
fallback come from `thornode-core:v1`. All base-unit amounts remain decimal
strings through the public model.

Pool Analysis uses migrations `051_pool_analysis.sql` and
`052_pool_analysis_fee_scope.sql`, plus independent depth and completion
storage in migrations 059/060. Its fifteen-minute job requests today's per-pool
Midgard swap totals, reuses current core pool depth, and publishes 24-hour, 7-day, 30-day,
90-day, and 1-year table aggregates in one database read. Each window uses
completed UTC days and supplies volume, pool-generated liquidity fees,
coverage, ratios, and annualized generated-fee rates; volume/depth uses
selected-period volume over current two-sided depth;
fees/depth uses selected-period generated fees over that same current depth,
while pricing, balances, and total two-sided depth remain current. Ratios use
matching RUNE amounts; USD activity totals use historical prices, while depth
uses the current price. The read model
retains one-sided `depth_usd` for compatibility and publishes
`total_depth_usd` for the table. Downstream system-income
distribution is deliberately outside this read model. A separately triggered
advisory-locked backfill fills all available swap history. Pool expansion
executes one asset-filtered query capped at 5,000 stored daily rows; cumulative
values are computed across the complete stored series before the 30-day view
is selected. Missing UTC days are emitted as chart gaps, not zeros.

Historical swaps and depth are sealed independently with an atomic
`completed_at` marker after the provider's healthy aggregation watermark has
passed the UTC day end and a complete interval is stored. Normal refreshes
skip sealed days, prioritize newly closed days, and repair missing/incomplete
days in bounded contiguous requests without crossing completed dates. Existing
unverified rows undergo one-time validation; broad historical rescans require
the explicit repair job. Live work runs before historical catch-up.

The core publisher is the sole scheduled owner of reusable current THORNode
state. It refreshes `lastblock` every 15 seconds; inbound addresses, Mimir,
bank RUNE supply, and node-Mimir state every minute; network, pools, and oracle
prices every two minutes; nodes every
five minutes; constants every fifteen minutes; Midgard network state every two
minutes; and Midgard churns every ten
minutes. Status, Node Votes, Treasury, Rapid Swaps, NodeOp, App Layer, and
stable browser reads consume those persisted fields instead of repeating the
same provider requests in separate processes.

The Status page merges `/status-live` into the heavier minute-scale dashboard
snapshot. The live lane contains only current network, chain, and churn values;
it never repeats block-history, stuck-transaction, or vote work. Browser polling
pauses in hidden tabs and performs an immediate conditional read on return. The
minute publisher consumes this same live read model instead of repeating the
THORNode/Midgard network fan-out.

Provider-backed Node Votes and Rapid market history have independent locks,
processes, and deadlines. A slow provider refresh therefore cannot hold the
database-summary lock or delay App Layer, Rapid summary, or TC Fee snapshots.
Rapid market history refreshes incremental overlap windows and retains the
last successful segment and its original watermark when a provider fails.
Midgard history requests split long ranges into
sequential requests of at most 400 intervals, matching Midgard's provider cap.

## Response and failure contract

- A failed publisher never overwrites a last-good model.
- Provider cooldowns are shared in Postgres by gateway, service, and optional
  acquisition scope. Confirmed HTTP 429/Retry-After responses block the gateway;
  authenticated Liquify routes have a separate redacted namespace. Rate-limit
  or breach responses cool the affected lane for at least one hour; ordinary
  transport failures default to 60 seconds. Parsed Retry-After seconds are a
  minimum delay in either case. Numeric heights/hashes containing `429` are
  not rate-limit evidence.
- Every THORNode, Midgard, and RPC wrapper identifies itself with the canonical
  `x-client-id: BooneTools` header.
- `THORNODE_URLS` and `MIDGARD_URLS` accept ordered provider lists, so a
  dedicated node can replace the public defaults without a release.
- The stuck-transaction scanner persists status/details by transaction and
  queue fingerprint, so unchanged queue entries reuse their previous lookup.
- App Layer balance/action calls are bounded by a shared concurrency limit;
  collector config and contract history refresh only every fifteen minutes.
- Stale data is explicit in response metadata and `X-Boone-Cache`/age headers.
- Strong ETags are deterministic and representation-specific for legacy and v2
  response shapes.
- Drill-down data uses bounded cursor/page endpoints; summary models never carry
  unbounded raw histories.
- Caddy serves `zstd` or `gzip` when the client advertises compression.
- Read-model run history is retained for 30 days; runs referenced by a current
  model are preserved.

## Release budgets

The deploy gate runs `scripts/perf-smoke.mjs` from the production host against
the public origin. This keeps DNS/TLS distance stable while still exercising
Caddy and the complete public request path. It checks compression plus these
cold request ceilings:

| Surface | Latency | Compressed bytes |
| --- | ---: | ---: |
| Status live | 500ms | 5KB |
| Status | 750ms | 25KB |
| Treasury | 1.5s | 200KB |
| App Layer live | 1s | 200KB |
| App Layer earnings | 1s | 150KB |
| App Layer fees | 1s | 100KB |
| App Layer Reserve | 1s | 150KB |
| Node Votes summary | 1s | 150KB |
| Rapid summary/history | 1s | 150KB each |
| TC Fee | 1s | 250KB |
| Pool dislocation summary | 1s | 750KB |
| Pool Analysis summary | 1s | 250KB |

The deploy also sends 50 concurrent Status requests. The route-level cached
concurrency caps and single-flight row cache are intended to absorb that burst
without turning it into 50 Postgres JSONB reads.

Run the same gates locally with:

```bash
npm run perf:smoke -- --base http://127.0.0.1:8787/functions/v1
npm run perf:smoke -- --base http://127.0.0.1:8787/functions/v1 --endpoint status --requests 50 --concurrency 50
```

## Deployment safety

The backend deploy creates a checksummed immutable release, installs its
dependencies before production mutation, and serializes backend/frontend
activation through one host lock. Routine code releases atomically change
`/opt/boonetools-backend/current`, restart affected persistent services, and
leave scheduled jobs on their normal cadence. Schema, package, or unit changes
coordinate existing services, without forced provider warmups. Focused public
health checks gate activation; stale cache warnings and full performance
budgets remain separate from release health. Failure after cutover restores
the previous symlink and affected service state (and manifest when changed). Caddy is
owned by Web Ops and is not modified or reloaded by an application deploy.
