import {
  fetchFinancialReserveAnchor, replayFinancialReserveEmissions, replayFinancialReserveEmissionsForward,
  reviewedReserveVersionChange
} from './financials-reserve-emissions.js';

const METHOD = 'historical-reserve-formula-v1';
export const RESERVE_CHECKSUM_INTERVAL_MS = 60 * 60_000;
export const RESERVE_CHECKSUM_MAX_BLOCKS = 720;

function checkedObservation(row) {
  const height = Number(row.height);
  const point = row.reserve_observation;
  if (!Number.isSafeInteger(height) || height < 1 || point?.schemaVersion !== 1 || point.height !== height) {
    throw new Error('Invalid compact Reserve observation height/schema');
  }
  if (reviewedReserveVersionChange(point.configChanges) === false) {
    throw new Error('Reserve configuration transition requires a separately verified boundary');
  }
  if (point.rewardEventCount !== 1) throw new Error('Exactly one verified Reserve rewards event is required');
  for (const key of ['reserveDeltaE8', 'afterRewardsDeltaE8']) {
    if (typeof point[key] !== 'string' || !/^-?\d+$/.test(point[key])) throw new Error(`Invalid compact Reserve ${key}`);
  }
  if (typeof point.rewardTransfersE8 !== 'string' || !/^\d+$/.test(point.rewardTransfersE8)) {
    throw new Error('Invalid compact Reserve reward transfers');
  }
  return point;
}

async function deferRows(client, rows, error, { now, retryMs }) {
  const timestamp = now();
  const evidence = { method: METHOD, error: String(error.message || error).slice(0, 500),
    failed_at: new Date(timestamp).toISOString(), retry_after: new Date(timestamp + retryMs).toISOString() };
  await client.query(
    `update financials_reward_blocks as blocks
     set emissions_evidence = incoming.emissions_evidence
     from jsonb_to_recordset($1::jsonb) as incoming (height bigint, emissions_evidence jsonb)
     where blocks.height = incoming.height
       and (blocks.reserve_emissions_e8 is null or blocks.emissions_method is distinct from $2)`,
    [JSON.stringify(rows.map((row) => ({ height: Number(row.height), emissions_evidence: evidence }))), METHOD]
  );
}

function previousReconstructedAnchor(bottomRow) {
  if (!bottomRow || bottomRow.prev_height == null || !bottomRow.prev_evidence) return null;
  const prevHeight = Number(bottomRow.prev_height);
  if (!Number.isSafeInteger(prevHeight) || prevHeight !== Number(bottomRow.height) - 1) return null;
  const evidence = bottomRow.prev_evidence;
  const anchor = evidence?.anchor;
  if (!anchor?.version || !anchor?.emissionCurve || anchor?.reserveMaxCapE8 == null || !anchor?.blocksPerYear) {
    return null;
  }
  let postBalance = null;
  if (typeof evidence.post_block_reserve_balance_e8 === 'string' && /^\d+$/.test(evidence.post_block_reserve_balance_e8)) {
    postBalance = evidence.post_block_reserve_balance_e8;
  } else if (typeof evidence.reserve_before_rewards_e8 === 'string' && /^\d+$/.test(evidence.reserve_before_rewards_e8)
    && bottomRow.prev_observation?.schemaVersion === 1
    && /^\d+$/.test(String(bottomRow.prev_observation.rewardTransfersE8 ?? ''))
    && /^-?\d+$/.test(String(bottomRow.prev_observation.afterRewardsDeltaE8 ?? ''))) {
    const computed = BigInt(evidence.reserve_before_rewards_e8)
      - BigInt(bottomRow.prev_observation.rewardTransfersE8)
      + BigInt(bottomRow.prev_observation.afterRewardsDeltaE8);
    if (computed >= 0n) postBalance = computed.toString();
  }
  if (postBalance === null) return null;
  const verifiedAnchorHeight = Number(evidence.verified_anchor_height ?? anchor.height);
  const verifiedAnchorAtIso = evidence.verified_anchor_at ?? evidence.reconstructed_at ?? null;
  const verifiedAnchorAtMs = verifiedAnchorAtIso ? Date.parse(verifiedAnchorAtIso) : NaN;
  return {
    anchor: {
      ...anchor,
      height: prevHeight,
      reserveBalanceE8: postBalance
    },
    verifiedAnchorHeight,
    verifiedAnchorAtIso,
    verifiedAnchorAtMs
  };
}

async function persistReplay(client, rows, replay, anchor, now, meta = {}) {
  const observations = new Map(rows.map((row) => [Number(row.height), row.reserve_observation]));
  const reconstructedAt = new Date(now()).toISOString();
  const verifiedAnchorHeight = meta.verifiedAnchorHeight ?? anchor.height;
  const verifiedAnchorAt = meta.verifiedAnchorAt ?? reconstructedAt;
  const values = replay.blocks.map((block) => {
    const obs = observations.get(block.height);
    const postBalanceE8 = block.postBlockReserveBalanceE8 ?? (
      BigInt(block.reserveBeforeRewardsE8) - BigInt(obs.rewardTransfersE8) + BigInt(obs.afterRewardsDeltaE8)
    ).toString();
    return {
      height: block.height,
      reserve_observation: obs,
      reserve_emissions_e8: block.reserveEmissionsE8,
      emissions_method: replay.method,
      emissions_evidence: {
        method: replay.method,
        anchor,
        reserve_before_rewards_e8: block.reserveBeforeRewardsE8,
        post_block_reserve_balance_e8: postBalanceE8,
        verified_anchor_height: verifiedAnchorHeight,
        verified_anchor_at: verifiedAnchorAt,
        ...(meta.forwardFromHeight != null ? { forward_from_height: meta.forwardFromHeight } : {}),
        ...(meta.checksumMismatch ? { checksum_mismatch: meta.checksumMismatch } : {}),
        reconstructed_at: reconstructedAt
      }
    };
  });
  // Amount, reviewed method, immutable observation and height-verified anchor
  // move together in one statement. Concurrent enrichment cannot attach an
  // amount derived from an observation that has since changed.
  const result = await client.query(
    `update financials_reward_blocks as blocks
     set reserve_emissions_e8 = incoming.reserve_emissions_e8,
         emissions_method = incoming.emissions_method,
         emissions_evidence = incoming.emissions_evidence
     from jsonb_to_recordset($1::jsonb) as incoming (
       height bigint, reserve_observation jsonb, reserve_emissions_e8 numeric,
       emissions_method text, emissions_evidence jsonb
     )
     where blocks.height = incoming.height and blocks.reserve_observation = incoming.reserve_observation
       and (blocks.reserve_emissions_e8 is null or blocks.emissions_method is distinct from $2)`,
    [JSON.stringify(values), METHOD]
  );
  return result.rowCount || 0;
}

// One anchor (three height-pinned RPC queries) covers a whole contiguous run.
// Wait for the newest run to grow before anchoring it instead of anchoring
// every live block on its own, aligned to Financials' 5-minute publish cadence.
export const RESERVE_LIVE_BATCH_BLOCKS = 50;
export const RESERVE_LIVE_BATCH_MAX_WAIT_MS = 5 * 60_000;

function invalidAnchor(error) {
  return /unsupported reserve|invalid (?:historical )?reserve|rpc did not return the requested reserve|historical reserve rune balance unavailable/i.test(error.message || '');
}

// Reconstruct each contiguous island against its own historical post-block
// anchor. Live observations and repaired history can arrive in any order; a
// gap is never crossed by carrying a balance or today's parameters backwards.
export async function repairFinancialReserveEmissions(client, options = {}) {
  const limit = Math.max(1, Math.min(5000, Math.trunc(options.limit ?? 5000)));
  const chunkSize = Math.max(1, Math.min(5000, Math.trunc(options.chunkSize ?? 5000)));
  const maxChunks = Math.max(1, Math.min(20, Math.trunc(options.maxChunks ?? 4)));
  const minHeight = Math.max(1, Math.trunc(options.minHeight ?? 1));
  const from = options.from == null ? null : Number(options.from);
  if (![limit, chunkSize, maxChunks, minHeight].every(Number.isSafeInteger)
    || from !== null && !Number.isSafeInteger(from)) throw new Error('Invalid Reserve repair bounds');
  const now = options.now || Date.now;
  const deadline = now() + Math.max(1, Number(options.budgetMs ?? 20_000));
  const retryMs = Math.max(60_000, Number(options.retryMs ?? 60 * 60_000));
  const result = { requested: 0, reconstructed: 0, deferred: 0, chunks: 0, complete: false, errors: [] };
  if (options.signal?.aborted) return result;
  const { rows } = await client.query(
    `select height::text, reserve_observation, extract(epoch from block_time)::float8 as block_time_s,
            prev.prev_height, prev.prev_observation, prev.prev_evidence
     from financials_reward_blocks
     left join lateral (
       select p.height::text as prev_height, p.reserve_observation as prev_observation,
              p.emissions_evidence as prev_evidence
       from financials_reward_blocks p
       where p.height = financials_reward_blocks.height - 1
         and p.emissions_method = $3
         and p.reserve_emissions_e8 is not null
     ) prev on true
     where height >= $1 and ($2::bigint is null or block_time >= to_timestamp($2))
       and reserve_observation is not null
       and (reserve_emissions_e8 is null or emissions_method is distinct from $3)
       and (emissions_evidence->>'retry_after' is null or emissions_evidence->>'retry_after' <= $4)
     order by height desc limit $5`,
    [minHeight, from, METHOD, new Date(now()).toISOString(), limit]
  );
  result.requested = rows.length;
  const chunks = [];
  const invalid = new Map();
  let current = [];
  for (const row of rows) {
    try { checkedObservation(row); }
    catch (error) {
      if (current.length) { chunks.push(current); current = []; }
      const group = invalid.get(error.message) || { rows: [], error };
      group.rows.push(row);
      invalid.set(error.message, group);
      continue;
    }
    if (current.length && (Number(current.at(-1).height) - 1 !== Number(row.height) || current.length >= chunkSize)) {
      chunks.push(current);
      current = [];
    }
    current.push(row);
  }
  if (current.length) chunks.push(current);
  const checksumIntervalMs = Math.max(60_000, Number(options.checksumIntervalMs ?? RESERVE_CHECKSUM_INTERVAL_MS));
  const checksumMaxBlocks = Math.max(1, Math.trunc(options.checksumMaxBlocks ?? RESERVE_CHECKSUM_MAX_BLOCKS));
  const forwardReplayEnabled = options.forwardReplay !== false;
  const checkImmediateForward = (chunk) => {
    if (!forwardReplayEnabled || !chunk?.length) return false;
    if (!chunk.every((row) => !row.reserve_observation.configChanges?.length)) return false;
    const prevAnchor = previousReconstructedAnchor(chunk.at(-1));
    if (!prevAnchor) return false;
    const topHeight = Number(chunk[0].height);
    const needsChecksum = !Number.isSafeInteger(prevAnchor.verifiedAnchorHeight)
      || (topHeight - prevAnchor.verifiedAnchorHeight) >= checksumMaxBlocks
      || !Number.isFinite(prevAnchor.verifiedAnchorAtMs)
      || (now() - prevAnchor.verifiedAnchorAtMs) >= checksumIntervalMs;
    return !needsChecksum;
  };
  const liveBatchBlocks = Math.max(1, Math.trunc(options.liveBatchBlocks ?? RESERVE_LIVE_BATCH_BLOCKS));
  const liveBatchMaxWaitMs = Math.max(0, Number(options.liveBatchMaxWaitMs ?? RESERVE_LIVE_BATCH_MAX_WAIT_MS));
  const newest = chunks[0];
  const newestWaitedMs = now() - Number(newest?.at(-1)?.block_time_s) * 1000;
  const newestIsSmallFreshTail = Boolean(
    newest && newest[0] === rows[0] && newest.length < liveBatchBlocks && newestWaitedMs < liveBatchMaxWaitMs
  );
  // Check prevAnchor + zero configChanges + !needsChecksum BEFORE applying
  // RESERVE_LIVE_BATCH_BLOCKS=50 so anchored live blocks replay immediately on
  // every 5s pass (0 RPC, pure BigInt math), while unanchored islands and due
  // hourly ABCI checksums remain strictly on their own batch/budget gates.
  if (newestIsSmallFreshTail && !checkImmediateForward(newest)) {
    chunks.shift();
    result.waiting = newest.length;
  }
  const immediateForwardChunks = new Set(chunks.filter(checkImmediateForward));
  // Process 0-RPC immediate forward-replay chunks first (<1ms, 0 RPC budget),
  // then anchor the largest unanchored chunk first (stable sort: ties newest-first)
  // so a small unanchored live island never starves an older backlog.
  chunks.sort((left, right) => {
    const leftImmediate = immediateForwardChunks.has(left) ? 1 : 0;
    const rightImmediate = immediateForwardChunks.has(right) ? 1 : 0;
    if (leftImmediate !== rightImmediate) return rightImmediate - leftImmediate;
    return right.length - left.length;
  });
  // Persist explicit invalid-observation deferrals once, rather than letting a
  // permanent transition occupy the front of every future candidate batch.
  for (const { rows: invalidRows, error } of invalid.values()) {
    if (options.signal?.aborted || now() >= deadline) break;
    await deferRows(client, invalidRows, error, { now, retryMs });
    result.deferred += invalidRows.length;
    if (result.errors.length < 4) result.errors.push(error.message);
  }
  const fetchAnchor = options.fetchAnchor || ((height) => {
    if (typeof options.getJson !== 'function') throw new Error('Reserve reconstruction requires an allowlisted historical source');
    return fetchFinancialReserveAnchor(height, { getJson: options.getJson });
  });
  let rpcChunks = 0;
  for (const chunk of chunks) {
    const isZeroRpcCandidate = immediateForwardChunks.has(chunk);
    if (options.signal?.aborted || now() >= deadline || (!isZeroRpcCandidate && rpcChunks >= maxChunks)) break;
    result.chunks++;
    const topHeight = Number(chunk[0].height);
    const bottomHeight = Number(chunk.at(-1).height);
    const prevAnchor = forwardReplayEnabled
      && chunk.every((row) => !row.reserve_observation.configChanges?.length)
      ? previousReconstructedAnchor(chunk.at(-1)) : null;

    if (prevAnchor) {
      let forward = null;
      try {
        forward = replayFinancialReserveEmissionsForward(
          [...chunk].reverse().map((row) => row.reserve_observation),
          prevAnchor.anchor
        );
      } catch {
        forward = null;
      }
      if (forward) {
        const needsChecksum = !Number.isSafeInteger(prevAnchor.verifiedAnchorHeight)
          || (topHeight - prevAnchor.verifiedAnchorHeight) >= checksumMaxBlocks
          || !Number.isFinite(prevAnchor.verifiedAnchorAtMs)
          || (now() - prevAnchor.verifiedAnchorAtMs) >= checksumIntervalMs;
        if (!needsChecksum) {
          const written = await persistReplay(client, chunk, forward, prevAnchor.anchor, now, {
            verifiedAnchorHeight: prevAnchor.verifiedAnchorHeight,
            verifiedAnchorAt: prevAnchor.verifiedAnchorAtIso,
            forwardFromHeight: prevAnchor.anchor.height
          });
          result.reconstructed += written;
          result.forwardReplayed = (result.forwardReplayed || 0) + written;
          continue;
        }
        if (rpcChunks >= maxChunks) break;
        rpcChunks++;
        // Periodic hourly RPC checksum: verify forward-replayed balance and
        // parameters against height-pinned ABCI state. On any mismatch, fall
        // back immediately to exact backward replay and invalidate unverified
        // intermediate forward-replayed blocks so the next pass re-anchors them.
        let anchor;
        try { anchor = await fetchAnchor(topHeight); }
        catch (error) {
          if (!invalidAnchor(error)) throw error;
          await deferRows(client, chunk, error, { now, retryMs });
          result.deferred += chunk.length;
          if (result.errors.length < 4) result.errors.push(error.message);
          continue;
        }
        const matched = anchor.reserveBalanceE8 === forward.finalReserveBalanceE8
          && anchor.version === prevAnchor.anchor.version
          && anchor.emissionCurve === prevAnchor.anchor.emissionCurve
          && anchor.reserveMaxCapE8 === prevAnchor.anchor.reserveMaxCapE8;
        if (matched) {
          const verifiedAt = new Date(now()).toISOString();
          result.reconstructed += await persistReplay(client, chunk, forward, anchor, now, {
            verifiedAnchorHeight: topHeight,
            verifiedAnchorAt: verifiedAt
          });
          result.checksumsVerified = (result.checksumsVerified || 0) + 1;
          continue;
        }
        result.checksumMismatches = (result.checksumMismatches || 0) + 1;
        let replay;
        try { replay = replayFinancialReserveEmissions(chunk.map((row) => row.reserve_observation), anchor); }
        catch (error) {
          await deferRows(client, chunk, error, { now, retryMs });
          result.deferred += chunk.length;
          if (result.errors.length < 4) result.errors.push(error.message);
          continue;
        }
        const verifiedAt = new Date(now()).toISOString();
        result.reconstructed += await persistReplay(client, chunk, replay, anchor, now, {
          verifiedAnchorHeight: topHeight,
          verifiedAnchorAt: verifiedAt,
          checksumMismatch: {
            expectedBalanceE8: forward.finalReserveBalanceE8,
            actualBalanceE8: anchor.reserveBalanceE8,
            prevVerifiedHeight: prevAnchor.verifiedAnchorHeight
          }
        });
        if (Number.isSafeInteger(prevAnchor.verifiedAnchorHeight) && bottomHeight - 1 > prevAnchor.verifiedAnchorHeight) {
          await client.query(
            `update financials_reward_blocks
             set reserve_emissions_e8 = null,
                 emissions_method = null,
                 emissions_evidence = jsonb_build_object(
                   'method', $3::text,
                   'checksum_mismatch_reverify', true,
                   'reverify_at', $4::text
                 )
             where height > $1 and height < $2 and emissions_method = $3`,
            [prevAnchor.verifiedAnchorHeight, bottomHeight, METHOD, verifiedAt]
          );
        }
        continue;
      }
      // If forward replay unexpectedly failed on a small fresh live tail, defer
      // to the standard live batch gate rather than triggering an unbatched RPC anchor.
      if (chunk === newest && newestIsSmallFreshTail) {
        result.waiting = (result.waiting || 0) + chunk.length;
        continue;
      }
    }

    if (rpcChunks >= maxChunks) break;
    rpcChunks++;
    let anchor;
    try { anchor = await fetchAnchor(topHeight); }
    catch (error) {
      if (!invalidAnchor(error)) throw error;
      await deferRows(client, chunk, error, { now, retryMs });
      result.deferred += chunk.length;
      if (result.errors.length < 4) result.errors.push(error.message);
      continue;
    }
    let replay;
    try { replay = replayFinancialReserveEmissions(chunk.map((row) => row.reserve_observation), anchor); }
    catch (error) {
      await deferRows(client, chunk, error, { now, retryMs });
      result.deferred += chunk.length;
      if (result.errors.length < 4) result.errors.push(error.message);
      continue;
    }
    result.reconstructed += await persistReplay(client, chunk, replay, anchor, now, {
      verifiedAnchorHeight: topHeight,
      verifiedAnchorAt: new Date(now()).toISOString()
    });
  }
  result.complete = rows.length < limit && result.reconstructed + (result.waiting || 0) === rows.length && result.deferred === 0;
  return result;
}
