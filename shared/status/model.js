import {
  DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS,
  estimateTargetHeightCountdown,
  resolveObservedBlockTimeSeconds
} from '../thorchain-block-time.js';

const STATUS_STATE_KEY = /^(HALT|PAUSELP|SOLVENCYHALT|NODEPAUSE)/i;
export const MAX_STATUS_STUCK_TRANSACTIONS = 20;
export const MAX_BLOCK_PRODUCTION_POINTS = 150;
// Slow blocks can legitimately take 10-20 seconds. Flag delay after 30 seconds,
// but require 90 seconds without a committed block before declaring a stall.
export const STATUS_CONSENSUS_DELAY_THRESHOLD_MS = 30_000;
export const STATUS_CONSENSUS_STALL_THRESHOLD_MS = 90_000;
const STATUS_HEAD_FUTURE_SKEW_MS = 5_000;
const CONSENSUS_OBSERVATION_TTL_MS = 45_000;
const MAX_HEAD_SKEW_BLOCKS = 15;
const IGNORED_STATUS_CORE_FIELDS = new Set([
  'brune_nodes',
  'runebond_nodes',
  'rune_supply',
  'node_mimirs',
  'pools',
  'oracle_prices',
  'version'
]);

function extractPrefixedCoreField(message) {
  const match = /^([a-z0-9_]+):/i.exec(String(message || '').trim());
  return match ? match[1].toLowerCase() : '';
}

function isIgnoredStatusCoreWarning(message) {
  const field = extractPrefixedCoreField(message);
  return Boolean(field && IGNORED_STATUS_CORE_FIELDS.has(field));
}

function filterStatusNetworkWarnings(networkSnapshot) {
  const rawWarnings = Array.isArray(networkSnapshot?.warnings)
    ? networkSnapshot.warnings.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  const rawErrors = networkSnapshot?.errors && typeof networkSnapshot.errors === 'object'
    ? Object.entries(networkSnapshot.errors)
      .map(([key, value]) => [String(key || '').trim().toLowerCase(), String(value || '').trim()])
      .filter(([, value]) => Boolean(value))
    : [];
  const rawWarningString = String(networkSnapshot?.warning || '').trim();

  const relevantWarnings = rawWarnings.filter((message) => !isIgnoredStatusCoreWarning(message));
  const relevantErrorValues = rawErrors
    .filter(([key]) => !IGNORED_STATUS_CORE_FIELDS.has(key))
    .map(([, value]) => value);
  const relevantWarningString = rawWarnings.length > 0 || !rawWarningString
    ? ''
    : rawWarningString
      .split(/\s*;\s*/)
      .filter((part) => part && !isIgnoredStatusCoreWarning(part))
      .join('; ');

  const hadAnyCoreIssue = rawWarnings.length > 0 || rawErrors.length > 0 || Boolean(rawWarningString);
  const allIssuesIgnored = hadAnyCoreIssue
    && relevantWarnings.length === 0
    && relevantErrorValues.length === 0
    && !relevantWarningString;

  return {
    messages: [...relevantWarnings, ...relevantErrorValues, relevantWarningString].filter(Boolean),
    allIssuesIgnored
  };
}

function numberValue(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function timestamp(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function warningValues(...values) {
  return [...new Set(values
    .flatMap((value) => Array.isArray(value) ? value : [value])
    .map((value) => String(value || '').trim())
    .filter(Boolean))];
}

export function isHeightMimirActive(value, blockHeight) {
  const numeric = numberValue(value);
  const height = numberValue(blockHeight);
  return numeric > 0 && height > 0 && numeric <= height;
}

function chainDepositState(chain, inbound, mimir, chainHalted) {
  if (inbound.chain_lp_actions_paused || chainHalted) return 'paused';
  const prefix = `PAUSELPDEPOSIT-${chain}-`;
  const hasPausedPool = Object.entries(mimir || {}).some(([key, value]) => (
    key.toUpperCase().startsWith(prefix) && numberValue(value) > 0
  ));
  return hasPausedPool ? 'partial' : 'enabled';
}

function combineLpState(deposits, withdrawals) {
  if (deposits === 'enabled' && withdrawals === 'enabled') return 'enabled';
  if (deposits === 'paused' && withdrawals === 'paused') return 'paused';
  return 'partial';
}

function validNonNegativeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function buildChainScannerStats(nodes = [], scannerNodes = []) {
  const activeNodeAddresses = new Set(nodes
    .filter((node) => node?.status === 'Active')
    .map((node) => String(node?.node_address || '').trim())
    .filter(Boolean));
  const reportsByChain = new Map();

  for (const scannerNode of scannerNodes) {
    const nodeAddress = String(scannerNode?.node_address || '').trim();
    if (!activeNodeAddresses.has(nodeAddress)) continue;
    const scanner = scannerNode?.scanner;
    if (!scanner || typeof scanner !== 'object' || Array.isArray(scanner)) continue;

    for (const [key, record] of Object.entries(scanner)) {
      const chain = String(record?.chain || key || '').trim().toUpperCase();
      const lag = validNonNegativeNumber(record?.scanner_height_diff);
      if (!chain || lag === null) continue;
      if (!reportsByChain.has(chain)) reportsByChain.set(chain, new Map());
      // A validator contributes at most one report per chain, even if a provider
      // accidentally includes the node twice.
      if (!reportsByChain.get(chain).has(nodeAddress)) {
        reportsByChain.get(chain).set(nodeAddress, {
          lag,
          chainHeight: validNonNegativeNumber(record?.chain_height)
        });
      }
    }
  }

  return new Map([...reportsByChain].map(([chain, reportsByAddress]) => {
    const reports = [...reportsByAddress.values()];
    const heights = reports.map((report) => report.chainHeight).filter((height) => height !== null);
    const averageLag = reports.reduce((sum, report) => sum + report.lag, 0) / reports.length;
    return [chain, {
      tipHeight: heights.length > 0 ? Math.max(...heights) : 0,
      avgBlocksBehindTip: Math.round(averageLag * 10) / 10,
      reportingValidators: reports.length
    }];
  }));
}

export function buildChainStatuses(
  inboundAddresses = [],
  mimir = {},
  lastBlocks = [],
  nodes = [],
  scannerNodes = []
) {
  const blockByChain = new Map(lastBlocks.map((row) => [row.chain, row]));
  const scannerStatsByChain = buildChainScannerStats(nodes, scannerNodes);
  const mimirByKey = new Map(
    Object.entries(mimir || {}).map(([key, value]) => [key.toUpperCase(), value])
  );
  const thorchainHeight = Math.max(0, ...lastBlocks.map((row) => numberValue(row.thorchain)));
  const globalChainHalt = isHeightMimirActive(mimirByKey.get('HALTCHAINGLOBAL'), thorchainHeight);
  const nodePauseUntil = numberValue(mimirByKey.get('NODEPAUSECHAINGLOBAL'));
  const nodePauseActive = thorchainHeight > 0 && nodePauseUntil >= thorchainHeight;
  const globalSigningHalt = isHeightMimirActive(mimirByKey.get('HALTSIGNING'), thorchainHeight);

  return [...inboundAddresses]
    .map((inbound) => {
      const chain = String(inbound.chain || '').toUpperCase();
      const lastBlock = blockByChain.get(chain) || {};
      const scannerStats = scannerStatsByChain.get(chain);
      const tradingPaused = Boolean(
        inbound.halted || inbound.global_trading_paused || inbound.chain_trading_paused
      );
      const lpPaused = Boolean(inbound.chain_lp_actions_paused);
      const chainHalted = Boolean(
        globalChainHalt ||
        nodePauseActive ||
        isHeightMimirActive(mimirByKey.get(`HALT${chain}CHAIN`), thorchainHeight) ||
        isHeightMimirActive(mimirByKey.get(`SOLVENCYHALT${chain}CHAIN`), thorchainHeight)
      );
      const deposits = chainDepositState(chain, inbound, mimir, chainHalted);
      const withdrawals = lpPaused || chainHalted ? 'paused' : 'enabled';
      const lpActions = combineLpState(deposits, withdrawals);
      const signingPaused = Boolean(
        chainHalted ||
        globalSigningHalt ||
        isHeightMimirActive(mimirByKey.get(`HALTSIGNING${chain}`), thorchainHeight)
      );

      return {
        chain,
        trading: tradingPaused ? 'paused' : 'enabled',
        deposits,
        withdrawals,
        lpActions,
        signing: signingPaused ? 'paused' : 'enabled',
        lastObservedIn: numberValue(lastBlock.last_observed_in),
        lastSignedOut: numberValue(lastBlock.last_signed_out),
        thorchainHeight: numberValue(lastBlock.thorchain),
        tipHeight: scannerStats?.tipHeight ?? 0,
        avgBlocksBehindTip: scannerStats?.avgBlocksBehindTip ?? null,
        reportingValidators: scannerStats?.reportingValidators ?? 0,
        degraded: tradingPaused || signingPaused
      };
    })
    .filter((row) => row.chain)
    .sort((left, right) => left.chain.localeCompare(right.chain));
}

/**
 * Returns true when a chain has a chain-level pause (trading, outbound signing,
 * or full chain LP actions paused), explicitly ignoring pool-level LP deposit
 * pauses (`lpActions === 'partial'`).
 */
export function isChainPausedExcludingPoolLp(chain) {
  if (!chain || typeof chain !== 'object') return false;
  return (
    chain.trading === 'paused' ||
    chain.signing === 'paused' ||
    chain.lpActions === 'paused'
  );
}

/**
 * Resolve visible rows for the collapsible Chain Availability section.
 * Defaults to showing only chains with a chain-level pause (ignoring pool LP
 * pauses); expanding reveals all chains.
 */
export function selectVisibleChainStatuses(chains = [], expanded = false) {
  const all = Array.isArray(chains) ? chains : [];
  const paused = all.filter(isChainPausedExcludingPoolLp);
  return {
    all,
    paused,
    visible: expanded ? all : paused,
    totalCount: all.length,
    pausedCount: paused.length,
    hiddenCount: expanded ? 0 : Math.max(0, all.length - paused.length)
  };
}

export function summarizeNetwork(chains = []) {
  const total = chains.length;
  const tradingEnabled = chains.filter((chain) => chain.trading === 'enabled').length;
  const depositsEnabled = chains.filter((chain) => chain.deposits === 'enabled').length;
  const withdrawalsEnabled = chains.filter((chain) => chain.withdrawals === 'enabled').length;
  const lpEnabled = chains.filter((chain) => chain.lpActions === 'enabled').length;
  const lpPartial = chains.filter((chain) => chain.lpActions === 'partial').length;
  const signingEnabled = chains.filter((chain) => chain.signing === 'enabled').length;
  const degradedChains = chains.filter((chain) => chain.degraded).map((chain) => chain.chain);
  let tone = 'ok';
  let label = 'Operational';
  if (total === 0 || tradingEnabled === 0) {
    tone = 'err';
    label = 'Disrupted';
  } else if (degradedChains.length > 0) {
    tone = 'warn';
    label = 'Degraded';
  }
  return {
    total,
    tradingEnabled,
    depositsEnabled,
    withdrawalsEnabled,
    lpEnabled,
    lpPartial,
    signingEnabled,
    degradedChains,
    tone,
    label
  };
}

function buildConsensusStatus(latestBlock, nowMs, currentHeight, stallThresholdMs, lastBlockReliable) {
  const lastBlockAt = timestamp(latestBlock?.time ?? latestBlock?.blockTime);
  const latestBlockHeight = numberValue(latestBlock?.height);
  if (
    !lastBlockReliable ||
    !lastBlockAt ||
    latestBlockHeight <= 0 ||
    latestBlockHeight < currentHeight ||
    latestBlockHeight - currentHeight > MAX_HEAD_SKEW_BLOCKS ||
    latestBlock?.catching_up === true
  ) {
    return {
      state: 'unknown',
      signing_blocks: null,
      last_block_at: null,
      block_age_seconds: null
    };
  }

  const lastBlockMs = Date.parse(lastBlockAt);
  const blockAgeMs = Math.max(0, nowMs - lastBlockMs);
  const observedMs = Date.parse(latestBlock?.verified_at);
  const verified = Number.isFinite(observedMs) && observedMs <= nowMs + 5_000
    && nowMs - observedMs <= CONSENSUS_OBSERVATION_TTL_MS
    && latestBlock?.catching_up === false;
  // A saved header's age describes ingestion, not consensus. Only a fresh,
  // synced RPC observation can prove that the network has stopped advancing.
  if (blockAgeMs >= STATUS_CONSENSUS_DELAY_THRESHOLD_MS && !verified) {
    return { state: 'unknown', signing_blocks: null, last_block_at: null, block_age_seconds: null };
  }
  const stalled = blockAgeMs >= stallThresholdMs;
  const delayed = !stalled && blockAgeMs >= Math.min(
    STATUS_CONSENSUS_DELAY_THRESHOLD_MS,
    stallThresholdMs
  );
  return {
    state: stalled ? 'stalled' : delayed ? 'delayed' : 'signing',
    signing_blocks: !stalled && !delayed,
    last_block_at: lastBlockAt,
    block_age_seconds: Math.floor(blockAgeMs / 1_000)
  };
}

function resolveConfigInt64(mimirByKey, constants, mimirKey, constantName) {
  const rawMimir = mimirByKey.get(mimirKey);
  if (rawMimir !== undefined && rawMimir !== null && rawMimir !== '') {
    const parsedMimir = Number(rawMimir);
    if (Number.isFinite(parsedMimir) && parsedMimir >= 0) {
      return Math.trunc(parsedMimir);
    }
  }
  const int64Values = constants?.int_64_values && typeof constants.int_64_values === 'object'
    ? constants.int_64_values
    : constants;
  const rawConstant = int64Values?.[constantName];
  if (rawConstant !== undefined && rawConstant !== null && rawConstant !== '') {
    const parsedConstant = Number(rawConstant);
    if (Number.isFinite(parsedConstant)) {
      return Math.trunc(parsedConstant);
    }
  }
  return 0;
}

export function buildChurnStatus(
  mimir = {},
  currentHeight = 0,
  churns = [],
  activeNodes = [],
  nowMs = Date.now(),
  network = {},
  midgardNetwork = {},
  nodes = [],
  options = {}
) {
  const mimirByKey = new Map(
    Object.entries(mimir || {}).map(([key, value]) => [key.toUpperCase(), value])
  );
  const height = numberValue(currentHeight);
  const haltChurning = isHeightMimirActive(mimirByKey.get('HALTCHURNING'), height);
  const latestChurn = [...(Array.isArray(churns) ? churns : [])]
    .filter((row) => numberValue(row?.height) > 0)
    .sort((left, right) => numberValue(right.height) - numberValue(left.height))[0];
  let lastChurnHeight = numberValue(latestChurn?.height);
  let lastChurnTimestampMs = numberValue(latestChurn?.date) / 1_000_000;
  let estimated = false;
  if (!lastChurnHeight) {
    lastChurnHeight = Math.max(0, ...activeNodes.map((node) => numberValue(node?.status_since)));
    estimated = lastChurnHeight > 0;
  }
  if (!Number.isFinite(lastChurnTimestampMs) || lastChurnTimestampMs <= 0) {
    const blocksSince = Math.max(0, height - lastChurnHeight);
    lastChurnTimestampMs = lastChurnHeight > 0
      ? Math.max(0, nowMs - (blocksSince * 6_000))
      : 0;
    estimated = lastChurnHeight > 0;
  }
  const midgardNextChurnHeight = numberValue(
    midgardNetwork?.nextChurnHeight ?? midgardNetwork?.next_churn_height
  );
  const churnIntervalBlocks = numberValue(mimirByKey.get('CHURNINTERVAL'));
  const computedNextChurnHeight = lastChurnHeight > 0 && churnIntervalBlocks > 0
    ? lastChurnHeight + churnIntervalBlocks
    : 0;
  const nextChurnHeight = midgardNextChurnHeight > 0 && midgardNextChurnHeight >= height
    ? midgardNextChurnHeight
    : computedNextChurnHeight > 0 && computedNextChurnHeight >= height
      ? computedNextChurnHeight
      : 0;
  const nextChurnSource = nextChurnHeight > 0 && nextChurnHeight === midgardNextChurnHeight
    ? 'midgard'
    : nextChurnHeight > 0 && nextChurnHeight === computedNextChurnHeight
      ? 'computed'
      : 'unavailable';
  const blocksRemaining = nextChurnHeight > 0
    ? Math.max(0, nextChurnHeight - height)
    : 0;
  const secondsPerBlock = resolveObservedBlockTimeSeconds({
    currentHeight: height,
    anchorTimeMs: nowMs,
    lastChurnHeight,
    lastChurnTimestampMs,
    churnTimestampEstimated: estimated
  });
  const nextChurnTimestampMs = nextChurnHeight > 0
    ? estimateTargetHeightCountdown({
      targetHeight: nextChurnHeight,
      currentHeight: height,
      anchorTimeMs: nowMs,
      secondsPerBlock
    }).etaMs
    : 0;
  const readyKeygenInProgress = lastChurnHeight > 0 && (Array.isArray(nodes) ? nodes : [])
    .some((node) => (
      node?.status === 'Ready' &&
      numberValue(node?.status_since) > lastChurnHeight &&
      numberValue(node?.status_since) <= height
    ));
  const isInProgress = network?.vaults_migrating === true || readyKeygenInProgress;
  // Matches ThorNode ValidatorMgr.BeginBlock (PauseChurnOnSigningHalt):
  // when > 0, churn start is skipped while HALTSIGNING or HALTSIGNING<CHAIN>
  // covers an active external vault chain. HALTOUTBOUND does not pause churn.
  const pauseChurnOnSigningHalt = resolveConfigInt64(
    mimirByKey,
    options?.constants,
    'PAUSECHURNONSIGNINGHALT',
    'PauseChurnOnSigningHalt'
  );
  const connectedChains = [...new Set(
    (Array.isArray(options?.chains) ? options.chains : [])
      .map((entry) => String(typeof entry === 'string' ? entry : (entry?.chain || '')).trim().toUpperCase())
      .filter((chain) => chain && chain !== 'THOR')
  )].sort((left, right) => left.localeCompare(right));
  const signingHaltGlobal = isHeightMimirActive(mimirByKey.get('HALTSIGNING'), height);
  const signingHaltedChains = connectedChains.filter((chain) => (
    isHeightMimirActive(mimirByKey.get(`HALTSIGNING${chain}`), height)
  ));
  const hasSigningHalt = signingHaltGlobal || signingHaltedChains.length > 0;
  const pausedBySigningHalt = pauseChurnOnSigningHalt > 0 && !isInProgress && hasSigningHalt;
  const isPaused = haltChurning || pausedBySigningHalt;
  const pauseReason = haltChurning
    ? 'halt_churning'
    : (pausedBySigningHalt ? 'signing_halt' : null);

  return {
    isPaused,
    isInProgress,
    haltChurning,
    pausedBySigningHalt,
    pauseChurnOnSigningHalt,
    signingHaltGlobal,
    signingHaltedChains,
    pauseReason,
    mimirValue: numberValue(mimirByKey.get('HALTCHURNING')),
    lastChurnHeight,
    lastChurnTimestampMs,
    blocksSince: lastChurnHeight > 0 ? Math.max(0, height - lastChurnHeight) : 0,
    churnIntervalBlocks,
    nextChurnHeight,
    nextChurnTimestampMs,
    nextChurnSource,
    blocksRemaining,
    secondsPerBlock,
    estimated
  };
}

function updateDescription(key, value) {
  const normalized = String(key || '').toUpperCase();
  const enabled = numberValue(value) <= 0;
  if (normalized === 'HALTTRADING') return enabled ? 'Global trading resumed' : 'Global trading halted';
  if (normalized === 'HALTSIGNING') return enabled ? 'Global outbound signing resumed' : 'Global outbound signing halted';
  if (normalized === 'HALTCHAINGLOBAL') return enabled ? 'All chains resumed' : 'All chains halted';
  if (normalized === 'HALTCHURNING') return enabled ? 'Validator churning resumed' : 'Validator churning paused';
  if (normalized === 'PAUSECHURNONSIGNINGHALT') return enabled ? 'Pause churn on signing halt disabled' : 'Pause churn on signing halt enabled';
  if (normalized === 'PAUSELP') return enabled ? 'LP deposits and withdrawals resumed' : 'LP deposits and withdrawals paused';
  let match = normalized.match(/^HALT(.+)TRADING$/);
  if (match) return `${match[1]} trading ${enabled ? 'resumed' : 'halted'}`;
  match = normalized.match(/^HALTSIGNING(.+)$/);
  if (match) return `${match[1]} outbound signing ${enabled ? 'resumed' : 'halted'}`;
  match = normalized.match(/^HALT(.+)CHAIN$/);
  if (match) return `${match[1]} chain ${enabled ? 'resumed' : 'halted'}`;
  match = normalized.match(/^SOLVENCYHALT(.+)CHAIN$/);
  if (match) return `${match[1]} solvency halt ${enabled ? 'cleared' : 'enabled'}`;
  match = normalized.match(/^PAUSELPDEPOSIT-(.+)$/);
  if (match) return `${match[1]} LP deposits ${enabled ? 'resumed' : 'paused'}`;
  match = normalized.match(/^PAUSELP(.+)$/);
  if (match) return `${match[1]} LP deposits and withdrawals ${enabled ? 'resumed' : 'paused'}`;
  return `${normalized} set to ${value}`;
}

export function getRecentStatusUpdates(voteRows = [], limit = 5) {
  const seen = new Set();
  return voteRows
    .flatMap((row) => (row.effective_history || []).map((change) => ({
      key: row.mimir_key,
      value: change.effective_value,
      description: updateDescription(row.mimir_key, change.effective_value),
      blockTime: timestamp(change.block_time),
      height: numberValue(change.height),
      txId: change.tx_id || '',
      tone: STATUS_STATE_KEY.test(row.mimir_key || '') && numberValue(change.effective_value) > 0
        ? 'warn'
        : 'ok'
    })))
    .sort((left, right) => Date.parse(right.blockTime || '') - Date.parse(left.blockTime || ''))
    .filter((update) => {
      const stateKey = `${update.key}:${update.value}`;
      if (seen.has(stateKey)) return false;
      seen.add(stateKey);
      return true;
    })
    .slice(0, limit);
}

export function getGovernanceVotes(voteRows = [], limit = 4) {
  return voteRows
    .filter((row) => (
      row.mimir_category === 'economic' &&
      numberValue(row.leader_count) > 0 &&
      row.leader_value != null &&
      String(row.leader_value) !== ''
    ))
    .sort((left, right) => Date.parse(right.latest_vote_at || '') - Date.parse(left.latest_vote_at || ''))
    .slice(0, limit)
    .map((row) => {
      const threshold = numberValue(row.consensus_threshold);
      const votes = numberValue(row.leader_count);
      return {
        key: row.mimir_key,
        value: row.leader_value ?? row.current_value ?? '-',
        votes,
        threshold,
        progress: threshold > 0 ? Math.min(100, (votes / threshold) * 100) : 0,
        passed: Boolean(row.consensus_ready),
        latestVoteAt: timestamp(row.latest_vote_at),
        height: numberValue(row.latest_height)
      };
    });
}

function majorityVersion(nodes) {
  const counts = new Map();
  for (const node of nodes) {
    const version = String(node?.version || '');
    if (node?.status !== 'Active' || !version) continue;
    counts.set(version, (counts.get(version) || 0) + 1);
  }
  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] || '';
}

export function buildScheduledUpgrade(upgradeProposals, currentHeight, nowMs = Date.now(), options = {}) {
  const height = Math.trunc(numberValue(currentHeight));
  const proposals = Array.isArray(upgradeProposals)
    ? upgradeProposals
    : (Array.isArray(upgradeProposals?.upgrade_proposals) ? upgradeProposals.upgrade_proposals : []);
  if (height <= 0 || proposals.length === 0) return null;

  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const secondsPerBlock = numberValue(options?.secondsPerBlock) > 0
    ? numberValue(options.secondsPerBlock)
    : DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS;
  const upcoming = proposals
    .filter((proposal) => proposal?.approved === true && Math.trunc(numberValue(proposal?.height)) > height)
    .map((proposal) => {
      const name = String(proposal.name || '').trim();
      const targetHeight = Math.trunc(numberValue(proposal.height));
      const estimate = estimateTargetHeightCountdown({
        targetHeight,
        currentHeight: height,
        anchorTimeMs: effectiveNowMs,
        secondsPerBlock
      });
      const approvers = Array.isArray(proposal.approvers) ? proposal.approvers : [];
      return {
        name,
        display_version: name ? (/^v/i.test(name) ? name : `v${name}`) : 'Upgrade',
        height: targetHeight,
        blocks_remaining: estimate.blocksRemaining,
        seconds_per_block: estimate.secondsPerBlock,
        eta_ms: estimate.etaMs,
        approved_percent: numberValue(proposal.approved_percent),
        approver_count: approvers.length,
        info: String(proposal.info || '').trim()
      };
    })
    .sort((left, right) => left.height - right.height);

  return upcoming[0] || null;
}

export function buildStatusNetworkReadModel(input = {}) {
  const networkSnapshot = input.networkSnapshot;
  if (!networkSnapshot || !Array.isArray(networkSnapshot.inbound_addresses)) {
    throw new Error('A usable network snapshot is required');
  }
  const generatedAt = timestamp(input.generatedAt) || new Date().toISOString();
  const nowMs = Date.parse(generatedAt);
  const nodes = Array.isArray(networkSnapshot.nodes) ? networkSnapshot.nodes : [];
  const activeNodes = nodes.filter((node) => node?.status === 'Active');
  const lastBlocks = Array.isArray(networkSnapshot.lastblock) ? networkSnapshot.lastblock : [];
  const mimir = networkSnapshot.mimir && typeof networkSnapshot.mimir === 'object'
    ? networkSnapshot.mimir
    : {};
  const scannerMeta = networkSnapshot.field_meta?.bifrost_scanners;
  const scannerFetchedMs = Date.parse(scannerMeta?.fetched_at);
  const scannerCadenceMs = Number(scannerMeta?.cadence_ms) || 300_000;
  const scannersExpired = Boolean(scannerMeta && (
    scannerMeta.status === 'error' || !Number.isFinite(scannerFetchedMs)
    || nowMs - scannerFetchedMs > scannerCadenceMs
  ));
  const scanners = !scannersExpired && Array.isArray(networkSnapshot.bifrost_scanners)
    ? networkSnapshot.bifrost_scanners
    : [];
  const chains = buildChainStatuses(
    networkSnapshot.inbound_addresses,
    mimir,
    lastBlocks,
    nodes,
    scanners
  );
  const thorchainHeight = Math.max(0, ...lastBlocks.map((row) => numberValue(row?.thorchain)));
  const configuredStallThresholdMs = Number(input.stallThresholdMs);
  const stallThresholdMs = Number.isFinite(configuredStallThresholdMs) && configuredStallThresholdMs >= 1_000
    ? configuredStallThresholdMs
    : STATUS_CONSENSUS_STALL_THRESHOLD_MS;
  const lastBlockFieldStatus = String(networkSnapshot?.field_meta?.lastblock?.status || '');
  const lastBlockReliable = lastBlockFieldStatus !== 'reused' && lastBlockFieldStatus !== 'error';
  const consensus = buildConsensusStatus(
    input.latestBlock,
    Number.isFinite(nowMs) ? nowMs : Date.now(),
    thorchainHeight,
    stallThresholdMs,
    lastBlockReliable
  );
  const summary = summarizeNetwork(chains);
  if (consensus.state === 'stalled') {
    summary.tone = 'err';
    summary.label = 'Stalled';
  } else if (consensus.state === 'delayed' && summary.tone === 'ok') {
    summary.tone = 'warn';
    summary.label = 'Delayed';
  }
  const filteredCore = filterStatusNetworkWarnings(networkSnapshot);
  const warnings = warningValues(
    filteredCore.messages,
    scannersExpired ? 'Bifrost scanner data is delayed; current chain lag is unavailable.' : '',
    input.latestBlock && consensus.state === 'unknown'
      ? 'Chain head sources are delayed or inconsistent; consensus status is unavailable.' : ''
  );

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const consensusBlockMs = Date.parse(consensus?.last_block_at || '');
  const anchorTimeMs = Number.isFinite(consensusBlockMs) && consensusBlockMs > 0
    && numberValue(input.latestBlock?.height) >= thorchainHeight
    ? consensusBlockMs
    : effectiveNowMs;
  const churn = buildChurnStatus(
    mimir,
    thorchainHeight,
    networkSnapshot.churns,
    activeNodes,
    anchorTimeMs,
    networkSnapshot.network,
    networkSnapshot.midgard_network,
    nodes,
    {
      constants: networkSnapshot.constants,
      chains
    }
  );
  return {
    schema_version: 2,
    as_of: generatedAt,
    network: {
      height: thorchainHeight,
      active_node_count: activeNodes.length,
      majority_version: majorityVersion(nodes),
      scheduled_upgrade: buildScheduledUpgrade(
        networkSnapshot.upgrade_proposals,
        thorchainHeight,
        anchorTimeMs,
        { secondsPerBlock: churn.secondsPerBlock }
      ),
      summary,
      consensus
    },
    chains,
    churn,
    source: {
      provider: networkSnapshot.source || {},
      as_of: timestamp(networkSnapshot.as_of)
    },
    partial: Boolean((!filteredCore.allIssuesIgnored && networkSnapshot.partial) || warnings.length > 0),
    stale: Boolean(networkSnapshot.stale),
    warnings
  };
}

function compactStuckTransaction(row) {
  return {
    tx_id: String(row?.tx_id || ''),
    stage: String(row?.stage || ''),
    stage_label: String(row?.stage_label || ''),
    chain: String(row?.chain || ''),
    asset: String(row?.asset || ''),
    asset_ticker: String(row?.asset_ticker || ''),
    amount: String(row?.amount || '0'),
    destination: String(row?.destination || ''),
    scheduled_height: numberValue(row?.scheduled_height),
    overdue_blocks: numberValue(row?.overdue_blocks),
    completed_outbounds: numberValue(row?.completed_outbounds)
  };
}

function compactHaltedStuckTransaction(row) {
  return {
    ...compactStuckTransaction(row),
    exclusion_reason: String(row?.exclusion_reason || '')
  };
}

function compactBlockProduction(input = {}) {
  const normalized = (Array.isArray(input.points) ? input.points : [])
    .map((row) => ({
      time: timestamp(row?.time),
      height: Math.trunc(numberValue(row?.height)),
      seconds_per_block: Math.round(numberValue(row?.seconds_per_block) * 1000) / 1000,
      block_count: Math.trunc(numberValue(row?.block_count))
    }))
    .filter((row) => (
      row.time && row.height > 0 && row.seconds_per_block > 0 && row.block_count > 0
    ))
    .sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
  const stride = Math.max(1, Math.ceil(normalized.length / MAX_BLOCK_PRODUCTION_POINTS));
  const points = normalized.filter((_, index) => (
    index % stride === 0 || index === normalized.length - 1
  )).slice(-MAX_BLOCK_PRODUCTION_POINTS);
  return {
    window_hours: 24,
    live_interval_minutes: Math.max(1, Math.trunc(numberValue(input.live_interval_minutes) || 5)),
    points,
    as_of: timestamp(input.as_of) || points.at(-1)?.time || null,
    source: String(input.source || 'thorchain-rpc-block-headers'),
    warning: String(input.warning || '')
  };
}

export function buildStatusVotesSection(voteDashboard = {}) {
  return {
    governance: getGovernanceVotes(voteDashboard?.by_vote || []),
    status_updates: getRecentStatusUpdates(voteDashboard?.by_vote || []),
    latest_vote_at: timestamp(voteDashboard?.stats?.latest_vote_at),
    source_status: {
      backfill: voteDashboard?.backend?.backfill?.status || 'unknown',
      listener: voteDashboard?.backend?.ws_listener?.status || 'unknown',
      stale: Boolean(voteDashboard?.read_model?.stale)
    }
  };
}

export function mergeStatusVotesOverlay(snapshot, voteDashboard) {
  if (!snapshot || typeof snapshot !== 'object' || !voteDashboard || !Array.isArray(voteDashboard.by_vote)) {
    return snapshot;
  }
  const incomingAsOf = timestamp(voteDashboard.as_of);
  const existingAsOf = timestamp(snapshot.sources?.votes?.as_of);
  const incomingMs = Date.parse(incomingAsOf || '');
  const existingMs = Date.parse(existingAsOf || '');
  if (Number.isFinite(incomingMs) && Number.isFinite(existingMs) && incomingMs < existingMs) {
    return snapshot;
  }
  return {
    ...snapshot,
    votes: buildStatusVotesSection(voteDashboard),
    sources: {
      ...(snapshot.sources || {}),
      votes: {
        provider: 'boonetools-node-votes',
        as_of: incomingAsOf || existingAsOf || null,
        stale: Boolean(voteDashboard?.read_model?.stale),
        fresh_until: timestamp(voteDashboard?.read_model?.fresh_until)
          || snapshot.sources?.votes?.fresh_until
          || null
      }
    }
  };
}

function resolveHeadTimeMs(head) {
  const rawTimeMs = Number(head?.time_ms);
  if (Number.isFinite(rawTimeMs) && rawTimeMs > 0) return rawTimeMs;
  const parsed = Date.parse(String(head?.time ?? head?.blockTime ?? ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
}

export function isLiveHeadRecentForSigning(head, nowMs = Date.now()) {
  const headTimeMs = resolveHeadTimeMs(head);
  if (!Number.isFinite(headTimeMs) || !Number.isFinite(nowMs)) return false;
  const ageMs = nowMs - headTimeMs;
  return ageMs >= -STATUS_HEAD_FUTURE_SKEW_MS && ageMs < STATUS_CONSENSUS_DELAY_THRESHOLD_MS;
}

export function applyStatusHeadOverlay(snapshot, head, options = {}) {
  if (!snapshot || typeof snapshot !== 'object' || !head || typeof head !== 'object') {
    return snapshot;
  }
  const headHeight = Math.trunc(numberValue(head.height));
  const currentHeight = Math.trunc(numberValue(snapshot.network?.height));
  if (headHeight <= 0 || headHeight < currentHeight) {
    return snapshot;
  }

  const headTimeMs = resolveHeadTimeMs(head);
  if (!Number.isFinite(headTimeMs)) {
    return snapshot;
  }

  const nowMs = typeof options === 'number'
    ? options
    : Number(options?.nowMs ?? Date.now());
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const headIso = new Date(headTimeMs).toISOString();
  const blockAgeSeconds = Math.max(0, Math.floor((effectiveNowMs - headTimeMs) / 1_000));
  const prevConsensus = snapshot.network?.consensus || {
    state: 'unknown',
    signing_blocks: null,
    last_block_at: null,
    block_age_seconds: null
  };
  const prevLastBlockMs = Date.parse(prevConsensus.last_block_at || '');
  const isNewerTimestamp = !Number.isFinite(prevLastBlockMs) || headTimeMs >= prevLastBlockMs;
  const recentForSigning = isLiveHeadRecentForSigning(head, effectiveNowMs);

  // Astra M2 guard: a live head may confirm state: 'signing' ONLY if head.time_ms
  // satisfies the consensus recency window. Never let an old replayed head turn
  // Status green, and never declare state: 'stalled' client-side.
  let nextConsensus;
  if (recentForSigning && isNewerTimestamp) {
    nextConsensus = {
      ...prevConsensus,
      state: 'signing',
      signing_blocks: true,
      last_block_at: headIso,
      block_age_seconds: blockAgeSeconds
    };
  } else if (headHeight > currentHeight && isNewerTimestamp) {
    nextConsensus = {
      ...prevConsensus,
      last_block_at: headIso,
      block_age_seconds: blockAgeSeconds
    };
  } else {
    nextConsensus = prevConsensus;
  }

  let nextSummary = snapshot.network?.summary;
  if (
    nextConsensus.state === 'signing'
    && prevConsensus.state !== 'signing'
    && Array.isArray(snapshot.chains)
    && snapshot.chains.length > 0
  ) {
    nextSummary = summarizeNetwork(snapshot.chains);
  }

  const observedSecondsPerBlock = resolveObservedBlockTimeSeconds({
    currentHeight: headHeight,
    anchorTimeMs: headTimeMs,
    lastChurnHeight: numberValue(snapshot.churn?.lastChurnHeight),
    lastChurnTimestampMs: numberValue(snapshot.churn?.lastChurnTimestampMs),
    churnTimestampEstimated: Boolean(snapshot.churn?.estimated),
    fallbackSeconds: numberValue(snapshot.churn?.secondsPerBlock) || DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS
  });

  let nextChurn = snapshot.churn;
  if (snapshot.churn && typeof snapshot.churn === 'object') {
    const lastChurnHeight = numberValue(snapshot.churn.lastChurnHeight);
    const nextChurnHeight = numberValue(snapshot.churn.nextChurnHeight);
    const churnEstimate = nextChurnHeight > 0
      ? estimateTargetHeightCountdown({
        targetHeight: nextChurnHeight,
        currentHeight: headHeight,
        anchorTimeMs: headTimeMs,
        secondsPerBlock: observedSecondsPerBlock
      })
      : null;
    nextChurn = {
      ...snapshot.churn,
      blocksSince: lastChurnHeight > 0
        ? Math.max(0, headHeight - lastChurnHeight)
        : numberValue(snapshot.churn.blocksSince),
      blocksRemaining: churnEstimate ? churnEstimate.blocksRemaining : 0,
      secondsPerBlock: observedSecondsPerBlock,
      nextChurnTimestampMs: churnEstimate ? churnEstimate.etaMs : 0
    };
  }

  let nextScheduledUpgrade = snapshot.network?.scheduled_upgrade ?? null;
  if (nextScheduledUpgrade && typeof nextScheduledUpgrade === 'object') {
    const upgradeHeight = Math.trunc(numberValue(nextScheduledUpgrade.height));
    const upgradeEstimate = estimateTargetHeightCountdown({
      targetHeight: upgradeHeight,
      currentHeight: headHeight,
      anchorTimeMs: headTimeMs,
      secondsPerBlock: observedSecondsPerBlock
    });
    nextScheduledUpgrade = upgradeEstimate.blocksRemaining > 0
      ? {
        ...nextScheduledUpgrade,
        blocks_remaining: upgradeEstimate.blocksRemaining,
        seconds_per_block: upgradeEstimate.secondsPerBlock,
        eta_ms: upgradeEstimate.etaMs
      }
      : null;
  }

  return {
    ...snapshot,
    network: {
      ...(snapshot.network || {}),
      height: headHeight,
      scheduled_upgrade: nextScheduledUpgrade,
      ...(nextSummary ? { summary: nextSummary } : {}),
      consensus: nextConsensus
    },
    ...(nextChurn ? { churn: nextChurn } : {})
  };
}

export function buildStatusDashboardReadModel(input = {}) {
  const networkSnapshot = input.networkSnapshot;
  const voteDashboard = input.voteDashboard || {};
  const stuckDashboard = input.stuckDashboard || {};
  const blockProduction = compactBlockProduction(input.blockProduction || {});
  const generatedAt = timestamp(input.generatedAt) || new Date().toISOString();
  const liveNetwork = input.liveNetwork || buildStatusNetworkReadModel({ networkSnapshot, generatedAt });
  const sourceWarnings = warningValues(
    liveNetwork.warnings,
    stuckDashboard.warning,
    voteDashboard?.read_model?.stale
      ? 'Node-vote read model is stale'
      : '',
    voteDashboard?.backend?.backfill?.status === 'error'
      ? voteDashboard.backend.backfill.error || 'Node-vote backfill is degraded'
      : '',
    voteDashboard?.backend?.ws_listener?.status === 'error'
      ? voteDashboard.backend.ws_listener.error || 'Node-vote listener is degraded'
      : ''
  );
  const transactions = (Array.isArray(stuckDashboard.transactions) ? stuckDashboard.transactions : [])
    .slice(0, MAX_STATUS_STUCK_TRANSACTIONS)
    .map(compactStuckTransaction);
  const haltedTransactions = (
    Array.isArray(stuckDashboard.halted_transactions) ? stuckDashboard.halted_transactions : []
  )
    .slice(0, MAX_STATUS_STUCK_TRANSACTIONS)
    .map(compactHaltedStuckTransaction);
  const sourceTimestamps = {
    votes: timestamp(voteDashboard.as_of),
    stuck: timestamp(stuckDashboard.scanned_at)
  };

  return {
    schema_version: 4,
    as_of: generatedAt,
    network: liveNetwork.network,
    chains: liveNetwork.chains,
    block_production: blockProduction,
    churn: liveNetwork.churn,
    votes: buildStatusVotesSection(voteDashboard),
    stuck_transactions: {
      count: numberValue(stuckDashboard.count),
      transactions,
      truncated: numberValue(stuckDashboard.count) > transactions.length,
      halted_count: numberValue(stuckDashboard.halted_count),
      halted_transactions: haltedTransactions,
      halted_truncated: numberValue(stuckDashboard.halted_count) > haltedTransactions.length,
      partial: Boolean(stuckDashboard.partial),
      failed_lookups: numberValue(stuckDashboard.failed_lookups),
      scanned_height: numberValue(stuckDashboard.height)
    },
    sources: {
      network: liveNetwork.source,
      votes: {
        provider: 'boonetools-node-votes',
        as_of: sourceTimestamps.votes,
        stale: Boolean(voteDashboard?.read_model?.stale),
        fresh_until: timestamp(voteDashboard?.read_model?.fresh_until)
      },
      stuck: { provider: 'boonetools-stuck-scan', as_of: sourceTimestamps.stuck },
      block_production: {
        provider: blockProduction.source,
        as_of: blockProduction.as_of
      }
    },
    partial: Boolean(
      liveNetwork.partial ||
      stuckDashboard.partial ||
      voteDashboard?.read_model?.stale ||
      sourceWarnings.length > 0
    ),
    stale: Boolean(
      liveNetwork.stale ||
      stuckDashboard.stale ||
      voteDashboard?.read_model?.stale
    ),
    warnings: sourceWarnings
  };
}

const DEFAULT_STREAMING_SWAP_MAX_LENGTH = 14400;
const DEFAULT_STREAMING_SWAP_MAX_LENGTH_NATIVE = 14400 * 365;

function isNativeThorAsset(rawAsset) {
  const asset = String(rawAsset || '').trim().toUpperCase();
  if (!asset) return false;
  if (asset === 'THOR.RUNE' || asset === 'RUNE' || asset.startsWith('THOR.')) return true;
  // Synths (`/`), trade assets (`~`), and secured assets (`-` without a chain `.` separator)
  // are all native THORChain assets in THORNode (`Asset.IsNative()`).
  if (asset.includes('/') || asset.includes('~')) return true;
  if (!asset.includes('.') && asset.includes('-')) return true;
  return false;
}

function resolveStreamingMaxLength(sourceAsset, targetAsset, mimir) {
  const bothNative = isNativeThorAsset(sourceAsset) && isNativeThorAsset(targetAsset);
  const mimirObj = mimir && typeof mimir === 'object' ? mimir : null;
  if (mimirObj) {
    const key = bothNative ? 'STREAMINGSWAPMAXLENGTHNATIVE' : 'STREAMINGSWAPMAXLENGTH';
    for (const [k, v] of Object.entries(mimirObj)) {
      if (String(k).toUpperCase() === key) {
        const parsed = Number(v);
        if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
      }
    }
  }
  return bothNative ? DEFAULT_STREAMING_SWAP_MAX_LENGTH_NATIVE : DEFAULT_STREAMING_SWAP_MAX_LENGTH;
}

/**
 * THORNode's `/thorchain/swaps/streaming` endpoint returns every AdvSwapQueue
 * entry with `quantity > 1`, including multi-tranche limit swaps (`SwapType_limit`).
 * Normally we deduplicate those by matching `tx_id` against `/thorchain/queue/limit_swaps`,
 * and this protocol-invariant guard catches any limit swap that misses the cached
 * limit-swap snapshot (e.g. opened within the 30s cache window or during partial reads):
 *
 * 1. Market streaming swaps settle once `count >= quantity` (`msg_swap.go:IsDone`),
 *    so `count > quantity` is only possible on limit swaps (where failed price-limit
 *    attempts increment `count` without consuming `quantity`).
 * 2. Market streaming swaps cap `quantity <= floor(maxLength / interval)`
 *    (`manager_adv_swap_queue_current.go`), so `interval * quantity > maxLength`
 *    means `interval` is a limit-swap block TTL rather than a sub-swap interval.
 */
export function isLikelyLimitSwapStreamingEntry(swap, mimir = null) {
  if (!swap || typeof swap !== 'object') return false;
  const quantity = Math.max(0, Math.floor(Number(swap.quantity) || 0));
  const count = Math.max(0, Math.floor(Number(swap.count) || 0));
  if (quantity > 0 && count > quantity) return true;

  const interval = Math.max(0, Math.floor(Number(swap.interval) || 0));
  if (quantity > 1 && interval > 0) {
    const maxLength = resolveStreamingMaxLength(swap.source_asset, swap.target_asset, mimir);
    if (interval * quantity > maxLength) return true;
  }
  return false;
}
