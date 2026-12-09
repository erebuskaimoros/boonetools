import { priceFinancialSwapRows, priceFinancialSwapRowsAtPrices } from './financials-swap-pricing.js';
export { priceFinancialSwapRows, priceFinancialSwapRowsAtPrices } from './financials-swap-pricing.js';
import { midgardActionTimestampSeconds } from '../../../shared/dynamic-fees/affiliate-volume.js';
import { loadPoolSwapVerificationCandidates } from './financials-pool-swaps.js';
import { readFinancialSwapVerificationPause, deferFinancialSwapVerification, clearFinancialSwapVerificationPause,
  financialSwapVerificationSchedule } from './financials-swap-verification-pause.js';

export const FINANCIAL_SWAP_CANDIDATE_RANK = 12;
export const FINANCIAL_SWAP_SELECTION_TTL_MS = 15 * 60_000;
export const FINANCIAL_SWAP_SETTLE_DELAY_MS = 10 * 60_000;
export const STALE_INCOMPLETE_SWAP_MIN_AGE_MS = 15 * 60_000;
export const STALE_INCOMPLETE_SWAP_RETRY_MS = 30 * 60_000;
const VERIFY_BACKOFF_MS = [10 * 60_000, 30 * 60_000, 3600_000, 6 * 3600_000, 24 * 3600_000];
const RUNE = 'THOR.RUNE';
const positive = value => value !== null && value !== '' && Number.isFinite(Number(value)) && Number(value) > 0;
const integer = value => /^\d+$/.test(String(value ?? ''));
const PLAINTEXT_EVENT_KEYS = new Set([
  'pool', 'id', 'coin', 'emit_asset', 'liquidity_fee_in_rune', 'tx_id', 'deposit', 'out',
  'payout', 'thorname', 'owner', 'accrued_fee', 'bps', 'mode',
  'bond_reward', 'dev_fund_reward', 'income_burn', 'tcy_stake_reward', 'marketing_fund_reward', 'pol_reserve_reward'
]);

// Finalized events may carry legacy base64 attribute keys and values.
// Require canonical base64 length (% 4 === 0) and exact round-trip so short
// plaintext symbols like "LTC", "ZEC", "dx", and "ej" are never corrupted.
export function decodedEventText(value) {
  const text = String(value ?? '');
  if (text.length >= 4 && text.length % 4 === 0
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    const candidate = Buffer.from(text, 'base64').toString('utf8');
    if (candidate && /^[\x20-\x7e]+$/.test(candidate)
      && Buffer.from(candidate, 'utf8').toString('base64') === text) return candidate;
  }
  return text;
}

export function eventAttributes(event) {
  const raw = Array.isArray(event?.attributes) ? event.attributes : [];
  // CometBFT v0.37+ emits plaintext attributes; skipping base64 decoding when
  // plaintext keys are already present prevents corrupting 4-char plaintext
  // values (e.g. "RUNE" -> "ECD").
  const plaintext = raw.some(item => PLAINTEXT_EVENT_KEYS.has(String(item?.key ?? '')));
  if (plaintext) return new Map(raw.map(item => [String(item?.key ?? ''), String(item?.value ?? '')]));
  return new Map(raw.map(item => [decodedEventText(item?.key), decodedEventText(item?.value)]));
}

export function isWsPricedCandidate(row) {
  return Boolean(row && row.status !== 'excluded' && row.complete === true
    && row.swapped_rune_e8 != null && integer(row.swapped_rune_e8) && BigInt(row.swapped_rune_e8) > 0n
    && row.fee_rune_e8 != null && integer(row.fee_rune_e8)
    && row.input_asset && row.input_e8 != null && integer(row.input_e8));
}

function coin(value) {
  const match = /^(\d{1,39}) (\S+)$/.exec(String(value ?? '').trim());
  return match ? { amount: BigInt(match[1]), asset: match[2].toUpperCase() } : null;
}

/** Attribute only explicit swap-event pool fees; route totals cannot be split
 * reliably after the fact. Multiple legs/sub-swaps in one block are summed. */
export function parseFinancialPoolSwapFees(events) {
  const fees = new Map();
  let complete = true;
  for (const event of Array.isArray(events) ? events : []) {
    if (decodedEventText(event?.type).toLowerCase() !== 'swap') continue;
    const values = eventAttributes(event);
    const txId = values.get('id')?.trim().toUpperCase();
    const asset = values.get('pool')?.trim().toUpperCase();
    const fee = values.get('liquidity_fee_in_rune');
    if (!txId || !asset || asset.length > 160 || !/^[A-Z0-9]+\.[A-Z0-9._:-]+$/.test(asset) || !integer(fee)) {
      complete = false; continue;
    }
    const key = `${txId}/${asset}`;
    const previous = fees.get(key);
    fees.set(key, { txId, asset, feeRuneE8: String(BigInt(previous?.feeRuneE8 || 0) + BigInt(fee)) });
  }
  return { complete, fees: [...fees.values()] };
}

/** Swap records in one finalized block, valued at that block's RUNE rate for
 * the input asset. A stream is recorded at its first sub-swap (that leg times
 * quantity) and at its completion (the actual deposit). Every intermediate
 * block contributes fees; input notional never gates fee eligibility. */
export function parseFinancialSwapCandidates(events) {
  const txs = new Map(), rates = new Map([[RUNE, [1n, 1n]]]);
  const tx = txId => txs.get(txId) || txs.set(txId, { legs: [] }).get(txId);
  for (const event of Array.isArray(events) ? events : []) {
    const type = decodedEventText(event?.type).toLowerCase();
    if (type !== 'swap' && type !== 'streaming_swap') continue;
    const values = eventAttributes(event);
    if (type === 'streaming_swap') {
      const txId = values.get('tx_id')?.trim().toUpperCase(), deposit = coin(values.get('deposit'));
      if (txId && deposit) tx(txId).completion = { deposit, outputAsset: coin(values.get('out'))?.asset || '' };
      continue;
    }
    const txId = values.get('id')?.trim().toUpperCase(), input = coin(values.get('coin'));
    const emit = coin(values.get('emit_asset')), fee = values.get('liquidity_fee_in_rune');
    // Every X -> RUNE leg in the block, from any transaction, prices asset X.
    if (input && input.asset !== RUNE && emit?.asset === RUNE && integer(fee)) {
      const [num, den] = rates.get(input.asset) || [0n, 0n];
      rates.set(input.asset, [num + emit.amount + BigInt(fee), den + input.amount]);
    }
    if (txId && input) tx(txId).legs.push({ input, emit, quantity: values.get('streaming_swap_quantity')?.trim() || '0',
      count: values.get('streaming_swap_count')?.trim(), fee: integer(fee) ? BigInt(fee) : null });
  }
  const candidates = [];
  for (const [txId, { legs, completion }] of txs) {
    const start = legs.find(leg => leg.count === '1');
    const quantity = /^\d{1,9}$/.test(legs[0]?.quantity) ? Number(legs[0].quantity) : null;
    const outputAsset = legs.at(-1)?.emit?.asset || '';
    let record;
    if (completion) {
      record = { inputAsset: completion.deposit.asset, inputE8: completion.deposit.amount,
        outputAsset: completion.outputAsset, streaming: true, started: Boolean(start), complete: true };
    } else if (quantity !== null && quantity <= 1) {
      const inputAsset = legs[0].input.asset;
      record = { inputAsset, inputE8: legs.filter(leg => leg.input.asset === inputAsset).reduce((sum, leg) => sum + leg.input.amount, 0n),
        outputAsset, streaming: false, started: true, complete: true };
    } else if (quantity !== null && legs.length) {
      const first = start || legs[0];
      record = { inputAsset: first.input.asset, inputE8: first.input.amount * BigInt(quantity),
        outputAsset, streaming: true, started: Boolean(start), complete: false };
    } else continue;
    const [num, den] = rates.get(record.inputAsset) || [0n, 0n];
    const feeRuneE8 = legs.some(leg => leg.fee === null) ? null : String(legs.reduce((sum, leg) => sum + leg.fee, 0n));
    let swappedRuneE8 = '0';
    if (legs.length) {
      // Price only input-side legs so double swaps (X -> RUNE -> Y) never double-count volume.
      const inputLegs = legs.filter(leg => leg.input.asset === record.inputAsset);
      if (!inputLegs.length) swappedRuneE8 = null;
      else {
        let executedRune = 0n;
        for (const leg of inputLegs) {
          if (leg.input.asset === RUNE && leg.emit?.asset && leg.emit.asset !== RUNE) {
            executedRune += leg.input.amount;
          } else if (leg.input.asset !== RUNE && leg.emit?.asset === RUNE && leg.fee !== null) {
            executedRune += leg.emit.amount + leg.fee;
          } else {
            executedRune = null;
            break;
          }
        }
        swappedRuneE8 = executedRune === null ? null : String(executedRune);
      }
    }
    candidates.push({ txId, ...record, inputE8: String(record.inputE8),
      runeValueE8: den ? String(record.inputE8 * num / den) : '0', feeRuneE8, swappedRuneE8 });
  }
  return candidates;
}

/** A successful Midgard swap action as a ranked day row, or why it cannot rank. */
export function financialSwapRow(action) {
  const seconds = midgardActionTimestampSeconds(action.date);
  const txId = action.in?.find(leg => leg.txID)?.txID;
  const exclude = kind => ({ exclusion: { txId: txId ? String(txId).toUpperCase() : null, kind } });
  if (action.status !== 'success') return exclude('pending');
  const inputs = (action.in || []).flatMap(leg => leg.coins || []);
  const asset = inputs[0]?.asset;
  const price = action.metadata?.swap?.inPriceUSD;
  // One source asset per route. Never turn an unpriced swap into a zero.
  if (!txId || !inputs.length || inputs.some(coin => coin.asset !== asset || !integer(coin.amount))) {
    return exclude('unpriced');
  }
  const inputAmount = Number(inputs.reduce((sum, coin) => sum + BigInt(coin.amount), 0n)) / 1e8;
  if (!Number.isFinite(inputAmount)) return exclude('unpriced');
  const volumeUsd = positive(price) && Number.isFinite(inputAmount * Number(price)) ? inputAmount * Number(price) : null;
  const outputs = (action.out || []).filter(leg => !leg.affiliate).flatMap(leg => leg.coins || []);
  const fee = action.metadata?.swap?.liquidityFee;
  const runePriceUsd = asset === RUNE && positive(price) ? Number(price)
    : outputs[0]?.asset === RUNE && positive(action.metadata?.swap?.outPriceUSD) ? Number(action.metadata.swap.outPriceUSD) : null;
  const row = { txId: String(txId).toUpperCase(), timestamp: new Date(seconds * 1000).toISOString(),
    inputAsset: asset, inputAmount, outputAsset: outputs[0]?.asset || action.metadata?.swap?.streamingSwapMeta?.outCoin?.asset || '',
    volumeUsd, feeRune: integer(fee) ? Number(BigInt(fee)) / 1e8 : null, runePriceUsd, streaming: Boolean(action.metadata?.swap?.isStreamingSwap) };
  return { row: priceFinancialSwapRowsAtPrices([row])[0] };
}

/** A txid search can include related actions. Only a successful action with
 * this exact inbound ID settles it; a refund counts only without a swap. */
export function financialSwapSettlement(actions, txId) {
  const related = actions.filter(action =>
    ['swap', 'refund'].includes(action?.type)
    && Array.isArray(action.in) && String(action.in.find(leg => leg?.txID)?.txID || '').trim().toUpperCase() === txId);
  const matches = related.filter(action => action.status === 'success');
  const action = matches.find(candidate => {
    const seconds = midgardActionTimestampSeconds(candidate.date);
    return candidate.type === 'swap' && seconds > 0 && Number.isFinite(seconds)
      && Number.isFinite(new Date(seconds * 1000).getTime());
  }) || (!related.some(candidate => candidate.type === 'swap')
    && matches.find(candidate => candidate.type === 'refund'));
  return { related, action: action || null };
}

/** Each window's fee leaders plus in-progress streams. Ranking happens in SQL:
 * a UTC day holds ~100k swaps and only the top few are ever verified. */
export async function loadSwapVerificationCandidates(client, now, rankLimit) {
  const { rows } = await client.query(`with windows as (
      select start_at as window_from, start_at + interval '24 hours' as window_to
      from generate_series(date_trunc('day', $1::timestamptz at time zone 'UTC') at time zone 'UTC' - interval '3 days',
        date_trunc('day', $1::timestamptz at time zone 'UTC') at time zone 'UTC', interval '24 hours') start_at
      union
      select coalesce(window_start, day::timestamp at time zone time_zone),
        coalesce(window_end, (day + 1)::timestamp at time zone time_zone)
      from financials_day_rankings where (background and coalesce(window_end,
        (day + 1)::timestamp at time zone time_zone) >= $1::timestamptz - interval '3 days')
        or requested_at > $1::timestamptz - interval '2 minutes'
      union
      select remembered.window_from, remembered.window_to from financials_swap_verification_windows remembered
      join financials_swap_candidates waiting on waiting.tx_id = remembered.tx_id
      where waiting.status in ('observed','pending') and waiting.complete
        and coalesce(waiting.next_check_at, waiting.completed_at + interval '10 minutes') <= $1::timestamptz
    ), ranked as (select candidate.tx_id, candidate.status, candidate.checks, candidate.next_check_at, candidate.complete,
      candidate.completed_at, candidate.first_seen_at, candidate.fee_rune_e8, candidate.swapped_rune_e8,
      candidate.input_asset, candidate.input_e8, candidate.output_asset, candidate.streaming, candidate.verified_row,
      windows.window_from, windows.window_to,
      row_number() over (partition by windows.window_from, windows.window_to
        order by candidate.fee_rune_e8 desc nulls last, candidate.tx_id) as fee_rank
    from windows join financials_swap_candidates candidate on candidate.started
      and candidate.first_seen_at >= windows.window_from and candidate.first_seen_at < windows.window_to
    where candidate.status <> 'excluded'
      and windows.window_from >= (select fee_started_at from financials_swap_ledger)
    ) select tx_id, status, checks, next_check_at, complete, completed_at, first_seen_at, fee_rune_e8::text,
      swapped_rune_e8::text, input_asset, input_e8::text, output_asset, streaming,
      verified_row, window_from, window_to
    from ranked
    -- Only a window's fee leaders can rank; never load the day's full swap set.
    where fee_rank <= $2::int or not complete`, [new Date(now).toISOString(), rankLimit]);
  return rows;
}

/** Price all retained candidates before choosing a bounded verification batch.
 * Local windows are independent rankings: filtering the UTC top 12 would lose
 * a small high-fee swap when another part of that UTC day is busier. */
export async function verifyFinancialSwapCandidates(client, { getJson, now = Date.now, maxRequests = 5, signal,
  poolScopes = false, selection = null, wsSwapPricing = false } = {}) {
  if (signal?.aborted) return 0;
  const atStart = now();
  const pause = await readFinancialSwapVerificationPause(client, atStart);
  const rankLimit = 4 * FINANCIAL_SWAP_CANDIDATE_RANK;
  // Ranking four days of swaps takes seconds in Postgres. A long-lived caller
  // passes `selection` to reuse it between passes; checked rows are updated in place.
  let candidates = selection?.candidates && atStart - selection.at < FINANCIAL_SWAP_SELECTION_TTL_MS && atStart >= selection.at
    ? selection.candidates : null;
  if (!candidates) {
    candidates = await loadSwapVerificationCandidates(client, atStart, rankLimit);
    if (poolScopes) for (const row of await loadPoolSwapVerificationCandidates(client, atStart, rankLimit)) candidates.push(row);
    if (selection) Object.assign(selection, { at: atStart, candidates });
  }
  const remember = (txId, changes) => {
    // Excluded rows leave the ranking, as they would on a fresh selection.
    for (let index = candidates.length - 1; index >= 0; index--) {
      if (candidates[index].tx_id !== txId) continue;
      if (changes.status === 'excluded') candidates.splice(index, 1);
      else Object.assign(candidates[index], changes);
    }
  };
  if (!candidates.length) return 0;
  const from = candidates.reduce((earliest, row) => Math.min(earliest, new Date(row.window_from).getTime()), Infinity) / 1000;
  const to = candidates.reduce((latest, row) => Math.max(latest, new Date(row.window_to).getTime()), -Infinity) / 1000;
  const pricingKey = row => `${row.pool_asset || ''}/${row.tx_id}`;
  const unique = [...new Map(candidates.map(row => [pricingKey(row), { ...candidatePricingRow(row, { wsSwapPricing }), txId: pricingKey(row) }])).values()];
  const priced = new Map((await priceFinancialSwapRows(client, unique, { from, to })).map(row => [row.txId, row]));
  const windows = new Map();
  for (const row of candidates) {
    const key = `${row.pool_asset || ''}/${new Date(row.window_from).toISOString()}/${new Date(row.window_to).toISOString()}`;
    if (!windows.has(key)) windows.set(key, []);
    windows.get(key).push({ ...row, feeUsd: priced.get(pricingKey(row))?.feeUsd ?? null });
  }
  const needsVerification = row => ['observed', 'pending'].includes(row.status)
    && !(wsSwapPricing && isWsPricedCandidate(row));
  const due = new Map(), remembered = [];
  for (const rows of windows.values()) {
    rows.sort(candidateOrder);
    // Missing source prices remain disclosed. Check their highest native-fee
    // candidates too: a native RUNE action can supply its exact USD price.
    const eligible = [...rows.filter(row => row.feeUsd !== null).slice(0, FINANCIAL_SWAP_CANDIDATE_RANK),
      ...rows.filter(row => row.feeUsd === null).slice(0, FINANCIAL_SWAP_CANDIDATE_RANK)];
    remembered.push({ from: new Date(rows[0].window_from).toISOString(), to: new Date(rows[0].window_to).toISOString(),
      ids: [...new Set([...eligible, ...rows.filter(row => !row.complete)]
        .filter(needsVerification).map(row => row.tx_id))] });
    for (const [rank, row] of eligible.entries()) {
      if (!needsVerification(row) || !row.complete
        || new Date(row.completed_at).getTime() > atStart - FINANCIAL_SWAP_SETTLE_DELAY_MS
        || row.next_check_at && new Date(row.next_check_at).getTime() > atStart) continue;
      if (!due.has(row.tx_id) || rank < due.get(row.tx_id).rank) due.set(row.tx_id, { ...row, rank });
    }
  }
  // Checkpoint eligibility before any provider call, including budget deferral.
  const rememberedWindows = new Map();
  for (const window of remembered) {
    const key = `${window.from}/${window.to}`;
    const previous = rememberedWindows.get(key);
    rememberedWindows.set(key, { ...window, ids: [...new Set([...(previous?.ids || []), ...window.ids])] });
  }
  await client.query(`with windows as (select * from jsonb_to_recordset($1::jsonb)
      as incoming("from" timestamptz, "to" timestamptz, ids jsonb)), inserted as (
      insert into financials_swap_verification_windows(window_from,window_to,tx_id)
      select windows."from", windows."to", id from windows cross join lateral jsonb_array_elements_text(windows.ids) id
      on conflict do nothing
    ) delete from financials_swap_verification_windows saved using windows
      where saved.window_from = windows."from" and saved.window_to = windows."to" and not (windows.ids ? saved.tx_id)`,
    [JSON.stringify([...rememberedWindows.values()])]);
  // Keep window eligibility checkpointed during a pause, including arrivals
  // since the last batch. Admission resumes only at the stored retry horizon.
  if (pause) return 0;
  const rows = [...due.values()].sort((a, b) => a.rank - b.rank || candidateOrder(a, b)).slice(0, Math.max(1, Math.min(25, Math.trunc(maxRequests) || 1)));
  let checked = 0;
  for (const row of rows) {
    if (signal?.aborted) break;
    let actions;
    try {
      actions = (await getJson(`/actions?${new URLSearchParams({ txid: row.tx_id, limit: '50' })}`))?.actions;
      if (!Array.isArray(actions)) throw new Error('Invalid swap candidate lookup');
    } catch (error) {
      if (signal?.aborted || error.code === 'MIDGARD_BUDGET_ABORTED') break;
      if (error.code === 'MIDGARD_BUDGET_DEFERRED' || error.skipProvider) {
        await deferFinancialSwapVerification(client, error, row.tx_id, now());
        break;
      }
      const retryAt = new Date(now() + 60_000).toISOString();
      await client.query(`update financials_swap_candidates set last_error = $2, next_check_at = $3::timestamptz
        where tx_id = $1`, [row.tx_id, error.message, retryAt]);
      remember(row.tx_id, { next_check_at: retryAt });
      continue;
    }
    const at = now();
    if (!checked) await clearFinancialSwapVerificationPause(client, at);
    const { related, action } = financialSwapSettlement(actions, row.tx_id);
    const ranked = action?.type === 'swap' ? financialSwapRow(action).row : null;
    const valid = ranked && ranked.feeRune !== null;
    // The first finalized sub-swap owns the day even if Midgard's action date
    // changes later. SQL uses the latest stored start if repair races lookup.
    const status = valid ? 'verified' : action ? 'excluded' : related.length ? 'pending' : row.status;
    const nextCheckAt = action ? null : new Date(at + VERIFY_BACKOFF_MS[Math.min(row.checks, VERIFY_BACKOFF_MS.length - 1)]).toISOString();
    await client.query(`update financials_swap_candidates set status = $2,
        verified_row = case when $3::jsonb is null then null else jsonb_set($3::jsonb, '{timestamp}',
          to_jsonb(to_char(first_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) end,
        checks = checks + 1, next_check_at = $4::timestamptz, last_error = $5,
        updated_at = $6::timestamptz where tx_id = $1`,
    [row.tx_id, status, valid ? JSON.stringify(ranked) : null, nextCheckAt,
      valid || !action ? '' : action.type === 'swap' ? 'unpriced' : 'refunded', new Date(at).toISOString()]);
    if (action) await client.query('delete from financials_swap_verification_windows where tx_id = $1', [row.tx_id]);
    remember(row.tx_id, { status, checks: row.checks + 1, next_check_at: nextCheckAt, ...(valid ? { verified_row: ranked } : {}) });
    checked++;
  }
  return checked;
}

export function candidatePricingRow(row, { wsSwapPricing = false } = {}) {
  const base = row.verified_row || (wsSwapPricing && isWsPricedCandidate(row) ? {
    inputAsset: row.input_asset,
    inputAmount: Number(BigInt(row.input_e8)) / 1e8,
    outputAsset: row.output_asset || '',
    swappedRune: Number(BigInt(row.swapped_rune_e8)) / 1e8,
    runePriceUsd: null,
    streaming: Boolean(row.streaming)
  } : {});
  return { ...base, txId: row.tx_id,
    timestamp: new Date(row.first_seen_at).toISOString(),
    feeRune: !row.pool_asset && typeof row.verified_row?.feeRune === 'number' ? row.verified_row.feeRune
      : row.fee_rune_e8 == null ? null : Number(row.fee_rune_e8) / 1e8 };
}

function candidateOrder(a, b) {
  return (b.feeUsd ?? -1) - (a.feeUsd ?? -1)
    || Number(b.fee_rune_e8 ?? 0) - Number(a.fee_rune_e8 ?? 0)
    || a.tx_id.localeCompare(b.tx_id);
}

/** Day rows stored before ranked rows carried feeRune get one lookup each by
 * transaction ID; a null fee records the check. Stored payloads are never
 * edited. Errors stop or skip exactly as in verification. */
export async function fillFinancialSwapFees(client, { getJson, now = Date.now, maxRequests = 5, signal } = {}) {
  if (signal?.aborted) return 0;
  const { rows } = await client.query(`select swap->>'txId' as tx_id from financials_day_details,
      jsonb_array_elements(case when jsonb_typeof(payload_json->'swaps') = 'array' then payload_json->'swaps' else '[]'::jsonb end) swap
    where jsonb_typeof(swap->'txId') = 'string' and not (swap ? 'feeRune')
      and not exists (select 1 from financials_swap_fees fee where fee.tx_id = swap->>'txId')
    group by 1 order by max(day) desc, 1 limit $1`, [Math.max(1, Math.trunc(maxRequests) || 1)]);
  let filled = 0;
  for (const { tx_id: txId } of rows) {
    if (signal?.aborted) break;
    let actions;
    try {
      actions = (await getJson(`/actions?${new URLSearchParams({ txid: txId, limit: '50' })}`))?.actions;
      if (!Array.isArray(actions)) throw new Error('Invalid swap fee lookup');
    } catch (error) {
      if (signal?.aborted || error.code === 'MIDGARD_BUDGET_DEFERRED' || error.skipProvider) break;
      continue;
    }
    const { action } = financialSwapSettlement(actions, txId);
    const fee = action?.type === 'swap' ? action.metadata?.swap?.liquidityFee : null;
    await client.query(`insert into financials_swap_fees (tx_id, fee_rune_e8, checked_at) values ($1, $2::numeric, $3::timestamptz)
      on conflict (tx_id) do nothing`, [txId, integer(fee) ? String(fee) : null, new Date(now()).toISOString()]);
    filled++;
  }
  return filled;
}

export async function readFinancialSwapLedgerStart(client) {
  const { rows = [] } = await client.query('select fee_started_at as started_at from financials_swap_ledger');
  const started = rows[0]?.started_at ? new Date(rows[0].started_at).getTime() : NaN;
  return Number.isFinite(started) ? started : null;
}

/** Only windows starting after complete fee capture began can use the ledger. */
export const financialSwapLedgerCovers = (startedAt, dayOrBounds) =>
  startedAt !== null && (typeof dayOrBounds === 'string' ? Date.parse(`${dayOrBounds}T00:00:00Z`) : dayOrBounds.from * 1000) >= startedAt;

/** Select the whole exact start-time window, then price and rank it. */
export async function readFinancialSwapLedgerDay(client, dayOrBounds, now = Date.now(),
  { wsSwapPricing = false } = {}) {
  const pause = await readFinancialSwapVerificationPause(client, now);
  const from = typeof dayOrBounds === 'string' ? Date.parse(`${dayOrBounds}T00:00:00Z`) / 1000 : dayOrBounds.from;
  const to = typeof dayOrBounds === 'string' ? from + 86400 : dayOrBounds.to;
  // Fee leaders, in-progress streams and disclosed unpriced exclusions only: a
  // day holds ~100k candidates and the ranking below needs a few dozen.
  const { rows } = await client.query(`select tx_id, status, verified_row, last_error, checks, updated_at,
      first_seen_at, complete, fee_rune_e8::text, swapped_rune_e8::text,
      input_asset, input_e8::text, output_asset, streaming, due_at
    from (select *, coalesce(next_check_at, completed_at + interval '10 minutes') as due_at,
        row_number() over (partition by status = 'excluded' order by fee_rune_e8 desc nulls last, tx_id) as fee_rank
      from financials_swap_candidates where started and first_seen_at >= $1::timestamptz
        and first_seen_at < $2::timestamptz) ranked
    where (status <> 'excluded' and (fee_rank <= $3::int or not complete))
      or (status = 'excluded' and last_error = 'unpriced' and fee_rank <= $3::int)`,
  [new Date(from * 1000).toISOString(), new Date(to * 1000).toISOString(), 4 * FINANCIAL_SWAP_CANDIDATE_RANK]);
  const priced = new Map((await priceFinancialSwapRows(client, rows.map(row => candidatePricingRow(row, { wsSwapPricing })), { from, to }))
    .map(row => [row.txId, row]));
  const isSettled = row => (row.status === 'verified' && Boolean(row.verified_row))
    || (wsSwapPricing && isWsPricedCandidate(row));
  const ranked = rows.filter(row => row.status !== 'excluded').map(row => ({ ...row, feeUsd: priced.get(row.tx_id).feeUsd }))
    .sort(candidateOrder);
  const leaders = [...ranked.filter(row => row.feeUsd !== null).slice(0, FINANCIAL_SWAP_CANDIDATE_RANK),
    ...ranked.filter(row => row.feeUsd === null).slice(0, FINANCIAL_SWAP_CANDIDATE_RANK)];
  const pending = [...new Map([...leaders, ...ranked.filter(row => !row.complete)]
    .filter(row => ['observed', 'pending'].includes(row.status) && !(wsSwapPricing && isWsPricedCandidate(row)))
    .map(row => [row.tx_id, row])).values()];
  const checked = rows.filter(row => row.status !== 'observed' || row.checks > 0).map(row => new Date(row.updated_at).getTime());
  const due = pending.filter(row => row.due_at).map(row => new Date(row.due_at).getTime());
  const unpriced = rows.filter(row => row.status === 'excluded' && row.last_error === 'unpriced'
    || isSettled(row) && priced.get(row.tx_id).feeUsd === null).map(row => row.tx_id);
  return { swaps: ranked.filter(row => isSettled(row) && priced.get(row.tx_id).feeUsd !== null)
      .map(row => priced.get(row.tx_id)),
    pending: pending.map(row => row.tx_id), unpriced,
    checkedAt: checked.length ? new Date(checked.reduce((latest, at) => Math.max(latest, at), -Infinity)).toISOString() : null,
    ...financialSwapVerificationSchedule(due, pause, now) };
}

async function resolveReconciledCompletedAt(client, txId, details, fallbackTime) {
  const outboundHeight = Number(details?.outbound_height);
  if (Number.isSafeInteger(outboundHeight) && outboundHeight > 0) {
    try {
      const { rows = [] } = await client.query('select block_time from financials_reward_blocks where height = $1', [outboundHeight]);
      if (rows[0]?.block_time) return new Date(rows[0].block_time).toISOString();
    } catch { /* fall back to last sub-swap block time */ }
  }
  try {
    const { rows = [] } = await client.query(
      `select max(blocks.block_time) as block_time
         from financials_swap_fee_blocks fees
         join financials_reward_blocks blocks on blocks.height = fees.height
        where fees.tx_id = $1`,
      [txId]
    );
    if (rows[0]?.block_time) return new Date(rows[0].block_time).toISOString();
  } catch { /* fall back to first_seen_at */ }
  return new Date(fallbackTime).toISOString();
}

/**
 * Reconcile historical or missed `complete = false` streaming/limit swaps whose
 * closing `streaming_swap` event landed outside EndBlock (e.g. user-cancelled
 * limit swaps in `txs_results` prior to tx-event capture). Fail-closed: only
 * settles rows absent from live `/thorchain/swaps/streaming` AND explicitly
 * confirmed `tx.status === 'done'` by `/thorchain/tx/details/{txid}`, then
 * invalidates affected `financials_ledger_swap_days` rows so rollups rebuild.
 */
export async function reconcileStaleIncompleteSwaps(client, {
  getThornodeJson,
  now = Date.now,
  maxChecks = 15,
  minAgeMs = STALE_INCOMPLETE_SWAP_MIN_AGE_MS,
  signal
} = {}) {
  if (signal?.aborted || typeof getThornodeJson !== 'function') {
    return { checked: 0, completed: 0, invalidatedDays: [] };
  }
  const atStart = Number(now());
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(maxChecks) || 15)));
  const scanLimit = Math.max(limit + 200, 250);
  const { rows = [] } = await client.query(
    `select tx_id, day::text as day, first_seen_at
       from financials_swap_candidates
      where started
        and not complete
        and status in ('observed', 'pending')
        and first_seen_at <= $1::timestamptz
        and (next_check_at is null or next_check_at <= $2::timestamptz)
      order by first_seen_at desc
      limit $3`,
    [new Date(atStart - minAgeMs).toISOString(), new Date(atStart).toISOString(), scanLimit]
  );
  if (!rows.length) return { checked: 0, completed: 0, invalidatedDays: [] };

  const activeList = await getThornodeJson('/thorchain/swaps/streaming');
  if (!Array.isArray(activeList)) return { checked: 0, completed: 0, invalidatedDays: [] };
  const activeIds = new Set(activeList
    .map(item => String(item?.tx_id || '').trim().toUpperCase())
    .filter(Boolean));

  const targets = rows
    .filter(row => !activeIds.has(String(row.tx_id || '').trim().toUpperCase()))
    .slice(0, limit);
  if (!targets.length) return { checked: 0, completed: 0, invalidatedDays: [] };

  let checked = 0;
  let completed = 0;
  const touchedDays = new Set();
  for (const row of targets) {
    if (signal?.aborted) break;
    let details;
    try {
      details = await getThornodeJson(`/thorchain/tx/details/${encodeURIComponent(row.tx_id)}`);
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.skipProvider) break;
      const retryAt = new Date(Number(now()) + STALE_INCOMPLETE_SWAP_RETRY_MS).toISOString();
      await client.query(
        'update financials_swap_candidates set next_check_at = $2::timestamptz where tx_id = $1 and not complete',
        [row.tx_id, retryAt]
      ).catch(() => {});
      continue;
    }
    checked++;
    const txStatus = String(details?.tx?.status || '').trim().toLowerCase();
    if (txStatus !== 'done') {
      const retryAt = new Date(Number(now()) + STALE_INCOMPLETE_SWAP_RETRY_MS).toISOString();
      await client.query(
        'update financials_swap_candidates set next_check_at = $2::timestamptz where tx_id = $1 and not complete',
        [row.tx_id, retryAt]
      ).catch(() => {});
      continue;
    }
    const completedAt = await resolveReconciledCompletedAt(client, row.tx_id, details, row.first_seen_at);
    const updated = await client.query(
      `update financials_swap_candidates
          set complete = true,
              completed_at = coalesce(completed_at, $2::timestamptz),
              next_check_at = null
        where tx_id = $1 and not complete`,
      [row.tx_id, completedAt]
    );
    if ((updated?.rowCount ?? 1) > 0) {
      completed++;
      if (row.day) touchedDays.add(String(row.day).slice(0, 10));
    }
  }

  const invalidatedDays = [...touchedDays].sort();
  if (invalidatedDays.length) {
    await client.query(
      'delete from financials_ledger_swap_days where day = any($1::date[])',
      [invalidatedDays]
    ).catch(() => {});
  }
  return { checked, completed, invalidatedDays };
}
