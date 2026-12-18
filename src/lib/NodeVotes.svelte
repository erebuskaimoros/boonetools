<script>
  import { formatLocalDateTime } from './utils/datetime.js';
  import { onDestroy, onMount, tick } from 'svelte';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import {
    fetchNodeVoteDetails,
    fetchNodeVoteNodeDetails,
    fetchNodeVotesDashboard
  } from './node-votes/api.js';
  import {
    createDrawerController,
    findChangedDashboardIdentities,
    formatVoteEventValue,
    isVoteRemovalEvent,
    mergeNodeVotesDashboard,
    voteHistoryEventId,
    voteTrackerKeyFilter,
    voteTrackerSearchWithKey
  } from './node-votes/dashboard-state.js';
  import { groupActiveVotersByValue, groupVotersByOperator } from './node-votes/missing-voters.js';
  import {
    buildNetworkValueRows,
    filterNetworkValueRows,
    networkValueText
  } from './node-votes/network-values.js';
  import VoteKeyCopy from './node-votes/VoteKeyCopy.svelte';
  import VoteKeyInfo from './node-votes/VoteKeyInfo.svelte';
  import VoteKeyInfoPanel from './node-votes/VoteKeyInfoPanel.svelte';
  import { buildAdrPreferences } from './node-votes/adr-preference.js';
  import {
    bondedStancesForVoteRow,
    filterNodeRowsByQuery,
    filterVoteHistoryForBondProvider,
    filterVoteRowsByQuery,
    isThorBondProviderAddress,
    resolveBondProviderNodes
  } from './node-votes/bond-provider-filter.js';
  import { buildVersionRolloutRows } from './node-votes/version-rollout.js';
  import {
    invalidateCoreSnapshotFields,
    loadCoreSnapshotField
  } from './api/core-snapshot.js';
  import { fetchStatusLive } from './status/api.js';
  import {
    DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS,
    estimateTargetHeightCountdown,
    formatCountdownTimer,
    resolveObservedBlockTimeSeconds
  } from '../../shared/thorchain-block-time.js';
  import { formatNumber } from '$lib/utils/formatting';

  const REFRESH_INTERVAL_MS = 60000;
  const SSE_HINT_JITTER_MAX_MS = 300;
  const LIVE_FLASH_DURATION_MS = 2500;
  const NODE_VOTES_MODEL_KEY = 'node-votes-summary:v1';
  const THORNODE_CORE_MODEL_KEY = 'thornode-core:v1';

  const voteDrawerController = createDrawerController();
  const nodeDrawerController = createDrawerController();

  let dashboard = null;
  let loading = true;
  let refreshing = false;
  let error = '';
  let activeTab = 'vote';
  let categoryFilter = 'all';
  let expandedVoteKey = '';
  let expandedNodeAddress = '';
  /** @type {Record<string, boolean>} */
  let expandedActiveOperators = {};
  let voteSortMode = 'last-vote';
  let nodeSortMode = 'last-vote';
  let viewportWidth;
  let searchTerm = '';
  let refreshTimer = null;
  let liveStream = null;
  let streamState = {
    status: 'closed',
    liveHintsEnabled: false,
    enabledModels: []
  };
  let voteDetailLoading = {};
  let voteDetailErrors = {};
  let nodeDetailLoading = {};
  let nodeDetailErrors = {};
  let dashboardRequestId = 0;
  let versionRolloutRequestId = 0;
  let lastSummaryRevision = null;
  let lastCoreNodesRevision = null;
  let pendingSummaryHint = null;
  let summaryHintTimer = null;
  let pendingCoreNodesRevision = null;
  let coreNodesHintTimer = null;
  let streamResetTimer = null;
  let flashedVoteKeys = new Set();
  let flashedNodeAddresses = new Set();
  let flashedEventIds = new Set();
  const flashTimers = new Map();
  let infoTarget = null;
  let rolloutNodes = [];
  let bpNodes = [];
  let bpNodesLoaded = false;
  let bpNodesLoading = false;
  let bpNodesError = '';
  let bpNodesRequestId = 0;
  let bpHistoryOnlyBonded = true;
  let lastBpQueryAddress = '';
  let networkVersion = '';
  let liveHead = null;
  let statusLiveFallback = null;
  let statusLiveFallbackLoaded = false;
  let tickMs = Date.now();
  let countdownTimer = null;
  let destroyed = false;

  $: stats = dashboard?.stats || {};
  $: categoryStats = stats.categories || {};
  $: backend = dashboard?.backend || {};
  $: voteRows = dashboard?.by_vote || [];
  $: activeNodes = dashboard?.active_nodes || [];
  $: adrPreferences = buildAdrPreferences(voteRows, activeNodes, dashboard?.chain_state?.complete === true);
  $: nodeRows = dashboard?.by_node || [];
  $: latestEvents = dashboard?.latest_events || [];
  $: networkValues = dashboard?.network_values || {
    mimirs: dashboard?.chain_state?.current_mimir_values || {},
    constants: {},
    mimirs_complete: Boolean(dashboard?.chain_state?.complete),
    constants_complete: false,
    mimirs_updated_at: null,
    constants_updated_at: null
  };
  $: networkValueRows = buildNetworkValueRows(networkValues);
  $: filteredNetworkValueRows = filterNetworkValueRows(networkValueRows, searchTerm);
  $: mimirValueCount = networkValueRows.filter((row) => row.source === 'mimir').length;
  $: constantValueCount = networkValueRows.length - mimirValueCount;
  $: upgradeProposals = currentUpgradeProposals(dashboard, voteRows);
  $: chainState = dashboard?.chain_state || {};
  $: fallbackChurn = statusLiveFallback?.churn || {};
  $: fallbackHeight = Number(statusLiveFallback?.network?.height || 0);
  $: fallbackBlockMs = statusLiveFallback?.network?.consensus?.last_block_at
    ? Date.parse(statusLiveFallback.network.consensus.last_block_at)
    : 0;
  $: stateHeight = Number(chainState.current_height || 0);
  $: stateBlockMs = Number(chainState.block_time_ms || 0);
  $: currentChainHeight = Math.max(liveHead?.height || 0, stateHeight, fallbackHeight, 0);
  $: currentAnchorTimeMs = (liveHead?.height >= currentChainHeight && liveHead?.time_ms > 0)
    ? liveHead.time_ms
    : (stateHeight >= currentChainHeight && stateBlockMs > 0)
      ? stateBlockMs
      : (fallbackHeight >= currentChainHeight && Number.isFinite(fallbackBlockMs) && fallbackBlockMs > 0)
        ? fallbackBlockMs
        : tickMs;
  $: lastChurnHeight = Number(chainState.last_churn_height || fallbackChurn.lastChurnHeight || 0);
  $: lastChurnTimestampMs = Number(chainState.last_churn_timestamp_ms || fallbackChurn.lastChurnTimestampMs || 0);
  $: churnTimestampEstimated = !chainState.last_churn_timestamp_ms && Boolean(fallbackChurn.estimated);
  $: observedSecondsPerBlock = resolveObservedBlockTimeSeconds({
    currentHeight: currentChainHeight,
    anchorTimeMs: currentAnchorTimeMs,
    lastChurnHeight,
    lastChurnTimestampMs,
    churnTimestampEstimated,
    fallbackSeconds: Number(
      chainState.seconds_per_block
      || fallbackChurn.secondsPerBlock
      || DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS
    )
  });
  $: if (
    upgradeProposals.length > 0
    && !statusLiveFallbackLoaded
    && (!chainState.current_height || !chainState.last_churn_timestamp_ms)
  ) {
    loadStatusLiveFallback();
  }
  $: bpQueryAddress = activeTab !== 'network' ? isThorBondProviderAddress(searchTerm) : '';
  $: if (bpQueryAddress !== lastBpQueryAddress) {
    lastBpQueryAddress = bpQueryAddress;
    bpHistoryOnlyBonded = true;
    if (bpNodesError) bpNodesError = '';
  }
  $: if (bpQueryAddress && !bpNodesLoaded && !bpNodesLoading && !bpNodesError) {
    loadBondProviderNodes();
  }
  $: bpMatch = bpQueryAddress && bpNodesLoaded
    ? resolveBondProviderNodes(bpQueryAddress, bpNodes)
    : null;
  $: showBpContext = Boolean(
    bpQueryAddress && (
      bpNodesLoading
      || bpNodesError
      || (bpMatch && (bpMatch.nodes.length > 0 || (!bpMatch.isDirectNode && !bpMatch.isDirectOperator)))
    )
  );
  $: filteredVoteRows = sortVoteRows(filterVoteRows(voteRows, searchTerm, categoryFilter, bpMatch), voteSortMode);
  // Releases rolling out without an on-chain proposal stay pinned above the votes.
  $: versionRows = buildVersionRolloutRows({ nodes: rolloutNodes, networkVersion });
  $: tableVoteRows = [...filterVoteRows(versionRows, searchTerm, categoryFilter, bpMatch), ...filteredVoteRows];
  $: filteredNodeRows = sortNodeRows(filterNodeRows(nodeRows, searchTerm, categoryFilter, bpMatch), nodeSortMode);
  $: avgResponseSortLabel = nodeSortMode === 'avg-response-asc'
    ? 'FASTEST'
    : nodeSortMode === 'avg-response-desc'
      ? 'SLOWEST'
      : 'SORT';
  $: percentVotedSortLabel = nodeSortMode === 'percent-voted-desc'
    ? 'HIGH FIRST'
    : nodeSortMode === 'percent-voted-asc'
      ? 'LOW FIRST'
      : 'SORT';
  $: wsStatus = backend?.ws_listener?.stats?.stream_status || backend?.ws_listener?.status || 'unknown';
  $: backfillStatus = backend?.backfill?.status || 'unknown';
  $: ingestionSource = dashboardIngestionSource(backend);
  $: liveStreamReady = streamState.status === 'live'
    && streamState.liveHintsEnabled
    && streamState.enabledModels.includes(NODE_VOTES_MODEL_KEY);
  $: ssePillLabel = liveStreamReady
    ? 'LIVE'
    : (streamState.status === 'reconnecting' || streamState.status === 'connecting')
      ? 'RECONNECTING'
      : 'POLLING 60S';
  $: ssePillTone = liveStreamReady
    ? 'ok'
    : (streamState.status === 'reconnecting' || streamState.status === 'connecting')
      ? 'warn'
      : 'dim';
  $: ssePillTitle = liveStreamReady
    ? 'Connected to live update stream (committed model revision hints active)'
    : (streamState.status === 'reconnecting' || streamState.status === 'connecting')
      ? 'Reconnecting to live update stream; 60s polling backstop remains active'
      : 'Live stream unavailable; polling every 60 seconds';

  // `?key=` links open pre-filtered; the address bar then follows the filter
  // so the current view can be copied as a link.
  let urlFilterReady = false;
  function syncUrlFilter(term) {
    const next = voteTrackerSearchWithKey(window.location.search, term);
    if (next === window.location.search) return;
    history.replaceState(history.state, '', `${window.location.pathname}${next}${window.location.hash}`);
  }
  $: if (urlFilterReady) syncUrlFilter(searchTerm);

  function triggerLiveFlash(kind, ids) {
    if (destroyed) return;
    const list = Array.isArray(ids) ? ids : Array.from(ids || []);
    if (list.length === 0) return;

    const mutateSet = (updater) => {
      if (kind === 'vote') flashedVoteKeys = updater(flashedVoteKeys);
      else if (kind === 'node') flashedNodeAddresses = updater(flashedNodeAddresses);
      else if (kind === 'event') flashedEventIds = updater(flashedEventIds);
    };

    mutateSet((prev) => {
      const next = new Set(prev);
      for (const id of list) {
        if (id) next.add(id);
      }
      return next;
    });

    for (const id of list) {
      if (!id) continue;
      const timerKey = `${kind}:${id}`;
      const existing = flashTimers.get(timerKey);
      if (existing != null) clearTimeout(existing);
      const timer = setTimeout(() => {
        flashTimers.delete(timerKey);
        if (destroyed) return;
        mutateSet((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, LIVE_FLASH_DURATION_MS);
      flashTimers.set(timerKey, timer);
    }
  }

  function clearLiveTimers() {
    if (summaryHintTimer != null) {
      clearTimeout(summaryHintTimer);
      summaryHintTimer = null;
    }
    if (coreNodesHintTimer != null) {
      clearTimeout(coreNodesHintTimer);
      coreNodesHintTimer = null;
    }
    if (streamResetTimer != null) {
      clearTimeout(streamResetTimer);
      streamResetTimer = null;
    }
    for (const timer of flashTimers.values()) {
      clearTimeout(timer);
    }
    flashTimers.clear();
  }

  function handleStreamStateChange(nextState) {
    if (destroyed || !nextState) return;
    streamState = {
      status: nextState.status || 'closed',
      liveHintsEnabled: Boolean(nextState.liveHintsEnabled),
      enabledModels: Array.isArray(nextState.enabledModels) ? nextState.enabledModels : []
    };
  }

  function scheduleCoreNodesRefresh(revision) {
    if (destroyed) return;
    if (revision && revision === lastCoreNodesRevision) return;
    if (revision) pendingCoreNodesRevision = revision;
    if (coreNodesHintTimer != null) return;
    const jitterMs = Math.round(Math.random() * SSE_HINT_JITTER_MAX_MS);
    coreNodesHintTimer = setTimeout(() => {
      coreNodesHintTimer = null;
      const targetRevision = pendingCoreNodesRevision;
      pendingCoreNodesRevision = null;
      if (destroyed) return;
      invalidateCoreSnapshotFields(['nodes', 'version']);
      loadVersionRollout({ forceRefresh: true, revision: targetRevision });
      refreshBondProviderNodesIfActive({ forceRefresh: true, revision: targetRevision });
    }, jitterMs);
  }

  function handleModelReady(event) {
    if (destroyed || !event) return;
    if (event.model === THORNODE_CORE_MODEL_KEY) {
      const refreshedFields = Array.isArray(event.meta?.refreshedFields) ? event.meta.refreshedFields : [];
      if (!refreshedFields.includes('nodes') && !refreshedFields.includes('version')) {
        return;
      }
      scheduleCoreNodesRefresh(event.revision);
      return;
    }

    if (event.model !== NODE_VOTES_MODEL_KEY) return;
    if (event.revision && event.revision === lastSummaryRevision) return;

    const meta = event.meta || {};
    if (!pendingSummaryHint) {
      pendingSummaryHint = {
        revision: event.revision || null,
        keys: new Set(),
        nodes: new Set(),
        truncated: false,
        versionChanged: false,
        churnChanged: false,
        coreNodesRevision: null
      };
    }
    if (event.revision) pendingSummaryHint.revision = event.revision;
    for (const key of Array.isArray(meta.keys) ? meta.keys : []) pendingSummaryHint.keys.add(key);
    for (const node of Array.isArray(meta.nodes) ? meta.nodes : []) pendingSummaryHint.nodes.add(node);
    pendingSummaryHint.truncated = pendingSummaryHint.truncated || Boolean(meta.truncated);
    pendingSummaryHint.versionChanged = pendingSummaryHint.versionChanged || Boolean(meta.versionChanged);
    pendingSummaryHint.churnChanged = pendingSummaryHint.churnChanged || Boolean(meta.churnChanged);
    if (meta.coreNodesRevision) pendingSummaryHint.coreNodesRevision = meta.coreNodesRevision;

    if (summaryHintTimer != null) return;
    const jitterMs = Math.round(Math.random() * SSE_HINT_JITTER_MAX_MS);
    summaryHintTimer = setTimeout(() => {
      summaryHintTimer = null;
      const hint = pendingSummaryHint;
      pendingSummaryHint = null;
      if (destroyed || !hint) return;
      if (hint.revision && hint.revision === lastSummaryRevision) return;

      loadDashboard({
        silent: true,
        forceRefresh: true,
        revision: hint.revision,
        hintMeta: hint
      });
      if (hint.versionChanged || hint.churnChanged) {
        invalidateCoreSnapshotFields(['nodes', 'version']);
        loadVersionRollout({
          forceRefresh: true,
          revision: hint.coreNodesRevision || hint.revision
        });
        refreshBondProviderNodesIfActive({
          forceRefresh: true,
          revision: hint.coreNodesRevision || hint.revision
        });
      }
    }, jitterMs);
  }

  function handleStreamReset(reset) {
    if (destroyed) return;
    if (streamResetTimer != null) clearTimeout(streamResetTimer);
    const maxJitter = Math.min(3500, Math.max(SSE_HINT_JITTER_MAX_MS, Number(reset?.resync_jitter_ms) || SSE_HINT_JITTER_MAX_MS));
    const jitterMs = Math.round(Math.random() * maxJitter);
    streamResetTimer = setTimeout(() => {
      streamResetTimer = null;
      if (destroyed) return;
      invalidateCoreSnapshotFields(['nodes', 'version']);
      loadDashboard({
        silent: true,
        forceRefresh: true,
        hintMeta: { truncated: true }
      });
      loadVersionRollout({ forceRefresh: true });
      refreshBondProviderNodesIfActive({ forceRefresh: true });
    }, jitterMs);
  }

  function handleManualRefresh() {
    invalidateCoreSnapshotFields(['nodes', 'version']);
    loadDashboard({ silent: false, forceRefresh: true });
    loadVersionRollout({ forceRefresh: true });
    refreshBondProviderNodesIfActive({ forceRefresh: true });
    if (expandedVoteKey) {
      loadVoteDetails(expandedVoteKey, false, { silent: true, forceRefresh: true });
    }
    if (expandedNodeAddress) {
      loadNodeDetails(expandedNodeAddress, false, { silent: true, forceRefresh: true });
    }
  }

  function handleLiveHead(head) {
    if (destroyed || !head || !(head.height > 0)) return;
    if (head.height >= (liveHead?.height || 0)) {
      liveHead = head;
      tickMs = Date.now();
    }
  }

  async function loadStatusLiveFallback() {
    if (statusLiveFallbackLoaded || destroyed) return;
    statusLiveFallbackLoaded = true;
    try {
      const live = await fetchStatusLive();
      if (!destroyed && live) statusLiveFallback = live;
    } catch {
      // Non-blocking fallback for older backend snapshots.
    }
  }

  onMount(() => {
    searchTerm = voteTrackerKeyFilter(window.location.search);
    urlFilterReady = true;

    // Subscribe BEFORE initial HTTP fetch so hints arriving during bootstrap are never missed.
    liveStream = subscribeLiveStream({
      models: [NODE_VOTES_MODEL_KEY, THORNODE_CORE_MODEL_KEY],
      onHead: handleLiveHead,
      onModelReady: handleModelReady,
      onReset: handleStreamReset,
      onStateChange: handleStreamStateChange
    });
    handleStreamStateChange(liveStream.getState());

    loadDashboard();
    loadVersionRollout();
    refreshTimer = createVisiblePoll(() => {
      loadDashboard({ silent: true });
      loadVersionRollout();
    }, { intervalMs: REFRESH_INTERVAL_MS, immediate: false });
    countdownTimer = setInterval(() => {
      if (upgradeProposals.length > 0) tickMs = Date.now();
    }, 1000);
  });

  onDestroy(() => {
    destroyed = true;
    dashboardRequestId += 1;
    versionRolloutRequestId += 1;
    bpNodesRequestId += 1;
    voteDrawerController.invalidateAll();
    nodeDrawerController.invalidateAll();
    clearLiveTimers();
    if (countdownTimer != null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    liveStream?.close();
    liveStream = null;
    refreshTimer?.stop();
  });

  // Lazy-load bond_providers only when a THOR address is entered in the filter
  // so default Vote Tracker page loads stay small and fast.
  async function loadBondProviderNodes(options = {}) {
    const requestId = ++bpNodesRequestId;
    const silent = Boolean(options.silent);
    if (!silent) {
      bpNodesLoading = true;
    }
    bpNodesError = '';
    const requestOptions = {
      forceRefresh: Boolean(options.forceRefresh),
      revision: options.revision
    };
    try {
      const nodes = await loadCoreSnapshotField(
        'nodes',
        { fields: 'node_address,node_operator_address,status,total_bond,bond_providers' },
        requestOptions
      );
      if (destroyed || requestId !== bpNodesRequestId) return;
      if (Array.isArray(nodes)) {
        bpNodes = nodes;
        bpNodesLoaded = true;
      } else {
        bpNodesError = 'Unable to load node bond providers.';
      }
    } catch (loadError) {
      if (destroyed || requestId !== bpNodesRequestId) return;
      if (!bpNodesLoaded) {
        bpNodesError = loadError?.message || 'Unable to load node bond providers.';
      }
    } finally {
      if (!destroyed && requestId === bpNodesRequestId) {
        bpNodesLoading = false;
      }
    }
  }

  function refreshBondProviderNodesIfActive(options = {}) {
    if (bpQueryAddress) {
      loadBondProviderNodes({ ...options, silent: bpNodesLoaded });
    } else if (bpNodesLoaded) {
      bpNodesLoaded = false;
    }
  }

  // Node versions come from the cached core snapshot; a failed refresh keeps
  // the last known rollout rather than hiding the row.
  async function loadVersionRollout(options = {}) {
    const requestId = ++versionRolloutRequestId;
    const requestOptions = {
      forceRefresh: Boolean(options.forceRefresh),
      revision: options.revision
    };
    try {
      const [nodes, version] = await Promise.all([
        loadCoreSnapshotField('nodes', { fields: 'node_address,node_operator_address,status,version' }, requestOptions),
        loadCoreSnapshotField('version', {}, requestOptions)
      ]);
      if (destroyed || requestId !== versionRolloutRequestId) return;
      if (Array.isArray(nodes) && version?.current) {
        const previousRows = buildVersionRolloutRows({ nodes: rolloutNodes, networkVersion });
        const nextRows = buildVersionRolloutRows({ nodes, networkVersion: version.current });
        rolloutNodes = nodes;
        networkVersion = version.current;
        if (options.revision) lastCoreNodesRevision = options.revision;
        if (previousRows.length > 0 || (dashboard && nextRows.length > 0)) {
          const prevByKey = new Map(previousRows.map((row) => [row.mimir_key, row.rollout?.updated]));
          const changedVersionKeys = nextRows
            .filter((row) => prevByKey.get(row.mimir_key) !== row.rollout?.updated)
            .map((row) => row.mimir_key);
          if (changedVersionKeys.length > 0) triggerLiveFlash('vote', changedVersionKeys);
        }
      }
    } catch {
      // The vote dashboard reports its own errors; the rollout row is supplementary.
    }
  }

  async function loadDashboard(options = {}) {
    const requestId = ++dashboardRequestId;
    const forceRefresh = options.forceRefresh ?? !options.silent;
    if (!options.silent) {
      loading = !dashboard;
      refreshing = Boolean(dashboard);
    }
    error = '';

    try {
      const refreshedDashboard = await fetchNodeVotesDashboard({
        forceRefresh,
        revision: options.revision
      });
      if (destroyed || requestId !== dashboardRequestId) return;

      const previousDashboard = dashboard;
      const hintMeta = options.hintMeta || null;
      const diff = findChangedDashboardIdentities(previousDashboard, refreshedDashboard);
      const invalidatedKeys = new Set([
        ...diff.changedVoteDetails,
        ...(hintMeta?.keys ? [...hintMeta.keys] : [])
      ]);
      const invalidatedNodes = new Set([
        ...diff.changedNodeDetails,
        ...(hintMeta?.nodes ? [...hintMeta.nodes] : [])
      ]);
      const invalidateAllClosed = Boolean(hintMeta?.truncated);

      if (invalidateAllClosed) {
        for (const row of previousDashboard?.by_vote || []) {
          if (row.mimir_key && row.mimir_key !== expandedVoteKey) {
            voteDrawerController.invalidate(row.mimir_key);
          }
        }
        for (const row of previousDashboard?.by_node || []) {
          if (row.node_address && row.node_address !== expandedNodeAddress) {
            nodeDrawerController.invalidate(row.node_address);
          }
        }
      } else {
        for (const key of invalidatedKeys) {
          if (key !== expandedVoteKey) voteDrawerController.invalidate(key);
        }
        for (const address of invalidatedNodes) {
          if (address !== expandedNodeAddress) nodeDrawerController.invalidate(address);
        }
      }

      dashboard = mergeNodeVotesDashboard(previousDashboard, refreshedDashboard, {
        openVoteKey: expandedVoteKey,
        openNodeAddress: expandedNodeAddress,
        invalidatedKeys,
        invalidatedNodes,
        invalidateAllClosed
      });
      lastSummaryRevision = refreshedDashboard?.model_revision || options.revision || lastSummaryRevision;

      if (previousDashboard) {
        if (diff.changedVoteRows.size > 0) triggerLiveFlash('vote', diff.changedVoteRows);
        if (diff.changedNodeRows.size > 0) triggerLiveFlash('node', diff.changedNodeRows);
        const prevEventIds = new Set((previousDashboard.latest_events || []).map(voteHistoryEventId).filter(Boolean));
        const freshEventIds = (refreshedDashboard.latest_events || [])
          .map(voteHistoryEventId)
          .filter((id) => id && !prevEventIds.has(id));
        if (freshEventIds.length > 0) triggerLiveFlash('event', freshEventIds);
      }

      if (
        expandedVoteKey
        && (invalidateAllClosed || invalidatedKeys.has(expandedVoteKey))
      ) {
        loadVoteDetails(expandedVoteKey, false, {
          silent: true,
          forceRefresh: true,
          revision: lastSummaryRevision
        });
      }
      if (
        expandedNodeAddress
        && (invalidateAllClosed || invalidatedNodes.has(expandedNodeAddress))
      ) {
        loadNodeDetails(expandedNodeAddress, false, {
          silent: true,
          forceRefresh: true,
          revision: lastSummaryRevision
        });
      }
    } catch (loadError) {
      if (destroyed || requestId !== dashboardRequestId) return;
      error = loadError.message || String(loadError);
    } finally {
      if (!destroyed && requestId === dashboardRequestId) {
        loading = false;
        refreshing = false;
      }
    }
  }

  function matchesCategory(row, category) {
    if (category === 'all') return true;
    if (isVersionRow(row)) return category === 'upgrade';
    return voteCategory(row) === category;
  }

  function nodeMatchesCategory(row, category) {
    if (category === 'all') return true;
    return (row?.category_counts?.[category] || 0) > 0;
  }

  function filterVoteRows(rows, term, category, match = null) {
    return filterVoteRowsByQuery(rows, {
      term,
      category,
      bpMatch: match,
      matchesCategory,
      getCategory: voteCategory
    });
  }

  function voteRowTime(row) {
    const parsed = Date.parse(row?.latest_vote_at || '');
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function sortVoteRowsByLastVote(rows) {
    return [...rows].sort((left, right) => {
      const timeDiff = voteRowTime(right) - voteRowTime(left);
      if (timeDiff !== 0) return timeDiff;
      const heightDiff = (right.latest_height || 0) - (left.latest_height || 0);
      if (heightDiff !== 0) return heightDiff;
      return left.mimir_key.localeCompare(right.mimir_key);
    });
  }

  function sortVoteRows(rows, mode) {
    if (mode !== 'consensus-passed' && mode !== 'consensus-progress') {
      return sortVoteRowsByLastVote(rows);
    }

    return sortVoteRowsByLastVote(rows).sort((left, right) => {
      const leftPassed = isVoteApproved(left) ? 1 : 0;
      const rightPassed = isVoteApproved(right) ? 1 : 0;
      const statusDiff = mode === 'consensus-passed'
        ? rightPassed - leftPassed
        : leftPassed - rightPassed;

      return statusDiff;
    });
  }

  function filterNodeRows(rows, term, category, match = null) {
    return filterNodeRowsByQuery(rows, {
      term,
      category,
      bpMatch: match,
      matchesCategory: nodeMatchesCategory
    });
  }

  function activeOperatorToggleKey(mimirKey, group, operatorKey) {
    return `${mimirKey}::${group.is_missing ? 'missing' : String(group.value)}::${operatorKey}`;
  }

  function toggleActiveVoterOperator(toggleKey) {
    expandedActiveOperators = {
      ...expandedActiveOperators,
      [toggleKey]: !expandedActiveOperators[toggleKey]
    };
  }

  function setAllActiveVoterOperators(mimirKey, groups, match, expanded) {
    const next = { ...expandedActiveOperators };
    for (const group of Array.isArray(groups) ? groups : []) {
      const opGroups = groupVotersByOperator(group.voters, match?.nodeAddressSet);
      for (const opGroup of opGroups) {
        if (opGroup.count > 1) {
          const key = activeOperatorToggleKey(mimirKey, group, opGroup.key);
          if (expanded) next[key] = true;
          else delete next[key];
        }
      }
    }
    expandedActiveOperators = next;
  }

  function countExpandableActiveOperators(mimirKey, groups, match, expandedMap = expandedActiveOperators) {
    let total = 0;
    let expanded = 0;
    for (const group of Array.isArray(groups) ? groups : []) {
      const opGroups = groupVotersByOperator(group.voters, match?.nodeAddressSet);
      for (const opGroup of opGroups) {
        if (opGroup.count > 1) {
          total += 1;
          if (expandedMap[activeOperatorToggleKey(mimirKey, group, opGroup.key)]) {
            expanded += 1;
          }
        }
      }
    }
    return { total, expanded };
  }

  function formatBpRune(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return '0';
    if (numeric < 10) return numeric.toFixed(1);
    return formatNumber(Math.round(numeric));
  }

  function formatBpStanceNodes(nodes) {
    if (!Array.isArray(nodes) || nodes.length === 0) return '';
    if (nodes.length <= 3) return nodes.map((item) => item.shortNode).join(', ');
    return `${formatNumber(nodes.length)} nodes`;
  }

  function formatBpStanceTooltip(nodes) {
    return (Array.isArray(nodes) ? nodes : [])
      .map((item) => `${item.shortNode} (op ${item.shortOperator}, ${formatBpRune(item.bondRune)} RUNE)`)
      .join('\n');
  }

  function sortNodeRowsByLastVote(rows) {
    return [...rows].sort((left, right) => {
      const timeDiff = voteRowTime(right) - voteRowTime(left);
      if (timeDiff !== 0) return timeDiff;
      const heightDiff = (right.latest_height || 0) - (left.latest_height || 0);
      if (heightDiff !== 0) return heightDiff;
      return left.node_address.localeCompare(right.node_address);
    });
  }

  function compareNullableNumbers(leftValue, rightValue, direction) {
    const left = Number(leftValue);
    const right = Number(rightValue);
    const leftValid = Number.isFinite(left);
    const rightValid = Number.isFinite(right);
    if (leftValid !== rightValid) return leftValid ? -1 : 1;
    if (!leftValid && !rightValid) return 0;
    return direction === 'asc' ? left - right : right - left;
  }

  function sortNodeRows(rows, mode) {
    const baseRows = sortNodeRowsByLastVote(rows);
    if (mode === 'avg-response-asc' || mode === 'avg-response-desc') {
      const direction = mode === 'avg-response-asc' ? 'asc' : 'desc';
      return baseRows.sort((left, right) => (
        compareNullableNumbers(left.avg_response_time_ms, right.avg_response_time_ms, direction)
      ));
    }
    if (mode === 'percent-voted-desc' || mode === 'percent-voted-asc') {
      const direction = mode === 'percent-voted-asc' ? 'asc' : 'desc';
      return baseRows.sort((left, right) => (
        compareNullableNumbers(left.economic_voted_percent, right.economic_voted_percent, direction)
      ));
    }
    return baseRows;
  }

  function shortAddress(address) {
    if (!address) return '-';
    return address.slice(-4);
  }

  function formatDateTime(value) {
    return formatLocalDateTime(value, { year: undefined, second: undefined });
  }

  function timestampMs(value) {
    const parsed = Date.parse(value || '');
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function formatDuration(ms) {
    const totalMinutes = Math.max(0, Math.floor(ms / 60000));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;

    if (days >= 1) {
      return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
    }
    if (hours >= 1) {
      return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }
    return `${Math.max(1, minutes)}m`;
  }

  function durationBetween(start, end) {
    const startMs = timestampMs(start);
    const endMs = end ? timestampMs(end) : Date.now();
    if (!startMs || !endMs || endMs < startMs) return '';
    return formatDuration(endMs - startMs);
  }

  function oldestVoteTime(row) {
    return row?.first_vote_at || row?.vote_history?.at(-1)?.block_time || row?.latest_vote_at || '';
  }

  function oldestEffectiveChangeTime(row) {
    return row?.passed_at || row?.effective_history?.at(-1)?.block_time || '';
  }

  function latestEffectiveChangeTime(row) {
    return row?.current_value_changed_at || row?.effective_history?.[0]?.block_time || '';
  }

  function consensusTimingLabel(row) {
    if (voteCategory(row) === 'operational') {
      const latestChange = latestEffectiveChangeTime(row);
      return latestChange
        ? `value changed ${durationBetween(latestChange)} ago`
        : 'no value change in window';
    }

    const firstVote = oldestVoteTime(row);
    if (!firstVote) return '-';
    if (isUpgradeVote(row) && isVoteApproved(row)) {
      const firstApproved = oldestEffectiveChangeTime(row);
      return firstApproved
        ? `approved in ${durationBetween(firstVote, firstApproved)}`
        : `first approval ${durationBetween(firstVote)} ago`;
    }
    if (row?.consensus_ready) {
      const firstPassed = oldestEffectiveChangeTime(row);
      return firstPassed
        ? `passed in ${durationBetween(firstVote, firstPassed)}`
        : `first vote ${durationBetween(firstVote)} ago`;
    }
    return `first vote ${durationBetween(firstVote)} ago`;
  }

  function statusTone(status) {
    const value = String(status || '').toLowerCase();
    if (['running', 'success', 'active'].includes(value)) return 'ok';
    if (['starting', 'unknown'].includes(value)) return 'warn';
    return 'err';
  }

  function dashboardIngestionSource(state) {
    const source = state?.backfill?.stats?.source || 'unknown';
    const streamStatus = state?.ws_listener?.stats?.stream_status || state?.ws_listener?.status || '';
    return streamStatus === 'running' ? `${source}+ws` : source;
  }

  function categoryLabel(category) {
    if (category === 'version') return 'VERSION';
    if (category === 'upgrade') return 'UPGRADE';
    return category === 'operational' ? 'OPERATIONAL' : 'ECONOMIC';
  }

  function categoryThreshold(category) {
    return category === 'operational'
      ? stats.operational_votes_min
      : stats.consensus_threshold;
  }

  function categoryTooltip(category) {
    const threshold = formatNumber(categoryThreshold(category) || 0);
    if (category === 'version') {
      return 'Version rollout: not an on-chain vote. Operators update their own nodes. Once a supermajority of active validators run a release it becomes the minimum version to join; it becomes the network version when every active validator runs it.';
    }
    if (category === 'upgrade') {
      return `Upgrade approval: active validators must approve the named release at the supermajority threshold. Reject votes never approve a proposal. Current threshold: ${threshold} approvals.`;
    }
    if (category === 'operational') {
      return `Operational Mimir: runtime safety/control keys that pass at the OperationalVotesMin threshold. Current threshold: ${threshold} matching node votes.`;
    }
    return `Economic Mimir: economic parameter keys that require active-validator supermajority. Current threshold: ${threshold} matching node votes.`;
  }

  function formatPercent(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return '-';
    return `${numeric.toFixed(numeric >= 10 ? 0 : 1)}%`;
  }

  function consensusProgressPercent(row, value) {
    const count = Number(value?.count || 0);
    const threshold = Number(row?.consensus_threshold || 0);
    if (!Number.isFinite(count) || !Number.isFinite(threshold) || threshold <= 0) return 0;
    return Math.min(100, (count / threshold) * 100);
  }

  function formatResponseTime(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return '-';
    if (numeric === 0) return '0m';
    return formatDuration(numeric);
  }

  function updateVoteRow(key, values) {
    dashboard = {
      ...dashboard,
      by_vote: (dashboard?.by_vote || []).map((row) => (
        row.mimir_key === key ? { ...row, ...values } : row
      ))
    };
  }

  function updateNodeRow(address, values) {
    dashboard = {
      ...dashboard,
      by_node: (dashboard?.by_node || []).map((row) => (
        row.node_address === address ? { ...row, ...values } : row
      ))
    };
  }

  async function loadVoteDetails(key, append = false, options = {}) {
    const silent = Boolean(options.silent);
    const forceRefresh = options.forceRefresh ?? false;
    const revision = options.revision ?? null;
    await voteDrawerController.run(key, {
      append,
      silent,
      forceRefresh,
      revision,
      getCurrentRow: () => dashboard?.by_vote?.find((candidate) => candidate.mimir_key === key) || null,
      fetcher: ({ cursor, forceRefresh: force, revision: rev }) => fetchNodeVoteDetails(key, {
        cursor,
        limit: 200,
        forceRefresh: force,
        revision: rev
      }),
      onStart: ({ silent: isSilent }) => {
        if (!isSilent) {
          voteDetailLoading = { ...voteDetailLoading, [key]: true };
          voteDetailErrors = { ...voteDetailErrors, [key]: '' };
        }
      },
      onApply: async ({ payload, merged }) => {
        if (destroyed) return;
        const currentRow = dashboard?.by_vote?.find((candidate) => candidate.mimir_key === key);
        if (!currentRow) return;
        const anchorScrollY = merged.restartedPagination && typeof window !== 'undefined' ? window.scrollY : null;
        updateVoteRow(key, {
          // Always replace authoritative current stances (including vote removals).
          node_votes: Array.isArray(payload.node_votes) ? payload.node_votes : [],
          vote_history: merged.vote_history,
          effective_history: payload.effective_history?.length
            ? payload.effective_history
            : currentRow.effective_history || [],
          detail_pagination: merged.detail_pagination
        });
        if (merged.newEventIds?.length) {
          triggerLiveFlash('event', merged.newEventIds);
        }
        if (anchorScrollY !== null && typeof window !== 'undefined') {
          await tick();
          if (Math.abs(window.scrollY - anchorScrollY) > 4) {
            window.scrollTo({ top: anchorScrollY, behavior: 'auto' });
          }
        }
      },
      onError: (detailError, { silent: isSilent }) => {
        if (destroyed) return;
        const currentRow = dashboard?.by_vote?.find((candidate) => candidate.mimir_key === key);
        if (!isSilent || !currentRow?.vote_history?.length) {
          voteDetailErrors = {
            ...voteDetailErrors,
            [key]: detailError?.message || 'Unable to load vote details.'
          };
        }
      },
      onFinally: ({ silent: isSilent }) => {
        if (!destroyed && !isSilent) {
          voteDetailLoading = { ...voteDetailLoading, [key]: false };
        }
      }
    });
  }

  async function toggleVoteKey(row) {
    const key = row.mimir_key;
    if (expandedVoteKey === key) {
      expandedVoteKey = '';
      return;
    }
    expandedVoteKey = key;
    if (!isVersionRow(row) && !Array.isArray(row.vote_history)) {
      await loadVoteDetails(key, false, { revision: lastSummaryRevision });
    }
  }

  function displayActiveVoteValue(row, value) {
    if (value == null) return 'NOT VOTED';
    return isUpgradeVote(row) ? String(value).toUpperCase() : value;
  }

  async function loadNodeDetails(address, append = false, options = {}) {
    const silent = Boolean(options.silent);
    const forceRefresh = options.forceRefresh ?? false;
    const revision = options.revision ?? null;
    await nodeDrawerController.run(address, {
      append,
      silent,
      forceRefresh,
      revision,
      getCurrentRow: () => dashboard?.by_node?.find((candidate) => candidate.node_address === address) || null,
      fetcher: ({ cursor, forceRefresh: force, revision: rev }) => fetchNodeVoteNodeDetails(address, {
        cursor,
        limit: 200,
        forceRefresh: force,
        revision: rev
      }),
      onStart: ({ silent: isSilent }) => {
        if (!isSilent) {
          nodeDetailLoading = { ...nodeDetailLoading, [address]: true };
          nodeDetailErrors = { ...nodeDetailErrors, [address]: '' };
        }
      },
      onApply: async ({ merged }) => {
        if (destroyed) return;
        const anchorScrollY = merged.restartedPagination && typeof window !== 'undefined' ? window.scrollY : null;
        updateNodeRow(address, {
          vote_history: merged.vote_history,
          detail_pagination: merged.detail_pagination
        });
        if (merged.newEventIds?.length) {
          triggerLiveFlash('event', merged.newEventIds);
        }
        if (anchorScrollY !== null && typeof window !== 'undefined') {
          await tick();
          if (Math.abs(window.scrollY - anchorScrollY) > 4) {
            window.scrollTo({ top: anchorScrollY, behavior: 'auto' });
          }
        }
      },
      onError: (detailError, { silent: isSilent }) => {
        if (destroyed) return;
        const currentRow = dashboard?.by_node?.find((candidate) => candidate.node_address === address);
        if (!isSilent || !currentRow?.vote_history?.length) {
          nodeDetailErrors = {
            ...nodeDetailErrors,
            [address]: detailError?.message || 'Unable to load node details.'
          };
        }
      },
      onFinally: ({ silent: isSilent }) => {
        if (!destroyed && !isSilent) {
          nodeDetailLoading = { ...nodeDetailLoading, [address]: false };
        }
      }
    });
  }

  async function toggleNode(address) {
    if (expandedNodeAddress === address) {
      expandedNodeAddress = '';
      return;
    }
    expandedNodeAddress = address;
    const row = dashboard?.by_node?.find((candidate) => candidate.node_address === address);
    if (!Array.isArray(row?.vote_history)) {
      await loadNodeDetails(address, false, { revision: lastSummaryRevision });
    }
  }

  function toggleConsensusSort() {
    voteSortMode = voteSortMode === 'consensus-passed'
      ? 'consensus-progress'
      : 'consensus-passed';
  }

  function consensusSortLabel() {
    if (voteSortMode === 'consensus-passed') return 'PASSED FIRST';
    if (voteSortMode === 'consensus-progress') return 'IN PROGRESS FIRST';
    return 'SORT';
  }

  function toggleNodeSort(sortKey) {
    if (sortKey === 'avg-response') {
      nodeSortMode = nodeSortMode === 'avg-response-asc'
        ? 'avg-response-desc'
        : 'avg-response-asc';
      return;
    }

    nodeSortMode = nodeSortMode === 'percent-voted-desc'
      ? 'percent-voted-asc'
      : 'percent-voted-desc';
  }

  function displayNodeVote(vote) {
    return formatVoteEventValue(vote, { isUpgrade: isUpgradeVote(vote) });
  }

  function isVersionRow(row) {
    return row?.vote_kind === 'version';
  }

  function voteCategory(row) {
    if (isVersionRow(row)) return 'version';
    if (
      row?.vote_kind === 'upgrade' ||
      row?.mimir_category === 'upgrade' ||
      String(row?.mimir_key || row?.vote_key || '').startsWith('UPGRADE-')
    ) return 'upgrade';
    return String(row?.vote_category || row?.mimir_category || 'economic').toLowerCase();
  }

  function isUpgradeVote(row) {
    return voteCategory(row) === 'upgrade' || String(row?.mimir_key || row?.vote_key || '').startsWith('UPGRADE-');
  }

  function isVoteApproved(row) {
    return isUpgradeVote(row)
      ? Boolean(row?.proposal?.approved ?? row?.approved ?? row?.consensus_ready)
      : Boolean(row?.consensus_ready);
  }

  function currentUpgradeProposals(state, rows) {
    if (Array.isArray(state?.upgrade_proposals)) return state.upgrade_proposals;
    return (rows || [])
      .filter((row) => isUpgradeVote(row) && row?.proposal)
      .map((row) => ({
        ...row.proposal,
        vote_key: row.vote_key || row.mimir_key,
        consensus_threshold: row.consensus_threshold,
        approval_count: row.approval_count,
        rejection_count: row.rejection_count,
        votes_to_consensus: row.votes_to_consensus
      }));
  }

  function proposalName(proposal) {
    const name = proposal?.name || proposal?.upgrade_name;
    if (name) return name;
    return String(proposal?.vote_key || proposal?.mimir_key || '').replace(/^UPGRADE-/, '') || '-';
  }

  function proposalHeight(proposal) {
    return proposal?.target_height ?? proposal?.height ?? 0;
  }

  function proposalCountdown(proposal, currentHeight, anchorTimeMs, secondsPerBlock, nowMs) {
    const targetHeight = Number(proposalHeight(proposal)) || 0;
    if (targetHeight <= 0 || currentHeight <= 0) return null;
    const estimate = estimateTargetHeightCountdown({
      targetHeight,
      currentHeight,
      anchorTimeMs,
      secondsPerBlock
    });
    if (estimate.blocksRemaining <= 0) {
      return { ...estimate, reached: true, secondsLeft: 0 };
    }
    const secondsLeft = Math.max(0, Math.floor((estimate.etaMs - nowMs) / 1_000));
    return { ...estimate, reached: false, secondsLeft };
  }

  function isProposalApproved(proposal) {
    return Boolean(proposal?.approved);
  }

  function proposalApprovalCount(proposal) {
    return proposal?.active_approval_count
      ?? proposal?.approval_count
      ?? proposal?.active_approvers?.length
      ?? 0;
  }

  function proposalRejectionCount(proposal) {
    return proposal?.active_rejection_count
      ?? proposal?.rejection_count
      ?? proposal?.active_rejecters?.length
      ?? 0;
  }

  function proposalThreshold(proposal) {
    return proposal?.consensus_threshold ?? proposal?.approval_threshold ?? stats.consensus_threshold ?? 0;
  }

  function proposalShortfall(proposal) {
    return proposal?.validators_to_quorum
      ?? proposal?.votes_to_consensus
      ?? Math.max(0, Number(proposalThreshold(proposal)) - Number(proposalApprovalCount(proposal)));
  }

  function rowTxLabel(txId) {
    if (!txId) return '-';
    return `${txId.slice(0, 8)}...${txId.slice(-6)}`;
  }

  function rowTxUrl(txId) {
    return txId ? `https://thorchain.net/tx/${encodeURIComponent(txId)}` : '';
  }
</script>

<svelte:window bind:innerWidth={viewportWidth} />

<div class="vote-tracker">
  <section class="terminal-header">
    <div class="command-line">
      <span class="prompt">$</span>
      <span>validator-votes --window 6m --source {ingestionSource}</span>
      <div class="header-status">
        <span class="status-pill {ssePillTone}" title={ssePillTitle}><span class="dot" class:pulsing={liveStreamReady}></span> {ssePillLabel}</span>
        {#if dashboard?.as_of}
          <span class="status-pill as-of-pill" title="Authoritative vote summary snapshot timestamp">AS OF {formatDateTime(dashboard.as_of)}</span>
        {/if}
        <span class="status-pill {statusTone(wsStatus)}"><span class="dot"></span> WS {wsStatus}</span>
        <span class="status-pill {statusTone(backfillStatus)}"><span class="dot"></span> BACKFILL {backfillStatus}</span>
      </div>
    </div>
    <div class="title-row">
      <div>
        <h1>VALIDATOR VOTE TRACKER<span class="cursor">_</span></h1>
        <p>Live upgrade approvals and six months of THORChain validator Mimir and upgrade vote history, grouped by vote key and node.</p>
      </div>
      <button class="bracket-button" on:click={handleManualRefresh} disabled={refreshing}>
        <span>[</span>R<span>]</span> {refreshing ? 'refreshing' : 'refresh'}
      </button>
    </div>
  </section>

  {#if error}
    <div class="alert err"><span>ERR</span>{error}</div>
  {/if}

  {#if loading}
    <div class="loading-panel">Loading validator vote dashboard...</div>
  {:else if dashboard}
    <section class="metric-grid" aria-label="Node vote metrics">
      <div class="metric">
        <span class="metric-index">01</span>
        <span class="metric-label">Vote Events</span>
        <strong>{formatNumber(stats.total_vote_events || 0)}</strong>
        <small>{formatNumber(stats.recent_7d_votes || 0)} in 7d</small>
      </div>
      <div class="metric">
        <span class="metric-index">02</span>
        <span class="metric-label">Vote Keys</span>
        <strong>{formatNumber(stats.unique_vote_keys || 0)}</strong>
        <small>{formatNumber(categoryStats.operational?.vote_keys || 0)} op | {formatNumber(categoryStats.economic?.vote_keys || 0)} econ | {formatNumber(categoryStats.upgrade?.vote_keys || 0)} upgrade</small>
      </div>
      <div class="metric">
        <span class="metric-index">03</span>
        <span class="metric-label">Nodes</span>
        <strong>{formatNumber(stats.unique_nodes || 0)}</strong>
        <small>{formatNumber(stats.unique_operators || 0)} operators</small>
      </div>
      <div class="metric">
        <span class="metric-index">04</span>
        <span class="metric-label">Thresholds</span>
        <strong>{formatNumber(stats.operational_votes_min || 0)} / {formatNumber(stats.consensus_threshold || 0)}</strong>
        <small>operational / economic</small>
      </div>
    </section>

    {#if upgradeProposals.length}
      <section class="table-block upgrade-block" aria-label="Live upgrade proposals">
        <div class="block-title"><span></span> Live Upgrade Proposals <em>{upgradeProposals.length} active</em></div>
        <div class="upgrade-grid">
          {#each upgradeProposals as proposal (proposal.vote_key || proposal.mimir_key || proposal.name)}
            {@const countdown = proposalCountdown(proposal, currentChainHeight, currentAnchorTimeMs, observedSecondsPerBlock, tickMs)}
            <article class="upgrade-proposal">
              <div class="upgrade-heading">
                <div>
                  <span class="type-pill upgrade">UPGRADE</span>
                  <strong>{proposalName(proposal)}</strong>
                </div>
                <span class="proposal-status" class:approved={isProposalApproved(proposal)} class:pending={!isProposalApproved(proposal)}>
                  <i></i>{isProposalApproved(proposal) ? 'APPROVED' : 'PENDING'}
                </span>
              </div>
              <div class="upgrade-metrics">
                <div>
                  <span>Target Height</span>
                  <strong>{formatNumber(proposalHeight(proposal))}</strong>
                  {#if countdown && !countdown.reached}
                    <small class="upgrade-sub">{formatNumber(countdown.blocksRemaining)} blks left</small>
                  {/if}
                </div>
                <div class="upgrade-countdown-cell">
                  <span>Est. Countdown</span>
                  {#if countdown?.reached}
                    <strong class="ready">HEIGHT REACHED</strong>
                  {:else if countdown}
                    <strong class="countdown-timer" title={`ETA ${formatLocalDateTime(countdown.etaMs)} · ~${countdown.secondsPerBlock.toFixed(2)}s/blk`}>{formatCountdownTimer(countdown.secondsLeft)}</strong>
                    <small class="upgrade-sub">ETA {formatLocalDateTime(countdown.etaMs, { year: undefined, second: undefined })} · ~{countdown.secondsPerBlock.toFixed(2)}s/blk</small>
                  {:else}
                    <strong>—</strong>
                  {/if}
                </div>
                <div>
                  <span>Active Approvals</span>
                  <strong class="approval-count">{formatNumber(proposalApprovalCount(proposal))} / {formatNumber(proposalThreshold(proposal))}</strong>
                </div>
                <div>
                  <span>Shortfall</span>
                  <strong class:ready={isProposalApproved(proposal)}>{isProposalApproved(proposal) ? 'QUORUM' : formatNumber(proposalShortfall(proposal))}</strong>
                </div>
                <div>
                  <span>Active Rejects</span>
                  <strong class="rejection-count">{formatNumber(proposalRejectionCount(proposal))}</strong>
                </div>
              </div>
              {#if proposal.info}
                <p class="upgrade-info"><span>INFO</span>{proposal.info}</p>
              {/if}
            </article>
          {/each}
        </div>
      </section>
    {/if}

    <section class="control-row">
      <div class="page-tabs" role="tablist" aria-label="Vote tracker pages">
        <button class:active={activeTab === 'vote'} on:click={() => activeTab = 'vote'}>By Vote</button>
        <button class:active={activeTab === 'node'} on:click={() => activeTab = 'node'}>By Node</button>
        <button class:active={activeTab === 'network'} on:click={() => activeTab = 'network'}>Mimirs &amp; Constants</button>
      </div>
      {#if activeTab !== 'network'}
        <label class="type-select">
          <span>Type</span>
          <select bind:value={categoryFilter} aria-label="Validator vote type filter">
            <option value="all">All</option>
            <option value="operational">Operational</option>
            <option value="economic">Economic</option>
            <option value="upgrade">Upgrade</option>
          </select>
        </label>
      {/if}
      <input
        bind:value={searchTerm}
        placeholder={viewportWidth <= 700
          ? (activeTab === 'network' ? 'Filter network values…' : 'Filter votes…')
          : (activeTab === 'network' ? 'filter key / value / source / type' : 'filter key / operator / node / bp / type')}
        title={activeTab === 'network' ? 'Filter by key, value, source or type' : 'Filter by key, operator, node, BP or type'}
        aria-label={activeTab === 'network' ? 'Filter Mimirs and constants' : 'Filter vote tracker rows'}
      />
      <div class="window-meta">
        {#if activeTab === 'network'}
          MIMIRS {formatDateTime(networkValues.mimirs_updated_at)} | CONSTANTS {formatDateTime(networkValues.constants_updated_at)}
        {:else}
          {formatDateTime(dashboard.window?.since)} -> now
        {/if}
      </div>
    </section>

    {#if showBpContext}
      <section class="bp-context-bar" aria-label="Bond provider filter summary">
        <span class="bp-tag">BP FILTER</span>
        <code class="bp-address" title={bpQueryAddress}>{bpMatch?.shortBpAddress || `${bpQueryAddress.slice(0, 9)}…${bpQueryAddress.slice(-6)}`}</code>
        {#if bpNodesLoading && !bpNodesLoaded}
          <span class="bp-status">Resolving bonded nodes...</span>
        {:else if bpNodesError}
          <span class="bp-status err">{bpNodesError}</span>
          <button class="bp-action-btn" on:click={() => loadBondProviderNodes({ forceRefresh: true })}>[RETRY]</button>
        {:else if bpMatch?.nodes?.length}
          <span class="bp-status">
            <strong>{formatNumber(bpMatch.nodes.length)}</strong> {bpMatch.nodes.length === 1 ? 'bonded node' : 'bonded nodes'}
            {#if bpMatch.standbyCount > 0}
              ({formatNumber(bpMatch.activeCount)} active · {formatNumber(bpMatch.standbyCount)} standby)
            {:else}
              (active)
            {/if}
            · {formatBpRune(bpMatch.totalBondRune)} RUNE
          </span>
          <div class="bp-node-chips">
            {#each bpMatch.nodes.slice(0, 6) as item (item.nodeAddress)}
              <button
                type="button"
                class="bp-node-chip"
                class:standby={!item.isActive}
                title="Node {item.nodeAddress} · Operator {item.operatorAddress || '-'} · {item.status || 'Unknown'} · {formatBpRune(item.bondRune)} RUNE — click to filter to this node"
                on:click={() => searchTerm = item.nodeAddress}
              >{item.shortNode}{#if !item.isActive}<em>{item.status || 'STBY'}</em>{/if}</button>
            {/each}
            {#if bpMatch.nodes.length > 6}
              <span class="bp-more-chip" title={formatBpStanceTooltip(bpMatch.nodes.slice(6))}>+{formatNumber(bpMatch.nodes.length - 6)} more</span>
            {/if}
          </div>
          <div class="bp-context-actions">
            {#if activeTab === 'vote'}
              <button type="button" class="bp-action-btn" on:click={() => activeTab = 'node'}>[BY NODE]</button>
            {:else if activeTab === 'node'}
              <button type="button" class="bp-action-btn" on:click={() => activeTab = 'vote'}>[BY VOTE]</button>
            {/if}
            <button type="button" class="bp-action-btn clear" on:click={() => searchTerm = ''}>[CLEAR]</button>
          </div>
        {:else}
          <span class="bp-status muted">No funded node bonds (≥1 RUNE) found for this address.</span>
          <div class="bp-context-actions">
            <button type="button" class="bp-action-btn clear" on:click={() => searchTerm = ''}>[CLEAR]</button>
          </div>
        {/if}
      </section>
    {/if}

    {#if activeTab === 'vote'}
      <section class="table-block">
        <div class="block-title"><span></span> Vote-Key Rollup <em>{tableVoteRows.length} rows</em></div>
        <div class="table-wrap vote-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Vote Key</th>
                <th>Leading / Target</th>
                <th>Latest Stance</th>
                <th>Activity</th>
                <th>
                  <button
                    class="sort-header"
                    class:active={voteSortMode === 'consensus-passed' || voteSortMode === 'consensus-progress'}
                    on:click={toggleConsensusSort}
                    aria-label="Sort vote keys by consensus status"
                  >
                    <span>Threshold</span>
                    <em>{consensusSortLabel()}</em>
                  </button>
                </th>
                <th>Last Vote</th>
              </tr>
            </thead>
            <tbody>
              {#each tableVoteRows as row (row.mimir_key)}
                {@const versionRow = isVersionRow(row)}
                {@const rowOpen = expandedVoteKey === row.mimir_key}
                {@const detailId = `vote-details-${row.mimir_key}`}
                {@const bpRowStances = bpMatch?.nodes?.length ? bondedStancesForVoteRow(row, bpMatch) : null}
                <tr class:expanded={rowOpen} class:live-flash={flashedVoteKeys.has(row.mimir_key)}>
                  <td class="key-cell">
                    <div class="vote-key-line">
                      <button
                        class="key-button"
                        aria-expanded={rowOpen}
                        aria-controls={rowOpen ? detailId : undefined}
                        on:click={() => toggleVoteKey(row)}
                      >
                        <span aria-hidden="true">{rowOpen ? '-' : '+'}</span>
                        <strong>{row.mimir_key}</strong>
                      </button>
                      {#if !versionRow}
                        <VoteKeyCopy voteKey={row.mimir_key} />
                        <VoteKeyInfo voteKey={row.mimir_key} preference={adrPreferences[row.mimir_key]} expanded={infoTarget?.key === row.mimir_key} on:open={(event) => infoTarget = event.detail} />
                      {/if}
                    </div>
                    <span
                      class="type-pill {voteCategory(row)}"
                      title={categoryTooltip(voteCategory(row))}
                      aria-label={categoryTooltip(voteCategory(row))}
                    >{categoryLabel(voteCategory(row))}</span>
                    <small>
                      {versionRow
                        ? `network on ${row.rollout.current}`
                        : isUpgradeVote(row)
                          ? (isVoteApproved(row) ? 'proposal approved' : 'proposal pending')
                          : `current ${row.current_value ?? '-'}`}
                    </small>
                  </td>
                  <td data-label="Leading / target">
                    <span class="value-chip">{isUpgradeVote(row) ? 'APPROVE' : (row.leader_value || '-')}</span>
                    <small>{versionRow
                      ? `${formatNumber(row.rollout.updated)} of ${formatNumber(row.rollout.total)} active validators`
                      : `${formatNumber(row.leader_count || 0)} ${isUpgradeVote(row) ? 'active validators' : 'nodes'}`}</small>
                  </td>
                  <td data-label="Latest stance" class="breakdown-cell">
                    {#each (row.values || []).slice(0, 4) as value}
                      <div
                        class="value-bar"
                        class:in-progress={!isVoteApproved(row) && String(value.value).toLowerCase() !== 'reject'}
                        class:rejection={isUpgradeVote(row) && String(value.value).toLowerCase() === 'reject'}
                      >
                        <span>{value.value}</span>
                        <div><i style="width: {consensusProgressPercent(row, value)}%"></i></div>
                        <b>{value.count}</b>
                      </div>
                    {/each}
                    {#if bpRowStances?.stances?.length}
                      <div class="bp-stance-strip">
                        <span class="bp-stance-label">BONDED</span>
                        {#each bpRowStances.stances as stance}
                          <span class="bp-stance-pill" title={formatBpStanceTooltip(stance.nodes)}>
                            <b>{displayActiveVoteValue(row, stance.value)}</b>
                            <em>{formatBpStanceNodes(stance.nodes)}</em>
                          </span>
                        {/each}
                        {#if bpRowStances.missingActiveCount > 0}
                          <span class="bp-stance-missing">{formatNumber(bpRowStances.missingActiveCount)} active not voted</span>
                        {/if}
                      </div>
                    {/if}
                  </td>
                  <td data-label="Activity">
                    {#if versionRow}
                      <strong>NODE VERSIONS</strong>
                      <small>not an on-chain vote</small>
                    {:else}
                      <strong>{formatNumber(row.historical_vote_events || 0)}</strong>
                      <small>{formatNumber(row.value_change_events ?? 0)} changes | {formatNumber(row.recent_7d_votes || 0)} in 7d</small>
                    {/if}
                  </td>
                  <td data-label="Threshold">
                    <button
                      class="threshold-button"
                      class:ready={isVoteApproved(row)}
                      aria-expanded={rowOpen}
                      aria-controls={rowOpen ? detailId : undefined}
                      on:click={() => toggleVoteKey(row)}
                      title={versionRow ? 'Toggle validator versions' : 'Toggle vote details'}
                    >
                      {versionRow
                        ? (row.rollout.minVersionReached
                          ? `${formatNumber(row.rollout.remaining)} left`
                          : `${formatNumber(row.rollout.toSuperMajority)} short`)
                        : isVoteApproved(row)
                          ? (isUpgradeVote(row) ? 'APPROVED' : 'PASSED')
                          : `${formatNumber(row.votes_to_consensus || 0)} short`}
                    </button>
                    <small>{versionRow
                      ? (row.rollout.minVersionReached
                        ? `min version set · network at ${formatNumber(row.rollout.total)}`
                        : `min version at ${formatNumber(row.rollout.superMajority)} · network at ${formatNumber(row.rollout.total)}`)
                      : consensusTimingLabel(row)}</small>
                  </td>
                  <td data-label="Last vote">
                    {#if versionRow}
                      <strong>LIVE</strong>
                      <small>current node state</small>
                    {:else}
                      <strong>{formatDateTime(row.latest_vote_at)}</strong>
                      <small>height {formatNumber(row.latest_height || 0)}</small>
                    {/if}
                  </td>
                </tr>
                {#if rowOpen}
                  <tr class="detail-row" id={detailId}>
                    <td colspan="6">
                      <div class="detail-grid">
                        {#if versionRow || (activeNodes.length > 0 && Array.isArray(row.values) && row.current_vote_source !== 'historical-expired')}
                          {@const panelNodes = versionRow ? row.active_nodes : activeNodes}
                          {@const activeVoteGroups = groupActiveVotersByValue(panelNodes, row.values)}
                          {@const notVotedCount = activeVoteGroups.find((group) => group.is_missing)?.count || 0}
                          {@const votedCount = panelNodes.length - notVotedCount}
                          {@const opExpandStats = countExpandableActiveOperators(row.mimir_key, activeVoteGroups, bpMatch, expandedActiveOperators)}
                          <div class="active-votes-panel">
                            <div class="active-votes-heading">
                              {#if versionRow}
                                <strong>Active validator versions</strong>
                                <div class="active-votes-heading-right">
                                  <span>{formatNumber(row.rollout.updated)} updated · {formatNumber(row.rollout.remaining)} not updated · {formatNumber(row.rollout.total)} active</span>
                                  {#if opExpandStats.total > 0}
                                    <button
                                      type="button"
                                      class="op-expand-all-btn"
                                      on:click={() => setAllActiveVoterOperators(row.mimir_key, activeVoteGroups, bpMatch, opExpandStats.expanded < opExpandStats.total)}
                                    >
                                      {opExpandStats.expanded < opExpandStats.total ? '[+ expand all]' : '[- collapse all]'}
                                    </button>
                                  {/if}
                                </div>
                              {:else}
                                <strong>Current validator stances</strong>
                                <div class="active-votes-heading-right">
                                  <span>{formatNumber(votedCount)} voted · {formatNumber(notVotedCount)} not voted · {formatNumber(activeNodes.length)} active</span>
                                  {#if opExpandStats.total > 0}
                                    <button
                                      type="button"
                                      class="op-expand-all-btn"
                                      on:click={() => setAllActiveVoterOperators(row.mimir_key, activeVoteGroups, bpMatch, opExpandStats.expanded < opExpandStats.total)}
                                    >
                                      {opExpandStats.expanded < opExpandStats.total ? '[+ expand all]' : '[- collapse all]'}
                                    </button>
                                  {/if}
                                </div>
                              {/if}
                            </div>
                            {#if versionRow}
                              <p>
                                Operators update their own nodes for this release without an on-chain proposal.
                                {#if row.rollout.minVersionReached}
                                  A supermajority runs <strong>{row.rollout.target}</strong>, so it is the minimum version to join. The network moves to it when the remaining {formatNumber(row.rollout.remaining)} validators update or churn out.
                                {:else}
                                  {formatNumber(row.rollout.toSuperMajority)} more validators on <strong>{row.rollout.target}</strong> make it the minimum version to join ({formatNumber(row.rollout.superMajority)} of {formatNumber(row.rollout.total)}). The network moves to it when every active validator runs it.
                                {/if}
                              </p>
                            {/if}
                            <div class="active-vote-groups" role="group" aria-label="Active validators for {row.mimir_key}">
                              {#each activeVoteGroups as group}
                                {@const operatorGroups = groupVotersByOperator(group.voters, bpMatch?.nodeAddressSet)}
                                <section class:missing={group.is_missing} class="active-vote-group">
                                  <div class="active-vote-group-heading">
                                    <span>{displayActiveVoteValue(row, group.value)}</span>
                                    <strong>{formatNumber(group.count)}</strong>
                                  </div>
                                  <div class="active-voter-list">
                                    {#each operatorGroups as opGroup (opGroup.key)}
                                      {#if opGroup.count === 1}
                                        {@const voter = opGroup.nodes[0]}
                                        <span
                                          class="active-voter"
                                          class:bp-bonded={opGroup.hasBonded}
                                          title="Operator {voter.operator_address} · Node {voter.node_address}"
                                        >
                                          <span>OP</span>
                                          <a
                                            href="https://thorchain.net/address/{voter.operator_address}"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            title="View operator {voter.operator_address} on thorchain.net"
                                          >{shortAddress(voter.operator_address)}</a>
                                          <i>·</i>
                                          <span>NODE</span>
                                          <a
                                            href="https://thorchain.net/node/{voter.node_address}"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            title="View node {voter.node_address} on thorchain.net"
                                          >{shortAddress(voter.node_address)}</a>
                                        </span>
                                      {:else}
                                        {@const opToggleKey = activeOperatorToggleKey(row.mimir_key, group, opGroup.key)}
                                        {@const isOpExpanded = Boolean(expandedActiveOperators[opToggleKey])}
                                        <span
                                          class="active-voter active-voter-op"
                                          class:expanded={isOpExpanded}
                                          class:bp-bonded={opGroup.hasBonded}
                                          title={`Operator ${opGroup.operator_address} · ${opGroup.count} nodes: ${opGroup.nodes.map((n) => shortAddress(n.node_address)).join(', ')}`}
                                        >
                                          <span class="active-voter-op-head">
                                            <span>OP</span>
                                            <a
                                              href="https://thorchain.net/address/{opGroup.operator_address}"
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              title="View operator {opGroup.operator_address} on thorchain.net"
                                            >{shortAddress(opGroup.operator_address)}</a>
                                            <button
                                              type="button"
                                              class="op-toggle-btn"
                                              aria-expanded={isOpExpanded}
                                              aria-label="{isOpExpanded ? 'Collapse' : 'Expand'} {opGroup.count} nodes for operator {shortAddress(opGroup.operator_address)}"
                                              on:click={() => toggleActiveVoterOperator(opToggleKey)}
                                            >
                                              {formatNumber(opGroup.count)} nodes{opGroup.bondedCount > 0 ? ` (${opGroup.bondedCount} bonded)` : ''} <em>{isOpExpanded ? '▾' : '▸'}</em>
                                            </button>
                                          </span>
                                          {#if isOpExpanded}
                                            <span class="active-voter-op-nodes">
                                              {#each opGroup.nodes as voter (voter.node_address)}
                                                <a
                                                  class="op-node-chip"
                                                  class:bp-bonded={Boolean(bpMatch?.nodeAddressSet?.has(String(voter.node_address || '').toLowerCase()))}
                                                  href="https://thorchain.net/node/{voter.node_address}"
                                                  target="_blank"
                                                  rel="noopener noreferrer"
                                                  title="View node {voter.node_address} on thorchain.net"
                                                ><span>NODE</span> {shortAddress(voter.node_address)}</a>
                                              {/each}
                                            </span>
                                          {/if}
                                        </span>
                                      {/if}
                                    {/each}
                                  </div>
                                </section>
                              {/each}
                            </div>
                          </div>
                        {/if}
                        {#if voteDetailLoading[row.mimir_key] && !row.vote_history}
                          <div class="empty-detail detail-status" role="status">Loading vote history…</div>
                        {:else if voteDetailErrors[row.mimir_key]}
                          <div class="empty-detail detail-status err-detail" role="alert">{voteDetailErrors[row.mimir_key]}</div>
                        {/if}
                        {#if !versionRow && row.vote_history}
                          {@const historyView = filterVoteHistoryForBondProvider(row.vote_history, bpMatch, { onlyBonded: bpHistoryOnlyBonded })}
                          <section class="detail-panel">
                            <div class="detail-title">
                              <span>{isUpgradeVote(row) ? 'Validator Upgrade Votes' : 'Node Vote History'}</span>
                              <div class="detail-title-right">
                                {#if bpMatch?.nodes?.length && row.vote_history?.length}
                                  <div class="bp-history-toggle" role="group" aria-label="Filter vote events by bonded nodes">
                                    <button
                                      type="button"
                                      class:active={historyView.filtered}
                                      disabled={historyView.bondedCount === 0}
                                      on:click={() => bpHistoryOnlyBonded = true}
                                      title={historyView.bondedCount === 0 ? 'No bonded-node events in loaded page' : 'Show only events from bonded nodes'}
                                    >BONDED ({formatNumber(historyView.bondedCount)})</button>
                                    <button
                                      type="button"
                                      class:active={!historyView.filtered}
                                      on:click={() => bpHistoryOnlyBonded = false}
                                    >ALL ({formatNumber(historyView.totalCount)})</button>
                                  </div>
                                {:else}
                                  <em>{formatNumber(row.vote_history?.length || 0)} events</em>
                                {/if}
                              </div>
                            </div>
                            {#if historyView.rows.length}
                              <div class="mini-table-wrap">
                                <table class="mini-table vote-history-table">
                                  <thead>
                                    <tr>
                                      <th>Node</th>
                                      <th>Operator</th>
                                      <th>Vote</th>
                                      <th>Status</th>
                                      <th>Time</th>
                                      <th>Tx</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {#each historyView.rows as vote (voteHistoryEventId(vote))}
                                      <tr
                                        class:removed={isVoteRemovalEvent(vote)}
                                        class:bp-bonded-row={Boolean(bpMatch?.nodeAddressSet?.has(String(vote.node_address || '').toLowerCase()))}
                                        class:live-flash={flashedEventIds.has(voteHistoryEventId(vote))}
                                      >
                                        <td data-label="Node" title={vote.node_address}>
                                          {#if vote.node_address}
                                            <a
                                              class="explorer-link"
                                              href="https://thorchain.net/node/{vote.node_address}"
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              title="View node {vote.node_address} on thorchain.net"
                                            >{shortAddress(vote.node_address)}</a>
                                          {:else}
                                            -
                                          {/if}
                                        </td>
                                        <td data-label="Operator" title={vote.operator_address}>
                                          {#if vote.operator_address}
                                            <a
                                              class="explorer-link"
                                              href="https://thorchain.net/address/{vote.operator_address}"
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              title="View operator {vote.operator_address} on thorchain.net"
                                            >{shortAddress(vote.operator_address)}</a>
                                          {:else}
                                            -
                                          {/if}
                                        </td>
                                        <td data-label="Vote">
                                          <strong>{displayNodeVote(vote)}</strong>
                                          {#if isVoteRemovalEvent(vote)}
                                            <small>removed</small>
                                          {/if}
                                        </td>
                                        <td data-label="Status">{vote.node_status || '-'}</td>
                                        <td data-label="Time">
                                          <strong>{formatDateTime(vote.block_time)}</strong>
                                          <small>height {formatNumber(vote.height || 0)}</small>
                                        </td>
                                        <td data-label="Tx" title={vote.tx_id}>
                                          {#if vote.tx_id}
                                            <a class="tx-link" href={rowTxUrl(vote.tx_id)} target="_blank" rel="noopener noreferrer">{rowTxLabel(vote.tx_id)}</a>
                                          {:else}
                                            -
                                          {/if}
                                        </td>
                                      </tr>
                                    {/each}
                                  </tbody>
                                </table>
                              </div>
                            {:else}
                              <div class="empty-detail">No vote events in window.</div>
                            {/if}
                            {#if row.detail_pagination?.has_next}
                              <button
                                class="detail-load"
                                disabled={voteDetailLoading[row.mimir_key]}
                                on:click={() => loadVoteDetails(row.mimir_key, true)}
                              >{voteDetailLoading[row.mimir_key] ? 'Loading...' : 'Load older events'}</button>
                            {/if}
                          </section>

                          <section class="detail-panel">
                            <div class="detail-title">
                              <span>{isUpgradeVote(row) ? 'Approval History' : 'Effective Value History'}</span>
                              <em>{formatNumber(row.effective_history?.length || 0)} changes</em>
                            </div>
                            {#if row.effective_history?.length}
                              <div class="mini-table-wrap">
                                <table class="mini-table history-table">
                                  <thead>
                                    <tr>
                                      <th>Value</th>
                                      <th>Votes</th>
                                      <th>Trigger</th>
                                      <th>Time</th>
                                      <th>Tx</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {#each row.effective_history as change}
                                      <tr class:protocol-change={change.change_source === 'protocol_safety' || change.change_source === 'protocol_direct' || change.change_source === 'validator_consensus'}>
                                        <td data-label="Value"><span class="value-chip">{change.effective_value}</span></td>
                                        <td data-label="Votes">
                                          {#if change.change_source === 'protocol_safety'}
                                            <strong>Protocol safety event</strong>
                                            <small>not a validator vote</small>
                                          {:else if change.change_source === 'protocol_direct'}
                                            <strong>Direct protocol event</strong>
                                            <small>not a validator vote</small>
                                          {:else if change.change_source === 'validator_consensus'}
                                            <strong>Validator consensus event</strong>
                                            <small>effective Mimir change</small>
                                          {:else}
                                            <strong>{formatNumber(change.leader_count || 0)}</strong>
                                            <small>of {formatNumber(change.threshold || 0)} threshold</small>
                                          {/if}
                                        </td>
                                        <td data-label="Trigger" title={change.change_source === 'validator_consensus'
                                          ? 'Authoritative set_mimir emitted with matching node vote'
                                          : (change.change_source === 'protocol_safety' || change.change_source === 'protocol_direct'
                                            ? change.security_message
                                            : change.triggered_by_node)}>
                                          {#if change.change_source === 'protocol_safety' || change.change_source === 'protocol_direct'}
                                            <strong>Protocol action</strong>
                                            <small>{change.security_message || 'Direct protocol Mimir change'}</small>
                                          {:else if change.change_source === 'validator_consensus'}
                                            <strong>Consensus transaction</strong>
                                            <small>matching node-vote threshold reached</small>
                                          {:else}
                                            <strong>{shortAddress(change.triggered_by_operator)}</strong>
                                            <small>{shortAddress(change.triggered_by_node)} voted {change.trigger_vote_value}</small>
                                          {/if}
                                        </td>
                                        <td data-label="Time">
                                          <strong>{formatDateTime(change.block_time)}</strong>
                                          <small>height {formatNumber(change.height || 0)}</small>
                                        </td>
                                        <td data-label="Tx" title={change.tx_id}>
                                          {#if change.tx_id}
                                            <a class="tx-link" href={rowTxUrl(change.tx_id)} target="_blank" rel="noopener noreferrer">{rowTxLabel(change.tx_id)}</a>
                                          {:else}
                                            -
                                          {/if}
                                        </td>
                                      </tr>
                                    {/each}
                                  </tbody>
                                </table>
                              </div>
                            {:else}
                              <div class="empty-detail">
                                {isUpgradeVote(row) ? 'No approval threshold reached in window.' : 'No effective value changes in window.'}
                              </div>
                            {/if}
                          </section>
                        {/if}
                      </div>
                    </td>
                  </tr>
                {/if}
              {:else}
                <tr>
                  <td colspan="6" class="empty-detail">
                    {#if bpQueryAddress && bpNodesLoading && !bpNodesLoaded}
                      Resolving bonded nodes for {bpQueryAddress}...
                    {:else if bpMatch?.nodes?.length}
                      None of this bond provider's bonded nodes hold a current vote stance matching these filters.
                    {:else}
                      No vote keys match this filter.
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {:else if activeTab === 'node'}
      <section class="table-block">
        <div class="block-title"><span></span> Node Rollup <em>{filteredNodeRows.length} rows</em></div>
        <div class="table-wrap node-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Node</th>
                <th>Operator</th>
                <th>Status</th>
                <th>
                  <button
                    class="sort-header"
                    class:active={nodeSortMode === 'avg-response-asc' || nodeSortMode === 'avg-response-desc'}
                    on:click={() => toggleNodeSort('avg-response')}
                    aria-label="Sort nodes by average response time"
                  >
                    <span>Avg Response Time</span>
                    <em>{avgResponseSortLabel}</em>
                  </button>
                </th>
                <th>
                  <button
                    class="sort-header"
                    class:active={nodeSortMode === 'percent-voted-desc' || nodeSortMode === 'percent-voted-asc'}
                    on:click={() => toggleNodeSort('percent-voted')}
                    aria-label="Sort nodes by percent voted"
                  >
                    <span>% Economic Voted</span>
                    <em>{percentVotedSortLabel}</em>
                  </button>
                </th>
                <th>Last Vote</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredNodeRows as row (row.node_address)}
                <tr class:expanded={expandedNodeAddress === row.node_address} class:live-flash={flashedNodeAddresses.has(row.node_address)}>
                  <td data-label="Node" class="address-cell" title={row.node_address}>
                    <button
                      class="key-button node-button"
                      aria-expanded={expandedNodeAddress === row.node_address}
                      aria-label="Toggle vote history for node {row.node_address}"
                      on:click={() => toggleNode(row.node_address)}
                    >
                      <span>{expandedNodeAddress === row.node_address ? '-' : '+'}</span>
                      <strong>{shortAddress(row.node_address)}</strong>
                    </button>
                  </td>
                  <td data-label="Operator" class="address-cell" title={row.operator_address}>{shortAddress(row.operator_address)}</td>
                  <td data-label="Status">{row.node_status || '-'}</td>
                  <td data-label="Avg response">
                    <strong>{formatResponseTime(row.avg_response_time_ms)}</strong>
                    <small>{formatNumber(row.unique_keys || 0)} keys sampled</small>
                  </td>
                  <td data-label="Economic voted">
                    <strong>{formatPercent(row.economic_voted_percent)}</strong>
                    <small>{formatNumber(row.economic_vote_key_count || 0)} of {formatNumber(row.economic_tracked_key_count || 0)} economic</small>
                  </td>
                  <td data-label="Last vote">
                    <strong>{formatDateTime(row.latest_vote_at)}</strong>
                    <small>height {formatNumber(row.latest_height || 0)}</small>
                  </td>
                </tr>
                {#if expandedNodeAddress === row.node_address}
                  <tr class="detail-row">
                    <td colspan="6">
                      <div class="node-detail">
                        <section class="detail-panel">
                          <div class="detail-title">
                            <span>Validator Vote History</span>
                            <em>{formatNumber(row.vote_history?.length || 0)} events, newest first</em>
                          </div>
                          {#if row.vote_history?.length}
                            <div class="mini-table-wrap">
                              <table class="mini-table node-history-table">
                                <thead>
                                  <tr>
                                    <th>Vote Key</th>
                                    <th>Type</th>
                                    <th>Vote</th>
                                    <th>Time</th>
                                    <th>Tx</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {#each row.vote_history as vote (voteHistoryEventId(vote))}
                                    <tr class:removed={isVoteRemovalEvent(vote)} class:live-flash={flashedEventIds.has(voteHistoryEventId(vote))}>
                                      <td data-label="Vote key">
                                        <span class="vote-key-line compact">
                                          <strong>{vote.mimir_key}</strong>
                                          <VoteKeyCopy voteKey={vote.mimir_key} />
                                          <VoteKeyInfo voteKey={vote.mimir_key} expanded={infoTarget?.key === vote.mimir_key} on:open={(event) => infoTarget = event.detail} />
                                        </span>
                                      </td>
                                      <td data-label="Type">
                                        <span
                                          class="type-pill {voteCategory(vote)}"
                                          title={categoryTooltip(voteCategory(vote))}
                                          aria-label={categoryTooltip(voteCategory(vote))}
                                        >{categoryLabel(voteCategory(vote))}</span>
                                      </td>
                                      <td data-label="Vote">
                                        <strong>{displayNodeVote(vote)}</strong>
                                        {#if isVoteRemovalEvent(vote)}
                                          <small>removed</small>
                                        {/if}
                                      </td>
                                      <td data-label="Time">
                                        <strong>{formatDateTime(vote.block_time)}</strong>
                                        <small>height {formatNumber(vote.height || 0)}</small>
                                      </td>
                                      <td data-label="Tx" title={vote.tx_id}>
                                        {#if vote.tx_id}
                                          <a class="tx-link" href={rowTxUrl(vote.tx_id)} target="_blank" rel="noopener noreferrer">{rowTxLabel(vote.tx_id)}</a>
                                        {:else}
                                          -
                                        {/if}
                                      </td>
                                    </tr>
                                  {/each}
                                </tbody>
                              </table>
                            </div>
                          {:else}
                            <div class="empty-detail">
                              {nodeDetailLoading[row.node_address]
                                ? 'Loading node details...'
                                : nodeDetailErrors[row.node_address] || 'No vote events in window.'}
                            </div>
                          {/if}
                          {#if row.detail_pagination?.has_next}
                            <button
                              class="detail-load"
                              disabled={nodeDetailLoading[row.node_address]}
                              on:click={() => loadNodeDetails(row.node_address, true)}
                            >{nodeDetailLoading[row.node_address] ? 'Loading...' : 'Load older events'}</button>
                          {/if}
                        </section>
                      </div>
                    </td>
                  </tr>
                {/if}
              {:else}
                <tr>
                  <td colspan="6" class="empty-detail">
                    {#if bpQueryAddress && bpNodesLoading && !bpNodesLoaded}
                      Resolving bonded nodes for {bpQueryAddress}...
                    {:else if bpMatch?.nodes?.length}
                      None of this bond provider's bonded nodes have recorded votes in this window.
                    {:else}
                      No nodes match this filter.
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {:else}
      <section class="table-block network-values-block">
        <div class="block-title">
          <span></span> Current Mimirs &amp; Constants
          <em>{formatNumber(mimirValueCount)} Mimirs | {formatNumber(constantValueCount)} constants</em>
        </div>
        {#if !networkValues.mimirs_complete || !networkValues.constants_complete}
          <div class="network-values-warning">
            <strong>WRN</strong>
            {#if networkValueRows.length}
              Showing the latest available network values; one or more source snapshots are incomplete.
            {:else}
              Current network values are not available in this snapshot yet.
            {/if}
          </div>
        {/if}
        <div class="table-wrap">
          <table class="network-values-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>Value</th>
                <th>Source / Type</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredNetworkValueRows as row, index}
                {#if index === 0 || filteredNetworkValueRows[index - 1].source !== row.source}
                  <tr class="network-value-section">
                    <td colspan="4">{row.source === 'mimir' ? 'MIMIRS — ACTIVE NETWORK VALUES' : 'CONSTANTS — PROTOCOL DEFAULTS'}</td>
                  </tr>
                {/if}
                <tr class:mimir-value={row.source === 'mimir'}>
                  <td>
                    <span class="vote-key-line compact">
                      <strong>{row.key}</strong>
                      <VoteKeyCopy
                        voteKey={row.key}
                        keyLabel={row.source === 'mimir' ? 'Mimir key' : 'constant key'}
                      />
                      {#if row.source === 'mimir'}
                        <VoteKeyInfo voteKey={row.key} preference={adrPreferences[row.key]} expanded={infoTarget?.key === row.key} on:open={(event) => infoTarget = event.detail} />
                      {/if}
                    </span>
                  </td>
                  <td data-label="Value" class="network-value-cell">
                    <strong>{networkValueText(row.value)}</strong>
                    {#if row.overridden}
                      <small>active Mimir {networkValueText(row.active_value)}</small>
                    {/if}
                  </td>
                  <td>
                    <span class="network-type {row.source}">{row.type_label}</span>
                  </td>
                  <td>
                    {#if row.source === 'mimir'}
                      <span class="network-status active">ACTIVE</span>
                    {:else if row.overridden}
                      <span class="network-status overridden">OVERRIDDEN</span>
                    {:else}
                      <span class="network-status default">DEFAULT</span>
                    {/if}
                  </td>
                </tr>
              {:else}
                <tr>
                  <td colspan="4" class="empty-detail">No Mimirs or constants match this filter.</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}

    <section class="table-block recent">
      <div class="block-title"><span></span> Latest Vote Events <em>{latestEvents.length} shown</em></div>
      <div class="event-grid">
        {#each latestEvents.slice(0, 12) as event (voteHistoryEventId(event))}
          <div class="event-row" class:live-flash={flashedEventIds.has(voteHistoryEventId(event))}>
            <span>{formatDateTime(event.block_time)}</span>
            <div class="event-vote">
              <strong>
                <i
                  class="type-pill {voteCategory(event)}"
                  title={categoryTooltip(voteCategory(event))}
                  aria-label={categoryTooltip(voteCategory(event))}
                >{categoryLabel(voteCategory(event))}</i>{event.mimir_key}={displayNodeVote(event)}
              </strong>
              <VoteKeyCopy voteKey={event.mimir_key} />
              <VoteKeyInfo voteKey={event.mimir_key} expanded={infoTarget?.key === event.mimir_key} on:open={(event) => infoTarget = event.detail} />
            </div>
            <em>{shortAddress(event.operator_address)}</em>
          </div>
        {/each}
      </div>
    </section>
  {/if}
  {#if infoTarget}
    <VoteKeyInfoPanel target={infoTarget} catalog={dashboard?.key_references || {}} preference={adrPreferences[infoTarget.key]} on:close={() => infoTarget = null} />
  {/if}
</div>

<style>
  .vote-tracker {
    --bg: #080808;
    --surface: #0a0a0a;
    --hover: #0d0d0d;
    --border: #1a1a1a;
    --faint: #111;
    --text: var(--term-text, #ededed);
    --body: var(--term-text-body, #d2d2d2);
    --muted: var(--term-text-2, #b8b8b8);
    --dim: var(--term-text-4, #949494);
    --accent: #00cc66;
    --amber: #d4a017;
    --err: #dc3545;
    max-width: 1480px;
    margin: 0 auto;
    padding: 28px 20px 56px;
    color: var(--body);
    background: var(--bg);
  }

  .terminal-header,
  .table-block,
  .loading-panel,
  .alert {
    background: var(--surface);
    border: 1px solid var(--border);
  }

  .terminal-header {
    padding: 18px 20px 22px;
    margin-bottom: 18px;
  }

  .command-line,
  .header-status,
  .title-row,
  .control-row,
  .page-tabs,
  .block-title,
  .value-bar,
  .event-row {
    display: flex;
    align-items: center;
  }

  .command-line {
    gap: 8px;
    color: var(--muted);
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    justify-content: space-between;
    flex-wrap: wrap;
    margin-bottom: 18px;
  }

  .prompt,
  .cursor,
  .metric-index,
  .ready {
    color: var(--accent);
  }

  .header-status {
    gap: 8px;
    flex-wrap: wrap;
  }

  .status-pill {
    border: 1px solid var(--border);
    padding: 3px 8px;
    font: 700 11px/1.2 'JetBrains Mono', monospace;
    color: var(--muted);
    text-transform: uppercase;
    font-variant-numeric: tabular-nums;
  }

  .status-pill.ok { color: var(--accent); }
  .status-pill.warn { color: var(--amber); }
  .status-pill.err { color: var(--err); }
  .status-pill.dim { color: var(--dim); }
  .status-pill.as-of-pill { color: var(--muted); }

  .dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    margin-right: 5px;
    border-radius: 9999px;
    background: currentColor;
    box-shadow: 0 0 6px currentColor;
  }

  .dot.pulsing {
    animation: vote-live-pulse 2s infinite;
  }

  @keyframes vote-live-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.45; }
  }

  .title-row {
    justify-content: space-between;
    gap: 20px;
  }

  h1 {
    margin: 0 0 8px;
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-size: clamp(24px, 3vw, 34px);
    line-height: 1.05;
    letter-spacing: 0.06em;
  }

  p {
    max-width: 760px;
    margin: 0;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.5;
  }

  .bracket-button,
  .page-tabs button {
    background: transparent;
    color: var(--muted);
    border: 1px solid var(--border);
    font: 700 11px/1 'JetBrains Mono', monospace;
    padding: 10px 12px;
    cursor: pointer;
  }

  .page-tabs button {
    height: 34px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
  }

  .bracket-button:hover,
  .page-tabs button:hover,
  .page-tabs button.active {
    border-color: var(--accent);
    color: var(--accent);
  }

  .bracket-button:disabled {
    cursor: wait;
    opacity: 0.65;
  }

  .bracket-button span {
    color: var(--dim);
  }

  .metric-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid var(--border);
    margin-bottom: 18px;
  }

  .metric {
    min-height: 116px;
    padding: 16px 18px;
    background: var(--surface);
    border-right: 1px solid var(--border);
    display: grid;
    gap: 8px;
    align-content: start;
  }

  .metric:last-child {
    border-right: 0;
  }

  .metric-label,
  th,
  .block-title,
  .window-meta {
    font-family: 'JetBrains Mono', monospace;
    text-transform: uppercase;
    letter-spacing: 0.12em;
  }

  .metric-label {
    color: var(--muted);
    font-size: 11px;
  }

  .metric strong {
    color: var(--text);
    font: 800 25px/1.05 'JetBrains Mono', monospace;
    font-variant-numeric: tabular-nums;
  }

  .metric small,
  td small {
    color: var(--dim);
    font: 600 11px/1.4 'JetBrains Mono', monospace;
    display: block;
    margin-top: 4px;
  }

  .upgrade-grid {
    display: grid;
  }

  .upgrade-proposal {
    padding: 14px;
    border-bottom: 1px solid var(--faint);
    background: var(--surface);
  }

  .upgrade-proposal:last-child {
    border-bottom: 0;
  }

  .upgrade-heading,
  .upgrade-heading > div,
  .proposal-status {
    display: flex;
    align-items: center;
  }

  .upgrade-heading {
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 12px;
  }

  .upgrade-heading > div {
    gap: 9px;
    min-width: 0;
  }

  .upgrade-heading .type-pill {
    margin: 0;
    cursor: default;
  }

  .upgrade-heading strong {
    color: var(--text);
    font: 800 14px/1.2 'JetBrains Mono', monospace;
    overflow-wrap: anywhere;
  }

  .proposal-status {
    gap: 6px;
    flex: 0 0 auto;
    border: 1px solid var(--border);
    padding: 3px 7px;
    color: var(--muted);
    font: 800 10px/1 'JetBrains Mono', monospace;
    letter-spacing: 0.08em;
  }

  .proposal-status i {
    width: 6px;
    height: 6px;
    background: currentColor;
  }

  .proposal-status.approved {
    border-color: rgba(0, 204, 102, 0.45);
    color: var(--accent);
  }

  .proposal-status.pending {
    border-color: rgba(212, 160, 23, 0.45);
    color: var(--amber);
  }

  .upgrade-metrics {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr) repeat(3, minmax(0, 1fr));
    border: 1px solid var(--border);
  }

  .upgrade-metrics > div {
    min-width: 0;
    padding: 9px 10px;
    border-right: 1px solid var(--border);
    background: #060606;
  }

  .upgrade-metrics > div:last-child {
    border-right: 0;
  }

  .upgrade-metrics span,
  .upgrade-info {
    font-family: 'JetBrains Mono', monospace;
  }

  .upgrade-metrics span {
    display: block;
    margin-bottom: 5px;
    color: var(--dim);
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .upgrade-metrics strong {
    color: var(--text);
    font: 800 13px/1.2 'JetBrains Mono', monospace;
  }

  .upgrade-metrics .approval-count {
    color: var(--accent);
  }

  .upgrade-metrics .rejection-count {
    color: var(--err);
  }

  .upgrade-metrics .countdown-timer {
    color: var(--amber);
    font-variant-numeric: tabular-nums;
  }

  .upgrade-metrics .upgrade-sub {
    display: block;
    margin-top: 4px;
    color: var(--muted);
    font: 500 10px/1.35 'JetBrains Mono', monospace;
  }

  .upgrade-info {
    max-width: none;
    margin-top: 10px;
    padding: 7px 9px;
    border-left: 2px solid var(--border);
    background: #060606;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .upgrade-info span {
    margin-right: 8px;
    color: var(--accent);
    font-weight: 800;
  }

  .control-row {
    gap: 12px;
    margin-bottom: 18px;
    flex-wrap: wrap;
  }

  .page-tabs {
    gap: 6px;
  }

  .type-select {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    border: 1px solid var(--border);
    background: #060606;
    padding: 0 10px;
    color: var(--muted);
    font: 800 11px/1 'JetBrains Mono', monospace;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    cursor: pointer;
  }

  .type-select:focus-within {
    border-color: var(--accent);
  }

  .type-select select {
    appearance: none;
    -webkit-appearance: none;
    -moz-appearance: none;
    min-width: 118px;
    flex: 1;
    height: auto;
    margin: 0;
    padding: 9px 18px 9px 0;
    border: 0;
    background-color: transparent;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='9' height='6' viewBox='0 0 9 6'%3E%3Cpath fill='%23b5b5b5' d='M0 0l4.5 6L9 0z'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 0 center;
    background-size: 9px 6px;
    color: var(--text);
    font: 800 11px/1 'JetBrains Mono', monospace;
    cursor: pointer;
    outline: none;
  }

  .type-select select::picker-icon {
    display: none;
  }

  .type-select select option {
    background: #0b0b0b;
    color: var(--text);
  }

  input {
    min-width: 280px;
    flex: 1;
    height: 34px;
    background: #060606;
    border: 1px solid var(--border);
    color: var(--text);
    padding: 0 12px;
    font: 600 12px/1 'JetBrains Mono', monospace;
    outline: none;
  }

  input:focus {
    border-color: var(--accent);
  }

  .window-meta {
    color: var(--dim);
    font-size: 11px;
  }

  .bp-context-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 10px;
    padding: 10px 14px;
    margin: -8px 0 18px;
    background: var(--surface);
    border: 1px solid rgba(0, 204, 102, 0.35);
    font: 700 11px/1.3 'JetBrains Mono', monospace;
  }

  .bp-tag {
    padding: 2px 6px;
    border: 1px solid rgba(0, 204, 102, 0.5);
    color: var(--accent);
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.1em;
  }

  .bp-address {
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-weight: 800;
  }

  .bp-status {
    color: var(--muted);
  }

  .bp-status strong {
    color: var(--text);
  }

  .bp-status.err {
    color: var(--err);
  }

  .bp-status.muted {
    color: var(--dim);
  }

  .bp-node-chips {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }

  .bp-node-chip,
  .bp-more-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 7px;
    border: 1px solid rgba(0, 204, 102, 0.4);
    background: rgba(0, 204, 102, 0.06);
    color: var(--accent);
    font: 800 11px/1 'JetBrains Mono', monospace;
  }

  .bp-node-chip {
    cursor: pointer;
  }

  .bp-node-chip:hover,
  .bp-node-chip:focus-visible {
    border-color: var(--accent);
    background: rgba(0, 204, 102, 0.14);
    outline: none;
  }

  .bp-node-chip.standby {
    border-color: rgba(212, 160, 23, 0.45);
    background: rgba(212, 160, 23, 0.06);
    color: var(--amber);
  }

  .bp-node-chip em {
    font-style: normal;
    font-size: 9px;
    color: var(--dim);
    text-transform: uppercase;
  }

  .bp-more-chip {
    border-color: var(--border);
    background: #060606;
    color: var(--muted);
  }

  .bp-context-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }

  .bp-action-btn {
    padding: 4px 8px;
    border: 1px solid var(--border);
    background: #060606;
    color: var(--accent);
    font: 800 10px/1 'JetBrains Mono', monospace;
    letter-spacing: 0.08em;
    cursor: pointer;
  }

  .bp-action-btn:hover,
  .bp-action-btn:focus-visible {
    border-color: var(--accent);
    outline: none;
  }

  .bp-action-btn.clear {
    color: var(--muted);
  }

  .bp-action-btn.clear:hover,
  .bp-action-btn.clear:focus-visible {
    border-color: var(--muted);
    color: var(--text);
  }

  .bp-stance-strip {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px 6px;
    margin-top: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--faint);
    font: 700 10px/1.2 'JetBrains Mono', monospace;
  }

  .bp-stance-label {
    color: var(--dim);
    letter-spacing: 0.1em;
  }

  .bp-stance-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 6px;
    border: 1px solid rgba(0, 204, 102, 0.45);
    background: rgba(0, 204, 102, 0.07);
  }

  .bp-stance-pill b {
    color: var(--accent);
    font-weight: 800;
  }

  .bp-stance-pill em {
    color: var(--body);
    font-style: normal;
  }

  .bp-stance-missing {
    color: var(--amber);
    font-weight: 700;
  }

  .table-block {
    margin-bottom: 18px;
  }

  .block-title {
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--border);
    color: var(--text);
    font-size: 11px;
    font-weight: 800;
  }

  .block-title span {
    width: 8px;
    height: 14px;
    background: var(--accent);
    margin-right: 8px;
  }

  .block-title em {
    margin-left: auto;
    color: var(--dim);
    font-style: normal;
    font-size: 11px;
  }

  .table-wrap {
    overflow-x: auto;
  }

  .network-values-warning {
    display: flex;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid rgba(212, 160, 23, 0.35);
    background: rgba(212, 160, 23, 0.05);
    color: var(--muted);
    font: 700 11px/1.4 'JetBrains Mono', monospace;
  }

  .network-values-warning strong {
    color: var(--amber);
  }

  table.network-values-table {
    min-width: 760px;
    table-layout: fixed;
  }

  .network-values-table th:nth-child(1) { width: 38%; }
  .network-values-table th:nth-child(2) { width: 32%; }
  .network-values-table th:nth-child(3) { width: 16%; }
  .network-values-table th:nth-child(4) { width: 14%; }

  .network-value-section td {
    padding: 8px 14px;
    border-bottom-color: var(--border);
    background: #060606;
    color: var(--dim);
    font: 800 10px/1.2 'JetBrains Mono', monospace;
    letter-spacing: 0.12em;
  }

  .network-value-section:hover {
    background: transparent;
  }

  .network-values-table tr.mimir-value {
    background: rgba(0, 204, 102, 0.025);
  }

  .network-value-cell strong {
    display: block;
    overflow-wrap: anywhere;
    color: var(--accent);
    font-family: 'JetBrains Mono', monospace;
  }

  .network-type,
  .network-status {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    padding: 3px 6px;
    color: var(--muted);
    font: 800 10px/1 'JetBrains Mono', monospace;
    letter-spacing: 0.06em;
  }

  .network-type.mimir,
  .network-status.active {
    border-color: rgba(0, 204, 102, 0.45);
    color: var(--accent);
  }

  .network-status.overridden {
    border-color: rgba(212, 160, 23, 0.45);
    color: var(--amber);
  }

  .network-status.default {
    color: var(--dim);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    min-width: 1120px;
    font-family: 'JetBrains Mono', monospace;
  }

  th,
  td {
    border-bottom: 1px solid var(--faint);
    padding: 12px 14px;
    vertical-align: top;
    text-align: left;
  }

  th {
    position: sticky;
    top: 0;
    background: var(--surface);
    color: var(--muted);
    font-size: 11px;
    font-weight: 800;
    z-index: 1;
  }

  .sort-header {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    cursor: pointer;
  }

  .sort-header em {
    color: var(--dim);
    font-style: normal;
    font-size: 11px;
    letter-spacing: 0.08em;
  }

  .sort-header:hover,
  .sort-header.active {
    color: var(--accent);
  }

  .sort-header.active em {
    color: var(--amber);
  }

  .threshold-button {
    padding: 0 0 2px;
    border: 0;
    border-bottom: 1px dashed rgba(212, 160, 23, 0.7);
    background: transparent;
    color: var(--amber);
    font: 800 11px/1.4 'JetBrains Mono', monospace;
    cursor: pointer;
  }

  .threshold-button.ready {
    border-bottom-color: var(--accent);
    color: var(--accent);
  }

  .threshold-button:hover,
  .threshold-button:focus-visible {
    border-bottom-style: solid;
  }

  td {
    color: var(--body);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  tbody tr:hover {
    background: var(--hover);
  }

  tbody tr.expanded {
    background: #090f0c;
  }

  tbody tr.live-flash,
  .event-row.live-flash {
    background: var(--term-accent-soft, rgba(0, 204, 102, 0.07));
    transition: background-color 0.2s ease;
  }

  @media (prefers-reduced-motion: reduce) {
    .dot.pulsing {
      animation: none;
    }

    tbody tr.live-flash,
    .event-row.live-flash {
      transition: none;
    }
  }

  .key-cell strong,
  .address-cell,
  td strong {
    color: var(--text);
    font-weight: 800;
  }

  .vote-key-line,
  .event-vote {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .vote-key-line.compact {
    display: inline-flex;
  }

  .vote-key-line .key-button {
    min-width: 0;
  }

  .vote-key-line .key-button strong,
  .vote-key-line.compact strong {
    overflow-wrap: anywhere;
  }

  .key-button {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    cursor: pointer;
    text-align: left;
  }

  .key-button span {
    display: inline-grid;
    place-items: center;
    width: 16px;
    height: 16px;
    border: 1px solid var(--border);
    color: var(--accent);
    font: 800 11px/1 'JetBrains Mono', monospace;
    flex: 0 0 auto;
  }

  .key-button:hover strong {
    color: var(--accent);
  }

  .node-button strong {
    min-width: 34px;
  }

  .value-chip {
    display: inline-block;
    min-width: 44px;
    border: 1px solid rgba(0, 204, 102, 0.4);
    color: var(--accent);
    padding: 4px 7px;
    font-weight: 800;
    text-align: center;
  }

  .type-pill {
    display: inline-flex;
    align-items: center;
    width: max-content;
    border: 1px solid var(--border);
    color: var(--muted);
    padding: 3px 6px;
    margin: 6px 0 0;
    font: 800 11px/1 'JetBrains Mono', monospace;
    text-transform: uppercase;
    cursor: help;
  }

  .type-pill.operational {
    border-color: rgba(0, 204, 102, 0.45);
    color: var(--accent);
  }

  .type-pill.economic {
    border-color: rgba(212, 160, 23, 0.45);
    color: var(--amber);
  }

  .type-pill.upgrade {
    border-color: rgba(85, 136, 204, 0.55);
    color: #78a8e8;
  }

  .type-pill.version {
    border-color: rgba(245, 245, 245, 0.45);
    color: #f5f5f5;
  }

  .breakdown-cell {
    min-width: 250px;
  }

  .value-bar {
    gap: 8px;
    margin-bottom: 6px;
  }

  .value-bar span {
    width: 72px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .value-bar div {
    flex: 1;
    height: 7px;
    background: #050505;
    border: 1px solid var(--border);
  }

  .value-bar i {
    display: block;
    height: 100%;
    background: var(--accent);
  }

  .value-bar.in-progress i {
    background: var(--amber);
  }

  .value-bar.rejection i {
    background: var(--err);
  }

  .value-bar b {
    width: 28px;
    color: var(--text);
    text-align: right;
  }

  .detail-row > td {
    padding: 0;
    background: #070707;
  }

  .vote-table-wrap {
    container-type: inline-size;
  }

  .active-votes-panel {
    grid-column: 1 / -1;
    min-width: 0;
    border-bottom: 1px solid var(--border);
  }

  .active-votes-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 7px 12px;
    padding: 11px 14px;
    color: var(--text);
    font: 800 13px/1.35 'JetBrains Mono', monospace;
    text-transform: uppercase;
    letter-spacing: 0.09em;
  }

  .active-votes-heading-right {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }

  .active-votes-heading span {
    color: var(--accent);
  }

  .op-expand-all-btn {
    padding: 3px 7px;
    border: 1px solid var(--border);
    border-radius: 0;
    background: transparent;
    color: var(--dim);
    font: 700 12px/1.2 'JetBrains Mono', monospace;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    cursor: pointer;
  }

  .op-expand-all-btn:hover,
  .op-expand-all-btn:focus-visible {
    border-color: var(--accent);
    color: var(--accent);
  }

  .active-votes-panel p {
    margin: 0 14px 11px;
    color: var(--dim);
    font: 400 15px/1.5 'DM Sans', sans-serif;
  }

  .active-votes-panel p strong {
    color: var(--amber);
  }

  .active-vote-groups {
    max-height: 225px;
    overflow-y: auto;
    background: var(--term-surface-deep, #050505);
  }

  .active-vote-group {
    display: grid;
    grid-template-columns: 156px minmax(0, 1fr);
    align-items: start;
    border-top: 1px solid var(--border);
  }

  .active-vote-group-heading {
    position: sticky;
    top: 0;
    display: flex;
    justify-content: space-between;
    gap: 8px;
    padding: 13px 14px;
    overflow-wrap: anywhere;
    color: var(--accent);
    font: 800 13.5px/1.3 'JetBrains Mono', monospace;
  }

  .active-vote-group-heading strong {
    color: var(--text);
  }

  .active-vote-group.missing .active-vote-group-heading {
    color: var(--amber);
  }

  .active-voter-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px 13px;
    border-left: 1px solid var(--border);
  }

  .active-voter {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border: 1px solid var(--border);
    background: #080808;
    font: 800 13.5px/1.05 'JetBrains Mono', monospace;
  }

  .active-voter.bp-bonded {
    border-color: rgba(0, 204, 102, 0.65);
    background: rgba(0, 204, 102, 0.09);
  }

  .active-voter.bp-bonded a {
    color: var(--accent);
  }

  .active-voter > span,
  .active-voter > i {
    color: var(--dim);
    font-style: normal;
  }

  .active-voter a {
    color: var(--body);
    text-decoration: none;
  }

  .active-voter a:hover,
  .active-voter a:focus-visible {
    color: var(--accent);
    text-decoration: underline;
  }

  .active-voter-op {
    flex-direction: column;
    align-items: flex-start;
    gap: 7px;
  }

  .active-voter-op.expanded {
    border-color: rgba(0, 204, 102, 0.45);
    background: #0b0e0c;
  }

  .active-voter-op-head {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .active-voter-op-head > span {
    color: var(--dim);
  }

  .op-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    margin-left: 3px;
    padding: 3px 6px;
    border: 1px solid #222;
    border-radius: 0;
    background: #101010;
    color: var(--dim);
    font: 700 12px/1.05 'JetBrains Mono', monospace;
    cursor: pointer;
  }

  .op-toggle-btn em {
    font-style: normal;
    color: var(--accent);
  }

  .op-toggle-btn:hover,
  .op-toggle-btn:focus-visible {
    border-color: var(--accent);
    color: var(--text);
  }

  .active-voter-op-nodes {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    padding-top: 6px;
    border-top: 1px solid #191919;
    width: 100%;
  }

  .op-node-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 7px;
    border: 1px solid #1d1d1d;
    background: #060606;
    color: var(--body);
    font: 700 12.5px/1.05 'JetBrains Mono', monospace;
    text-decoration: none;
  }

  .op-node-chip > span {
    color: var(--dim);
  }

  .op-node-chip.bp-bonded {
    border-color: rgba(0, 204, 102, 0.65);
    background: rgba(0, 204, 102, 0.12);
    color: var(--accent);
  }

  .op-node-chip:hover,
  .op-node-chip:focus-visible {
    border-color: var(--accent);
    color: var(--accent);
    text-decoration: none;
  }

  .detail-grid {
    display: grid;
    grid-template-columns: minmax(0, 54fr) minmax(0, 46fr);
    position: sticky;
    left: 0;
    width: 100cqw;
    border-top: 1px solid var(--term-accent-edge, rgba(0, 204, 102, 0.5));
  }

  .detail-panel {
    min-width: 0;
    border-right: 1px solid var(--border);
  }

  .detail-panel:last-child {
    border-right: 0;
  }

  .node-detail {
    border-top: 1px solid rgba(0, 204, 102, 0.28);
  }

  .node-detail .detail-panel {
    border-right: 0;
  }

  .detail-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 11px 14px;
    border-bottom: 1px solid var(--border);
    color: var(--text);
    font: 800 13px/1.2 'JetBrains Mono', monospace;
    text-transform: uppercase;
    letter-spacing: 0.1em;
  }

  .detail-title em {
    color: var(--dim);
    font-style: normal;
  }

  .detail-title-right {
    display: inline-flex;
    align-items: center;
    gap: 9px;
  }

  .bp-history-toggle {
    display: inline-flex;
    gap: 5px;
  }

  .bp-history-toggle button {
    padding: 4px 8px;
    border: 1px solid var(--border);
    background: #060606;
    color: var(--dim);
    font: 800 12px/1 'JetBrains Mono', monospace;
    letter-spacing: 0.06em;
    cursor: pointer;
  }

  .bp-history-toggle button.active {
    border-color: rgba(0, 204, 102, 0.55);
    color: var(--accent);
    background: rgba(0, 204, 102, 0.08);
  }

  .bp-history-toggle button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .vote-history-table tr.bp-bonded-row td {
    background: rgba(0, 204, 102, 0.055);
  }

  .mini-table-wrap {
    overflow-x: auto;
  }

  .detail-grid .mini-table-wrap {
    max-height: 420px;
  }

  .mini-table {
    min-width: 640px;
    font-size: 13.5px;
  }

  .mini-table th {
    font-size: 12.5px;
    letter-spacing: 0.08em;
  }

  .mini-table td {
    font-size: 13.5px;
    line-height: 1.35;
  }

  .mini-table td small {
    font-size: 12px;
    line-height: 1.35;
  }

  .history-table {
    min-width: 520px;
    table-layout: fixed;
  }

  .history-table th,
  .history-table td {
    padding: 8px 9px;
    overflow-wrap: anywhere;
  }

  .history-table .value-chip {
    min-width: min(48px, 100%);
    max-width: 100%;
    padding: 4px 6px;
    font-size: 13.5px;
  }

  .history-table th:nth-child(1) { width: 14%; }
  .history-table th:nth-child(2) { width: 21%; }
  .history-table th:nth-child(3) { width: 26%; }
  .history-table th:nth-child(4) { width: 23%; }
  .history-table th:nth-child(5) { width: 16%; }

  .node-history-table {
    min-width: 810px;
  }

  .vote-history-table {
    min-width: 620px;
    table-layout: fixed;
  }

  .mini-table th,
  .mini-table td {
    padding: 9px 11px;
  }

  .vote-history-table th,
  .vote-history-table td {
    padding: 8px 9px;
    white-space: nowrap;
  }

  .vote-history-table th:nth-child(1),
  .vote-history-table td:nth-child(1) {
    width: 64px;
  }

  .vote-history-table th:nth-child(2),
  .vote-history-table td:nth-child(2) {
    width: 88px;
  }

  .vote-history-table th:nth-child(3),
  .vote-history-table td:nth-child(3) {
    width: 74px;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .vote-history-table th:nth-child(4),
  .vote-history-table td:nth-child(4) {
    width: 84px;
  }

  .vote-history-table th:nth-child(5),
  .vote-history-table td:nth-child(5) {
    width: 164px;
  }

  .vote-history-table th:nth-child(6),
  .vote-history-table td:nth-child(6) {
    width: 132px;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .mini-table tr.removed td {
    color: var(--dim);
  }

  .mini-table tr.removed td strong {
    color: var(--amber);
  }

  .history-table tr.protocol-change td {
    background: rgba(255, 176, 0, 0.045);
    border-top-color: rgba(255, 176, 0, 0.3);
    border-bottom-color: rgba(255, 176, 0, 0.3);
  }

  .history-table tr.protocol-change .value-chip {
    border-color: rgba(255, 176, 0, 0.55);
    color: var(--amber);
  }

  .tx-link {
    color: var(--amber);
    font-weight: 800;
    text-decoration: none;
  }

  .tx-link:hover {
    text-decoration: underline;
  }

  .explorer-link {
    color: var(--text);
    font-weight: 800;
    text-decoration: none;
  }

  .explorer-link:hover,
  .explorer-link:focus-visible {
    color: var(--accent);
    text-decoration: underline;
  }

  .empty-detail {
    padding: 17px 14px;
    color: var(--dim);
    font: 700 13px/1.4 'JetBrains Mono', monospace;
  }

  .detail-status {
    grid-column: 1 / -1;
    border-bottom: 1px solid var(--border);
  }

  .err-detail {
    color: var(--err);
  }

  .detail-load {
    margin: 11px 14px 13px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    background: #050505;
    color: var(--accent);
    font: 800 13px/1 'JetBrains Mono', monospace;
    text-transform: uppercase;
    cursor: pointer;
  }

  .detail-load:disabled {
    color: var(--dim);
    cursor: wait;
  }

  .event-grid {
    display: grid;
  }

  .event-row {
    gap: 12px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--faint);
    font: 600 11px/1.3 'JetBrains Mono', monospace;
  }

  .event-row:last-child {
    border-bottom: 0;
  }

  .event-row span {
    width: 150px;
    color: var(--dim);
  }

  .event-row strong {
    color: var(--accent);
    flex: 1;
    overflow-wrap: anywhere;
  }

  .event-vote {
    flex: 1;
  }

  .event-vote strong {
    min-width: 0;
  }

  .event-row .type-pill {
    margin: 0 8px 0 0;
    vertical-align: middle;
  }

  .event-row em {
    color: var(--muted);
    font-style: normal;
  }

  .loading-panel,
  .alert {
    padding: 18px;
    color: var(--muted);
    font: 700 13px/1.4 'JetBrains Mono', monospace;
  }

  .alert {
    margin-bottom: 18px;
  }

  .alert span {
    color: var(--err);
    margin-right: 10px;
  }

  @container (max-width: 1120px) {
    .detail-grid {
      grid-template-columns: minmax(0, 1fr);
    }

    .detail-grid .detail-panel {
      border-right: 0;
      border-bottom: 1px solid var(--border);
    }
  }

  @container (max-width: 560px) {
    .active-vote-group {
      grid-template-columns: 124px minmax(0, 1fr);
    }
  }

  @media (max-width: 900px) {
    .vote-tracker {
      padding: 18px 12px 40px;
    }

    .title-row,
    .control-row {
      align-items: stretch;
      flex-direction: column;
    }

    .metric-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .upgrade-metrics {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .upgrade-metrics .upgrade-countdown-cell {
      order: -1;
      grid-column: 1 / -1;
      border-right: 0;
      border-bottom: 1px solid var(--border);
    }

    .upgrade-metrics > div:nth-child(3),
    .upgrade-metrics > div:nth-child(5) {
      border-right: 0;
    }

    .upgrade-metrics > div:nth-child(1),
    .upgrade-metrics > div:nth-child(3) {
      border-bottom: 1px solid var(--border);
    }

    .metric:nth-child(2) {
      border-right: 0;
    }

    .metric:nth-child(1),
    .metric:nth-child(2) {
      border-bottom: 1px solid var(--border);
    }

    input {
      min-width: 0;
      width: 100%;
    }

    .event-row {
      align-items: flex-start;
      flex-direction: column;
      gap: 4px;
    }

    .event-row span {
      width: auto;
    }
  }

  @media (max-width: 700px) {
    .vote-tracker { padding: 10px 10px 32px; }
    .terminal-header { padding: 12px; margin-bottom: 10px; }
    .command-line { gap: 6px; justify-content: flex-start; margin-bottom: 10px; }
    .header-status, .control-row, .title-row { gap: 8px; }
    .command-line > span:nth-child(2) { flex: 1; overflow-wrap: anywhere; }
    .metric { min-height: 0; gap: 4px; padding: 10px; }
    .metric-index { display: none; }
    .metric strong { font-size: 21px; }
    .metric-grid, .control-row { margin-bottom: 10px; }
    .page-tabs { display: grid; grid-template-columns: 1fr 1fr 2fr; gap: 4px; }
    .page-tabs button { justify-content: center; line-height: 1.3; padding: 0 4px; }
    .bracket-button, .page-tabs button, .type-select, .control-row input { min-height: 42px; }
    .type-select select, .control-row input { font-size: 16px; min-width: 0; }
    .control-row input { flex: auto; }
    .block-title { flex-wrap: wrap; gap: 6px; padding-inline: 10px; }
    .upgrade-heading, .vote-key-line { flex-wrap: wrap; }
    .vote-key-line .key-button, .vote-key-line.compact > strong { flex: 1 1 55%; }
    .vote-key-line.compact { width: 100%; }
    .key-button { min-height: 36px; font-size: 13px; }
    .vote-key-line :global(button) { min-height: 36px; min-width: 36px; }
    .key-cell small { display: inline; margin-left: 6px; }
    .threshold-button { font-size: 13px; padding: 4px 0; }
    .value-bar span { width: 45%; white-space: normal; overflow-wrap: anywhere; }

    /* Reflow the same records into labeled groups. Keep sort actions above the list. */
    .table-wrap table { display: block; width: 100%; min-width: 0; }
    .table-wrap thead, .table-wrap tbody, .table-wrap .detail-row, .detail-row > td { display: block; }
    .table-wrap thead > tr { display: flex; flex-wrap: wrap; }
    .table-wrap th:not(:has(.sort-header)) { display: none; }
    .table-wrap th:has(.sort-header) { flex: 1 1 auto; padding: 0 10px; }
    .sort-header { min-height: 42px; flex-wrap: wrap; }
    .table-wrap tbody > tr:not(.detail-row) {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      padding: 10px;
      border-bottom: 1px solid var(--border);
    }
    .table-wrap tbody > tr:not(.detail-row) > td {
      padding: 0;
      min-width: 0;
      width: auto;
      white-space: normal;
      overflow-wrap: anywhere;
      border: 0;
      font-size: 12px;
    }
    td[data-label]::before {
      content: attr(data-label);
      display: block;
      margin-bottom: 3px;
      font: 600 11px/1.3 'JetBrains Mono', monospace;
      color: var(--dim);
      letter-spacing: .06em;
      text-transform: uppercase;
    }
    .key-cell, .breakdown-cell, td[colspan], .network-values-table td:first-child,
    .network-value-cell, .node-history-table td:first-child { grid-column: 1 / -1; }
    .vote-table-wrap > table > tbody > tr > td:nth-child(5) { grid-area: 2 / 2; }
    .node-table-wrap > table > tbody > tr:not(.detail-row) {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .detail-grid { position: static; width: 100%; }
    .detail-panel .mini-table-wrap { max-height: min(420px, 55dvh); }
    .active-vote-group { display: block; }
    .active-vote-group-heading { padding: 7px 10px; background: var(--surface); z-index: 1; }
    .active-voter-list { border-left: 0; padding: 6px 10px; }
    .active-voter { max-width: 100%; }
    .op-toggle-btn, .op-expand-all-btn, .bp-history-toggle button { min-height: 34px; }
    .detail-title { gap: 6px; }
  }
</style>
