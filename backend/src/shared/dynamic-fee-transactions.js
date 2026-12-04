import {
  actionMatchesPair,
  actionOverlapsRange,
  calculatePairLegTotals,
  extractSwapEvents,
  normalizeEpochTransactions
} from '../../../shared/dynamic-fees/transactions.js';
import { fetchMidgardActions } from './midgard.js';
import { fetchThorchainRpc } from './rpc.js';

const PAGE_LIMIT = 50;
export const MAX_PAGES = 15;
const BLOCK_FETCH_CONCURRENCY = 8;
export const MAX_BLOCKS_PER_REQUEST = 150;

function actionTxId(action) {
  return String(action?.in?.[0]?.txID || action?.txID || '').trim().toUpperCase();
}

function actionEndHeight(action) {
  const startHeight = Math.max(0, Math.trunc(Number(action?.height) || 0));
  const lastHeight = Math.max(
    0,
    Math.trunc(Number(action?.metadata?.swap?.streamingSwapMeta?.lastHeight) || 0)
  );
  return Math.max(startHeight, lastHeight);
}

async function runConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex++;
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      }
    }
  );

  await Promise.all(workers);
  return results;
}

export async function fetchDynamicFeeActions({
  affiliate,
  asset,
  fromHeight,
  toHeight = Number.MAX_SAFE_INTEGER,
  fetchActions = fetchMidgardActions,
  maxPages = MAX_PAGES,
  cooldownClient,
  onTruncated
}) {
  const actions = [];
  const seenPageTokens = new Set();
  const seenActions = new Set();
  const pageLimit = Math.max(1, Math.trunc(Number(maxPages) || MAX_PAGES));
  let prevPageToken = '';

  for (let page = 0; page < pageLimit; page += 1) {
    const queryParams = {
      type: 'swap',
      affiliate,
      asset,
      limit: String(PAGE_LIMIT),
      ...(prevPageToken
        ? { prevPageToken }
        : { fromHeight: String(fromHeight) })
    };
    const payload = cooldownClient
      ? await fetchActions(queryParams, { cooldownClient })
      : await fetchActions(queryParams);
    const pageActions = Array.isArray(payload?.actions) ? payload.actions : [];
    let reachedUpperBound = false;
    for (const action of pageActions) {
      const height = Math.max(0, Math.trunc(Number(action?.height) || 0));
      if (height > toHeight) {
        reachedUpperBound = true;
        continue;
      }
      if (height < fromHeight) continue;
      const identity = [
        actionTxId(action),
        action?.date || '',
        action?.height || ''
      ].join(':');
      if (seenActions.has(identity)) continue;
      seenActions.add(identity);
      actions.push(action);
    }
    if (reachedUpperBound || pageActions.length === 0) return actions;

    prevPageToken = String(payload?.meta?.prevPageToken || '');
    if (!prevPageToken) return actions;
    if (seenPageTokens.has(prevPageToken)) {
      throw new Error('Midgard repeated a transaction page token');
    }
    seenPageTokens.add(prevPageToken);
  }

  onTruncated?.('pages');
  return actions;
}

export function getDynamicFeeEventHeights(actions, pair, range, options = {}) {
  const heights = new Set();
  const maxBlocks = Math.max(1, Math.trunc(Number(options.maxBlocks) || MAX_BLOCKS_PER_REQUEST));
  let truncated = false;

  for (const action of Array.isArray(actions) ? actions : []) {
    if (!actionOverlapsRange(action, range) || !actionMatchesPair(action, pair)) continue;
    const startHeight = Math.max(range.startHeight, Math.trunc(Number(action?.height) || 0));
    const endHeight = Math.min(range.endHeight, actionEndHeight(action));
    for (let height = startHeight; height <= endHeight; height += 1) {
      if (!heights.has(height) && heights.size >= maxBlocks) {
        truncated = true;
        break;
      }
      heights.add(height);
    }
    if (truncated) break;
  }

  if (truncated) options.onTruncated?.('blocks');
  return [...heights].sort((left, right) => left - right);
}

export async function buildDynamicFeeEpochTransactions({
  actions,
  pair,
  range,
  cooldownClient,
  maxBlocks = MAX_BLOCKS_PER_REQUEST,
  truncated = false,
  fetchBlockResults = (height) => fetchThorchainRpc(
    '/block_results',
    { height },
    cooldownClient ? { cooldownClient } : {}
  )
}) {
  const matchingActions = (Array.isArray(actions) ? actions : [])
    .filter((action) => actionOverlapsRange(action, range) && actionMatchesPair(action, pair));
  let blocksTruncated = false;
  const heights = getDynamicFeeEventHeights(matchingActions, pair, range, {
    maxBlocks,
    onTruncated: () => { blocksTruncated = true; }
  });
  const blockResults = await runConcurrent(
    heights,
    BLOCK_FETCH_CONCURRENCY,
    (height) => fetchBlockResults(height)
  );
  const swapEvents = blockResults.flatMap(extractSwapEvents);
  const pairLegTotalsByTxId = {};

  for (const action of matchingActions) {
    const txId = actionTxId(action);
    if (!txId || pairLegTotalsByTxId[txId]) continue;
    const totals = calculatePairLegTotals(swapEvents, {
      pair,
      txId,
      memo: action?.metadata?.swap?.memo
    });
    if (totals.eventCount > 0) pairLegTotalsByTxId[txId] = totals;
  }

  return {
    transactions: normalizeEpochTransactions(matchingActions, {
      pair,
      range,
      pairLegTotalsByTxId
    }),
    scanned_block_count: heights.length,
    matched_swap_event_count: Object.values(pairLegTotalsByTxId)
      .reduce((sum, totals) => sum + Number(totals.eventCount || 0), 0),
    truncated: Boolean(truncated || blocksTruncated)
  };
}

export async function getDynamicFeeEpochTransactions({
  affiliate,
  asset,
  pair,
  range,
  epochBlocks,
  fetchActions,
  fetchBlockResults,
  cooldownClient,
  maxPages = MAX_PAGES,
  maxBlocks = MAX_BLOCKS_PER_REQUEST
}) {
  let pagesTruncated = false;
  const actions = await fetchDynamicFeeActions({
    affiliate,
    asset,
    fromHeight: Math.max(1, range.startHeight - epochBlocks),
    toHeight: range.endHeight,
    fetchActions,
    maxPages,
    cooldownClient,
    onTruncated: () => { pagesTruncated = true; }
  });
  return buildDynamicFeeEpochTransactions({
    actions,
    pair,
    range,
    fetchBlockResults,
    cooldownClient,
    maxBlocks,
    truncated: pagesTruncated
  });
}
