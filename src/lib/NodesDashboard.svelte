<script>
  import './styles/explorer-mobile.css';
  import { onDestroy, onMount } from 'svelte';
  import ipInfoData from '../../public/ip-info.json';
  import { formatLocalDateTime, formatLocalTime } from './utils/datetime.js';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { fetchSharedVisitorData } from './api/visitor-data.js';
  import { fetchNetworkSnapshot, fetchStatusLive } from './status/api.js';
  import {
    NODE_TABS,
    QUICK_FILTERS,
    filterNodes,
    formatCompactRune,
    formatCompactUsd,
    formatCountdownTimer,
    formatDurationShort,
    formatWholeRune,
    normalizeNodesDashboard,
    sortNodes
  } from './nodes/model.js';

  const REFRESH_INTERVAL_MS = 60_000;
  const SSE_JITTER_MAX_MS = 350;
  const STAR_STORAGE_KEY = 'boonetools-starred-nodes';
  const LEGACY_STAR_STORAGE_KEY = 'thorchain-starred-nodes';
  const PREFS_STORAGE_KEY = 'boonetools-nodes-prefs';
  const WATCHED_MODELS = ['thornode-core:v1', 'status-live:v1', 'node-votes-summary:v1'];

  const VAULT_COLORS = [
    '#00cc66',
    '#5588cc',
    '#d4a017',
    '#39b8a8',
    '#c97a40',
    '#8aa6cc',
    '#7ab855',
    '#cc6677'
  ];

  let snapshot = null;
  let statusLive = null;
  let vaultSnapshot = null;
  let bondPrograms = null;
  let liveHead = null;
  let nowMs = Date.now();
  let tickMs = Date.now();
  let loading = true;
  let refreshing = false;
  let error = '';
  let paused = false;
  let destroyed = false;

  let hoverTip = null;

  let activeTab = 'active';
  let quickFilter = 'all';
  let viewportWidth;
  let searchTerm = '';
  let ispFilter = '';
  let versionFilter = '';
  let countryFilter = '';
  let sortField = 'slashPoints';
  let sortDirection = 'asc';
  let currencyMode = 'rune';
  let yieldMode = 'apr';
  let viewMode = 'compact';
  let showBreakdown = true;

  let starredNodes = new Set();
  let expandedAddresses = new Set();
  let copiedKey = '';
  let copiedTimer = null;

  let streamState = {
    status: 'closed',
    liveHintsEnabled: false,
    enabledModels: []
  };
  let liveStream = null;
  let refreshPoll = null;
  let clockTimer = null;
  let countdownTimer = null;
  let sseRefreshTimer = null;
  let requestSeq = 0;

  function readStorage(key) {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(key, value) {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Ignore restricted storage environments.
    }
  }

  function loadPersistedState() {
    const rawStars = readStorage(STAR_STORAGE_KEY) || readStorage(LEGACY_STAR_STORAGE_KEY);
    if (rawStars) {
      try {
        const parsed = JSON.parse(rawStars);
        if (Array.isArray(parsed)) {
          starredNodes = new Set(parsed.filter((v) => typeof v === 'string' && v));
        }
      } catch {
        // Ignore malformed saved stars.
      }
    }

    const rawPrefs = readStorage(PREFS_STORAGE_KEY);
    if (rawPrefs) {
      try {
        const parsed = JSON.parse(rawPrefs);
        if (parsed?.currencyMode === 'usd' || parsed?.currencyMode === 'rune') currencyMode = parsed.currencyMode;
        if (parsed?.yieldMode === 'apy' || parsed?.yieldMode === 'apr') yieldMode = parsed.yieldMode;
        if (parsed?.viewMode === 'matrix' || parsed?.viewMode === 'compact') viewMode = parsed.viewMode;
        if (typeof parsed?.showBreakdown === 'boolean') showBreakdown = parsed.showBreakdown;
      } catch {
        // Ignore malformed prefs.
      }
    }
  }

  // Hydrate saved per-viewer preferences before first render to avoid layout flash.
  loadPersistedState();

  function savePrefs() {
    writeStorage(
      PREFS_STORAGE_KEY,
      JSON.stringify({ currencyMode, yieldMode, viewMode, showBreakdown })
    );
  }

  function toggleStar(address) {
    const next = new Set(starredNodes);
    if (next.has(address)) next.delete(address);
    else next.add(address);
    starredNodes = next;
    writeStorage(STAR_STORAGE_KEY, JSON.stringify([...next]));
  }

  function toggleExpand(address) {
    const next = new Set(expandedAddresses);
    if (next.has(address)) next.delete(address);
    else next.add(address);
    expandedAddresses = next;
  }

  function handleSort(field) {
    if (sortField === field) {
      sortDirection = sortDirection === 'desc' ? 'asc' : 'desc';
    } else {
      sortField = field;
      sortDirection = ['nodeAddress', 'isp', 'country', 'operator', 'vault', 'slashPoints'].includes(field) ? 'asc' : 'desc';
    }
  }

  function sortIndicator(field, activeField, activeDir) {
    if (activeField !== field) return '';
    return activeDir === 'asc' ? ' ▲' : ' ▼';
  }

  function setIspFilter(group) {
    ispFilter = ispFilter === group ? '' : group;
    if (ispFilter && activeTab !== 'active' && activeTab !== 'all') activeTab = 'active';
  }

  function setVersionFilter(ver) {
    versionFilter = versionFilter === ver ? '' : ver;
    if (versionFilter && activeTab !== 'active' && activeTab !== 'all') activeTab = 'active';
  }

  function setCountryFilter(code) {
    countryFilter = countryFilter === code ? '' : code;
    if (countryFilter && activeTab !== 'active' && activeTab !== 'all') activeTab = 'active';
  }

  function jumpToNode(address, targetTab = 'active') {
    activeTab = targetTab;
    quickFilter = 'all';
    ispFilter = '';
    versionFilter = '';
    countryFilter = '';
    searchTerm = address.slice(-4);
    const next = new Set(expandedAddresses);
    next.add(address);
    expandedAddresses = next;
  }

  function clearAllFilters() {
    searchTerm = '';
    quickFilter = 'all';
    ispFilter = '';
    versionFilter = '';
    countryFilter = '';
  }

  async function copyText(text, key) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      copiedKey = key;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copiedKey = '';
      }, 1500);
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
  }

  async function loadData({ silent = false, forceRefresh = false } = {}) {
    if (destroyed) return;
    const seq = ++requestSeq;
    if (!silent) loading = snapshot === null;
    refreshing = true;
    if (!silent) error = '';

    try {
      const [snapResult, statusResult, vaultResult] = await Promise.allSettled([
        fetchNetworkSnapshot({ forceRefresh }),
        fetchStatusLive({ revalidate: forceRefresh }),
        fetchSharedVisitorData('/vault-explorer-snapshot', { forceRefresh })
      ]);

      if (destroyed || seq !== requestSeq) return;

      if (snapResult.status === 'fulfilled' && snapResult.value) {
        snapshot = snapResult.value;
        error = '';
      } else if (!snapshot) {
        error = snapResult.status === 'rejected'
          ? (snapResult.reason?.message || 'Failed to load THORChain node snapshot')
          : 'Node snapshot response was empty';
      }

      if (statusResult.status === 'fulfilled' && statusResult.value) {
        statusLive = statusResult.value;
      }

      if (vaultResult.status === 'fulfilled' && vaultResult.value) {
        vaultSnapshot = vaultResult.value;
      }

      // Dev-only fallback: when Vite dev talks to a pre-deploy API without
      // brune_nodes / runebond_nodes / upgrade_proposals in /network-snapshot,
      // hydrate via dev middleware.
      if (
        import.meta.env.DEV
        && snapshot
        && (!snapshot.brune_nodes
          || !Array.isArray(snapshot.runebond_nodes)
          || snapshot.runebond_nodes.length === 0
          || !Array.isArray(snapshot.upgrade_proposals))
      ) {
        try {
          const res = await fetch('/__dev/nodes-bond-programs');
          if (!destroyed && res.ok) {
            bondPrograms = await res.json();
          }
        } catch {
          // Optional enrichment in dev; ignore transient proxy failures.
        }
      }
      nowMs = Date.now();
      tickMs = nowMs;
    } catch (err) {
      if (destroyed || seq !== requestSeq) return;
      if (!snapshot) error = err?.message || 'Failed to load node data';
    } finally {
      if (!destroyed && seq === requestSeq) {
        loading = false;
        refreshing = false;
      }
    }
  }

  function scheduleSseRefresh() {
    if (destroyed || paused || sseRefreshTimer) return;
    const jitter = Math.floor(Math.random() * SSE_JITTER_MAX_MS);
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      if (!destroyed && !paused) {
        loadData({ silent: true, forceRefresh: true });
      }
    }, jitter);
  }

  function togglePause() {
    paused = !paused;
    if (!paused) {
      loadData({ silent: true, forceRefresh: true });
    }
  }

  function handleWindowKeydown(event) {
    const tag = event.target?.tagName?.toLowerCase();
    const inInput = tag === 'input' || tag === 'textarea' || event.target?.isContentEditable;
    if (event.key === 'Escape') {
      hoverTip = null;
      if (searchTerm || ispFilter || versionFilter || countryFilter || quickFilter !== 'all') {
        clearAllFilters();
      } else if (expandedAddresses.size > 0) {
        expandedAddresses = new Set();
      }
      return;
    }
    if (inInput || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'p' || event.key === 'P') {
      event.preventDefault();
      togglePause();
      return;
    }
    if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      loadData({ silent: true, forceRefresh: true });
    }
  }

  onMount(() => {
    loadPersistedState();

    // Subscribe to the shared live stream BEFORE initial load so we never miss a revision.
    liveStream = subscribeLiveStream({
      models: WATCHED_MODELS,
      onHead: (head) => {
        if (destroyed || paused || !head?.height) return;
        const nextHeight = Number(head.height);
        const prevHeight = Number(liveHead?.height || 0);
        if (!Number.isFinite(nextHeight) || nextHeight <= prevHeight) return;
        liveHead = head;
        nowMs = Date.now();
        tickMs = nowMs;
      },
      onModelReady: (evt) => {
        if (destroyed || paused) return;
        if (evt?.model === 'thornode-core:v1' || evt?.model === 'status-live:v1') {
          scheduleSseRefresh();
        }
      },
      onReset: () => {
        if (!destroyed && !paused) scheduleSseRefresh();
      },
      onStateChange: (next) => {
        if (!destroyed) streamState = next;
      }
    });

    loadData({ silent: false, forceRefresh: false });

    refreshPoll = createVisiblePoll(
      () => {
        if (!paused) loadData({ silent: true, forceRefresh: false });
      },
      REFRESH_INTERVAL_MS
    );

    clockTimer = setInterval(() => {
      if (!paused) nowMs = Date.now();
    }, 15_000);

    countdownTimer = setInterval(() => {
      if (!paused && model?.scheduledUpgrades?.length > 0) {
        tickMs = Date.now();
      }
    }, 1_000);

    window.addEventListener('keydown', handleWindowKeydown);
    window.addEventListener('scroll', hideTooltip, true);
  });

  onDestroy(() => {
    destroyed = true;
    liveStream?.close?.();
    refreshPoll?.stop?.();
    if (clockTimer) clearInterval(clockTimer);
    if (countdownTimer) clearInterval(countdownTimer);
    if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
    if (copiedTimer) clearTimeout(copiedTimer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleWindowKeydown);
      window.removeEventListener('scroll', hideTooltip, true);
    }
  });

  $: model = snapshot
    ? normalizeNodesDashboard({ snapshot, statusLive, vaultSnapshot, ipInfo: ipInfoData, liveHead, bondPrograms, nowMs })
    : null;

  $: hasVaultData = Boolean(model?.nodes?.some((n) => n.currentVault));

  $: filteredNodes = model
    ? filterNodes(model.nodes, {
      tab: activeTab,
      search: searchTerm,
      quickFilter,
      ispFilter,
      versionFilter,
      countryFilter,
      starredSet: starredNodes
    })
    : [];

  $: visibleNodes = sortNodes(filteredNodes, {
    field: sortField,
    direction: sortDirection,
    pinStarred: false,
    starredSet: starredNodes
  });

  $: hasActiveFacet = Boolean(searchTerm || ispFilter || versionFilter || countryFilter || quickFilter !== 'all');
  $: showActiveColumns = activeTab === 'active' || activeTab === 'all';
  $: tableColSpan = viewMode === 'matrix'
    ? (showActiveColumns ? 13 : 10) + (hasVaultData ? 1 : 0) + (model?.observedChains?.length || 0)
    : (showActiveColumns ? 14 : 11) + (hasVaultData ? 1 : 0);

  $: sseReady = streamState.status === 'live';
  $: ssePillLabel = paused
    ? 'PAUSED'
    : sseReady
      ? 'LIVE'
      : (streamState.status === 'reconnecting' || streamState.status === 'connecting')
        ? 'RECONNECTING'
        : 'POLLING 60S';
  $: ssePillTone = paused
    ? 'warn'
    : sseReady
      ? 'ok'
      : (streamState.status === 'reconnecting' || streamState.status === 'connecting')
        ? 'warn'
        : 'dim';

  function formatBondCell(node, mode) {
    if (mode === 'usd') return formatCompactUsd(node.totalBondUsd);
    return formatWholeRune(node.totalBondRune);
  }

  function formatAwardCell(node, mode) {
    if (!node.isActive && node.currentAwardRune <= 0) return '—';
    if (mode === 'usd') return formatCompactUsd(node.currentAwardUsd);
    return formatWholeRune(node.currentAwardRune);
  }

  function formatYieldCell(node, mode) {
    const val = mode === 'apy' ? node.apy : node.apr;
    if (val === null || !Number.isFinite(val)) return '—';
    return `${val.toFixed(1)}%`;
  }

  function compactChainAlerts(node) {
    const items = [];
    for (const scan of node.unhealthyScanners) {
      items.push({
        key: `bfr:${scan.chain}`,
        text: `${scan.chain} !BFR`,
        severity: 'err',
        title: `Bifrost scanner unhealthy on ${scan.chain} (diff: ${scan.scannerDiff ?? '?'})`
      });
    }
    for (const lag of node.laggingChains) {
      items.push({
        key: `obs:${lag.chain}`,
        text: `${lag.chain} ${lag.label}`,
        severity: lag.diff !== null && lag.diff <= -50 ? 'err' : 'warn',
        title: `${lag.chain} observed height diff: ${lag.label}`
      });
    }
    for (const chain of (node.missingPreObsChains || [])) {
      items.push({
        key: `preobs:${chain}`,
        text: `${chain} OFF`,
        severity: 'warn',
        title: `${chain} Bifrost scanner not reporting on live probe (pre-observation)`
      });
    }
    return {
      visible: items.slice(0, 2),
      overflowCount: Math.max(0, items.length - 2),
      overflowTitle: items.slice(2).map((item) => item.title).join('\n')
    };
  }

  function chainHeaderTooltip(chain, dashModel) {
    const info = dashModel?.chainReadiness?.[chain];
    if (info?.preObservation) {
      const mode = info.scannerHalted ? 'Pre-observation (scanner paused by Mimir)' : 'Pre-observation (Bifrost scanner)';
      const tip = info.maxScannerChainHeight ? ` · Tip #${info.maxScannerChainHeight.toLocaleString('en-US')}` : '';
      const breakdown = `${info.activeSynced}/${info.activeTotal} active synced`
        + (info.activeMissing > 0 ? `, ${info.activeMissing} off` : '')
        + (info.activeNoProbe > 0 ? `, ${info.activeNoProbe} no probe` : '');
      return `${chain} · ${mode} · ${breakdown}${tip}`;
    }
    return `Observed height diff & Bifrost scanner health for ${chain}`;
  }

  function chainCellTooltip(ch, node) {
    if (ch.preObservation) {
      if (ch.scannerStatus === 'paused-synced') {
        return `${ch.chain} · Pre-observation (scanner paused by Mimir) · Daemon synced #${ch.scannerChainHeight?.toLocaleString('en-US') ?? '—'}${ch.scannerBlockHeight ? ` · Scan #${ch.scannerBlockHeight.toLocaleString('en-US')} (diff -${ch.scannerDiff ?? 0})` : ''}`;
      }
      if (ch.scannerStatus === 'paused-syncing') {
        return `${ch.chain} · Pre-observation (scanner paused by Mimir) · Daemon syncing #${ch.scannerChainHeight?.toLocaleString('en-US') ?? '—'} (diff ${ch.diffLabel})`;
      }
      if (ch.scannerStatus === 'missing') {
        return `${ch.chain} · Pre-observation · Bifrost scanner not reporting on live probe`;
      }
      if (ch.scannerStatus === 'no-probe') {
        return `${ch.chain} · Pre-observation · No Bifrost probe`;
      }
      return `${ch.chain} · Pre-observation · Bifrost: ${ch.scannerHealthy ? `OK (height ${ch.scannerBlockHeight?.toLocaleString('en-US') ?? '—'}, diff ${ch.scannerDiff ?? 0})` : `UNHEALTHY (diff ${ch.scannerDiff ?? '?'})`}`;
    }
    if (ch.obsApplicable) {
      return `${ch.chain} · Observed: ${ch.observedHeight ?? '—'} (diff ${ch.diffLabel}) · Bifrost: ${ch.scannerHealthy === null ? 'n/a' : (ch.scannerHealthy ? `OK (diff ${ch.scannerDiff ?? 0})` : `UNHEALTHY (diff ${ch.scannerDiff ?? '?'})`)}`;
    }
    return `${ch.chain} · ${node.status} (on-chain obs inactive${ch.observedHeight ? `, last active OBS ${ch.observedHeight.toLocaleString('en-US')}` : ''}) · Bifrost: ${ch.scannerHealthy === null ? 'no probe' : (ch.scannerHealthy ? `OK (height ${ch.scannerBlockHeight?.toLocaleString('en-US') ?? '—'}, diff ${ch.scannerDiff ?? 0})` : `UNHEALTHY (diff ${ch.scannerDiff ?? '?'})`)}`;
  }

  function formatAgeCell(node) {
    if (!node.ageDays || node.ageDays <= 0) return '—';
    if (node.ageDays < 1) return `${Math.max(1, Math.round(node.ageDays * 24))}h`;
    return `${Math.round(node.ageDays)}d`;
  }

  function vaultColor(idx) {
    if (idx === null || idx === undefined) return 'var(--term-text-4)';
    return VAULT_COLORS[idx % VAULT_COLORS.length];
  }

  function preflightTooltip(node) {
    const parts = [`Status: ${node.status}`];
    if (node.preflightStatus) {
      parts.push(`Preflight: ${node.preflightStatus} (code ${node.preflightCode ?? '?'})`);
    }
    if (node.preflightReason) parts.push(`Reason: ${node.preflightReason}`);
    if (node.isJailed) parts.push(`Jailed: ${node.jailBlocksLeft} blocks left (${node.jailReason || 'jailed'})`);
    if (node.maintenance) parts.push('Maintenance flag set');
    if (node.churnOutFlags.length > 0) {
      parts.push(`Churn out: ${node.churnOutFlags.map((f) => f.label).join('; ')}`);
    }
    if (node.isLikelyToJoin) {
      parts.push(`Churn in candidate #${node.joinRank} (highest eligible bond)`);
    }
    return parts.join('\n');
  }

  function statusDotClass(node) {
    if (node.isJailed || node.forcedToLeave || node.healthState === 'err') return 'dot-err';
    if (node.isChurningOut || node.maintenance || !node.isPreflightReady || node.healthState === 'lag') return 'dot-warn';
    if (node.isActive || node.isEligible) return 'dot-ok';
    return 'dot-dim';
  }

  function showTooltip(event, tip) {
    if (!tip || typeof window === 'undefined') return;
    const rect = event.currentTarget?.getBoundingClientRect?.();
    if (!rect) return;
    const width = 330;
    const x = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const placeAbove = rect.bottom + 185 > window.innerHeight && rect.top > 185;
    const y = placeAbove ? rect.top - 8 : rect.bottom + 8;
    hoverTip = { ...tip, x, y, placeAbove };
  }

  function hideTooltip() {
    hoverTip = null;
  }

  function flagTooltip(shortAddr, flag, bondRune = null) {
    if (!flag) return null;
    const isErr = flag.code === 'BAD' || flag.code === 'LEAVE' || flag.code === 'FORCED' || flag.code === 'MISS';
    const titleMap = {
      BAD: `BAD VALIDATOR · .${shortAddr}`,
      OLD: `OLDEST ACTIVE · .${shortAddr}`,
      VER: `LOW VERSION · .${shortAddr}`,
      LOW: `LOWEST BOND · .${shortAddr}`,
      LEAVE: `REQUESTED LEAVE · .${shortAddr}`,
      FORCED: `FORCED LEAVE · .${shortAddr}`,
      MISS: `MISSING BLOCKS · .${shortAddr}`
    };
    const lines = Array.isArray(flag.details) && flag.details.length > 0
      ? flag.details
      : [flag.label || 'Slated to churn out on next rotation'];
    return {
      title: titleMap[flag.code] || `CHURN OUT (${flag.code}) · .${shortAddr}`,
      tone: isErr ? 'err' : 'warn',
      pill: flag.code,
      pillTone: isErr ? 'err' : 'warn',
      lines,
      footer: bondRune !== null ? `Bond: ${formatWholeRune(bondRune)} RUNE` : ''
    };
  }

  function jailTooltip(node) {
    if (!node?.isJailed) return null;
    const reason = node.jailReason || 'No jail reason reported by THORNode';
    const eta = node.jailSecondsLeft > 0 ? ` (~${formatDurationShort(node.jailSecondsLeft)})` : '';
    return {
      title: `JAILED · .${node.shortAddr}`,
      tone: 'err',
      pill: 'JAIL',
      pillTone: 'err',
      lines: [
        `Reason: ${reason}`,
        `Release block: #${node.jailReleaseHeight.toLocaleString('en-US')}`,
        `Remaining: ${node.jailBlocksLeft.toLocaleString('en-US')} blocks${eta}`
      ],
      footer: 'Jailed nodes cannot sign or churn in until release height'
    };
  }

  function runebondTooltip(node) {
    const rb = node?.runebond;
    if (!rb?.available) return null;
    const capSign = rb.capacityRune > 0 ? '+' : '';
    const lines = [
      `Capacity: ${capSign}${formatWholeRune(rb.capacityRune)} RUNE`,
      `Min bond: ${formatWholeRune(rb.minRune)} RUNE`
    ];
    if (rb.description && rb.description !== '.') {
      lines.push(rb.description.length > 140 ? `${rb.description.slice(0, 139)}…` : rb.description);
    }
    return {
      title: `RUNEBOND NODE · .${node.shortAddr}`,
      tone: 'rb',
      pill: rb.capacityRune > 0 ? 'OPEN' : 'FULL',
      pillTone: rb.capacityRune > 0 ? 'ok' : 'warn',
      lines,
      footer: 'Click to open listing on app.runebond.com'
    };
  }

  function censorOperatorTooltip(node) {
    const flag = node?.operatorCensorFlag;
    if (!flag) return null;
    return {
      title: `CENSOR OPERATOR · .${node.operatorShort}`,
      tone: 'err',
      pill: '⚑ CENSOR',
      pillTone: 'err',
      lines: [
        'Voted against permissionless THORChain.',
        flag.detail || `${flag.mimirKey}=1 vote on ${flag.date} (${flag.nodesVoted} node${flag.nodesVoted === 1 ? '' : 's'} at ${flag.timeUtc}).`
      ],
      footer: node.operatorAddress
    };
  }

  function bondToPoolTooltip(m) {
    if (!m?.activeStats?.bondToPoolRatio) return null;
    const s = m.activeStats;
    return {
      title: 'BOND / POOL RATIO',
      tone: 'ok',
      pill: `${s.bondToPoolRatio.toFixed(2)}×`,
      pillTone: 'ok',
      lines: [
        `Active Bond: ${formatCompactRune(s.totalBondRune)} RUNE (${formatCompactUsd(s.totalBondUsd)})`,
        `Pooled RUNE: ${formatCompactRune(s.totalPooledRune)} RUNE (${formatCompactUsd(s.totalPooledRune * m.runePriceUsd)})`
      ],
      footer: 'Active validator bond divided by RUNE depth in available pools'
    };
  }

  function bondToVaultTooltip(m) {
    const s = m?.activeStats;
    const vs = s?.vaultSummary;
    if (!s?.bondToVaultRatio || !vs) return null;
    const tone = s.bondToVaultRatio >= 1.5 ? 'ok' : (s.bondToVaultRatio >= 1.0 ? 'warn' : 'err');
    const vaultLabel = vs.retiringVaultCount > 0
      ? `${vs.activeVaultCount} active + ${vs.retiringVaultCount} retiring`
      : `${vs.activeVaultCount} active vaults`;
    const lines = [
      `Active Bond: ${formatCompactUsd(s.totalBondUsd)} (${formatCompactRune(s.totalBondRune)} RUNE)`,
      `Exogenous Vaults: ${formatCompactUsd(vs.totalExogenousVaultUsd)} (${vaultLabel})`,
      `Pooled ${formatCompactUsd(vs.pooledExogenousUsd)} · Trade ${formatCompactUsd(vs.tradeAssetsUsd)} · Secured ${formatCompactUsd(vs.securedAssetsUsd)}`
    ];
    if (vs.otherVaultUsd >= 1000) {
      lines.push(`Other / surplus vault coins: ${formatCompactUsd(vs.otherVaultUsd)}`);
    }
    if (s.effectiveBondToVaultRatio) {
      lines.push(`Effective Security Bond / Vault: ${s.effectiveBondToVaultRatio.toFixed(2)}× (${formatCompactUsd(s.effectiveSecurityBondUsd)})`);
    }
    return {
      title: 'BOND / VAULT RATIO',
      tone,
      pill: `${s.bondToVaultRatio.toFixed(2)}×`,
      pillTone: tone,
      lines,
      footer: 'Active validator bond USD divided by all exogenous L1 assets held in Asgard vaults'
    };
  }

  function toggleDistribution() {
    showBreakdown = !showBreakdown;
    savePrefs();
  }

  function upgradeSecondsRemaining(upgrade, currentTickMs) {
    if (!upgrade) return 0;
    const delta = (upgrade.etaMs - currentTickMs) / 1000;
    return Math.max(0, Math.floor(Number.isFinite(delta) ? delta : upgrade.secondsRemaining));
  }

  function upgradeTooltip(upg, secsLeft, activeCount) {
    if (!upg) return null;
    const lines = [
      `Target block: #${upg.height.toLocaleString('en-US')} (${upg.blocksRemaining.toLocaleString('en-US')} blks · ~${(upg.secondsPerBlock || 6).toFixed(2)}s/blk)`,
      `Countdown: ${formatCountdownTimer(secsLeft)} · ETA ${formatLocalDateTime(upg.etaMs)}`,
      `Consensus: ${upg.approvedPercent.toFixed(2)}% approved (${upg.approverCount} / ${activeCount} active validators)`
    ];
    if (upg.info) lines.push(`Info: ${upg.info}`);
    return {
      title: `SCHEDULED UPGRADE · ${upg.displayVersion}`,
      tone: 'ok',
      pill: 'APPROVED',
      pillTone: 'ok',
      lines,
      footer: 'Chain halts and upgrades automatically at the target height'
    };
  }

  function bruneTooltip(node) {
    const br = node?.brune;
    if (!br?.isListed) return null;
    const accepting = br.acceptingBond === true;
    const full = br.acceptingBond === false;
    const lines = [];
    if (br.capacityRune !== null) {
      lines.push(`Capacity: ${formatWholeRune(br.capacityRune)} RUNE`);
    }
    lines.push(`Bonded: ${formatWholeRune(br.bondedRune)} RUNE`);
    if (accepting) {
      lines.push('The bRUNE contract still has capacity to bond more RUNE to this node.');
    } else if (full) {
      lines.push('This node has reached the bRUNE contract max bond allocation.');
    } else {
      lines.push('Rujira bRUNE contract is an active bond provider on this node.');
    }
    return {
      title: `RUJIRA bRUNE · .${node.shortAddr}`,
      tone: accepting ? 'ok' : 'info',
      pill: accepting ? 'ACCEPTING BOND' : (full ? 'FULLY BONDED' : 'BONDED'),
      pillTone: accepting ? 'ok' : 'info',
      lines,
      footer: 'Liquid bonded RUNE (rujira-brune contract)'
    };
  }
</script>

<svelte:window bind:innerWidth={viewportWidth} />

<div class="nodes-page explorer-page">
  <!-- Command-line Header -->
  <header class="cmd-head">
    <div class="cmd-left">
      <span class="cmd-prompt">$</span>
      <span class="cmd-verb">nodes</span>
      <span class="cmd-args">--network thorchain --source thornode-core+bifrost</span>
    </div>
    <div class="cmd-right">
      {#if model?.currentHeight}
        <span class="status-pill ok" title="Latest observed THORChain block height via SSE">
          <span class="status-dot ok" class:pulse={sseReady && !paused}></span>
          #{model.currentHeight.toLocaleString('en-US')}
        </span>
      {/if}
      <span class="status-pill {ssePillTone}" title="Real-time SSE stream connection status">
        <span class="status-dot {ssePillTone}" class:pulse={sseReady && !paused}></span>
        {ssePillLabel}
      </span>
      {#if model?.freshness?.nodesFetchedAt}
        <span class="meta-asof" title="Authoritative nodes snapshot timestamp (local browser time)">
          AS OF {formatLocalTime(model.freshness.nodesFetchedAt)}
        </span>
      {/if}
      <button
        type="button"
        class="bracket-btn"
        on:click={togglePause}
        title={paused ? 'Resume live SSE & polling updates (shortcut: P)' : 'Pause live updates (shortcut: P)'}
      >
        <span class="b-char">[</span><span class="b-key">P</span><span class="b-char">]</span>
        {paused ? 'resume' : 'pause'}
      </button>
      <button
        type="button"
        class="bracket-btn"
        disabled={refreshing}
        on:click={() => loadData({ silent: true, forceRefresh: true })}
        title="Refresh node snapshot now (shortcut: R)"
      >
        <span class="b-char">[</span><span class="b-key">R</span><span class="b-char">]</span>
        {refreshing ? 'syncing' : 'refresh'}
      </button>
    </div>
  </header>

  <div class="title-row">
    <div class="title-left">
      <h1 class="page-title">THORCHAIN <span class="accent">NODES</span><span class="cursor">_</span></h1>
      <p class="page-lede">Every THORChain validator: bond, rewards, churn outlook and chain sync.</p>
      {#if model?.runePriceUsd}
        <span class="ticker-chip">RUNE <strong class="amber">${model.runePriceUsd.toFixed(4)}</strong></span>
      {/if}
      {#if model?.activeStats?.bondToPoolRatio}
        <span
          role="note"
          class="ticker-chip tip-trigger"
          on:mouseenter={(e) => showTooltip(e, bondToPoolTooltip(model))}
          on:mouseleave={hideTooltip}
        >
          BOND / POOL <strong>{model.activeStats.bondToPoolRatio.toFixed(2)}×</strong>
        </span>
      {/if}
      {#if model?.activeStats?.bondToVaultRatio}
        <span
          role="note"
          class="ticker-chip tip-trigger"
          on:mouseenter={(e) => showTooltip(e, bondToVaultTooltip(model))}
          on:mouseleave={hideTooltip}
        >
          BOND / VAULT
          <strong
            class:accent={model.activeStats.bondToVaultRatio >= 1.5}
            class:amber={model.activeStats.bondToVaultRatio >= 1.0 && model.activeStats.bondToVaultRatio < 1.5}
            class:err={model.activeStats.bondToVaultRatio < 1.0}
          >
            {model.activeStats.bondToVaultRatio.toFixed(2)}×
          </strong>
        </span>
      {/if}
      {#if model?.churn?.vaultsMigrating}
        <span class="status-pill warn">VAULTS MIGRATING</span>
      {/if}
    </div>
  </div>
  <div class="rule"></div>

  {#if error && !model}
    <div class="alert err" role="alert">
      <span class="alert-tag">ERR</span>
      <span class="alert-msg">{error}</span>
      <button type="button" class="bracket-btn" on:click={() => loadData({ forceRefresh: true })}>
        <span class="b-char">[</span><span class="b-key">R</span><span class="b-char">]</span> retry
      </button>
    </div>
  {:else if loading && !model}
    <div class="loading-shell">
      <span class="marquee">▓░░░░</span>
      <span>LOADING THORNODE VALIDATOR SET &amp; BIFROST SCANNERS...</span>
    </div>
  {:else if model}
    {#if model.freshness.stale}
      <div class="alert warn">
        <span class="alert-tag">WRN</span>
        <span class="alert-msg">Core snapshot flagged stale — showing last authoritative validator state ({formatLocalDateTime(model.freshness.nodesFetchedAt)}).</span>
      </div>
    {/if}

    <!-- 4-Up Flush Metric Grid -->
    <section class="metric-grid" aria-label="Validator network summary">
      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">01</span>
          <span class="metric-label">ACTIVE VALIDATORS</span>
        </div>
        <div class="metric-value">
          {model.activeStats.count}
          <span class="metric-denom">/ {model.activeStats.desired}</span>
        </div>
        <div class="metric-sub">
          <span class="accent">{formatCompactRune(model.activeStats.totalBondRune)} RUNE</span>
          <span class="sep">·</span>
          <span>{formatCompactUsd(model.activeStats.totalBondUsd)}</span>
        </div>
        <div class="metric-sub dim">
          Min {formatCompactRune(model.activeStats.minBondRune)}
          <span class="sep">·</span>
          Avg {formatCompactRune(model.activeStats.averageBondRune)}
          <span class="sep">·</span>
          Max Eff {formatCompactRune(model.activeStats.maxEffectiveBondRune)}
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">02</span>
          <span class="metric-label">CHURN &amp; YIELD</span>
          <span class="metric-badge" class:warn={model.churn.isPaused || model.churn.isOverdue} class:ok={!model.churn.isPaused && !model.churn.isOverdue}>
            {#if model.churn.vaultsMigrating}
              MIGRATING
            {:else if model.churn.isPaused}
              CHURN PAUSED
            {:else if model.churn.isOverdue}
              CHURN DUE
            {:else}
              {formatDurationShort(model.churn.secondsRemaining)} · {model.churn.percentComplete}%
            {/if}
          </span>
        </div>
        <div class="metric-value amber">
          {#if yieldMode === 'apy'}
            {model.activeStats.averageApy !== null ? `${model.activeStats.averageApy.toFixed(1)}%` : '—'}
            <span class="metric-unit">APY</span>
          {:else}
            {model.activeStats.averageApr !== null ? `${model.activeStats.averageApr.toFixed(1)}%` : '—'}
            <span class="metric-unit">APR</span>
          {/if}
        </div>
        <div class="metric-sub">
          Rewards <span class="accent">{formatCompactRune(model.activeStats.totalCurrentAwardsRune)} RUNE</span>
          <span class="sep">·</span>
          {formatCompactUsd(model.activeStats.totalCurrentAwardsUsd)}
        </div>
        <div class="metric-sub dim">
          Cycle {model.churn.elapsedDays.toFixed(1)}d
          {#if model.activeStats.avgNodeMonthlyRune !== null}
            <span class="sep">·</span>
            ~{formatCompactRune(model.activeStats.avgNodeMonthlyRune)}/mo avg node
          {/if}
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">03</span>
          <span class="metric-label">NEXT CHURN DELTA</span>
          <span class="metric-meta">[{model.churnForecast.leavingCount} OUT → {model.churnForecast.enteringCount} IN]</span>
        </div>
        <div class="metric-value" class:accent={model.churnForecast.netBondDeltaRune >= 0} class:amber={model.churnForecast.netBondDeltaRune < 0}>
          {model.churnForecast.netBondDeltaRune >= 0 ? '+' : ''}{formatCompactRune(model.churnForecast.netBondDeltaRune)}
          <span class="metric-unit">RUNE</span>
        </div>
        <div class="metric-sub">
          <span>{model.churnForecast.netBondDeltaUsd >= 0 ? '+' : ''}{formatCompactUsd(model.churnForecast.netBondDeltaUsd)}</span>
          <span class="sep">·</span>
          <span>{model.standbyStats.eligibleCount} Eligible / {model.standbyStats.count} Standby</span>
        </div>
        <div class="metric-sub dim">
          Out {formatCompactRune(model.churnForecast.leavingBondRune)}
          <span class="sep">·</span>
          In {formatCompactRune(model.churnForecast.enteringBondRune)}
          <span class="sep">·</span>
          Floor {formatCompactRune(model.governance.minimumBondRune)}
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">04</span>
          <span class="metric-label">NETWORK HEALTH</span>
          <span class="metric-meta">[v{model.latestVersion || '—'}]</span>
        </div>
        <div class="metric-value">
          <span class:accent={model.activeStats.laggingCount === 0} class:amber={model.activeStats.laggingCount > 0}>
            {model.activeStats.syncedCount}
          </span>
          <span class="metric-denom">/ {model.activeStats.count} SYNCED</span>
        </div>
        <div class="metric-sub">
          <span>v{model.latestVersion}: <strong class="accent">{model.activeStats.latestVersionSharePct.toFixed(1)}%</strong></span>
          <span class="sep">·</span>
          <span class:err={model.activeStats.jailedCount > 0}>{model.activeStats.jailedCount} Jailed</span>
        </div>
        <div class="metric-sub dim">
          {#if model.ispBreakdown[0]}
            Top ISP {model.ispBreakdown[0].group} {model.ispBreakdown[0].sharePct.toFixed(0)}%
          {/if}
          {#if model.countryBreakdown[0]}
            <span class="sep">·</span>
            Top Geo {model.countryBreakdown[0].flag} {model.countryBreakdown[0].code} {model.countryBreakdown[0].sharePct.toFixed(0)}%
          {/if}
        </div>
      </div>
    </section>

    <!-- Collapsible 3-Panel Network Distribution & Churn Queue -->
    <section
      class="block distribution-block"
      class:collapsed={!showBreakdown}
      aria-label="Network distribution and churn queue"
    >
      <button
        type="button"
        class="block-head-btn"
        aria-expanded={showBreakdown}
        on:click={toggleDistribution}
      >
        <span class="block-title">
          <span class="marker">▌</span>
          <span class="block-chev">{showBreakdown ? '▾' : '▸'}</span>
          <h2>NETWORK DISTRIBUTION &amp; CHURN QUEUE</h2>
        </span>
        <span class="block-meta">
          {#if showBreakdown}
            [CLICK ANY CHIP TO FILTER · ACTIVE SET N={model.activeStats.count}]
          {:else}
            [v{model.latestVersion} {model.activeStats.latestVersionSharePct.toFixed(0)}% · {model.churnForecast.leavingCount} OUT → {model.churnForecast.enteringCount} IN{#if model.nextUpgrade}{' · '}{model.nextUpgrade.displayVersion} #{model.nextUpgrade.height.toLocaleString('en-US')}{/if} · CLICK TO EXPAND]
          {/if}
        </span>
      </button>

      {#if showBreakdown}
        <div class="dist-grid">
          <!-- Column 1: Version Rollout -->
          <div class="dist-col">
            <div class="dist-col-head">
              <span>VERSION ROLLOUT</span>
              <span class="dist-hint">66.7% CONSENSUS</span>
            </div>
            <div class="stacked-bar" title="Active node version distribution">
              {#each model.versionBreakdown as item, idx}
                <div
                  class="bar-seg"
                  class:seg-ok={item.isLatest}
                  class:seg-amber={!item.isLatest && idx === 1}
                  class:seg-muted={!item.isLatest && idx > 1}
                  style="width: {item.sharePct.toFixed(2)}%"
                  title="v{item.version}: {item.count} active ({item.sharePct.toFixed(1)}%)"
                ></div>
              {/each}
              <div class="consensus-tick" title="66.7% supermajority threshold"></div>
            </div>
            <div class="chip-list">
              {#each model.versionBreakdown as item}
                <button
                  type="button"
                  class="facet-chip"
                  class:active={versionFilter === item.version}
                  on:click={() => setVersionFilter(item.version)}
                >
                  <span class="chip-dot" class:ok={item.isLatest} class:warn={!item.isLatest}></span>
                  <span>v{item.version}</span>
                  <span class="chip-count">{item.count} ({item.sharePct.toFixed(0)}%)</span>
                </button>
              {/each}
            </div>
            {#if model.scheduledUpgrades?.length > 0}
              {#each model.scheduledUpgrades as upg (upg.name + ':' + upg.height)}
                {@const secsLeft = upgradeSecondsRemaining(upg, tickMs)}
                <div
                  role="note"
                  class="upgrade-box tip-trigger"
                  on:mouseenter={(e) => showTooltip(e, upgradeTooltip(upg, secsLeft, model.activeStats.count))}
                  on:mouseleave={hideTooltip}
                >
                  <div class="upg-top">
                    <span class="upg-tag">
                      <span class="status-dot ok pulse"></span>
                      UPGRADE SCHEDULED
                    </span>
                    <span class="upg-votes">
                      {upg.approvedPercent.toFixed(1)}% ({upg.approverCount}/{model.activeStats.count})
                    </span>
                  </div>
                  <div class="upg-main">
                    <strong class="upg-ver accent">{upg.displayVersion}</strong>
                    <span class="sep">@</span>
                    <strong class="upg-height">#{upg.height.toLocaleString('en-US')}</strong>
                  </div>
                  <div class="upg-timer amber">{formatCountdownTimer(secsLeft)}</div>
                  <div class="upg-sub">
                    <span>{upg.blocksRemaining.toLocaleString('en-US')} blks</span>
                    <span class="sep">·</span>
                    <span>ETA {formatLocalDateTime(upg.etaMs)}</span>
                  </div>
                </div>
              {/each}
            {/if}
          </div>

          <!-- Column 2: ISP / Cloud Concentration -->
          <div class="dist-col">
            <div class="dist-col-head">
              <span>ISP / CLOUD SHARE</span>
              <span class="dist-hint">{model.ispBreakdown.length} PROVIDERS</span>
            </div>
            <div class="isp-bars">
              {#each model.ispBreakdown.slice(0, 6) as item}
                <button
                  type="button"
                  class="isp-row"
                  class:active={ispFilter === item.group}
                  on:click={() => setIspFilter(item.group)}
                  title="Filter by {item.group} ({item.count} nodes, {item.bondSharePct.toFixed(1)}% of active bond)"
                >
                  <span class="isp-name">
                    {#if item.logoPath}
                      <img src="/{item.logoPath}" alt="" class="mini-isp-logo" loading="lazy" />
                    {/if}
                    {item.group}
                  </span>
                  <span class="mini-track">
                    <span class="mini-fill" class:warn={item.sharePct >= 33} style="width: {Math.min(100, item.sharePct).toFixed(1)}%"></span>
                  </span>
                  <span class="isp-pct">{item.count} · {item.sharePct.toFixed(0)}%</span>
                </button>
              {/each}
            </div>
          </div>

          <!-- Column 3: Geography & Churn In/Out Queue -->
          <div class="dist-col">
            <div class="dist-col-head">
              <span>GEOGRAPHY &amp; NEXT CHURN</span>
              <span class="dist-hint">{model.countryBreakdown.length} COUNTRIES</span>
            </div>
            <div class="chip-list geo-chips">
              {#each model.countryBreakdown.slice(0, 7) as item}
                <button
                  type="button"
                  class="facet-chip"
                  class:active={countryFilter === item.code}
                  on:click={() => setCountryFilter(item.code)}
                >
                  <span>{item.flag} {item.code}</span>
                  <span class="chip-count">{item.count}</span>
                </button>
              {/each}
            </div>
            <div class="churn-queue-box">
              <div class="churn-lane">
                <span class="lane-tag err">OUT ({model.churnForecast.leavingCount})</span>
                <div class="lane-nodes">
                  {#if model.churnForecast.leavingNodes.length === 0}
                    <span class="muted">None</span>
                  {:else}
                    {#each model.churnForecast.leavingNodes as item}
                      {@const primaryFlag = item.flagDetails?.[0] || { code: item.flags[0], label: item.flags.join(', '), details: [] }}
                      <button
                        type="button"
                        class="node-pill err"
                        on:click={() => jumpToNode(item.nodeAddress, 'active')}
                        on:mouseenter={(e) => showTooltip(e, flagTooltip(item.shortAddr, primaryFlag, item.totalBondRune))}
                        on:mouseleave={hideTooltip}
                        on:focus={(e) => showTooltip(e, flagTooltip(item.shortAddr, primaryFlag, item.totalBondRune))}
                        on:blur={hideTooltip}
                      >
                        .{item.shortAddr} <span class="pill-sub">{item.flags[0]}</span>
                      </button>
                    {/each}
                  {/if}
                </div>
              </div>
              <div class="churn-lane">
                <span class="lane-tag ok">IN ({model.churnForecast.enteringCount})</span>
                <div class="lane-nodes">
                  {#if model.churnForecast.enteringNodes.length === 0}
                    <span class="muted">No eligible standby</span>
                  {:else}
                    {#each model.churnForecast.enteringNodes as item}
                      <button
                        type="button"
                        class="node-pill ok"
                        on:click={() => jumpToNode(item.nodeAddress, 'eligible')}
                        title="Jump to .{item.shortAddr} (#{item.rank} entering) — {formatCompactRune(item.totalBondRune)} RUNE"
                      >
                        .{item.shortAddr} <span class="pill-sub">{formatCompactRune(item.totalBondRune)}</span>
                      </button>
                    {/each}
                  {/if}
                </div>
              </div>
            </div>
          </div>
        </div>
      {/if}
    </section>

    <!-- Main Nodes Explorer Block -->
    <section class="block table-block">
      <!-- Row 1: Status Tabs & View Controls -->
      <div class="toolbar-top">
        <div class="tab-strip" role="tablist" aria-label="Node status filter">
          {#each NODE_TABS as tab}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              class="tab-btn"
              class:active={activeTab === tab.id}
              on:click={() => { activeTab = tab.id; }}
            >
              {tab.label}
              <span class="tab-count">{model.counts[tab.id] ?? 0}</span>
            </button>
          {/each}
        </div>

        <div class="view-switches">
          <div class="seg-group" aria-label="Table column density">
            <button
              type="button"
              class="seg-btn"
              class:active={viewMode === 'compact'}
              on:click={() => { viewMode = 'compact'; savePrefs(); }}
            >
              COMPACT
            </button>
            <button
              type="button"
              class="seg-btn"
              class:active={viewMode === 'matrix'}
              on:click={() => { viewMode = 'matrix'; savePrefs(); }}
            >
              {model.observedChains.length}-CHAIN MATRIX
            </button>
          </div>

          <div class="seg-group" aria-label="Currency denomination">
            <button
              type="button"
              class="seg-btn"
              class:active={currencyMode === 'rune'}
              on:click={() => { currencyMode = 'rune'; savePrefs(); }}
            >
              RUNE
            </button>
            <button
              type="button"
              class="seg-btn"
              class:active={currencyMode === 'usd'}
              on:click={() => { currencyMode = 'usd'; savePrefs(); }}
            >
              USD
            </button>
          </div>

          <div class="seg-group" aria-label="Yield basis">
            <button
              type="button"
              class="seg-btn"
              class:active={yieldMode === 'apr'}
              on:click={() => { yieldMode = 'apr'; savePrefs(); }}
            >
              APR
            </button>
            <button
              type="button"
              class="seg-btn"
              class:active={yieldMode === 'apy'}
              on:click={() => { yieldMode = 'apy'; savePrefs(); }}
            >
              APY
            </button>
          </div>
        </div>
      </div>

      <!-- Row 2: Search & Quick Filters -->
      <div class="toolbar-bottom">
        <div class="search-wrap">
          <span class="search-prefix">/</span>
          <input
            type="search"
            bind:value={searchTerm}
            placeholder={viewportWidth <= 700
              ? 'Find a node…'
              : 'Search node, operator, bond provider, IP, ISP, country, version, vault...'}
            title="Search node, operator, bond provider, IP, ISP, country, version, vault"
            aria-label="Search THORChain nodes"
          />
        </div>

        <div class="quick-strip">
          {#each QUICK_FILTERS as qf}
            <button
              type="button"
              class="qf-btn"
              class:active={quickFilter === qf.id}
              on:click={() => { quickFilter = qf.id; }}
            >
              {#if qf.id === 'starred'}★ {:else if qf.id === 'runebond'}⬡ {:else if qf.id === 'brune'}⚡ {/if}{qf.label}
            </button>
          {/each}
        </div>

        <div class="result-meta">
          <span>{visibleNodes.length} / {model.counts[activeTab] ?? model.counts.all}</span>
          {#if hasActiveFacet}
            <button type="button" class="clear-btn" on:click={clearAllFilters}>[× clear]</button>
          {/if}
        </div>
      </div>

      {#if ispFilter || versionFilter || countryFilter}
        <div class="active-facets">
          <span class="facet-label">FILTERS:</span>
          {#if ispFilter}
            <button type="button" class="active-facet" on:click={() => { ispFilter = ''; }}>
              ISP: {ispFilter} ×
            </button>
          {/if}
          {#if versionFilter}
            <button type="button" class="active-facet" on:click={() => { versionFilter = ''; }}>
              VER: v{versionFilter} ×
            </button>
          {/if}
          {#if countryFilter}
            <button type="button" class="active-facet" on:click={() => { countryFilter = ''; }}>
              GEO: {countryFilter} ×
            </button>
          {/if}
        </div>
      {/if}

      <!-- Nodes Table -->
      <div class="table-scroll" class:matrix-mode={viewMode === 'matrix'}>
        <table class="term-table" class:matrix-table={viewMode === 'matrix'}>
          <thead>
            <tr>
              <th class="col-num">#</th>
              <th class="col-star" title="Star nodes to watch and filter with ★ STARRED">★</th>
              <th class="col-flags sortable" on:click={() => handleSort('flags')}>
                STATUS{sortIndicator('flags', sortField, sortDirection)}
              </th>
              <th class="col-node sortable sticky-node" on:click={() => handleSort('nodeAddress')}>
                NODE{sortIndicator('nodeAddress', sortField, sortDirection)}
              </th>
              <th class="col-isp sortable" on:click={() => handleSort('isp')}>
                ISP / GEO{sortIndicator('isp', sortField, sortDirection)}
              </th>
              <th class="col-op sortable" on:click={() => handleSort('operator')}>
                OP{sortIndicator('operator', sortField, sortDirection)}
              </th>
              <th class="col-bond num sortable" on:click={() => handleSort('totalBondRune')}>
                BOND ({currencyMode.toUpperCase()}){sortIndicator('totalBondRune', sortField, sortDirection)}
              </th>
              <th class="col-fee num sortable" on:click={() => handleSort('operatorFeePct')}>
                FEE{sortIndicator('operatorFeePct', sortField, sortDirection)}
              </th>
              {#if showActiveColumns}
                <th class="col-award num sortable" on:click={() => handleSort('currentAwardRune')}>
                  AWARD{sortIndicator('currentAwardRune', sortField, sortDirection)}
                </th>
                <th class="col-yield num sortable" on:click={() => handleSort(yieldMode)}>
                  {yieldMode.toUpperCase()}{sortIndicator(yieldMode, sortField, sortDirection)}
                </th>
              {/if}
              <th class="col-slash num sortable" on:click={() => handleSort('slashPoints')}>
                SLASH{sortIndicator('slashPoints', sortField, sortDirection)}
              </th>
              {#if showActiveColumns}
                <th class="col-age num sortable" on:click={() => handleSort('ageDays')}>
                  AGE{sortIndicator('ageDays', sortField, sortDirection)}
                </th>
              {/if}
              <th class="col-ver sortable" on:click={() => handleSort('version')}>
                VER{sortIndicator('version', sortField, sortDirection)}
              </th>
              {#if hasVaultData}
                <th class="col-vault sortable" on:click={() => handleSort('vault')}>
                  VAULT{sortIndicator('vault', sortField, sortDirection)}
                </th>
              {/if}
              {#if viewMode === 'compact'}
                <th class="col-chains sortable" on:click={() => handleSort('health')}>
                  CHAINS / BFR{sortIndicator('health', sortField, sortDirection)}
                </th>
              {:else}
                {#each model.observedChains as chain}
                  <th class="col-chain-cell num" title={chainHeaderTooltip(chain, model)}>
                    {chain}
                  </th>
                {/each}
              {/if}
            </tr>
          </thead>
          <tbody>
            {#if visibleNodes.length === 0}
              <tr>
                <td colspan={tableColSpan} class="empty-row">
                  No nodes match the current filter criteria.
                </td>
              </tr>
            {:else}
              {#each visibleNodes as node, index (node.nodeAddress)}
                {@const isExpanded = expandedAddresses.has(node.nodeAddress)}
                {@const isStarred = starredNodes.has(node.nodeAddress)}
                <tr
                  class="node-row"
                  class:expanded={isExpanded}
                  class:starred={isStarred}
                  class:churn-out={node.isChurningOut}
                  class:churn-in={node.isLikelyToJoin}
                  on:click={() => toggleExpand(node.nodeAddress)}
                >
                  <td class="col-num dim">{index + 1}</td>
                  <td class="col-star" on:click|stopPropagation>
                    <button
                      type="button"
                      class="star-btn"
                      class:active={isStarred}
                      aria-label={isStarred ? `Unstar node ${node.shortAddr}` : `Star node ${node.shortAddr}`}
                      on:click={() => toggleStar(node.nodeAddress)}
                    >
                      {isStarred ? '★' : '☆'}
                    </button>
                  </td>
                  <td class="col-flags">
                    <span class="flags-wrap">
                      <span class="state-dot {statusDotClass(node)}" title={preflightTooltip(node)}></span>
                      {#if node.runebond?.available}
                        <a
                          class="prog-badge rb-badge"
                          href={node.runebond.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label="RUNEBond listing for .{node.shortAddr}"
                          on:click|stopPropagation
                          on:mouseenter={(e) => showTooltip(e, runebondTooltip(node))}
                          on:mouseleave={hideTooltip}
                          on:focus={(e) => showTooltip(e, runebondTooltip(node))}
                          on:blur={hideTooltip}
                        >
                          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                            <polygon points="8,1 14.5,4.7 14.5,11.3 8,15 1.5,11.3 1.5,4.7" fill="none" stroke="currentColor" stroke-width="1.5" />
                            <polygon points="8,4.2 11.4,6.1 11.4,9.9 8,11.8 4.6,9.9 4.6,6.1" fill="currentColor" opacity="0.85" />
                          </svg>
                        </a>
                      {/if}
                      {#if node.brune?.isListed}
                        <span
                          role="note"
                          class="prog-badge br-badge"
                          class:accepting={node.brune.acceptingBond === true}
                          class:full={node.brune.acceptingBond === false}
                          aria-label="Rujira bRUNE indicator for .{node.shortAddr}"
                          on:mouseenter={(e) => showTooltip(e, bruneTooltip(node))}
                          on:mouseleave={hideTooltip}
                        >
                          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                            <circle cx="8" cy="8" r="6.8" fill="none" stroke="currentColor" stroke-width="1.35" />
                            <path d="M9.1 3.3 4.9 8.6h2.9L6.9 12.7l4.2-5.3H8.2l.9-4.1z" fill="currentColor" />
                          </svg>
                        </span>
                      {/if}
                      {#if node.isJailed}
                        <span
                          role="note"
                          class="tag err tip-trigger"
                          on:mouseenter={(e) => showTooltip(e, jailTooltip(node))}
                          on:mouseleave={hideTooltip}
                        >
                          JAIL
                        </span>
                      {/if}
                      {#each node.churnOutFlags.slice(0, 2) as flag}
                        <span
                          role="note"
                          class="tag tip-trigger"
                          class:err={flag.code === 'LEAVE' || flag.code === 'FORCED' || flag.code === 'BAD' || flag.code === 'MISS'}
                          class:warn={flag.code === 'OLD' || flag.code === 'LOW' || flag.code === 'VER'}
                          on:mouseenter={(e) => showTooltip(e, flagTooltip(node.shortAddr, flag, node.totalBondRune))}
                          on:mouseleave={hideTooltip}
                        >
                          {flag.code}
                        </span>
                      {/each}
                      {#if node.isLikelyToJoin}
                        <span class="tag ok" title="Eligible standby node ranked #{node.joinRank} to churn in">IN #{node.joinRank}</span>
                      {:else if node.isEligible && !node.isActive}
                        <span class="tag info" title={preflightTooltip(node)}>RDY</span>
                      {:else if !node.isActive && activeTab === 'all'}
                        <span class="tag dim" title={preflightTooltip(node)}>{node.status.slice(0, 4).toUpperCase()}</span>
                      {:else if node.maintenance}
                        <span class="tag warn" title={preflightTooltip(node)}>MNT</span>
                      {:else if !node.isPreflightReady && !node.isActive}
                        <span class="tag dim" title={preflightTooltip(node)}>PREF</span>
                      {/if}
                    </span>
                  </td>
                  <td class="col-node sticky-node">
                    <span class="chev">{isExpanded ? '▾' : '▸'}</span>
                    <span class="addr-short">.{node.shortAddr}</span>
                    {#if node.providerCount > 1}
                      <span class="prov-badge" title="{node.providerCount} bond providers">
                        {node.providerCount}p
                      </span>
                    {/if}
                    <button
                      type="button"
                      class="copy-mini"
                      title="Copy full node address"
                      on:click|stopPropagation={() => copyText(node.nodeAddress, `node:${node.nodeAddress}`)}
                    >
                      {copiedKey === `node:${node.nodeAddress}` ? '✓' : '⧉'}
                    </button>
                  </td>
                  <td class="col-isp" title="{node.isp || 'Unknown ISP'} · {node.countryCode || 'Unknown'} · {node.ipAddress || 'No IP'}">
                    <span class="isp-cell">
                      {#if node.ispLogoPath}
                        <img src="/{node.ispLogoPath}" alt="" class="row-isp-logo" loading="lazy" />
                      {/if}
                      <span class="isp-text">{node.ispGroup}</span>
                      {#if node.countryFlag}
                        <span class="flag">{node.countryFlag}</span>
                      {/if}
                    </span>
                  </td>
                  <td class="col-op" title={node.operatorCensorFlag ? undefined : node.operatorAddress}>
                    {#if node.operatorCensorFlag}
                      <span
                        role="note"
                        class="op-short censor-op"
                        aria-label={node.operatorCensorFlag.tooltip}
                        on:mouseenter={(e) => showTooltip(e, censorOperatorTooltip(node))}
                        on:mouseleave={hideTooltip}
                      >.{node.operatorShort}</span>
                    {:else}
                      <span class="op-short">.{node.operatorShort}</span>
                    {/if}
                  </td>
                  <td
                    class="col-bond num white-col"
                    title="{formatWholeRune(node.totalBondRune)} RUNE ({formatCompactUsd(node.totalBondUsd)}){node.isOverEffectiveCap ? ' — Above 2/3 Max Effective Bond Cap' : ''}"
                  >
                    {formatBondCell(node, currencyMode)}
                    {#if node.isOverEffectiveCap}
                      <span class="cap-mark" title="Above 2/3 Max Effective Bond Cap">^</span>
                    {/if}
                  </td>
                  <td class="col-fee num dim">{node.operatorFeePct.toFixed(1)}%</td>
                  {#if showActiveColumns}
                    <td class="col-award num" title="{formatWholeRune(node.currentAwardRune)} RUNE ({formatCompactUsd(node.currentAwardUsd)})">
                      {formatAwardCell(node, currencyMode)}
                    </td>
                    <td class="col-yield num white-col">{formatYieldCell(node, yieldMode)}</td>
                  {/if}
                  <td class="col-slash num">
                    {node.slashPoints.toLocaleString('en-US')}
                  </td>
                  {#if showActiveColumns}
                    <td class="col-age num dim" title="Active since block #{node.activeBlockHeight.toLocaleString('en-US')}">
                      {formatAgeCell(node)}
                    </td>
                  {/if}
                  <td class="col-ver" class:white-col={node.isLatestVersion} class:warn={!node.isLatestVersion && node.isActive}>
                    {node.version || '—'}
                  </td>
                  {#if hasVaultData}
                    <td class="col-vault">
                      {#if node.vaultShort}
                        <span class="vault-tag" style="border-color: {vaultColor(node.vaultColorIndex)}; color: {vaultColor(node.vaultColorIndex)}">
                          {node.vaultShort}
                        </span>
                      {:else}
                        <span class="dim">—</span>
                      {/if}
                    </td>
                  {/if}
                  {#if viewMode === 'compact'}
                    <td class="col-chains">
                      {#if !node.isActive && !node.isStandby}
                        <span class="dim">—</span>
                      {:else if !node.isActive && !node.hasScannerData}
                        <span class="dim" title="Standby nodes do not submit on-chain chain observations; no live Bifrost probe available">NO PROBE</span>
                      {:else if node.allChainsSynced && node.allScannersHealthy && !(node.missingPreObsChains?.length > 0)}
                        {#if node.isActive}
                          <span class="chain-ok">✓ ALL ({model.observedChains.length})</span>
                        {:else}
                          <span class="chain-ok" title="Standby node does not submit on-chain observations · {node.healthyScannerCount} live Bifrost scanners healthy">✓ BFR ({node.healthyScannerCount})</span>
                        {/if}
                      {:else}
                        {@const alerts = compactChainAlerts(node)}
                        <div class="chain-pills">
                          {#each alerts.visible as item (item.key)}
                            <span
                              class="chain-pill"
                              class:err={item.severity === 'err'}
                              class:warn={item.severity === 'warn'}
                              title={item.title}
                            >
                              {item.text}
                            </span>
                          {/each}
                          {#if alerts.overflowCount > 0}
                            <span class="chain-more" title={alerts.overflowTitle}>+{alerts.overflowCount}</span>
                          {/if}
                        </div>
                      {/if}
                    </td>
                  {:else}
                    {#each node.chains as ch}
                      <td
                        class="col-chain-cell num"
                        class:ch-ok={ch.state === 'ok'}
                        class:ch-warn={ch.state === 'warn'}
                        class:ch-err={ch.state === 'err'}
                        class:ch-unk={ch.state === 'unknown'}
                        title={chainCellTooltip(ch, node)}
                      >
                        {ch.matrixLabel ?? (ch.scannerHealthy === false ? '!' : ch.diffLabel)}
                      </td>
                    {/each}
                  {/if}
                </tr>

                {#if isExpanded}
                  <tr class="detail-row">
                    <td colspan={tableColSpan} class="detail-cell">
                      <div class="drawer-shell">
                        <div class="drawer-header">
                          <div class="drawer-title">
                            <span class="marker">▌</span>
                            <strong>NODE INSPECTOR · .{node.shortAddr}</strong>
                            <span class="tag" class:ok={node.isActive} class:info={node.isEligible} class:dim={!node.isActive && !node.isEligible}>
                              {node.status.toUpperCase()}
                            </span>
                            {#if node.isJailed}
                              <span
                                role="note"
                                class="tag err tip-trigger"
                                on:mouseenter={(e) => showTooltip(e, jailTooltip(node))}
                                on:mouseleave={hideTooltip}
                              >
                                JAILED · {node.jailBlocksLeft.toLocaleString('en-US')} BLKS LEFT
                              </span>
                            {/if}
                          </div>
                          <div class="drawer-links">
                            <a class="bracket-link" href="/vote-tracker?key={encodeURIComponent(node.nodeAddress)}">
                              [V] votes
                            </a>
                            <a class="bracket-link" href="/thorfolio?addresses={encodeURIComponent(node.operatorAddress)}">
                              [T] thorfolio
                            </a>
                            <a class="bracket-link" href="https://thorchain.net/node/{node.nodeAddress}" target="_blank" rel="noopener noreferrer">
                              [↗] thorchain.net
                            </a>
                            <a class="bracket-link" href="https://runescan.io/address/{node.nodeAddress}" target="_blank" rel="noopener noreferrer">
                              [↗] runescan
                            </a>
                            {#if node.runebond?.available}
                              <a class="bracket-link" href={node.runebond.url} target="_blank" rel="noopener noreferrer">
                                [⬡] runebond
                              </a>
                            {/if}
                            {#if node.ipAddress}
                              <a class="bracket-link" href="http://{node.ipAddress}:6040/status/scanner" target="_blank" rel="noopener noreferrer">
                                [:] scanner:6040
                              </a>
                            {/if}
                            <button type="button" class="bracket-btn" on:click={() => toggleExpand(node.nodeAddress)}>
                              <span class="b-char">[</span><span class="b-key">×</span><span class="b-char">]</span> close
                            </button>
                          </div>
                        </div>

                        <div class="drawer-grid">
                          <!-- Panel 1: Identity & Operations -->
                          <div class="drawer-panel">
                            <div class="panel-label">IDENTITY &amp; STATUS</div>
                            <dl class="kv-list">
                              <dt>NODE ADDRESS</dt>
                              <dd class="mono-wrap">
                                <a
                                  class="addr-link mono-addr"
                                  href="https://thorchain.net/node/{node.nodeAddress}"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title="View node on thorchain.net: {node.nodeAddress}"
                                >
                                  {node.nodeAddress}
                                </a>
                                <button type="button" class="copy-mini" title="Copy node address" on:click={() => copyText(node.nodeAddress, `d-node:${node.nodeAddress}`)}>
                                  {copiedKey === `d-node:${node.nodeAddress}` ? '✓' : '⧉'}
                                </button>
                              </dd>

                              <dt>OPERATOR</dt>
                              <dd class="mono-wrap">
                                {#if node.operatorAddress}
                                  <a
                                    class="addr-link mono-addr"
                                    class:censor-op={Boolean(node.operatorCensorFlag)}
                                    href="https://thorchain.net/address/{node.operatorAddress}"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={node.operatorCensorFlag ? undefined : `View operator on thorchain.net: ${node.operatorAddress}`}
                                    aria-label={node.operatorCensorFlag ? node.operatorCensorFlag.tooltip : undefined}
                                    on:mouseenter={(e) => node.operatorCensorFlag && showTooltip(e, censorOperatorTooltip(node))}
                                    on:mouseleave={hideTooltip}
                                  >
                                    {node.operatorAddress}
                                  </a>
                                  <button type="button" class="copy-mini" title="Copy operator address" on:click={() => copyText(node.operatorAddress, `d-op:${node.nodeAddress}`)}>
                                    {copiedKey === `d-op:${node.nodeAddress}` ? '✓' : '⧉'}
                                  </button>
                                {:else}
                                  <span>—</span>
                                {/if}
                              </dd>

                              <dt>IP / HOST</dt>
                              <dd>
                                <span>{node.ipAddress || '—'}</span>
                                {#if node.ipAddress}
                                  <button type="button" class="copy-mini" on:click={() => copyText(node.ipAddress, `d-ip:${node.nodeAddress}`)}>
                                    {copiedKey === `d-ip:${node.nodeAddress}` ? '✓' : '⧉'}
                                  </button>
                                {/if}
                                <span class="sep">·</span>
                                <span>{node.isp || 'Unknown ISP'}</span>
                                {#if node.countryCode}
                                  <span class="sep">·</span>
                                  <span>{node.countryFlag} {node.countryCode}</span>
                                {/if}
                              </dd>

                              <dt>PREFLIGHT</dt>
                              <dd>
                                <span class:ok={node.isPreflightReady} class:warn={!node.isPreflightReady}>
                                  {node.preflightStatus || 'Unknown'} (code {node.preflightCode ?? '—'})
                                </span>
                                {#if node.preflightReason && node.preflightReason !== 'OK'}
                                  <span class="dim"> — {node.preflightReason}</span>
                                {/if}
                              </dd>

                              <dt>HEIGHTS</dt>
                              <dd>
                                <span class="nowrap">Active #{node.activeBlockHeight ? node.activeBlockHeight.toLocaleString('en-US') : '—'}</span>
                                <span class="sep">·</span>
                                <span class="nowrap">Status #{node.statusSince ? node.statusSince.toLocaleString('en-US') : '—'}</span>
                                <span class="sep">·</span>
                                <span class="nowrap">Missing {node.missingBlocks}</span>
                              </dd>

                              <dt>JAIL</dt>
                              <dd>
                                {#if node.isJailed}
                                  <span class="err">Active until #{node.jailReleaseHeight.toLocaleString('en-US')} ({node.jailBlocksLeft} blks) — {node.jailReason || 'no reason'}</span>
                                {:else if node.lastJailAgoBlocks !== null}
                                  <span class="dim">Unjailed {node.lastJailAgoBlocks.toLocaleString('en-US')} blks ago{node.jailReason ? ` (${node.jailReason})` : ''}</span>
                                {:else}
                                  <span class="ok">Clean</span>
                                {/if}
                              </dd>

                              {#if node.currentVault}
                                <dt>CURRENT VAULT</dt>
                                <dd class="mono-wrap">
                                  <span>{node.currentVault}</span>
                                  {#if node.vaultCount > 1}
                                    <span class="dim">({node.vaultCount} total)</span>
                                  {/if}
                                </dd>
                              {/if}
                            </dl>
                          </div>

                          <!-- Panel 2: Bond & Yield Economics -->
                          <div class="drawer-panel">
                            <div class="panel-label">BOND &amp; YIELD ECONOMICS</div>
                            <dl class="kv-list">
                              <dt>TOTAL BOND</dt>
                              <dd>
                                <strong class="accent">{formatWholeRune(node.totalBondRune)} RUNE</strong>
                                <span class="sep">·</span>
                                <span>{formatCompactUsd(node.totalBondUsd)}</span>
                                {#if node.isOverEffectiveCap}
                                  <span class="tag warn">ABOVE EFF CAP</span>
                                {/if}
                              </dd>

                              <dt>CURRENT AWARD</dt>
                              <dd>
                                <strong>{formatWholeRune(node.currentAwardRune)} RUNE</strong>
                                <span class="sep">·</span>
                                <span>{formatCompactUsd(node.currentAwardUsd)}</span>
                              </dd>

                              <dt>EST. YIELD</dt>
                              <dd>
                                <strong class="amber">{node.apr !== null ? `${node.apr.toFixed(2)}% APR` : '—'}</strong>
                                {#if node.apy !== null}
                                  <span class="sep">·</span>
                                  <span>{node.apy.toFixed(2)}% APY</span>
                                {/if}
                              </dd>

                              <dt>EST. RETURN</dt>
                              <dd>
                                {#if node.monthlyReturnRune !== null}
                                  <span>{formatCompactRune(node.monthlyReturnRune)}/mo ({formatCompactUsd(node.monthlyReturnUsd)})</span>
                                  <span class="sep">·</span>
                                  <span>{formatCompactRune(node.annualReturnRune)}/yr</span>
                                {:else}
                                  <span class="dim">—</span>
                                {/if}
                              </dd>

                              <dt>OPERATOR FEE</dt>
                              <dd>
                                {node.operatorFeePct.toFixed(2)}%
                                <span class="sep">·</span>
                                {node.providerCount} / {model.governance.maxBondProviders} providers
                              </dd>

                              <dt>SLASH POINTS</dt>
                              <dd>
                                {node.slashPoints.toLocaleString('en-US')}
                              </dd>

                              {#if node.runebond?.available}
                                <dt>RUNEBOND</dt>
                                <dd>
                                  <a class="mini-link" href={node.runebond.url} target="_blank" rel="noopener noreferrer">
                                    Listed on RUNEBond ↗
                                  </a>
                                  <span class="sep">·</span>
                                  <span>Cap {node.runebond.capacityRune > 0 ? '+' : ''}{formatWholeRune(node.runebond.capacityRune)} RUNE</span>
                                  <span class="sep">·</span>
                                  <span class="dim">Min {formatWholeRune(node.runebond.minRune)}</span>
                                </dd>
                              {/if}

                              {#if node.brune?.isListed}
                                <dt>RUJIRA bRUNE</dt>
                                <dd>
                                  <span class="tag" class:ok={node.brune.acceptingBond === true} class:info={node.brune.acceptingBond !== true}>
                                    {node.brune.acceptingBond === true ? 'ACCEPTING BOND' : (node.brune.acceptingBond === false ? 'FULLY BONDED' : 'BONDED')}
                                  </span>
                                  <span>Bonded {formatWholeRune(node.brune.bondedRune)} RUNE</span>
                                  {#if node.brune.capacityRune !== null}
                                    <span class="sep">·</span>
                                    <span class="dim">Cap {formatWholeRune(node.brune.capacityRune)} RUNE</span>
                                  {/if}
                                </dd>
                              {/if}
                            </dl>
                          </div>

                          <!-- Panel 3: Bond Providers -->
                          <div class="drawer-panel span-2">
                            <div class="panel-label">
                              <span>BOND PROVIDERS ({node.providerCount})</span>
                              <span class="dim">FEE {node.operatorFeePct.toFixed(2)}%</span>
                            </div>
                            {#if node.providers.length > 0}
                              <div class="provider-bar">
                                {#each node.providers.slice(0, 12) as prov, pIdx}
                                  <div
                                    class="prov-seg"
                                    style="width: {prov.sharePct.toFixed(2)}%; background: {prov.isOperator ? 'var(--term-accent)' : VAULT_COLORS[(pIdx + 1) % VAULT_COLORS.length]}"
                                    title=".{prov.shortAddr}{prov.isOperator ? ' (Operator)' : ''}: {formatWholeRune(prov.bondRune)} RUNE ({prov.sharePct.toFixed(1)}%)"
                                  ></div>
                                {/each}
                              </div>
                              <div class="subtable-wrap">
                                <table class="sub-table">
                                  <thead>
                                    <tr>
                                      <th>PROVIDER</th>
                                      <th class="num">BOND (RUNE)</th>
                                      <th class="num">USD</th>
                                      <th class="num">SHARE</th>
                                      <th class="num">LINKS</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {#each node.providers as prov (prov.address)}
                                      <tr>
                                        <td>
                                          <a
                                            class="addr-link prov-addr"
                                            href="https://thorchain.net/address/{prov.address}"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            title="View address on thorchain.net"
                                          >
                                            {prov.address}
                                          </a>
                                          {#if prov.isOperator}
                                            <span class="tag ok">OP</span>
                                          {/if}
                                          {#if prov.isBruneContract}
                                            <span class="tag info">bRUNE</span>
                                          {/if}
                                          <button type="button" class="copy-mini" on:click={() => copyText(prov.address, `prov:${node.nodeAddress}:${prov.address}`)}>
                                            {copiedKey === `prov:${node.nodeAddress}:${prov.address}` ? '✓' : '⧉'}
                                          </button>
                                        </td>
                                        <td class="num white-col">{formatWholeRune(prov.bondRune)}</td>
                                        <td class="num dim">{formatCompactUsd(prov.bondUsd)}</td>
                                        <td class="num">{prov.sharePct.toFixed(2)}%</td>
                                        <td class="num">
                                          <a class="mini-link" href="/thorfolio?addresses={encodeURIComponent(prov.address)}">Thorfolio</a>
                                        </td>
                                      </tr>
                                    {/each}
                                  </tbody>
                                </table>
                              </div>
                            {:else}
                              <p class="dim">No bond provider entries recorded.</p>
                            {/if}
                          </div>

                          <!-- Panel 4: 13-Chain Observer + Bifrost Scanner Health -->
                          <div class="drawer-panel span-2">
                            <div class="panel-label">
                              <span>{node.isActive ? 'OBSERVED CHAINS & BIFROST SCANNERS' : 'BIFROST SCANNERS'} ({node.chains.length})</span>
                              <span class="dim">
                                {#if node.isActive}
                                  {node.hasScannerData ? 'VANAHEIMEX BIFROST LIVE' : 'NO BIFROST PROBE'}
                                {:else}
                                  {node.status.toUpperCase()} · ON-CHAIN OBS INACTIVE · {node.hasScannerData ? 'VANAHEIMEX BIFROST LIVE' : 'NO BIFROST PROBE'}
                                {/if}
                              </span>
                            </div>
                            <div class="chain-grid">
                              {#each node.chains as ch (ch.chain)}
                                <div
                                  class="chain-card"
                                  class:ch-err={ch.state === 'err'}
                                  class:ch-warn={ch.state === 'warn'}
                                  title={chainCellTooltip(ch, node)}
                                >
                                  <div class="cc-top">
                                    <strong>{ch.chain}</strong>
                                    <span class:ok={ch.state === 'ok'} class:warn={ch.state === 'warn'} class:err={ch.state === 'err'} class:dim={ch.state === 'unknown'}>
                                      {ch.diffLabel}
                                    </span>
                                  </div>
                                  <div class="cc-sub">
                                    {#if ch.obsApplicable}
                                      <span>OBS {ch.observedHeight ? ch.observedHeight.toLocaleString('en-US') : '—'}</span>
                                    {:else if ch.preObservation && ch.scannerStatus?.startsWith('paused') && ch.scannerChainHeight}
                                      <span>TIP {ch.scannerChainHeight.toLocaleString('en-US')}</span>
                                    {:else if ch.scannerBlockHeight}
                                      <span>SCAN {ch.scannerBlockHeight.toLocaleString('en-US')}</span>
                                    {:else if ch.observedHeight}
                                      <span class="dim">LAST {ch.observedHeight.toLocaleString('en-US')}</span>
                                    {:else}
                                      <span class="dim">SCAN —</span>
                                    {/if}
                                    {#if ch.preObservation && ch.scannerStatus === 'paused-synced'}
                                      <span class="dim">BFR PAUSED</span>
                                    {:else if ch.preObservation && ch.scannerStatus === 'paused-syncing'}
                                      <span class="warn">SYNCING</span>
                                    {:else if ch.preObservation && ch.scannerStatus === 'missing'}
                                      <span class="warn">BFR OFF</span>
                                    {:else if ch.scannerHealthy !== null}
                                      <span class:ok={ch.scannerHealthy} class:err={!ch.scannerHealthy}>
                                        BFR {ch.scannerHealthy ? (ch.scannerDiff ? `-${ch.scannerDiff}` : 'OK') : 'ERR'}
                                      </span>
                                    {:else}
                                      <span class="dim">BFR —</span>
                                    {/if}
                                  </div>
                                </div>
                              {/each}
                            </div>
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            {/if}
          </tbody>
        </table>
      </div>

      <footer class="table-footer">
        <span>
          GOVERNANCE: MIN BOND <strong>{formatCompactRune(model.governance.minimumBondRune)} RUNE</strong>
          · NEW/CHURN <strong>{model.governance.newNodesPerChurn}</strong>
          · INTERVAL <strong>{model.governance.churnInterval.toLocaleString('en-US')} BLKS ({model.churn.churnIntervalDays.toFixed(1)}d)</strong>
          · LAST CHURN <strong>#{model.churn.lastChurnHeight ? model.churn.lastChurnHeight.toLocaleString('en-US') : '—'}</strong>
        </span>
        <span>
          NODES {formatLocalDateTime(model.freshness.nodesFetchedAt)}
          {#if model.freshness.scannersFetchedAt}
            · SCANNERS {formatLocalTime(model.freshness.scannersFetchedAt)}
          {/if}
        </span>
      </footer>
    </section>
  {/if}

  {#if hoverTip}
    <div
      class="term-tooltip tone-{hoverTip.tone || 'dim'}"
      class:place-above={hoverTip.placeAbove}
      role="tooltip"
      style="left: {hoverTip.x}px; top: {hoverTip.y}px;"
    >
      <div class="tt-head">
        <span class="tt-title">{hoverTip.title}</span>
        {#if hoverTip.pill}
          <span class="tag {hoverTip.pillTone || 'dim'} tt-pill">{hoverTip.pill}</span>
        {/if}
      </div>
      {#if hoverTip.lines?.length}
        <ul class="tt-lines">
          {#each hoverTip.lines as line}
            <li>{line}</li>
          {/each}
        </ul>
      {/if}
      {#if hoverTip.footer}
        <div class="tt-foot">{hoverTip.footer}</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .nodes-page {
    width: 100%;
    max-width: 1440px;
    margin: 0 auto;
    padding: 24px 24px 56px;
    color: var(--term-text-body);
    font-family: var(--term-font-body);
  }

  /* Command-line header */
  .cmd-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    color: var(--term-text-3);
    margin-bottom: 18px;
  }
  .cmd-left {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .cmd-prompt {
    color: var(--term-accent);
    font-weight: 700;
  }
  .cmd-verb {
    color: var(--term-text);
    font-weight: 700;
  }
  .cmd-args {
    color: var(--term-text-3);
  }
  .cmd-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .meta-asof {
    font-size: 11px;
    color: var(--term-text-2);
    letter-spacing: 0.06em;
  }

  /* Title Row & Rule */
  .title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 14px 20px;
    margin-bottom: 16px;
  }
  .title-left {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 10px;
    flex: 1 1 520px;
    min-width: 0;
  }
  .page-title {
    margin: 0;
    font-family: var(--term-font-mono);
    font-size: 30px;
    font-weight: 800;
    letter-spacing: 0.06em;
    line-height: 1.1;
    color: var(--term-text);
    text-transform: uppercase;
    flex-basis: 100%;
  }
  .cursor {
    color: var(--term-accent);
    animation: blink 1s steps(2, start) infinite;
  }
  .page-lede {
    flex: 0 0 100%;
    margin: 0 0 8px;
    font-size: 14px;
    line-height: 1.5;
    color: var(--term-text-2);
  }
  .ticker-chip {
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-2);
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    padding: 3px 8px;
    letter-spacing: 0.06em;
  }
  .ticker-chip strong {
    color: var(--term-text);
  }
  .ticker-chip strong.accent { color: var(--term-accent); }
  .ticker-chip strong.amber { color: var(--term-amber); }
  .ticker-chip strong.err { color: var(--term-error); }
  .rule {
    height: 1px;
    background: linear-gradient(90deg, var(--term-accent) 0%, var(--term-border) 14%, var(--term-border) 100%);
    margin-bottom: 22px;
  }

  /* Status pills & bracket buttons */
  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--term-font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.1em;
    padding: 3px 8px;
    border-radius: 9999px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    color: var(--term-text-3);
    text-transform: uppercase;
  }
  .status-pill.ok {
    border-color: var(--term-accent-edge);
    color: var(--term-accent);
  }
  .status-pill.warn {
    border-color: var(--term-amber-edge);
    color: var(--term-amber);
  }
  .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 9999px;
    background: var(--term-text-6);
  }
  .status-dot.ok {
    background: var(--term-accent);
    box-shadow: var(--term-accent-glow);
  }
  .status-dot.warn {
    background: var(--term-amber);
  }
  .status-dot.pulse {
    animation: pulse-dot 2s infinite;
  }

  .bracket-btn,
  .bracket-link {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-2);
    background: transparent;
    border: 1px solid var(--term-border);
    padding: 4px 9px;
    cursor: pointer;
    text-decoration: none;
    transition: border-color var(--term-transition), color var(--term-transition);
  }
  .bracket-btn:hover:not(:disabled),
  .bracket-link:hover {
    border-color: var(--term-accent);
    color: var(--term-accent);
  }
  .bracket-btn:disabled {
    opacity: 0.5;
    cursor: wait;
  }
  .b-char {
    color: var(--term-text-5);
  }
  .b-key {
    color: var(--term-accent);
    font-weight: 700;
  }

  /* Alerts & Loading */
  .alert {
    display: flex;
    align-items: center;
    gap: 10px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    padding: 10px 14px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    margin-bottom: 14px;
  }
  .alert.err .alert-tag { color: var(--term-error); font-weight: 800; }
  .alert.warn .alert-tag { color: var(--term-amber); font-weight: 800; }
  .alert-msg { flex: 1; color: var(--term-text-2); }

  .loading-shell {
    display: flex;
    align-items: center;
    gap: 12px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    letter-spacing: 0.08em;
    padding: 36px 20px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    color: var(--term-text-3);
  }
  .marquee {
    color: var(--term-accent);
    font-weight: 700;
  }

  /* 4-up Flush Metric Grid */
  .metric-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    margin-bottom: 24px;
  }
  .metric-cell {
    padding: 18px 20px;
    border-right: 1px solid var(--term-border);
    transition: background var(--term-transition);
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 128px;
  }
  .metric-cell:last-child {
    border-right: none;
  }
  .metric-cell:hover {
    background: var(--term-surface-hover);
  }
  .metric-head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    letter-spacing: 0.1em;
    color: var(--term-text-2);
  }
  .metric-idx {
    color: var(--term-accent);
    font-weight: 700;
  }
  .metric-label {
    font-weight: 700;
    color: var(--term-text-body);
  }
  .metric-meta {
    margin-left: auto;
    font-size: 11px;
    color: var(--term-text-3);
    letter-spacing: 0.06em;
  }
  .metric-badge {
    margin-left: auto;
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border: 1px solid var(--term-border);
    letter-spacing: 0.08em;
  }
  .metric-badge.ok {
    color: var(--term-accent);
    border-color: var(--term-accent-edge);
  }
  .metric-badge.warn {
    color: var(--term-amber);
    border-color: var(--term-amber-edge);
  }
  .metric-value {
    font-family: var(--term-font-mono);
    font-size: 28px;
    font-weight: 800;
    line-height: 1.15;
    color: var(--term-text);
    font-variant-numeric: tabular-nums;
  }
  .metric-denom,
  .metric-unit {
    font-size: 13px;
    font-weight: 600;
    color: var(--term-text-2);
    margin-left: 3px;
  }
  .metric-sub {
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    color: var(--term-text-body);
    font-variant-numeric: tabular-nums;
  }
  .metric-sub.dim {
    color: var(--term-text-3);
  }

  /* Flat Terminal Block */
  .block {
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    padding: 20px 22px 24px;
    margin-bottom: 24px;
  }
  .distribution-block.collapsed {
    padding: 11px 18px;
  }
  .block-head-btn {
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0;
    margin-bottom: 14px;
    background: transparent;
    border: none;
    cursor: pointer;
    text-align: left;
  }
  .distribution-block.collapsed .block-head-btn {
    margin-bottom: 0;
  }
  .block-head-btn:hover h2,
  .block-head-btn:hover .block-chev {
    color: var(--term-accent);
  }
  .block-chev {
    font-family: var(--term-font-mono);
    font-size: 12px;
    color: var(--term-text-2);
    transition: color var(--term-transition);
  }
  .block-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .block-title h2 {
    margin: 0;
    font-family: var(--term-font-mono);
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--term-text);
    transition: color var(--term-transition);
  }
  .marker {
    color: var(--term-accent);
    font-family: var(--term-font-mono);
  }
  .block-meta {
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-3);
    letter-spacing: 0.08em;
  }

  /* Scheduled Upgrade Box inside Version Rollout */
  .upgrade-box {
    margin-top: auto;
    padding: 9px 10px;
    border: 1px solid var(--term-accent-edge);
    background: var(--term-accent-soft);
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-family: var(--term-font-mono);
  }
  .upg-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 10.5px;
    letter-spacing: 0.08em;
  }
  .upg-tag {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 700;
    color: var(--term-accent);
  }
  .upg-votes {
    color: var(--term-text-2);
    font-weight: 600;
  }
  .upg-main {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 5px;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
  }
  .upg-ver {
    font-weight: 800;
  }
  .upg-height {
    color: var(--term-text);
    font-weight: 700;
  }
  .upg-timer {
    font-size: 22px;
    font-weight: 800;
    line-height: 1.15;
    letter-spacing: 0.03em;
    font-variant-numeric: tabular-nums;
    margin: 2px 0;
  }
  .upg-sub {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--term-text-2);
    font-variant-numeric: tabular-nums;
  }

  /* Distribution 3-Column Grid */
  .dist-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
  }
  .dist-col {
    border: 1px solid var(--term-border-faint);
    background: var(--term-surface-inset);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .dist-col-head {
    display: flex;
    justify-content: space-between;
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    color: var(--term-text-body);
  }
  .dist-hint {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--term-text-3);
  }

  .stacked-bar {
    position: relative;
    display: flex;
    height: 10px;
    width: 100%;
    background: var(--term-border-faint);
    border: 1px solid var(--term-border);
  }
  .bar-seg {
    height: 100%;
    border-right: 1px solid var(--term-bg);
  }
  .bar-seg.seg-ok { background: var(--term-accent); }
  .bar-seg.seg-amber { background: var(--term-amber); }
  .bar-seg.seg-muted { background: var(--term-info); }
  .consensus-tick {
    position: absolute;
    left: 66.67%;
    top: -3px;
    bottom: -3px;
    width: 1px;
    background: var(--term-text-strong);
    pointer-events: none;
  }

  .chip-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .facet-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    padding: 3px 7px;
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    color: var(--term-text-body);
    cursor: pointer;
    transition: border-color var(--term-transition), background var(--term-transition);
  }
  .facet-chip:hover,
  .facet-chip.active {
    border-color: var(--term-accent);
    background: var(--term-accent-soft);
    color: var(--term-text-strong);
  }
  .chip-dot {
    width: 6px;
    height: 6px;
    border-radius: 9999px;
  }
  .chip-dot.ok { background: var(--term-accent); }
  .chip-dot.warn { background: var(--term-amber); }
  .chip-count {
    color: var(--term-text-3);
    font-size: 11px;
  }

  .isp-bars {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .isp-row {
    display: grid;
    grid-template-columns: minmax(90px, 1.1fr) 1fr auto;
    align-items: center;
    gap: 8px;
    background: transparent;
    border: 1px solid transparent;
    padding: 2px 4px;
    cursor: pointer;
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    color: var(--term-text-body);
    text-align: left;
  }
  .isp-row:hover,
  .isp-row.active {
    border-color: var(--term-accent);
    background: var(--term-accent-soft);
  }
  .isp-name {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mini-isp-logo,
  .row-isp-logo {
    width: 14px;
    height: 14px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .mini-track {
    height: 6px;
    background: var(--term-border-faint);
    border: 1px solid var(--term-border);
    overflow: hidden;
  }
  .mini-fill {
    display: block;
    height: 100%;
    background: var(--term-accent);
  }
  .mini-fill.warn {
    background: var(--term-amber);
  }
  .isp-pct {
    color: var(--term-text-2);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .churn-queue-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 6px;
    border-top: 1px dashed var(--term-border);
  }
  .churn-lane {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-family: var(--term-font-mono);
    font-size: 11px;
  }
  .lane-tag {
    flex-shrink: 0;
    min-width: 64px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 2px 5px;
    border: 1px solid var(--term-border);
    text-align: center;
  }
  .lane-tag.err { color: var(--term-error); border-color: rgba(224, 82, 96, 0.4); }
  .lane-tag.ok { color: var(--term-accent); border-color: var(--term-accent-edge); }
  .lane-nodes {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .node-pill {
    font-family: var(--term-font-mono);
    font-size: 11px;
    padding: 2px 6px;
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    color: var(--term-text);
    cursor: pointer;
  }
  .node-pill.err:hover { border-color: var(--term-error); color: var(--term-error); }
  .node-pill.ok:hover { border-color: var(--term-accent); color: var(--term-accent); }
  .pill-sub {
    color: var(--term-text-3);
    margin-left: 2px;
  }

  /* Toolbar */
  .table-block {
    padding: 14px 16px 14px;
  }
  .toolbar-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 16px;
  }
  .tab-strip {
    display: flex;
    flex-wrap: wrap;
    border: 1px solid var(--term-border);
    gap: 8px;
  }
  .tab-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    padding: 6px 11px;
    background: var(--term-surface);
    color: var(--term-text-2);
    border: none;
    border-right: 1px solid var(--term-border);
    cursor: pointer;
    transition: background var(--term-transition), color var(--term-transition);
  }
  .tab-btn:last-child { border-right: none; }
  .tab-btn:hover { background: var(--term-surface-hover); color: var(--term-text); }
  .tab-btn.active {
    background: var(--term-accent-soft);
    color: var(--term-accent);
    box-shadow: inset 0 -2px 0 var(--term-accent);
  }
  .tab-count {
    font-size: 11px;
    color: var(--term-text-3);
  }
  .tab-btn.active .tab-count {
    color: var(--term-accent);
  }

  .view-switches {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .seg-group {
    display: inline-flex;
    border: 1px solid var(--term-border);
  }
  .seg-btn {
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    padding: 5px 9px;
    background: var(--term-surface);
    color: var(--term-text-2);
    border: none;
    border-right: 1px solid var(--term-border);
    cursor: pointer;
  }
  .seg-btn:last-child { border-right: none; }
  .seg-btn:hover { color: var(--term-text); }
  .seg-btn.active {
    background: var(--term-accent-soft);
    color: var(--term-accent);
  }

  .toolbar-bottom {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }
  .search-wrap {
    flex: 1 1 280px;
    display: flex;
    align-items: center;
    border: 1px solid var(--term-border);
    background: var(--term-surface-inset);
    padding: 0 10px;
  }
  .search-wrap:focus-within {
    border-color: var(--term-accent);
  }
  .search-prefix {
    font-family: var(--term-font-mono);
    font-size: 12px;
    color: var(--term-accent);
    font-weight: 700;
    margin-right: 7px;
  }
  .search-wrap input {
    width: 100%;
    background: transparent;
    border: none;
    outline: none;
    color: var(--term-text);
    font-family: var(--term-font-mono);
    font-size: 12px;
    padding: 7px 0;
  }
  .search-wrap input::placeholder {
    color: var(--term-text-4);
  }

  .quick-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .qf-btn {
    font-family: var(--term-font-mono);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.07em;
    padding: 5px 8px;
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    color: var(--term-text-2);
    cursor: pointer;
  }
  .qf-btn:hover { border-color: var(--term-text-3); color: var(--term-text); }
  .qf-btn.active {
    border-color: var(--term-accent);
    background: var(--term-accent-soft);
    color: var(--term-accent);
  }

  .result-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    color: var(--term-text-2);
    white-space: nowrap;
  }
  .clear-btn {
    background: transparent;
    border: none;
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-amber);
    cursor: pointer;
    padding: 0;
  }

  .active-facets {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 10px;
    font-family: var(--term-font-mono);
    font-size: 11px;
  }
  .facet-label { color: var(--term-text-5); font-size: 10px; letter-spacing: 0.1em; }
  .active-facet {
    font-family: var(--term-font-mono);
    font-size: 11px;
    padding: 2px 8px;
    background: var(--term-accent-soft);
    border: 1px solid var(--term-accent-edge);
    color: var(--term-accent);
    cursor: pointer;
  }

  /* Mono Data Table */
  .table-scroll {
    width: 100%;
    overflow-x: auto;
    container-type: inline-size;
    border: 1px solid var(--term-border);
    background: var(--term-surface-deep);
  }
  .term-table {
    width: 100%;
    border-collapse: collapse;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .term-table thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--term-surface);
    color: var(--term-text-body);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-align: left;
    padding: 9px 7px;
    border-bottom: 1px solid var(--term-border);
    white-space: nowrap;
    user-select: none;
  }
  .term-table thead th:first-child,
  .node-row td:first-child {
    padding-left: 8px;
  }
  .term-table thead th:last-child,
  .node-row td:last-child {
    padding-right: 8px;
  }
  .term-table thead th.sortable {
    cursor: pointer;
  }
  .term-table thead th.sortable:hover {
    color: var(--term-accent);
  }
  .term-table th.num,
  .term-table td.num {
    text-align: right;
  }

  .node-row {
    border-bottom: 1px solid var(--term-border-faint);
    color: var(--term-text-body);
    cursor: pointer;
    transition: background var(--term-transition);
  }
  .node-row:hover {
    background: var(--term-surface-hover);
  }
  .node-row.expanded {
    background: var(--term-accent-soft);
  }
  .node-row.starred {
    background: var(--term-amber-soft);
    box-shadow: inset 2px 0 0 var(--term-amber);
  }
  .node-row.starred:hover {
    background: rgba(242, 190, 54, 0.14);
  }
  .node-row.starred.expanded {
    background: rgba(242, 190, 54, 0.13);
  }
  .node-row.churn-out {
    box-shadow: inset 2px 0 0 var(--term-error);
  }
  .node-row.churn-in {
    box-shadow: inset 2px 0 0 var(--term-accent);
  }
  .white-col { color: var(--term-text); font-weight: 700; }
  .node-row td {
    padding: 11px 7px;
    white-space: nowrap;
    vertical-align: middle;
  }

  .matrix-mode .sticky-node {
    position: sticky;
    left: 0;
    z-index: 3;
    background: var(--term-surface);
    border-right: 1px solid var(--term-border);
  }
  .matrix-mode .node-row:hover .sticky-node {
    background: var(--term-surface-hover);
  }
  .matrix-mode .node-row.starred .sticky-node {
    background: #1d180c;
  }
  .matrix-mode .node-row.starred:hover .sticky-node {
    background: #27200e;
  }

  .col-num { width: 32px; text-align: right; }
  .col-star { width: 28px; text-align: center; padding: 4px !important; }
  .star-btn {
    background: transparent;
    border: none;
    color: var(--term-text-4);
    font-size: 13px;
    cursor: pointer;
    padding: 2px 4px;
    line-height: 1;
  }
  .star-btn.active {
    color: var(--term-amber);
  }
  .star-btn:hover {
    color: var(--term-text);
  }

  .flags-wrap {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    vertical-align: middle;
  }
  .state-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 9999px;
    flex-shrink: 0;
  }
  .prog-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 17px;
    height: 17px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    text-decoration: none;
    flex-shrink: 0;
    transition: border-color var(--term-transition), background var(--term-transition);
  }
  .rb-badge {
    color: #2dd4bf;
    border-color: rgba(45, 212, 191, 0.35);
    background: rgba(45, 212, 191, 0.08);
  }
  .rb-badge:hover {
    border-color: #2dd4bf;
    background: rgba(45, 212, 191, 0.16);
  }
  .br-badge {
    color: var(--term-info);
    border-color: rgba(85, 136, 204, 0.4);
    background: rgba(85, 136, 204, 0.1);
    cursor: default;
  }
  .br-badge.accepting {
    color: var(--term-accent);
    border-color: var(--term-accent-edge);
    background: var(--term-accent-soft);
  }
  .br-badge.full {
    color: var(--term-info);
    border-color: rgba(85, 136, 204, 0.45);
    background: rgba(85, 136, 204, 0.1);
  }
  .tip-trigger {
    cursor: help;
  }
  .dot-ok { background: var(--term-accent); }
  .dot-warn { background: var(--term-amber); }
  .dot-err { background: var(--term-error); }
  .dot-dim { background: var(--term-text-6); }

  .tag {
    display: inline-block;
    font-family: var(--term-font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 1px 5px;
    border: 1px solid var(--term-border);
    margin-right: 3px;
    color: var(--term-text-3);
  }
  .tag.ok { color: var(--term-accent); border-color: var(--term-accent-edge); background: var(--term-accent-soft); }
  .tag.warn { color: var(--term-amber); border-color: var(--term-amber-edge); background: var(--term-amber-soft); }
  .tag.err { color: var(--term-error); border-color: rgba(224, 82, 96, 0.45); background: rgba(224, 82, 96, 0.08); }
  .tag.info { color: var(--term-info); border-color: rgba(85, 136, 204, 0.45); }
  .tag.dim { color: var(--term-text-5); }

  .chev {
    color: var(--term-text-3);
    margin-right: 4px;
    font-size: 11px;
  }
  .addr-short {
    font-weight: 700;
    color: var(--term-text);
  }
  .prov-badge {
    font-size: 10.5px;
    color: var(--term-text-2);
    border: 1px solid var(--term-border);
    padding: 0 4px;
    margin-left: 4px;
  }
  .copy-mini {
    background: transparent;
    border: none;
    color: var(--term-text-4);
    font-family: var(--term-font-mono);
    font-size: 11px;
    cursor: pointer;
    padding: 1px 3px;
    margin-left: 3px;
  }
  .copy-mini:hover {
    color: var(--term-accent);
  }

  .isp-cell {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 130px;
  }
  .isp-text {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--term-text-body);
  }
  .flag {
    font-size: 13px;
    line-height: 1;
  }
  .op-short {
    color: var(--term-text-2);
  }
  .op-short.censor-op,
  .addr-link.censor-op {
    color: #ff4d5a;
    font-weight: 700;
    text-shadow: 0 0 6px rgba(255, 59, 78, 0.35);
    cursor: help;
  }
  .addr-link.censor-op:hover {
    color: #ff7a84;
  }
  .col-slash {
    color: var(--term-text);
  }
  .cap-mark {
    color: var(--term-amber);
    font-weight: 800;
    margin-left: 2px;
  }
  .vault-tag {
    display: inline-block;
    font-size: 10px;
    font-weight: 700;
    padding: 1px 5px;
    border: 1px solid;
  }

  .chain-ok {
    color: var(--term-accent);
    font-size: 11px;
    font-weight: 600;
  }
  .chain-pills {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .chain-pill {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 5px;
    border: 1px solid var(--term-border);
  }
  .chain-pill.warn { color: var(--term-amber); border-color: var(--term-amber-edge); }
  .chain-pill.err { color: var(--term-error); border-color: rgba(224, 82, 96, 0.45); }
  .chain-more {
    font-size: 10px;
    color: var(--term-text-5);
  }

  .col-chain-cell {
    font-size: 11px;
    padding: 11px 6px !important;
  }
  .ch-ok { color: var(--term-accent); }
  .ch-warn { color: var(--term-amber); font-weight: 700; }
  .ch-err { color: var(--term-error); font-weight: 700; }
  .ch-unk { color: var(--term-text-6); }

  .empty-row {
    text-align: center;
    padding: 28px 12px !important;
    color: var(--term-text-5);
  }

  /* Constrained Inline Node Inspector Drawer (never blows out table width) */
  .detail-row td.detail-cell {
    padding: 0;
    background: var(--term-surface-inset);
    border-bottom: 1px solid var(--term-accent-edge);
  }
  .drawer-shell {
    position: sticky;
    left: 0;
    width: 100cqi;
    max-width: 100cqi;
    box-sizing: border-box;
    overflow: hidden;
    padding: 14px 16px 16px;
    white-space: normal;
  }
  .drawer-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--term-border);
  }
  .drawer-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    letter-spacing: 0.08em;
    color: var(--term-text);
  }
  .drawer-links {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .drawer-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .drawer-panel {
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    padding: 12px 14px;
    min-width: 0;
  }
  .drawer-panel.span-2 {
    grid-column: span 2;
  }
  .panel-label {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    color: var(--term-text-body);
    margin-bottom: 10px;
  }
  .kv-list {
    display: grid;
    grid-template-columns: 106px minmax(0, 1fr);
    gap: 6px 10px;
    margin: 0;
    font-size: 11.5px;
  }
  .kv-list dt {
    color: var(--term-text-3);
    letter-spacing: 0.06em;
  }
  .kv-list dd {
    margin: 0;
    color: var(--term-text-body);
    min-width: 0;
  }
  .mono-wrap {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: nowrap;
    min-width: 0;
  }
  .mono-addr {
    font-size: 10.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .nowrap {
    white-space: nowrap;
  }

  .provider-bar {
    display: flex;
    height: 8px;
    width: 100%;
    border: 1px solid var(--term-border);
    background: var(--term-surface-deep);
    margin-bottom: 10px;
  }
  .prov-seg {
    height: 100%;
    border-right: 1px solid var(--term-bg);
  }
  .subtable-wrap {
    max-height: 220px;
    overflow-y: auto;
    border: 1px solid var(--term-border-faint);
  }
  .sub-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 11px;
  }
  .sub-table th {
    background: var(--term-surface-inset);
    color: var(--term-text-2);
    font-size: 10.5px;
    letter-spacing: 0.08em;
    padding: 6px 8px;
    text-align: left;
    border-bottom: 1px solid var(--term-border);
    position: sticky;
    top: 0;
  }
  .sub-table tbody tr {
    color: var(--term-text-body);
  }
  .sub-table td {
    padding: 5px 8px;
    border-bottom: 1px solid var(--term-border-faint);
    white-space: nowrap;
  }
  .prov-addr {
    color: var(--term-text-body);
  }
  .addr-link {
    color: var(--term-text-body);
    text-decoration: none;
    border-bottom: 1px dotted transparent;
    transition: color var(--term-transition), border-color var(--term-transition);
  }
  .addr-link:hover {
    color: var(--term-accent);
    border-bottom-color: var(--term-accent);
  }
  .mini-link {
    color: var(--term-accent);
    text-decoration: none;
  }
  .mini-link:hover {
    text-decoration: underline;
  }

  /* Floating Terminal Hover Tooltip (never clipped by table scroll) */
  .term-tooltip {
    position: fixed;
    z-index: 700;
    width: 330px;
    max-width: calc(100vw - 24px);
    padding: 10px 12px;
    background: #0d0d0d;
    border: 1px solid var(--term-border);
    font-family: var(--term-font-mono);
    font-size: 11px;
    line-height: 1.45;
    color: var(--term-text-2);
    pointer-events: none;
  }
  .term-tooltip.place-above {
    transform: translateY(-100%);
  }
  .term-tooltip.tone-err {
    border-color: rgba(224, 82, 96, 0.6);
  }
  .term-tooltip.tone-warn {
    border-color: var(--term-amber-edge);
  }
  .term-tooltip.tone-ok {
    border-color: var(--term-accent-edge);
  }
  .term-tooltip.tone-info {
    border-color: rgba(85, 136, 204, 0.6);
  }
  .term-tooltip.tone-rb {
    border-color: rgba(45, 212, 191, 0.55);
  }
  .tt-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 6px;
    margin-bottom: 6px;
    border-bottom: 1px solid var(--term-border-faint);
  }
  .tt-title {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--term-text);
  }
  .tt-pill {
    margin-right: 0;
  }
  .tt-lines {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .tt-lines li {
    color: var(--term-text-2);
    word-break: break-word;
  }
  .tt-foot {
    margin-top: 7px;
    padding-top: 5px;
    border-top: 1px dashed var(--term-border-faint);
    font-size: 10px;
    color: var(--term-text-4);
  }

  .chain-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 6px;
  }
  .chain-card {
    border: 1px solid var(--term-border);
    background: var(--term-surface-inset);
    padding: 7px 9px;
  }
  .chain-card.ch-warn { border-color: var(--term-amber-edge); }
  .chain-card.ch-err { border-color: rgba(224, 82, 96, 0.5); }
  .cc-top {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    margin-bottom: 3px;
  }
  .cc-sub {
    display: flex;
    justify-content: space-between;
    font-size: 10.5px;
    color: var(--term-text-3);
  }

  .table-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-3);
  }
  .table-footer strong {
    color: var(--term-text);
  }

  /* Semantic helpers */
  .accent, .ok { color: var(--term-accent); }
  .amber, .warn { color: var(--term-amber); }
  .err { color: var(--term-error); }
  .dim, .muted { color: var(--term-text-3); }
  .sep { color: var(--term-text-4); margin: 0 3px; }

  @keyframes blink {
    to { visibility: hidden; }
  }
  @keyframes pulse-dot {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.45; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cursor,
    .status-dot.pulse {
      animation: none;
    }
  }

  @media (max-width: 1120px) {
    .metric-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .metric-cell:nth-child(2) {
      border-right: none;
    }
    .metric-cell:nth-child(1),
    .metric-cell:nth-child(2) {
      border-bottom: 1px solid var(--term-border);
    }
    .dist-grid {
      grid-template-columns: 1fr;
    }
    .drawer-grid {
      grid-template-columns: 1fr;
    }
    .drawer-panel.span-2 {
      grid-column: span 1;
    }
  }

  @media (max-width: 680px) {
    .nodes-page { padding: 16px 12px 40px; }
    .kv-list { grid-template-columns: minmax(0, 1fr); gap: 3px; }
    .kv-list dd { margin-bottom: 6px; white-space: normal; }
    .block { padding: 16px 14px 18px; }
    .metric-cell { min-height: 0; }
    .metric-grid {
      grid-template-columns: 1fr;
    }
    .metric-cell {
      border-right: none;
      border-bottom: 1px solid var(--term-border);
    }
    .metric-cell:last-child {
      border-bottom: none;
    }
    .page-title {
      font-size: 20px;
    }
  }
</style>
