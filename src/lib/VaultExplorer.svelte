<script>
  import { formatLocalTime } from './utils/datetime.js';
  import { onMount } from 'svelte';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import { slide } from 'svelte/transition';
  import { formatNumber, formatUSD, formatUSDCompact, formatThorAmount, copyToClipboard as copyToClipboardUtil, shortenAddress as shortenAddressUtil, getAddressSuffix } from '$lib/utils/formatting';
  import { fromBaseUnit } from '$lib/utils/blockchain';
  import { hideBrokenImage } from '$lib/utils/dom';
  import {
    CHAIN_ICONS,
    CHAIN_EXPLORERS,
    formatVaultName,
    calculateVaultBond,
    VAULT_STATUS
  } from '$lib/utils/network';
  import { getAssetLogo, getAssetDisplayName } from '$lib/constants';
  import { Toast, LoadingBar, ChevronDownIcon } from '$lib/components';
  import { describeBalance, getVisibleVaultCoins, summarizeVaultBalances, routerCheckStatus, balancesDelayed, balanceObservationAge } from './vault-explorer/balances.js';
  import { fetchVaultExplorerData } from './vault-explorer/data.js';

  let loading = true;
  let refreshing = false;
  let error = null;
  let data = null;
  let lastUpdated = null;
  let lastVaultPollAt = 0;
  let requestController;
  let warmingPoll;
  let activeTab = 'overview';
  const NORMAL_VAULT_POLL_MS = 90_000;

  // Crosshair hover state
  let hoveredPool = null;
  let hoveredRow = null;
  let hoveredCol = null;

  // Vault Details state
  let showAssetBalances = true;
  let showMethod = false;
  let openVaults = [];
  let balanceView = 'attention';

  function toggleVault(pubKey) {
    openVaults = openVaults.includes(pubKey) ? openVaults.filter((key) => key !== pubKey) : [...openVaults, pubKey];
  }

  function formatDelta(balance) {
    if (balance.delta == null) return '—';
    const delta = BigInt(balance.delta);
    if (delta === 0n) return '0';
    return `${delta > 0n ? '+' : ''}${formatAssetAmount(fromBaseUnit(balance.delta))}`;
  }
  let balanceNow = Date.now();
  $: vaultBalanceSummaries = (data?.rawVaults || []).map(vault => ({ vault, ...summarizeVaultBalances(vault, data?.prices || {}, balanceNow) }));
  $: totalL1Checks = vaultBalanceSummaries.reduce((sum, vault) => sum + vault.total, 0);
  $: freshL1Checks = vaultBalanceSummaries.reduce((sum, vault) => sum + vault.fresh, 0);
  $: lowerBalanceVaults = vaultBalanceSummaries.filter(vault => vault.shortfalls > 0);
  $: routerShortfalls = (data?.routerChecks || []).filter(check => routerCheckStatus(check, balanceNow) === 'shortfall');
  $: balanceDelayLabel = data && balancesDelayed(data.fieldMeta, balanceNow) ? formatBalanceDelay(balanceObservationAge(data.fieldMeta, balanceNow)) : '';
  $: routerUnavailable = (data?.routerChecks || []).filter(check => ['unavailable', 'stale'].includes(routerCheckStatus(check, balanceNow)));
  let expandedSignerVaultPubKeys = [];
  let toastMessage = '';
  let showToast = false;
  const FALLBACK_ICON = '/assets/coins/fallback-logo.svg';

  const chainExplorers = {
    ...CHAIN_EXPLORERS,
    'BTC': 'https://blockstream.info/address/',
    'GAIA': 'https://www.mintscan.io/cosmos/account/',
    'THOR': 'https://thorchain.net/address/'
  };

  async function loadVaultData(initial = false, options = {}) {
    if (refreshing) return;
    if (initial) {
      loading = true;
      error = null;
    } else {
      refreshing = true;
    }

    try {
      data = await fetchVaultExplorerData({ ...options, signal: requestController?.signal });
      lastUpdated = new Date(data.observedAt || Date.now());
      error = null;
    } catch (e) {
      const message = e?.message || 'Unable to load vault data';
      if (!data) {
        error = message;
      } else {
        toastMessage = `Refresh failed: ${message}`;
        showToast = true;
      }
    } finally {
      lastVaultPollAt = Date.now();
      loading = false;
      refreshing = false;
    }
  }

  function formatLastUpdated(date) {
    if (!date) return '';
    return formatLocalTime(date);
  }

  onMount(() => {
    requestController = new AbortController();
    loadVaultData(true);
    // Age indicators must keep ticking even while a snapshot request is retrying.
    const ageTimer = setInterval(() => { balanceNow = Date.now(); }, 5000);
    warmingPoll = createVisiblePoll(() => {
      balanceNow = Date.now();
      if (refreshing || loading) return;
      const needsWarmup = !data || data.stale || Boolean(balanceDelayLabel);
      if (!needsWarmup && balanceNow - lastVaultPollAt < NORMAL_VAULT_POLL_MS) return;
      return loadVaultData(false);
    }, { intervalMs: 15_000, immediate: false });
    return () => { clearInterval(ageTimer); warmingPoll?.stop(); requestController?.abort(); };
  });

  function handleCellEnter(e, poolIdx, rowIdx, colIdx) {
    hoveredPool = poolIdx;
    hoveredRow = rowIdx;
    hoveredCol = colIdx;
  }

  function handleCellLeave() {
    hoveredPool = null;
    hoveredRow = null;
    hoveredCol = null;
  }

  function getBarHeight(valueUSD, maxValue) {
    if (!maxValue || !valueUSD) return 0;
    return Math.max(4, (valueUSD / maxValue) * 100);
  }

  async function copyToClipboard(text, description) {
    const success = await copyToClipboardUtil(text, description);
    if (success) {
      toastMessage = `Copied ${description}!`;
      showToast = true;
    }
  }

  function shortenAddress(address, maxLength = 24) {
    if (!address) return '';
    if (address.length <= maxLength) return address;
    const start = Math.ceil(maxLength / 2);
    const end = Math.floor(maxLength / 2);
    return shortenAddressUtil(address, start, end);
  }

  function formatBalanceDelay(ageMs) {
    if (ageMs == null) return ' · balances delayed, refreshing';
    const minutes = Math.floor(ageMs / 60_000);
    return ` · balances ${minutes >= 60 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`} old, refreshing`;
  }

  function getVaultExplorerUrl(vault, poolAsset) {
    if (poolAsset === 'THOR.RUNE') return null;
    const chain = poolAsset.split('.')[0];
    const explorerUrl = chainExplorers[chain];
    if (!explorerUrl) return null;
    // Legacy router custody and direct vault custody have different explorer targets.
    const rawVault = vault.coins ? vault : data?.rawVaults?.find(item => item.pub_key === vault.pubKey);
    const coin = rawVault?.coins?.find(coin => coin.asset === poolAsset);
    if (coin?.balance_scope === 'router_allowance' && coin.balance_router) {
      return explorerUrl + coin.balance_router;
    }
    const addr = vault.addresses?.find(a => a.chain.split('.')[0] === chain);
    if (!addr) return null;
    return explorerUrl + addr.address;
  }

  function openExplorer(chain, address) {
    const explorerUrl = chainExplorers[chain];
    if (explorerUrl) window.open(explorerUrl + address, '_blank');
  }

  function getNodeExplorerUrl(nodeAddress) {
    return `https://thorchain.net/node/${nodeAddress}`;
  }

  function getNodeForSignerPubkey(pubkey) {
    return data?.nodesData?.find((node) => node.pub_key_set?.secp256k1 === pubkey) || null;
  }

  function getVaultSignerNodes(vault) {
    return (vault?.membership || []).map((pubkey) => {
      const node = getNodeForSignerPubkey(pubkey);
      const nodeAddress = node?.node_address || '';
      return {
        pubkey,
        nodeAddress,
        suffix: getAddressSuffix(nodeAddress || pubkey, 4)
      };
    });
  }

  function toggleSignerList(vault) {
    expandedSignerVaultPubKeys = expandedSignerVaultPubKeys.includes(vault.pub_key)
      ? expandedSignerVaultPubKeys.filter((pubKey) => pubKey !== vault.pub_key)
      : [...expandedSignerVaultPubKeys, vault.pub_key];
  }

  function getChainIcon(chain) {
    return CHAIN_ICONS[chain] || FALLBACK_ICON;
  }

  function handleIconError(event) {
    const image = event.currentTarget;
    if (!image) return;

    if (image.dataset.fallbackApplied === 'true' || image.getAttribute('src') === FALLBACK_ICON) {
      image.style.visibility = 'hidden';
      return;
    }

    image.dataset.fallbackApplied = 'true';
    image.src = FALLBACK_ICON;
  }

  function calculateVaultBondUSD(bondInRune) {
    if (!data?.runePrice) return 0;
    return bondInRune * data.runePrice;
  }

  function formatAssetAmount(amount, symbol) {
    if (amount >= 1000000) return formatNumber(amount, { maximumFractionDigits: 0 });
    if (amount >= 1000) return formatNumber(amount, { maximumFractionDigits: 1 });
    if (amount >= 1) return formatNumber(amount, { maximumFractionDigits: 2 });
    if (amount >= 0.0001) return formatNumber(amount, { maximumFractionDigits: 4 });
    return formatNumber(amount, { maximumFractionDigits: 8 });
  }


  const TYPE_COLORS = { pooled: 'var(--ve-pooled)', trade: 'var(--ve-trade)', secured: 'var(--ve-secured)' };
  const sharePct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);

  $: typeSplit = data ? [
    { id: 'pooled', label: 'Pooled', usd: data.summary.pooledTotalUSD },
    { id: 'trade', label: 'Trade', usd: data.summary.tradeTotalUSD },
    { id: 'secured', label: 'Secured', usd: data.summary.securedTotalUSD }
  ].map((part, _i, all) => ({ ...part, pct: sharePct(part.usd, all.reduce((sum, item) => sum + item.usd, 0)) })) : [];

  $: attentionRows = data ? data.rawVaults.flatMap((vault) => getVisibleVaultCoins(vault, data.prices)
    .map((coin) => ({ vault, coin, balance: describeBalance(coin, balanceNow) }))
    .filter((row) => row.balance.fresh && row.balance.shortfall)) : [];
  $: toleranceCount = vaultBalanceSummaries.reduce((sum, vault) => sum + (vault.withinTolerance || 0), 0);
  $: inFlightCount = vaultBalanceSummaries.reduce((sum, vault) => sum + (vault.inFlight || 0), 0);
</script>

<div class="ve">
  {#if loading}
    <div class="loading-wrap">
      <LoadingBar variant="main" width="200px" />
      <LoadingBar variant="sub" width="120px" />
    </div>
  {:else if error}
    <div class="error-wrap">Error: {error}</div>
  {:else if data}
    <header class="cmd-head">
      <div class="cmd-left">
        <span class="cmd-prompt">$</span>
        <span class="cmd-verb">vault-explorer</span>
        <span class="cmd-args">--network thorchain --compare l1</span>
      </div>
      <div class="cmd-right">
        {#if lastUpdated}
          <span class="cmd-asof">THORNode {formatLastUpdated(lastUpdated)}{balanceDelayLabel}</span>
        {/if}
        <button class="bracket-btn" on:click={() => loadVaultData(false)} disabled={refreshing}>
          <span class="b-char">[</span><span class="b-key">R</span><span class="b-char">]</span> {refreshing ? 'sync…' : 'refresh'}
        </button>
      </div>
    </header>
    <h1 class="page-title">VAULT EXPLORER<span class="cursor">_</span></h1>

    <section class="custody" aria-label="Custody summary">
      <div class="custody-card custody-total">
        <span class="custody-value">{formatUSDCompact(data.summary.totalVaultValueUSD)}</span>
        <span class="custody-label">in custody</span>
        <span class="custody-meta">{data.summary.activeVaultCount} active vaults · {data.summary.totalPools} pools</span>
      </div>
      {#if typeSplit[0]}
        {@const pooled = typeSplit[0]}
        <div class="custody-card" title="{pooled.label}: {formatUSDCompact(pooled.usd)} · {pooled.pct.toFixed(1)}%">
          <span class="custody-value" style="color: {TYPE_COLORS[pooled.id]}">{formatUSDCompact(pooled.usd)}</span>
          <span class="custody-label">{pooled.label}</span>
          <span class="custody-meta">{pooled.pct.toFixed(0)}% of custody</span>
        </div>
      {/if}
      <div
        class="custody-card"
        title="Total exogenous assets in custody (excluding RUNE): {formatUSDCompact(data.assetSummary.totalValueUSD)} across {data.assetSummary.assetCount} assets ({sharePct(data.assetSummary.totalValueUSD, data.summary.totalVaultValueUSD).toFixed(1)}% of custody)"
      >
        <span class="custody-value">{formatUSDCompact(data.assetSummary.totalValueUSD)}</span>
        <span class="custody-label">Exogenous Assets</span>
        <span class="custody-meta">{sharePct(data.assetSummary.totalValueUSD, data.summary.totalVaultValueUSD).toFixed(0)}% · {data.assetSummary.assetCount} assets (excl. RUNE)</span>
      </div>
      {#each typeSplit.slice(1) as part (part.id)}
        <div class="custody-card" title="{part.label}: {formatUSDCompact(part.usd)} · {part.pct.toFixed(1)}%">
          <span class="custody-value" style="color: {TYPE_COLORS[part.id]}">{formatUSDCompact(part.usd)}</span>
          <span class="custody-label">{part.label}</span>
          <span class="custody-meta">{part.pct.toFixed(0)}% of custody</span>
        </div>
      {/each}
    </section>

    <div class="tab-bar" role="tablist" aria-label="Vault Explorer sections">
      <button class="tab-btn" role="tab" aria-selected={activeTab === 'overview'} class:tab-active={activeTab === 'overview'} on:click={() => activeTab = 'overview'}>POOLS × VAULTS</button>
      <button class="tab-btn" role="tab" aria-selected={activeTab === 'assets'} class:tab-active={activeTab === 'assets'} on:click={() => activeTab = 'assets'}>ASSETS <span class="tab-count">{data.assetSummary.assetCount}</span></button>
      <button class="tab-btn" role="tab" aria-selected={activeTab === 'details'} class:tab-active={activeTab === 'details'} on:click={() => activeTab = 'details'}>VAULT DETAILS <span class="tab-count" class:alert={lowerBalanceVaults.length > 0}>{freshL1Checks}/{totalL1Checks} L1</span></button>
    </div>

    {#if activeTab === 'overview'}
      <!-- Pool Grid Visualizations -->
      <div class="pools-grid">
      {#each data.pools as pool, poolIdx}
        <section class="pool-section">
          <div class="pool-header">
            {#if getAssetLogo(pool.poolAsset)}
              <img src={getAssetLogo(pool.poolAsset)} alt={pool.displayName} class="pool-icon" on:error={hideBrokenImage} />
            {/if}
            <a class="pool-name" href="https://thorchain.net/pool/{pool.poolAsset}" target="_blank" rel="noopener noreferrer">{pool.displayName}</a>
            {#if pool.status !== 'Available'}
              <span class="pool-inactive-badge">{pool.status}</span>
            {/if}
            <span class="pool-total">{formatUSDCompact(pool.totalValueUSD)}</span>
          </div>

          <!-- Square mosaic: width is split by vault, height by balance type. Hovering a
               cell shows that vault's total above its column and that type's total beside
               its row. Labels sit in fixed-size tracks, so nothing moves. -->
          <!-- svelte-ignore a11y_no_static_element_interactions (Hover only adds detail; the Assets tab lists every amount.) -->
          <div class="mosaic-wrap" class:hovering={hoveredPool === poolIdx} on:mouseleave={handleCellLeave}>
            <div class="mosaic-cols" style="grid-template-columns: {pool.vaultPcts.map(p => Math.max(p, 0.02).toFixed(4) + 'fr').join(' ')}">
              {#each data.vaults as vault, vi}
                {@const active = hoveredPool === poolIdx && hoveredCol === vi}
                {@const vaultAmount = pool.assetTypes.reduce((sum, at) => sum + (at.isPerVault ? (at.vaultBalances[vi]?.amount || 0) : at.totalAmount * pool.vaultPcts[vi]), 0)}
                {@const vaultUSD = pool.assetTypes.reduce((sum, at) => sum + (at.isPerVault ? (at.vaultBalances[vi]?.valueUSD || 0) : at.totalValueUSD * pool.vaultPcts[vi]), 0)}
                {@const explorerUrl = getVaultExplorerUrl(vault, pool.poolAsset)}
                <div class="mosaic-col" class:active>
                  {#if active}
                    <div class="axis-total">
                      <b>{vault.name}</b>
                      <span>{formatAssetAmount(vaultAmount)} {pool.displayName}</span>
                      <strong>{formatUSDCompact(vaultUSD)}</strong>
                    </div>
                  {:else if pool.vaultPcts[vi] >= 0.08}
                    <div class="axis-label">
                      {#if explorerUrl}
                        <a href={explorerUrl} target="_blank" rel="noopener noreferrer">{vault.name}</a>
                      {:else}
                        <b>{vault.name}</b>
                      {/if}
                      <em>{(pool.vaultPcts[vi] * 100).toFixed(0)}%</em>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>

            <div class="mosaic-body">
              <div class="mosaic-rows">
                {#each pool.assetTypes as assetType, ri}
                  {@const active = hoveredPool === poolIdx && hoveredRow === ri}
                  <div class="mosaic-row-label" class:active style="flex: {Math.max(assetType.pct, 0.02).toFixed(4)}">
                    {#if active}
                      <div class="axis-total">
                        <b><i style="background: {assetType.color}"></i>{assetType.label}</b>
                        <span>{formatAssetAmount(assetType.totalAmount)} {pool.displayName}</span>
                        <strong>{formatUSDCompact(assetType.totalValueUSD)}</strong>
                      </div>
                    {:else if assetType.pct >= 0.07}
                      <div class="axis-label">
                        <b><i style="background: {assetType.color}"></i>{assetType.label}</b>
                        <em>{(assetType.pct * 100).toFixed(0)}%</em>
                      </div>
                    {/if}
                  </div>
                {/each}
              </div>

              <div class="mosaic">
                {#each pool.assetTypes as assetType, ri}
                  <div class="mosaic-row" style="flex: {Math.max(assetType.pct, 0.02).toFixed(4)}">
                    {#each data.vaults as vault, vi}
                      <!-- svelte-ignore a11y_no_static_element_interactions (Hover only adds detail; the Assets tab lists every amount.) -->
                      <div class="mosaic-cell"
                           style="flex: {Math.max(pool.vaultPcts[vi], 0.02).toFixed(4)}; background: {assetType.color}"
                           class:lit={hoveredPool === poolIdx && (hoveredRow === ri || hoveredCol === vi)}
                           class:cell-active={hoveredPool === poolIdx && hoveredRow === ri && hoveredCol === vi}
                           on:mouseenter={() => handleCellEnter(null, poolIdx, ri, vi)}>
                      </div>
                    {/each}
                  </div>
                {/each}
              </div>
            </div>
          </div>
        </section>
      {/each}
      </div>

    {:else if activeTab === 'assets'}
      <section class="assets-panel" aria-label="Assets">
        <div class="assets-heading">
          <h2><span class="marker">▌</span> ASSETS HELD, EXCLUDING RUNE</h2>
          <ul class="split-legend">
            <li>Total <strong>{formatUSDCompact(data.assetSummary.totalValueUSD)}</strong></li>
            <li><i style="background: var(--ve-pooled)"></i>Pooled <strong>{formatUSDCompact(data.assetSummary.pooledTotalUSD)}</strong></li>
            <li><i style="background: var(--ve-trade)"></i>Trade <strong>{formatUSDCompact(data.assetSummary.tradeTotalUSD)}</strong></li>
            <li><i style="background: var(--ve-secured)"></i>Secured <strong>{formatUSDCompact(data.assetSummary.securedTotalUSD)}</strong></li>
          </ul>
        </div>

        <div class="assets-table-wrap">
          <table class="assets-table">
            <thead>
              <tr>
                <th scope="col">ASSET</th>
                <th scope="col">TOTAL CUSTODIED</th>
                <th scope="col" class="pooled-col">POOLED</th>
                <th scope="col" class="trade-col">TRADE</th>
                <th scope="col" class="secured-col">SECURED</th>
              </tr>
            </thead>
            <tbody>
              {#each data.assets as asset (asset.poolAsset)}
                <tr>
                  <td>
                    <div class="asset-identity">
                      {#if getAssetLogo(asset.poolAsset)}
                        <img src={getAssetLogo(asset.poolAsset)} alt="" class="custody-asset-logo" on:error={handleIconError} />
                      {/if}
                      <div class="asset-identity-text">
                        <div class="asset-name-row">
                          <a href="https://thorchain.net/pool/{asset.poolAsset}" target="_blank" rel="noopener noreferrer">{asset.displayName}</a>
                          {#if asset.status !== 'Available'}
                            <span class="pool-inactive-badge">{asset.status}</span>
                          {/if}
                        </div>
                        <span class="asset-code" title={asset.poolAsset}>{asset.assetCode}</span>
                      </div>
                    </div>
                  </td>
                  <td class="amount-cell total-cell">
                    <span class="bucket-amount">{formatAssetAmount(asset.totalAmount)} {asset.displayName}</span>
                    <span class="bucket-usd">{formatUSD(asset.totalValueUSD)}</span>
                  </td>
                  <td class="amount-cell pooled-cell">
                    {#if asset.pooled.amount > 0}
                      <span class="bucket-amount">{formatAssetAmount(asset.pooled.amount)} {asset.displayName}</span>
                      <span class="bucket-usd">{formatUSD(asset.pooled.valueUSD)}</span>
                    {:else}
                      <span class="bucket-empty">—</span>
                    {/if}
                  </td>
                  <td class="amount-cell trade-cell">
                    {#if asset.trade.amount > 0}
                      <span class="bucket-amount">{formatAssetAmount(asset.trade.amount)} {asset.displayName}</span>
                      <span class="bucket-usd">{formatUSD(asset.trade.valueUSD)}</span>
                    {:else}
                      <span class="bucket-empty">—</span>
                    {/if}
                  </td>
                  <td class="amount-cell secured-cell">
                    {#if asset.secured.amount > 0}
                      <span class="bucket-amount">{formatAssetAmount(asset.secured.amount)} {asset.displayName}</span>
                      <span class="bucket-usd">{formatUSD(asset.secured.valueUSD)}</span>
                    {:else}
                      <span class="bucket-empty">—</span>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>

    {:else if activeTab === 'details'}
      <div class="balance-note">
        <div class="balance-note-head">
          <strong><span class="marker">▌</span> L1 BALANCES vs THORNODE</strong>
          <span class="balance-note-stat">{freshL1Checks}/{totalL1Checks} fresh · <span class:balance-alert={attentionRows.length > 0}>{attentionRows.length} lower</span> · {inFlightCount} in flight · {toleranceCount} fee noise</span>
          <button class="bracket-btn" aria-expanded={showMethod} on:click={() => showMethod = !showMethod}>{showMethod ? '[−] method' : '[?] method'}</button>
        </div>
        {#if showMethod}
          <p>Each chain's own balance is compared with THORNode's recorded inventory, both read at the same time. Lower balances are highlighted, including zero. Gaps covered by outbounds THORNode has queued but not yet observed are marked in flight, and gaps under 0.01% are treated as fee noise.</p>
          <p>Legacy router tokens show per-vault allowances, with the shared backing checked under Router custody. A missing or stale check does not show that funds are present.</p>
        {/if}
      </div>
      {#if attentionRows.length}
        <div class="vd-block vd-alert">
          <div class="vd-head"><strong><span class="marker">▌</span> LOWER THAN THORNODE</strong><span>{attentionRows.length} {attentionRows.length === 1 ? 'balance' : 'balances'}</span></div>
          <div class="vd-scroll">
            <table class="vd-table">
              <thead><tr><th scope="col">VAULT</th><th scope="col">ASSET</th><th scope="col" class="num">ON CHAIN</th><th scope="col" class="num">THORNODE</th><th scope="col" class="num">DIFFERENCE</th></tr></thead>
              <tbody>
                {#each attentionRows as row (`${row.vault.pub_key}:${row.coin.asset}`)}
                  <tr title={row.balance.detail}>
                    <th scope="row">{formatVaultName(row.vault.pub_key)}</th>
                    <td title={row.coin.asset}>{getAssetDisplayName(row.coin.asset)}</td>
                    <td class="num">{formatAssetAmount(fromBaseUnit(row.balance.amount))}</td>
                    <td class="num">{formatAssetAmount(fromBaseUnit(row.balance.expected))}</td>
                    <td class="num balance-alert">{formatDelta(row.balance)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      {/if}

      <div class="vd-block">
        <div class="vd-scroll">
          <table class="vd-table vd-vaults">
            <thead>
              <tr>
                <th scope="col">VAULT</th>
                <th scope="col" class="num">ON-CHAIN VALUE</th>
                <th scope="col" class="num">BOND</th>
                <th scope="col" class="num">TX IN / OUT</th>
                <th scope="col" class="num">SIGNERS</th>
                <th scope="col">BALANCE CHECKS</th>
              </tr>
            </thead>
            <tbody>
              {#each data.rawVaults as vault (vault.pub_key)}
                {@const summary = summarizeVaultBalances(vault, data.prices, balanceNow)}
                {@const open = openVaults.includes(vault.pub_key)}
                {@const unverified = summary.unavailable + summary.stale}
                {@const bond = calculateVaultBond(vault, data.nodesData)}
                <tr class="vd-vault-row" class:open on:click={() => toggleVault(vault.pub_key)}>
                  <th scope="row">
                    <button class="vd-toggle" aria-expanded={open} aria-label="Toggle details for Vault {formatVaultName(vault.pub_key)}"
                      on:click|stopPropagation={() => toggleVault(vault.pub_key)}>{open ? '▾' : '▸'}</button>
                    <span class="vd-name">{formatVaultName(vault.pub_key)}</span>
                    {#if vault.status !== 'ActiveVault'}<span class="vd-tag warn">RETIRING</span>{/if}
                  </th>
                  <td class="num strong">{summary.fresh ? formatUSDCompact(summary.valueUSD) : '—'}</td>
                  <td class="num">{formatNumber(Math.floor(bond), { maximumFractionDigits: 0 })} ᚱ <em>{formatUSDCompact(calculateVaultBondUSD(bond))}</em></td>
                  <td class="num">{(vault.inbound_tx_count || 0).toLocaleString()} / {(vault.outbound_tx_count || 0).toLocaleString()}</td>
                  <td class="num">{vault.membership?.length || 0}</td>
                  <td>
                    {#if summary.shortfalls}<span class="vd-tag err">{summary.shortfalls} LOWER</span>{/if}
                    {#if unverified}<span class="vd-tag warn">{unverified} UNVERIFIED</span>{/if}
                    {#if summary.inFlight}<span class="vd-tag" title="The chain already shows these sends; THORNode subtracts them once it observes the outbound.">{summary.inFlight} IN FLIGHT</span>{/if}
                    {#if !summary.shortfalls && !unverified}<span class="vd-tag ok">ALL {summary.total} MATCH</span>
                    {:else}<em>{summary.fresh - summary.shortfalls} of {summary.total} match</em>{/if}
                  </td>
                </tr>
                {#if open}
                  {@const coins = getVisibleVaultCoins(vault, data.prices).map((coin) => ({ coin, balance: describeBalance(coin, balanceNow) }))}
                  {@const flagged = coins.filter(({ balance }) => !balance.fresh || balance.shortfall)}
                  {@const shown = balanceView === 'all' ? coins : flagged}
                  <tr class="vd-detail-row">
                    <td colspan="6">
                      <div class="vd-detail" transition:slide={{ duration: 160 }}>
                        <div class="vd-col">
                          <div class="vd-sub">
                            <span>BALANCES</span>
                            <span class="vd-switch" role="group" aria-label="Balances shown">
                              <button class:active={balanceView === 'attention'} aria-pressed={balanceView === 'attention'} on:click={() => balanceView = 'attention'}>NEEDS A LOOK {flagged.length}</button>
                              <button class:active={balanceView === 'all'} aria-pressed={balanceView === 'all'} on:click={() => balanceView = 'all'}>ALL {coins.length}</button>
                            </span>
                          </div>
                          {#if shown.length}
                            <div class="vd-scroll">
                              <table class="vd-table vd-balances">
                                <thead><tr><th scope="col">ASSET</th><th scope="col" class="num">ON CHAIN</th><th scope="col" class="num">THORNODE</th><th scope="col" class="num">DIFFERENCE</th><th scope="col">CHECK</th></tr></thead>
                                <tbody>
                                  {#each shown as { coin, balance } (coin.asset)}
                                    {@const explorer = getVaultExplorerUrl(vault, coin.asset)}
                                    <tr title={balance.detail}>
                                      <th scope="row" title={coin.asset}>
                                        {#if getAssetLogo(coin.asset)}<img src={getAssetLogo(coin.asset)} alt="" class="vd-logo" on:error={handleIconError} />{/if}
                                        {#if explorer}<a href={explorer} target="_blank" rel="noopener noreferrer">{getAssetDisplayName(coin.asset)}</a>{:else}{getAssetDisplayName(coin.asset)}{/if}
                                      </th>
                                      <td class="num">{balance.amount == null ? '—' : formatAssetAmount(fromBaseUnit(balance.amount))}</td>
                                      <td class="num">{balance.expected == null ? '—' : formatAssetAmount(fromBaseUnit(balance.expected))}</td>
                                      <td class="num" class:balance-alert={balance.fresh && balance.shortfall}>{formatDelta(balance)}</td>
                                      <td>
                                        {#if balance.fresh && balance.shortfall}<span class="vd-tag err">LOWER</span>
                                        {:else if !balance.fresh}<span class="vd-tag warn">{balance.label.replace('L1 ', '').toUpperCase()}</span>
                                        {:else if balance.inFlight}<span class="vd-tag" title="Covered by outbounds THORNode has queued but not yet observed on chain.">OUTBOUND IN FLIGHT</span>
                                        {:else if balance.withinTolerance}<span class="vd-tag">FEE NOISE</span>{/if}
                                      </td>
                                    </tr>
                                  {/each}
                                </tbody>
                              </table>
                            </div>
                          {:else}
                            <p class="vd-empty">All {coins.length} balances match THORNode.</p>
                          {/if}
                          {#if summary.unpriced}<p class="vd-empty">{summary.unpriced} non-pool {summary.unpriced === 1 ? 'asset has' : 'assets have'} no price and {summary.unpriced === 1 ? 'is' : 'are'} left out of the value.</p>{/if}
                        </div>

                        <div class="vd-col">
                          <div class="vd-sub"><span>ADDRESSES</span></div>
                          <div class="vd-addresses">
                            {#each vault.addresses as addr (`${addr.chain}:${addr.address}`)}
                              {@const chain = addr.chain.split('.')[0]}
                              <div class="vd-addr">
                                <img src={getChainIcon(chain)} alt="" class="vd-logo" on:error={handleIconError} />
                                <span class="vd-chain">{chain}</span>
                                <button on:click={() => copyToClipboard(addr.address, `${addr.chain} address`)} title="Copy {addr.address}">{shortenAddress(addr.address, 20)}</button>
                                {#if chainExplorers[chain]}<button class="vd-out" on:click={() => openExplorer(chain, addr.address)} aria-label="Open {chain} address in explorer">↗</button>{/if}
                              </div>
                            {/each}
                          </div>
                          <div class="vd-sub"><span>KEYS</span></div>
                          <div class="vd-keys">
                            <button on:click={() => copyToClipboard(vault.pub_key, 'ECDSA pubkey')} title="Copy ECDSA public key">ECDSA {shortenAddress(vault.pub_key)}</button>
                            {#if vault.pub_key_eddsa}<button on:click={() => copyToClipboard(vault.pub_key_eddsa, 'EdDSA pubkey')} title="Copy EdDSA public key">EdDSA {shortenAddress(vault.pub_key_eddsa)}</button>{/if}
                          </div>
                          <div class="vd-sub"><span>SIGNERS</span><span>{vault.membership?.length || 0}</span></div>
                          <div class="vd-signers">
                            {#each getVaultSignerNodes(vault) as signer (signer.pubkey)}
                              {#if signer.nodeAddress}
                                <a href={getNodeExplorerUrl(signer.nodeAddress)} target="_blank" rel="noopener noreferrer" title={signer.nodeAddress}>{signer.suffix}</a>
                              {:else}
                                <span title={signer.pubkey}>{signer.suffix}</span>
                              {/if}
                            {/each}
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          </table>
        </div>
      </div>

      {#if data.routerChecks.length}
        <details class="router-checks" open={routerShortfalls.length > 0}>
          <summary class:balance-alert={routerShortfalls.length > 0}>
            Router custody · {routerShortfalls.length} shortfalls · {routerUnavailable.length} unavailable / stale · {data.routerChecks.length} checks
          </summary>
          {#each data.routerChecks as check (`${check.chain}:${check.router}:${check.asset}`)}
            {@const checkStatus = routerCheckStatus(check, balanceNow)}
            <div class="router-check-row" class:balance-alert={checkStatus === 'shortfall'} title={check.error || `${check.provider} · block ${check.block} · ${check.observed_at}`}>
              <span>{getAssetDisplayName(check.asset)} · {check.chain}</span>
              <span>{checkStatus === 'covered' ? 'Covers listed allowances' : checkStatus}</span>
              {#if check.actual_amount != null}
                <span>Held {formatAssetAmount(fromBaseUnit(check.actual_amount))} / owed {formatAssetAmount(fromBaseUnit(check.allowance_amount))}</span>
              {/if}
              <a href={chainExplorers[check.chain] + check.router} target="_blank" rel="noopener noreferrer">Router ↗</a>
            </div>
          {/each}
        </details>
      {/if}
    {/if}
  {/if}

  <!-- Tooltip -->

  <Toast message={toastMessage} visible={showToast} on:hide={() => showToast = false} />
</div>

<style>
  /* ---- WRAPPER ---- */
  .ve {
    --ve-pooled: #00cc66;
    --ve-trade: #5588cc;
    --ve-secured: #d4a017;
    width: 100%;
    max-width: 1440px;
    margin: 0 auto;
    padding: 16px 0 48px;
    display: flex;
    flex-direction: column;
    gap: 0;
    font-family: 'DM Sans', -apple-system, sans-serif;
    color: var(--term-text-body, #e8e8e8);
    position: relative;
  }

  .loading-wrap, .error-wrap {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 60px 20px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    color: var(--term-text-3);
  }

  /* ---- PAGE HEADER ---- */
  .cmd-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font: 12px var(--term-font-mono);
    color: var(--term-text-3);
    margin-bottom: 10px;
  }
  .cmd-left, .cmd-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .cmd-prompt { color: var(--term-accent); font-weight: 700; }
  .cmd-verb { color: var(--term-text); font-weight: 700; }
  .cmd-asof { font-size: 11px; color: var(--term-text-2); letter-spacing: 0.04em; }
  .bracket-btn {
    font: 600 11px var(--term-font-mono);
    letter-spacing: 0.06em;
    color: var(--term-text-2);
    background: transparent;
    border: 1px solid var(--term-border);
    border-radius: 0;
    padding: 5px 9px;
    cursor: pointer;
  }
  .bracket-btn:hover:not(:disabled) { color: var(--term-accent); border-color: var(--term-accent); }
  .bracket-btn:disabled { cursor: wait; color: var(--term-text-3); }
  .bracket-btn:focus-visible, .tab-btn:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 2px; }
  .b-char { color: var(--term-text-3); }
  .b-key { color: var(--term-accent); }
  .page-title {
    margin: 0 0 16px;
    font: 800 26px/1.1 var(--term-font-mono);
    letter-spacing: 0.06em;
    color: var(--term-text);
  }
  .cursor { color: var(--term-accent); animation: ve-blink 1s steps(2, start) infinite; }
  @keyframes ve-blink { 50% { opacity: 0; } }
  .marker { color: var(--term-accent); font-family: var(--term-font-mono); }

  /* The app sets DM Sans on every element, so structural text opts in to mono. */
  .cmd-head *, .custody *, .tab-bar *, .assets-heading *, .balance-note-head * { font-family: var(--term-font-mono); }

  /* ---- CUSTODY SUMMARY CARDS ---- */
  .custody {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    margin-bottom: 16px;
  }
  .custody-card {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 6px;
    padding: 18px 20px;
    border-right: 1px solid var(--term-border);
    min-width: 0;
  }
  .custody-card:last-child { border-right: none; }
  .custody-value {
    font: 800 30px/1 var(--term-font-mono);
    color: var(--term-text);
    font-variant-numeric: tabular-nums;
  }
  .custody-total .custody-value { font-size: 32px; }
  .custody-label { font: 600 12px var(--term-font-mono); letter-spacing: 0.08em; color: var(--term-text-2); text-transform: uppercase; }
  .custody-meta { font: 11px var(--term-font-mono); color: var(--term-text-3); margin-top: 2px; font-variant-numeric: tabular-nums; }
  .split-legend {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 10px 28px;
    font: 600 16px/1.2 var(--term-font-mono);
    color: var(--term-text-2);
    font-variant-numeric: tabular-nums;
  }
  .split-legend li { display: inline-flex; align-items: baseline; gap: 8px; white-space: nowrap; }
  .split-legend i { width: 12px; height: 12px; display: inline-block; align-self: center; flex-shrink: 0; }
  .split-legend strong { color: var(--term-text); font-size: 20px; font-weight: 800; }

  /* ---- TAB BAR ---- */
  .tab-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
  .tab-btn {
    font: 700 11.5px var(--term-font-mono);
    letter-spacing: 0.08em;
    color: var(--term-text-3);
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    border-radius: 0;
    padding: 7px 12px;
    cursor: pointer;
  }
  .tab-btn:hover { color: var(--term-text); }
  .tab-active { color: var(--term-accent); border-color: var(--term-accent); background: var(--term-accent-soft); }
  .tab-count { font-weight: 500; color: var(--term-text-3); margin-left: 4px; }
  .tab-count.alert { color: var(--term-error, #e05260); }

  /* ---- POOL SECTIONS ---- */
  .pools-grid {
    border: 1px solid var(--term-border);
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    gap: 1px;
    background: var(--term-border);
  }
  .pool-section { background: var(--term-surface); min-width: 0; }
  .pool-section * { font-family: var(--term-font-mono); }
  .pool-header { display: flex; align-items: center; gap: 9px; padding: 14px 16px 0; }
  .pool-icon { width: 20px; height: 20px; border-radius: 50%; }
  .pool-name { font-size: 13px; font-weight: 700; letter-spacing: 0.05em; color: var(--term-text); text-decoration: none; }
  .pool-name:hover { color: var(--term-accent); }
  .pool-inactive-badge {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 2px 6px;
    background: rgba(212, 160, 23, 0.15);
    color: #d4a017;
    border: 1px solid rgba(212, 160, 23, 0.3);
  }
  .pool-total { margin-left: auto; font-size: 13px; font-weight: 700; color: var(--term-text); }

  /* ---- MOSAIC: a square whose width is split by vault and height by balance type ---- */
  .mosaic-wrap { --gutter: 84px; padding: 10px 16px 18px; max-width: 440px; margin: 0 auto; }
  .mosaic-cols { display: grid; gap: 0 2px; height: 48px; margin-left: var(--gutter); }
  .mosaic-col { position: relative; min-width: 0; }
  .mosaic-body { display: flex; }
  .mosaic-rows { width: var(--gutter); flex: 0 0 var(--gutter); display: flex; flex-direction: column; gap: 2px; }
  .mosaic-row-label { position: relative; min-height: 0; }

  /* Labels are absolutely placed inside fixed tracks: swapping a label for its
     hover total changes no box size, so the square never shifts. */
  .axis-label, .axis-total {
    position: absolute;
    display: flex;
    flex-direction: column;
    font-size: 11px;
    line-height: 1.25;
    white-space: nowrap;
    color: var(--term-text-3);
    font-variant-numeric: tabular-nums;
  }
  .mosaic-col .axis-label, .mosaic-col .axis-total { left: 50%; bottom: 5px; transform: translateX(-50%); align-items: center; }
  .mosaic-row-label .axis-label, .mosaic-row-label .axis-total { right: 10px; top: 50%; transform: translateY(-50%); align-items: flex-end; }
  .axis-label b, .axis-label a, .axis-total b { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; color: var(--term-text-2); text-decoration: none; }
  .axis-label a:hover { color: var(--term-accent); }
  .axis-label em { font-style: normal; }
  .axis-label i, .axis-total i { width: 7px; height: 7px; display: inline-block; }
  .axis-total { z-index: 2; color: var(--term-text-2); }
  .axis-total b, .axis-total strong { color: var(--term-text); }
  .axis-total strong { font-weight: 700; color: var(--term-accent); }
  /* While a cell is hovered only its own row and column speak. */
  .mosaic-wrap.hovering .axis-label { visibility: hidden; }

  .mosaic { flex: 1; min-width: 0; aspect-ratio: 1; display: flex; flex-direction: column; gap: 2px; }
  .mosaic-row { display: flex; gap: 2px; min-height: 2px; }
  .mosaic-cell { min-width: 0; opacity: 0.62; cursor: crosshair; }
  .mosaic-wrap.hovering .mosaic-cell { opacity: 0.25; }
  .mosaic-wrap.hovering .mosaic-cell.lit { opacity: 0.7; }
  .mosaic-wrap.hovering .mosaic-cell.cell-active { opacity: 1; outline: 2px solid rgba(255, 255, 255, 0.55); outline-offset: -2px; }

  /* ---- ASSETS TAB ---- */
  .assets-panel {
    border: 1px solid var(--term-border);
    background: #0a0a0a;
    min-width: 0;
  }

  .assets-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 24px;
    padding: 14px 16px;
    border-bottom: 1px solid var(--term-border);
  }
  .assets-heading h2 {
    margin: 0;
    font: 700 12px var(--term-font-mono);
    letter-spacing: 0.1em;
    color: var(--term-text);
  }

  .assets-table-wrap {
    width: 100%;
    overflow-x: auto;
  }

  .assets-table {
    width: 100%;
    min-width: 690px;
    border-collapse: collapse;
    table-layout: fixed;
    font-family: 'JetBrains Mono', monospace;
  }

  .assets-table th,
  .assets-table td {
    border-right: 1px solid #161616;
    border-bottom: 1px solid #161616;
    text-align: left;
  }

  .assets-table th:last-child,
  .assets-table td:last-child {
    border-right: 0;
  }

  .assets-table th {
    position: sticky;
    top: 0;
    z-index: 2;
    padding: 9px 14px;
    background: #0d0d0d;
    color: var(--term-text-4);
    font-size: 11px;
    line-height: 1.4;
    font-weight: 700;
    letter-spacing: 0.1em;
    white-space: nowrap;
  }

  .assets-table th:first-child { width: 154px; z-index: 3; }
  .assets-table th:first-child, .assets-table td:first-child { position: sticky; left: 0; }
  .assets-table th.pooled-col { color: #008844; }
  .assets-table th.trade-col { color: #456faa; }
  .assets-table th.secured-col { color: #9a7511; }

  .assets-table td {
    padding: 11px 14px;
    background: #0a0a0a;
    vertical-align: middle;
  }

  .assets-table tbody tr:hover td {
    background: #0e0e0e;
  }

  .asset-identity {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .custody-asset-logo {
    width: 24px;
    height: 24px;
    flex: 0 0 24px;
    border-radius: 50%;
    object-fit: contain;
  }

  .asset-identity-text {
    min-width: 0;
  }

  .asset-name-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .asset-name-row a {
    color: var(--term-text-body);
    font-size: 12px;
    font-weight: 700;
    text-decoration: none;
  }

  .asset-name-row a:hover { color: #00cc66; }

  .asset-code {
    display: block;
    max-width: 100%;
    margin-top: 3px;
    overflow: hidden;
    color: var(--term-text-5);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .amount-cell {
    overflow-wrap: anywhere;
  }

  @media (max-width: 1100px) {
    .assets-table th, .assets-table td { padding-inline: 8px; }
    .assets-table th:first-child { width: 134px; }
    .asset-identity { gap: 7px; }
  }

  .bucket-amount,
  .bucket-usd {
    display: block;
  }

  .bucket-amount {
    color: var(--term-text-4, #bcbcbc);
    font-size: 11px;
    font-weight: 600;
  }

  .bucket-usd {
    margin-top: 3px;
    color: var(--term-text-4);
    font-size: 11px;
  }

  .total-cell .bucket-amount { color: var(--term-text-body, #e8e8e8); }
  .total-cell .bucket-usd { color: var(--term-text-3); }
  .pooled-cell .bucket-amount { color: #00cc66; }
  .trade-cell .bucket-amount { color: #5588cc; }
  .secured-cell .bucket-amount { color: #d4a017; }

  .bucket-empty {
    color: var(--term-text-6);
    font-size: 12px;
  }

  /* ---- VAULT DETAILS TAB ---- */
  .vd-block { border: 1px solid var(--term-border); background: var(--term-surface); margin-bottom: 12px; }
  .vd-block *, .router-checks * { font-family: var(--term-font-mono); }
  .vd-alert { border-color: var(--term-error, #e05260); }
  .vd-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; padding: 12px 16px; font-size: 12px; letter-spacing: 0.1em; color: var(--term-text); }
  .vd-head span { font-size: 11px; letter-spacing: 0.04em; color: var(--term-text-3); }
  .vd-scroll { overflow-x: auto; }
  .vd-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .vd-table th, .vd-table td { padding: 10px 16px; text-align: left; font-weight: 400; border-top: 1px solid var(--term-border-faint); color: var(--term-text-2); }
  .vd-table thead th { border-top: none; font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: var(--term-text-3); }
  .vd-table .num { text-align: right; }
  .vd-table .strong, .vd-table tbody th { color: var(--term-text); font-weight: 600; }
  .vd-table em { font-style: normal; color: var(--term-text-3); margin-left: 6px; }
  .vd-table a { color: inherit; text-underline-offset: 3px; }
  .vd-table a:hover { color: var(--term-accent); }
  .vd-vault-row { cursor: pointer; }
  .vd-vault-row:hover, .vd-vault-row.open { background: var(--term-surface-hover, #0d0d0d); }
  .vd-vault-row th { display: flex; align-items: center; gap: 8px; }
  .vd-name { font-size: 14px; font-weight: 700; letter-spacing: 0.04em; }
  .vd-toggle { background: none; border: none; padding: 0 2px; color: var(--term-accent); font-size: 12px; cursor: pointer; }
  .vd-toggle:focus-visible, .vd-detail button:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 2px; }
  .vd-tag { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: 0.06em; padding: 2px 6px; border: 1px solid var(--term-border); color: var(--term-text-3); }
  .vd-tag.ok { color: var(--term-accent); border-color: rgba(24, 224, 120, 0.35); }
  .vd-tag.warn { color: var(--term-amber); border-color: rgba(242, 190, 54, 0.4); }
  .vd-tag.err { color: var(--term-error, #e05260); border-color: var(--term-error, #e05260); }
  .vd-detail-row > td { padding: 0; border-top: none; }
  .vd-detail { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr); gap: 24px; padding: 4px 16px 20px 40px; background: var(--term-surface-inset, #060606); border-top: 1px solid var(--term-border-faint); white-space: normal; }
  .vd-col { min-width: 0; }
  .vd-sub { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 14px 0 8px; font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: var(--term-text-3); }
  .vd-switch { display: inline-flex; border: 1px solid var(--term-border); }
  .vd-switch button { background: transparent; border: none; border-right: 1px solid var(--term-border); padding: 4px 9px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; color: var(--term-text-3); cursor: pointer; }
  .vd-switch button:last-child { border-right: none; }
  .vd-switch button.active { color: var(--term-accent); background: var(--term-accent-soft); }
  .vd-balances th, .vd-balances td { padding: 7px 10px; }
  .vd-balances tbody th { display: flex; align-items: center; gap: 7px; font-weight: 600; }
  .vd-logo { width: 15px; height: 15px; flex: 0 0 15px; object-fit: contain; }
  .vd-empty { margin: 8px 0 0; font-size: 12px; color: var(--term-text-3); }
  .vd-addresses { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 2px 16px; }
  .vd-addr { display: grid; grid-template-columns: 15px 44px minmax(0, 1fr) auto; align-items: center; gap: 8px; font-size: 11.5px; padding: 3px 0; }
  .vd-chain { color: var(--term-text-2); font-weight: 600; }
  .vd-addr button, .vd-keys button { background: none; border: none; padding: 0; text-align: left; font-size: 11.5px; color: var(--term-text-3); cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vd-addr button:hover, .vd-keys button:hover { color: var(--term-accent); }
  .vd-keys { display: flex; flex-wrap: wrap; gap: 4px 20px; }
  .vd-signers { display: flex; flex-wrap: wrap; gap: 4px; }
  .vd-signers a, .vd-signers span { font-size: 11px; padding: 2px 5px; border: 1px solid var(--term-border-faint); color: var(--term-text-3); text-decoration: none; }
  .vd-signers a:hover { color: var(--term-accent); border-color: var(--term-accent); }

  .balance-note, .router-checks {
    padding: 16px;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    color: var(--term-text-body, #e8e8e8);
    font-size: 13px;
  }
  .balance-note, .router-checks { border: 1px solid var(--term-border); margin-bottom: 12px; background: var(--term-surface); }
  .balance-note-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
  .balance-note-head strong { font-size: 12px; letter-spacing: 0.1em; }
  .balance-note-stat { font: 11px var(--term-font-mono); color: var(--term-text-3); margin-right: auto; }
  .balance-note p { max-width: 90ch; color: var(--term-text-2); }
  .balance-note strong, .router-checks summary { font-family: 'JetBrains Mono', monospace; }
  .balance-note p { margin: 8px 0 0; line-height: 1.55; }
  .router-checks summary { cursor: pointer; font-size: 12px; }
  .router-check-row { display: flex; flex-wrap: wrap; gap: 8px 16px; padding: 8px 0; border-bottom: 1px solid #1a1a1a; font: 11px 'JetBrains Mono', monospace; }
  .router-check-row a { color: var(--term-text-body, #e8e8e8); }
  .balance-alert { color: var(--term-error, #e05260); }

  /* ---- RESPONSIVE ---- */
  @media (max-width: 980px) {
    .custody { grid-template-columns: repeat(6, minmax(0, 1fr)); }
    .custody-card { padding: 14px 16px; }
    .custody-card:nth-child(1),
    .custody-card:nth-child(2) {
      grid-column: span 3;
      border-bottom: 1px solid var(--term-border);
    }
    .custody-card:nth-child(2) { border-right: none; }
    .custody-card:nth-child(3),
    .custody-card:nth-child(4),
    .custody-card:nth-child(5) {
      grid-column: span 2;
      border-bottom: none;
    }
    .custody-card:nth-child(5) { border-right: none; }
  }

  @media (max-width: 900px) {
    .vd-detail { grid-template-columns: 1fr; gap: 0; padding-left: 16px; }
  }

  @media (max-width: 600px) {
    .custody { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .custody-card:nth-child(1) {
      grid-column: span 2;
      border-right: none;
      border-bottom: 1px solid var(--term-border);
    }
    .custody-card:nth-child(2),
    .custody-card:nth-child(3),
    .custody-card:nth-child(4),
    .custody-card:nth-child(5) {
      grid-column: span 1;
    }
    .custody-card:nth-child(2),
    .custody-card:nth-child(4) { border-right: 1px solid var(--term-border); }
    .custody-card:nth-child(3),
    .custody-card:nth-child(5) { border-right: none; }
    .custody-card:nth-child(2),
    .custody-card:nth-child(3) { border-bottom: 1px solid var(--term-border); }
    .custody-card:nth-child(4),
    .custody-card:nth-child(5) { border-bottom: none; }
    .split-legend { font-size: 14px; gap: 8px 18px; }
    .split-legend strong { font-size: 16px; }
    .page-title { font-size: 22px; }
    .ve { padding-inline: 10px; }
    .pools-grid { grid-template-columns: minmax(0, 1fr); }
    .pool-header { flex-wrap: wrap; padding-inline: 10px; }
    .pool-name { overflow-wrap: anywhere; }
    .mosaic-wrap { --gutter: 70px; padding-inline: 8px; }
    .mosaic-col { container-type: inline-size; }
    @container (max-width: 30px) {
      .mosaic-col .axis-label { writing-mode: vertical-rl; flex-direction: column-reverse; font-size: 10px; }
      .mosaic-col .axis-label em { display: none; }
    }
    .custody-card { padding: 12px 10px; }
    .custody-value, .custody-total .custody-value { font-size: clamp(20px, 6vw, 24px); }
    .tab-btn, .bracket-btn { min-height: 40px; }
    .vd-sub { flex-wrap: wrap; }
  }
</style>
