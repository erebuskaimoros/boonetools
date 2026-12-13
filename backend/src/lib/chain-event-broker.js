import { randomBytes } from 'node:crypto';
import { CHAIN_HEAD_NOTIFY_CHANNEL, loadLatestChainHead } from '../shared/chain-headers.js';
import {
  MODEL_REVISIONS_NOTIFY_CHANNEL,
  getEnabledLiveModels,
  parseLiveNotificationPayload,
  resolveInvalidationKeysForModelReady
} from '../shared/live-events.js';
import {
  clearReadModelRequestCache,
  invalidateReadModelRequestCache
} from '../shared/read-models.js';
import { CORS_HEADERS, parseUrl } from './http.js';

const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_SUBSCRIBER_HEARTBEAT_CHECK_MS = 10_000;
const DEFAULT_SUBSCRIBER_HEARTBEAT_IDLE_MS = 25_000;
const DEFAULT_PROBE_INTERVAL_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_RECONNECT_MS = 3_000;
const DEFAULT_UNLISTEN_TIMEOUT_MS = 1_500;
const DEFAULT_BACKPRESSURE_MAX_PAUSED_MS = 15_000;
const DEFAULT_BACKPRESSURE_MAX_WRITABLE_BYTES = 65_536;
const DEFAULT_RETRY_MIN_MS = 2_000;
const DEFAULT_RETRY_MAX_MS = 7_000;
const DEFAULT_DRAIN_RECONNECT_MIN_MS = 1_500;
const DEFAULT_DRAIN_RECONNECT_MAX_MS = 10_000;
const DEFAULT_RESYNC_JITTER_BASE_MS = 3_500;
const TARGET_RESYNC_REQUESTS_PER_SEC = 50;

const KEEPALIVE_FRAME = Buffer.from(': keepalive\n\n', 'utf8');

function parseHead(value) {
  try {
    const payload = typeof value === 'string' ? JSON.parse(value) : value;
    const height = Number(payload?.height);
    const time = String(payload?.time || '');
    if (!Number.isFinite(height) || height <= 0 || !Number.isFinite(Date.parse(time))) return null;
    return { ...payload, height: Math.trunc(height), time: new Date(time).toISOString() };
  } catch {
    return null;
  }
}

export function formatChainHeadSse(head) {
  const payload = parseHead(head);
  if (!payload) return '';
  return `id: ${payload.height}\nevent: head\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function formatSseEvent(eventName, payload, options = {}) {
  const prefix = options.id != null ? `id: ${options.id}\n` : '';
  return `${prefix}event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function formatSseEventBuffer(eventName, payload, options = {}) {
  return Buffer.from(formatSseEvent(eventName, payload, options), 'utf8');
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.trunc(parsed) > 0 ? Math.trunc(parsed) : fallback;
}

export function createChainEventBroker(options = {}) {
  const clientFactory = options.createClient || options.getClient;
  if (typeof clientFactory !== 'function') {
    throw new Error('Chain event broker requires a PostgreSQL client factory');
  }

  const poolQuery = typeof options.query === 'function' ? options.query : null;
  const loadLatest = options.loadLatest || loadLatestChainHead;
  const invalidateCache = options.invalidateCache || invalidateReadModelRequestCache;
  const clearCache = options.clearCache || clearReadModelRequestCache;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const now = options.now || Date.now;
  const random = options.random || Math.random;
  const generateId = options.generateId || (() => randomBytes(8).toString('hex'));
  const log = options.log || (() => {});

  const liveHintsEnabled = options.liveHintsEnabled !== false;
  const rapidSwapsLivePreviewEnabled = options.rapidSwapsLivePreviewEnabled !== false;
  const appLayerLiveWakeEnabled = options.appLayerLiveWakeEnabled !== false;
  const enabledModels = liveHintsEnabled
    ? (Array.isArray(options.enabledModels)
      ? [...options.enabledModels]
      : getEnabledLiveModels({
        liveModelHintsEnabled: liveHintsEnabled,
        rapidSwapsLivePreviewEnabled,
        appLayerLiveWakeEnabled
      }))
    : [];

  const keepaliveMs = positiveInt(options.keepaliveMs ?? options.heartbeatMs, DEFAULT_KEEPALIVE_MS);
  const subscriberHeartbeatCheckMs = positiveInt(
    options.subscriberHeartbeatCheckMs,
    DEFAULT_SUBSCRIBER_HEARTBEAT_CHECK_MS
  );
  const subscriberHeartbeatIdleMs = positiveInt(
    options.subscriberHeartbeatIdleMs,
    DEFAULT_SUBSCRIBER_HEARTBEAT_IDLE_MS
  );
  const probeIntervalMs = positiveInt(options.probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
  const probeTimeoutMs = positiveInt(options.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  const reconnectMs = positiveInt(options.reconnectMs, DEFAULT_RECONNECT_MS);
  const unlistenTimeoutMs = positiveInt(options.unlistenTimeoutMs, DEFAULT_UNLISTEN_TIMEOUT_MS);
  const backpressureMaxPausedMs = positiveInt(
    options.backpressureMaxPausedMs,
    DEFAULT_BACKPRESSURE_MAX_PAUSED_MS
  );
  const backpressureMaxWritableBytes = positiveInt(
    options.backpressureMaxWritableBytes,
    DEFAULT_BACKPRESSURE_MAX_WRITABLE_BYTES
  );
  const retryMinMs = positiveInt(options.retryMinMs, DEFAULT_RETRY_MIN_MS);
  const retryMaxMs = Math.max(retryMinMs, positiveInt(options.retryMaxMs, DEFAULT_RETRY_MAX_MS));
  const drainReconnectMinMs = positiveInt(
    options.drainReconnectMinMs,
    DEFAULT_DRAIN_RECONNECT_MIN_MS
  );
  const drainReconnectMaxMs = Math.max(
    drainReconnectMinMs,
    positiveInt(options.drainReconnectMaxMs, DEFAULT_DRAIN_RECONNECT_MAX_MS)
  );

  const clients = new Set();
  let generationId = generateId();
  let sessionSeq = 0;
  let activeSession = null;
  let hasStartedOnce = false;
  let hasConnectedOnce = false;
  let hadConnectionLoss = false;
  let reconnectTimer = null;
  let keepaliveTimer = null;
  let subscriberHeartbeatTimer = null;
  let probeTimer = null;
  let latestHead = null;
  let durablePoll = null;
  let stopped = true;
  let draining = false;
  let connecting = null;

  function randomIntInclusive(min, max) {
    if (max <= min) return min;
    const sample = Math.min(0.999999999, Math.max(0, Number(random()) || 0));
    return min + Math.floor(sample * (max - min + 1));
  }

  function computeResyncJitterMs() {
    // Scale the reset jitter window proportionally to active clients so
    // post-reconnect reconciliation bursts stay bounded <= 50 req/s.
    const scaled = Math.ceil((Math.max(1, clients.size) / TARGET_RESYNC_REQUESTS_PER_SEC) * 1000);
    return Math.max(DEFAULT_RESYNC_JITTER_BASE_MS, scaled);
  }

  function clearRuntimeTimers() {
    if (reconnectTimer != null) clearTimeoutFn(reconnectTimer);
    if (keepaliveTimer != null) clearIntervalFn(keepaliveTimer);
    if (subscriberHeartbeatTimer != null) clearIntervalFn(subscriberHeartbeatTimer);
    if (probeTimer != null) clearIntervalFn(probeTimer);
    reconnectTimer = null;
    keepaliveTimer = null;
    subscriberHeartbeatTimer = null;
    probeTimer = null;
  }

  function detachSessionListeners(session) {
    const client = session?.client;
    if (!client) return;
    if (session.onNotification) client.removeListener?.('notification', session.onNotification);
    if (session.onError) client.removeListener?.('error', session.onError);
    if (session.onEnd) client.removeListener?.('end', session.onEnd);
  }

  function closeClient(client, { forceDestroy = false } = {}) {
    if (!client) return;
    if (forceDestroy) {
      try {
        client.connection?.stream?.destroy?.();
      } catch {
        // Ignore stream destruction errors during teardown.
      }
    }
    if (typeof client.end === 'function' && typeof client.release !== 'function') {
      try {
        Promise.resolve(client.end()).catch(() => {});
      } catch {
        // Ignore synchronous close errors during teardown.
      }
    } else if (typeof client.release === 'function') {
      try {
        client.release(true);
      } catch {
        // Ignore double-release errors.
      }
    }
  }

  function teardownSession(session, { forceDestroy = false } = {}) {
    if (!session) return;
    session.closed = true;
    session.probing = false;
    detachSessionListeners(session);
    if (activeSession === session) {
      activeSession = null;
    }
    closeClient(session.client, { forceDestroy });
  }

  function handleSessionDrop(session, reasonMessage, { forceDestroy = false } = {}) {
    if (!session || session.closed) return;
    log(reasonMessage);
    hadConnectionLoss = true;
    teardownSession(session, { forceDestroy });
    scheduleReconnect();
  }

  function evictSlowSubscriber(sub, reason) {
    if (!sub || sub.closed) return;
    log(`Evicting slow SSE subscriber (${reason})`);
    const response = sub.response;
    sub.cleanup();
    try {
      if (typeof response.destroy === 'function') response.destroy();
      else response.end?.();
    } catch {
      // Ignore socket close errors after cleanup.
    }
  }

  function onSubscriberDrain(sub) {
    if (!sub) return;
    if (sub.pauseTimer != null) {
      clearTimeoutFn(sub.pauseTimer);
      sub.pauseTimer = null;
    }
    sub.drainListener = null;
    if (sub.closed || sub.response.destroyed || sub.response.writableEnded) {
      sub.cleanup();
      return;
    }
    sub.paused = false;
    sub.pausedAt = null;
    if (sub.missedWhilePaused) {
      sub.missedWhilePaused = false;
      const resetBuf = formatSseEventBuffer('stream_reset', {
        generation_id: generationId,
        reason: 'backpressure',
        head_height: latestHead?.height ?? null,
        resync_jitter_ms: computeResyncJitterMs()
      });
      writeFrameToSubscriber(sub, resetBuf, { isNamedEvent: true });
    }
  }

  function writeFrameToSubscriber(sub, frameBuffer, { isNamedEvent = false } = {}) {
    if (!frameBuffer || !sub) return false;
    if (sub.closed || sub.response.destroyed || sub.response.writableEnded) {
      sub.cleanup();
      return false;
    }

    const currentMs = now();
    const bufferedBytes = Number(sub.response.writableLength) || 0;
    if (bufferedBytes > backpressureMaxWritableBytes) {
      evictSlowSubscriber(sub, 'writable_limit');
      return false;
    }

    if (sub.paused) {
      if (sub.pausedAt != null && (currentMs - sub.pausedAt) > backpressureMaxPausedMs) {
        evictSlowSubscriber(sub, 'paused_timeout');
        return false;
      }
      if (isNamedEvent) {
        sub.missedWhilePaused = true;
      }
      return false;
    }

    let ok;
    try {
      ok = sub.response.write(frameBuffer);
    } catch {
      sub.cleanup();
      return false;
    }

    if (isNamedEvent) {
      sub.lastNamedEventAt = currentMs;
    }

    const postWriteBytes = Number(sub.response.writableLength) || 0;
    if (postWriteBytes > backpressureMaxWritableBytes) {
      evictSlowSubscriber(sub, 'writable_limit');
      return false;
    }

    if (ok === false) {
      sub.paused = true;
      sub.pausedAt = currentMs;
      if (!sub.drainListener) {
        sub.drainListener = () => onSubscriberDrain(sub);
        sub.response.once?.('drain', sub.drainListener);
      }
      if (sub.pauseTimer == null) {
        sub.pauseTimer = setTimeoutFn(() => {
          sub.pauseTimer = null;
          if (sub.paused && !sub.closed) {
            evictSlowSubscriber(sub, 'paused_timeout');
          }
        }, backpressureMaxPausedMs);
      }
    }

    return true;
  }

  function broadcastBuffer(frameBuffer, { v2Only = false, isNamedEvent = false } = {}) {
    if (!frameBuffer || !clients.size) return;
    for (const sub of [...clients]) {
      if (v2Only && !sub.wantsV2) continue;
      writeFrameToSubscriber(sub, frameBuffer, { isNamedEvent });
    }
  }

  function broadcastStreamReset(reason) {
    if (!clients.size) return;
    const frame = formatSseEventBuffer('stream_reset', {
      generation_id: generationId,
      reason,
      head_height: latestHead?.height ?? null,
      resync_jitter_ms: computeResyncJitterMs()
    });
    broadcastBuffer(frame, { v2Only: false, isNamedEvent: true });
  }

  function publish(head) {
    const normalized = parseHead(head);
    if (!normalized) return false;
    if (latestHead && normalized.height < latestHead.height) return false;
    if (
      latestHead
      && normalized.height === latestHead.height
      && JSON.stringify(normalized) === JSON.stringify(latestHead)
    ) return false;
    latestHead = normalized;
    const serialized = formatChainHeadSse(normalized);
    if (!serialized) return false;
    broadcastBuffer(Buffer.from(serialized, 'utf8'), { v2Only: false, isNamedEvent: true });
    return true;
  }

  function handleLiveNotification(rawPayload) {
    const parsed = parseLiveNotificationPayload(rawPayload);
    if (!parsed) return false;

    if (parsed.event === 'model_ready') {
      // H3: Always evict stale API read-model request cache BEFORE fanning out
      // SSE hints (and even if SSE hints are disabled, so HTTP polls stay fresh).
      const keysToInvalidate = resolveInvalidationKeysForModelReady(parsed);
      if (keysToInvalidate.length) {
        try {
          invalidateCache(keysToInvalidate);
        } catch (error) {
          log(`Unable to invalidate read-model request cache: ${error?.message || error}`);
        }
      }
      if (!liveHintsEnabled) return false;
      const frame = formatSseEventBuffer('model_ready', {
        model: parsed.model,
        revision: parsed.revision,
        height: parsed.height,
        committed_at: parsed.committed_at,
        meta: parsed.meta,
        generation_id: generationId
      });
      broadcastBuffer(frame, { v2Only: true, isNamedEvent: true });
      return true;
    }

    if (parsed.event === 'rapid_swap_preview') {
      if (!liveHintsEnabled || !rapidSwapsLivePreviewEnabled) return false;
      const frame = formatSseEventBuffer('rapid_swap_preview', {
        height: parsed.height,
        swap: parsed.swap,
        generation_id: generationId
      });
      broadcastBuffer(frame, { v2Only: true, isNamedEvent: true });
      return true;
    }

    if (parsed.event === 'app_layer_preview') {
      if (!liveHintsEnabled || !appLayerLiveWakeEnabled) return false;
      const frame = formatSseEventBuffer('app_layer_preview', {
        height: parsed.height,
        kind: parsed.kind,
        block_time: parsed.block_time,
        spot_rune_price_usd: parsed.spot_rune_price_usd,
        spot_price_as_of: parsed.spot_price_as_of,
        summary: parsed.summary,
        generation_id: generationId
      });
      broadcastBuffer(frame, { v2Only: true, isNamedEvent: true });
      return true;
    }

    return false;
  }

  function processNotification(message) {
    if (!message || stopped || draining) return;
    if (message.channel === CHAIN_HEAD_NOTIFY_CHANNEL) {
      publish(message.payload);
      return;
    }
    if (message.channel === MODEL_REVISIONS_NOTIFY_CHANNEL) {
      handleLiveNotification(message.payload);
    }
  }

  async function loadDurableLatestHead(fallbackClient = null) {
    const reader = poolQuery ? { query: poolQuery } : fallbackClient;
    if (!reader) return null;
    return loadLatest(reader);
  }

  async function pollLatestDurableHead() {
    if (stopped || draining || !activeSession) return null;
    if (durablePoll) return durablePoll;
    const session = activeSession;
    durablePoll = (async () => {
      try {
        const latest = await loadDurableLatestHead(session.client);
        if (!stopped && !draining && activeSession === session && latest) {
          publish(latest);
        }
        return latest;
      } catch (error) {
        log(`Unable to poll latest durable chain head: ${error?.message || error}`);
        return null;
      } finally {
        durablePoll = null;
      }
    })();
    return durablePoll;
  }

  async function probeListenerSession() {
    if (stopped || draining || !activeSession || activeSession.closed || !activeSession.ready || activeSession.probing) {
      return null;
    }
    const session = activeSession;
    session.probing = true;
    let timeoutHandle = null;
    let timedOut = false;

    const queryPromise = Promise.resolve().then(() => session.client.query('select 1'));
    queryPromise.catch(() => {});
    session.probePromise = queryPromise;

    try {
      await Promise.race([
        queryPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeoutFn(() => {
            timedOut = true;
            reject(new Error(`LISTEN session probe timed out after ${probeTimeoutMs}ms`));
          }, probeTimeoutMs);
        })
      ]);
      if (activeSession === session && !session.closed) {
        session.probing = false;
      }
      return true;
    } catch (error) {
      if (activeSession === session && !session.closed) {
        handleSessionDrop(
          session,
          `Chain event LISTEN probe failed: ${error?.message || error}`,
          { forceDestroy: timedOut }
        );
      }
      return false;
    } finally {
      if (timeoutHandle != null) clearTimeoutFn(timeoutHandle);
      if (session.probePromise === queryPromise) session.probePromise = null;
    }
  }

  function runSubscriberHeartbeatCheck() {
    if (stopped || draining || !clients.size) return;
    const currentMs = now();
    let heartbeatFrame = null;
    for (const sub of [...clients]) {
      if (sub.closed || sub.response.destroyed || sub.response.writableEnded) {
        sub.cleanup();
        continue;
      }
      const bufferedBytes = Number(sub.response.writableLength) || 0;
      if (bufferedBytes > backpressureMaxWritableBytes) {
        evictSlowSubscriber(sub, 'writable_limit');
        continue;
      }
      if (sub.paused) {
        if (sub.pausedAt != null && (currentMs - sub.pausedAt) > backpressureMaxPausedMs) {
          evictSlowSubscriber(sub, 'paused_timeout');
        }
        continue;
      }
      if ((currentMs - sub.lastNamedEventAt) >= subscriberHeartbeatIdleMs) {
        if (!heartbeatFrame) {
          heartbeatFrame = formatSseEventBuffer('heartbeat', {
            generation_id: generationId,
            server_time: new Date(currentMs).toISOString()
          });
        }
        writeFrameToSubscriber(sub, heartbeatFrame, { isNamedEvent: true });
      }
    }
  }

  function scheduleReconnect() {
    if (stopped || draining || reconnectTimer != null) return;
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      connect().catch(() => {});
    }, reconnectMs);
  }

  async function connect() {
    if (stopped || draining || activeSession) return;
    if (connecting) return connecting;
    connecting = (async () => {
      const session = {
        id: ++sessionSeq,
        client: null,
        closed: false,
        ready: false,
        buffering: true,
        buffered: [],
        probing: false,
        probePromise: null,
        onNotification: null,
        onError: null,
        onEnd: null
      };
      try {
        const client = await clientFactory();
        if (stopped || draining) {
          closeClient(client);
          return;
        }
        session.client = client;
        session.onNotification = (message) => {
          if (session.closed || activeSession !== session) return;
          if (session.buffering) {
            session.buffered.push(message);
            return;
          }
          processNotification(message);
        };
        session.onError = (error) => {
          if (session.closed) return;
          handleSessionDrop(
            session,
            `Chain event LISTEN connection failed: ${error?.message || error}`
          );
        };
        session.onEnd = () => {
          if (session.closed) return;
          handleSessionDrop(session, 'Chain event LISTEN connection ended');
        };

        client.on?.('notification', session.onNotification);
        client.on?.('error', session.onError);
        client.on?.('end', session.onEnd);

        // Standalone pg.Client requires an explicit connect(); pooled/mock
        // clients providing release() are already connected.
        if (typeof client.connect === 'function' && typeof client.release !== 'function' && !client._connected) {
          await client.connect();
        }
        if (stopped || draining || session.closed) {
          teardownSession(session);
          return;
        }

        activeSession = session;
        await client.query(`listen ${CHAIN_HEAD_NOTIFY_CHANNEL}`);
        await client.query(`listen ${MODEL_REVISIONS_NOTIFY_CHANNEL}`);
        if (stopped || draining || session.closed || activeSession !== session) {
          teardownSession(session);
          return;
        }

        const isReconnect = hasConnectedOnce || hadConnectionLoss;
        const latest = await loadDurableLatestHead(client).catch(() => null);
        if (stopped || draining || session.closed || activeSession !== session) {
          teardownSession(session);
          return;
        }

        if (isReconnect) {
          generationId = generateId();
          try {
            clearCache();
          } catch (error) {
            log(`Unable to clear read-model cache on PG reconnect: ${error?.message || error}`);
          }
          if (latest) publish(latest);
          broadcastStreamReset('pg_reconnect');
        } else if (latest) {
          publish(latest);
        }

        hasConnectedOnce = true;
        hadConnectionLoss = false;
        session.ready = true;
        session.buffering = false;
        const queued = session.buffered.splice(0);
        for (const message of queued) {
          if (stopped || draining || session.closed || activeSession !== session) break;
          processNotification(message);
        }
      } catch (error) {
        hadConnectionLoss = true;
        teardownSession(session);
        log(`Unable to start chain event LISTEN connection: ${error?.message || error}`);
        scheduleReconnect();
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    draining = false;
    hasConnectedOnce = false;
    hadConnectionLoss = false;
    if (hasStartedOnce) {
      generationId = generateId();
    }
    hasStartedOnce = true;
    clearRuntimeTimers();

    // Register the 15s keepalive + durable head poll first so existing timer
    // ordering expectations stay intact.
    keepaliveTimer = setIntervalFn(async () => {
      broadcastBuffer(KEEPALIVE_FRAME, { v2Only: false, isNamedEvent: false });
      await pollLatestDurableHead();
    }, keepaliveMs);

    subscriberHeartbeatTimer = setIntervalFn(() => {
      runSubscriberHeartbeatCheck();
    }, subscriberHeartbeatCheckMs);

    probeTimer = setIntervalFn(() => {
      probeListenerSession().catch(() => {});
    }, probeIntervalMs);

    await connect();
  }

  function subscribe(request, response, onCloseOrOptions = {}) {
    const opts = typeof onCloseOrOptions === 'function'
      ? { onClose: onCloseOrOptions }
      : (onCloseOrOptions || {});
    const onClose = typeof opts.onClose === 'function' ? opts.onClose : () => {};

    if (draining) {
      let released = false;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        onClose();
      };
      try {
        response.writeHead?.(503, {
          ...CORS_HEADERS,
          'Content-Type': 'application/json',
          'Retry-After': '2',
          Connection: 'close'
        });
        response.end?.(JSON.stringify({ error: 'Server is draining; retry shortly' }));
      } catch {
        // Ignore write failures on already-closed sockets.
      }
      releaseOnce();
      return releaseOnce;
    }

    let wantsV2 = false;
    if (typeof opts.wantsV2 === 'boolean') {
      wantsV2 = opts.wantsV2;
    } else if (request?.url) {
      try {
        wantsV2 = parseUrl(request).searchParams.get('v') === '2';
      } catch {
        wantsV2 = false;
      }
    }

    response.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    response.flushHeaders?.();

    const connectedAt = now();
    const sub = {
      request,
      response,
      wantsV2,
      onClose,
      paused: false,
      pausedAt: null,
      pauseTimer: null,
      drainListener: null,
      missedWhilePaused: false,
      lastNamedEventAt: connectedAt,
      closed: false,
      cleanup: null
    };

    const cleanup = () => {
      if (sub.closed) return;
      sub.closed = true;
      if (sub.pauseTimer != null) {
        clearTimeoutFn(sub.pauseTimer);
        sub.pauseTimer = null;
      }
      if (sub.drainListener) {
        response.removeListener?.('drain', sub.drainListener);
        sub.drainListener = null;
      }
      request.removeListener?.('close', cleanup);
      response.removeListener?.('close', cleanup);
      clients.delete(sub);
      onClose();
    };
    sub.cleanup = cleanup;

    clients.add(sub);
    request.once?.('close', cleanup);
    response.once?.('close', cleanup);

    const retryMs = randomIntInclusive(retryMinMs, retryMaxMs);
    writeFrameToSubscriber(sub, Buffer.from(`retry: ${retryMs}\n\n`, 'utf8'), {
      isNamedEvent: false
    });
    if (!sub.closed) {
      const helloFrame = formatSseEventBuffer('stream_hello', {
        generation_id: generationId,
        head_height: latestHead?.height ?? null,
        live_hints_enabled: liveHintsEnabled,
        enabled_models: enabledModels,
        server_time: new Date(now()).toISOString()
      });
      writeFrameToSubscriber(sub, helloFrame, { isNamedEvent: true });
    }
    if (!sub.closed && latestHead) {
      const headSse = formatChainHeadSse(latestHead);
      if (headSse) {
        writeFrameToSubscriber(sub, Buffer.from(headSse, 'utf8'), { isNamedEvent: true });
      }
    }

    return cleanup;
  }

  function beginDrain() {
    draining = true;
    clearRuntimeTimers();
    const activeClients = [...clients];
    let drained = 0;
    for (const sub of activeClients) {
      const response = sub.response;
      const reconnectDelayMs = randomIntInclusive(drainReconnectMinMs, drainReconnectMaxMs);
      if (!response.destroyed && !response.writableEnded) {
        try {
          const drainFrame = Buffer.from(
            `retry: ${reconnectDelayMs}\n${formatSseEvent('stream_draining', { reconnect_ms: reconnectDelayMs })}`,
            'utf8'
          );
          response.write?.(drainFrame);
        } catch {
          // Ignore write failures while draining.
        }
      }
      sub.cleanup();
      try {
        response.end?.();
      } catch {
        // Ignore end failures while draining.
      }
      drained += 1;
    }
    clients.clear();
    return drained;
  }

  async function stop() {
    // M1: Drain and close client sockets + release concurrency slots BEFORE
    // awaiting any best-effort database UNLISTEN.
    beginDrain();
    stopped = true;
    const session = activeSession;
    activeSession = null;
    if (session) {
      session.closed = true;
      session.probing = false;
      detachSessionListeners(session);
      const client = session.client;
      let timeoutHandle = null;
      let timedOut = false;
      if (session.ready) {
        const unlistenPromise = (async () => {
          if (session.probePromise) {
            await session.probePromise.catch(() => {});
          }
          for (const channel of [CHAIN_HEAD_NOTIFY_CHANNEL, MODEL_REVISIONS_NOTIFY_CHANNEL]) {
            if (timedOut) break;
            try {
              await client.query(`unlisten ${channel}`);
            } catch {
              // Best-effort cleanup on shutdown.
            }
          }
        })();
        try {
          await Promise.race([
            unlistenPromise,
            new Promise((resolve) => {
              timeoutHandle = setTimeoutFn(() => {
                timedOut = true;
                resolve();
              }, unlistenTimeoutMs);
            })
          ]);
        } finally {
          if (timeoutHandle != null) clearTimeoutFn(timeoutHandle);
        }
      }
      closeClient(client, { forceDestroy: timedOut });
    }
  }

  return {
    beginDrain,
    connect,
    drainClients: beginDrain,
    getClientCount: () => clients.size,
    getGenerationId: () => generationId,
    getLatestHead: () => latestHead,
    isDraining: () => draining,
    probeListenerSession,
    publish,
    runSubscriberHeartbeatCheck,
    start,
    stop,
    subscribe
  };
}
