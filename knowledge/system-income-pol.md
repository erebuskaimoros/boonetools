# System Income POL

`/pol-tracker` tracks the `pol_reserve` module introduced for System Income
POL. It must not read `/thorchain/pol`, the legacy Reserve-module LP position,
or the `pol_tracker_*` tables used by `/pol-tvl`.

## Chart controls

Both daily-fee and deposit chart controls are right-aligned immediately above
the plot, below the summary and shared calendar/legend/rolling toolbar. The
shared terminal currency switch reads RUNE on the left and dollars on the
right, with a sliding indicator and native keyboard activation. Deposits still
default to RUNE and fees to USD. Deposit USD availability, historical prices,
range selection, zoom preservation, and fee-detail dismissal are unchanged.

## Exact flows

### Recipient-pool deposit chart (October 3, 2026)

Deposit bars stack exact recipient-pool flows, with stable per-asset colors and
click-to-hide legend entries. Recipient colors follow the local token logos:
TRX red, USDT teal, XRP light monochrome, and ZEC gold. The summary cards and blue
cumulative line remain all-pool totals; hiding a pool changes only its plotted segment. Hover/tap details
show amounts and percentages of the entire bucket. A native UTC bucket selector
provides the same breakdown and token logos without requiring canvas interaction.

POL deposit stacks are borderless: ECharts draws a colored outline even for a
zero-height bar, which otherwise puts colors from non-recipient pools across
that day's real deposits. The feature sets `barBorderWidth: 0`; other charts
retain the shared one-pixel default. Zeros remain numeric observations and tiny
positive deposits remain proportional segments in all calendar/unit views.

Read-model schema 6 adds `daily[].pool_deposits` (`asset`, `deployed_e8`) from the
existing `system_income_pol_pool_daily` table. No migration, provider query or
new backfill is needed. Historical recipients remain included even if they no
longer have a current LP position. The API tail groups events by UTC day before
overlaying them; browser SSE replay merges the same exact per-pool values once.

Weekly/monthly bars sum daily flows. USD segments use each day's historical
price before aggregation, and the cumulative line retains its full-history
baseline. Missing prices stay gaps; absent or inconsistent attribution is shown
as an explicit gray Unattributed segment, never inferred from current holdings.
The rolling menu offers daily per-pool means, not cumulative averages; overlays
are not stacked. Existing zoom, denomination and range controls are preserved.

- `rewards.pol_reserve_reward` is the exact RUNE transferred into the module.
- Total distributable system income is reconstructed from the same finalized
  `rewards` event by summing bond, pool, development, burn, TCY, marketing,
  and POL allocations. This is the denominator for both headline percentages.
- `pol_reserve_deploy.pool` and `rune_amount` are the canonical deployment
  cash flow.
- The paired internal `add_liquidity` event supplies minted LP units. Its
  zero transaction ID is valid and must not be treated as an external add.
- The protocol runs swaps before the EndBlock POL deployment, so units minted
  at height H begin participating in fees at H+1.

The consolidated chain listener writes these events idempotently to the
durable `system_income_pol_blocks` ledger and to the 48-hour block-header live
overlay. `/chain-events` publishes compact reward and deployment fields for
the browser. An RPC repair cursor scans every height from activation so a
reward-only or missed block remains distinguishable from an observed zero.

Repair reuses complete event headers before requesting `/block_results`.
Incomplete accounting fields still require canonical RPC enrichment. Both
header-page acquisition and ledger repairs persist successful work in bounded
chunks. A failed request stops new work and drains launched requests before
returning, so retries do not discard successes or outlive the job's database
lock. Headers are saved before ledger rows so a failed ledger write can be
retried from local event data.

## Reconciled state

`boonetools-system-income-pol.timer` runs every two minutes. It consumes the
shared `thornode-core:v1` pools, then performs only the feature-specific module
balance and deposited-pool LP lookups. It also captures
`network.rune_price_in_tor` and the effective `POLRESERVESYSTEMINCOMEBPS` Mimir
from the shared snapshot so public USD values and the configured allocation do
not require a request-time provider call. Current ownership is LP units divided
by total `pool_units`, including synth dilution. Current holdings use the LP
endpoint's RUNE and asset redeem values; position value is separate from the
estimated swap-fee share.

The positions table displays `% DEEPER`: `POL share / (1 - POL share) × 100`.
It compares current pool depth with the remaining depth excluding POL's
proportional holdings, including synth dilution in total pool units. This is
a current-position comparison, not a simulation of historical prices or
trading without POL. Missing/invalid ownership and 100% ownership display as
unavailable because there is no valid finite non-POL baseline.

Position samples time-weight ownership and now retain the reconciled SIPOL
position value in RUNE. Durable block swap fees are compacted into UTC hours and
multiplied by each hour's sampled ownership share; the open hour remains
provisional and a missing estimate remains `null`, never zero. The initial
pre-value samples are explicitly seeded from the current reconciled position
and age out as measured hours arrive.

Estimated fee APR uses only completed UTC hours. For each 24-hour, 7-day, and
30-day window it divides total attributed fees by total average SIPOL
position-value hours, then multiplies the hourly rate by 8,760 without
compounding. The read model reports available, covered, measured, and seeded
hours so the frontend can distinguish warming, partial, seeded, and complete
windows. Funding/deployment history still compacts from the durable block
ledger, not the retention-pruned header overlay.

The six headlines are current POL TVL in USD (deployed LP positions plus
undeployed RUNE waiting in `pol_reserve`), POL as a percentage of total
two-sided THORChain pool depth (one decimal place, deployed LP only), total
RUNE deposited, estimated fees in USD with its 24-hour estimated fee APR, the
current `POLRESERVESYSTEMINCOMEBPS` allocation, and current RUNE held (LP RUNE
plus undeployed module RUNE — the dashboard's quoted “burned” measure) as a
share of all system income since activation. The asset inventory lists total
RUNE held (with its LP/undeployed breakdown when module RUNE is waiting) and
external asset legs separately.

Read-model schema 7 adds `total_pool_depth_rune_e8` and
`total_pool_depth_usd_e8` to the summary. The denominator is twice the sum of
`balance_rune` across the complete core pool snapshot (including staged pools),
not just POL recipients. Pool exchange rates value both sides consistently
with current deployed LP value (`total_position_value_rune_e8`), which remains
the numerator so undeployed module RUNE never inflates pool-depth share.

Read-model schema 8 adds `total_tvl_rune_e8`, `total_tvl_usd_e8`,
`undeployed_rune_usd_e8`, `lp_rune_held_e8`, and `lp_rune_held_usd_e8`, and
includes `undeployed_rune_e8` in `total_rune_held_e8`, `total_rune_held_usd_e8`,
and `rune_held_system_income_share_bps`. The frontend derives the same values
from schema 7 snapshots during staggered rollout without double-counting. On the
deposit chart, currently undeployed module RUNE is attributed FIFO to the UTC
days where `funded_e8 > deployed_e8` and plotted as a translucent dashed
`UNDEPLOYED · MODULE` bar segment; its tooltip notes that it is undeployed RUNE
waiting in the module and it never counts toward cumulative POL deposited or
range-summary deposit totals. Missing/invalid/zero depth remains unavailable.
The existing two-minute reconciliation refreshes it with no extra provider calls,
database migration, or backfill.

The public handler is provider-free: it reads `system-income-pol:v1` and
overlays committed blocks newer than the model watermark. The frontend applies
each SSE height once and shows independent event, position, and fee freshness.

### Income-share recovery

An incomplete live head or a gap in observed heights makes the cumulative
system-income denominator unknown; missing income is never treated as zero.
The frontend retains only the last confirmed percentage for display and labels
it `OF INCOME · SYNCING`, with a tooltip explaining that it is awaiting complete
block data. An initial load without any confirmed percentage still displays
an unavailable value. The configured Mimir allocation remains independent.

Recent heads are deduplicated by height and replayed in order from a snapshot
baseline. Corrected same-height observations and late missing blocks can restore
the percentage without double-counting funding or deposits; header-only repeats
cannot replace complete observations. A bounded 512-head window compacts older
observations into the baseline before eviction so long refresh outages do not
erase previously observed flows. Income gaps compacted out of that window await
an authoritative snapshot, and older snapshots cannot rewind the baseline.

Incomplete replacement snapshots carry forward only the percentage display
fields, not a fabricated denominator or old holdings/fees. A complete snapshot
clears the syncing state. Recovery uses the existing SSE stream and two-minute
refresh cadence, without additional API or provider requests.

## Daily estimated fee drill-down

The estimated-fees headline is a keyboard-accessible disclosure button. It
opens a daily bar chart directly below the headline grid, initially collapsed,
with independent USD/RUNE and 30D/90D/180D/ALL controls. Bars use the read model's
daily `estimated_fees_e8` (hourly attributed fees summed across POL positions),
never cumulative fees, deployments, or APR-derived estimates.

USD bars multiply those daily RUNE fees by the matching day's stored closing
price, using the same price contract as deposit history below. The headline
continues to value total estimated RUNE fees at the current price, so summing
historically priced USD bars need not match it. Partial/open-hour estimates
and provisional prices are labeled and visually distinguished, without
extrapolating a full day. Seeded ownership is disclosed in the selected-day
tooltip. Null estimates and missing nonzero-day prices remain visible gaps;
known zero-fee days remain zero even without a price.

The September 22 shared-ECharts branch replaces the SVG rendering locally
(not yet deployed). Hover, a native keyboard-accessible day selector, or
tapping a day exposes its UTC date, fee value, coverage pool-hours (summed
across positions), USD pricing reference, and provisional/seeded status.
Pointer tooltips are confined to the chart; pinned/keyboard details use a
width-clamped in-chart box. Click/tap or choosing a day pins it; repeat tap,
Escape, an outside tap, Dismiss, or a unit/range change clears it. Missing
days carry × markers and known zeros carry — markers without fabricated
bar heights. The headline keeps its original appearance, without a view/hide
hint. See [the toolkit contract](shared-echarts-time-series.md).

This chart uses the existing payload and refresh lifecycle; opening it makes
no additional API or provider requests.

## Historical deposit dollars

The deposit chart's USD mode multiplies each UTC day's deployed RUNE by that
day's historical `runePriceUSD` already stored in `system_income_burn_daily`.
Midgard earnings defines this as the deepest USD pool's **end-of-interval**
price, not a daily average. Completed days use their day-end reference; the
open day's latest interval price is provisional. The read model joins prices
by UTC date and exposes source, interval end, update time, and provisional
status without new provider requests.

The cumulative USD line sums those historically priced daily deposits across
the full history before range selection or zoom. Missing nonzero-day prices
stay unavailable and interrupt the cumulative USD total; they never fall back
to today's price. Live deposits retain the current day's supplied reference,
while a new UTC day waits for its own price. Headline LP TVL and current
holdings continue to use the latest RUNE price.

The shared-ECharts deposit renderer uses the same values on independent
zero-based axes. Full-history RUNE fallback totals are also prepared before
range slicing. Live refreshes and denomination changes preserve the selected
date window. Presets reset it; marquee, double-click reset and keyboard
zoom/reset buttons share the toolkit's viewport contract.

Source contract: [Midgard earnings schema](https://gitlab.com/thorchain/midgard/-/blob/develop/openapi/openapi.yaml).
