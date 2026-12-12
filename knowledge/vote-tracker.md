# Vote Tracker

## Authoritative effective Mimir changes

Every `set_mimir` event is an authoritative effective-value transition and is
stored in `protocol_mimir_changes`, separately from the `set_node_mimir` rows
in `node_votes`. A `set_mimir` with the same key and value as a
transaction-local `set_node_mimir` is labeled `Validator consensus event`.
Changes with a transaction-local `security` message are labeled `Protocol
safety event`; other direct changes are labeled `Direct protocol event`.
Direct events are not assigned a node/operator or a synthetic 0-of-N vote
count.

The consolidated listener subscribes to `set_mimir.key EXISTS` for live
ingestion. The node-vote backfill also searches that indexed RPC event over six
months on its first run and uses its own rolling watermark afterward. Effective
Value History prefers these recorded transitions and deduplicates any matching
vote reconstruction by transaction, height, and value. Reconstruction remains
a fallback for older history; it cannot observe vote purges performed during
churn because those purges emit no individual `set_node_mimir` removals.
Direct-only keys still appear in By Vote so current Mimir state has its recorded
protocol history.

Protocol Mimir `tx_search` and block-time requests use the scoped
`protocol-mimir-history` provider cooldown lane. Upgrade-history or unrelated
RPC failures therefore cannot suppress the authoritative Mimir catch-up in the
same node-vote job.

The current vote distribution and current effective Mimir are related but not
interchangeable. Removing or purging enough node votes can leave a different
vote leader without emitting a new `set_mimir`, so the effective value does not
change until THORNode actually records another effective transition.

## Upgrade vote coverage

The Vote Tracker stores validator-scheduled upgrade stance changes in the
existing `node_votes` event table under compatibility keys such as
`UPGRADE-3.20.0`. `approve_upgrade` maps to `approve`; `reject_upgrade` maps to
`reject`. A proposal transaction already emits its implicit
`approve_upgrade`, so `propose_upgrade` is searched for transaction discovery
but is not stored as a second vote.

CometBFT event queries support `AND`, not `OR`. WebSocket ingestion therefore
uses separate subscriptions for Mimir, proposal, approval, and rejection
events. Historical upgrade catch-up likewise runs separate paginated searches
and deduplicates transactions before parsing their complete event lists. This
upgrade lane runs even when Dune's Mimir-only query succeeds.

Indexed history is not authoritative for current upgrade quorum. The public
RPC index can omit recent upgrade transactions, and churn changes which stored
approvals count without emitting another vote. The minute summary publisher
therefore overlays `/thorchain/upgrade_proposals`, joins its voters to the
current active-node roster, and publishes the normalized proposals alongside
historical rollups.

Upgrade quorum is equal-validator `ceil(2N/3)` over current active validators.
Only `approve` counts toward quorum. Rejects remain visible stances, inactive
voters remain historical context, and an expired proposal is never presented
as current consensus after it disappears from the live endpoint.

## Active vote status

The vote key and threshold toggle one shared detail row. Current validator
stances appear above node votes and effective value or approval history.
Version rollouts show only the live roster, and expired upgrade proposals
show only history. Every active node is grouped under its current vote value,
with nodes that have no current stance placed in a final `NOT VOTED` group.
The summary payload must therefore retain the complete node list
for every value; truncating the `values[].nodes` arrays makes the status display
misclassify omitted voters as non-voters.

## Current Mimirs and constants

The third Vote Tracker tab lists current THORChain configuration without adding
browser-to-THORNode traffic. The minute `node-votes-summary:v1` payload carries
the latest Mimir and constants fields already maintained by
`thornode-core:v1`, together with independent completeness and source-update
timestamps. A missing constants snapshot degrades only this tab and does not
block vote or upgrade publication.

Rows are ordered as two explicit groups: every current Mimir first, followed
by every protocol constant. Constants are not removed when a matching Mimir
exists; the default remains visible and is marked `OVERRIDDEN` with the active
Mimir value so the page distinguishes current network state from the compiled
default.

## Vote reference catalog — November 6, 2026

- `be93747` adds the full 165-key reviewed reference inventory, info panels, and
  distinct-active-validator ADR spelling preference. No vote identities or quorum
  logic change.
- The operator authorized BooneTools Vote References through OpenAI subscription
  OAuth. Live model discovery and completed inference succeeded. Credentials were
  transferred privately to the server; only the server will own future refreshes.
  Credential contents and account identifiers are intentionally not recorded here.
- The independent five-minute worker queues exact keys from existing snapshots,
  reads pinned release/MR sources, validates generated citations, and stores
  revision history. Incomplete evidence remains unresolved; generated explanations
  are labeled not human reviewed. The first live Mimir trial correctly abstained
  because lookup helpers were missing; retrieval now includes those helpers.
  A real ADR030 generation passed validation and browser inspection.
- Local validation: 807 frontend tests, 1,127 backend tests using disposable
  PostgreSQL, 0 Svelte errors/56 baseline warnings, and production build passed.
  CI passed for `a0765415ef90dfd2816c257df051737373b3df0e`; that exact release
  is deployed and verified for both backend and frontend. The server CLI inference
  check passed, the five-minute timer is enabled, and its first jobs completed
  successfully. The public summary includes 225 saved reference entries from
  329 observed vote/current-Mimir keys. The first two generation attempts remained
  unresolved; their original evidence and attempt history are saved. The live
  ADR030 panel and distinct-voter spelling comparison passed browser verification.
- Operator setup/recovery: `docs/vote-key-reference.md`. Source/auth state lives
  outside releases under `/var/lib/boonetools-vote-references`. No Midgard calls,
  per-visitor model calls, or API-key billing fallback are used.

## ADR032 source exception — November 6, 2026

The operator supplied the Discord-only proposal text identifying the tracked
`ADR032 = 1` signal as **No Bond Retribution for Dissent**, a nonbinding pledge
against retaliation against operator or bond-provider funds for voting, speech,
or political alignment. Its stated acceptance threshold is two-thirds of active
validators; this does not change protocol code or establish live acceptance.

The official GitLab limit-orders proposal uses the same number but is a different
proposal. Number equality is therefore insufficient to identify this vote.
ADR030 remains the delegated-node-operator proposal. The correction must take
precedence over cached/generated GitLab descriptions and preserve old revisions.
Discord provenance is explicit, with the [original message](https://discord.com/channels/838986635756044328/839001804812451873/1557035254051770391) supplied by the operator.
