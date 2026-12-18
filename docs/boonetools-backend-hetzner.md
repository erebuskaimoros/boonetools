# BooneTools Backend on Hetzner

BooneTools now has a dedicated Hetzner-hosted backend stack for all current DB-backed features:

- `bond-history`
- `nodeop-performance`
- `nodeop-leaderboard`
- `nodeop-meta`
- `rapid-swaps`
- `currency-rates`
- `stock-prices`
- `app-layer-base-layer-earnings`
- compact Status, Treasury, Node Votes, App Layer, Rapid Swaps, TC Fee, Pool
  Analysis, and Wasm Arb Economics read models
- local scheduler jobs for NodeOp and Rapid Swaps
- THORNode RPC/REST and Midgard ingestion into Postgres (Dune acquisition removed 2026-10-30)

## Layout

- API service: `backend/src/server.js`
- Runtime-neutral domain core: `shared/rapid-swaps/` and `shared/blockchain.js`
- DB schema: `backend/migrations/`
- Dedicated Postgres container: `ops/docker/boonetools-postgres.compose.yml`
- systemd units/timers: `ops/systemd/`
- Caddy config with `/functions/v1/*` proxy: `ops/caddy/Caddyfile.boone.tools`
- Deploy script: `scripts/deploy-boonetools-backend.sh`
- DB tools:
  - `scripts/boonetools-db-migrate.sh`
  - `scripts/boonetools-db-backup.sh`
  - `scripts/boonetools-db-restore.sh`

## Public API Base

### Financials

`GET /functions/v1/financials?range=30d` serves protocol-wide daily volume,
system income, and bonding APR. Ranges are `30d`, `90d`, `1y`, and `all`.
The independent `boonetools-financials.service` refreshes historical observations
every five minutes (phase-aligned to `:00:30/:05:30`) and today's completed
five-minute buckets every 30 seconds (aligned to `:00:25/:05:25`).
It publishes four Postgres read models (`financials:*`, exposing `swapCount` for
Rapid Swaps market history) plus the shared `financials-daily-earnings:v1`
observation reused by Protocol Fee Comparison; public reads never call providers.
Its reconstructible completed-history cache lives in systemd-owned
`/var/lib/boonetools-financials/`, outside immutable releases. Retain this folder
in server backups; never overwrite its cache while the collector is running.
Expand-only migrations `082_pool_analysis_block_swaps.sql` and
`084_financials_ws_intraday.sql` enable WS-native intraday/hourly rollups
(`FINANCIALS_WS_INTRADAY_ENABLED`, default `true` in production) and WS-native
swap volume USD pricing (`FINANCIALS_WS_SWAP_PRICING_ENABLED`, default `true`
in production, using `swapped_rune_e8` with automatic fallback on legacy `NULL`
rows). Rollout is zero-touch from Day 0 to Day 1: any missing boundary, block
gap, or unpopulated pre-082/084 block fails closed to Midgard (via a shared
delta 5m bucket store and bounded verification) and switches to zero-Midgard WS
intraday/recent-hourly reads once contiguous coverage is present, while keeping
closed-day Midgard reconciliation. Historical bond-day backfill probes
`earliest_block_time` across configured RPC `/status` endpoints (cached 6 hours)
before calling Midgard `/v2/actions` so pre-archive dates never waste Midgard
quota, serializes Midgard anchor lookups, and preserves already cached bond
days. Reserve-emission tracking uses forward replay
with hourly height-pinned RPC checksums and automatic backward-replay rollback
on mismatch. Deploy backend first and verify `/financials?range=30d` before
publishing the frontend. Source gaps remain explicit, and today's annualized APR
is a partial-day estimate. See
[Financials accounting and operation](../knowledge/financials.md).

### Monthly protocol comparison

`GET /functions/v1/protocol-fee-comparison` serves the second Financials chart:
monthly swap income less token subsidy for THORChain, NEAR Intents and Chainflip.
The provider-free reader returns a warming `503` until verified observations
can produce a monthly value. Unknown/missing observations remain unavailable.
Current-month values end at the same completed UTC day for all three protocols;
an old partial month is never promoted to a complete month.

`boonetools-protocol-fee-comparison.timer` runs two minutes after activation,
then at 00:20, 06:20, 12:20 and 18:20 UTC. The advisory-locked job checkpoints
daily source observations and finalized Chainflip emission segments in
`source_observations`, and publishes `protocol-fee-comparison:v1` in
`api_read_models`. Migration 061 already supplies the acquisition table.
The window rolls over twelve complete UTC months plus the current month.
Archive backfill resumes after interruption and can span several collector
runs on rate-limited public providers; public traffic never triggers it. Existing snapshots survive
provider failures and expose stale/coverage information.

The collector publishes recovered checkpoints before acquisition starts and
republishes after each durable checkpoint. These interim snapshots are marked
stale/in progress; they are not presented as a successful source refresh. A
20-minute acquisition budget aborts in-flight requests and pacing waits, then
publishes the final partial progress and leaves remaining work for the next
run. This leaves headroom below the service's 30-minute systemd timeout.
Budget exhaustion alone is a successful deferred run; genuine provider errors
still fail the job after publishing useful observations. Do not increase the
systemd timeout to compensate for missing checkpoint publication.

NEAR wallet attribution now uses the public FastNear transfer index, with
pagination, internal-transfer exclusion and no contract-call deposits.
Dune query **8767542** and its SQL are retained only for reconciliation, not
as an acquisition dependency. NEAR archive blocks supply exact epoch mints;
the official dashboard's explicitly labeled issuance model is retained until
the full archive window is verified. Public FastNear calls are paced and each
run acquires at most 100 new epochs, checkpointing each one. No secrets enter
the frontend. Deploy the backend and verify this endpoint before the frontend.
Skipped NEAR heights may return HTTP 422 with a structured JSON-RPC
`UNKNOWN_BLOCK` cause. The archive reader recognizes that specific response
while searching at most 100 heights for the next produced block, then verifies
its parent hash and epoch ID before checkpointing. Other HTTP/RPC failures
remain errors; never treat all 422 responses as harmless gaps. A previously
stalled run resumes from saved epochs without clearing or reseeding the cache.
For an authorized manual warmup, run
`systemctl start boonetools-protocol-fee-comparison.service` and inspect its
journal; do not run another writer against its acquisition cache.

For the first production rollout, seed the existing database **before deploying
the new timer**. Copy the local Vite `state.json` to an immutable local snapshot,
then validate it with
`node backend/scripts/seed-protocol-fee-comparison.mjs --check SNAPSHOT.json`.
The same command with `--sql` emits a transaction for `psql -v ON_ERROR_STOP=1`.
It inserts both the raw acquisition cache (including unfinished archive
checkpoints) and the rebuilt public read model. It takes the collector's
advisory lock and refuses to overwrite either existing production record.
It preserves original observation timestamps and known gaps; it never calls
providers or promotes modeled NEAR issuance to verified on-chain issuance.
Verify both records and their `metadata_json.cacheSha256` before deploying
the backend. The newly introduced timer may then fetch on its normal cadence.
Do not commit the snapshot/SQL or place it in public frontend assets.

Local Vite has its own six-hour background collector and ignored
`.boonetools-cache/protocol-fee-comparison/state.json`; its
`/__protocol-fee-comparison` GET is also read-only. No Dune key is required.
An absent default cache migrates from the legacy `node_modules/.cache/`
location without overwriting existing durable data; preserve legacy history
before the first dependency reinstall (see
[development-workflow.md](development-workflow.md#durable-development-history)).
Methodology `swap-income-less-gross-network-subsidy-v2` includes NEAR's own
frontend earnings in total retained Intents income. Published `dailyRevenue`
already includes that wallet, so do not add its receipts again. Daily receipt
ratios split the total into frontend and other retained income in the payload;
third-party payouts, transfers between the three wallets and contract-call
deposits remain excluded. Monthly payloads expose `frontendIncomeUsd` and
`otherIncomeUsd`; incomplete months keep both unavailable.
The tooltip shows only total swap income, token subsidy and after-subsidy
income. The included frontend/other breakdown stays in the API but is not
displayed as additional income lines.

After a methodology release, `runProtocolFeeComparison({ rebuildOnly: true })`
can republish the saved production cache under the normal collector advisory
lock. This mode makes no provider calls, never writes acquisition data, retains
source warnings/observation timestamps, and refuses an empty rebuild. It does
not establish fresh source coverage. Keep the acquisition timer enabled.

The UI calls out NEAR's provisional wallet-receipt attribution and allocation
of 100% of the whole chain's issuance, identifying modeled versus on-chain
observations. Chainflip uses historical
on-chain gross emissions, not supply change or a prorated monthly estimate;
unreviewed runtime versions fail closed. See
[accounting and Chainflip verification](../knowledge/protocol-fee-comparison.md).

Frontend/runtime env should point to:

```bash
VITE_BOONETOOLS_API_BASE=https://boone.tools/functions/v1
VITE_BOONETOOLS_API_KEY=
```

The frontend uses one BooneTools API origin and optional public client token for every feature.
Legacy feature-specific `VITE_*_API_BASE` and `VITE_*_API_KEY` variables are
accepted only as migration aliases.

Every read-only route is public and protected by the backend request limiter.
The optional browser-visible token is retained for compatibility and client
identification only; it is not authentication. Existing clients may continue
to send:

- `apikey: <PUBLIC_API_KEY>`
- `Authorization: Bearer <PUBLIC_API_KEY>`

Successful legacy responses gain additive contract metadata. Request the v2
`{ data, meta }` envelope using `?schema_version=2` or the media type
`application/vnd.boonetools.v2+json`.

The public `/functions/v1/stuck-transactions` endpoint powers the `/status`
dashboard's high-confidence stuck-payment list. It serves directly from the
durable `status-dashboard` read model (`503` when absent, zero request-time
THORNode calls). The scheduled scanner fetches only the four queue surfaces,
reuses current network/Mimir/constants/inbound state from `thornode-core:v1`,
and persists status/details by transaction and queue fingerprint. Unchanged
queue entries therefore require no repeated per-hash provider calls. Similarly,
`/functions/v1/nodeop-leaderboard` reads `thornode-core:v1` (`core.nodes`,
`503` when absent, zero live `/thorchain/nodes` calls), and
`boonetools-nodeop-scheduler` skips immediately unless
`NODEOP_SCHEDULER_ENABLED=true` (default `false`).

The public `/functions/v1/network-snapshot` endpoint is provider-free. It reads
the durable `thornode-core:v1` model published by
`boonetools-thornode-core-snapshot.timer`. THORNode fields use mixed cadences
based on volatility and retain their last successful value independently; its
Midgard `midgard_network` and `churns` fields use a 60-minute baseline cadence
with event-driven 2-minute fast refresh whenever THORNode signals churn activity
(`vaults_migrating` active/flipped, `CHURNINTERVAL` changed,
`height >= nextChurnHeight`, or active-node `status_since > latestChurnHeight`).
A Midgard-only result can never be published as a fresh network snapshot when
all due THORNode work failed. Each refresh first validates its THORNode head
against the last accepted height and durable chain-header watermark, then pins
its due THORNode fields to that verified provider. Schema v4 refreshes legacy
unverified current-state fields immediately without rebuilding history.

The 15-second Status live collector also probes the configured RPC providers
for a synced, non-regressing head. It persists that header and sends the normal
head notification when WebSocket ingestion is unavailable. Delayed/stalled
consensus requires a recent RPC verification; a stream gap alone is insufficient.
The five-minute header repair still fills intermediate missing blocks. Replaying
or regressing WebSocket connections rotate/reconnect with bounded backoff.

Swap queues use at most 100 entries per request, shrink oversized replies, and
fail the scan on incomplete pagination. An explicit response-size error does
not cool down unrelated services; already-persisted size-error cooldowns are
ignored. Genuine throttling/Retry-After remains enforced. Expired scanner
statistics are unavailable instead of being displayed as current lag.

The public `/functions/v1/node-votes-summary` payload includes one deduplicated
`active_nodes` roster from the same THORNode state used for current vote
rollups. The Vote Tracker compares that roster with each key's current voter
addresses so a consensus shortfall can list active node operators that have no
current vote without repeating the full roster inside every vote-key row. The
same publisher overlays THORNode's live upgrade proposals and active-validator
approval state, while the listener and hourly backfill retain indexed
`approve_upgrade` and `reject_upgrade` events as `UPGRADE-*` history. Upgrade
quorum counts only active approvals; rejects remain visible stances and can
never become the passing value. The additive `network_values` field reuses the
same durable THORNode core snapshot to publish every current Mimir and every
typed constant, with independent completeness and source-update timestamps;
the frontend never fetches those provider routes directly.

The public `/functions/v1/dynamic-fee-transactions` endpoint powers the
click-to-inspect ADR26 epoch drawer. Requests validate `affiliate` and `pair`
against the `dynamic-fees` allowlist (`404` unknown / `503` warming) and enforce
epoch-aligned bounds; `live` `end_height` is snapped server-side to 50-block
(~5-minute) boundaries. Midgard supplies at most 15 action pages and THORNode
RPC inspects at most 150 blocks per request (returning `truncated: true`
gracefully when capped) to compute the selected pair leg's actual
`liquidity_fee_in_rune` and RUNE volume inside that epoch. Sealed responses are
cached for 90 days because their underlying block events are immutable; live
responses use a 180-second cache. This avoids assigning Midgard's whole-route
fee to every pair in double, streaming, or affiliate-conversion swaps.

The public `/functions/v1/dynamic-fee-affiliate-volume` endpoint supplies
canonical affiliate trend volume. Requests allowlist `affiliate` against the
`dynamic-fees` snapshot and existing DB rows (`404`/`503`) before enqueueing
work. It derives route input notional from Midgard actions, counts each pool in
`action.pools` as one executed leg, and returns both `legVolumeUsd` and the
separate `routeVolumeUsd` presentation value. Selected day, week, and month
chart buckets can opt into the same bounded action scan with
`include_transactions=true`; those responses add volume-sorted route details and
whole-route liquidity fees without bloating the default 400-day chart response.
Transaction detail is capped at 31 days. This GET reads canonical stored actions
and queues bounded acquisition in `boonetools-visitor-data.timer` (every minute,
capped at 4 pages/run, 60-minute refresh/idle backoff, 2-hour active lease, and
a 400-page UTC daily cap in `source_observations`). Open days persist
`scanned_through` for incremental tail scans, and closed non-pending days wait
until the 48-hour settlement boundary before sealing; failed/capped work resumes
the same range rather than restarting the 400-day scan. Transaction details are
derived from those same stored actions.

The public `/functions/v1/dynamic-fee-stable-swaps` endpoint returns a
zero-filled UTC daily series of stablecoin-to-stablecoin swap volume and
liquidity fees from the finalized-block `financials_swap_candidates` ledger
(non-excluded rows only). It starts at the first full UTC day after the
ledger's `fee_started_at`, prices each fee with the RUNE price implied by that
swap's own stable input, makes no provider calls, and caches the aggregate in
memory for 60 seconds.

Days before that ledger start come from an optional self-terminating
Midgard-actions backfill run as the last step of `boonetools-visitor-data` only
when `STABLE_SWAP_BACKFILL_ENABLED=true` (default `false` to protect Midgard
budgets); its failures never fail that job.
It covers the 90 UTC days before the ledger start, fixed when first computed,
and scans one UTC day at a time, newest first, so served history always
extends contiguously back from the ledger. On its first run it reads Midgard
`/pools`, takes every stable pool's layer-1, trade (`~`) and secured (`-`)
asset, and drops the layer-1 asset of the stable pool with the largest
`volume24h`. Midgard's `asset` filter is an OR, and a stable-to-stable swap
always involves two different stable assets, so omitting one asset loses no
such swap. The list is stored in the state row and reused. Midgard accepts at
most four assets per request, so each day is scanned group by group with
`type=swap`, `timestamp` = day end and `fromTimestamp` = day start minus one
second, filtered locally, then `prevPageToken` pages from one pinned source.
Each page's rows and cursor commit together. Only `success` swaps whose input
and non-affiliate output (or streaming `outCoin`) are both stables are stored
in `dynamic_fee_stable_swap_backfill_swaps`, with the inbound input coins as
volume and `liquidityFee` as the fee. Finishing a day stores Midgard's daily
`/history/rune` price in `dynamic_fee_stable_swap_backfill_days`. Backfilled
fees use that daily RUNE/USD price, whereas live days use each swap's implied
price; a day without a daily price reports `fees_usd: null` when it has fees.
The endpoint serves completed backfill days contiguous back from the ledger
start and counts a stream straddling the ledger start only on its ledger day.
Progress lives in the singleton `dynamic_fee_stable_swap_backfill` row:
`scan_day`, `group_index`, `page_token`, `last_error`, `available_at` (retry
after a provider error or budget deferral) and `completed_at`. The endpoint's
`backfill` object reports `target_start`, `complete_from` and `complete`
(`floor_reason` is always null). The job logs `Stable swap backfill: N pages
...` while it runs; once complete, each run is one state query.

`/dynamic-fee-snapshot`, `/dynamic-fee-history` (affiliate/pair allowlisted,
`404`/`503`), and `/vault-explorer-snapshot` also read shared observations and
enqueue refreshes.
Cold responses return 503 with Retry-After; browsers retry while visible and
keep previously displayed values during refresh. The visitor worker refreshes
the two global snapshots on its normal schedule, then on demand. Individual
field observation times remain available; republishing does not renew their
source age. Affiliate earnings USD remains refreshable because Midgard values
it using current RUNE price, while daily RUNE-price buckets reuse the shared
completed history cache.

The public `/functions/v1/wasm-arb-economics` endpoint serves the corrected v3
post-Mimir-zero monitoring series without request-time provider calls. Recent
history is compacted hourly and older history daily while preserving additive
accounting, so the payload remains bounded as the series grows. Its scheduled
job rebuilds duplicate-safe Midgard action volume, discovers RUJI Trade fees
through Tendermint `tx_search` and `block_search`, scans canonical
`block_results`, prices otherwise unsupported FIN denoms through a
same-transaction execution rate, and samples pool/oracle prices at matching
heights. Independent source flags keep cash-flow and price-quality conclusions
provisional until their backfills are complete.

All Wasm ingestion and coverage begins at the verified Mimir-zero activation,
height `27181679` (`2026-07-27T14:04:45Z`). Fee collector discovery and
candidate-block retrieval have separate ordinary-failure RPC cooldown scopes;
confirmed gateway 429s remain global. Migration
`040_wasm_post_change_boundary.sql` removes legacy pre-change queue/data rows
and resets the `tx_search` backfill cursor because its page number is relative
to the requested height interval.

Collector head discovery caps each RPC height interval at 10,000 blocks and
persists the exact interval and next page across failures or page-budget exits.
It advances contiguous coverage only when that interval is exhausted, including
empty intervals. Completed archival coverage can seed the head cursor; a highest
observed matching block cannot. Once caught up, searches retain a 1,200-block
overlap. Fee coverage remains incomplete until both head cursors cover the
newest known target. Existing historical backfill ranges retain their own
pagination contract.

All backend volume producers follow
[`volume-accounting.md`](./volume-accounting.md): aggregates and fee-rate
denominators use executed-leg volume, while intentional route-notional display
values remain separate.

The public `/functions/v1/app-layer-base-layer-earnings` endpoint powers lane
01 of the App Layer dashboard. Migration `023_rujira_base_layer_earnings.sql`
stores one midnight balance baseline and one replaceable accrual row per UTC
day. `boonetools-app-layer-live-state.timer` refreshes the current row every
five minutes from the existing live-state snapshot; no second timer or new env
variable is required. `backend/data/rujira-base-layer-inflows.json` supplies
the immutable historical bootstrap, and DB rows override matching seed days.
The public request is served from `app-layer-base-layer-earnings:v1`; the
analytics publisher materializes it from those canonical rows.

Midnight baselines use the last confirmed block before the UTC boundary.
Adjacent persisted block headers prove that boundary when available; otherwise
the collector searches actual RPC timestamps within the provider's available
height range. It rejects unavailable or unverifiable history instead of
extrapolating from the last Reserve payout. A successful live-state job exit
alone is insufficient: check the earnings endpoint's `meta.lastDay`,
`meta.generatedAt`, and `meta.stale` independently. Missing earnings days need
historical inventory reconstruction; the live refresh only writes its current
UTC day. Also check `/schedules?sender=<collector>` when Reserve/POL payouts
stop: clearing a Wasm halt does not recreate missing collector schedules.

The performance and freshness contract for every dashboard read model is in
[`performance-architecture.md`](./performance-architecture.md).

Generated App Layer liquidity fees use the independent
`boonetools-rujira-base-fees.timer` (five minutes) and
`/functions/v1/app-layer-base-fees`. Expand-only migration
`083_burn_rujira_ws_tracking.sql` adds `ws_verified_height` to
`rujira_base_fee_sync_state`, and expand-only migration
`085_rujira_base_fee_read_model_index.sql` adds covering indexes on
`rujira_base_fee_events` (`rujira_base_fee_events_agg_idx`) and
`rujira_base_fee_blocks` (`rujira_base_fee_blocks_height_status_idx`) so
`app-layer-base-fees:v1` read-model builds use Index-Only Scans instead of
multi-gigabyte heap scans. When head catch-up is complete and WebSocket block
coverage is contiguous (`rujira-base-fee-ws:v1` for base fees,
`app_layer_collector_event_state` for Reserve payments), both 5-minute jobs skip
Midgard forward `head_refresh` and `/health` completely (including while an
older contract's historical backfill cursor is in retry backoff), triggering
Midgard reconciliation only after a WebSocket reconnect/generation bump or once
per 24 hours (advancing `fromHeight` to `max_height + 1` and sharing one
`/health` lookup across all three VS contracts). Historical backfill retries
use a 30-second timeout with exponential backoff (1h up to 24h) on repeated
failures.

Generated fees use Midgard `/history/rune?interval=hour` for the UTC hour of
each swap. Migration `095_rujira_base_fee_hourly_prices.sql` creates
`rujira_base_fee_rune_price_hours` and queues existing locally priced history.
An open hour has a five-minute cache lifetime. Its events are revalued once
the hour closes and Midgard confirms coverage via `midgard-health:v1`.
The daily and weekly charts sum event values and show a fee-weighted rate.
Imported Dune rows keep their original USD amounts. Reserve and POL settlements
continue to use daily prices with a 60-minute cache for the open day.

Saved RUNE fees
remain usable while USD valuation is pending. `unpriced_events`,
`unpriced_fee_rune`, and `priced_fee_usd` describe each aggregate;
`liquidity_fee_usd` is null when positive fees lack prices. Corresponding global
metadata carries `unpricedEventCount`, `unpricedFeeRune`, and
`pricedLiquidityFeeUsd`. Unpriced fees are distinct from verified zero fees and
missing action history. Inspect the job's `stats_json.pricing` even when its
overall status is success.
See [pricing recovery deployment](deployment.md#app-layer-generated-fee-pricing-recovery).

## Local / Server Runtime Env

Start from `backend/.env.example` and set at least:

```bash
PORT=8787
DATABASE_URL=postgresql://boonetools:...@127.0.0.1:5433/boonetools
PUBLIC_API_KEY= # optional legacy client token, not a secret
BOONETOOLS_PROVIDER_CLIENT_ID=BooneTools
PROVIDER_COOLDOWN_ENABLED=true
PROVIDER_FAILURE_COOLDOWN_SECONDS=60
PROVIDER_RATE_LIMIT_COOLDOWN_SECONDS=3600
THORNODE_PRIMARY_URL=https://gateway.liquify.com/chain/thorchain_api
THORNODE_FALLBACK_URL=https://public-thornode.nativeswap.io
THORNODE_URLS=
BIFROST_SCANNER_INFO_URL=https://vanaheimex.com/api/nodesInfo
BIFROST_SCANNER_INFO_TIMEOUT_MS=8000
BINANCE_API_BASE_URL=https://data-api.binance.vision
BINANCE_API_BASE_URLS=https://data-api.binance.vision
POOL_DISLOCATION_BACKFILL_REQUEST_DELAY_MS=100
POOL_DISLOCATION_BACKFILL_BATCH_BUCKETS=12
POOL_DISLOCATION_BACKFILL_RETRY_ATTEMPTS=8
POOL_DISLOCATION_BACKFILL_RETRY_BASE_DELAY_MS=1000
POOL_DISLOCATION_BACKFILL_RETRY_MAX_DELAY_MS=60000
POOL_DISLOCATION_THORNODE_URLS=
POOL_DISLOCATION_SNAPSHOT_RETRY_ATTEMPTS=3
POOL_DISLOCATION_SNAPSHOT_RETRY_BASE_DELAY_MS=1000
POOL_DISLOCATION_CORE_FALLBACK_MAX_AGE_SECONDS=180
POOL_DISLOCATION_TRADING_FALLBACK_MAX_AGE_SECONDS=900
POOL_DISLOCATION_REPAIR_LOOKBACK_HOURS=168
POOL_DISLOCATION_REPAIR_MAX_BUCKETS=24
POOL_DISLOCATION_REPAIR_RETRY_ATTEMPTS=4
POOL_DISLOCATION_REPAIR_RETRY_BASE_DELAY_MS=500
POOL_DISLOCATION_REPAIR_RETRY_MAX_DELAY_MS=10000
MIDGARD_URL=https://gateway.liquify.com/chain/thorchain_midgard/v2
MIDGARD_URLS=
RPC_REST_URL=https://gateway.liquify.com/chain/thorchain_rpc
RPC_FALLBACK_REST_URL=https://public-thorchain-rpc.nativeswap.io
RPC_REST_URLS=
RPC_WS_URL=wss://gateway.liquify.com/chain/thorchain_rpc/websocket
POOL_ANALYSIS_WS_ROLLUPS_ENABLED=true
POOL_ANALYSIS_SWAP_REPAIR_MAX_BLOCKS=300
POOL_ANALYSIS_SWAP_REPAIR_BUDGET_MS=30000
POOL_ANALYSIS_SWAP_BLOCK_RETENTION_DAYS=45
POOL_ANALYSIS_SWAP_PRICE_MAX_AGE_MS=300000
FINANCIALS_WS_INTRADAY_ENABLED=true
FINANCIALS_WS_SWAP_PRICING_ENABLED=true
RAPID_SWAPS_WS_INGESTION_ENABLED=true
STABLE_SWAP_BACKFILL_ENABLED=false
NODEOP_SCHEDULER_ENABLED=false
RAPID_SWAPS_CANONICAL_SCAN_INTERVAL_SECONDS=900
RAPID_SWAPS_NORMAL_HEAD_PAGES=4
RAPID_SWAPS_LAGGING_HEAD_PAGES=2
RAPID_SWAPS_CATCHUP_PAGES=2
RAPID_SWAPS_RATE_LIMIT_COOLDOWN_SECONDS=3600
APP_LAYER_LIVE_STATE_TTL_SECONDS=120
APP_LAYER_STATIC_STATE_TTL_SECONDS=900
APP_LAYER_ROUTE_CONCURRENCY=4
WASM_ARB_ECONOMICS_ORACLE_START_HEIGHT=27164000
WASM_ARB_ECONOMICS_ORACLE_STRIDE_BLOCKS=30
WASM_ARB_ECONOMICS_ORACLE_SAMPLES_PER_RUN=40
```

`THORNODE_URLS`, `RPC_REST_URLS`, `MIDGARD_URLS`, and `BINANCE_API_BASE_URLS` are optional
comma-separated ordered lists.
Use them to put a dedicated node or paid provider ahead of the public defaults
without changing application code. The older primary/fallback variables remain
the defaults when the list variables are empty.

Financials and Protocol Comparison use service-relative Midgard routes resolved by
`backend/src/lib/provider-services.js`; Rapid receives the same resolved backend
list. Empty `RUJIRA_BASE_FEES_MIDGARD_URLS` and `RUJIRA_RESERVE_PAYMENTS_MIDGARD_URLS`
inherit `MIDGARD_URLS`, while explicit overrides remain authoritative. Public
defaults live in shared catalogs, never in collectors. Browser/Vite adapters do not
read server credentials. CI enforces these boundaries; see
[provider development guidance](development-workflow.md#provider-boundaries).

TC Fee's CMC and DeFiLlama acquisition uses the common backend transport with a
30-second deadline, parsed Retry-After, `tc-fee-external` ordinary-failure scope,
durable quota cooldowns and endpoint-family attempt metrics. Provider failure
messages redact echoed API-key/authorization headers. Payload parsers and collection
cadences are unchanged; an unavailable DEX source remains an explicit partial result.

Supported current THORNode and retained HTTP RPC reads are distributed across
Liquify and NativeSwap, with immediate failover and per-provider cooldowns. Explicit
lists replace the defaults, so existing single-Liquify lists must be updated
deliberately during rollout. NativeSwap is not a Midgard or full-history archive
replacement. The WebSocket list remains unchanged; see the
[NativeSwap rollout checks](deployment.md#nativeswap-http-fallback).

`THORCHAIN_PROVIDER_CONCURRENCY` defaults to 6 active requests per gateway per
process. Public Liquify API/RPC share that ceiling; dedicated credentials have
a separate lane. SQL cooldowns remain cross-process; the queue is not a global
quota. `THORCHAIN_PROVIDER_BALANCING_ENABLED=false` restores backend ordered
selection and serial batch windows. Historical REST and source-pinned snapshots
retain ordered selection; NativeSwap RPC retention is rechecked every minute.
Midgard history budgets, WebSocket limits, and per-run collector bounds are unchanged.

`BIFROST_SCANNER_INFO_URL` supplies the compact five-minute scanner-health
snapshot used by the status page's `Avg Blocks Behind Tip` column. The default
is the same aggregate that backs `thorchain.net/nodes`. BooneTools retains only
the node address and per-chain scanner height, lag, and health fields. A failed
refresh reuses the last good scanner snapshot and surfaces a scoped warning;
it does not mark otherwise healthy THORNode state stale.

Authenticated Liquify Portal URLs belong only in the server-owned
`backend.env`; never commit their embedded API keys. A dedicated
`https://gateway.liquify.com/api=...` route has a redacted, independent
provider-cooldown scope, so a public gateway 429 cannot disable that endpoint.
Keep `RPC_WS_URL` on the public WebSocket route unless the Portal explicitly
supplies and verifies a dedicated WebSocket URL.

Cooldown errors are not themselves new upstream requests. Ordinary HTTP 5xx
and transport failures normally pause their service lane for 60 seconds;
rate-limit/breach failures default to one hour. Parsed `Retry-After` seconds or HTTP dates
are a lower bound for either duration. Inspect `last_status`, `last_failed_at`,
`blocked_until`, and the redacted failure reason before attributing cooldowns
to quota exhaustion. Heights or hashes containing `429` are not HTTP status
evidence. See the [September 2 investigation](../knowledge/liquify-cooldowns-2026-09-02.md)
for observed failures and remaining request budgets.

The shared Midgard client isolates ordinary failures by endpoint family:
`actions`, `midgard-health`, `midgard-churns`, `midgard-network`,
`midgard-bonds`, and `midgard-history-{swaps,depths,earnings}`. All assets,
addresses, and query variants within a family share its cooldown; unknown
routes retain the unscoped service lane. Both process-local and durable
breakers use these scopes. A `/network`, `/churns`, or actions timeout/HTTP 5xx therefore
does not suppress Pool Analysis health/history. HTTP 429 and `Retry-After`
responses still use the unchanged shared gateway cooldown. Endpoint isolation
does not bypass failures from Pool Analysis's own endpoints, alter admission
budgets, or increase its historical catch-up allowance.

All Midgard `/health` watermark consumers (Burn Tracker, Rujira RUNE Prices,
Rujira Base Fees, Pool Analysis, Financials, Protocol Fee Comparison,
Dynamic-Fee Affiliate, and Bond History) share a 5-minute UTC-boundary Postgres
watermark in `source_observations` (`namespace: 'midgard-health:v1'`, keyed per
provider base, always admitted under `midgardBudgetClass: 'live'`, with a
30-second retry floor and `minWatermarkMs` bypass when a caller needs a newer
aggregation boundary).

WS-first feature flags in `backend/.env.example`:
- `POOL_ANALYSIS_WS_ROLLUPS_ENABLED`, `FINANCIALS_WS_INTRADAY_ENABLED`,
  `FINANCIALS_WS_SWAP_PRICING_ENABLED`, and `RAPID_SWAPS_WS_INGESTION_ENABLED`
  default to `true` when `NODE_ENV=production` (and `false` in non-production
  environments). Set any flag to `false` in `/opt/boonetools-backend/config/backend.env`
  to roll back that lane cleanly to Midgard without a code deploy.
- `POOL_ANALYSIS_SWAP_REPAIR_MAX_BLOCKS` (default `300`),
  `POOL_ANALYSIS_SWAP_REPAIR_BUDGET_MS` (default `30000`),
  `POOL_ANALYSIS_SWAP_BLOCK_RETENTION_DAYS` (default `45`), and
  `POOL_ANALYSIS_SWAP_PRICE_MAX_AGE_MS` (default `300000`) tune Pool Analysis's
  bounded RPC gap repair, block-swap retention, and listener price freshness.
- `STABLE_SWAP_BACKFILL_ENABLED` and `NODEOP_SCHEDULER_ENABLED` default to
  `false` across all environments; enable explicitly only for deliberate
  backfill or legacy NodeOp maintenance runs.

`POOL_DISLOCATION_THORNODE_URLS` is an independent ordered list for this
sampler and its historical repair; an empty list uses Liquify then NativeSwap.
Verify both providers from the production host before rollout. The
sampler retries transient pool failures inside the same exact five-minute
bucket, then may use the independently persisted `thornode-core:v1` pool field
for up to three minutes. Those degraded rows retain
`pool_price_method=thornode-core-snapshot` and are automatically replaced by
same-block historical reconstruction. Oracle and Binance requests use the
same bounded retry policy and bypass a stale shared provider cooldown after
their first transient failure. Recent last-known inbound-address state remains
usable for up to fifteen minutes, so a brief provider outage cannot re-expose
pools on halted chains; older or missing state still fails open. The repair
timer scans the trailing seven days every fifteen minutes and processes at
most 24 missing, degraded, or source-wide incomplete buckets per run. A reconstructed source that is
genuinely absent at its exact block or market interval is labelled
`thornode-oracle-unavailable` or `kline-close-unavailable`, so the repair is
idempotent without hiding the null reference. A source value that exists but
falls outside the 30-second alignment contract uses the corresponding
`*-unaligned` method instead and remains null in the dislocation series.

Rapid Swaps runs WS-first in production (`RAPID_SWAPS_WS_INGESTION_ENABLED=true`):
the chain-stream listener ingests finalized `finalize_block_events` swaps
directly into Postgres (`raw_action.source = 'ws'`) with conditional
`/thorchain/tx` lookups only for failed/limit/reconnected swaps and bounded RPC
gap replay. When the WS listener heartbeat reports healthy
`ws_mode: 'finalize_block_events'`, `boonetools-rapid-swaps-scheduler.timer`
skips Midgard `/actions` completely, refreshes status from `thornode-core:v1`
and WS state, repairs small gaps (`<= 150` blocks) via RPC, and prunes old
candidates; if WS is unhealthy or disabled, it falls back cleanly to the Midgard
canonical scan plan (preserving unlinked catch-up gaps and `429` cooldowns in
`rapid_swap_sync_state`). `boonetools-rapid-swaps-market-history.timer` runs
hourly at `OnCalendar=*:02:00` (`AccuracySec=30s`, `Persistent=true`), reading
`swapCount` from fresh Financials read models first (zero Midgard calls) with
boundary-gated Midgard fallback.

The server env also carries the dedicated Postgres container settings:

```bash
BOONETOOLS_DB_CONTAINER=boonetools-postgres
BOONETOOLS_DB_NAME=boonetools
BOONETOOLS_DB_USER=boonetools
BOONETOOLS_DB_PASSWORD=...
```

Production configuration is server-owned at
`/opt/boonetools-backend/config/backend.env`, with mode `0640` and ownership
`root:deploy`. Deploys never place secrets in SSH arguments or copy a local
`.env` over that file.

The protocol comparison payload also includes derived daily rows through the
same verified cutoff as its monthly series. This is an additive read-model
field, with no schema migration or new provider calls. After deploying it,
the next scheduled publication enables daily/weekly chart views; a cache-only
`runProtocolFeeComparison({ rebuildOnly: true })` may publish existing saved
observations immediately without starting historical acquisition.

## Deploy

```bash
npm run boonetools:deploy:backend -- <commit-sha>
```

That script:

1. Requires an explicit commit on production main with a successful GitHub Actions `verify` check, independently of local branch/dirty state
2. Creates and checksums an immutable commit artifact
3. Acquires the server-wide BooneTools deployment lock
4. Stages code and production dependencies under `/opt/boonetools-backend/releases/<commit>`
5. Computes affected persistent services and endpoint checks from the old/new source; schema/package/unit changes select coordinated activation
6. Coordinates services and applies new backward-compatible migrations only when required, then atomically switches `/opt/boonetools-backend/current`
7. Restarts affected active persistent services and checks local API health, affected public read models, and resumed timers/services; scheduled acquisition continues normally without blanket priming

If any post-switch gate fails, the deploy atomically restores the previous
release, restores affected service state (and its manifest when changed), and
verifies API and relevant public-route health. At least three immutable releases
are retained, plus any release still used by a running process. Disabled timers
and inactive backfills are not started. Cached staleness is warned about, not
treated as an application activation failure. Full performance/freshness checks
remain an explicit `npm run perf:smoke` diagnostic. See
[deployment workflow](./deployment.md) for source selection and recovery.
Migrations must use expand/contract compatibility because schema changes are
forward-only during application rollback.

Cached Bond History requests enqueue one refresh per address and scope in
`bond_history_refresh_queue`. `boonetools-bond-history-refresh.timer` drains
that queue every minute. Normal request handlers never perform historical
provider scans, including on cold misses: public HTTP `?refresh=sync` is
rejected with `403` (reserved for the internal worker), non-bonded
`scope=current` addresses return `404` directly against `thornode-core:v1`
(`core.nodes`) with zero queue or Midgard work, cold unknown `scope=historical`
enqueues are globally rate-limited (`<= 30/hr`, returning `429`), and valid
cold misses return `202` until the worker materializes a cache row. The frontend
polls `refresh=status`, which reads the cache without re-enqueueing work or
disturbing retry backoff. The worker reuses `thornode-core:v1` `churns` before
falling back to Midgard `/churns`, uses a 24-hour event-sync TTL with early
invalidation on newer churns, and caps each churn backfill pass at 20 churns.

Bond History historical node and network acquisition uses RPC `abci_query`
with an exact response-height check. REST may return current state despite a
historical height parameter. Verified observations and verified empty-churn
proofs use separate v2 cache namespaces; older unverified raw observations
are not reused. Existing materialized history is preserved. The repair script
uses the same verified acquisition path; archive failures leave gaps to retry
rather than recording current state as historical data. A deployment does not
trigger a full historical rebuild or certify every existing row.

Relative maintenance timers use `OnActiveSec` for their initial activation so
restarting them on a long-running host always produces a next trigger;
`OnBootSec` must not be used for deploy-restarted timers. Source-boundary-aligned
timers such as Pool Analysis instead use `OnCalendar` without an additional
relative startup trigger, retaining their wall-clock alignment across restarts.

Scheduled jobs write one bounded JSON completion or failure record to the
journal. Job return payloads can contain whole provider snapshots and must not
be printed: the journal is duplicated into host syslog, so pretty-printing a
15-second job result can exhaust the server filesystem.

Completion/failure records include bounded acquisition counters from the
common backend transport and shared observation cache. Outbound attempts,
HTTP success/failure, cooldown skips, cache hits, and coalesced requests are
separate; endpoint families omit credentials and request identities. The API
emits the same aggregate every five minutes when there is activity. These
counters do not measure unrelated direct external/browser transports.

Migrations 061–064 add the raw observation store, verified Burn/Bond progress,
independent App Layer event coverage, and queued visitor/affiliate state.
Historical completion is source-specific and never inferred from TTL expiry.
For repeatable SQL and concurrency checks, apply the migrations to a disposable
database named `acquisition_test*` or `boonetools_acquisition_test*`, then run
`ACQUISITION_TEST_DATABASE_URL=... node backend/scripts/check-acquisition-integration.mjs`.
The script rejects production database names and blocks provider fetches.

Migration 065 indexes only unpriced non-Dune Base Fee events. Pricing exits
before acquisition or event updates when no included event needs a price; late
events reuse the matching cached UTC week, and existing nonzero valuations stay
unchanged. Updates include unpriced excluded events only within those needed
weeks and use indexed UTC time ranges. Run the focused SQL regression with
`ACQUISITION_TEST_DATABASE_URL=... node --test backend/tests/base-fee-price-bounds.test.js`.

Migration `026_event_provenance.sql` gives Rapid Swaps, node votes, and Rujira
Reserve payments a unique canonical identity plus per-provider observation
history. Canonical upserts enforce source precedence and monotonic first/last
seen timestamps atomically in Postgres.

Node Votes reads Mimir vote history from RPC `tx_search`, falling back to
Cosmos REST, and records verified scan coverage. Upgrade/protocol discovery tracks its own actual RPC
scan range, including empty scans, and preserves any older retention gap.
RPC status and transaction pages stay on the same provider; a newer local
head cannot prove an archive's coverage. Exact timestamps are shared, and
display-window dates no longer trigger repeated six-month height bisections.

Migration `027_api_read_models.sql` adds the shared `api_read_models` snapshot
store and bounded publisher-run history. Migration
`028_analytics_read_paths.sql` adds the ordered/cursor indexes used by compact
summary and drill-down routes. The additive public routes are
`/status-live`, `/status-in-flight`, `/status-dashboard`, `/treasury-snapshot`, `/node-votes-summary`,
`/rapid-swaps-summary`, `/pol-tvl`, `/pol-tracker`, `/burn-tracker`, `/pool-analysis`, and
`/pool-analysis-series`; the established Node/Rapid routes remain compatibility
surfaces during frontend rollout but never contact providers on a GET.

`boonetools-thornode-core-snapshot.timer` publishes the canonical mixed-cadence
provider snapshot every 15 seconds. `boonetools-status-live.timer` is now a
database-only projection of that core model. `GET /functions/v1/status-in-flight`
serves the shared `status-in-flight:v1` read model for the `/status` In-flight
tab (streaming swaps, standing limit swaps, scheduled/immediate outbounds, TSS
blame, and trade asset balances): `boonetools-vote-live-worker.service` listens
on `boonetools_chain_head` and `boonetools_work_wake`, reuses `thornode-core:v1`
for pools/mimir/inbound/network, fetches only the 7 volatile queue endpoints
once per finalized block while at least one viewer is active (zero upstream
calls when idle), publishes to `api_read_models`, and pushes `model_ready` over
`/functions/v1/chain-events?v=2`. Across BooneTools, this backend-cached
per-block + SSE `model_ready` pattern is the sitewide standard for shared live
views rather than browser-side polling of THORNode or Midgard. The Status
frontend consumes `/status-live` and `/status-in-flight` via SSE `model_ready`
hints while visible and merges them with the one-minute dashboard snapshot,
without repeating current-network provider requests.

Migration `030_thornode_efficiency.sql` adds shared provider circuit-breaker
state and persistent stuck-transaction lookup reuse. Production providers
should still be independently operated; configure a dedicated THORNode/RPC in
the server-owned environment when available. The shared cooldown prevents an
unreachable configured fallback from being retried by every oneshot process.

Migration `033_pool_dislocation_provenance.sql` records whether each exact
five-minute Pool Dislocation point came from the live sampler or historical
reconstruction and records each price method. After deploying that migration,
an operator can fill the seven days preceding the first scheduled point with:

```bash
systemctl start --no-block boonetools-pool-dislocation-backfill.service
journalctl -fu boonetools-pool-dislocation-backfill.service
```

The resumable service reads pool and oracle state at the same historical
THORChain block. Its Binance leg uses the matching five-minute kline close,
because the public Spot archive has no historical best-bid/best-ask stream.
It writes in bounded transactions, preserves complete live rows at conflicting
timestamps, verifies every planned bucket, and refreshes the public read model.
Historical reconstruction can replace a scheduled row lacking a block height
or its persisted market snapshot only when the incoming reconstruction has a
positive height and a matching stored snapshot. All prices and source metadata
are replaced together; this lets the repair planner stop selecting the completed
bucket. Existing missing-price and core-fallback repair rules also apply.
The one-time backfill has no timer and does not run automatically during future
deploys; `boonetools-pool-dislocation-repair.timer` separately repairs recent gaps
every fifteen minutes.

Block lookup shares exact-height timestamps with other acquisition jobs and
persists each completed timestamp-to-height proof in `source_observations`.
A proof requires adjacent heights with `block_time <= target < next_block_time`.
Completed proofs survive later archive pruning/outages and need no new RPC
status or block calls. Successful candidates and proofs survive a later lookup
failure. Cold searches use interpolation, switching to bisection after two
probes fail to halve the range, so uneven block times cannot cause a long
one-height-at-a-time scan. Existing provider cooldowns remain enforced.

Migrations `046_pol_tracker.sql`, `047_pol_tracker_pool_breakdown.sql`, and
`056_pol_tvl_system_income_pol.sql` add daily and per-pool POL Tracker history,
including the legacy Reserve module's gross value and the separate System
Income-funded `pol_reserve` module position in each pool.
The `boonetools-pol-tracker.timer` samples the latest completed UTC day at
00:10 UTC and republishes `/pol-tvl`. Configure `POL_TRACKER_THORNODE_URLS`
with a historical-height THORNode endpoint and `POL_TRACKER_RPC_URLS` with an
archive RPC before starting the one-time February 2025 backfill:

```bash
systemctl start --no-block boonetools-pol-tracker-backfill.service
journalctl -fu boonetools-pol-tracker-backfill.service
```

The backfill is resumable by date and never interpolates a failed lane. Savers
and RUNEPool provider/Reserve ownership shares are excluded from the public
model. Provider-owned RUNEPool value remains a private database reconciliation
field. The gross legacy Reserve POL total comes from `runepool.pol.value`; its
per-pool rows apply THORNode's rounded safe-share calculation to Reserve-module
LP units and RUNE depth, double the share, and must reconcile to that total.
The System Income POL lane resolves the `pol_reserve` module and deposited-pool
LPs at the same historical anchor and values both sides using same-height pool
depth and RUNE/TOR price. It remains a distinct chart value to prevent the two
forms of POL from being conflated.
The public handler supplements that daily history with
`current.system_income_pol` from the cached `system-income-pol:v1` model. Its
headline USD value is rebuilt as the sum of the reconciled RUNE-leg and
asset-leg USD values; the historical chart remains completed-day and
same-height.

Scheduled and default backfill runs use `POL_TRACKER_HEAD_LAG_DAYS=0`, so the
target is the latest completed UTC day. Raise the value only when a configured
archive provider consistently trails day-end state; an explicit backfill end
date still overrides the lag. If the current scheduled target cannot be
resolved, the job first republishes the last-good model with an explicit
missing day, then exits unsuccessfully so systemd retries it every 15 minutes.
`/pol-tvl` compares its latest source day with that target, so republishing
old rows cannot reset the dashboard to healthy; `target_end_date`, coverage,
warnings, and `stale` expose the gap until the target day succeeds.

Migration `097_rune_supply.sql` adds `public.rune_supply_daily` for same-height
UTC day-end RUNE supply composition (bonded, pooled, reserve, verified CEX
wallets, liquid Treasury, and other wallets), reusing the completed day-end
block anchors already persisted in `pol_tracker_daily` so no RPC binary search
or Midgard queries are needed. `boonetools-supply.timer` runs hourly at `:20`
UTC (`supply-scheduler`) to seal any newly completed UTC day after
`boonetools-pol-tracker.timer` (`00:10` UTC) and publish `rune-supply:v2`.
Active `/supply` viewers emit throttled `rune_supply_watch` work wakes handled
by `boonetools-vote-live-worker` (at most once every 5 minutes), reusing
`thornode-core:v1`, `treasury-snapshot:v1`, and `system-income-burn:v1` from
Postgres and pushing updates via SSE `model_ready`.

Migrations `054_system_income_pol.sql` through
`058_system_income_pol_fee_apr.sql` add the block-live System Income POL
ledger, daily and per-pool rollups, current positions, ownership samples, and
sync state. The latter enriches finalized reward events with the exact total
system-income denominator and persists the shared core RUNE/USD price for the
headline and position USD values. `boonetools-system-income-pol.timer` repairs missing block results
from the activation height and publishes `system-income-pol:v1` every two
minutes. The chain listener writes live reward/deployment events continuously;
the scheduler reconciles the `pol_reserve` module balance and deposited-pool LP
positions against `thornode-core:v1`, then derives ownership-weighted fee
estimates from durable hourly block fees. Reconciled position-value samples
form the capital-hours denominator for the non-compounding 24-hour, 7-day, and
30-day estimated fee APR windows; older hours are explicitly seeded until they
age out. `/pol-tracker` remains provider-free and adds committed block events
newer than its model watermark.

The deposit chart's historical USD series reuses the same-day price in
`system_income_burn_daily` through a database-only left join. Midgard's price
is an end-of-interval reference (day-end for completed days), not an average.
Schema v5 exposes `rune_price_usd`, price source/timestamps, and provisional
status on each day. The browser sums each historically priced day's deposits
for the cumulative USD line before range selection; missing prices remain
unavailable, and current headline valuations retain the live core price.

Optional controls are `SYSTEM_INCOME_POL_ACTIVATION_HEIGHT`,
`SYSTEM_INCOME_POL_REPAIR_BLOCKS_PER_RUN`,
`SYSTEM_INCOME_POL_REPAIR_CONCURRENCY`, `SYSTEM_INCOME_POL_LP_CONCURRENCY`, and
`SYSTEM_INCOME_POL_TIMEOUT_MS`. The normal timer publishes the model; repair
is resumable and idempotent. Deployment does not force historical acquisition.

Migration `049_system_income_burn_tracker.sql` adds route-specific daily RUNE
burn history and resumable sync state. `boonetools-burn-tracker.timer` refreshes
the current UTC partial day and public read model every five minutes.
Migration `062_historical_acquisition.sql` records independently verified
completed days and bounds gap repair to one historical request per run.
All-time reconciliation remains live during bootstrap; after the closed-day
baseline is complete, the independent all-time audit runs daily. Migration
`050_system_income_burn_blocks.sql` adds the exact `rewards.income_burn` amount
to live block headers, and expand-only migration
`083_burn_rujira_ws_tracking.sql` adds `chain_block_headers_height_burn_idx`
plus `system_income_pol_blocks.income_burn_e8` (and its index) so both WS
ingestion and existing SIPOL RPC `/block_results` repair persist durable `>48h`
burn coverage with zero extra RPCs while distinguishing observed `'0'` from
unobserved `null`. In steady state, `boonetools-burn-tracker.timer` computes
today's partial UTC burn from contiguous observed blocks and `thornode-core:v1`
`rune_price_in_tor` with zero Midgard calls, failing closed automatically to
Midgard `/history/earnings` on any block gap, stale tip, or missing price while
preserving UTC midnight sealing (via shared `midgard-health:v1`) and daily
`all_time_burn_e8` reconciliation. `/burn-tracker` anchors its live overlay
strictly by `height > through_height`, and the browser applies every
`/chain-events` height once. It reuses Mimir, constants, and bank supply
from the core snapshot. To force a complete rebuild from the first route day:

```bash
systemctl start --no-block boonetools-burn-tracker-backfill.service
journalctl -fu boonetools-burn-tracker-backfill.service
```

Optional configuration is `BURN_TRACKER_START_DATE` (default `2024-09-26`),
`BURN_TRACKER_RECENT_LOOKBACK_DAYS` (default `7`), and
`BURN_TRACKER_REQUEST_DELAY_MS` (default `250`),
`BURN_TRACKER_HISTORY_REQUEST_LIMIT` (default `1`), and
`BURN_TRACKER_RECONCILE_INTERVAL_MS` (default `86400000`). Both jobs use the configured
Liquify `MIDGARD_URLS`; no public request contacts Midgard or THORNode. The
per-block path reuses the existing consolidated Liquify websocket connection.

Migration `051_pool_analysis.sql` adds exact per-pool UTC swap volume,
pool-generated liquidity fees, and per-asset sync state. Migration
`052_pool_analysis_fee_scope.sql` removes the legacy downstream-earnings
column, discards rows that contain no swap measures, and normalizes retained
rows to swap-history provenance.
`boonetools-pool-analysis.timer` refreshes today's swap totals at `:02`, `:17`,
`:32`, and `:47` UTC, two minutes after each quarter-hour with 30-second timer
accuracy. This retains four scheduled runs per hour while allowing ordinary
Midgard aggregation lag and job runtime before the previous source window
crosses its unchanged twenty-minute freshness limit. Calendar alignment survives
timer restarts; `Persistent=true` catches up one missed calendar activation after
downtime, with no separate startup request. Slow or failed upstream acquisition
can still leave data stale. See [rollout checks](deployment.md#pool-analysis-refresh-alignment).
Within a run, the same-provider health gate can make up to three attempts with
at most 120 seconds of total waiting. Transient HTTP/transport failures wait
the configured ordinary-failure cooldown; an active service breaker waits until
its recorded expiry. Gateway cooldowns, HTTP 429, Retry-After responses, budget
deferrals, invalid/out-of-sync health, and waits beyond that bound yield without
retrying. Cancellation stops recovery. A recovered watermark across UTC midnight
advances the run's calendar before acquiring live prefixes and selecting newly
closed history. This adds no healthy-run requests and does not retry the entire
pool sweep or relax source freshness.
The job reuses the shared fresh pool snapshot for today's partial depth and
publishes the compact `/pool-analysis` table model with rolling 24-hour, 7-day,
30-day, 90-day, and 365-day volume and liquidity-fee windows, including coverage
and annualized generated-fee rates. Current price, depth, and balances come from
`thornode-core:v1`; the core snapshot also retains
`/thorchain/oracle/prices` on the pool cadence. The lazy
`/pool-analysis-series?asset=...&range=30d|all` route reads at most 5,000
stored daily rows and never contacts a provider during a public request. Pool
Analysis stops at liquidity-fee generation; subsequent system-income
distribution is outside its data contract.

Migration `066_pool_analysis_intraday_snapshots.sql` preserves cumulative pool
activity at 15-minute UTC boundaries, and expand-only migration
`082_pool_analysis_block_swaps.sql` adds per-block finalized swap tables
(`pool_analysis_swap_blocks`, `pool_analysis_swap_block_pools`) plus
`pool_analysis_intraday_snapshots.source`. `boonetools-pool-analysis.service`
orders `After=boonetools-chain-stream-listener.service`. When
`POOL_ANALYSIS_WS_ROLLUPS_ENABLED=true` (default in production), each 15-minute
run computes current-day prefixes and local rolling tails directly from
contiguous WS block swaps (with bounded RPC batch-of-10 gap repair capped by
`POOL_ANALYSIS_SWAP_REPAIR_MAX_BLOCKS` and `POOL_ANALYSIS_SWAP_REPAIR_BUDGET_MS`,
45-day retention via `POOL_ANALYSIS_SWAP_BLOCK_RETENTION_DAYS`, and a lazy
`midgard-health:v1` gate so steady-state daytime runs make zero Midgard calls).
Rollout is zero-touch from Day 0 to Day 1: any missing block, stale WS head, or
unpopulated pre-082 day fails closed automatically to Midgard without manual
seeding, cross-oracle rolling tails guard USD monotonicity across the source
transition, and sealed prior days run a WS-vs-Midgard parity audit. On the
Midgard fallback path, the collector floors the same-provider aggregation
watermark to the latest quarter-hour and requests the current day's prefix
using `from`/`to` without `interval` or `count`. A repeated cutoff reuses its
durable snapshot. The only automatic historical-prefix exception is one exact
24-hour boundary repair when both adjacent 15-minute snapshots and the completed
starting day prove an isolated missed poll; a cold ledger does not backfill.
The shared health request and bounded historical repair remain centralized,
independent of visitor count.

The intraday ledger stores cumulative RUNE volume, USD volume in cents, and
pool-generated RUNE fees, keyed by pool and bucket end. It is a boundary snapshot,
not an invented interval delta. Completed daily totals supply the middle of a
rolling period; the saved prefix at its start is subtracted locally, and the
current prefix supplies its end. Missing polls are not interpolated. UTC midnight
uses a zero prefix and the independently validated completed prior day.

Snapshots accumulate prospectively. A period retains its completed-UTC-day
metrics until the required starting snapshot and daily history exist, and the UI
identifies whether that pool's selected period is daily or rolling. Rolling
windows end on a quarter-hour and expose their actual timestamps. Failed
refreshes preserve prior observations and mark them stale. No broad historical
snapshot backfill runs automatically. USD fees remain an estimate using each
source piece's mean RUNE price; RUNE amounts and USD-volume cents are stored as
exact integers. Charts retain daily UTC buckets, so their current partial-day
bar differs from a rolling 24-hour table value by the prior-day tail.

Migration `059_pool_analysis_depth.sql` adds an independent
`pool_analysis_depth_daily` ledger of Midgard daily closing asset/RUNE balances
and pool asset USD prices. The same scheduler and backfill collect
`/history/depths/{pool}` in up to 400-day pages. Depth failures preserve the
volume/fee writer and report a separate sync error. The public series joins
both ledgers by UTC day; `depth_usd` in this **series** is two-sided depth,
`2 × assetDepth / 1e8 × assetPriceUSD`, equivalent to twice RUNE depth valued
at the same closing pool-implied RUNE price. It is pool-accounted liquidity,
not independently reconciled vault inventory. Missing depth or price is null;
the in-progress UTC day is explicitly partial.

Migration `060_pool_analysis_completion.sql` adds independent swaps/depth
completion markers. A closed day is marked complete only after a successful
same-provider history fetch with valid UTC boundaries and required values,
preceded by `/health` reporting a healthy aggregation watermark at or beyond
that day end. Completed days are skipped on subsequent timer runs; a sparse
gap never causes already completed days between gaps to be re-requested.
Today remains partial. Fresh core depth uses the pool response's own
`asset_tor_price`, balances, and field timestamp without another provider call.

Historical catch-up follows live work and is capped at 20 history requests per
run, plus the same shared health request used to establish the rolling cutoff. It prioritizes
newly closed days and rotates retry candidates so unavailable gaps cannot
monopolize the allowance. Missing days remain tracked across outages. Legacy
rows begin without completion markers and are validated once in small batches;
they are not all fetched during deployment. There is no periodic broad
reconciliation. The explicit backfill job remains available when an operator
needs to repair even previously completed data. Monitor completion counts,
pending work, provider watermark errors, and per-run request statistics while
the initial validation finishes.

The chart's Depth / Cumulative fees toggle changes only the green USD line,
axis, and tooltip, preserving daily volume/fee bars, the range, and custom
zoom. Cumulative fees remains the default. Deploy the additive backend change,
run the existing backfill to seed historical depth, then deploy the frontend.
The route remains provider-free and reports `coverage.depth_missing_days`.

The table displays total two-sided liquidity from `total_depth_usd` and uses
that same total as the Volume/Depth and Fees/Depth denominator. Fees/Depth is
the selected period's generated liquidity fees divided by current total depth;
Est. APR annualizes that generated-fee rate. The compatibility field `depth_usd`
remains the one-sided RUNE-depth valuation.

Run the one-time all-pool historical fill separately from deployment:

```bash
systemctl start --no-block boonetools-pool-analysis-backfill.service
journalctl -fu boonetools-pool-analysis-backfill.service
```

The fill is advisory-locked against the scheduled writer, paginates Liquify
Midgard's 100-interval per-pool swap-history limit, writes bounded batches, and
can be safely started again. Missing provider days remain visible gaps; they
are never interpolated or treated as zero. Optional settings are
`POOL_ANALYSIS_START_DATE` (default `2021-04-01`),
`POOL_ANALYSIS_RECENT_LOOKBACK_DAYS` (default `35`, used only to seed the durable
missing-day tracking boundary),
`POOL_ANALYSIS_REQUEST_DELAY_MS` (default `100`),
`POOL_ANALYSIS_MAX_PAGES` (default `30` for standalone history fetches),
`POOL_ANALYSIS_CONCURRENCY` (default `2`),
`POOL_ANALYSIS_HISTORY_REQUEST_LIMIT` (default `20` per scheduled run), and
`POOL_ANALYSIS_CORE_MAX_AGE_MS` (default `300000`). Routine history requests
use one page per contiguous pending range, with at most 100 swap days or 400
depth days and explicit UTC bounds. The explicit full backfill bypasses the
routine request budget and may replace completed rows only with another
validated complete observation.

Migration `042_pool_dislocation_binance_usdt_to_usd.sql` corrects the Pool
Dislocation Binance unit contract. Binance spot markets provide `XUSDT`, so
the writer and historical repair multiply each raw quote by the same-snapshot
THORChain Oracle `USDT/USD` rate before storing it in the `*_usd` columns. The
migration first preserves the original provider values and conversion evidence
in `pool_dislocation_binance_usdt_archive`; missing or source-unaligned rates
produce null USD fields rather than mislabeled values. Deploy the corrected
writer before this forward data migration so the previous release remains a
safe rollback target.

Migrations `035_wasm_arb_economics.sql`,
`036_wasm_arb_economics_accounting.sql`,
`037_wasm_arb_monitoring_series.sql`, and
`040_wasm_post_change_boundary.sql` own the Wasm dashboard. Migration 036
adds FIN market metadata, spread interventions, and same-height oracle samples;
it clears only derived action/block/fee caches and invalidates prior dashboard
snapshots so the corrected v2 accounting cannot mix old and new data. Migration
037 invalidates the intervention-comparison snapshot before publishing the
bounded v3 monitoring contract. Migration 040 aligns storage, queueing, and
coverage with the post-change-only contract.

Wasm provider hardening is metadata-only and requires no migration. The three
scheduled lanes use `wasm-activity-head`, `wasm-fees-head`, and
`wasm-oracle-head` for ordinary THORNode head failures; the combined manual job
uses `wasm-combined-head`. Actual 429/`Retry-After` responses still open the
provider-wide breaker. Same-height pool snapshots with an empty Oracle payload
are evicted and retried three times, then—only when the following height has
valid sources—recorded in `oracle:backfill` `stats_json.gaps` and skipped
without interpolation. The public read model
reports both cursor completion and gap-free Oracle coverage. Deterministic
Midgard missing-depth-pool 400s are stored in `api_response_cache` for 24 hours
under `wasm-arb:missing-price-pool:*`; expiration safely re-probes for newly
available pools.

`boonetools-chain-stream-listener.service` is the single persistent THORChain
websocket process. On every accepted `NewBlock` payload it:
- stores the block header and explicit observed `'0'` vs unobserved `null`
  `rewards.income_burn` (persisted to both `chain_block_headers` and
  `system_income_pol_blocks`, migration `083`),
- persists finalized per-block pool swaps (`pool_analysis_swap_blocks` and
  `pool_analysis_swap_block_pools`, migration `082`) priced from cached
  `thornode-core:v1` `rune_price_in_tor` (`POOL_ANALYSIS_SWAP_PRICE_MAX_AGE_MS`),
- parses Rujira Reserve settlements and transactionally records Rujira
  generated-base-fee events alongside `ws_verified_height` (resetting WS
  coverage generation on reconnect, migration `083`),
- runs `finalize_block_events` Rapid Swaps ingestion on a dedicated serialized
  queue when `RAPID_SWAPS_WS_INGESTION_ENABLED=true` (default in production),
  reporting `ws_mode: 'finalize_block_events'` in its heartbeat so the
  scheduler skips redundant Midgard polling, and
- records System Income POL rewards/deployments and retains the narrow Node-Vote
  transaction subscription.

Migration `043_chain_block_headers.sql` owns the 48-hour raw header store and
durable stream cursor; migration `050_system_income_burn_blocks.sql` extends
live headers with exact system-income burn amounts. The listener automatically bootstraps approximately 24
hours and repairs retained gaps every five minutes through the configured
Liquify RPC endpoint. The API exposes compact replay at `/block-production`
and relays committed heads at `/chain-events`; the latter uses PostgreSQL
`LISTEN/NOTIFY`, SSE keepalives, and automatic client reconnection.

Migration `044_rujira_fee_share_settlements.sql` extends the App Layer payment
ledger with typed `reserve` and `pol` settlement rows. It preserves the direct
Reserve compatibility series, reparses scheduled blocks from the first split
payout at height `27410412`, and rewinds the cadence cursor so deployments fill
the post-cutover POL branch. The Reserve scheduler's bounded RPC block scan
provides both the Reserve branch and the POL-fund transfers. Lane 01 conservation adds back both destinations.

Migration `045_correct_rujira_pol_fund.sql` corrects the full POL-fund target,
removes any rows associated with the incomplete target from migration 044, and
safely repeats the scheduled scan from height `27410412`.

The host-wide `/etc/caddy/Caddyfile` is owned and deployed independently by Web
Ops because it also serves MemeMap, The AI Guys, webmail, traffic reports, and
Landlord. BooneTools application deploys do not modify or reload Caddy. They
verify every public route after activation and must never install the app-only
`ops/caddy/Caddyfile.boone.tools` over the host-wide file.

## Notes

- GitHub workflow cron is no longer the source of truth for DB-backed jobs.
- Hetzner cron wrappers should remain disabled once the systemd timers are active.
- The listener and schedulers rely on Postgres advisory locks and durable tables.

## Vote-key reference worker

Vote-key descriptions have an optional independent `boonetools-vote-key-references`
timer and migration 079. It uses the operator's authorized ChatGPT subscription,
with credentials outside releases under `/var/lib/boonetools-vote-references/auth`.
Enable only after its OAuth and server inference check. See
[vote-key descriptions](vote-key-reference.md#subscription-backed-updates) for
setup, source provenance, revision storage, usage limits, and recovery. Website
requests serve saved descriptions and never invoke the model.

## Large journal audits

For multi-day provider audits, limit `journalctl` to the relevant units and time
window, and select only needed JSON fields with `--output-fields` before
transferring results. For verbose JSON streams, pipe remote `journalctl` output through `gzip -c`
and decompress locally with `gzip -dc`, retaining the existing `boone-vps` SSH
control socket. Parse locally when `jq` is not installed remotely. Avoid printing raw provider URLs, which may contain
credentials; redact them before sharing diagnostics.
