import { withAdvisoryLock } from '../db/lock.js';
import { config } from '../lib/config.js';
import { notifyModelReady } from '../shared/live-events.js';
import { buildAndPublishReadModel } from '../shared/read-models.js';
import {
  STATUS_LIVE_MODEL_KEY,
  STATUS_LIVE_SCHEMA_VERSION,
  STATUS_LIVE_TTL_MS,
  buildStatusNetworkReadModel
} from '../shared/status-live.js';
import { getNetworkSnapshot } from '../shared/network-snapshot.js';
import { loadLatestChainHead, notifyChainHead, upsertChainHeader } from '../shared/chain-headers.js';
import { fetchCurrentRpcHead } from '../shared/chain-head-probe.js';

const LOCK_KEY = 'boonetools:status-live';
// Comfortably inside the 30-second consensus delay threshold.
const STREAM_HEAD_FRESH_MS = 20_000;

// The websocket listener stores every finalized header. A fresh stored head that
// is not behind the core snapshot already shows the chain advancing, so the RPC
// probe is only needed to confirm a possible stall or a lagging listener.
export function freshStreamHead(storedBlock, networkSnapshot, nowMs) {
  const blockMs = Date.parse(storedBlock?.time || '');
  const lastblock = Array.isArray(networkSnapshot?.lastblock) ? networkSnapshot.lastblock : [];
  const coreHeight = Math.max(0, ...lastblock.map((row) => Number(row?.thorchain) || 0));
  const ageMs = nowMs - blockMs;
  return Number.isFinite(blockMs) && ageMs >= -5_000 && ageMs < STREAM_HEAD_FRESH_MS
    && Number(storedBlock?.height) >= coreHeight ? storedBlock : null;
}

function buildStatusLiveRevision(model, height) {
  const stamp = model?.publishedAt || model?.generatedAt || new Date().toISOString();
  const normalizedHeight = Number.isFinite(Number(height)) && Number(height) > 0
    ? Math.trunc(Number(height))
    : 0;
  return `${stamp}#${normalizedHeight}`;
}

async function resolveNotifyClient(options = {}) {
  if (options.notifyClient) return options.notifyClient;
  if (options.pool) return options.pool;
  if (!config.databaseUrl) return null;
  try {
    const { pool } = await import('../db/pool.js');
    return pool;
  } catch {
    return null;
  }
}

function compactRunResult(result) {
  if (!result?.model) return result;
  const { model } = result;
  const height = Number(model.payload?.network?.height) || null;
  return {
    ok: result.ok,
    runId: result.runId,
    model: {
      key: model.key,
      schemaVersion: model.schemaVersion,
      revision: buildStatusLiveRevision(model, height),
      generatedAt: model.generatedAt,
      sourceUpdatedAt: model.sourceUpdatedAt,
      freshUntil: model.freshUntil,
      publishedAt: model.publishedAt,
      stale: model.stale,
      ageSeconds: model.ageSeconds
    }
  };
}

export async function buildStatusLiveSnapshot(options = {}) {
  const loadNetwork = options.loadNetworkSnapshot || (() => getNetworkSnapshot({
    client: options.client,
    readModelCache: false
  }));
  const loadLatestBlock = options.loadLatestChainHead || (
    typeof options.client?.query === 'function'
      ? loadLatestChainHead
      : async () => null
  );
  const [networkSnapshot, storedBlock] = await Promise.all([
    loadNetwork(),
    loadLatestBlock(options.client)
  ]);
  const loadRpcHead = options.loadRpcHead || (
    typeof options.client?.query === 'function' ? fetchCurrentRpcHead : async () => null
  );
  let latestBlock = freshStreamHead(storedBlock, networkSnapshot, Date.parse(options.generatedAt || '') || Date.now());
  let probeWarning = '';
  if (!latestBlock) {
    try {
      latestBlock = await loadRpcHead({ client: options.client, minimumHeight: storedBlock?.height });
      if (latestBlock && latestBlock.height < (storedBlock?.height || 0)) {
        throw new Error('RPC chain head is behind the durable watermark');
      }
      // The REST fallback keeps SSE and the core snapshot's durable watermark
      // current during a broken/replaying WebSocket connection. Header upserts
      // preserve richer event-derived income, fees and swap flags already stored.
      const persistHead = options.persistHead || (async (client, head) => {
        const stored = await upsertChainHeader(client, { ...head, blockTime: head.time });
        if (stored) await notifyChainHead(client, stored);
      });
      if (latestBlock && (options.persistHead || typeof options.client?.query === 'function')) {
        await persistHead(options.client, latestBlock);
      }
    } catch {
      latestBlock = null;
      probeWarning = 'Current RPC chain head could not be verified; consensus status is unavailable.';
    }
  }
  if (networkSnapshot?.stale) {
    throw new Error('Network providers did not produce a fresh live status snapshot');
  }
  const generatedAt = options.generatedAt || new Date().toISOString();
  const payload = buildStatusNetworkReadModel({
    networkSnapshot: probeWarning ? {
      ...networkSnapshot,
      partial: true,
      warnings: [...(networkSnapshot.warnings || []), probeWarning]
    } : networkSnapshot,
    generatedAt,
    latestBlock,
    stallThresholdMs: options.stallThresholdMs
  });
  return {
    payload,
    generatedAt,
    sourceUpdatedAt: networkSnapshot.as_of || generatedAt,
    metadata: {
      partial: payload.partial,
      warnings: payload.warnings,
      source: payload.source
    },
    stats: {
      chains: payload.chains.length,
      active_nodes: payload.network.active_node_count,
      height: payload.network.height,
      partial: payload.partial
    }
  };
}

export async function runStatusLiveScheduler(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const publish = options.publish || buildAndPublishReadModel;
  const result = await lockRunner(LOCK_KEY, (client) => publish({
    modelKey: STATUS_LIVE_MODEL_KEY,
    schemaVersion: STATUS_LIVE_SCHEMA_VERSION,
    ttlMs: options.ttlMs || STATUS_LIVE_TTL_MS,
    client,
    now: options.now,
    build: () => buildStatusLiveSnapshot({ ...options, client })
  }));

  if (
    result?.ok === true
    && !result?.skipped
    && result?.model
    && !result.model.stale
    && !result.model.payload?.stale
  ) {
    const height = Number(result.model.payload?.network?.height) || null;
    const committedAt = result.model.publishedAt || result.model.generatedAt || new Date().toISOString();
    const revision = buildStatusLiveRevision(result.model, height);
    const notifyReady = options.notifyModelReady || notifyModelReady;
    const notifyClient = await resolveNotifyClient(options);
    if (
      typeof options.notifyModelReady === 'function'
      || (notifyClient && typeof notifyClient.query === 'function')
    ) {
      await Promise.resolve(notifyReady(notifyClient, {
        model: STATUS_LIVE_MODEL_KEY,
        revision,
        height,
        committedAt,
        meta: {
          consensusState: result.model.payload?.network?.consensus?.state || 'unknown'
        }
      })).catch(() => {});
    }
  }

  return compactRunResult(result);
}
