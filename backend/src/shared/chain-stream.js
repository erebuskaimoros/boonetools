import {
  parseChainHeaderFromNewBlock,
  parseCompletedStreamingSwapsFromNewBlock
} from './chain-headers.js';
import { parseRujiraBaseFeeBlock } from './rujira-base-fees.js';
import { parseRujiraReservePaymentBlock } from './rujira-reserve-payments.js';
import { observeSystemIncomeBurnBlock } from './burn-tracker-blocks.js';
import { parseSystemIncomePolBlock } from './system-income-pol-blocks.js';
import { FINANCIAL_REVSHARE_FIRST_HEIGHT, parseFinancialRevshareBlock } from './financials-reward-source.js';
import { parsePoolAnalysisSwapBlock } from './pool-analysis-block-swaps.js';
import { parseAffiliatesBlock } from './affiliates-block-events.js';

export function normalizeNewBlockForRujiraBaseFees(data = {}, blockHeight = 0) {
  const finalize = data?.result_finalize_block || data?.result_end_block || {};
  return {
    result: {
      height: String(Number(blockHeight || data?.block?.header?.height) || 0),
      txs_results: Array.isArray(finalize.tx_results)
        ? finalize.tx_results
        : Array.isArray(finalize.txs_results)
          ? finalize.txs_results
          : [],
      finalize_block_events: Array.isArray(finalize.events) ? finalize.events : []
    }
  };
}

export function parseConsolidatedChainBlock(input = {}) {
  const data = input.data || input;
  const header = parseChainHeaderFromNewBlock(data);
  if (!header) return null;
  const baseFeePayload = normalizeNewBlockForRujiraBaseFees(data, header.height);
  const incomeBurn = observeSystemIncomeBurnBlock(data);
  const systemIncomePol = parseSystemIncomePolBlock(data);
  let financialRewards = null;
  let financialRewardsError = '';
  if (header.height >= FINANCIAL_REVSHARE_FIRST_HEIGHT) {
    try { financialRewards = parseFinancialRevshareBlock(data, header.height); }
    catch (error) { financialRewardsError = error.message; }
  }
  let poolSwaps = null;
  let poolSwapsError = '';
  try { poolSwaps = parsePoolAnalysisSwapBlock(data, header.height); }
  catch (error) { poolSwapsError = error.message; }
  let affiliateEvents = null;
  let affiliateEventsError = '';
  try { affiliateEvents = parseAffiliatesBlock(data, header.height); }
  catch (error) { affiliateEventsError = error.message; }
  const completedStreamingSwaps = parseCompletedStreamingSwapsFromNewBlock(data, header.height);
  return {
    header,
    data,
    events: baseFeePayload.result.finalize_block_events,
    completedStreamingSwaps,
    incomeBurnE8: incomeBurn.burnE8,
    incomeBurnObserved: incomeBurn.observed,
    systemIncomePol,
    financialRewards,
    financialRewardsError,
    poolSwaps,
    poolSwapsError,
    affiliateEvents,
    affiliateEventsError,
    reservePayments: parseRujiraReservePaymentBlock(header.height, data, {
      blockTime: header.blockTime,
      source: 'liquify-ws'
    }),
    baseFees: parseRujiraBaseFeeBlock(header.height, baseFeePayload, {
      blockTime: header.blockTime
    }),
    baseFeePayload
  };
}
