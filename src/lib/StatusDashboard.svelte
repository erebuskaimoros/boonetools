<script>
  import { formatLocalDateTime } from './utils/datetime.js';
  import { onDestroy, onMount, tick } from 'svelte';

  import {
    applyChurnTrackerHeadOverlay
  } from '../../shared/status/churn-tracker.js';
  import {
    applyStatusHeadOverlay,
    buildScheduledUpgrade,
    mergeStatusVotesOverlay,
    selectVisibleChainStatuses
  } from '../../shared/status/model.js';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { fetchNodeVotesDashboard } from './node-votes/api.js';
  import { formatCountdownTimer } from './nodes/model.js';
  import { fetchStatusChurn, fetchStatusDashboard, fetchStatusInFlight, fetchStatusLive } from './status/api.js';
  import { mergeLiveStatus, statusPresentation, summarizeStatusWarnings } from './status/freshness.js';
  import BlockProductionChart from './status/BlockProductionChart.svelte';
  import ChurnTrackerPanel from './status/ChurnTrackerPanel.svelte';
  import InFlightTab from './status/InFlightTab.svelte';
  import { formatChurnCountdown, getChurnDisplayState } from './status/churn-countdown.js';
  import { groupStuckTransactionsByChain } from './status/stuck-transactions.js';

  const DASHBOARD_REFRESH_INTERVAL_MS = 60_000;
  const LIVE_REFRESH_INTERVAL_MS = 15_000;
  const CHURN_KEEPALIVE_INTERVAL_MS = 45_000;
  const CHURN_WARMING_RETRY_MS = 1_500;
  const IN_FLIGHT_FALLBACK_INTERVAL_MS = 30_000;
  const IN_FLIGHT_WARMING_RETRY_MS = 1_500;
  const SSE_HINT_JITTER_MIN_MS = 100;
  const SSE_HINT_JITTER_MAX_MS = 350;
  const number = new Intl.NumberFormat('en-US');
  const blockLagNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

  let dashboard = null;
  let activeTab = 'overview';
  let tabPanel;
  let churnExpanded = false;
  let chainsExpanded = false;
  let allPausedChainsCollapsed = false;
  let inFlightData = null;
  let inFlightLoading = false;
  let inFlightRefreshing = false;
  let inFlightError = '';
  let inFlightWarnings = [];
  let inFlightFetchedAtMs = 0;
  let inFlightSnapshotHeight = 0;
  let inFlightSource = 'backend';
  let inFlightRequestInFlight = false;
  let inFlightRefreshQueued = false;
  let inFlightRequestGeneration = 0;
  let inFlightRefreshTimer;
  let inFlightHintTimer;
  let inFlightWarmingTimer;
  let inFlightHeightAnchorMs = Date.now();
  let lastInFlightHeight = 0;
  let lastInFlightRevision = null;
  let liveStatus = null;
  let liveVotesDashboard = null;
  let churnModel = null;
  let churnSource = 'backend';
  let churnRequestInFlight = false;
  let churnRefreshQueued = false;
  let churnRequestGeneration = 0;
  let lastChurnRevision = null;
  let lastChurnModelHeight = 0;
  let churnHeightAnchorMs = Date.now();
  let churnRefreshTimer;
  let churnHintTimer;
  let churnWarmingTimer;
  let devPreviewScenario = '';
  let devPreviewModel = null;
  let devUpgradeProposals = null;
  let devUpgradeHeight = 0;
  let devUpgradeAnchorMs = Date.now();
  let latestHead = null;
  let streamStatus = 'connecting';
  let lastUpdated = null;
  let loading = true;
  let refreshing = false;
  let coreError = '';
  let liveError = '';
  let votesError = '';
  let churnError = '';
  let stuckError = '';
  let refreshTimer;
  let liveRefreshTimer;
  let countdownTimer;
  let liveHintTimer;
  let votesHintTimer;
  let resetResyncTimer;
  let liveSubscription;
  let countdownNowMs = Date.now();
  let statusRequestInFlight = false;
  let liveRequestInFlight = false;
  let liveRefreshQueued = false;
  let liveRequestGeneration = 0;
  let votesRequestInFlight = false;
  let votesRefreshQueued = false;
  let votesRequestGeneration = 0;
  let lastStatusLiveRevision = null;
  let lastVotesRevision = null;
  let visibilityHandler;

  $: baseDashboard = mergeLiveStatus(dashboard, liveStatus);
  $: votesMergedDashboard = mergeStatusVotesOverlay(baseDashboard, liveVotesDashboard);
  $: currentDashboard = applyStatusHeadOverlay(votesMergedDashboard, latestHead, countdownNowMs);
  $: chainStatuses = currentDashboard?.chains || [];
  $: chainView = selectVisibleChainStatuses(chainStatuses, chainsExpanded);
  $: allChainsPaused = chainView.totalCount > 0 && chainView.pausedCount === chainView.totalCount;
  $: isChainsExpanded = allChainsPaused ? !allPausedChainsCollapsed : chainsExpanded;
  $: visibleChainStatuses = allChainsPaused
    ? (allPausedChainsCollapsed ? [] : chainView.all)
    : chainView.visible;

  function toggleChainsExpanded() {
    if (allChainsPaused) {
      allPausedChainsCollapsed = !allPausedChainsCollapsed;
    } else {
      chainsExpanded = !chainsExpanded;
    }
  }
  $: networkSummary = currentDashboard?.network?.summary || {
    total: 0,
    tradingEnabled: 0,
    depositsEnabled: 0,
    withdrawalsEnabled: 0,
    lpEnabled: 0,
    lpPartial: 0,
    signingEnabled: 0,
    degradedChains: [],
    tone: 'err',
    label: 'Unavailable'
  };
  $: networkConsensus = currentDashboard?.network?.consensus || {
    state: 'unknown',
    signing_blocks: false,
    last_block_at: null,
    block_age_seconds: null
  };
  $: freshness = statusPresentation(currentDashboard, countdownNowMs);
  $: consensusStalled = freshness.consensusState === 'stalled';
  $: dataDelayed = freshness.consensusState === 'unknown';
  $: displayNetworkTone = consensusStalled ? 'err' : dataDelayed ? 'warn' : networkSummary.tone;
  $: displayNetworkLabel = consensusStalled ? 'Stalled' : dataDelayed ? 'Data delayed' : networkSummary.label;
  $: activeNodeCount = Number(currentDashboard?.network?.active_node_count || 0);
  $: networkVersion = currentDashboard?.network?.majority_version || '-';
  $: thorchainHeight = Number(currentDashboard?.network?.height || 0);
  $: if (thorchainHeight > devUpgradeHeight) {
    devUpgradeHeight = thorchainHeight;
    devUpgradeAnchorMs = Date.now();
  }
  $: if (thorchainHeight > lastInFlightHeight) {
    lastInFlightHeight = thorchainHeight;
    inFlightHeightAnchorMs = Date.now();
  }
  $: scheduledUpgrade = currentDashboard?.network?.scheduled_upgrade
    || (devUpgradeProposals ? buildScheduledUpgrade(devUpgradeProposals, thorchainHeight, devUpgradeAnchorMs, { secondsPerBlock: currentDashboard?.churn?.secondsPerBlock }) : null);
  $: upgradeSecondsLeft = scheduledUpgrade
    ? Math.max(0, Math.floor((scheduledUpgrade.eta_ms - countdownNowMs) / 1_000))
    : 0;
  $: upgradeCountdown = scheduledUpgrade ? formatCountdownTimer(upgradeSecondsLeft) : '';
  $: churnStatus = currentDashboard?.churn || {
    isPaused: false,
    isInProgress: false,
    haltChurning: false,
    pausedBySigningHalt: false,
    pauseChurnOnSigningHalt: 0,
    signingHaltGlobal: false,
    signingHaltedChains: [],
    pauseReason: null,
    mimirValue: 0,
    lastChurnHeight: 0,
    lastChurnTimestampMs: 0,
    blocksSince: 0,
    nextChurnHeight: 0,
    nextChurnTimestampMs: 0,
    nextChurnSource: 'unavailable',
    blocksRemaining: 0,
    estimated: true
  };
  $: churnSigningHaltBadge = churnStatus.signingHaltGlobal
    ? '[HALTSIGNING=1]'
    : (Array.isArray(churnStatus.signingHaltedChains) && churnStatus.signingHaltedChains.length === 1
      ? `[HALTSIGNING${churnStatus.signingHaltedChains[0]}=1]`
      : (Array.isArray(churnStatus.signingHaltedChains) && churnStatus.signingHaltedChains.length > 1
        ? `[HALTSIGNING: ${churnStatus.signingHaltedChains.join(', ')}]`
        : ''));
  $: churnCountdown = formatChurnCountdown(churnStatus, countdownNowMs, { consensusStalled });
  $: churnDisplayState = getChurnDisplayState(churnStatus, { consensusStalled });
  $: activeChurnModel = devPreviewModel
    ? devPreviewModel
    : applyChurnTrackerHeadOverlay(
      churnModel,
      latestHead,
      Number(latestHead?.time_ms) || Number(churnModel?.anchor_time_ms) || 0
    );
  $: if (Number(activeChurnModel?.height) > lastChurnModelHeight) {
    lastChurnModelHeight = Number(activeChurnModel.height);
    churnHeightAnchorMs = Number(activeChurnModel?.anchor_time_ms) || Date.now();
  }
  $: isChurnTrackerActive = Boolean(activeChurnModel?.active);
  $: isChurnCardActive = Boolean((isChurnTrackerActive || (!devPreviewModel && churnStatus.isInProgress)) && !consensusStalled);
  $: churnCardStageTag = formatChurnCardStageTag(activeChurnModel);
  $: churnCardStageTone = resolveChurnCardStageTone(activeChurnModel);
  $: governanceVotes = currentDashboard?.votes?.governance || [];
  $: statusUpdates = currentDashboard?.votes?.status_updates || [];
  $: stuckDashboard = currentDashboard?.stuck_transactions || null;
  $: stuckTransactions = stuckDashboard?.transactions || [];
  $: stuckTransactionGroups = groupStuckTransactionsByChain(stuckTransactions);
  $: haltedTransactions = stuckDashboard?.halted_transactions || [];
  $: haltedTransactionGroups = groupStuckTransactionsByChain(haltedTransactions);
  $: hasStuckTransactions = stuckTransactions.length > 0 || Number(stuckDashboard?.count || 0) > 0;
  $: haltedChains = chainStatuses.filter((chain) => chain.trading === 'paused').map((chain) => chain.chain);
  $: statusError = summarizeStatusWarnings(coreError, liveError);
  $: lastUpdated = newestDate(
    currentDashboard?.sources?.network?.as_of,
    currentDashboard?.as_of
  );

  function randomJitterMs(minMs = SSE_HINT_JITTER_MIN_MS, maxMs = SSE_HINT_JITTER_MAX_MS) {
    return minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1));
  }

  function scheduleLiveStatusHintRefresh(delayMs = randomJitterMs()) {
    clearTimeout(liveHintTimer);
    liveHintTimer = setTimeout(() => {
      liveHintTimer = null;
      if (document.visibilityState !== 'hidden') {
        loadLiveStatus({ revalidate: true });
      }
    }, delayMs);
  }

  function scheduleVotesHintRefresh(delayMs = randomJitterMs()) {
    clearTimeout(votesHintTimer);
    votesHintTimer = setTimeout(() => {
      votesHintTimer = null;
      if (document.visibilityState !== 'hidden') {
        loadVotesOverlay({ forceRefresh: true });
      }
    }, delayMs);
  }

  function scheduleInFlightHintRefresh(delayMs = randomJitterMs(60, 220)) {
    if (activeTab !== 'in-flight') return;
    clearTimeout(inFlightHintTimer);
    clearTimeout(inFlightWarmingTimer);
    inFlightHintTimer = setTimeout(() => {
      inFlightHintTimer = null;
      if (document.visibilityState !== 'hidden' && activeTab === 'in-flight') {
        loadInFlight({ silent: Boolean(inFlightData), revalidate: true });
      }
    }, delayMs);
  }

  function scheduleChurnHintRefresh(delayMs = randomJitterMs(80, 260)) {
    if (devPreviewScenario) return;
    clearTimeout(churnHintTimer);
    clearTimeout(churnWarmingTimer);
    churnHintTimer = setTimeout(() => {
      churnHintTimer = null;
      if (document.visibilityState !== 'hidden') {
        loadChurnStatus({ revalidate: true });
      }
    }, delayMs);
  }

  onMount(() => {
    let pendingPreview = false;
    if (import.meta.env.DEV && typeof window !== 'undefined') {
      const previewParam = new URLSearchParams(window.location.search).get('churnPreview');
      if (previewParam && previewParam.trim()) {
        const scenario = previewParam.trim().toLowerCase();
        pendingPreview = true;
        import('./status/churn-preview.js')
          .then(({ getChurnPreviewModel }) => {
            const built = getChurnPreviewModel(scenario);
            if (built) {
              devPreviewScenario = scenario;
              devPreviewModel = built;
              const nowAnchor = Number(built.anchor_time_ms) || Date.now();
              churnHeightAnchorMs = nowAnchor;
              countdownNowMs = nowAnchor;
            } else {
              loadChurnStatus({ revalidate: true });
            }
          })
          .catch(() => {
            loadChurnStatus({ revalidate: true });
          });
      }
    }

    liveSubscription = subscribeLiveStream({
      models: ['status-live:v1', 'node-votes-summary:v1', 'status-in-flight:v1', 'status-churn:v1'],
      onStateChange: (state) => {
        streamStatus = state?.status || 'closed';
      },
      onHead: (head) => {
        if (!head || Number(head.height) <= Number(latestHead?.height || 0)) return;
        latestHead = head;
        countdownNowMs = Date.now();
        // In pre-deploy dev fallback mode (when backend /status-in-flight returns 404),
        // drive every-block queue refreshes directly from the live block-head stream.
        if (
          activeTab === 'in-flight'
          && inFlightSource === 'direct-fallback'
          && document.visibilityState !== 'hidden'
        ) {
          scheduleInFlightHintRefresh(150);
        }
        // In pre-deploy dev fallback mode (when backend /status-churn returns 404),
        // drive per-block churn refreshes while a churn is active or due.
        const headHeight = Number(head.height) || 0;
        const churnDueOrActive = Boolean(
          churnModel?.active
          || churnStatus.isInProgress
          || (churnStatus.nextChurnHeight > 0 && headHeight >= churnStatus.nextChurnHeight && !churnStatus.isPaused)
        );
        if (
          !devPreviewScenario
          && churnSource === 'direct-fallback'
          && churnDueOrActive
          && document.visibilityState !== 'hidden'
        ) {
          scheduleChurnHintRefresh(180);
        }
      },
      onModelReady: (event) => {
        if (event.model === 'status-live:v1') {
          if (event.revision && event.revision === lastStatusLiveRevision) return;
          lastStatusLiveRevision = event.revision;
          scheduleLiveStatusHintRefresh();
        } else if (event.model === 'node-votes-summary:v1') {
          if (event.revision && event.revision === lastVotesRevision) return;
          lastVotesRevision = event.revision;
          scheduleVotesHintRefresh();
        } else if (event.model === 'status-in-flight:v1') {
          if (event.revision && event.revision === lastInFlightRevision) return;
          lastInFlightRevision = event.revision;
          if (activeTab === 'in-flight') {
            scheduleInFlightHintRefresh();
          }
        } else if (event.model === 'status-churn:v1') {
          if (event.revision && event.revision === lastChurnRevision) return;
          lastChurnRevision = event.revision;
          scheduleChurnHintRefresh();
        }
      },
      onReset: (reset) => {
        clearTimeout(resetResyncTimer);
        const maxDelay = Math.max(SSE_HINT_JITTER_MAX_MS, Number(reset?.resync_jitter_ms) || 500);
        const delay = randomJitterMs(SSE_HINT_JITTER_MIN_MS, Math.min(maxDelay, 1_500));
        resetResyncTimer = setTimeout(() => {
          resetResyncTimer = null;
          if (document.visibilityState === 'hidden') return;
          loadLiveStatus({ revalidate: true });
          loadVotesOverlay({ forceRefresh: true });
          if (!devPreviewScenario) {
            loadChurnStatus({ revalidate: true });
          }
          if (activeTab === 'in-flight') {
            loadInFlight({ silent: Boolean(inFlightData), revalidate: true });
          }
        }, delay);
      }
    });
    loadStatus();
    loadLiveStatus({ revalidate: true });
    if (!pendingPreview) {
      loadChurnStatus({ revalidate: true });
    }
    refreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible') loadStatus({ silent: true });
    }, DASHBOARD_REFRESH_INTERVAL_MS);
    liveRefreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible') loadLiveStatus({ revalidate: true });
    }, LIVE_REFRESH_INTERVAL_MS);
    churnRefreshTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || devPreviewScenario) return;
      if (churnSource === 'backend' || churnModel?.active || churnStatus.isInProgress) {
        loadChurnStatus({ revalidate: true });
      }
    }, CHURN_KEEPALIVE_INTERVAL_MS);
    countdownTimer = setInterval(() => {
      countdownNowMs = Date.now();
    }, 1_000);
    visibilityHandler = () => {
      if (document.visibilityState !== 'visible') return;
      loadLiveStatus({ revalidate: true });
      if (!devPreviewScenario) {
        loadChurnStatus({ revalidate: true });
      }
      if (activeTab === 'in-flight') {
        loadInFlight({ silent: true });
      }
      const dashboardAgeMs = Date.now() - Date.parse(dashboard?.as_of || '');
      if (!Number.isFinite(dashboardAgeMs) || dashboardAgeMs >= DASHBOARD_REFRESH_INTERVAL_MS) {
        loadStatus({ silent: true });
      }
    };
    document.addEventListener('visibilitychange', visibilityHandler);
    window.addEventListener('focus', visibilityHandler);
  });

  onDestroy(() => {
    clearInterval(refreshTimer);
    clearInterval(liveRefreshTimer);
    clearInterval(churnRefreshTimer);
    clearInterval(inFlightRefreshTimer);
    clearInterval(countdownTimer);
    clearTimeout(liveHintTimer);
    clearTimeout(votesHintTimer);
    clearTimeout(churnHintTimer);
    clearTimeout(churnWarmingTimer);
    clearTimeout(inFlightHintTimer);
    clearTimeout(inFlightWarmingTimer);
    clearTimeout(resetResyncTimer);
    liveSubscription?.close();
    document.removeEventListener('visibilitychange', visibilityHandler);
    window.removeEventListener('focus', visibilityHandler);
  });

  function newestDate(...values) {
    const timestamps = values
      .map((value) => Date.parse(String(value || '')))
      .filter(Number.isFinite);
    return timestamps.length ? new Date(Math.max(...timestamps)) : null;
  }

  async function loadStatus(options = {}) {
    if (statusRequestInFlight) return;
    statusRequestInFlight = true;
    if (!options.silent) {
      loading = chainStatuses.length === 0;
    }

    coreError = '';
    votesError = '';
    churnError = '';
    stuckError = '';

    try {
      const nextDashboard = await fetchStatusDashboard({ forceRefresh: Boolean(options.revalidate) });
      dashboard = nextDashboard;
      if (import.meta.env.DEV && !nextDashboard?.network?.scheduled_upgrade && !devUpgradeProposals) {
        try {
          const res = await fetch('/__dev/nodes-bond-programs');
          if (res.ok) {
            const devData = await res.json();
            if (Array.isArray(devData?.upgrade_proposals)) {
              devUpgradeProposals = devData.upgrade_proposals;
            }
          }
        } catch {
          // Optional dev-only hydration before backend deploy.
        }
      }
      const warnings = Array.isArray(nextDashboard?.warnings) ? nextDashboard.warnings : [];
      coreError = nextDashboard?.partial || nextDashboard?.stale ? warnings.join('; ') : '';
      votesError = nextDashboard?.votes ? '' : 'Vote and Mimir history is unavailable.';
      churnError = nextDashboard?.churn ? '' : 'Churn history is unavailable.';
      stuckError = nextDashboard?.stuck_transactions?.partial
        ? `${nextDashboard.stuck_transactions.failed_lookups || 0} transaction lookups failed; this scan may be incomplete.`
        : '';
    } catch (loadError) {
      coreError = loadError?.message || 'Cached network status is unavailable.';
      votesError = 'Vote and Mimir history is unavailable.';
      stuckError = 'Stuck transaction history is unavailable.';
    } finally {
      statusRequestInFlight = false;
      loading = false;
    }
  }

  async function loadLiveStatus(options = {}) {
    if (liveRequestInFlight) {
      liveRefreshQueued = true;
      return;
    }
    liveRequestInFlight = true;
    const generation = ++liveRequestGeneration;
    try {
      const nextLiveStatus = await fetchStatusLive({ revalidate: Boolean(options.revalidate) });
      if (generation !== liveRequestGeneration) return;
      liveStatus = nextLiveStatus;
      const warnings = Array.isArray(nextLiveStatus?.warnings) ? nextLiveStatus.warnings : [];
      liveError = nextLiveStatus?.partial || nextLiveStatus?.stale ? warnings.join('; ') : '';
    } catch (loadError) {
      if (generation !== liveRequestGeneration) return;
      liveError = loadError?.message || 'Live network status is unavailable.';
    } finally {
      liveRequestInFlight = false;
      if (liveRefreshQueued) {
        liveRefreshQueued = false;
        loadLiveStatus({ revalidate: true });
      }
    }
  }

  async function loadVotesOverlay(options = {}) {
    if (votesRequestInFlight) {
      votesRefreshQueued = true;
      return;
    }
    votesRequestInFlight = true;
    const generation = ++votesRequestGeneration;
    try {
      const nextVotes = await fetchNodeVotesDashboard({ forceRefresh: Boolean(options.forceRefresh) });
      if (generation !== votesRequestGeneration) return;
      if (Array.isArray(nextVotes?.by_vote)) {
        liveVotesDashboard = nextVotes;
        votesError = '';
      }
    } catch {
      // Keep the last authoritative dashboard votes section intact on transient refresh errors.
    } finally {
      votesRequestInFlight = false;
      if (votesRefreshQueued) {
        votesRefreshQueued = false;
        loadVotesOverlay({ forceRefresh: true });
      }
    }
  }

  function selectTab(nextTab) {
    // The sticky switcher stays accessible even several screens down a list.
    if (window.matchMedia('(max-width: 1024px)').matches) {
      tick().then(() => tabPanel?.scrollIntoView({ block: 'start' }));
    }
    if (activeTab === nextTab) return;
    activeTab = nextTab;
    clearInterval(inFlightRefreshTimer);
    clearTimeout(inFlightHintTimer);
    clearTimeout(inFlightWarmingTimer);
    inFlightRefreshTimer = null;
    inFlightRefreshQueued = false;
    if (nextTab !== 'in-flight') {
      inFlightRequestGeneration += 1;
      return;
    }
    loadInFlight({ silent: Boolean(inFlightData), revalidate: true });
    // Safety-net resync + viewer watch keepalive if SSE drops or blocks pause.
    inFlightRefreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && activeTab === 'in-flight') {
        loadInFlight({ silent: true, revalidate: true });
      }
    }, IN_FLIGHT_FALLBACK_INTERVAL_MS);
  }

  async function loadInFlight(options = {}) {
    if (activeTab !== 'in-flight') return;
    if (!options.forceRefresh && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }
    if (inFlightRequestInFlight) {
      inFlightRefreshQueued = true;
      return;
    }
    inFlightRequestInFlight = true;
    const generation = ++inFlightRequestGeneration;
    clearTimeout(inFlightWarmingTimer);
    if (!options.silent && !inFlightData) {
      inFlightLoading = true;
    } else {
      inFlightRefreshing = true;
    }

    try {
      const result = await fetchStatusInFlight({
        forceRefresh: Boolean(options.forceRefresh),
        revalidate: Boolean(options.revalidate)
      });
      if (generation !== inFlightRequestGeneration) return;
      inFlightData = result.raw;
      inFlightWarnings = result.warnings || [];
      inFlightFetchedAtMs = result.fetchedAtMs || Date.now();
      inFlightSnapshotHeight = Number(result.height) || 0;
      inFlightSource = result.source || 'backend';
      inFlightError = '';
      if (thorchainHeight > 0 || inFlightSnapshotHeight > 0) {
        inFlightHeightAnchorMs = Date.now();
      }
    } catch (loadError) {
      if (generation !== inFlightRequestGeneration) return;
      if (loadError?.warming && !inFlightData) {
        inFlightSource = 'backend';
        inFlightError = '';
        inFlightWarmingTimer = setTimeout(() => {
          inFlightWarmingTimer = null;
          if (activeTab === 'in-flight' && document.visibilityState !== 'hidden') {
            loadInFlight({ silent: false, revalidate: true });
          }
        }, IN_FLIGHT_WARMING_RETRY_MS);
      } else {
        inFlightError = loadError?.message || 'In-flight THORNode queues are unavailable.';
      }
    } finally {
      inFlightRequestInFlight = false;
      inFlightLoading = Boolean(!inFlightData && inFlightWarmingTimer);
      inFlightRefreshing = false;
      if (inFlightRefreshQueued && activeTab === 'in-flight' && document.visibilityState !== 'hidden') {
        inFlightRefreshQueued = false;
        loadInFlight({ silent: Boolean(inFlightData), revalidate: true });
      } else {
        inFlightRefreshQueued = false;
      }
    }
  }

  async function loadChurnStatus(options = {}) {
    if (devPreviewScenario) return;
    if (churnRequestInFlight) {
      churnRefreshQueued = true;
      return;
    }
    churnRequestInFlight = true;
    const generation = ++churnRequestGeneration;
    clearTimeout(churnWarmingTimer);
    try {
      const result = await fetchStatusChurn({
        forceRefresh: Boolean(options.forceRefresh),
        revalidate: Boolean(options.revalidate),
        currentHeight: thorchainHeight || Number(latestHead?.height) || 0,
        secondsPerBlock: Number(churnStatus?.secondsPerBlock) || 0,
        previousModel: churnModel
      });
      if (generation !== churnRequestGeneration) return;
      churnModel = result.model;
      churnSource = result.source || 'backend';
      if (Number(result.model?.height) > 0) {
        lastChurnModelHeight = Number(result.model.height);
        churnHeightAnchorMs = Number(result.model?.anchor_time_ms) || result.fetchedAtMs || Date.now();
      }
    } catch (loadError) {
      if (generation !== churnRequestGeneration) return;
      if (loadError?.warming) {
        churnSource = 'backend';
        churnWarmingTimer = setTimeout(() => {
          churnWarmingTimer = null;
          if (document.visibilityState !== 'hidden' && !devPreviewScenario) {
            loadChurnStatus({ revalidate: true });
          }
        }, CHURN_WARMING_RETRY_MS);
      }
      // Keep the last authoritative churn state intact on transient refresh errors.
    } finally {
      churnRequestInFlight = false;
      if (churnRefreshQueued && !devPreviewScenario) {
        churnRefreshQueued = false;
        loadChurnStatus({ revalidate: true });
      }
    }
  }

  async function refreshStatus() {
    if (refreshing) return;
    refreshing = true;
    try {
      const jobs = [
        loadStatus({ revalidate: true }),
        loadLiveStatus({ revalidate: true })
      ];
      if (!devPreviewScenario) {
        jobs.push(loadChurnStatus({ forceRefresh: true, revalidate: true }));
      }
      if (activeTab === 'in-flight') {
        jobs.push(loadInFlight({ forceRefresh: true, silent: true }));
      }
      await Promise.all(jobs);
    } finally {
      refreshing = false;
    }
  }

  function formatChurnCardStageTag(model) {
    if (!model?.active) return '';
    if (model.stage === 'KEYGEN' && model.keygen) {
      return `KEYGEN · ${model.keygen.completed_vaults}/${model.keygen.expected_vaults} VAULTS`;
    }
    if (model.stage === 'MIGRATING' && model.migration) {
      if (model.substage === 'MIGRATING_CONFIRMING') return 'MIGRATING · CONFIRMING';
      if (model.substage === 'MIGRATING_PAUSED') return 'MIGRATING · PAUSED';
      if (model.substage === 'MIGRATING_GAS_HOLD') {
        return `R${model.migration.current_round} · GAS HOLD`;
      }
      return `MIGRATING · R${model.migration.current_round}`;
    }
    return String(model.stage || '');
  }

  function resolveChurnCardStageTone(model) {
    if (!model?.active) return 'ok';
    if (
      model.substage === 'KEYGEN_BLAMED'
      || model.substage === 'MIGRATING_PAUSED'
      || (model.stage === 'MIGRATING' && model.migration?.chains?.some((c) => c.signing_halted))
    ) {
      return 'err';
    }
    if (
      model.substage === 'KEYGEN_RETRYING'
      || model.substage === 'MIGRATING_GAS_HOLD'
      || model.substage === 'MIGRATING_DUST_CLEANUP'
      || model.keygen?.chain_mismatch_warning
    ) {
      return 'warn';
    }
    return 'ok';
  }

  function formatDateTime(value) {
    return formatLocalDateTime(value, { year: undefined });
  }

  function formatAge(value) {
    const time = new Date(value || '').getTime();
    if (!Number.isFinite(time)) return '-';
    const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
    if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }

  function formatDurationSeconds(value) {
    if (value === null || value === undefined || value === '') return '-';
    const parsedSeconds = Number(value);
    if (!Number.isFinite(parsedSeconds)) return '-';
    const totalSeconds = Math.max(0, Math.floor(parsedSeconds));
    const days = Math.floor(totalSeconds / 86_400);
    const hours = Math.floor((totalSeconds % 86_400) / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }

  function stateLabel(state) {
    if (state === 'enabled') return 'ENABLED';
    if (state === 'partial') return 'PARTIAL';
    return 'PAUSED';
  }

  function formatAverageBlockLag(chain) {
    const value = Number(chain?.avgBlocksBehindTip);
    return chain?.avgBlocksBehindTip === null || !Number.isFinite(value)
      ? '-'
      : blockLagNumber.format(value);
  }

  function blockLagTitle(chain) {
    if (!chain?.reportingValidators) return 'No active validator scanner reports available';
    return `Mean Bifrost scanner lag across ${number.format(chain.reportingValidators)} active validators; highest reported chain height ${number.format(chain.tipHeight)}`;
  }

  function formatElapsed(value) {
    const time = Number(value);
    if (!Number.isFinite(time) || time <= 0) return '-';
    const totalMinutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${Math.max(1, minutes)}m`;
  }

  function txUrl(txId) {
    return `https://thorchain.net/tx/${encodeURIComponent(txId)}`;
  }

  function shortValue(value, start = 8, end = 6) {
    const text = String(value || '');
    if (text.length <= start + end + 1) return text || '-';
    return `${text.slice(0, start)}…${text.slice(-end)}`;
  }

  function formatBaseAmount(value) {
    try {
      const amount = BigInt(String(value || '0'));
      const whole = amount / 100_000_000n;
      const fraction = String(amount % 100_000_000n).padStart(8, '0').replace(/0+$/, '');
      return `${number.format(Number(whole))}${fraction ? `.${fraction}` : ''}`;
    } catch {
      return '-';
    }
  }

  function formatOutstanding(row) {
    const formatted = formatBaseAmount(row?.amount);
    return formatted === '0'
      ? `Pending ${row?.asset_ticker || row?.chain || 'output'}`
      : `${formatted} ${row?.asset_ticker || ''}`.trim();
  }

  function formatBundleStages(bundle) {
    const labels = Array.isArray(bundle?.stageLabels) ? bundle.stageLabels : [];
    if (labels.length === 0) return 'Unknown stage';
    const visible = labels.slice(0, 2).join(' · ');
    return labels.length > 2 ? `${visible} +${labels.length - 2}` : visible;
  }

  function formatBlockDuration(value) {
    const totalMinutes = Math.max(0, Math.floor((Number(value) * 6) / 60));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${Math.max(1, minutes)}m`;
  }
</script>

<svelte:head>
  <meta name="description" content="Live THORChain network, chain, stuck transaction, governance, and Mimir status." />
</svelte:head>

<div class="status-dashboard">
  <section class="terminal-header">
    <div class="command-line">
      <span class="prompt">$</span>
      <span>network-status --mainnet --live</span>
      <span class="status-pill {displayNetworkTone}">
        <span class="dot"></span>{displayNetworkLabel}
      </span>
    </div>
    <div class="title-row">
      <div>
        <h1>THORCHAIN STATUS<span class="cursor">_</span></h1>
        <p>One live view of chain availability, network changes, and governance activity.</p>
      </div>
      <button class="bracket-button" on:click={refreshStatus} disabled={refreshing}>
        <span class="shortcut"><span>[</span>R<span>]</span></span> {refreshing ? 'refreshing' : 'refresh'}
      </button>
    </div>
  </section>

  {#if consensusStalled}
    <div class="alert err stall-alert" role="alert" aria-live="assertive">
      <span>ERR</span>
      <div>
        <strong>Block production is stalled.</strong>
        <p>
          No THORChain block has committed for {formatDurationSeconds(networkConsensus.block_age_seconds)}.
          Height {number.format(thorchainHeight)} has not advanced; last commit: {formatDateTime(networkConsensus.last_block_at)}.
        </p>
        <p>Validators may still be signing consensus votes, but no proposed block is reaching commit quorum. On-chain actions cannot progress until consensus resumes.</p>
        <p>Mimir and configured chain lanes below can still show ENABLED. “Outbound Signing” reports TSS/config state, not block-finalization health.</p>
      </div>
    </div>
  {/if}

  {#if statusError}
    <div class="alert err"><span>ERR</span>{statusError}</div>
  {/if}

  {#if loading}
    <div class="loading-panel"><span>▓░░░░</span> Reading live network state...</div>
  {:else if chainStatuses.length > 0}
    <div class="overview-grid">
      <section class="network-callout {displayNetworkTone}">
        <div class="network-state">
          <span class="state-dot"></span>
          <div>
            <small>NETWORK STATE</small>
            <strong>{displayNetworkLabel}</strong>
          </div>
        </div>
        <div class="network-notes" class:normal={!consensusStalled && !dataDelayed}>
          {#if consensusStalled}
            <p><strong>No new block commits are being finalized.</strong> Network height remains at {number.format(thorchainHeight)}.</p>
            <p>Configured lane state remains visible below for incident context; it does not mean transactions can execute.</p>
          {:else if dataDelayed}
            <p><strong>Live network state could not be verified.</strong></p>
            <p>Last available chain settings are shown below. Delayed data does not establish a network stall.</p>
          {:else}
            {#if haltedChains.length}
              <p class="mobile-notes">Trading paused on <span>{haltedChains.join(', ')}</span>.</p>
            {/if}
            <p class="mobile-notes">Signing configured on <strong>{networkSummary.signingEnabled}/{networkSummary.total}</strong> chains.</p>
            <p>
              Trading is available on <strong>{networkSummary.tradingEnabled} of {networkSummary.total}</strong> connected chains.
              {#if haltedChains.length}Paused: <span>{haltedChains.join(', ')}</span>.{/if}
            </p>
            <p>
              LP actions are available on <strong>{networkSummary.lpEnabled} of {networkSummary.total}</strong> chains;
              outbound signing configured on <strong>{networkSummary.signingEnabled} of {networkSummary.total}</strong>.
              {#if networkSummary.lpPartial}Partial LP availability: <span>{networkSummary.lpPartial}</span>.{/if}
            </p>
          {/if}
        </div>
        <a class="text-link" href="https://thorchain.net/network" target="_blank" rel="noopener noreferrer">
          Full network <span>↗</span>
        </a>
      </section>

      <section
        class="churn-card"
        class:churning={isChurnCardActive}
        class:paused={churnStatus.isPaused}
        class:stalled={consensusStalled}
        aria-label="Validator churn status"
      >
        <button class="churn-toggle" aria-expanded={churnExpanded} aria-controls="churn-details"
          on:click={() => churnExpanded = !churnExpanded}>
          <span>Validator churn</span>
          <strong>{!churnExpanded && churnDisplayState === 'ACTIVE' && churnCountdown !== '-' ? churnCountdown : churnDisplayState}</strong>
          <span aria-hidden="true">{churnExpanded ? '▴' : '▾'}</span>
        </button>
        <div id="churn-details" class="churn-details" class:open={churnExpanded}>
          <div class="churn-main">
            <div class="churn-head">
              <span class="churn-dot"></span>
              <div>
                <small>VALIDATOR CHURN</small>
                <strong>{churnDisplayState}</strong>
                {#if churnCardStageTag}
                  <span class="churn-stage-tag {churnCardStageTone}">{churnCardStageTag}</span>
                {/if}
                {#if churnStatus.pausedBySigningHalt && !churnStatus.haltChurning}
                  <span class="churn-mimir">[PAUSECHURNONSIGNINGHALT={churnStatus.pauseChurnOnSigningHalt}]</span>
                  {#if churnSigningHaltBadge}
                    <span class="churn-mimir">{churnSigningHaltBadge}</span>
                  {/if}
                {:else}
                  <span class="churn-mimir">[HALTCHURNING={churnStatus.mimirValue}]</span>
                  {#if churnStatus.pausedBySigningHalt && churnSigningHaltBadge}
                    <span class="churn-mimir">[PAUSECHURNONSIGNINGHALT={churnStatus.pauseChurnOnSigningHalt} · {churnSigningHaltBadge.slice(1, -1)}]</span>
                  {/if}
                {/if}
              </div>
            </div>
            <div class="churn-meta">
              <span>Next churn</span>
              <strong class="churn-countdown" aria-live="off">{churnCountdown}</strong>
              <small>
                {#if churnStatus.nextChurnHeight > 0}
                  block {number.format(churnStatus.nextChurnHeight)}
                  {#if churnStatus.nextChurnSource === 'computed'} · estimated{/if}
                {:else}
                  target unavailable
                {/if}
              </small>
              {#if churnDisplayState === 'CHURNING' && !isChurnTrackerActive}
                <a class="churn-link" href="https://churn.thorchain.org/" target="_blank" rel="noopener noreferrer">
                  Track churn <span>↗</span>
                </a>
              {/if}
            </div>
          </div>
          <small class="churn-last">
            last {formatElapsed(churnStatus.lastChurnTimestampMs)} ago · block {number.format(churnStatus.lastChurnHeight)}
            {#if churnStatus.estimated || churnError} · estimated{/if}
          </small>
        </div>
      </section>
    </div>

    <section class="metric-grid" aria-label="Network summary">
      <div class="metric">
        <span class="metric-index">01</span>
        <span class="metric-label">THORChain Block</span>
        <strong>{number.format(thorchainHeight)}</strong>
        {#if consensusStalled}
          <small>no new block for {formatDurationSeconds(networkConsensus.block_age_seconds)}</small>
        {:else if networkConsensus.block_age_seconds !== null && networkConsensus.block_age_seconds !== undefined}
          <small><span class="block-prefix">last block</span> {formatDurationSeconds(networkConsensus.block_age_seconds)} ago</small>
        {:else if networkConsensus.last_block_at}
          <small><span class="block-prefix">last block</span> {formatAge(networkConsensus.last_block_at)}</small>
        {:else}
          <small>live height</small>
        {/if}
      </div>
      <div class="metric">
        <span class="metric-index">02</span>
        <span class="metric-label">Active Nodes</span>
        <div class="metric-split">
          <div class="metric-main">
            <strong>{number.format(activeNodeCount)}</strong>
            <small>version {networkVersion}</small>
          </div>
          {#if scheduledUpgrade}
            <div
              class="metric-upgrade"
              title="{scheduledUpgrade.display_version} scheduled at block #{number.format(scheduledUpgrade.height)} ({number.format(scheduledUpgrade.blocks_remaining)} blks · ~{(scheduledUpgrade.seconds_per_block || 6).toFixed(2)}s/blk · {scheduledUpgrade.approved_percent.toFixed(1)}% approved, {scheduledUpgrade.approver_count}/{activeNodeCount} nodes · ETA {formatDateTime(scheduledUpgrade.eta_ms)})"
            >
              <div class="upgrade-line">
                <span class="upgrade-dot"></span>
                <span class="upgrade-ver">{scheduledUpgrade.display_version}</span>
                <span class="upgrade-height">#{number.format(scheduledUpgrade.height)}</span>
              </div>
              <div class="upgrade-timer">{upgradeCountdown}</div>
            </div>
          {/if}
        </div>
      </div>
      <div class="metric">
        <span class="metric-index">03</span>
        <span class="metric-label">Trading</span>
        <strong>{networkSummary.tradingEnabled}/{networkSummary.total}</strong>
        <small>chains available</small>
      </div>
      <div class="metric">
        <span class="metric-index">04</span>
        <span class="metric-label">LP Actions</span>
        <strong>{networkSummary.lpEnabled}/{networkSummary.total}</strong>
        <small>
          <span class:hide-mobile={networkSummary.lpPartial > 0}>chains available</span>
          {#if networkSummary.lpPartial}<span class="partial-count">{networkSummary.lpPartial} partial</span>{/if}
        </small>
      </div>
    </section>

    <div class="tab-bar" role="tablist" aria-label="Network status views">
      <button
        type="button"
        role="tab"
        id="status-tab-overview"
        aria-selected={activeTab === 'overview'}
        aria-controls="status-panel-overview"
        class="tab-btn"
        class:tab-active={activeTab === 'overview'}
        on:click={() => selectTab('overview')}
      >Overview</button>
      <button
        type="button"
        role="tab"
        id="status-tab-in-flight"
        aria-selected={activeTab === 'in-flight'}
        aria-controls="status-panel-in-flight"
        class="tab-btn"
        class:tab-active={activeTab === 'in-flight'}
        on:click={() => selectTab('in-flight')}
      >In-flight</button>
    </div>

    <div
      bind:this={tabPanel}
      role="tabpanel"
      id="status-panel-{activeTab}"
      aria-labelledby="status-tab-{activeTab}"
      class:in-flight-panel={activeTab === 'in-flight'}
    >
    {#if activeTab === 'overview'}
    {#if activeChurnModel?.active}
      <ChurnTrackerPanel
        model={activeChurnModel}
        {countdownNowMs}
        heightAnchorMs={churnHeightAnchorMs}
        {consensusStalled}
        previewScenario={devPreviewScenario}
        source={churnSource}
      />
    {/if}

    <section class="block chain-block">
      <div class="block-title">
        <div class="block-title-main">
          <h2>
            <button
              type="button"
              class="chain-toggle"
              aria-expanded={isChainsExpanded}
              aria-controls="chain-availability-body"
              on:click={toggleChainsExpanded}
              title={isChainsExpanded
                ? (allChainsPaused || chainView.pausedCount === 0
                  ? 'Collapse chain availability'
                  : 'Show only paused chains')
                : `Show all ${chainView.totalCount} chains`}
            >
              <span class="marker">▌</span>
              <span class="caret" aria-hidden="true">{isChainsExpanded ? '▾' : '▸'}</span>
              <span>Chain Availability</span>
            </button>
          </h2>
          {#if chainView.totalCount > 0}
            <span class="chain-count-pill" class:warn={chainView.pausedCount > 0} class:ok={chainView.pausedCount === 0}>
              {#if chainView.pausedCount > 0}
                {chainView.pausedCount} PAUSED
              {:else}
                ALL {chainView.totalCount} ENABLED
              {/if}
            </span>
          {/if}
        </div>
        <div class="block-title-actions">
          {#if chainView.totalCount > 0}
            <button
              type="button"
              class="chain-expand-btn"
              aria-expanded={isChainsExpanded}
              aria-controls="chain-availability-body"
              on:click={toggleChainsExpanded}
            >
              {#if isChainsExpanded}
                <span>[-]</span> {allChainsPaused || chainView.pausedCount === 0 ? 'collapse' : 'paused only'}
              {:else}
                <span>[+]</span> show all {chainView.totalCount}
              {/if}
            </button>
          {/if}
          <a href="https://thorchain.net/network" target="_blank" rel="noopener noreferrer">[DETAILS ↗]</a>
        </div>
      </div>
      <div id="chain-availability-body">
        {#if visibleChainStatuses.length === 0 && chainView.totalCount > 0}
          <div class="chain-collapsed-summary" class:warn={allChainsPaused}>
            {#if allChainsPaused}
              <span>!</span>{chainView.pausedCount} of {chainView.totalCount} chains paused — expand to view chain table.
            {:else}
              <span>✓</span>All {chainView.totalCount} chains operational (no trading, outbound signing, or chain LP pauses).
            {/if}
          </div>
        {:else}
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Chain</th>
                  <th>Trading</th>
                  <th>LP Actions</th>
                  <th>Outbound Signing</th>
                  <th>Last Observed</th>
                  <th title="Mean Bifrost scanner lag across active validators for each chain">Avg Blocks Behind Tip</th>
                </tr>
              </thead>
              <tbody>
                {#each visibleChainStatuses as chain (chain.chain)}
                  <tr class:degraded={chain.degraded}>
                    <td class="chain-cell"><span>{chain.chain.slice(0, 2)}</span><strong>{chain.chain}</strong></td>
                    <td data-label="Trading"><span class="state {chain.trading}"><i></i>{stateLabel(chain.trading)}</span></td>
                    <td data-label="LP actions"><span class="state {chain.lpActions}"><i></i>{stateLabel(chain.lpActions)}</span></td>
                    <td data-label="Signing"><span class="state {chain.signing}"><i></i>{stateLabel(chain.signing)}</span></td>
                    <td class="height" data-label="Observed">{number.format(chain.lastObservedIn)}</td>
                    <td class="lag" data-label="Avg lag (blocks)" title={blockLagTitle(chain)}>{formatAverageBlockLag(chain)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    </section>

    <BlockProductionChart history={currentDashboard?.block_production} />

    <section class="block stuck-block" class:has-stuck={hasStuckTransactions} aria-labelledby="stuck-transactions-title">
      <div class="block-title">
        <h2 id="stuck-transactions-title"><span>▌</span> Stuck Transactions</h2>
        {#if stuckDashboard}
          <span class="stuck-count">{stuckDashboard.count || 0} ACTIVE</span>
        {/if}
      </div>
      <p class="stuck-criteria">
        Finalized user payments past their protocol window with no matching outbound.
        Expected limit, streaming, security-delay, and halt waits are excluded.
      </p>
      {#if stuckError && !stuckDashboard}
        <div class="inline-alert"><span>WRN</span>{stuckError}</div>
      {:else}
        {#if stuckError || stuckDashboard?.warning || stuckDashboard?.partial}
          <div class="inline-alert">
            <span>WRN</span>
            {stuckError || stuckDashboard?.warning || `${stuckDashboard?.failed_lookups || 0} transaction lookups failed; this scan may be incomplete.`}
          </div>
        {/if}
        {#if stuckTransactionGroups.length === 0}
          <div class="empty-state clean-state"><span>✓</span>No currently detected stuck transactions.</div>
        {:else}
          <div class="stuck-bundles">
            {#each stuckTransactionGroups as bundle (bundle.chain)}
              <details class="stuck-bundle">
                <summary>
                  <span class="stuck-bundle-chain">
                    <i>{bundle.chain.slice(0, 2)}</i>
                    <span><strong>{bundle.chain}</strong><small>chain</small></span>
                  </span>
                  <span class="stuck-bundle-metric">
                    <strong>{number.format(bundle.count)} STUCK</strong>
                    <small>transaction{bundle.count === 1 ? '' : 's'}</small>
                  </span>
                  <span class="stuck-bundle-metric stuck-bundle-stages" title={bundle.stageLabels.join(', ')}>
                    <strong>{formatBundleStages(bundle)}</strong>
                    <small>affected stages</small>
                  </span>
                  <span class="stuck-bundle-metric">
                    <strong>{formatBlockDuration(bundle.maxOverdueBlocks)}</strong>
                    <small>{number.format(bundle.maxOverdueBlocks)} blocks max</small>
                  </span>
                  <span class="stuck-bundle-action">
                    <span class="when-closed">Open {number.format(bundle.count)} transaction{bundle.count === 1 ? '' : 's'}</span>
                    <span class="when-open">Hide transaction{bundle.count === 1 ? '' : 's'}</span>
                    <i aria-hidden="true"></i>
                  </span>
                </summary>
                <div class="table-wrap stuck-bundle-details">
                  <table class="stuck-table">
                    <thead>
                      <tr>
                        <th>Transaction</th>
                        <th>State</th>
                        <th>Outstanding</th>
                        <th>Destination</th>
                        <th>Overdue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {#each bundle.transactions as transaction (transaction.renderKey)}
                        <tr class="stuck-row">
                          <td>
                            <a class="tx-id" href={txUrl(transaction.tx_id)} target="_blank" rel="noopener noreferrer" title={transaction.tx_id}>
                              {shortValue(transaction.tx_id)} <span>↗</span>
                            </a>
                            {#if transaction.completed_outbounds > 0}
                              <small>{transaction.completed_outbounds} sibling outbound{transaction.completed_outbounds === 1 ? '' : 's'} completed</small>
                            {/if}
                          </td>
                          <td>
                            <span class="stuck-state"><i></i>STUCK</span>
                            <small>{transaction.stage_label}</small>
                          </td>
                          <td>
                            <strong class="outstanding-amount">{formatOutstanding(transaction)}</strong>
                            <small>{transaction.chain}</small>
                          </td>
                          <td>
                            <span class="destination" title={transaction.destination}>{shortValue(transaction.destination, 7, 6)}</span>
                          </td>
                          <td>
                            <strong class="overdue-time">{formatBlockDuration(transaction.overdue_blocks)}</strong>
                            <small>{number.format(transaction.overdue_blocks)} blocks</small>
                          </td>
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
              </details>
            {/each}
          </div>
        {/if}
      {/if}
    </section>

    {#if haltedTransactionGroups.length > 0}
      <section class="block halted-backlog-block" aria-labelledby="halted-backlog-title">
        <div class="block-title">
          <h2 id="halted-backlog-title"><span>▌</span> Past due—explained by active halt</h2>
          <span class="halted-count">
            {number.format(Number(stuckDashboard?.halted_count || haltedTransactions.length))} QUEUED
          </span>
        </div>
        <p class="halted-explanation">
          These payments remain queued, but signing is currently paused. They stay outside the actionable stuck count.
        </p>
        <div class="stuck-bundles halted-bundles">
          {#each haltedTransactionGroups as bundle (bundle.chain)}
            <details class="stuck-bundle halted-bundle">
              <summary>
                <span class="stuck-bundle-chain">
                  <i>{bundle.chain.slice(0, 2)}</i>
                  <span><strong>{bundle.chain}</strong><small>chain</small></span>
                </span>
                <span class="stuck-bundle-metric">
                  <strong>{number.format(bundle.count)} QUEUED</strong>
                  <small>payment{bundle.count === 1 ? '' : 's'}</small>
                </span>
                <span class="stuck-bundle-metric stuck-bundle-stages" title={bundle.stageLabels.join(', ')}>
                  <strong>{formatBundleStages(bundle)}</strong>
                  <small>affected stages</small>
                </span>
                <span class="stuck-bundle-metric">
                  <strong>{formatBlockDuration(bundle.maxOverdueBlocks)}</strong>
                  <small>{number.format(bundle.maxOverdueBlocks)} blocks past due</small>
                </span>
                <span class="stuck-bundle-action">
                  <span class="when-closed">Open {number.format(bundle.count)} payment{bundle.count === 1 ? '' : 's'}</span>
                  <span class="when-open">Hide payment{bundle.count === 1 ? '' : 's'}</span>
                  <i aria-hidden="true"></i>
                </span>
              </summary>
              <div class="table-wrap stuck-bundle-details">
                <table class="stuck-table halted-table">
                  <thead>
                    <tr>
                      <th>Transaction</th>
                      <th>State</th>
                      <th>Outstanding</th>
                      <th>Destination</th>
                      <th>Past Due</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each bundle.transactions as transaction (transaction.renderKey)}
                      <tr class="stuck-row halted-row">
                        <td>
                          <a class="tx-id" href={txUrl(transaction.tx_id)} target="_blank" rel="noopener noreferrer" title={transaction.tx_id}>
                            {shortValue(transaction.tx_id)} <span>↗</span>
                          </a>
                          {#if transaction.completed_outbounds > 0}
                            <small>{transaction.completed_outbounds} sibling outbound{transaction.completed_outbounds === 1 ? '' : 's'} completed</small>
                          {/if}
                        </td>
                        <td>
                          <span class="halted-state"><i></i>PAUSED</span>
                          <small>{transaction.stage_label}</small>
                        </td>
                        <td>
                          <strong class="outstanding-amount">{formatOutstanding(transaction)}</strong>
                          <small>{transaction.chain}</small>
                        </td>
                        <td>
                          <span class="destination" title={transaction.destination}>{shortValue(transaction.destination, 7, 6)}</span>
                        </td>
                        <td>
                          <strong class="overdue-time">{formatBlockDuration(transaction.overdue_blocks)}</strong>
                          <small>{number.format(transaction.overdue_blocks)} blocks</small>
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            </details>
          {/each}
        </div>
      </section>
    {/if}

    <div class="lower-grid">
      <section class="block updates-block">
        <div class="block-title">
          <h2><span>▌</span> Latest Network Changes</h2>
          <a href="/vote-tracker" target="_blank" rel="noopener noreferrer">[ALL VOTES ↗]</a>
        </div>
        {#if votesError}
          <div class="inline-alert"><span>WRN</span>{votesError}</div>
        {:else if statusUpdates.length === 0}
          <div class="empty-state">No effective Mimir changes in this window.</div>
        {:else}
          <ol class="timeline">
            {#each statusUpdates as update, index}
              <li>
                <span class="timeline-index">{String(index + 1).padStart(2, '0')}</span>
                <span class="timeline-node {update.tone}"></span>
                <div class="timeline-content">
                  <div>
                    <strong>{update.description}</strong>
                    <span class="update-key" title={`${update.key}=${update.value}`}>{update.key}={update.value}</span>
                  </div>
                  <small title={formatDateTime(update.blockTime)}>
                    {formatAge(update.blockTime)} · block {number.format(update.height)}
                    {#if update.txId}
                      · <a href={txUrl(update.txId)} target="_blank" rel="noopener noreferrer">tx ↗</a>
                    {/if}
                  </small>
                </div>
              </li>
            {/each}
          </ol>
        {/if}
      </section>

      <section class="block votes-block">
        <div class="block-title">
          <h2><span>▌</span> Latest Governance Votes</h2>
          <a href="/vote-tracker" target="_blank" rel="noopener noreferrer">[EXPLORE ↗]</a>
        </div>
        {#if votesError}
          <div class="inline-alert"><span>WRN</span>{votesError}</div>
        {:else if governanceVotes.length === 0}
          <div class="empty-state">No recent economic Mimir votes.</div>
        {:else}
          <div class="vote-list">
            {#each governanceVotes as vote}
              <div class="vote-row">
                <div class="vote-main">
                  <div>
                    <strong>{vote.key}</strong>
                    <small>leading value <span>{vote.value}</span></small>
                  </div>
                  <span class="vote-state" class:passed={vote.passed}>{vote.passed ? 'PASSED' : 'ACTIVE'}</span>
                </div>
                <div class="vote-progress">
                  <div><i style={`width: ${vote.progress}%`}></i></div>
                  <span>{vote.votes}/{vote.threshold} nodes</span>
                </div>
                <small class="vote-time">Last vote {formatAge(vote.latestVoteAt)} · block {number.format(vote.height)}</small>
              </div>
            {/each}
          </div>
        {/if}
      </section>
    </div>

    <div class="source-line" class:stalled={consensusStalled} class:delayed={dataDelayed}>
      <span><i></i> {freshness.sourceLabel}</span>
      SSE {streamStatus === 'live' ? 'stream' : streamStatus} · THORNode live state 15s · stuck-tx scan 60s
      {#if lastUpdated}<em>snapshot {formatDateTime(lastUpdated)}</em>{/if}
    </div>
    {:else}
        <InFlightTab
          rawData={inFlightData}
          loading={inFlightLoading}
          refreshing={inFlightRefreshing}
          error={inFlightError}
          warnings={inFlightWarnings}
          fetchedAtMs={inFlightFetchedAtMs}
          currentHeight={thorchainHeight}
          snapshotHeight={inFlightSnapshotHeight}
          source={inFlightSource}
          {streamStatus}
          secondsPerBlock={Number(churnStatus?.secondsPerBlock) || 6}
          {countdownNowMs}
          heightAnchorMs={inFlightHeightAnchorMs}
        />
    {/if}
    </div>
  {/if}
</div>

<style>
  :global(body) {
    background: #080808;
  }

  .status-dashboard {
    container-type: inline-size;
    container-name: status-dash;
    width: min(1600px, calc(100% - 40px));
    margin: 0 auto;
    padding: 24px 0 56px;
    color: var(--term-text-body, #e8e8e8);
  }

  .terminal-header {
    margin-bottom: 18px;
    border-bottom: 1px solid #1a1a1a;
  }

  .command-line,
  .title-row,
  .block-title,
  .network-callout,
  .network-state,
  .churn-card,
  .churn-head,
  .vote-main,
  .vote-progress,
  .source-line {
    display: flex;
    align-items: center;
  }

  .command-line {
    min-height: 30px;
    gap: 8px;
    color: var(--term-text-3);
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    border-bottom: 1px solid #111;
  }

  .prompt { color: #00cc66; }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    padding: 2px 7px;
    border: 1px solid #1a1a1a;
    border-radius: 999px;
    color: var(--term-text-2);
    font: 700 11px/1.4 'JetBrains Mono', monospace;
    letter-spacing: .1em;
    text-transform: uppercase;
  }

  .dot,
  .state-dot,
  .state i,
  .source-line i {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #00cc66;
  }

  .status-pill.ok .dot,
  .network-callout.ok .state-dot { animation: pulse-dot 2s infinite; box-shadow: 0 0 6px rgba(0, 204, 102, .4); }
  .status-pill.warn .dot,
  .network-callout.warn .state-dot { background: #d4a017; }
  .status-pill.err .dot,
  .network-callout.err .state-dot { background: #dc3545; }

  .title-row {
    justify-content: space-between;
    gap: 24px;
    padding: 20px 0 18px;
  }

  h1 {
    margin: 0 0 7px;
    color: var(--term-text, #f5f5f5);
    font: 800 30px/1.1 'JetBrains Mono', monospace;
    letter-spacing: .06em;
  }

  .cursor {
    color: #00cc66;
    animation: cursor-blink 1s steps(1) infinite;
  }

  .title-row p {
    margin: 0;
    color: var(--term-text-3);
    font-size: 13px;
  }

  .bracket-button {
    flex: 0 0 auto;
    padding: 6px 11px;
    border: 1px solid #1a1a1a;
    border-radius: 0;
    background: transparent;
    color: var(--term-text-2);
    font: 600 11px/1.4 'JetBrains Mono', monospace;
    text-transform: lowercase;
    cursor: pointer;
  }

  .shortcut span { color: #00cc66; }
  .bracket-button:hover:not(:disabled) { border-color: #00cc66; color: #00cc66; }
  .bracket-button:disabled { cursor: wait; opacity: .5; }

  .alert,
  .inline-alert,
  .loading-panel {
    border: 1px solid #1a1a1a;
    background: #0a0a0a;
    font: 11px/1.5 'JetBrains Mono', monospace;
  }

  .alert,
  .loading-panel { margin-bottom: 16px; padding: 12px 14px; }
  .alert span,
  .inline-alert span { margin-right: 10px; color: var(--term-error); font-weight: 800; }
  .loading-panel span { margin-right: 10px; color: #00cc66; animation: loader 1.2s steps(5) infinite; }

  .stall-alert {
    display: flex;
    align-items: flex-start;
    border-color: rgba(220, 53, 69, .42);
    border-left: 2px solid var(--term-error);
    background: rgba(220, 53, 69, .055);
  }
  .stall-alert > span { flex: 0 0 auto; }
  .stall-alert strong { display: block; color: #f3c3c8; font-size: 13px; letter-spacing: .04em; text-transform: uppercase; }
  .stall-alert p { margin: 4px 0 0; color: var(--term-text-2); }

  .network-callout {
    min-width: 0;
    min-height: 78px;
    overflow: hidden;
    padding: 14px 16px;
    border: 1px solid #1a1a1a;
    border-left: 2px solid #00cc66;
    background: rgba(0, 204, 102, .035);
  }

  .network-callout.warn { border-left-color: #d4a017; background: rgba(212, 160, 23, .035); }
  .network-callout.err { border-left-color: var(--term-error); background: rgba(220, 53, 69, .035); }
  .overview-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 340px;
    gap: 16px;
    margin-bottom: 16px;
  }
  .network-state { flex: 0 0 auto; min-width: 148px; gap: 12px; }
  .network-state small { display: block; margin-bottom: 3px; color: var(--term-text-4); font: 700 11px/1.4 'JetBrains Mono', monospace; letter-spacing: .14em; }
  .network-state strong { color: var(--term-text, #f5f5f5); font: 800 16px/1.2 'JetBrains Mono', monospace; text-transform: uppercase; }

  .network-notes {
    flex: 1 1 0;
    min-width: 0;
    padding: 0 20px;
    border-left: 1px solid #1a1a1a;
  }

  .network-notes p { margin: 2px 0; color: var(--term-text-2); font-size: 13px; line-height: 1.5; }
  .network-notes strong { color: var(--term-text-body); font-family: 'JetBrains Mono', monospace; }
  .network-notes span { color: #d4a017; font-family: 'JetBrains Mono', monospace; }
  .text-link,
  .block-title a {
    color: var(--term-text-3);
    font: 600 11px/1.4 'JetBrains Mono', monospace;
    text-decoration: none;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .text-link:hover,
  .block-title a:hover { color: #00cc66; }

  .churn-card {
    position: relative;
    flex-direction: column;
    align-items: stretch;
    overflow: hidden;
    min-height: 94px;
    gap: 8px;
    padding: 14px 16px;
    border: 1px solid #1a1a1a;
    border-left: 2px solid #00cc66;
    background: rgba(0, 204, 102, .035);
  }
  .churn-card.churning { border-color: rgba(24, 224, 120, .35); border-left-color: var(--term-accent, #18e078); background: rgba(24, 224, 120, .06); }
  .churn-card.paused { border-left-color: #d4a017; background: rgba(212, 160, 23, .035); }
  .churn-card.churning.paused { border-color: rgba(242, 190, 54, .38); border-left-color: var(--term-amber, #f2be36); background: rgba(242, 190, 54, .05); }
  .churn-card.stalled { border-left-color: var(--term-error); background: rgba(220, 53, 69, .035); }
  .churn-details { display: contents; }
  .mobile-notes, .partial-count, .churn-toggle { display: none; }
  .churn-main { display: flex; min-width: 0; align-items: center; gap: 14px; }
  .churn-head { min-width: 118px; gap: 10px; }
  .churn-dot { width: 6px; height: 6px; border-radius: 50%; background: #00cc66; box-shadow: 0 0 6px rgba(0, 204, 102, .4); animation: pulse-dot 2s infinite; }
  .churn-card.paused .churn-dot { background: #d4a017; box-shadow: none; animation: none; }
  .churn-card.stalled .churn-dot { background: var(--term-error); box-shadow: none; animation: none; }
  .churn-card.churning .churn-main { gap: 10px; }
  .churn-card.churning .churn-head { gap: 8px; flex-shrink: 0; }
  .churn-card.churning .churn-meta { padding-left: 10px; }
  .churn-head small,
  .churn-meta > span { display: block; color: var(--term-text-4); font: 700 11px/1.4 'JetBrains Mono', monospace; letter-spacing: .12em; }
  .churn-head strong { display: block; color: var(--term-text, #f5f5f5); font: 800 14px/1.2 'JetBrains Mono', monospace; }
  .churn-meta { flex: 1; min-width: 0; padding-left: 14px; border-left: 1px solid #1a1a1a; }
  .churn-meta strong { display: block; margin: 3px 0 2px; color: var(--term-text-body); font: 700 11px/1.4 'JetBrains Mono', monospace; white-space: nowrap; }
  .churn-meta .churn-countdown { color: var(--term-text-strong, #fff); font-size: 14px; letter-spacing: .02em; }
  .churn-meta small { display: block; color: var(--term-text-4); font: 11px/1.4 'JetBrains Mono', monospace; white-space: normal; overflow-wrap: break-word; }
  .churn-last { display: block; width: 100%; padding-top: 7px; border-top: 1px solid #1a1a1a; color: var(--term-text-5); font: 10px/1.4 'JetBrains Mono', monospace; white-space: normal; overflow-wrap: anywhere; }
  .churn-link { display: inline-block; margin-top: 4px; color: var(--term-text-3); font: 700 10px/1.4 'JetBrains Mono', monospace; letter-spacing: .06em; text-decoration: none; text-transform: uppercase; white-space: nowrap; }
  .churn-link span,
  .churn-link:hover { color: #00cc66; }
  .churn-mimir { display: block; margin-top: 4px; color: var(--term-text-6); font: 9px/1.3 'JetBrains Mono', monospace; white-space: normal; overflow-wrap: anywhere; }
  .churn-stage-tag {
    display: block;
    width: fit-content;
    flex-shrink: 0;
    margin-top: 4px;
    padding: 1px 5px;
    border: 1px solid rgba(24, 224, 120, .4);
    background: rgba(24, 224, 120, .09);
    color: var(--term-accent, #18e078);
    font: 700 10px/1.35 'JetBrains Mono', monospace;
    letter-spacing: .04em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .churn-stage-tag.warn {
    border-color: rgba(242, 190, 54, .45);
    background: rgba(242, 190, 54, .1);
    color: var(--term-amber, #f2be36);
  }
  .churn-stage-tag.err {
    border-color: rgba(255, 107, 120, .45);
    background: rgba(255, 107, 120, .1);
    color: var(--term-error, #ff6b78);
  }

  .metric-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    margin-bottom: 16px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
  }

  .metric {
    position: relative;
    min-height: 110px;
    padding: 16px 18px;
    border-right: 1px solid var(--term-border);
  }
  .metric:last-child { border-right: 0; }
  .metric-index { position: absolute; top: 13px; right: 14px; color: var(--term-accent); font: 600 10px/1.3 'JetBrains Mono', monospace; }
  .metric-label { display: block; color: var(--term-text-3); font: 700 11px/1.4 'JetBrains Mono', monospace; letter-spacing: .12em; text-transform: uppercase; }
  .metric strong { display: block; margin: 20px 0 4px; color: var(--term-text); font: 800 23px/1 'JetBrains Mono', monospace; }
  .metric small { color: var(--term-text-3); font: 11px/1.4 'JetBrains Mono', monospace; }
  .metric-split {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 10px;
    margin-top: 20px;
  }
  .block-prefix { font: inherit; }
  .metric-main {
    min-width: 0;
  }
  .metric-main strong {
    margin: 0 0 4px;
  }
  .metric-main small {
    display: block;
    white-space: nowrap;
  }
  .metric-upgrade {
    padding-left: 10px;
    border-left: 1px solid var(--term-border);
    text-align: right;
    min-width: 0;
    font-family: 'JetBrains Mono', monospace;
    font-variant-numeric: tabular-nums;
    cursor: help;
  }
  .upgrade-line {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    font-size: 10.5px;
    line-height: 1.3;
    white-space: nowrap;
  }
  .upgrade-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--term-accent);
    box-shadow: var(--term-accent-glow);
    flex-shrink: 0;
    animation: pulse-dot 2s infinite;
  }
  .upgrade-ver {
    color: var(--term-accent);
    font-weight: 700;
  }
  .upgrade-height {
    color: var(--term-text-2);
    font-weight: 600;
  }
  .upgrade-timer {
    margin-top: 3px;
    color: var(--term-amber);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .02em;
    white-space: nowrap;
  }

  .tab-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 16px;
  }
  .tab-btn {
    padding: 7px 14px;
    border: 1px solid var(--term-border);
    border-radius: 0;
    background: var(--term-surface);
    color: var(--term-text-3);
    font: 700 11.5px/1.2 'JetBrains Mono', monospace;
    letter-spacing: .08em;
    text-transform: uppercase;
    cursor: pointer;
  }
  .tab-btn:hover {
    color: var(--term-text);
  }
  .tab-btn:focus-visible {
    outline: 1px solid var(--term-accent);
    outline-offset: 2px;
  }
  .tab-btn.tab-active {
    color: var(--term-accent);
    border-color: var(--term-accent);
    background: var(--term-accent-soft);
  }
  .in-flight-panel {
    min-height: 180px;
  }

  .block {
    border: 1px solid #1a1a1a;
    background: #0a0a0a;
  }

  .chain-block { margin-bottom: 16px; }
  .stuck-block { margin-bottom: 16px; border-color: rgba(0, 204, 102, .18); }
  .stuck-block.has-stuck { border-color: #241518; }
  .stuck-block.has-stuck .block-title h2 span { color: var(--term-error); }
  .stuck-count {
    padding: 3px 7px;
    border: 1px solid rgba(0, 204, 102, .28);
    color: #00cc66;
    font: 700 11px/1.3 'JetBrains Mono', monospace;
    letter-spacing: .1em;
  }
  .stuck-block.has-stuck .stuck-count {
    border-color: rgba(220, 53, 69, .28);
    color: var(--term-error);
  }
  .stuck-criteria {
    margin: 0;
    padding: 10px 16px;
    border-bottom: 1px solid #151112;
    color: var(--term-text-4);
    font: 13px/1.55 'JetBrains Mono', monospace;
  }
  .block-title { justify-content: space-between; gap: 12px; min-height: 44px; padding: 0 16px; border-bottom: 1px solid #1a1a1a; }
  .block-title-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .block-title-actions { display: flex; align-items: center; gap: 12px; flex-shrink: 0; }
  .block-title h2 { margin: 0; color: var(--term-text-3); font: 700 12px/1.4 'JetBrains Mono', monospace; letter-spacing: .08em; text-transform: uppercase; }
  .block-title h2 > span { color: #00cc66; }
  .chain-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    cursor: pointer;
  }
  .chain-toggle .marker { color: #00cc66; }
  .chain-toggle .caret { color: var(--term-text-4); font-size: 10px; line-height: 1; }
  .chain-toggle:hover { color: var(--term-text-strong, #fff); }
  .chain-toggle:hover .caret { color: #00cc66; }
  .chain-toggle:focus-visible { outline: 1px solid #00cc66; outline-offset: 3px; }
  .chain-count-pill {
    padding: 2px 7px;
    border: 1px solid #1a1a1a;
    color: var(--term-text-3);
    font: 700 10px/1.3 'JetBrains Mono', monospace;
    letter-spacing: .1em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .chain-count-pill.warn {
    border-color: rgba(212, 160, 23, .38);
    color: #f2be36;
    background: rgba(212, 160, 23, .06);
  }
  .chain-count-pill.ok {
    border-color: rgba(24, 224, 120, .3);
    color: #18e078;
    background: rgba(24, 224, 120, .05);
  }
  .chain-expand-btn {
    padding: 3px 8px;
    border: 1px solid #1a1a1a;
    border-radius: 0;
    background: transparent;
    color: var(--term-text-3);
    font: 600 10.5px/1.35 'JetBrains Mono', monospace;
    letter-spacing: .04em;
    text-transform: lowercase;
    white-space: nowrap;
    cursor: pointer;
  }
  .chain-expand-btn span { color: #00cc66; }
  .chain-expand-btn:hover { border-color: #00cc66; color: #00cc66; }
  .chain-expand-btn:focus-visible { outline: 1px solid #00cc66; outline-offset: 2px; }
  .chain-collapsed-summary {
    padding: 12px 16px;
    color: var(--term-text-3);
    font: 11px/1.5 'JetBrains Mono', monospace;
  }
  .chain-collapsed-summary span { margin-right: 8px; color: #00cc66; font-weight: 800; }
  .chain-collapsed-summary.warn span { color: #f2be36; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-family: 'JetBrains Mono', monospace; }
  .chain-block table { min-width: 820px; }
  th { padding: 10px 14px; color: var(--term-text-4); font-size: 11px; line-height: 1.4; letter-spacing: .12em; text-align: left; text-transform: uppercase; background: #080808; }
  td { padding: 10px 14px; border-top: 1px solid #111; color: var(--term-text-2); font-size: 11px; line-height: 1.4; }
  tbody tr:hover { background: #0d0d0d; }
  tbody tr.degraded .chain-cell strong { color: #d4a017; }
  .chain-cell { display: flex; align-items: center; gap: 10px; }
  .chain-cell > span { display: grid; place-items: center; width: 24px; height: 24px; border: 1px solid #222; color: var(--term-text-3); font-size: 10px; }
  .chain-cell strong { color: var(--term-text-body); font-size: 11px; }
  .state { display: inline-flex; align-items: center; gap: 6px; color: #00cc66; font-size: 11px; font-weight: 700; }
  .state i { width: 5px; height: 5px; }
  .state.paused { color: #d4a017; }
  .state.paused i { background: #d4a017; }
  .state.partial { color: var(--term-text-2); }
  .state.partial i { background: var(--term-text-2); }
  .height { color: var(--term-text-3); }
  .lag { color: var(--term-text-strong, #fff); font-weight: 700; white-space: nowrap; }

  .stuck-bundles { background: #080808; }
  .stuck-bundle { border-top: 1px solid #181112; background: rgba(220, 53, 69, .018); }
  .stuck-bundle:first-child { border-top: 0; }
  .stuck-bundle[open] { background: rgba(220, 53, 69, .03); }
  .stuck-bundle summary {
    display: grid;
    grid-template-columns: minmax(145px, .85fr) 120px minmax(180px, 1.2fr) 125px minmax(185px, auto);
    align-items: center;
    gap: 16px;
    min-height: 64px;
    padding: 10px 14px;
    color: var(--term-text-2);
    cursor: pointer;
    list-style: none;
  }
  .stuck-bundle summary::-webkit-details-marker { display: none; }
  .stuck-bundle summary:hover { background: rgba(220, 53, 69, .045); }
  .stuck-bundle summary:focus-visible { outline: 1px solid var(--term-error); outline-offset: -2px; }
  .stuck-bundle-chain { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .stuck-bundle-chain > i {
    display: grid;
    flex: 0 0 28px;
    place-items: center;
    width: 28px;
    height: 28px;
    border: 1px solid #2a1a1d;
    color: #e0b4b9;
    font: normal 700 10px/1 'JetBrains Mono', monospace;
  }
  .stuck-bundle-chain strong,
  .stuck-bundle-metric strong { display: block; overflow: hidden; color: var(--term-text-body); font: 700 11px/1.4 'JetBrains Mono', monospace; text-overflow: ellipsis; white-space: nowrap; }
  .stuck-bundle-chain small,
  .stuck-bundle-metric small { display: block; margin-top: 3px; color: var(--term-text-5); font: 11px/1.35 'JetBrains Mono', monospace; }
  .stuck-bundle-metric { min-width: 0; }
  .stuck-bundle-metric:nth-child(2) strong,
  .stuck-bundle-metric:nth-child(4) strong { color: #e0b4b9; }
  .stuck-bundle-action { display: flex; align-items: center; justify-content: flex-end; gap: 9px; color: var(--term-text-3); font: 700 11px/1.4 'JetBrains Mono', monospace; white-space: nowrap; }
  .stuck-bundle-action i::before { color: var(--term-error); font-style: normal; content: '[+]'; }
  .stuck-bundle .when-open { display: none; }
  .stuck-bundle[open] .when-closed { display: none; }
  .stuck-bundle[open] .when-open { display: inline; }
  .stuck-bundle[open] .stuck-bundle-action i::before { content: '[-]'; }
  .stuck-bundle-details { border-top: 1px solid #211416; background: #080808; }
  .stuck-table { min-width: 840px; }
  .stuck-row { background: rgba(220, 53, 69, .018); }
  .stuck-row:hover { background: rgba(220, 53, 69, .045); }
  .stuck-row td { border-top-color: #181112; vertical-align: middle; }
  .stuck-row small { display: block; margin-top: 4px; color: var(--term-text-5); font: 11px/1.4 'JetBrains Mono', monospace; }
  .tx-id { color: var(--term-text-body); font: 600 11px/1.4 'JetBrains Mono', monospace; text-decoration: none; }
  .tx-id span { color: var(--term-error); }
  .tx-id:hover { color: #fff; }
  .stuck-state { display: inline-flex; align-items: center; gap: 6px; color: var(--term-error); font: 800 11px/1.3 'JetBrains Mono', monospace; letter-spacing: .08em; }
  .stuck-state i { width: 5px; height: 5px; border-radius: 50%; background: var(--term-error); box-shadow: 0 0 7px rgba(220, 53, 69, .35); }
  .outstanding-amount,
  .overdue-time { color: #e0b4b9; font: 700 11px/1.4 'JetBrains Mono', monospace; white-space: nowrap; }
  .destination { color: var(--term-text-3); font: 11px/1.4 'JetBrains Mono', monospace; }
  .clean-state span { margin-right: 8px; color: #00cc66; }

  .halted-backlog-block {
    margin-bottom: 16px;
    border-color: rgba(212, 160, 23, .32);
    background: rgba(212, 160, 23, .018);
  }
  .halted-backlog-block .block-title { border-bottom-color: rgba(212, 160, 23, .18); }
  .halted-backlog-block .block-title h2 span { color: #d4a017; }
  .halted-count {
    padding: 3px 7px;
    border: 1px solid rgba(212, 160, 23, .34);
    color: #d4a017;
    font: 700 11px/1.3 'JetBrains Mono', monospace;
    letter-spacing: .1em;
  }
  .halted-explanation {
    margin: 0;
    padding: 10px 16px;
    border-bottom: 1px solid rgba(212, 160, 23, .16);
    color: var(--term-text-3);
    font: 13px/1.55 'JetBrains Mono', monospace;
  }
  .halted-bundles { background: #080808; }
  .halted-bundle { border-top-color: rgba(212, 160, 23, .16); background: rgba(212, 160, 23, .018); }
  .halted-bundle[open] { background: rgba(212, 160, 23, .03); }
  .halted-bundle summary:hover { background: rgba(212, 160, 23, .045); }
  .halted-bundle summary:focus-visible { outline-color: #d4a017; }
  .halted-bundle .stuck-bundle-chain > i {
    border-color: rgba(212, 160, 23, .28);
    color: #dfc577;
  }
  .halted-bundle .stuck-bundle-metric:nth-child(2) strong,
  .halted-bundle .stuck-bundle-metric:nth-child(4) strong { color: #dfc577; }
  .halted-bundle .stuck-bundle-action i::before,
  .halted-table .tx-id span { color: #d4a017; }
  .halted-bundle .stuck-bundle-details { border-top-color: rgba(212, 160, 23, .18); }
  .halted-row { background: rgba(212, 160, 23, .018); }
  .halted-row:hover { background: rgba(212, 160, 23, .045); }
  .halted-row td { border-top-color: rgba(212, 160, 23, .14); }
  .halted-state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: #d4a017;
    font: 800 11px/1.3 'JetBrains Mono', monospace;
    letter-spacing: .08em;
  }
  .halted-state i { width: 5px; height: 5px; border-radius: 50%; background: #d4a017; }
  .halted-table .outstanding-amount,
  .halted-table .overdue-time { color: #dfc577; }

  .lower-grid {
    display: grid;
    grid-template-columns: 1.08fr .92fr;
    gap: 16px;
  }

  .timeline { margin: 0; padding: 7px 16px 8px; list-style: none; }
  .timeline li { position: relative; display: grid; grid-template-columns: 24px 14px 1fr; min-height: 67px; padding-top: 11px; }
  .timeline li:not(:last-child)::after { content: ''; position: absolute; top: 27px; bottom: -2px; left: 31px; border-left: 1px dashed #222; }
  .timeline-index { color: var(--term-text-5); font: 10px/1.4 'JetBrains Mono', monospace; }
  .timeline-node { z-index: 1; width: 7px; height: 7px; margin-top: 2px; background: #00cc66; }
  .timeline-node.warn { background: #d4a017; }
  .timeline-content { min-width: 0; }
  .timeline-content > div { display: flex; min-width: 0; justify-content: space-between; gap: 8px; }
  .timeline-content strong { min-width: 0; color: var(--term-text-body); font: 600 11px/1.4 'JetBrains Mono', monospace; overflow-wrap: anywhere; }
  .update-key { display: block; flex: 0 1 50%; max-width: 50%; overflow: hidden; color: var(--term-text-5); font: 11px/1.4 'JetBrains Mono', monospace; text-overflow: ellipsis; white-space: nowrap; }
  .timeline-content small,
  .vote-time { display: block; margin-top: 5px; color: var(--term-text-4); font: 11px/1.4 'JetBrains Mono', monospace; }
  .timeline-content a { color: var(--term-text-3); text-decoration: none; }
  .timeline-content a:hover { color: #00cc66; }

  .vote-list { padding: 0 16px; }
  .vote-row { padding: 13px 0 12px; border-bottom: 1px solid #111; }
  .vote-row:last-child { border-bottom: 0; }
  .vote-main { justify-content: space-between; gap: 12px; }
  .vote-main strong { display: block; max-width: 300px; overflow: hidden; color: var(--term-text-body); font: 600 11px/1.4 'JetBrains Mono', monospace; text-overflow: ellipsis; white-space: nowrap; }
  .vote-main small { color: var(--term-text-4); font: 11px/1.4 'JetBrains Mono', monospace; }
  .vote-main small span { color: var(--term-text-2); }
  .vote-state { color: #d4a017; font: 700 11px/1.3 'JetBrains Mono', monospace; letter-spacing: .12em; }
  .vote-state.passed { color: #00cc66; }
  .vote-progress { gap: 10px; margin-top: 9px; }
  .vote-progress > div { flex: 1; height: 3px; background: #181818; }
  .vote-progress i { display: block; height: 100%; background: #00cc66; }
  .vote-progress > span { min-width: 72px; color: var(--term-text-3); font: 11px/1.3 'JetBrains Mono', monospace; text-align: right; }

  .inline-alert,
  .empty-state { margin: 14px 16px; padding: 11px 12px; color: var(--term-text-3); font: 11px/1.5 'JetBrains Mono', monospace; }
  .inline-alert span { color: #d4a017; }

  .source-line {
    gap: 8px;
    margin-top: 14px;
    color: var(--term-text-5);
    font: 11px/1.4 'JetBrains Mono', monospace;
  }
  .source-line > span { color: #00cc66; }
  .source-line i { display: inline-block; width: 5px; height: 5px; margin-right: 4px; animation: pulse-dot 2s infinite; }
  .source-line.stalled > span { color: var(--term-error); }
  .source-line.delayed i {
    animation: none;
    background: var(--term-amber, #d4a017);
  }

  .source-line.stalled i { background: var(--term-error); animation: none; }
  .source-line em { margin-left: auto; color: var(--term-text-4); font-style: normal; }

  @keyframes pulse-dot { 50% { opacity: .45; } }
  @keyframes cursor-blink { 50% { opacity: 0; } }
  @keyframes loader { 50% { opacity: .35; } }

  @container status-dash (max-width: 960px) {
    .overview-grid { grid-template-columns: 1fr; }
    .lower-grid { grid-template-columns: minmax(0, 1fr); }
    .churn-card { justify-content: flex-start; }
  }

  @container status-dash (max-width: 680px) {
    .network-callout { align-items: flex-start; flex-wrap: wrap; gap: 12px; }
    .network-notes { order: 3; flex: 0 0 100%; width: 100%; padding: 12px 0 0; border-top: 1px solid #1a1a1a; border-left: 0; }
    .text-link { margin-left: auto; }
    .metric-grid { grid-template-columns: repeat(2, 1fr); }
    .metric:nth-child(2) { border-right: 0; }
    .metric:nth-child(-n + 2) { border-bottom: 1px solid #1a1a1a; }
  }

  @container status-dash (max-width: 520px) {
    .title-row { align-items: flex-start; flex-wrap: wrap; gap: 12px; }
    h1 { font-size: 23px; }
    .title-row p { max-width: 100%; font-size: 13px; }
    .command-line > span:nth-child(2) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .metric { min-height: 100px; padding: 12px; }
    .metric-index { display: none; }
    .block-title { flex-wrap: wrap; gap: 6px; padding: 8px 12px; }
    .timeline-content, .vote-main strong { overflow-wrap: anywhere; }
    .vote-main strong { white-space: normal; }
    .vote-main > div { min-width: 0; }
    .tab-btn, .bracket-button { min-height: 40px; }
    .metric strong { font-size: 19px; }
    th, td { min-width: 112px; padding: 9px 11px; }
    th:first-child, td:first-child { position: sticky; left: 0; z-index: 1; min-width: 88px; background: #0a0a0a; }
    th:first-child { background: #080808; }
    .source-line { align-items: flex-start; flex-wrap: wrap; }
    .source-line em { width: 100%; margin-left: 0; }
    .timeline-content > div { display: block; }
    .update-key { max-width: 100%; margin-top: 3px; }
  }

  @container status-dash (max-width: 860px) {
    .stuck-bundle summary { grid-template-columns: minmax(140px, 1fr) 110px 125px minmax(155px, auto); }
    .stuck-bundle-stages { display: none; }
  }

  @container status-dash (max-width: 640px) {
    .stuck-bundle summary { grid-template-columns: 1fr auto; gap: 10px 14px; padding: 11px; }
    .stuck-bundle-metric:nth-child(4),
    .stuck-bundle-action { justify-self: end; }
    .stuck-bundle-action { grid-column: 1 / -1; width: 100%; padding-top: 8px; border-top: 1px solid #181112; }
  }

  @container status-dash (max-width: 360px) {
    .churn-main { flex-direction: column; align-items: stretch; gap: 10px; }
    .churn-meta { padding-left: 0; padding-top: 10px; border-left: 0; border-top: 1px solid #1a1a1a; }
  }

  /* A phone can report a tablet-sized layout viewport. Scale reading sizes
     with both axes so tall phones stay legible and landscape stays compact. */
  @media (max-width: 1024px) {
    .status-dashboard {
      --status-body: clamp(15px, min(3.65vw, 2.1svh), 30px);
      --status-meta: calc(var(--status-body) * .88);
      --status-label: calc(var(--status-body) * .82);
      --status-touch: calc(var(--status-body) * 3);
      --status-gap: calc(var(--status-body) * .66);
      --status-tab-offset: calc(var(--status-touch) + var(--status-gap));
      font-size: var(--status-body);
      width: calc(100% - 2 * var(--status-gap));
      padding: .5em 0 1em;
    }
    .command-line, .title-row p, .shortcut, .network-state small,
    .network-notes.normal p:not(.mobile-notes), .metric-index, .hide-mobile { display: none; }
    .terminal-header { border: 0; margin-bottom: var(--status-gap); }
    .title-row { padding: 0; flex-wrap: nowrap; align-items: center; gap: .4em; }
    h1 { margin: 0; font-size: clamp(18px, 5.55vw, 1.55em); letter-spacing: .025em; }
    .bracket-button, .tab-btn, .chain-expand-btn {
      font-size: var(--status-meta);
      padding: .5em .8em;
      min-height: var(--status-touch);
    }
    .loading-panel, .alert, .inline-alert {
      font-size: var(--status-meta);
      overflow-wrap: anywhere;
      padding: .65em .8em;
      margin-bottom: var(--status-gap);
    }
    .overview-grid {
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
      margin-bottom: var(--status-gap);
    }
    .network-callout {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 0 .4em;
      min-height: 0;
      padding: 0 .85em .65em;
      overflow: visible;
    }
    .network-state { gap: .5em; min-width: 0; }
    .network-state strong { font-size: 1.05em; }
    .network-callout.warn .network-state strong, .paused .churn-toggle strong { color: var(--term-amber); }
    .network-callout.err .network-state strong, .stalled .churn-toggle strong { color: var(--term-error); }
    .state-dot { flex: 0 0 .5em; height: .5em; }
    .text-link { display: flex; align-items: center; gap: .35em; min-height: var(--status-touch); font-size: var(--status-label); }
    .network-notes {
      grid-column: 1 / -1;
      grid-row: 2;
      padding: 0;
      border: 0;
    }
    .network-notes p { font-size: 1em; line-height: 1.4; margin: 0; }
    .network-notes span { color: var(--term-amber); }
    .mobile-notes { display: block; }
    .churn-card { min-height: 0; padding: 0; border-top: 0; overflow: visible; gap: 0; }
    .churn-toggle {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: .45em;
      min-height: var(--status-touch);
      width: 100%;
      padding: .45em .9em;
      border: 0;
      background: transparent;
      color: var(--term-text-2);
      font: 600 var(--status-meta)/1.4 var(--term-font-mono);
      text-transform: uppercase;
      cursor: pointer;
    }
    .churn-toggle strong { margin-left: auto; color: var(--term-accent); }
    .churn-toggle :is(strong, span) { font: inherit; }
    .churn-details { display: none; }
    .churn-details.open { display: grid; gap: .6em; border-top: 1px solid var(--term-border); padding: .8em; }
    .churn-head, .churn-meta, .churn-head > div { min-width: 0; }
    .churn-head { flex: 1; }
    .churn-head small, .churn-head strong, .churn-dot { display: none; }
    .churn-meta > span, .churn-meta small, .churn-last,
    .churn-stage-tag, .churn-mimir, .churn-link { font-size: var(--status-label); white-space: normal; }
    .churn-meta .churn-countdown { font-size: 1em; white-space: normal; }
    .metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); margin-bottom: var(--status-gap); }
    .metric { min-height: 0; padding: .6em .8em; min-width: 0; }
    .metric:nth-child(2) { border-right: 0; }
    .metric:nth-child(-n + 2) { border-bottom: 1px solid var(--term-border); }
    .metric-label { font-size: var(--status-label); letter-spacing: .05em; }
    .metric strong { margin: .22em 0 .12em; font-size: clamp(18px, 5.55vw, 1.52em); }
    .metric-split { margin-top: 0; flex-wrap: wrap; gap: .5em; }
    .metric small { display: block; font-size: var(--status-label); white-space: normal; }
    @container status-dash (max-width: 22em) {
      .block-prefix { display: none; }
    }
    .metric-upgrade { padding-left: 0; border: 0; }
    .upgrade-line { flex-wrap: wrap; }
    .upgrade-line, .upgrade-timer, .stuck-count { font-size: var(--status-label); white-space: normal; }
    .partial-count { display: inline; color: var(--term-amber); }
    .tab-bar {
      display: grid;
      grid-template-columns: 1fr 1fr;
      position: sticky;
      top: 0;
      z-index: 4;
      background: var(--term-bg);
      margin-bottom: var(--status-gap);
    }
    .tab-btn { font-size: var(--status-body); }
    [role="tabpanel"] {
      scroll-margin-top: var(--status-tab-offset);
      min-height: calc(100dvh - var(--topbar-height) - var(--footer-height) - var(--status-tab-offset));
    }
    .block-title { padding: .45em .7em; flex-wrap: wrap; gap: .25em; }
    .block-title-main, .block-title-actions { gap: .6em; flex-wrap: wrap; }
    .block-title h2 { font-size: var(--status-meta); letter-spacing: .035em; }
    .block-title a, .chain-count-pill { font-size: var(--status-label); }
    .chain-toggle { min-height: var(--status-touch); }
    .chain-block .block-title-actions { flex: 1 0 auto; justify-content: space-between; }
    .chain-block table, .chain-block tbody, .chain-block tr { display: block; min-width: 0; }
    .chain-block thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .chain-block tr {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: .5em .25em;
      padding: .75em;
      border-bottom: 1px solid var(--term-border);
    }
    .chain-block td {
      position: static;
      min-width: 0;
      padding: 0;
      border: 0;
      background: transparent;
      font-size: var(--status-meta);
    }
    .chain-cell { grid-area: 1 / 1; }
    .chain-cell strong { font-size: var(--status-body); }
    .chain-cell > span { display: none; }
    .chain-block .height { grid-area: 1 / 2; }
    .chain-block .lag { grid-area: 1 / 3; }
    .chain-block td:nth-child(3), .chain-block .height { text-align: center; }
    .chain-block td:nth-child(4), .chain-block .lag { text-align: right; }
    .chain-block td[data-label]::before { content: attr(data-label); display: block; color: var(--term-text-5); font-size: var(--status-label); font-weight: 500; white-space: normal; }
    .state { font-size: var(--status-meta); gap: .35em; }
    .state i { width: .4em; height: .4em; }
    .chain-collapsed-summary, .stuck-criteria, .source-line, .empty-state,
    .timeline-content strong, .vote-main strong { font-size: var(--status-meta); }
    .timeline-content small, .update-key, .vote-main small, .vote-state,
    .vote-time, .vote-progress > span { font-size: var(--status-label); }
    .vote-main > div { min-width: 0; }
    .vote-main strong { max-width: none; white-space: normal; overflow-wrap: anywhere; }
    .timeline-content > div { display: block; }
    .update-key { max-width: none; margin-top: .25em; white-space: normal; overflow-wrap: anywhere; }
    .source-line { flex-wrap: wrap; }
  }
</style>
