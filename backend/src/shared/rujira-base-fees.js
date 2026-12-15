import { createHash } from 'node:crypto';
import { query } from '../db/pool.js';
import { upsertRows } from '../db/sql.js';
import { config } from '../lib/config.js';
import { chunkArray, safeNumber, sleep, toIsoString } from '../lib/utils.js';
import { fetchMidgard, fetchMidgardHealth } from './midgard.js';
import { isProviderRateLimitError } from '../../../shared/provider-policy.js';
import { loadRujiraRunePrices } from './rujira-rune-prices.js';
import { fetchThorchainRpc } from './rpc.js';
import { requestFromProviders } from '../lib/provider-client.js';
import { providerLifecycleHooks } from './provider-cooldown.js';
import { concurrentBatchWindows } from '../lib/concurrent-batches.js';
import { hasThorchainProviderPair } from '../../../shared/thorchain-provider-pool.js';
import { RUJIRA_VS_CONTRACTS } from '../../../shared/rujira-contracts.js';
import { notifyAppLayerPreview, notifyWorkWake } from './live-events.js';
import { getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';

const APP_LAYER_PREVIEW_MAX_BYTES = 1_200;

const ACTION_SYNC_KEY = RUJIRA_VS_CONTRACTS[0].syncKey;
export const RUJIRA_BASE_FEE_WS_SYNC_KEY = 'rujira-base-fee-ws:v1';
const SWAP_CONTRACTS = new Set(RUJIRA_VS_CONTRACTS.filter(row => row.kind === 'swap').map(row => row.address));
const ARB_CONTRACTS = new Set(RUJIRA_VS_CONTRACTS.filter(row => row.kind === 'arb').map(row => row.address));
const ALL_VS_CONTRACTS = new Set(RUJIRA_VS_CONTRACTS.map(row => row.address));
const PARSER_VERSION = 3;
const ACTION_PAGE_LIMIT = 50;
const RPC_REQUEST_TIMEOUT_MS = 10000;
const HISTORICAL_ACTION_RETRY_MS = 60 * 60 * 1000;
const HISTORICAL_ACTION_MAX_RETRY_MS = 24 * 60 * 60 * 1000;
const MIDGARD_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function historicalBackfillRetryDelayMs(consecutiveErrors) {
  const step = Math.max(0, Math.min(5, Math.trunc(Number(consecutiveErrors) || 1) - 1));
  return Math.min(HISTORICAL_ACTION_MAX_RETRY_MS, HISTORICAL_ACTION_RETRY_MS * (2 ** step));
}
const WS_COVERAGE_FRESH_MS = 45_000;
// Midgard scans every block from the forward floor to its tip, so a contract
// idle for weeks answers slowly (about 20 s for 600,000 blocks) until its
// watermark is moved up; see FORWARD_WATERMARK_LAG_BLOCKS.
const FORWARD_ACTION_TIMEOUT_MS = 30_000;
// Kept behind Midgard's reported height when an empty scan advances the watermark.
const FORWARD_WATERMARK_LAG_BLOCKS = 1000;

export const BASE_LAYER_REVENUE_COLLECTOR =
  'thor1txum04wp8ykqudphxy9prtwsd9jpcm2kwdaxctxeeyr6g0r0we9qpfdktr';
export const RUJI_SWAP_REVENUE_COLLECTOR =
  'thor1mcy9jtp4kzl8q2lvdgfgsl8jvqrf504uphkf0pz2p9wud8tsntesjvccew';
export const RUJIRA_THORCHAIN_SWAP_CONTRACT =
  'thor1n5a08r0zvmqca39ka2tgwlkjy9ugalutk7fjpzptfppqcccnat2ska5t4g';

const KNOWN_REVENUE_COLLECTORS = Object.freeze({
  [BASE_LAYER_REVENUE_COLLECTOR]: 'Base Layer collector',
  [RUJI_SWAP_REVENUE_COLLECTOR]: 'RUJI Swap collector',
  thor1gm8q2gr25nzzsxzdp2mpja4hyvyhjlr4s6krcsgv2y953uu0js3qhwpus7: 'RUJI Trade collector',
  thor1jduxxzpyyvrgzx7zcnl7e5cdj34tnq5jxy00a4wp86szye25dndq575c0y: 'Other Core Apps collector',
  thor132u9qpm9gfdqtgwxwl8ty409s6zmewfrum2k6wvtvtyphdn5urzsej764l: 'RUJI Index collector'
});

const BASE_FEE_EVENT_KEY_VERSION = 'rujira-base-fee:v2';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalKeyPart(value) {
  return String(value ?? '')
    .trim()
    .replaceAll('%', '%25')
    .replaceAll('|', '%7C');
}

function normalizeBaseRuneAmount(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return '';
  return text.replace(/^0+(?=\d)/, '');
}

function normalizeRujiraBaseFeeIdentity(input, fallback = '') {
  const height = Math.trunc(safeNumber(input?.height, 0));
  const swapId = String(input?.swap_id || '').trim().toUpperCase();
  const pool = normalizeAsset(input?.pool);
  const toAddress = String(input?.to_address || '').trim().toLowerCase();
  const memo = String(input?.memo || '').trim();
  const liquidityFeeBase = normalizeBaseRuneAmount(input?.liquidity_fee_base);
  const identifier = swapId || String(fallback || '').trim();
  const canonicalKey = height > 0 && identifier
    ? [
        BASE_FEE_EVENT_KEY_VERSION,
        height,
        canonicalKeyPart(identifier),
        canonicalKeyPart(pool),
        canonicalKeyPart(toAddress),
        canonicalKeyPart(memo),
        canonicalKeyPart(liquidityFeeBase || '0')
      ].join('|')
    : '';

  return {
    canonical_key: canonicalKey,
    height,
    swap_id: swapId,
    pool,
    chain: String(input?.chain || '').trim().toUpperCase(),
    from_address: String(input?.from_address || '').trim().toLowerCase(),
    to_address: toAddress,
    memo,
    liquidity_fee_base: liquidityFeeBase
  };
}

function makeLegacySourceProvenance(contextOrigin, sourceEventKey) {
  return {
    legacy: {
      context_origin: String(contextOrigin || ''),
      source_event_key: String(sourceEventKey || '')
    }
  };
}

function getAttr(event, key) {
  return event?.attributes?.find((attr) => attr?.key === key)?.value || '';
}

function attrsToObject(event) {
  const output = {};
  for (const attr of event?.attributes || []) {
    if (!attr?.key) continue;
    output[attr.key] = attr.value || '';
  }
  return output;
}

function parseDateNs(ns) {
  try {
    if (ns === undefined || ns === null || ns === '') return null;
    return new Date(Number(BigInt(String(ns)) / 1_000_000n));
  } catch {
    return null;
  }
}

function dateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
}

function addDays(value, days) {
  const date = new Date(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

function baseRuneToNumber(value) {
  try {
    return Number(BigInt(String(value || '0'))) / 1e8;
  } catch {
    return 0;
  }
}

function roundNumber(value, decimals = 8) {
  const numeric = Number(value) || 0;
  const factor = 10 ** decimals;
  return Math.round((numeric + Number.EPSILON) * factor) / factor;
}

function truncateValue(value, maxLength = 180) {
  const text = String(value || '');
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function compactEvent(event) {
  const attrs = attrsToObject(event);
  const keys = [
    '_contract_address',
    'amount',
    'base',
    'bid',
    'borrower',
    'coin',
    'denom',
    'delegate',
    'from',
    'memo',
    'min_return',
    'mode',
    'offer',
    'pool',
    'price',
    'quote',
    'rate',
    'returned',
    'side',
    'to'
  ];
  return {
    type: event?.type || '',
    attrs: Object.fromEntries(
      keys
        .filter((key) => attrs[key] !== undefined)
        .map((key) => [key, truncateValue(attrs[key])])
    )
  };
}

function denomToThorAsset(denom) {
  const raw = String(denom || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw === 'rune') return 'THOR.RUNE';
  if (raw.startsWith('x/ghost-vault/')) return denomToThorAsset(raw.slice('x/ghost-vault/'.length));
  if (raw.startsWith('x/')) return `THOR.${raw.slice(2).toUpperCase()}`;
  if (raw.startsWith('thor.')) return raw.toUpperCase();
  if (raw.includes('-')) return raw.toUpperCase();
  return `THOR.${raw.toUpperCase()}`;
}

function normalizeAsset(value) {
  return String(value || '').trim().toUpperCase().replaceAll('~', '-');
}

function parseAmountDenom(value) {
  const match = String(value || '').trim().match(/^(\d+)([A-Za-z0-9./_~-].*)$/);
  if (!match) {
    return null;
  }
  return {
    amount: match[1],
    denom: match[2].toLowerCase(),
    asset: denomToThorAsset(match[2])
  };
}

function parseCoin(value) {
  const match = String(value || '').trim().match(/^(\d+)\s+(.+)$/);
  if (!match) {
    return null;
  }
  return {
    amount: match[1],
    asset: match[2]
  };
}

function memoAmountMatchesCoin(memoAmount, coin) {
  const amount = parseAmountDenom(memoAmount);
  const parsedCoin = parseCoin(coin);
  if (!amount || !parsedCoin) {
    return false;
  }
  return amount.amount === parsedCoin.amount && normalizeAsset(amount.asset) === normalizeAsset(parsedCoin.asset);
}

function collectRevenueRuns(events) {
  return events
    .filter((event) => event?.type === 'wasm-rujira-revenue/run')
    .map((event) => ({
      contract: getAttr(event, '_contract_address'),
      denom: getAttr(event, 'denom'),
      mode: getAttr(event, 'mode'),
      event: compactEvent(event)
    }));
}

function collectThorchainSwapMemos(events) {
  return events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event?.type === 'wasm-rujira-thorchain-swap/swap')
    .filter(({ event }) => SWAP_CONTRACTS.has(getAttr(event, '_contract_address')))
    .map(({ event, index }) => ({
      index,
      swap_contract: getAttr(event, '_contract_address'),
      memo: getAttr(event, 'memo'),
      amount: getAttr(event, 'amount'),
      ammFee: getAttr(event, 'amm_fee'),
      reserveFee: getAttr(event, 'reserve_fee'),
      minReturn: getAttr(event, 'min_return'),
      returned: getAttr(event, 'returned'),
      event: compactEvent(event)
    }))
    .filter((row) => row.memo && !row.memo.startsWith('%%skipped%%'));
}

function collectEventsByPrefix(events, prefix) {
  return events
    .filter((event) => String(event?.type || '').startsWith(prefix))
    .map((event) => ({
      type: event.type,
      contract: getAttr(event, '_contract_address'),
      event: compactEvent(event)
    }));
}

function lastContract(rows) {
  return [...rows].reverse().find((row) => row.contract)?.contract || '';
}

function sourceLabelForClassification(classification, contract) {
  if (KNOWN_REVENUE_COLLECTORS[contract]) {
    return KNOWN_REVENUE_COLLECTORS[contract];
  }
  if (classification === 'fin_base_layer_execution') {
    return contract ? `RUJI Trade / FIN ${contract.slice(0, 12)}...` : 'RUJI Trade / FIN';
  }
  if (classification === 'ghost_base_layer_execution') {
    return contract ? `Ghost ${contract.slice(0, 12)}...` : 'Ghost';
  }
  if (classification === 'app_layer_contract_execution') {
    return contract ? `Rujira app ${contract.slice(0, 12)}...` : 'Rujira app';
  }
  if (classification === 'direct_ruji_swap_excluded') {
    return 'Direct RUJI Swap path';
  }
  return classification.replaceAll('_', ' ');
}

function classifyContext({ revenueRuns, finEvents, ghostEvents, appEvents }) {
  if (revenueRuns.length) {
    const rujiSwapRun = revenueRuns.find((run) => run.contract === RUJI_SWAP_REVENUE_COLLECTOR);
    if (rujiSwapRun) {
      return {
        classification: 'ruji_swap_revenue_excluded',
        included: false,
        source_contract: rujiSwapRun.contract,
        source_label: KNOWN_REVENUE_COLLECTORS[rujiSwapRun.contract],
        source_denom: rujiSwapRun.denom || ''
      };
    }

    const knownRun = [...revenueRuns].reverse().find((run) => KNOWN_REVENUE_COLLECTORS[run.contract]) || revenueRuns.at(-1);
    const classification = knownRun.contract === BASE_LAYER_REVENUE_COLLECTOR
      ? 'base_collector_conversion'
      : 'app_revenue_conversion';
    return {
      classification,
      included: true,
      source_contract: knownRun.contract || '',
      source_label: KNOWN_REVENUE_COLLECTORS[knownRun.contract] || sourceLabelForClassification(classification, knownRun.contract),
      source_denom: knownRun.denom || ''
    };
  }

  if (finEvents.length) {
    const contract = lastContract(finEvents);
    return {
      classification: 'fin_base_layer_execution',
      included: true,
      source_contract: contract,
      source_label: sourceLabelForClassification('fin_base_layer_execution', contract),
      source_denom: ''
    };
  }

  if (ghostEvents.length) {
    const contract = lastContract(ghostEvents);
    return {
      classification: 'ghost_base_layer_execution',
      included: true,
      source_contract: contract,
      source_label: sourceLabelForClassification('ghost_base_layer_execution', contract),
      source_denom: ''
    };
  }

  const otherContract = lastContract(appEvents);
  if (otherContract) {
    return {
      classification: 'app_layer_contract_execution',
      included: true,
      source_contract: otherContract,
      source_label: sourceLabelForClassification('app_layer_contract_execution', otherContract),
      source_denom: ''
    };
  }

  return {
    classification: 'direct_ruji_swap_excluded',
    included: false,
    source_contract: RUJIRA_THORCHAIN_SWAP_CONTRACT,
    source_label: 'Direct RUJI Swap path',
    source_denom: ''
  };
}

function inferMemoContexts(events, origin) {
  const memos = collectThorchainSwapMemos(events);
  if (!memos.length) {
    return [];
  }

  let previousMemoIndex = -1;
  return memos.map((memo) => {
    const windowEvents = events.slice(previousMemoIndex + 1, memo.index + 1);
    previousMemoIndex = memo.index;
    const contextEvents = windowEvents.length > 1 ? windowEvents : events;
    const revenueRuns = collectRevenueRuns(contextEvents);
    const finEvents = collectEventsByPrefix(contextEvents, 'wasm-rujira-fin/');
    const ghostEvents = [
      ...collectEventsByPrefix(contextEvents, 'wasm-rujira-ghost-vault/'),
      ...collectEventsByPrefix(contextEvents, 'wasm-rujira-ghost-mint/'),
      ...collectEventsByPrefix(contextEvents, 'wasm-rujira-ghost-credit/')
    ];
    const appEvents = contextEvents
      .filter((event) => String(event?.type || '').startsWith('wasm-rujira-'))
      .filter((event) => event.type !== 'wasm-rujira-thorchain-swap/swap')
      .filter((event) => event.type !== 'wasm-rujira-revenue/run')
      .map((event) => ({
        type: event.type,
        contract: getAttr(event, '_contract_address'),
        event: compactEvent(event)
      }));
    const classification = classifyContext({ revenueRuns, finEvents, ghostEvents, appEvents });

    return {
      origin,
      swap_contract: memo.swap_contract,
      memo: memo.memo,
      amount: memo.amount,
      classification: classification.classification,
      included: classification.included,
      source_contract: classification.classification === 'direct_ruji_swap_excluded' ? memo.swap_contract : classification.source_contract,
      source_label: classification.source_label,
      source_denom: classification.source_denom,
      context_json: {
        memo,
        revenueRuns,
        finEvents: finEvents.slice(0, 8),
        ghostEvents: ghostEvents.slice(0, 8),
        appEvents: appEvents.slice(0, 8)
      }
    };
  });
}

// The v2 arb contract emits a native transaction ID, not the swap memo used by
// the older VS. Bind one FIN lot and arb_swap action to that ID within the same
// execution event stream. Missing/ambiguous evidence stays uncounted.
function inferArbContexts(events, origin, height) {
  const contexts = [];
  const boundaries = new Map();
  for (let index = 0; index < events.length; index += 1) {
    const marker = events[index];
    const contract = getAttr(marker, '_contract_address');
    const txId = getAttr(marker, 'native_tx_id').toUpperCase();
    if (marker.type !== 'wasm' || !ARB_CONTRACTS.has(contract) || !txId) continue;
    const window = events.slice(boundaries.get(contract) || 0, index);
    boundaries.set(contract, index + 1);
    if (!/^[A-F0-9]{64}$/.test(txId) || !/^\d+$/.test(getAttr(marker, 'native_index'))) continue;
    const actions = window.filter(event => event.type === 'wasm'
      && getAttr(event, '_contract_address') === contract && getAttr(event, 'action') === 'arb_swap');
    if (actions.length !== 1 || Number(getAttr(actions[0], 'height')) !== Number(height)) continue;
    const market = getAttr(actions[0], 'fin');
    const lots = window.filter(event => event.type === 'wasm-rujira-fin/arb_lot'
      && getAttr(event, '_contract_address') === market && getAttr(event, 'provider') === contract);
    if (!market || lots.length !== 1 || !parseAmountDenom(getAttr(lots[0], 'offer'))) continue;
    contexts.push({ origin, swap_contract: contract, native_tx_id: txId,
      amount: getAttr(lots[0], 'offer'), memo: '',
      classification: 'fin_base_layer_execution', included: true,
      source_contract: market, source_label: sourceLabelForClassification('fin_base_layer_execution', market),
      source_denom: parseAmountDenom(getAttr(lots[0], 'offer')).denom,
      context_json: { arb: { contract, market, native_tx_id: txId,
        native_index: getAttr(marker, 'native_index'), offer: getAttr(lots[0], 'offer'),
        ask: getAttr(lots[0], 'ask') } }
    });
  }
  return contexts;
}

function mergeAmbiguousContexts(candidates) {
  const includedCandidates = candidates.filter((candidate) => candidate.included);
  const excludedCandidates = candidates.filter((candidate) => !candidate.included);
  const included = includedCandidates.length > 0 && excludedCandidates.length === 0;
  const contracts = [...new Set(candidates.map((candidate) => candidate.source_contract).filter(Boolean))];
  const labels = [...new Set(candidates.map((candidate) => candidate.source_label).filter(Boolean))];

  return {
    origin: candidates.map((candidate) => candidate.origin).join(','),
    memo: candidates[0]?.memo || '',
    amount: '',
    classification: included ? 'mixed_app_layer_context' : 'mixed_or_excluded_context',
    included,
    source_contract: contracts[0] || '',
    source_label: labels.length ? labels.join(' / ') : 'Mixed Rujira context',
    source_denom: '',
    context_json: {
      ambiguous: true,
      candidates: candidates.map((candidate) => ({
        origin: candidate.origin,
        amount: candidate.amount,
        classification: candidate.classification,
        included: candidate.included,
        source_contract: candidate.source_contract,
        source_label: candidate.source_label,
        source_denom: candidate.source_denom
      }))
    }
  };
}

function pickContextForSwap(finalSwap, candidates, idContextMap) {
  const byId = idContextMap.get(finalSwap.id);
  if (byId) {
    return byId;
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  const includedCandidates = candidates.filter((candidate) => candidate.included);
  if (includedCandidates.length === 1 && includedCandidates.length === candidates.length) {
    return includedCandidates[0];
  }
  return mergeAmbiguousContexts(candidates);
}

export function parseRujiraBaseFeeBlock(height, blockResults, options = {}) {
  const result = blockResults?.result || blockResults || {};
  const txsResults = Array.isArray(result.txs_results) ? result.txs_results : [];
  const finalizeEvents = Array.isArray(result.finalize_block_events) ? result.finalize_block_events : [];
  const contexts = [];

  for (const [index, tx] of txsResults.entries()) {
    if (Number(tx?.code || 0) !== 0) continue;
    contexts.push(...inferMemoContexts(tx?.events || [], `tx_${index}`),
      ...inferArbContexts(tx?.events || [], `tx_${index}`, height));
  }

  contexts.push(...inferMemoContexts(finalizeEvents, 'finalize_block'),
    ...inferArbContexts(finalizeEvents, 'finalize_block', height));

  const finalSwaps = finalizeEvents
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event?.type === 'swap')
    .map(({ event, index }) => {
      const attrs = attrsToObject(event);
      return {
        index,
        id: attrs.id || '',
        memo: attrs.memo || '',
        from: attrs.from || '',
        attrs,
        event
      };
    })
    .filter((row) => ALL_VS_CONTRACTS.has(row.from))
    .filter((row) => row.memo);

  const candidatesByMemo = new Map();
  const arbCandidatesById = new Map();
  for (const context of contexts) {
    const map = context.native_tx_id ? arbCandidatesById : candidatesByMemo;
    const key = `${context.swap_contract}|${context.native_tx_id || context.memo}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(context);
  }

  const idContextMap = new Map();
  for (const finalSwap of finalSwaps) {
    const idKey = `${finalSwap.from}|${finalSwap.id.toUpperCase()}`;
    const isArb = ARB_CONTRACTS.has(finalSwap.from);
    const candidates = (isArb ? arbCandidatesById.get(idKey)
      : candidatesByMemo.get(`${finalSwap.from}|${finalSwap.memo}`)) || [];
    const matching = candidates.filter(candidate => memoAmountMatchesCoin(candidate.amount, finalSwap.attrs.coin));
    if (matching.length === 1 && finalSwap.id && (!isArb || candidates.length === 1)) {
      idContextMap.set(idKey, matching[0]);
    }
  }

  const blockTime = options.blockTime || null;
  const parsedEvents = [];
  const warnings = [];

  for (const finalSwap of finalSwaps) {
    const idKey = `${finalSwap.from}|${finalSwap.id.toUpperCase()}`;
    const isArb = ARB_CONTRACTS.has(finalSwap.from);
    const candidates = (isArb ? arbCandidatesById.get(idKey)
      : candidatesByMemo.get(`${finalSwap.from}|${finalSwap.memo}`)) || [];
    if (!candidates.length || (isArb && !idContextMap.has(idKey))) {
      continue;
    }

    const context = pickContextForSwap({ ...finalSwap, id: idKey }, candidates, idContextMap);
    if (context?.context_json?.ambiguous) {
      warnings.push({
        height,
        type: 'ambiguous_memo_context',
        memo: finalSwap.memo,
        swap_id: finalSwap.id,
        candidate_count: candidates.length
      });
    }

    const sourceEventKey = sha256([
      height,
      finalSwap.index,
      finalSwap.id,
      finalSwap.attrs.pool || '',
      finalSwap.attrs.coin || '',
      finalSwap.memo,
      finalSwap.attrs.liquidity_fee_in_rune || '0'
    ].join('|'));
    const identity = normalizeRujiraBaseFeeIdentity({
      height,
      swap_id: finalSwap.id,
      pool: finalSwap.attrs.pool,
      chain: finalSwap.attrs.chain,
      from_address: finalSwap.attrs.from,
      to_address: finalSwap.attrs.to,
      memo: finalSwap.memo,
      liquidity_fee_base: finalSwap.attrs.liquidity_fee_in_rune || '0'
    }, `legacy:${sourceEventKey}`);
    const feeBase = identity.liquidity_fee_base || '0';

    parsedEvents.push({
      event_key: identity.canonical_key,
      canonical_key: identity.canonical_key,
      height: identity.height,
      block_time: blockTime,
      swap_id: identity.swap_id,
      pool: identity.pool,
      chain: identity.chain,
      from_address: identity.from_address,
      to_address: identity.to_address,
      coin: finalSwap.attrs.coin || '',
      memo: identity.memo,
      liquidity_fee_base: feeBase,
      liquidity_fee_rune: baseRuneToNumber(feeBase),
      rune_price_usd: 0,
      liquidity_fee_usd: 0,
      classification: context.classification,
      included: Boolean(context.included),
      source_contract: context.source_contract || '',
      source_label: context.source_label || '',
      source_denom: context.source_denom || '',
      context_origin: context.origin || '',
      source: 'legacy',
      source_provenance: makeLegacySourceProvenance(context.origin, sourceEventKey),
      raw_event: compactEvent(finalSwap.event),
      context_json: {
        ...(context.context_json || {}),
        source: 'legacy',
        source_event_key: sourceEventKey
      }
    });
  }

  return {
    events: parsedEvents,
    scan: {
      height,
      parser_version: PARSER_VERSION,
      context_count: contexts.length,
      final_rujira_swap_count: finalSwaps.length,
      matched_event_count: parsedEvents.length,
      included_event_count: parsedEvents.filter((event) => event.included).length,
      excluded_event_count: parsedEvents.filter((event) => !event.included).length,
      warnings,
      contexts: contexts.map((context) => ({
        origin: context.origin,
        memo: context.memo,
        amount: context.amount,
        classification: context.classification,
        included: context.included,
        source_contract: context.source_contract,
        source_label: context.source_label,
        source_denom: context.source_denom
      }))
    }
  };
}

function normalizeMidgardAction(action) {
  const actionDate = parseDateNs(action?.date);
  const txId = String(action?.in?.[0]?.txID || action?.out?.[0]?.txID || '').trim();
  const memo = String(action?.metadata?.swap?.memo || '').trim();
  const actionKey = sha256(JSON.stringify({
    height: action?.height,
    date: action?.date,
    txId,
    memo,
    in: action?.in || [],
    out: action?.out || []
  }));

  return {
    action_key: actionKey,
    height: Number(action?.height) || 0,
    action_date: actionDate ? actionDate.toISOString() : null,
    tx_id: txId,
    memo,
    status: String(action?.status || ''),
    raw_action: action || {}
  };
}

async function fetchRujiraSwapActionPage(nextPageToken = '', contract = RUJIRA_VS_CONTRACTS[0]) {
  const params = new URLSearchParams({
    address: contract.address,
    type: 'swap',
    limit: String(ACTION_PAGE_LIMIT)
  });
  if (nextPageToken) {
    params.set('nextPageToken', nextPageToken);
  } else {
    params.set('offset', '0');
  }

  return fetchMidgard(`/actions?${params.toString()}`, {
    bases: config.rujiraBaseFeesMidgardUrls,
    timeoutMs: FORWARD_ACTION_TIMEOUT_MS,
    validateResponse: (_path, data) => !Array.isArray(data?.actions)
  });
}

async function fetchRujiraSwapActionForwardPage({ fromHeight = 0, prevPageToken = '' } = {}, contract = RUJIRA_VS_CONTRACTS[0]) {
  const params = new URLSearchParams({
    address: contract.address,
    type: 'swap',
    limit: String(ACTION_PAGE_LIMIT)
  });
  if (prevPageToken) {
    params.set('prevPageToken', prevPageToken);
  } else {
    params.set('fromHeight', String(Math.max(1, Math.trunc(Number(fromHeight) || 1))));
  }

  return fetchMidgard(`/actions?${params.toString()}`, {
    bases: config.rujiraBaseFeesMidgardUrls,
    timeoutMs: FORWARD_ACTION_TIMEOUT_MS,
    validateResponse: (_path, data) => !Array.isArray(data?.actions)
  });
}

async function fetchRujiraMidgardHeight(client = null, options = {}) {
  const health = await (options.fetchMidgardHealth || fetchMidgardHealth)(client, {
    bases: config.rujiraBaseFeesMidgardUrls,
    ...(options.now ? { now: options.now } : {})
  });
  return health?.inSync === false ? 0 : Number(health?.lastAggregated?.height) || 0;
}

function createHttpError(message, details = {}) {
  const error = new Error(message);
  error.status = details.status || 0;
  error.url = details.url || '';
  error.body = details.body || '';
  return error;
}

export const isRujiraBaseFeeProviderRateLimit = isProviderRateLimitError;

async function fetchJsonFromBases(bases, pathname, params = {}) {
  return fetchThorchainRpc(pathname, params, { rpcUrls: bases,
    timeoutMs: RPC_REQUEST_TIMEOUT_MS, cooldownScope: 'rujira-base-fees' });
}

export async function fetchRujiraBaseFeeRpcBlockResults(height) {
  return fetchJsonFromBases(config.rujiraBaseFeesRpcUrls, '/block_results', {
    height: String(height)
  });
}

export function parseRujiraBaseFeeRpcBatchResponse(payload, heights) {
  const entries = Array.isArray(payload)
    ? payload
    : heights.length === 1 && payload && typeof payload === 'object'
      ? [payload]
      : null;
  if (!entries) {
    throw createHttpError('Invalid JSON-RPC batch response: expected an array');
  }

  const responses = new Map(entries.map((entry) => [String(entry?.id || ''), entry]));
  return heights.map((value) => {
    const height = Math.max(1, Math.trunc(Number(value) || 1));
    const response = responses.get(String(height));
    if (!response) {
      return {
        height,
        error: createHttpError(`RPC batch response is missing height ${height}`)
      };
    }
    if (response.error || !response.result) {
      const message = response.error?.message || 'missing result';
      return {
        height,
        error: createHttpError(`RPC batch error for height ${height}: ${message}`, {
          body: JSON.stringify(response.error || {}).slice(0, 240)
        })
      };
    }
    if (Number(response.result.height) !== height) return { height,
      error: createHttpError(`RPC batch returned a different block height for ${height}`) };
    return { height, payload: response };
  });
}

export async function fetchRujiraBaseFeeRpcBlockResultsBatch(heights, options = {}) {
  const normalizedHeights = [...new Set(
    (Array.isArray(heights) ? heights : [])
      .map((height) => Math.max(0, Math.trunc(Number(height) || 0)))
      .filter((height) => height > 0)
  )];
  if (!normalizedHeights.length) return [];

  const requests = normalizedHeights.map((height) => ({
    jsonrpc: '2.0',
    id: String(height),
    method: 'block_results',
    params: { height: String(height) }
  }));
  const payload = await requestFromProviders({
    bases: config.rujiraBaseFeesRpcUrls, path: '/', timeoutMs: RPC_REQUEST_TIMEOUT_MS,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'x-client-id': config.providerClientId },
    request: { method: 'POST', body: JSON.stringify(requests), signal: options.signal },
    ...providerLifecycleHooks({ scope: 'rujira-base-fees' })
  });
  return parseRujiraBaseFeeRpcBatchResponse(payload, normalizedHeights);
}

async function loadActionSyncState(client, syncKey = ACTION_SYNC_KEY) {
  const { rows } = await client.query(
    `select sync_key, next_page_token, complete, rate_limited_until, updated_at, stats_json, ws_verified_height
     from rujira_base_fee_sync_state
     where sync_key = $1
     limit 1`,
    [syncKey]
  );
  return rows[0] || null;
}

async function loadRujiraBaseFeeWsState(client) {
  if (!client || typeof client.query !== 'function') return null;
  try {
    const { rows } = await client.query(
      `select ws_verified_height, stats_json, updated_at
       from rujira_base_fee_sync_state
       where sync_key = $1
       limit 1`,
      [RUJIRA_BASE_FEE_WS_SYNC_KEY]
    );
    return rows[0] || null;
  } catch {
    return null;
  }
}

async function saveActionSyncState(client, payload, syncKey = ACTION_SYNC_KEY) {
  const row = {
    sync_key: syncKey,
    next_page_token: payload.next_page_token || '',
    complete: Boolean(payload.complete),
    rate_limited_until: payload.rate_limited_until || null,
    updated_at: new Date().toISOString(),
    stats_json: payload.stats_json || {}
  };
  if (payload.ws_verified_height !== undefined) {
    row.ws_verified_height = Math.max(0, Math.trunc(Number(payload.ws_verified_height) || 0));
  }
  await upsertRows(client, 'rujira_base_fee_sync_state', [row], {
    conflictColumns: ['sync_key'],
    jsonColumns: ['stats_json']
  });
}

function blockHasCompleteTxEvents(rawBlock) {
  if (!rawBlock || typeof rawBlock !== 'object') return true;
  const finalize = rawBlock.result_finalize_block || rawBlock.result_end_block;
  if (!finalize || typeof finalize !== 'object') return true;
  const txResults = finalize.tx_results ?? finalize.txs_results;
  const blockTxs = rawBlock.block?.data?.txs;
  const txEventsComplete = Array.isArray(txResults)
    && txResults.every((tx) => Number(tx?.code || 0) !== 0 || Array.isArray(tx?.events));
  return Array.isArray(finalize.events)
    && txEventsComplete
    && (!Array.isArray(blockTxs) || blockTxs.length === txResults.length);
}

export async function resetRujiraBaseFeeWsCoverage(client) {
  if (!client || typeof client.query !== 'function') return;
  await client.query(
    `update rujira_base_fee_sync_state
     set stats_json = jsonb_set(
           jsonb_set(coalesce(stats_json, '{}'::jsonb), '{contiguous_blocks}', '0'::jsonb, true),
           '{generation}',
           to_jsonb(coalesce((stats_json->>'generation')::bigint, 0) + 1),
           true
         ),
         updated_at = now()
     where sync_key = $1`,
    [RUJIRA_BASE_FEE_WS_SYNC_KEY]
  );
}

function isLiveWsBaseFeeSource(source, options = {}) {
  if (options.liveWs === false) return false;
  if (options.liveWs === true) return true;
  const normalized = String(source || 'liquify-ws').trim().toLowerCase();
  return normalized === 'ws' || normalized === 'liquify-ws' || normalized.endsWith('-ws');
}

async function readCachedSpotRunePrice(client) {
  try {
    const coreModel = await getThorNodeCoreSnapshot({
      client,
      allowStale: true,
      cache: false
    });
    const rawTor = Number(coreModel?.payload?.network?.rune_price_in_tor);
    if (!Number.isFinite(rawTor) || rawTor <= 0) {
      return { spotRunePriceUsd: null, spotPriceAsOf: null };
    }
    const spotPriceAsOf = toIsoString(
      coreModel?.payload?.field_meta?.network?.fetched_at
        || coreModel?.payload?.updated_at
        || coreModel?.sourceUpdatedAt
        || coreModel?.payload?.source_updated_at
        || coreModel?.payload?.as_of
        || coreModel?.publishedAt
        || coreModel?.generatedAt
    );
    return {
      spotRunePriceUsd: roundNumber(rawTor / 1e8, 8),
      spotPriceAsOf
    };
  } catch {
    return { spotRunePriceUsd: null, spotPriceAsOf: null };
  }
}

function buildBaseFeePreviewSummary(result, events) {
  const includedEvents = (Array.isArray(events) ? events : []).filter((event) => event.included);
  const pools = [...new Set(
    includedEvents.map((event) => String(event.pool || '').trim()).filter(Boolean)
  )].slice(0, 6);
  const routes = [...new Set(
    includedEvents
      .map((event) => String(event.source_label || event.classification || '').trim())
      .filter(Boolean)
  )].slice(0, 6);
  const baseSummary = {
    event_count: result.includedEvents,
    total_events: result.events,
    liquidity_fee_rune: roundNumber(result.includedFeeRune, 8),
    pools,
    routes
  };
  const compactEvents = includedEvents.slice(0, 4).map((event) => ({
    event_key: String(event.event_key || '').slice(0, 64),
    swap_id: String(event.swap_id || '').slice(0, 64),
    pool: String(event.pool || '').slice(0, 32),
    source_label: String(event.source_label || event.classification || '').slice(0, 40),
    liquidity_fee_rune: roundNumber(event.liquidity_fee_rune, 8)
  }));
  const withEvents = { ...baseSummary, events: compactEvents };
  if (Buffer.byteLength(JSON.stringify(withEvents), 'utf8') <= 900) {
    return withEvents;
  }
  return baseSummary;
}

async function emitBaseFeeLivePreview(client, result, events, options = {}) {
  const readSpot = options.readSpotRunePrice || readCachedSpotRunePrice;
  const notifyPreview = options.notifyAppLayerPreview || notifyAppLayerPreview;
  const notifyWake = options.notifyWorkWake || notifyWorkWake;
  const spot = await readSpot(client);
  const summary = buildBaseFeePreviewSummary(result, events);

  await notifyPreview(client, {
    height: result.height,
    kind: 'base_fee',
    blockTime: result.blockTime,
    spotRunePriceUsd: spot?.spotRunePriceUsd ?? null,
    spotPriceAsOf: spot?.spotPriceAsOf ?? null,
    summary
  }, {
    maxBytes: APP_LAYER_PREVIEW_MAX_BYTES,
    log: options.log
  });

  await notifyWake(client, {
    kind: 'app_layer',
    height: result.height,
    balanceDirty: true,
    contractDirty: false,
    dirtyCollectors: [],
    trigger: 'base_fee'
  }, {
    log: options.log
  });
}

/**
 * Transactionally persist any parsed Rujira base-fee events for a WebSocket
 * block and advance the contiguous WS-verified height watermark only on commit.
 * Designed for direct invocation from backend/src/listener.js.
 */
export async function recordRujiraBaseFeeWsBlock(client, parsedBlock = {}, options = {}) {
  const height = Math.trunc(Number(parsedBlock.height ?? parsedBlock.header?.height) || 0);
  const blockTime = toIsoString(parsedBlock.blockTime ?? parsedBlock.header?.blockTime ?? options.blockTime);
  if (height <= 0 || !blockTime) return null;
  const baseFeePayload = parsedBlock.baseFeePayload ?? parsedBlock.payload ?? null;
  const parsed = parsedBlock.parsed ?? parsedBlock.baseFees
    ?? (baseFeePayload ? parseRujiraBaseFeeBlock(height, baseFeePayload, { blockTime }) : { events: [], scan: {} });
  const complete = typeof parsedBlock.txEventsComplete === 'boolean'
    ? parsedBlock.txEventsComplete
    : blockHasCompleteTxEvents(parsedBlock.data ?? options.rawBlock);
  const runBody = async () => {
    if (Array.isArray(parsed?.events) && parsed.events.length > 0) {
      await saveParsedRujiraBaseFeeBlock(client, height, baseFeePayload, {
        parsed,
        blockTime,
        source: options.source || 'liquify-ws',
        persistEmpty: false
      });
    }
    const { rows } = await client.query(
      `insert into rujira_base_fee_sync_state as current (
         sync_key, next_page_token, complete, rate_limited_until, updated_at, stats_json, ws_verified_height
       )
       values (
         $1, '', true, null, now(),
         jsonb_build_object(
           'stream', 'rujira-base-fee-ws',
           'generation', 1,
           'contiguous_blocks', case when $4::boolean then 1 else 0 end,
           'contiguous_since_height', case when $4::boolean then $2::bigint else 0 end,
           'last_block_time', $3::text
         ),
         case when $4::boolean then $2::bigint else 0 end
       )
       on conflict (sync_key) do update set
         ws_verified_height = case
           when $4::boolean then greatest(current.ws_verified_height, $2::bigint)
           else current.ws_verified_height
         end,
         stats_json = jsonb_build_object(
           'stream', 'rujira-base-fee-ws',
           'generation', coalesce((current.stats_json->>'generation')::bigint, 1)
             + case when $4::boolean and $2::bigint = current.ws_verified_height + 1 then 0 else 1 end,
           'contiguous_blocks', case
             when $4::boolean and $2::bigint = current.ws_verified_height + 1
               then coalesce((current.stats_json->>'contiguous_blocks')::integer, 0) + 1
             when $4::boolean then 1
             else 0
           end,
           'contiguous_since_height', case
             when $4::boolean and $2::bigint = current.ws_verified_height + 1
               and coalesce((current.stats_json->>'contiguous_since_height')::bigint, 0) > 0
               then (current.stats_json->>'contiguous_since_height')::bigint
             when $4::boolean then $2::bigint
             else 0
           end,
           'last_block_time', $3::text
         ),
         updated_at = now()
       where $2::bigint > current.ws_verified_height or not $4::boolean
       returning ws_verified_height, stats_json`,
      [RUJIRA_BASE_FEE_WS_SYNC_KEY, height, blockTime, Boolean(complete)]
    );
    const state = rows[0] || {};
    const events = Array.isArray(parsed?.events) ? parsed.events : [];
    const includedEvents = events.filter((event) => event.included);
    return {
      height,
      blockTime,
      complete: Boolean(complete),
      events: events.length,
      includedEvents: includedEvents.length,
      includedFeeRune: includedEvents.reduce((sum, event) => sum + (Number(event.liquidity_fee_rune) || 0), 0),
      wsVerifiedHeight: Number(state.ws_verified_height) || (complete ? height : 0),
      generation: Number(state.stats_json?.generation) || 0,
      contiguousBlocks: Number(state.stats_json?.contiguous_blocks) || 0
    };
  };

  if (options.inTransaction) return runBody();
  await client.query('begin');
  let result;
  try {
    result = await runBody();
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }

  // Strictly post-commit after live WS persistence (never during backfill/repair).
  if (
    result.includedEvents > 0
    && isLiveWsBaseFeeSource(options.source, options)
    && (options.liveWakeEnabled ?? config.appLayerLiveWakeEnabled)
  ) {
    await emitBaseFeeLivePreview(client, result, parsed?.events || [], options);
  }

  return result;
}

function isBaseFeeWsCoverageHealthy(wsState, nowMs) {
  const wsHeight = Number(wsState?.ws_verified_height) || 0;
  const stats = wsState?.stats_json || {};
  const blockTimeMs = Date.parse(String(stats.last_block_time || ''));
  return Number(stats.contiguous_blocks) >= 2
    && wsHeight > 0
    && Number.isFinite(blockTimeMs)
    && blockTimeMs > 0
    && blockTimeMs <= nowMs
    && nowMs - blockTimeMs <= WS_COVERAGE_FRESH_MS;
}

function isCooldownActive(syncState) {
  const untilMs = Date.parse(String(syncState?.rate_limited_until || ''));
  return Number.isFinite(untilMs) && untilMs > Date.now();
}

async function upsertActionsAndBlocks(client, actions, contract = RUJIRA_VS_CONTRACTS[0]) {
  const rows = actions
    .map(normalizeMidgardAction)
    .filter((row) => row.height > 0);
  if (!rows.length) {
    return {
      actions: 0,
      heights: 0
    };
  }

  await upsertRows(client, 'rujira_base_fee_actions', rows, {
    conflictColumns: ['action_key'],
    jsonColumns: ['raw_action']
  });

  const blockByHeight = new Map();
  for (const row of rows) {
    const existing = blockByHeight.get(row.height);
    if (!existing || String(row.action_date || '') < String(existing.block_time || '')) {
      blockByHeight.set(row.height, {
        height: row.height,
        block_time: row.action_date,
        updated_at: new Date().toISOString()
      });
    }
  }

  await upsertRows(client, 'rujira_base_fee_blocks', [...blockByHeight.values()], {
    columns: ['height', 'block_time', 'updated_at'],
    conflictColumns: ['height'],
    updateColumns: ['block_time', 'updated_at']
  });

  // A block may already have been fetched by the v1 parser or the listener.
  // Requeue only candidate blocks whose stored parse predates v2 support.
  // A successful reparse persists this version, so overlapping pages are cheap.
  if (contract.key !== RUJIRA_VS_CONTRACTS[0].key) await client.query(
    `update rujira_base_fee_blocks
     set status = 'pending', next_retry_at = now(), error = '', updated_at = now()
     where height = any($1::bigint[]) and status = 'fetched'
       and coalesce((scan_json->>'parser_version')::integer, 0) < $2`,
    [[...blockByHeight.keys()], PARSER_VERSION]
  );

  return {
    actions: rows.length,
    heights: blockByHeight.size
  };
}

async function loadKnownCoverageHeight(client) {
  const { rows } = await client.query(
    `select greatest(
              coalesce((select max(height) from rujira_base_fee_actions), 0),
              coalesce((select max(height) from rujira_base_fee_blocks where status = 'fetched'), 0),
              coalesce((select max(height) from rujira_base_fee_events), 0)
            )::bigint as max_height`
  );
  return Math.max(0, Number(rows[0]?.max_height) || 0);
}

function actionHeightRange(actions) {
  const heights = actions
    .map((action) => Number(action?.height) || 0)
    .filter((height) => height > 0);
  return {
    min: heights.length ? Math.min(...heights) : 0,
    max: heights.length ? Math.max(...heights) : 0
  };
}

export async function ingestRujiraBaseFeeActionPages(client, options = {}) {
  const contract = RUJIRA_VS_CONTRACTS.find(row => row.key === (options.contractKey || RUJIRA_VS_CONTRACTS[0].key));
  if (!contract) throw new Error('Unknown Rujira VS deployment');
  const nowMs = Number(typeof options.now === 'function' ? options.now() : options.now ?? Date.now());
  const forwardOnly = contract.key !== RUJIRA_VS_CONTRACTS[0].key;
  const syncState = await loadActionSyncState(client, contract.syncKey);
  const saveState = payload => saveActionSyncState(client, payload, contract.syncKey);
  if (isCooldownActive(syncState)) {
    return {
      skipped: true,
      reason: 'provider_cooldown',
      rate_limited_until: toIsoString(syncState.rate_limited_until)
    };
  }

  const alreadyComplete = Boolean(syncState?.complete);
  const previousHeadCatchup = syncState?.stats_json?.head_catchup || {};
  const hasForwardState = previousHeadCatchup.direction === 'forward';
  const previousHeadCatchupToken = hasForwardState
    ? String(previousHeadCatchup.next_page_token || '')
    : '';
  const wsState = options.wsState !== undefined
    ? options.wsState
    : await loadRujiraBaseFeeWsState(client);
  const wsHeight = Math.max(0, Number(wsState?.ws_verified_height) || 0);
  const wsStats = wsState?.stats_json || {};
  const wsGeneration = Math.max(0, Number(wsStats.generation) || 0);
  const wsContiguousSince = Math.max(0, Number(wsStats.contiguous_since_height) || 0);
  const contractWsHeight = Math.max(0, Number(syncState?.ws_verified_height) || 0);
  const contractWsGeneration = Math.max(0, Number(syncState?.stats_json?.ws_generation) || 0);
  const lastReconcileMs = Date.parse(
    String(syncState?.stats_json?.last_midgard_reconciled_at || syncState?.updated_at || '')
  );
  const reconcileIntervalMs = Math.max(
    60_000,
    Number(options.reconcileIntervalMs) || MIDGARD_RECONCILE_INTERVAL_MS
  );
  const wsHealthy = isBaseFeeWsCoverageHealthy(wsState, nowMs);
  const wsContiguous = wsHealthy
    && wsGeneration > 0
    && wsGeneration === contractWsGeneration
    && contractWsHeight > 0
    && wsContiguousSince > 0
    && wsContiguousSince <= contractWsHeight;
  const withinReconcileWindow = Number.isFinite(lastReconcileMs)
    && nowMs >= lastReconcileMs
    && nowMs - lastReconcileMs < reconcileIntervalMs;
  const previousBackfill = syncState?.stats_json?.backfill || {};
  const previousBackfillRetryAt = Date.parse(String(previousBackfill.retry_after || ''));
  const previousBackfillErrors = Math.max(0, Math.trunc(Number(previousBackfill.consecutive_errors) || 0));
  const historicalRetryActive = Number.isFinite(previousBackfillRetryAt)
    && previousBackfillRetryAt > nowMs;
  const maxPages = alreadyComplete || forwardOnly
    ? 0
    : Math.max(0, Number(options.maxPages ?? config.rujiraBaseFeesMidgardMaxPages) || 0);
  const headWsGated = hasForwardState
    && previousHeadCatchup.complete === true
    && !previousHeadCatchupToken
    && !options.force
    && wsContiguous
    && withinReconcileWindow;

  if (headWsGated && (alreadyComplete || maxPages === 0 || historicalRetryActive)) {
    const verifiedHeight = Math.max(contractWsHeight, wsHeight);
    const preservedToken = alreadyComplete ? '' : String(syncState?.next_page_token || '');
    const preservedBackfill = alreadyComplete
      ? previousBackfill
      : {
          ...previousBackfill,
          skipped: historicalRetryActive ? 'provider_retry_cooldown' : ''
        };
    await saveState({
      next_page_token: preservedToken,
      complete: alreadyComplete,
      rate_limited_until: null,
      ws_verified_height: verifiedHeight,
      stats_json: {
        ...(syncState?.stats_json || {}),
        ...(alreadyComplete ? {} : { backfill: preservedBackfill }),
        ws_generation: wsGeneration,
        ws_verified_height: verifiedHeight
      }
    });
    return {
      contract: contract.key,
      skipped: true,
      reason: 'ws_contiguous',
      request_attempts: 0,
      pages: 0,
      actions: 0,
      heights: 0,
      head_catchup: { ...previousHeadCatchup, complete: true },
      ...(alreadyComplete ? {} : { backfill: preservedBackfill }),
      next_page_token: preservedToken,
      complete: alreadyComplete,
      mode: 'ws_gated',
      ws_verified_height: verifiedHeight,
      ws_generation: wsGeneration
    };
  }

  let nextPageToken = alreadyComplete ? '' : String(syncState?.next_page_token || '');
  let complete = alreadyComplete;
  const headMaxPages = Math.max(
    0,
    Number(options.headMaxPages ?? config.rujiraBaseFeesMidgardHeadMaxPages) || 0
  );
  const headLookbackBlocks = Math.max(
    1,
    Number(
      options.headLookbackBlocks ?? config.rujiraBaseFeesMidgardHeadLookbackBlocks
    ) || 1
  );
  const fetchPage = options.fetchPage || (token => fetchRujiraSwapActionPage(token, contract));
  const fetchForwardPage = options.fetchForwardPage || (request => fetchRujiraSwapActionForwardPage(request, contract));
  const fetchMidgardHeight = options.fetchMidgardHeight || (() => fetchRujiraMidgardHeight(client, {
    now: nowMs,
    fetchMidgardHealth: options.fetchMidgardHealth
  }));
  const sleepFn = options.sleepFn || sleep;
  const requestDelayMs = Math.max(
    0,
    Number(options.requestDelayMs ?? config.rujiraBaseFeesRequestDelayMs) || 0
  );
  const knownMaxHeight = forwardOnly ? 0 : await loadKnownCoverageHeight(client);
  // Midgard can traverse forward from a height with fromHeight/prevPageToken. Keep a
  // durable forward watermark that is independent of websocket-written max heights,
  // otherwise a listener restart can advance the DB tip past an unseen outage gap.
  const previousHeadWatermark = hasForwardState
    ? Math.max(0, Number(previousHeadCatchup.watermark_height) || 0)
    : 0;
  const previousHeadCatchupFloor = hasForwardState
    ? Math.max(0, Number(previousHeadCatchup.floor_height) || previousHeadWatermark)
    : forwardOnly ? contract.deployedHeight : Math.max(0, knownMaxHeight - headLookbackBlocks);
  const previousHeadCatchupMax = hasForwardState
    ? Math.max(previousHeadWatermark, Number(previousHeadCatchup.max_height) || 0)
    : previousHeadWatermark;
  const observedActionMax = hasForwardState ? Math.max(0, Number(previousHeadCatchup.max_height) || 0) : 0;
  // When the prior forward scan completed on an actual action height, start at
  // max_height + 1 so Midgard's inclusive fromHeight does not re-read the same
  // boundary block and force a second empty trailing page every reconciliation.
  const nextForwardFloor = previousHeadCatchupToken
    ? previousHeadCatchupFloor
    : previousHeadWatermark > 0
      ? (previousHeadCatchup.complete === true
          && observedActionMax > 0
          && previousHeadWatermark === observedActionMax
        ? previousHeadWatermark + 1
        : previousHeadWatermark)
      : previousHeadCatchupFloor;
  const stats = {
    contract: contract.key,
    request_attempts: 0,
    pages: 0,
    actions: 0,
    heights: 0,
    head_refresh: {
      pages: 0,
      actions: 0,
      heights: 0,
      min_height: 0,
      max_height: 0
    },
    head_catchup: {
      direction: 'forward',
      pages: 0,
      actions: 0,
      heights: 0,
      min_height: 0,
      max_height: previousHeadCatchupMax,
      floor_height: nextForwardFloor,
      watermark_height: previousHeadWatermark,
      next_page_token: previousHeadCatchupToken,
      complete: false,
      error: ''
    },
    backfill: {
      pages: 0,
      actions: 0,
      heights: 0,
      min_height: 0,
      max_height: 0,
      reused_head_page: false,
      consecutive_errors: previousBackfillErrors,
      retry_after: Number.isFinite(previousBackfillRetryAt)
        ? new Date(previousBackfillRetryAt).toISOString()
        : '',
      error: '',
      skipped: ''
    },
    next_page_token: nextPageToken,
    complete
  };

  async function ingestPage(pageToken, bucket, pageFetcher = fetchPage) {
    if (stats.pages > 0 && requestDelayMs > 0) {
      await sleepFn(requestDelayMs);
    }
    stats.request_attempts += 1;
    const payload = await pageFetcher(pageToken);
    const actions = Array.isArray(payload?.actions) ? payload.actions : [];
    const scopedActions = forwardOnly ? actions.filter(action => Number(action?.height) >= contract.deployedHeight
      && (action.in || []).some(input => input.address === contract.address)) : actions;
    const inserted = await upsertActionsAndBlocks(client, scopedActions, contract);
    stats.pages += 1;
    stats.actions += inserted.actions;
    stats.heights += inserted.heights;
    bucket.pages += 1;
    bucket.actions += inserted.actions;
    bucket.heights += inserted.heights;
    const range = actionHeightRange(scopedActions);
    if (range.min > 0) {
      bucket.min_height = bucket.min_height > 0
        ? Math.min(bucket.min_height, range.min)
        : range.min;
    }
    bucket.max_height = Math.max(bucket.max_height || 0, range.max);
    return {
      nextPageToken: String(payload?.meta?.nextPageToken || ''),
      payload,
      range,
      inserted
    };
  }

  let headCatchupToken = previousHeadCatchupToken;
  let headCatchupComplete = headWsGated;
  let headError = null;
  if (headWsGated) {
    // Contiguous WS already covers the head within the reconcile window; carry
    // forward existing head state and run only the pending historical backfill.
    stats.head_catchup = {
      ...previousHeadCatchup,
      direction: 'forward',
      next_page_token: '',
      complete: true,
      error: ''
    };
  } else {
    for (let page = 0; page < headMaxPages && !headCatchupComplete; page += 1) {
      try {
        const request = headCatchupToken
          ? { prevPageToken: headCatchupToken }
          : { fromHeight: stats.head_catchup.floor_height };
        const catchupPage = await ingestPage(request, stats.head_catchup, fetchForwardPage);
        if (page === 0) {
          stats.head_refresh = {
            pages: 1,
            actions: catchupPage.inserted.actions,
            heights: catchupPage.inserted.heights,
            min_height: catchupPage.range.min,
            max_height: catchupPage.range.max
          };
        }
        headCatchupToken = String(catchupPage.payload?.meta?.prevPageToken || '');
        headCatchupComplete = !catchupPage.payload?.actions?.length || !headCatchupToken;
        if (headCatchupComplete) headCatchupToken = '';
      } catch (error) {
        headError = error;
        stats.head_catchup.error = String(error?.message || error).slice(0, 500);
        break;
      }
    }

    stats.head_catchup.next_page_token = headCatchupToken;
    stats.head_catchup.complete = headCatchupComplete;
    if (headCatchupComplete) {
      stats.head_catchup.watermark_height = Math.max(
        previousHeadWatermark,
        stats.head_catchup.max_height
      );
      // Nothing newer than the watermark: the gap up to Midgard's own height is
      // verified empty, so the next scan need not cover it again.
      if (stats.head_catchup.max_height <= previousHeadWatermark) {
        const midgardHeight = Number(await fetchMidgardHeight().catch(() => 0)) || 0;
        stats.head_catchup.watermark_height = Math.max(
          stats.head_catchup.watermark_height,
          Math.trunc(midgardHeight) - FORWARD_WATERMARK_LAG_BLOCKS
        );
      }
    }
  }

  if (forwardOnly && headCatchupComplete) complete = true;

  const reconciledAt = !headWsGated && headCatchupComplete
    ? new Date(nowMs).toISOString()
    : (syncState?.stats_json?.last_midgard_reconciled_at || '');
  const savedWsHeight = headCatchupComplete && wsHealthy ? Math.max(contractWsHeight, wsHeight) : contractWsHeight;
  const savedWsGeneration = headCatchupComplete && wsHealthy ? wsGeneration : contractWsGeneration;

  // Persist head progress before touching the unrelated historical cursor. A slow
  // old Midgard page must not discard recent outage recovery or starve RPC blocks.
  if (!headWsGated) {
    await saveState({
      next_page_token: alreadyComplete ? '' : nextPageToken,
      complete,
      rate_limited_until: null,
      ...(wsState ? { ws_verified_height: savedWsHeight } : {}),
      stats_json: {
        ...stats,
        next_page_token: alreadyComplete ? '' : nextPageToken,
        complete,
        mode: alreadyComplete ? 'head_refresh' : 'backfill',
        ...(reconciledAt ? { last_midgard_reconciled_at: reconciledAt } : {}),
        ...(savedWsGeneration > 0 ? { ws_generation: savedWsGeneration, ws_verified_height: savedWsHeight } : {})
      }
    });
  }

  if (headError) {
    if (isRujiraBaseFeeProviderRateLimit(headError)) throw Object.assign(headError, { rujiraSyncKey: contract.syncKey });
    return {
      ...stats,
      next_page_token: alreadyComplete ? '' : nextPageToken,
      complete,
      mode: alreadyComplete ? 'head_refresh' : 'backfill'
    };
  }

  if (headMaxPages > 0 && !headCatchupComplete) {
    stats.backfill.skipped = 'head_catchup_incomplete';
    return {
      ...stats,
      next_page_token: alreadyComplete ? '' : nextPageToken,
      complete,
      mode: alreadyComplete ? 'head_refresh' : 'backfill'
    };
  }

  if (!alreadyComplete && maxPages > 0 && historicalRetryActive) {
    stats.backfill.skipped = 'provider_retry_cooldown';
  }

  let backfillPage = 0;
  let backfillErrors = previousBackfillErrors;
  if (!alreadyComplete && maxPages > 0 && !historicalRetryActive && !nextPageToken) {
    try {
      const firstBackfillPage = await ingestPage('', stats.backfill);
      nextPageToken = firstBackfillPage.nextPageToken;
      complete = !nextPageToken;
      backfillPage = 1;
      backfillErrors = 0;
      stats.backfill.consecutive_errors = 0;
      stats.backfill.retry_after = '';
    } catch (error) {
      backfillErrors += 1;
      stats.backfill.consecutive_errors = backfillErrors;
      stats.backfill.error = String(error?.message || error).slice(0, 500);
      stats.backfill.retry_after = new Date(nowMs + historicalBackfillRetryDelayMs(backfillErrors)).toISOString();
      if (isRujiraBaseFeeProviderRateLimit(error)) throw Object.assign(error, { rujiraSyncKey: contract.syncKey });
    }
  }

  if (!historicalRetryActive && !stats.backfill.error) {
    for (; backfillPage < maxPages && !complete; backfillPage += 1) {
      try {
        const backfillResult = await ingestPage(nextPageToken, stats.backfill);
        nextPageToken = backfillResult.nextPageToken;
        backfillErrors = 0;
        stats.backfill.consecutive_errors = 0;
        stats.backfill.retry_after = '';

        if (!nextPageToken) {
          complete = true;
          break;
        }
      } catch (error) {
        backfillErrors += 1;
        stats.backfill.consecutive_errors = backfillErrors;
        stats.backfill.error = String(error?.message || error).slice(0, 500);
        stats.backfill.retry_after = new Date(nowMs + historicalBackfillRetryDelayMs(backfillErrors)).toISOString();
        if (isRujiraBaseFeeProviderRateLimit(error)) throw Object.assign(error, { rujiraSyncKey: contract.syncKey });
        break;
      }
    }
  }

  const mode = alreadyComplete ? 'head_refresh' : 'backfill';

  await saveState({
    next_page_token: alreadyComplete ? '' : nextPageToken,
    complete,
    rate_limited_until: null,
    ...(wsState ? { ws_verified_height: savedWsHeight } : {}),
    stats_json: {
      ...stats,
      next_page_token: alreadyComplete ? '' : nextPageToken,
      complete,
      mode,
      ...(reconciledAt ? { last_midgard_reconciled_at: reconciledAt } : {}),
      ...(savedWsGeneration > 0 ? { ws_generation: savedWsGeneration, ws_verified_height: savedWsHeight } : {})
    }
  });

  return {
    ...stats,
    next_page_token: alreadyComplete ? '' : nextPageToken,
    complete,
    mode
  };
}

// Divide the existing per-run page limits across deployments rather than
// multiplying traffic. New deployments go first so an old archive gap cannot
// starve them. Each saves its own forward cursor, including on ordinary errors.
export async function ingestRujiraBaseFeeSources(client, options = {}) {
  const order = [...RUJIRA_VS_CONTRACTS.slice(1), RUJIRA_VS_CONTRACTS[0]];
  let remainingHead = Math.max(0, Number(options.headMaxPages ?? config.rujiraBaseFeesMidgardHeadMaxPages) || 0);
  const historyPages = Math.max(0, Number(options.maxPages ?? config.rujiraBaseFeesMidgardMaxPages) || 0);
  const wsState = options.wsState !== undefined
    ? options.wsState
    : await loadRujiraBaseFeeWsState(client);
  let sharedHeightPromise = null;
  const fetchMidgardHeight = options.fetchMidgardHeight || (() => {
    sharedHeightPromise ||= fetchRujiraMidgardHeight(client, {
      now: options.now,
      fetchMidgardHealth: options.fetchMidgardHealth
    });
    return sharedHeightPromise;
  });
  const results = [];
  for (const [index, contract] of order.entries()) {
    const allowance = Math.ceil(remainingHead / (order.length - index));
    const result = await ingestRujiraBaseFeeActionPages(client, {
      ...options, contractKey: contract.key, headMaxPages: allowance,
      maxPages: contract.key === RUJIRA_VS_CONTRACTS[0].key ? historyPages : 0,
      wsState,
      fetchMidgardHeight,
      ...(options.fetchForwardPage ? { fetchForwardPage: request => options.fetchForwardPage(request, contract) } : {}),
      ...(options.fetchPage ? { fetchPage: token => options.fetchPage(token, contract) } : {})
    });
    remainingHead = Math.max(0, remainingHead - Math.min(allowance, result.request_attempts || 0));
    results.push({ contract: contract.key, ...result });
  }
  return { sources: results, pages: results.reduce((sum, row) => sum + (row.pages || 0), 0),
    complete: results.every(row => row.complete),
    actions: results.reduce((sum, row) => sum + (row.actions || 0), 0) };
}

async function putActionSyncCooldown(client, error) {
  const syncKey = error.rujiraSyncKey || ACTION_SYNC_KEY;
  const syncState = await loadActionSyncState(client, syncKey);
  const until = new Date(Date.now() + config.rujiraBaseFeesRateLimitCooldownMs).toISOString();
  await saveActionSyncState(client, {
    next_page_token: syncState?.next_page_token || '',
    complete: Boolean(syncState?.complete),
    rate_limited_until: until,
    stats_json: {
      ...(syncState?.stats_json || {}),
      last_error: error?.message || String(error),
      rate_limited_at: new Date().toISOString()
    }
  }, syncKey);
  return until;
}

async function loadPendingBlocks(client, limit) {
  const { rows } = await client.query(
    `select height, block_time, attempts
     from rujira_base_fee_blocks
     where status = 'pending'
        or (status = 'error' and next_retry_at <= now())
     order by height desc
     limit $1`,
    [Math.max(1, limit)]
  );
  return rows;
}

function retryDelaySeconds(attempts) {
  const attempt = Math.max(1, Number(attempts) || 1);
  return Math.min(30 * 60, 60 * Math.pow(2, Math.min(attempt - 1, 5)));
}

async function markBlockError(client, row, error) {
  const attempts = Number(row.attempts || 0) + 1;
  await client.query(
    `update rujira_base_fee_blocks
     set status = 'error',
         attempts = $2,
         next_retry_at = now() + ($3::text || ' seconds')::interval,
         error = $4,
         updated_at = now()
     where height = $1`,
    [
      Number(row.height),
      attempts,
      retryDelaySeconds(attempts),
      String(error?.message || error || '').slice(0, 500)
    ]
  );
}

const BASE_FEE_EVENT_COLUMNS = Object.freeze([
  'event_key',
  'canonical_key',
  'height',
  'block_time',
  'swap_id',
  'pool',
  'chain',
  'from_address',
  'to_address',
  'coin',
  'memo',
  'liquidity_fee_base',
  'liquidity_fee_rune',
  'rune_price_usd',
  'liquidity_fee_usd',
  'classification',
  'included',
  'source_contract',
  'source_label',
  'source_denom',
  'context_origin',
  'source',
  'source_provenance',
  'raw_event',
  'context_json',
  'updated_at'
]);

const BASE_FEE_EVENT_JSON_COLUMNS = new Set([
  'source_provenance',
  'raw_event',
  'context_json'
]);

function sourceForBaseFeeEvent(value) {
  return String(value || '').trim().toLowerCase() === 'dune' ? 'dune' : 'legacy';
}

function normalizeBaseFeeEventForStorage(event) {
  const source = sourceForBaseFeeEvent(event?.source);
  const originalEventKey = String(event?.event_key || '').trim();
  const identity = normalizeRujiraBaseFeeIdentity(event, source === 'legacy' ? `legacy:${originalEventKey}` : originalEventKey);
  if (!identity.canonical_key) {
    throw new Error('Rujira base-fee event is missing a canonical identity');
  }

  const sourceProvenance = event?.source_provenance && typeof event.source_provenance === 'object'
    && !Array.isArray(event.source_provenance)
    ? { ...event.source_provenance }
    : {};
  if (!sourceProvenance[source]) {
    sourceProvenance[source] = makeLegacySourceProvenance(event?.context_origin, originalEventKey).legacy;
  }

  const liquidityFeeBase = identity.liquidity_fee_base || '0';
  return {
    event_key: identity.canonical_key,
    canonical_key: identity.canonical_key,
    height: identity.height,
    block_time: event?.block_time || null,
    swap_id: identity.swap_id,
    pool: identity.pool,
    chain: identity.chain,
    from_address: identity.from_address,
    to_address: identity.to_address,
    coin: String(event?.coin || '').trim(),
    memo: identity.memo,
    liquidity_fee_base: liquidityFeeBase,
    liquidity_fee_rune: safeNumber(event?.liquidity_fee_rune, baseRuneToNumber(liquidityFeeBase)),
    rune_price_usd: safeNumber(event?.rune_price_usd, 0),
    liquidity_fee_usd: safeNumber(event?.liquidity_fee_usd, 0),
    classification: String(event?.classification || 'unknown').trim(),
    included: Boolean(event?.included),
    source_contract: String(event?.source_contract || '').trim().toLowerCase(),
    source_label: String(event?.source_label || event?.classification || '').trim(),
    source_denom: String(event?.source_denom || '').trim(),
    context_origin: String(event?.context_origin || '').trim(),
    source,
    source_provenance: sourceProvenance,
    raw_event: event?.raw_event || {},
    context_json: event?.context_json || {},
    updated_at: event?.updated_at || new Date().toISOString()
  };
}

function mergeBaseFeeEventRows(existing, incoming) {
  const incomingWins = incoming.source === 'dune' || existing.source !== 'dune';
  const preferred = incomingWins ? incoming : existing;
  const sourceProvenance = {
    ...(existing.source_provenance || {}),
    ...(incoming.source_provenance || {})
  };
  return {
    ...preferred,
    source: incomingWins ? incoming.source : existing.source,
    source_provenance: sourceProvenance
  };
}

function dedupeBaseFeeEventRows(events) {
  const byCanonicalKey = new Map();
  for (const event of events) {
    const existing = byCanonicalKey.get(event.canonical_key);
    byCanonicalKey.set(event.canonical_key, existing ? mergeBaseFeeEventRows(existing, event) : event);
  }
  return [...byCanonicalKey.values()];
}

function buildBaseFeeEventUpsertQuery(rows) {
  const values = [];
  const tuples = rows.map((row) => {
    const placeholders = BASE_FEE_EVENT_COLUMNS.map((column) => {
      const value = BASE_FEE_EVENT_JSON_COLUMNS.has(column)
        ? JSON.stringify(row[column] || {})
        : row[column];
      values.push(value);
      return BASE_FEE_EVENT_JSON_COLUMNS.has(column) ? `$${values.length}::jsonb` : `$${values.length}`;
    });
    return `(${placeholders.join(', ')})`;
  });
  const preferIncoming = "(excluded.source = 'dune' or rujira_base_fee_events.source <> 'dune')";
  const preferred = (column) => `case when ${preferIncoming} then excluded.${column} else rujira_base_fee_events.${column} end`;

  return {
    text: `insert into rujira_base_fee_events (${BASE_FEE_EVENT_COLUMNS.join(', ')})
           values ${tuples.join(', ')}
           on conflict (canonical_key) do update
           set event_key = ${preferred('event_key')},
               height = excluded.height,
               block_time = case
                 when ${preferIncoming} then coalesce(excluded.block_time, rujira_base_fee_events.block_time)
                 else rujira_base_fee_events.block_time
               end,
               swap_id = ${preferred('swap_id')},
               pool = ${preferred('pool')},
               chain = ${preferred('chain')},
               from_address = ${preferred('from_address')},
               to_address = ${preferred('to_address')},
               coin = ${preferred('coin')},
               memo = ${preferred('memo')},
               liquidity_fee_base = ${preferred('liquidity_fee_base')},
               liquidity_fee_rune = ${preferred('liquidity_fee_rune')},
               rune_price_usd = ${preferred('rune_price_usd')},
               liquidity_fee_usd = ${preferred('liquidity_fee_usd')},
               classification = ${preferred('classification')},
               included = ${preferred('included')},
               source_contract = ${preferred('source_contract')},
               source_label = ${preferred('source_label')},
               source_denom = ${preferred('source_denom')},
               context_origin = ${preferred('context_origin')},
               source = ${preferred('source')},
               source_provenance = coalesce(rujira_base_fee_events.source_provenance, '{}'::jsonb)
                 || coalesce(excluded.source_provenance, '{}'::jsonb),
               raw_event = ${preferred('raw_event')},
               context_json = ${preferred('context_json')},
               updated_at = excluded.updated_at`,
    values
  };
}

export async function saveRujiraBaseFeeEvents(client, events) {
  if (!Array.isArray(events) || !events.length) {
    return 0;
  }

  const normalized = dedupeBaseFeeEventRows(events.map(normalizeBaseFeeEventForStorage));
  for (const chunk of chunkArray(normalized, 200)) {
    const statement = buildBaseFeeEventUpsertQuery(chunk);
    await client.query(statement.text, statement.values);
  }

  return normalized.length;
}

export async function markRujiraBaseFeeBlockFetched(client, height, payload = {}) {
  await client.query(
    `insert into rujira_base_fee_blocks (
       height, block_time, status, attempts, next_retry_at, error,
       scan_json, fetched_at, parsed_at, updated_at
     )
     values ($1, $2, 'fetched', $3, now(), '', $4::jsonb, now(), now(), now())
     on conflict (height) do update
     set block_time = coalesce(excluded.block_time, rujira_base_fee_blocks.block_time),
         status = 'fetched',
         attempts = greatest(rujira_base_fee_blocks.attempts, excluded.attempts),
         next_retry_at = now(),
         error = '',
         scan_json = excluded.scan_json,
         fetched_at = now(),
         parsed_at = now(),
         updated_at = now()`,
    [
      Number(height),
      payload.block_time || null,
      Math.max(0, Number(payload.attempts) || 0),
      JSON.stringify(payload.scan_json || {})
    ]
  );
}

export async function saveParsedRujiraBaseFeeBlock(client, height, blockPayload, options = {}) {
  const blockHeight = Number(height);
  const parsed = options.parsed || parseRujiraBaseFeeBlock(blockHeight, blockPayload, {
    blockTime: options.blockTime || null
  });

  if (!parsed.events.length && !options.persistEmpty) {
    return parsed;
  }

  await client.query(
    `delete from rujira_base_fee_events
     where height = $1
       and source = 'legacy'`,
    [blockHeight]
  );
  if (parsed.events.length) {
    await saveRujiraBaseFeeEvents(client, parsed.events);
  }

  await markRujiraBaseFeeBlockFetched(client, blockHeight, {
    block_time: parsed.events[0]?.block_time || options.blockTime || null,
    attempts: options.attempts || 0,
    scan_json: {
      ...parsed.scan,
      source: options.source || 'rpc',
      rpc_height: blockPayload?.result?.height || String(blockHeight)
    }
  });

  return parsed;
}

async function saveParsedBlock(client, row, blockPayload, parsed) {
  return saveParsedRujiraBaseFeeBlock(client, Number(row.height), blockPayload, {
    parsed,
    blockTime: row.block_time ? new Date(row.block_time).toISOString() : null,
    source: 'backfill',
    attempts: Number(row.attempts || 0) + 1,
    persistEmpty: true
  });
}

export async function processRujiraBaseFeeBlockHeight(client, height, options = {}) {
  const blockHeight = Number(height);
  const payload = await fetchRujiraBaseFeeRpcBlockResults(blockHeight);
  return saveParsedRujiraBaseFeeBlock(client, blockHeight, payload, {
    blockTime: options.blockTime || null,
    source: options.source || 'rpc',
    attempts: options.attempts || 0,
    persistEmpty: Boolean(options.persistEmpty)
  });
}

export async function processRujiraBaseFeeBlocks(client, options = {}) {
  const limit = Math.max(0, Number(options.limit ?? config.rujiraBaseFeesBlockMaxHeights) || 0);
  if (limit <= 0) {
    return {
      selected: 0,
      fetched: 0,
      errored: 0,
      events: 0,
      included_events: 0,
      excluded_events: 0
    };
  }

  const blocks = await loadPendingBlocks(client, limit);
  const batchSize = Math.max(
    1,
    Math.trunc(Number(options.batchSize ?? config.rujiraBaseFeesRpcBatchSize) || 1)
  );
  const fetchBatch = options.fetchBatch || ((heights) => fetchRujiraBaseFeeRpcBlockResultsBatch(heights, options));
  const stats = {
    selected: blocks.length,
    batches: 0,
    fetched: 0,
    errored: 0,
    events: 0,
    included_events: 0,
    excluded_events: 0
  };

  const windows = concurrentBatchWindows(blocks, (batch) => fetchBatch(batch.map((row) => Number(row.height))), {
    batchSize, concurrency: options.batchConcurrency ?? (config.thorchainProviderBalancingEnabled && hasThorchainProviderPair(config.rujiraBaseFeesRpcUrls) ? 2 : 1),
    delayMs: options.requestDelayMs ?? config.rujiraBaseFeesRequestDelayMs, signal: options.signal
  });
  for await (const window of windows) {
    let fatalError;
    for (const outcome of window) {
      const batch = outcome.items;
      let results;
      if (outcome.status === 'fulfilled') {
        results = outcome.value;
        stats.batches += 1;
      } else {
        const error = outcome.reason;
        if (isRujiraBaseFeeProviderRateLimit(error)) {
          fatalError ||= error;
        }
        for (const row of batch) {
          await markBlockError(client, row, error);
          stats.errored += 1;
        }
        results = [];
      }

      const byHeight = new Map(results.map((entry) => [Number(entry.height), entry]));
      for (const row of batch) {
        const result = byHeight.get(Number(row.height));
        if (!result || result.error) {
          if (result?.error) {
            await markBlockError(client, row, result.error);
            stats.errored += 1;
          }
          continue;
        }

        try {
          const parsed = parseRujiraBaseFeeBlock(Number(row.height), result.payload, {
            blockTime: row.block_time ? new Date(row.block_time).toISOString() : null
          });
          await saveParsedBlock(client, row, result.payload, parsed);
          stats.fetched += 1;
          stats.events += parsed.events.length;
          stats.included_events += parsed.events.filter((event) => event.included).length;
          stats.excluded_events += parsed.events.filter((event) => !event.included).length;
        } catch (error) {
          await markBlockError(client, row, error);
          stats.errored += 1;
        }
      }

    }
    // Persist the other provider's completed batch before surfacing a failure.
    if (fatalError) { await putActionSyncCooldown(client, fatalError); throw fatalError; }
  }

  return stats;
}

// The partial index finds new events. The small hours table also queues the
// historical conversion and revisits provisional prices after the hour closes.
export async function refreshRujiraBaseFeePrices(client, options = {}) {
  const now = new Date(typeof options.now === 'function' ? options.now() : options.now ?? Date.now());
  const { rows } = await client.query(
    `with needed as (
       select distinct date_trunc('hour', block_time, 'UTC') as hour_start
       from rujira_base_fee_events
       where block_time is not null and included and source <> 'dune'
         and rune_price_usd = 0 and liquidity_fee_rune > 0
       union
       select hour_start from rujira_base_fee_rune_price_hours where completed_at is null
     )
     select hour_start, completed_at
     from needed left join rujira_base_fee_rune_price_hours using (hour_start)
     where hour_start <= $1::timestamptz
     order by (hour_start >= date_trunc('hour', $1::timestamptz, 'UTC') - interval '1 hour') desc,
              last_attempt_at nulls first, hour_start desc
     limit 48`,
    [now]
  );
  if (!rows.length) return { hours: 0, priced_events: 0 };
  const needed = rows.filter(row => !row.completed_at).map(row => row.hour_start.toISOString());
  const loaded = needed.length ? await (options.loadPrices || loadRujiraRunePrices)(client, needed, {
    ...options, interval: 'hour', bases: config.rujiraBaseFeesMidgardUrls
  }) : [];
  const prices = Array.isArray(loaded) ? loaded : loaded.rows;

  // Publish an observation and revalue its events atomically. Failed lookups
  // leave existing USD intact. Late arrivals in a finalized hour only need
  // the already stored rate. Always use half-open UTC bounds on block_time.
  const updateResult = await client.query(
    `with observations as (
       select * from jsonb_to_recordset($1::jsonb) as p(
         start timestamptz, "end" timestamptz, price double precision,
         source_json jsonb, "observedAt" timestamptz, completed boolean
       ) where "end" = start + interval '1 hour' and price > 0 and price < 'Infinity'
     ), refreshed as (
       insert into rujira_base_fee_rune_price_hours as saved
         (hour_start, rune_price_usd, source_json, fetched_at, completed_at, last_attempt_at)
       select hour_start, price, coalesce(source_json, '{}'::jsonb),
              case when price is not null then coalesce("observedAt", now()) end,
              case when completed then coalesce("observedAt", now()) end, now()
       from unnest($2::timestamptz[]) as wanted(hour_start)
       left join observations on start = hour_start
       on conflict (hour_start) do update set
         rune_price_usd = coalesce(excluded.rune_price_usd, saved.rune_price_usd),
         source_json = case when excluded.fetched_at is null then saved.source_json else excluded.source_json end,
         fetched_at = coalesce(excluded.fetched_at, saved.fetched_at),
         completed_at = excluded.completed_at,
         last_attempt_at = excluded.last_attempt_at
       where saved.completed_at is null
       returning hour_start, rune_price_usd
     ), applicable as (
       select hour_start, rune_price_usd from refreshed
       union all
       select hour_start, rune_price_usd from rujira_base_fee_rune_price_hours
       where completed_at is not null and hour_start = any($3::timestamptz[])
     )
     update rujira_base_fee_events event
     set rune_price_usd = price.rune_price_usd,
         liquidity_fee_usd = event.liquidity_fee_rune * price.rune_price_usd, updated_at = now()
     from applicable price
     where price.rune_price_usd > 0 and event.source <> 'dune' and event.liquidity_fee_rune > 0
       and event.included = any(array[true, false])
       and event.block_time >= price.hour_start and event.block_time < price.hour_start + interval '1 hour'
       and (event.rune_price_usd, event.liquidity_fee_usd) is distinct from
           (price.rune_price_usd, event.liquidity_fee_rune * price.rune_price_usd)`,
    [JSON.stringify(prices), needed, rows.map(row => row.hour_start)]
  );
  return { hours: prices.length, priced_events: Number(updateResult.rowCount) || 0,
    requests: loaded.requests || 0, pending_buckets: loaded.pending_buckets || 0,
    recovery_retries: loaded.recovery_retries || 0, recovery_wait_ms: loaded.recovery_wait_ms || 0,
    ...(loaded.errors?.length ? { error: loaded.errors.join('; ') } : {}) };
}

// A native zero fee is known to be $0 without a price. Positive fees need
// their saved historical valuation; a partial priced subtotal is never a total.
const UNPRICED_BASE_FEE = 'liquidity_fee_rune > 0 and rune_price_usd <= 0';
const PRICING_AGGREGATES = `count(*) filter (where ${UNPRICED_BASE_FEE})::bigint as unpriced_events,
              coalesce(sum(liquidity_fee_rune) filter (where ${UNPRICED_BASE_FEE}), 0) as unpriced_fee_rune,
              coalesce(sum(liquidity_fee_usd) filter (where not (${UNPRICED_BASE_FEE})), 0) as priced_fee_usd`;

function normalizeFeePricing(row) {
  const unpricedEvents = Number(row.unpriced_events) || 0;
  const pricedFeeUsd = roundNumber(row.priced_fee_usd ?? row.liquidity_fee_usd, 8);
  return {
    unpriced_events: unpricedEvents,
    unpriced_fee_rune: roundNumber(row.unpriced_fee_rune, 8),
    priced_fee_usd: pricedFeeUsd,
    pricing_complete: unpricedEvents === 0,
    liquidity_fee_usd: unpricedEvents === 0 ? pricedFeeUsd : null
  };
}

function normalizePeriodRows(rows, interval) {
  let cumulativeRune = 0;
  let cumulativePricedUsd = 0;
  let cumulativeUnpricedEvents = 0;
  let cumulativeUnpricedRune = 0;
  return rows.map((row) => {
    const liquidityFeeRune = Number(row.liquidity_fee_rune) || 0;
    const pricing = normalizeFeePricing(row);
    cumulativeRune += liquidityFeeRune;
    cumulativePricedUsd += pricing.priced_fee_usd;
    cumulativeUnpricedEvents += pricing.unpriced_events;
    cumulativeUnpricedRune += pricing.unpriced_fee_rune;
    const start = dateKey(row[`${interval}_start`]);
    return {
      [`${interval}_start`]: start,
      [`${interval}_end`]: dateKey(addDays(new Date(`${start}T00:00:00.000Z`), interval === 'week' ? 7 : 1)),
      swap_events: Number(row.swap_events) || 0,
      active_heights: Number(row.active_heights) || 0,
      liquidity_fee_rune: roundNumber(liquidityFeeRune, 8),
      rune_price_usd: Number(row.rune_price_usd) || 0,
      ...pricing,
      cumulative_rune: roundNumber(cumulativeRune, 8),
      cumulative_priced_usd: roundNumber(cumulativePricedUsd, 8),
      cumulative_unpriced_events: cumulativeUnpricedEvents,
      cumulative_unpriced_fee_rune: roundNumber(cumulativeUnpricedRune, 8),
      cumulative_pricing_complete: cumulativeUnpricedEvents === 0,
      cumulative_usd: cumulativeUnpricedEvents === 0 ? roundNumber(cumulativePricedUsd, 8) : null
    };
  });
}

function normalizeAggregateRows(rows) {
  return rows.map((row) => ({
    classification: String(row.classification || ''),
    included: Boolean(row.included),
    source_denom: String(row.source_denom || ''),
    source_contract: String(row.source_contract || ''),
    source_label: String(row.source_label || row.classification || ''),
    pool: String(row.pool || ''),
    swap_events: Number(row.swap_events) || 0,
    active_heights: Number(row.active_heights) || 0,
    liquidity_fee_rune: roundNumber(row.liquidity_fee_rune, 8),
    ...normalizeFeePricing(row)
  }));
}

function resolveBaseFeeSourceProvider(eventSources, syncStats = {}) {
  const sources = new Set(
    (Array.isArray(eventSources) ? eventSources : [])
      .map((source) => String(source || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (sources.has('dune') && sources.has('legacy')) return 'mixed';
  if (sources.has('dune')) return 'dune';
  if (sources.has('legacy')) return 'legacy';
  return String(syncStats.source || '') === 'dune'
    && !/^missing_dune_/i.test(String(syncStats.reason || ''))
    ? 'dune'
    : 'legacy';
}

async function fetchDashboardStats(client) {
  // Run sequentially on the advisory-locked pg.Client to avoid concurrent
  // single-client query queueing (deprecated in pg@9).
  const actions = await client.query(
    `select count(*)::bigint as count,
            min(height)::bigint as min_height,
            max(height)::bigint as max_height
     from rujira_base_fee_actions`
  );
  const blocks = await client.query(
    `select status, count(*)::bigint as count
     from rujira_base_fee_blocks
     group by status`
  );
  const events = await client.query(
    `select count(*)::bigint as total_events,
            (select count(*) from rujira_base_fee_rune_price_hours
              where rune_price_usd is null) as pending_price_hours,
            (select count(*) from rujira_base_fee_rune_price_hours
              where rune_price_usd is not null and completed_at is null) as provisional_price_hours,
            count(*) filter (where included)::bigint as included_events,
            count(*) filter (where not included)::bigint as excluded_events,
            count(distinct height) filter (where included)::bigint as active_heights,
            min(height) filter (where included)::bigint as min_height,
            max(height) filter (where included)::bigint as max_height,
            coalesce(sum(liquidity_fee_rune) filter (where included), 0) as included_fee_rune,
            coalesce(sum(liquidity_fee_usd) filter (where included), 0) as included_fee_usd,
            count(*) filter (where included and ${UNPRICED_BASE_FEE})::bigint as unpriced_events,
            coalesce(sum(liquidity_fee_rune) filter (where included and ${UNPRICED_BASE_FEE}), 0) as unpriced_fee_rune,
            coalesce(sum(liquidity_fee_usd) filter (where included and not (${UNPRICED_BASE_FEE})), 0) as priced_fee_usd,
            coalesce(array_agg(distinct source) filter (where source is not null), array[]::text[]) as source_providers,
            jsonb_build_array(${RUJIRA_VS_CONTRACTS.map((_, index) => `jsonb_build_object(
              'address', $${index + 1}::text,
              'included_events', count(*) filter (where included and from_address = $${index + 1}),
              'unpriced_events', count(*) filter (where included and ${UNPRICED_BASE_FEE} and from_address = $${index + 1})
            )`).join(',')}) as source_coverage,
            max(updated_at) as updated_at
     from rujira_base_fee_events`,
    RUJIRA_VS_CONTRACTS.map(row => row.address)
  );
  const sync = await client.query(
    `select sync_key, next_page_token, complete, rate_limited_until, updated_at, stats_json
     from rujira_base_fee_sync_state
     where sync_key = any($1::text[])`,
    [RUJIRA_VS_CONTRACTS.map(row => row.syncKey)]
  );
  const listener = await client.query(
    `select finished_at, status, stats_json
     from rujira_base_fee_job_runs
     where job_name = 'rujira-base-fees-ws-listener'
     order by finished_at desc nulls last, started_at desc
     limit 1`
  );
  // Keep pre-v2 block joins free of wide scan_json reads; only post-v2 heights
  // need parser_version checks on non-legacy contracts.
  const coverage = await client.query(
    `with pre_v2_heights as (
       select distinct height
       from rujira_base_fee_actions
       where height < $4
     ), pre_v2_coverage as (
       select $3::text as address,
         count(*)::bigint as candidate_blocks,
         count(*) filter (where b.status is null or b.status = 'pending')::bigint as pending_blocks,
         count(*) filter (where b.status = 'error')::bigint as error_blocks,
         count(*) filter (where b.status = 'fetched')::bigint as fetched_blocks
       from pre_v2_heights a
       left join rujira_base_fee_blocks b on b.height = a.height and b.height < $4
       having count(*) > 0
     ), post_v2_heights as (
       select distinct input->>'address' as address, a.height
       from rujira_base_fee_actions a
       cross join lateral jsonb_array_elements(case when jsonb_typeof(a.raw_action->'in') = 'array'
         then a.raw_action->'in' else '[]'::jsonb end) input
       where a.height >= $4 and input->>'address' = any($1::text[])
     ), post_v2_coverage as (
       select a.address,
         count(*)::bigint as candidate_blocks,
         count(*) filter (where b.status is null or b.status = 'pending'
           or (b.status = 'fetched' and coalesce((b.scan_json->>'parser_version')::integer, 0) < $2
               and a.address <> $3))::bigint as pending_blocks,
         count(*) filter (where b.status = 'error')::bigint as error_blocks,
         count(*) filter (where b.status = 'fetched')::bigint as fetched_blocks
       from post_v2_heights a
       left join rujira_base_fee_blocks b on b.height = a.height and b.height >= $4
       group by a.address
     )
     select address,
       sum(candidate_blocks)::bigint as candidate_blocks,
       sum(pending_blocks)::bigint as pending_blocks,
       sum(error_blocks)::bigint as error_blocks,
       sum(fetched_blocks)::bigint as fetched_blocks
     from (
       select * from pre_v2_coverage
       union all
       select * from post_v2_coverage
     ) combined
     group by address`,
    [RUJIRA_VS_CONTRACTS.map(row => row.address), PARSER_VERSION, RUJIRA_THORCHAIN_SWAP_CONTRACT,
      Math.min(...RUJIRA_VS_CONTRACTS.slice(1).map(row => row.deployedHeight))]
  );

  return {
    sourceSync: sync.rows,
    coverage: RUJIRA_VS_CONTRACTS.map(contract => ({
      ...coverage.rows.find(row => row.address === contract.address),
      ...(events.rows[0]?.source_coverage || []).find(row => row.address === contract.address),
      address: contract.address
    })),
    actions: actions.rows[0] || {},
    blockCounts: Object.fromEntries(blocks.rows.map((row) => [row.status, Number(row.count) || 0])),
    events: events.rows[0] || {},
    sync: sync.rows.find(row => row.sync_key === ACTION_SYNC_KEY) || sync.rows.find(row => !row.sync_key) || null,
    listener: listener.rows[0] || null
  };
}

export async function getRujiraBaseFeesDashboardPayload(client = { query }) {
  const weeklyResult = await client.query(
    `select date_trunc('week', block_time at time zone 'UTC')::date as week_start,
            count(*)::bigint as swap_events,
            count(distinct height)::bigint as active_heights,
            coalesce(sum(liquidity_fee_rune), 0) as liquidity_fee_rune,
            coalesce(sum(liquidity_fee_usd), 0) as liquidity_fee_usd,
            ${PRICING_AGGREGATES},
            coalesce(sum(liquidity_fee_usd) filter (where rune_price_usd > 0)
              / nullif(sum(liquidity_fee_rune) filter (where rune_price_usd > 0), 0), 0) as rune_price_usd
     from rujira_base_fee_events
     where included = true
       and block_time is not null
     group by 1
     order by 1 asc`
  );
  const dailyResult = await client.query(
    `select date_trunc('day', block_time at time zone 'UTC')::date as day_start,
            count(*)::bigint as swap_events,
            count(distinct height)::bigint as active_heights,
            coalesce(sum(liquidity_fee_rune), 0) as liquidity_fee_rune,
            coalesce(sum(liquidity_fee_usd), 0) as liquidity_fee_usd,
            ${PRICING_AGGREGATES},
            coalesce(sum(liquidity_fee_usd) filter (where rune_price_usd > 0)
              / nullif(sum(liquidity_fee_rune) filter (where rune_price_usd > 0), 0), 0) as rune_price_usd
     from rujira_base_fee_events
     where included = true
       and block_time is not null
     group by 1
     order by 1 asc`
  );
  const routesResult = await client.query(
    `select classification, included, source_denom, source_contract, source_label,
            count(*)::bigint as swap_events,
            count(distinct height)::bigint as active_heights,
            coalesce(sum(liquidity_fee_rune), 0) as liquidity_fee_rune,
            coalesce(sum(liquidity_fee_usd), 0) as liquidity_fee_usd,
            ${PRICING_AGGREGATES}
     from rujira_base_fee_events
     where included = true
     group by classification, included, source_denom, source_contract, source_label
     order by liquidity_fee_usd desc`
  );
  const poolsResult = await client.query(
    `select pool,
            count(*)::bigint as swap_events,
            count(distinct height)::bigint as active_heights,
            coalesce(sum(liquidity_fee_rune), 0) as liquidity_fee_rune,
            coalesce(sum(liquidity_fee_usd), 0) as liquidity_fee_usd,
            ${PRICING_AGGREGATES}
     from rujira_base_fee_events
     where included = true
     group by pool
     order by liquidity_fee_usd desc`
  );
  const excludedResult = await client.query(
    `select classification, included, source_denom, source_contract, source_label,
            count(*)::bigint as swap_events,
            count(distinct height)::bigint as active_heights,
            coalesce(sum(liquidity_fee_rune), 0) as liquidity_fee_rune,
            coalesce(sum(liquidity_fee_usd), 0) as liquidity_fee_usd,
            ${PRICING_AGGREGATES}
     from rujira_base_fee_events
     where included = false
     group by classification, included, source_denom, source_contract, source_label
     order by liquidity_fee_usd desc`
  );
  const recentResult = await client.query(
    `select event_key, height, block_time, swap_id, pool, coin, memo,
            liquidity_fee_rune, liquidity_fee_usd, rune_price_usd, classification,
            case when ${UNPRICED_BASE_FEE} then 1 else 0 end as unpriced_events,
            case when ${UNPRICED_BASE_FEE} then liquidity_fee_rune else 0 end as unpriced_fee_rune,
            case when ${UNPRICED_BASE_FEE} then 0 else liquidity_fee_usd end as priced_fee_usd,
            source_contract, source_label, source_denom, source
     from rujira_base_fee_events
     where included = true
       and block_time is not null
     order by block_time desc, height desc, event_key desc
     limit 50`
  );
  const stats = await fetchDashboardStats(client);

  const weekly = normalizePeriodRows(weeklyResult.rows, 'week');
  const daily = normalizePeriodRows(dailyResult.rows, 'day');
  const routes = normalizeAggregateRows(routesResult.rows);
  const pools = normalizeAggregateRows(poolsResult.rows);
  const excluded = normalizeAggregateRows(excludedResult.rows);
  const totalFeeRune = Number(stats.events.included_fee_rune) || 0;
  const pricing = normalizeFeePricing({ ...stats.events, liquidity_fee_usd: stats.events.included_fee_usd });
  const blockCounts = stats.blockCounts || {};
  const sync = stats.sync || {};
  const duneStats = sync?.stats_json || {};
  const sourceProvider = resolveBaseFeeSourceProvider(stats.events.source_providers, duneStats);
  const usesDune = sourceProvider === 'dune' || sourceProvider === 'mixed';
  const trackedContracts = RUJIRA_VS_CONTRACTS.map(({ syncKey, ...contract }) => {
    const state = stats.sourceSync.find(row => row.sync_key === syncKey)
      || (syncKey === ACTION_SYNC_KEY ? stats.sync : null);
    const sourceCoverage = stats.coverage.find(row => row.address === contract.address) || {};
    const head = state?.stats_json?.head_catchup;
    const pending = Number(sourceCoverage.pending_blocks) || 0;
    const errors = Number(sourceCoverage.error_blocks) || 0;
    const unpriced = Number(sourceCoverage.unpriced_events) || 0;
    return { ...contract, backfillComplete: Boolean(state?.complete),
      headCatchup: head ? { complete: Boolean(head.complete), floorHeight: Number(head.floor_height) || 0,
        watermarkHeight: Number(head.watermark_height) || 0, maxHeight: Number(head.max_height) || 0,
        error: String(head.error || '') } : null,
      candidateBlockCount: Number(sourceCoverage.candidate_blocks) || 0,
      pendingBlockCount: pending, errorBlockCount: errors,
      includedEventCount: Number(sourceCoverage.included_events) || 0, unpricedEventCount: unpriced,
      feesReady: Boolean(state?.complete && head?.complete && !head.error
        && !isCooldownActive(state) && !pending && !errors && !unpriced),
      lastScanAt: toIsoString(state?.updated_at), rateLimitedUntil: toIsoString(state?.rate_limited_until)
    };
  });

  const generatedAt = new Date().toISOString();
  const firstHeight = Number(stats.events.min_height) || 0;
  const latestHeight = Number(stats.events.max_height) || Number(recentResult.rows[0]?.height) || 0;
  const updatedAt = toIsoString(stats.events.updated_at || sync.updated_at);
  const pendingPriceHours = Number(stats.events.pending_price_hours) || 0;
  const provisionalPriceHours = Number(stats.events.provisional_price_hours) || 0;
  const revisionHash = sha256(JSON.stringify({
    latestHeight, pendingPriceHours, provisionalPriceHours,
    includedEvents: Number(stats.events.included_events) || 0,
    totalFeeRune: roundNumber(totalFeeRune, 8),
    totalFeeUsd: pricing.liquidity_fee_usd,
    pricedFeeUsd: pricing.priced_fee_usd,
    unpricedEvents: pricing.unpriced_events,
    updatedAt
  })).slice(0, 12);
  const modelRevision = `${updatedAt || generatedAt}#${latestHeight}#${revisionHash}`;

  return {
    schema_version: 3,
    model_revision: modelRevision,
    meta: {
      generatedAt,
      modelRevision,
      source: sourceProvider === 'dune'
        ? 'dune-query-backed-postgres'
        : sourceProvider === 'mixed'
          ? 'mixed-dune-and-legacy-postgres'
          : 'boonetools-postgres',
      sourceProviders: Array.isArray(stats.events.source_providers)
        ? stats.events.source_providers
        : [],
      scope: 'DB-backed Rujira app-layer THORChain swap fees, excluding direct/RUJI Swap collector contexts.',
      method:
        sourceProvider === 'dune'
          ? 'Execute the BooneTools Rujira Base Fees Dune source query over thorchain.core_wasm_contracts_events and thorchain.defi_swaps, classify Rujira app context by WASM event type, and upsert generated base-layer swap-fee rows into the local dashboard cache.'
          : sourceProvider === 'mixed'
            ? 'Use validated Dune rows where available and the legacy THORNode RPC/Midgard parser for fallback or live rows. Canonical swap identities prevent the overlapping sources from being counted twice.'
          : 'Listen to THORChain NewBlock websocket events for steady-state heights, independently page each verified VS deployment with durable catch-up cursors, fetch candidate block_results payloads by RPC, match contract-scoped swap memos or verified arb native transaction IDs to final THORNode swap events, and sum liquidity_fee_in_rune for non-RUJI-Swap app contexts. Historical Midgard paging retains its own backfill cursor.',
      caveat:
        'This tracks base-layer liquidity fees generated by app-layer activity. It is separate from explicit Reserve revenue-share deposits and intentionally keeps excluded RUJI Swap/direct contexts out of the headline total.',
      rujiraThorchainSwapContract: RUJIRA_THORCHAIN_SWAP_CONTRACT,
      trackedContracts,
      excludedRujiSwapRevenueCollector: RUJI_SWAP_REVENUE_COLLECTOR,
      actionCount: Number(stats.actions.count) || 0,
      actionMinHeight: Number(stats.actions.min_height) || 0,
      actionMaxHeight: Number(stats.actions.max_height) || 0,
      blockCount: Object.values(blockCounts).reduce((sum, count) => sum + count, 0),
      pendingBlockCount: blockCounts.pending || 0,
      fetchedBlockCount: blockCounts.fetched || 0,
      errorBlockCount: blockCounts.error || 0,
      backfillComplete: trackedContracts.every(row => row.backfillComplete),
      nextPageToken: sync.next_page_token || '',
      headCatchup: sync.stats_json?.head_catchup
        ? {
            direction: String(sync.stats_json.head_catchup.direction || ''),
            complete: Boolean(sync.stats_json.head_catchup.complete),
            floorHeight: Number(sync.stats_json.head_catchup.floor_height) || 0,
            watermarkHeight: Number(sync.stats_json.head_catchup.watermark_height) || 0,
            minHeight: Number(sync.stats_json.head_catchup.min_height) || 0,
            maxHeight: Number(sync.stats_json.head_catchup.max_height) || 0,
            pages: Number(sync.stats_json.head_catchup.pages) || 0,
            nextPageToken: String(sync.stats_json.head_catchup.next_page_token || ''),
            error: String(sync.stats_json.head_catchup.error || '')
          }
        : null,
      rateLimitedUntil: toIsoString(sync.rate_limited_until),
      duneQueryId: usesDune ? sync.stats_json?.dune_query_id || '' : '',
      duneExecutionId: usesDune ? sync.stats_json?.dune_execution_id || '' : '',
      duneNextStartTime: usesDune ? sync.stats_json?.dune_next_start_time || '' : '',
      matchedSwapFeeEventCount: Number(stats.events.included_events) || 0,
      excludedSwapFeeEventCount: Number(stats.events.excluded_events) || 0,
      activeHeightCount: Number(stats.events.active_heights) || 0,
      firstHeight,
      latestHeight,
      totalLiquidityFeeRune: roundNumber(totalFeeRune, 8),
      totalLiquidityFeeUsd: pricing.liquidity_fee_usd,
      pricedLiquidityFeeUsd: pricing.priced_fee_usd,
      unpricedEventCount: pricing.unpriced_events,
      unpricedFeeRune: pricing.unpriced_fee_rune,
      pricingComplete: pricing.pricing_complete,
      priceBasis: sourceProvider === 'dune' ? 'Imported fees retain their source USD values.'
        : 'Each fee uses the Midgard RUNE/USD price for its UTC hour.'
          + (usesDune ? ' Imported Dune fees retain their source USD values.' : ''),
      pendingPriceHours,
      provisionalPriceHours,
      updatedAt,
      wsListener: stats.listener
        ? {
            status: stats.listener.status || '',
            lastHeartbeat: toIsoString(stats.listener.finished_at),
            stats: stats.listener.stats_json || {}
          }
        : null
    },
    weekly,
    daily,
    routes,
    pools,
    excluded,
    recent_events: recentResult.rows.map((row) => ({
      event_key: String(row.event_key || ''),
      height: Number(row.height) || 0,
      block_time: toIsoString(row.block_time),
      swap_id: String(row.swap_id || ''),
      pool: String(row.pool || ''),
      coin: String(row.coin || ''),
      memo: String(row.memo || ''),
      liquidity_fee_rune: roundNumber(row.liquidity_fee_rune, 8),
      rune_price_usd: Number(row.rune_price_usd) || 0,
      ...normalizeFeePricing(row),
      classification: String(row.classification || ''),
      source_contract: String(row.source_contract || ''),
      source_label: String(row.source_label || ''),
      source_denom: String(row.source_denom || ''),
      source: String(row.source || '')
    }))
  };
}

export async function writeRujiraBaseFeeListenerHeartbeat(payload = {}) {
  await upsertRows({ query }, 'rujira_base_fee_job_runs', [{
    id: '00000000-0000-0000-0000-000000000013',
    job_name: 'rujira-base-fees-ws-listener',
    started_at: payload.started_at || new Date().toISOString(),
    finished_at: payload.finished_at || new Date().toISOString(),
    status: payload.status || 'running',
    error: payload.error || null,
    stats_json: payload.stats_json || {}
  }], {
    conflictColumns: ['id'],
    jsonColumns: ['stats_json']
  });
}

async function runRujiraBaseFeesLegacyIngestion(client, initialStats = {}) {
  const stats = {
    ...initialStats,
    action_scan: null,
    block_scan: null,
    pricing: null,
    provider_cooldown: Boolean(initialStats.provider_cooldown)
  };

  try {
    stats.action_scan = await ingestRujiraBaseFeeSources(client);
  } catch (error) {
    if (!isRujiraBaseFeeProviderRateLimit(error)) {
      throw error;
    }
    stats.provider_cooldown = true;
    stats.action_scan = {
      error: error.message,
      rate_limited_until: await putActionSyncCooldown(client, error)
    };
  }

  try {
    stats.block_scan = await processRujiraBaseFeeBlocks(client);
  } catch (error) {
    if (!isRujiraBaseFeeProviderRateLimit(error)) {
      throw error;
    }
    stats.provider_cooldown = true;
    stats.block_scan = {
      error: error.message,
      rate_limited_until: await putActionSyncCooldown(client, error)
    };
  }

  stats.pricing = await refreshRujiraBaseFeePrices(client);

  return stats;
}

export async function runRujiraBaseFeesIngestion(client) {
  return runRujiraBaseFeesLegacyIngestion(client);
}
