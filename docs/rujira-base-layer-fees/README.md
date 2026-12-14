# Rujira Base Layer Fee-Share Chart

This standalone artifact tracks observed direct Reserve deposits from the Rujira Base Layer revenue collector. The production dashboard additionally tracks the POL settlement branch introduced on 2026-08-13.

## Mechanism

The Rujira repo uses the generic `rujira-revenue` contract to route collected revenue. Current on-chain collector configs show:

- RUJI Trade and Other Core Apps allocate eligible target-denom distributions 1:1 between the RUJI Swap collector and the Base Layer collector. RUJI Index routes its eligible target denoms to the RUJI Swap collector.
- The Base Layer collector is `thor1txum04wp8ykqudphxy9prtwsd9jpcm2kwdaxctxeeyr6g0r0we9qpfdktr`.
- Through 2026-08-13, that collector sent its distributable RUNE to the THORChain Reserve. Its current targets split RUNE with weight 2 to the TC Reserve and weight 1 to the THORChain POL Fund. The first distribution under that configuration was height `27410412`.
- The RUJI Swap collector changed at the same configuration height: weight 2 to the RUJI staker collector and weight 1 to the Rujira Ecosystem Fund.
- A target address is an allocation for its configured target denoms, not proof that every balance held by a collector is transferable. Non-target inventory needs a configured conversion action or remains stranded.
- The collector contract itself was created at THORChain height `21359953` on 2025-06-02. The currently observed final reserve-deposit events in this artifact start on 2026-04-30, so this should be read as the final Base Layer payment path, not proof of all historical Rujira revenue accrual.

## Data

`scripts/rujira-base-layer-fees.mjs`:

1. Reads the Base Layer collector config from THORNode.
2. Fetches its `wasm-rujira-revenue/run` actions from Midgard.
3. Scans the collector's scheduler cadence through its live `last_executed` height for explicit `reserve` finalize-block events.
4. Aggregates reserve deposits by UTC week.
5. Converts weekly RUNE to USD using Midgard weekly RUNE/USD history.

## Outputs

- `rujira-base-layer-fees.html`: standalone chart and table.
- `rujira-base-layer-fees.svg`: chart image.
- `rujira-base-layer-fees.csv`: weekly source table.
- `rujira-base-layer-fees-events.json`: raw reserve deposit events used.
- `rujira-base-layer-fees-meta.json`: source/config metadata.

## Scope

This static artifact is a dated fallback. It confirms explicit `RESERVE` deposits on the scheduler cadence, but it is not a live API ledger and its weekly price basis may differ from the API's per-event historical pricing. Collector-distribution context is intentionally not a dashboard revenue total: direct distributions and point-in-time balances are separate, non-additive observations.

## 01 app-layer earnings series

The production `/functions/v1/app-layer-base-layer-earnings` endpoint serves
the daily/weekly 01 accrual series. Its accounting boundary contains the current configured Base
Layer share of every routable balance on the path: 50% of RUJI Trade, 50% of
Other Core Apps, and 100% of the Base Layer Collector. Swap and Index are
excluded because their configured targets do not route to the Base Layer.

Each period records newly earned value. Transfers within the boundary and
final Reserve/POL settlement cancel rather than create new earnings. The cumulative
view is an optional rollup of those period rows and overlaps 02; it is never
added to the settlement total.

The dashboard applies the destination split on the accrual date rather than the
later payout date. Lane 01 retains 100% through the 2026-08-12 UTC bucket and
two-thirds beginning with the 2026-08-13 bucket; the remaining one-third is the
POL accrual series. Mixed cutover weeks are aggregated from daily rows.
Observed POL transfers remain a separate settlement ledger, and pre-cutover
inventory paid after the target change is not presented as newly earned POL.

`boonetools-app-layer-live-state.timer` refreshes current balances, route
configs, conversion actions, and prices every five minutes. The same run
recomputes the current UTC day from a persisted midnight balance baseline and
canonical Reserve/POL settlement add-backs, then replaces that day's Postgres row.
The frontend refetches on the same cadence.

`scripts/rujira-base-layer-inflows.mjs` still generates the checked-in
historical bootstrap and frontend outage fallback. Routine runs recompute the
latest three days and retain older verified rows; use
`RUJIRA_INFLOW_FULL_REBUILD=1` only with a full historical archive. The
generator writes `backend/data/rujira-base-layer-inflows.json` and the public
fallback together.

## 03 generated fees: VS deployments

The live parser and scheduled collector share the verified mainnet catalog in
`shared/rujira-contracts.js`. The original VS swap contract remains tracked.
VS v2 added a swap contract and a separate arbitrage contract at block
`28519564`, November 3, 2026 at 18:13:46 UTC. Contract history and CW2 state
confirm swap version 1.4.0 (code 207), and arb version 0.1.0 (initial code 208,
subsequently migrated to 210):

- [VS v2 swap deployment](https://gateway.liquify.com/chain/thorchain_api/cosmwasm/wasm/v1/contract/thor1prh3ue5nd4he254eyg3vq4lxvzed65afp9prv9qvdl2cwfq6xcnqah3aet/history)
- [VS v2 arbitrage deployment](https://gateway.liquify.com/chain/thorchain_api/cosmwasm/wasm/v1/contract/thor1g7cqgq389q738jrwnxhuah0u86t2pwnruvsdq70l7yt6egj6q9jq4kfeqf/history)

Swap fees require matching contract-scoped memo/input evidence. Arb fees require
the matching FIN lot, arb action, native transaction ID and executed input;
failed or ambiguous execution evidence is excluded. Both pool legs are counted
once using the existing canonical swap identities. Direct/RUJI Swap collector
exclusions remain in effect. The VS contracts are execution sources, not
additional revenue collectors or inventory in lane 01.

Each deployment has an independent durable scan cursor. New contracts start at
their deployment block even when the websocket tip is newer. Candidate blocks
previously parsed without v2 support are queued for one reparse. The existing
per-run Midgard allowance is shared across all three sources, with v2 scanned
first; no quota reset or whole-chain scan is needed.

Deploy backend before frontend through the normal guarded release workflow.
There is no migration or new timer. Existing websocket ingestion and scheduled
base-fee jobs load the new parser and resume bounded recovery. Verify
`meta.trackedContracts` on `/functions/v1/app-layer-base-fees`: indexing status,
pending/error blocks, unpriced events and `feesReady` are separate. History is
not ready merely because action paging finished. The dashboard links each
deployment and shows syncing/retry/processing status while recovery continues.
