<script>
  import { getAssetLogo } from '../constants/assets.js';
  import {
    formatE8Rune,
    formatE8Usd,
    formatSnapshotCountdown,
    resolveLiveFeeSnapshotRace
  } from './model.js';

  export let race = null;
  export let liveHeight = 0;
  export let loading = false;

  $: activeRace = resolveLiveFeeSnapshotRace(race, liveHeight);
  $: leaders = activeRace?.leaders || [];
  $: countdown = activeRace ? formatSnapshotCountdown(activeRace.blocksRemaining) : '—';
  $: nextHeightLabel = activeRace?.nextSnapshotHeight
    ? `#${activeRace.nextSnapshotHeight.toLocaleString('en-US')}`
    : '';
  $: hasMinDepthFloor = leaders.some((leader) => leader.selectionReason === 'min_pol_depth');

  function formatScore(value) {
    if (!Number.isFinite(value)) return '—';
    if (value > 0 && value < 0.01) return '<0.01%';
    return `${value.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })}%`;
  }

  function eligibilityLabel(reason) {
    if (reason === 'gas') return 'Gas asset';
    if (reason === 'tor_anchor') return 'TOR anchor';
    if (reason === 'whitelisted') return 'Whitelisted';
    return 'Eligible';
  }

  function leaderTooltip(leader, currentRace) {
    const parts = [`#${leader.rank} ${leader.asset}`];
    if (leader.selectionReason === 'min_pol_depth') {
      parts.push(`Below MinPOLDepth (${formatE8Usd(currentRace?.minPolDepthUsdE8, true)}) · Depth ${formatE8Usd(leader.poolDepthUsdE8, true)}`);
    } else {
      parts.push(`Fees/depth: ${formatScore(leader.feeToDepthPercent)}`);
    }
    parts.push(`Cycle fees: ${formatE8Rune(leader.cycleFeesRuneE8)} RUNE`);
    parts.push(`RUNE depth: ${formatE8Rune(leader.balanceRuneE8)} RUNE`);
    parts.push(eligibilityLabel(leader.eligibilityReason));
    return parts.join(' · ');
  }

  function footerText(currentRace) {
    if (!currentRace) return 'Next snapshot pool fee/depth ranking';
    const parts = [
      hasMinDepthFloor ? 'Min depth floor + fees / RUNE depth' : 'Cycle fees / RUNE depth'
    ];
    if (currentRace.elapsedBlocks !== null && currentRace.cycleBlocks > 0) {
      const pct = Number.isFinite(currentRace.progressPercent)
        ? `${Math.round(currentRace.progressPercent)}%`
        : '';
      parts.push(
        `${currentRace.elapsedBlocks.toLocaleString('en-US')}/${currentRace.cycleBlocks.toLocaleString('en-US')} blks${pct ? ` (${pct})` : ''}`
      );
    }
    parts.push(`${currentRace.eligiblePoolCount} eligible`);
    return parts.join(' · ');
  }
</script>

<div class="summary-card race-card">
  <dt class="race-head">
    <span>Next snapshot fee race</span>
    <span class="race-meta">
      {#if activeRace?.globalTradingHalted}
        <span class="race-flag" title="Global trading halt is active; rankings still track accrued cycle fees">HALTED</span>
      {:else if activeRace?.globalLpPaused}
        <span class="race-flag" title="PAUSELP is active globally — deployments wait in pol_reserve until unpaused, while the fee snapshot race continues">LP PAUSED</span>
      {/if}
      {#if activeRace && nextHeightLabel}
        <span
          class="race-eta"
          title={`Next ${activeRace.cycleKind === 'pol_cycle' ? 'POLCycle' : 'PoolCycle'} snapshot at block ${nextHeightLabel} (${(activeRace.blocksRemaining ?? 0).toLocaleString('en-US')} blocks remaining)`}
        >{nextHeightLabel} · {countdown}</span>
      {/if}
    </span>
  </dt>

  <dd class="race-body">
    {#if loading && !activeRace}
      <span class="race-empty">…</span>
    {:else if !activeRace}
      <span class="race-empty">—</span>
    {:else if leaders.length === 0}
      <span class="race-empty">No eligible fee leaders yet</span>
    {:else}
      <ol class="race-list" aria-label="Top three pools leading the next POL fee snapshot race">
        {#each leaders as leader, index}
          <li class="race-row" class:is-leader={index === 0} title={leaderTooltip(leader, activeRace)}>
            <span class="race-rank">0{leader.rank}</span>
            <a
              class="race-pool"
              href={`https://thorchain.net/pool/${encodeURIComponent(leader.asset)}`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`View ${leader.asset} pool on thorchain.net (opens in a new tab)`}
            >
              <img
                class="race-icon"
                src={getAssetLogo(leader.asset) || '/assets/coins/fallback-logo.svg'}
                alt=""
                aria-hidden="true"
              />
              <span class="race-name">{leader.shortLabel}</span>
            </a>
            <span class="race-fees">{formatE8Rune(leader.cycleFeesRuneE8, true)} RUNE</span>
            {#if leader.selectionReason === 'min_pol_depth'}
              <span class="race-score race-score--floor">FLOOR · {formatE8Usd(leader.poolDepthUsdE8, true)}</span>
            {:else}
              <span class="race-score">{formatScore(leader.feeToDepthPercent)}</span>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
  </dd>

  <small class="race-foot">{footerText(activeRace)}</small>
</div>

<style>
  .race-card {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    min-width: 0;
    container-type: inline-size;
  }
  .race-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    font: 11px var(--term-font-mono);
    text-transform: uppercase;
    letter-spacing: .04em;
    color: var(--term-text-3);
  }
  .race-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }
  .race-flag {
    padding: 1px 5px;
    border: 1px solid rgba(242, 190, 54, 0.45);
    background: var(--term-amber-soft);
    color: var(--term-amber);
    font-size: 9px;
    font-weight: 700;
    letter-spacing: .08em;
    line-height: 1.3;
  }
  .race-eta {
    color: var(--term-text-2);
    font-size: 10px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .race-body {
    margin: 7px 0 6px;
    font-family: var(--term-font-mono);
    font-variant-numeric: tabular-nums;
    text-align: left;
  }
  .race-empty {
    display: block;
    font-size: 18px;
    font-weight: 600;
    color: var(--term-text-3);
  }
  .race-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .race-row {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    line-height: 1.35;
  }
  .race-rank {
    color: var(--term-text-4);
    font-size: 10px;
    font-weight: 700;
  }
  .race-row.is-leader .race-rank {
    color: var(--term-accent);
  }
  .race-pool {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    color: var(--term-text);
    text-decoration: none;
    font-weight: 700;
  }
  .race-pool:hover .race-name {
    color: var(--term-accent);
  }
  .race-pool:focus-visible {
    outline: 1px solid var(--term-accent);
    outline-offset: 2px;
  }
  .race-icon {
    width: 13px;
    height: 13px;
    flex: 0 0 13px;
    object-fit: contain;
  }
  .race-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .race-fees {
    color: var(--term-text-3);
    font-size: 11px;
    white-space: nowrap;
  }
  .race-score {
    min-width: 54px;
    text-align: right;
    font-weight: 700;
    color: var(--term-text-2);
    white-space: nowrap;
  }
  .race-row.is-leader .race-score {
    color: var(--term-accent);
  }
  .race-score--floor {
    color: var(--term-amber);
    font-size: 11px;
  }
  .race-row.is-leader .race-score--floor {
    color: var(--term-amber);
  }
  .race-foot {
    display: block;
    font: 11px/1.5 var(--term-font-mono);
    color: var(--term-text-3);
    overflow-wrap: anywhere;
  }
  @container (max-width: 310px) {
    .race-fees { display: none; }
    .race-row { grid-template-columns: 18px minmax(0, 1fr) auto; gap: 6px; }
  }
  @media (max-width: 1024px) {
    .race-row { grid-template-columns: 1.4em minmax(0, 1fr) auto auto; gap: .5em; font-size: var(--pol-meta); }
    .race-meta { flex-wrap: wrap; }
    .race-fees { display: inline; }
    .race-eta, .race-rank, .race-fees, .race-score--floor, .race-flag { font-size: var(--pol-label); }
    .race-pool { min-height: 2.5em; }
    .race-icon { width: 1.25em; height: 1.25em; flex-basis: 1.25em; }
    .race-name { white-space: normal; overflow-wrap: anywhere; }
  }
</style>
