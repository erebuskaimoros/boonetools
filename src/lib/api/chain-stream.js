import {
  booneToolsApiConfig,
  buildBooneToolsApiUrl
} from './boonetools.js';

export const CHAIN_STREAM_IDLE_CLOSE_MS = 3_000;
export const CHAIN_STREAM_WATCHDOG_MS = 65_000;
export const CHAIN_STREAM_HIDDEN_PAUSE_MS = 120_000;
export const CHAIN_STREAM_RESUME_JITTER_MAX_MS = 500;
export const CHAIN_STREAM_RECONNECT_BASE_MS = 1_500;
export const CHAIN_STREAM_RECONNECT_MAX_MS = 30_000;

const ES_CONNECTING = 0;
const ES_OPEN = 1;
const ES_CLOSED = 2;

const NAMED_EVENTS = Object.freeze([
  'stream_hello',
  'head',
  'model_ready',
  'rapid_swap_preview',
  'app_layer_preview',
  'stream_reset',
  'stream_draining',
  'heartbeat'
]);

function parseJsonPayload(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parsePositiveInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

function parseNonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function normalizeOptionalString(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

export function parseChainHeadEvent(value) {
  try {
    const payload = typeof value === 'string' ? JSON.parse(value) : value;
    const height = Number(payload?.height);
    const time = String(payload?.time || '');
    if (!Number.isFinite(height) || height <= 0 || !Number.isFinite(Date.parse(time))) return null;
    const intervalMs = Number(payload?.interval_ms);
    const incomeBurn = String(payload?.income_burn_e8 ?? '').trim();
    const systemIncome = String(payload?.system_income_e8 ?? '').trim();
    const polReserveReward = String(payload?.pol_reserve_reward_e8 ?? '').trim();
    const polReserveDeployments = (Array.isArray(payload?.pol_reserve_deployments)
      ? payload.pol_reserve_deployments
      : [])
      .map((deployment) => {
        const asset = String(deployment?.asset || deployment?.pool || '').trim();
        const runeE8 = String(deployment?.rune_e8 ?? deployment?.rune_amount_e8 ?? '').trim();
        const unitsE8 = String(deployment?.units_e8 ?? deployment?.minted_units_e8 ?? '').trim();
        if (!asset || !/^\d+$/.test(runeE8)) return null;
        return {
          asset,
          rune_e8: runeE8,
          units_e8: /^\d+$/.test(unitsE8) ? unitsE8 : null
        };
      })
      .filter(Boolean);
    return {
      height: Math.trunc(height),
      time: new Date(time).toISOString(),
      time_ms: Number(payload?.time_ms) || Date.parse(time),
      interval_ms: Number.isFinite(intervalMs) && intervalMs >= 0 ? Math.trunc(intervalMs) : null,
      block_hash: String(payload?.block_hash || ''),
      has_swap_events: Boolean(payload?.has_swap_events),
      income_burn_e8: /^\d+$/.test(incomeBurn) ? BigInt(incomeBurn).toString() : null,
      system_income_e8: /^\d+$/.test(systemIncome) ? BigInt(systemIncome).toString() : null,
      pol_reserve_reward_e8: /^\d+$/.test(polReserveReward) ? BigInt(polReserveReward).toString() : null,
      pol_reserve_deployments: polReserveDeployments,
      source: String(payload?.source || 'liquify-ws')
    };
  } catch {
    return null;
  }
}

export function parseStreamHelloEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload) return null;
  const enabledModels = Array.isArray(payload.enabled_models)
    ? payload.enabled_models.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  return {
    generation_id: normalizeOptionalString(payload.generation_id),
    head_height: parsePositiveInt(payload.head_height),
    enabled_models: enabledModels,
    live_hints_enabled: Boolean(payload.live_hints_enabled),
    server_time: normalizeOptionalString(payload.server_time)
  };
}

export function parseModelReadyEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload) return null;
  const model = normalizeOptionalString(payload.model);
  const revision = normalizeOptionalString(payload.revision);
  if (!model || !revision) return null;
  const meta = payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)
    ? payload.meta
    : {};
  return {
    model,
    revision,
    height: parsePositiveInt(payload.height),
    committed_at: normalizeOptionalString(payload.committed_at),
    meta,
    generation_id: normalizeOptionalString(payload.generation_id)
  };
}

export function parseRapidSwapPreviewEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload || !payload.swap || typeof payload.swap !== 'object' || Array.isArray(payload.swap)) {
    return null;
  }
  return {
    height: parsePositiveInt(payload.height),
    swap: payload.swap,
    generation_id: normalizeOptionalString(payload.generation_id)
  };
}

export function parseAppLayerPreviewEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload) return null;
  const kind = normalizeOptionalString(payload.kind);
  if (!kind) return null;
  const rawPrice = payload.spot_rune_price_usd;
  const spotRunePriceUsd = rawPrice === null || rawPrice === undefined || rawPrice === ''
    ? null
    : (Number.isFinite(Number(rawPrice)) ? Number(rawPrice) : null);
  const summary = payload.summary && typeof payload.summary === 'object' && !Array.isArray(payload.summary)
    ? payload.summary
    : {};
  return {
    height: parsePositiveInt(payload.height),
    kind,
    block_time: normalizeOptionalString(payload.block_time),
    spot_rune_price_usd: spotRunePriceUsd,
    spot_price_as_of: normalizeOptionalString(payload.spot_price_as_of),
    summary,
    generation_id: normalizeOptionalString(payload.generation_id)
  };
}

export function parseStreamResetEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload) return null;
  return {
    generation_id: normalizeOptionalString(payload.generation_id),
    reason: normalizeOptionalString(payload.reason) || 'reset',
    head_height: parsePositiveInt(payload.head_height),
    resync_jitter_ms: parseNonNegativeInt(payload.resync_jitter_ms) ?? 0
  };
}

export function parseStreamDrainingEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload) return { reconnect_ms: null };
  return {
    reconnect_ms: parseNonNegativeInt(payload.reconnect_ms)
  };
}

export function parseHeartbeatEvent(value) {
  const payload = parseJsonPayload(value);
  if (!payload) return { generation_id: null, server_time: null };
  return {
    generation_id: normalizeOptionalString(payload.generation_id),
    server_time: normalizeOptionalString(payload.server_time)
  };
}

export function buildChainEventStreamUrl(options = {}) {
  const base = options.baseUrl ?? options.base ?? booneToolsApiConfig.base;
  const version = options.version === undefined ? 2 : options.version;
  return buildBooneToolsApiUrl(base, '/chain-events', {
    query: version ? { v: version } : undefined
  });
}

function createClosedState() {
  return {
    status: 'closed',
    generationId: null,
    headHeight: null,
    enabledModels: [],
    liveHintsEnabled: false,
    lastEventAt: null
  };
}

function normalizeModelFilter(models) {
  if (models === undefined || models === null) return null;
  const iterable = Array.isArray(models) ? models : Array.from(models);
  return new Set(iterable.map((item) => String(item || '').trim()).filter(Boolean));
}

function resolveReadyState(source, EventSourceCtor) {
  if (!source || typeof source.readyState !== 'number') return null;
  const closedValue = typeof EventSourceCtor?.CLOSED === 'number' ? EventSourceCtor.CLOSED : ES_CLOSED;
  const connectingValue = typeof EventSourceCtor?.CONNECTING === 'number' ? EventSourceCtor.CONNECTING : ES_CONNECTING;
  const openValue = typeof EventSourceCtor?.OPEN === 'number' ? EventSourceCtor.OPEN : ES_OPEN;
  if (source.readyState === closedValue) return ES_CLOSED;
  if (source.readyState === connectingValue) return ES_CONNECTING;
  if (source.readyState === openValue) return ES_OPEN;
  return source.readyState;
}

function safeInvoke(fn, arg) {
  if (typeof fn !== 'function') return;
  try {
    fn(arg);
  } catch (error) {
    console.error?.('[chain-stream] subscriber callback error', error);
  }
}

export class ChainStreamManager {
  constructor(options = {}) {
    this.url = options.url || buildChainEventStreamUrl(options);
    this.EventSourceCtor = options.EventSourceImpl || options.EventSourceCtor || globalThis.EventSource;
    this.documentRef = options.document !== undefined ? options.document : globalThis.document;
    this.windowRef = options.window !== undefined ? options.window : globalThis.window;
    this.scheduleTimeout = options.setTimeout || ((fn, delay) => {
      const handle = globalThis.setTimeout(fn, delay);
      handle?.unref?.();
      return handle;
    });
    this.cancelTimeout = options.clearTimeout || ((handle) => globalThis.clearTimeout(handle));
    this.now = options.now || (() => Date.now());
    this.random = options.random || (() => Math.random());

    this.idleCloseMs = parseNonNegativeInt(options.idleCloseMs) ?? CHAIN_STREAM_IDLE_CLOSE_MS;
    this.watchdogMs = parsePositiveInt(options.watchdogMs) ?? CHAIN_STREAM_WATCHDOG_MS;
    this.hiddenPauseMs = parseNonNegativeInt(options.hiddenPauseMs) ?? CHAIN_STREAM_HIDDEN_PAUSE_MS;
    this.resumeJitterMaxMs = parseNonNegativeInt(options.resumeJitterMaxMs) ?? CHAIN_STREAM_RESUME_JITTER_MAX_MS;

    this.subscribers = new Set();
    this.activeSource = null;
    this.activeCleanup = null;
    this.socketGeneration = 0;
    this.socketOpened = false;
    this.socketOpenedAt = null;
    this.lastOpenEvent = null;
    this.lastHello = null;
    this.hasEverBeenLive = false;
    this.needsReconcileOnHello = false;
    this.reconcileReason = 'reconnected';

    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.idleCloseTimer = null;
    this.hiddenPauseTimer = null;

    this.paused = false;
    this.intentionallyClosed = false;
    this.destroyed = false;
    this.lifecycleAttached = false;

    this.state = createClosedState();

    this.handleVisibilityChange = this.handleVisibilityChange.bind(this);
    this.handlePageHide = this.handlePageHide.bind(this);
    this.handlePageShow = this.handlePageShow.bind(this);
  }

  getActiveSource() {
    return this.activeSource;
  }

  getState() {
    return {
      status: this.state.status,
      generationId: this.state.generationId,
      headHeight: this.state.headHeight,
      enabledModels: [...this.state.enabledModels],
      liveHintsEnabled: this.state.liveHintsEnabled,
      lastEventAt: this.state.lastEventAt
    };
  }

  isVisible() {
    return !this.documentRef || this.documentRef.visibilityState !== 'hidden';
  }

  emitStateChange() {
    const snapshot = this.getState();
    for (const subscriber of [...this.subscribers]) {
      if (!this.subscribers.has(subscriber)) continue;
      safeInvoke(subscriber.onStateChange, snapshot);
    }
  }

  setStatus(nextStatus) {
    if (this.state.status === nextStatus) return;
    this.state.status = nextStatus;
    this.emitStateChange();
  }

  clearTimer(name) {
    if (this[name] !== null && this[name] !== undefined) {
      this.cancelTimeout(this[name]);
      this[name] = null;
    }
  }

  clearAllTimers() {
    this.clearTimer('reconnectTimer');
    this.clearTimer('watchdogTimer');
    this.clearTimer('idleCloseTimer');
    this.clearTimer('hiddenPauseTimer');
  }

  attachLifecycleListeners() {
    if (this.lifecycleAttached) return;
    this.lifecycleAttached = true;
    this.documentRef?.addEventListener?.('visibilitychange', this.handleVisibilityChange);
    this.windowRef?.addEventListener?.('pagehide', this.handlePageHide);
    this.windowRef?.addEventListener?.('pageshow', this.handlePageShow);
  }

  detachLifecycleListeners() {
    if (!this.lifecycleAttached) return;
    this.lifecycleAttached = false;
    this.documentRef?.removeEventListener?.('visibilitychange', this.handleVisibilityChange);
    this.windowRef?.removeEventListener?.('pagehide', this.handlePageHide);
    this.windowRef?.removeEventListener?.('pageshow', this.handlePageShow);
  }

  computeBackoffMs(attempt) {
    const cappedAttempt = Math.min(Math.max(0, attempt), 10);
    const base = Math.min(
      CHAIN_STREAM_RECONNECT_MAX_MS,
      CHAIN_STREAM_RECONNECT_BASE_MS * (2 ** cappedAttempt)
    );
    const jitterMultiplier = 0.5 + this.random();
    return Math.round(base * jitterMultiplier);
  }

  computeResumeJitterMs() {
    return Math.round(this.random() * this.resumeJitterMaxMs);
  }

  armWatchdog(generation = this.socketGeneration) {
    this.clearTimer('watchdogTimer');
    if (this.destroyed || this.intentionallyClosed || this.paused || !this.activeSource) return;
    this.watchdogTimer = this.scheduleTimeout(() => {
      this.watchdogTimer = null;
      if (
        this.destroyed
        || this.intentionallyClosed
        || this.paused
        || this.subscribers.size === 0
        || generation !== this.socketGeneration
      ) {
        return;
      }
      if (!this.isVisible()) {
        // Defer recovery until the tab returns to visibility.
        return;
      }
      if (this.hasEverBeenLive) {
        this.needsReconcileOnHello = true;
        this.reconcileReason = 'watchdog_timeout';
      }
      this.detachAndCloseSocket();
      this.setStatus('reconnecting');
      const delay = this.computeBackoffMs(this.reconnectAttempt);
      this.reconnectAttempt += 1;
      this.scheduleReconnect(delay);
    }, this.watchdogMs);
  }

  scheduleReconnect(delayMs) {
    this.clearTimer('reconnectTimer');
    if (this.destroyed || this.intentionallyClosed || this.paused || this.subscribers.size === 0) {
      return;
    }
    const safeDelay = Math.max(0, Math.trunc(Number(delayMs) || 0));
    this.reconnectTimer = this.scheduleTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || this.intentionallyClosed || this.paused || this.subscribers.size === 0) {
        return;
      }
      this.openSocket();
    }, safeDelay);
  }

  detachAndCloseSocket() {
    this.clearTimer('watchdogTimer');
    this.socketGeneration += 1;
    this.socketOpened = false;
    this.socketOpenedAt = null;
    this.lastOpenEvent = null;
    this.lastHello = null;
    const cleanup = this.activeCleanup;
    this.activeCleanup = null;
    this.activeSource = null;
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Closing an already-closed EventSource must never throw.
      }
    }
  }

  openSocket() {
    if (this.destroyed || this.intentionallyClosed || this.paused || this.subscribers.size === 0) {
      return null;
    }
    if (typeof this.EventSourceCtor !== 'function') {
      this.setStatus('closed');
      return null;
    }

    this.clearTimer('reconnectTimer');
    this.detachAndCloseSocket();

    this.socketGeneration += 1;
    const generation = this.socketGeneration;
    this.setStatus(this.hasEverBeenLive ? 'reconnecting' : 'connecting');

    const source = new this.EventSourceCtor(this.url);
    this.activeSource = source;
    this.socketOpenedAt = this.now();

    const listeners = new Map();
    const bindNamed = (eventName, handler) => {
      const wrapped = (event) => {
        if (this.destroyed || generation !== this.socketGeneration) return;
        handler(event);
      };
      listeners.set(eventName, wrapped);
      source.addEventListener?.(eventName, wrapped);
    };

    const recordActivity = () => {
      this.state.lastEventAt = this.now();
      this.armWatchdog(generation);
    };

    bindNamed('stream_hello', (event) => {
      const hello = parseStreamHelloEvent(event?.data);
      if (!hello) return;
      const previousGenerationId = this.state.generationId;
      const hadLiveSession = this.hasEverBeenLive;
      const shouldReconcile = this.needsReconcileOnHello
        || (previousGenerationId !== null && hello.generation_id !== null && previousGenerationId !== hello.generation_id);
      const resetReason = (
        previousGenerationId !== null
        && hello.generation_id !== null
        && previousGenerationId !== hello.generation_id
      )
        ? 'generation_changed'
        : this.reconcileReason;

      this.needsReconcileOnHello = false;
      this.reconcileReason = 'reconnected';
      this.hasEverBeenLive = true;
      this.reconnectAttempt = 0;
      this.lastHello = hello;

      if (hello.generation_id !== null) this.state.generationId = hello.generation_id;
      if (hello.head_height !== null) this.state.headHeight = hello.head_height;
      this.state.enabledModels = [...hello.enabled_models];
      this.state.liveHintsEnabled = hello.live_hints_enabled;
      this.state.status = 'live';
      recordActivity();
      this.emitStateChange();

      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onHello, hello);
      }
      if (shouldReconcile && hadLiveSession) {
        const resetPayload = {
          generation_id: hello.generation_id,
          reason: resetReason,
          head_height: hello.head_height,
          resync_jitter_ms: 0
        };
        for (const subscriber of [...this.subscribers]) {
          if (!this.subscribers.has(subscriber)) continue;
          safeInvoke(subscriber.onReset, resetPayload);
        }
      }
    });

    bindNamed('head', (event) => {
      const head = parseChainHeadEvent(event?.data);
      if (!head) return;
      this.hasEverBeenLive = true;
      this.reconnectAttempt = 0;
      this.state.headHeight = this.state.headHeight === null
        ? head.height
        : Math.max(this.state.headHeight, head.height);
      const statusChanged = this.state.status !== 'live';
      this.state.status = 'live';
      recordActivity();
      if (statusChanged) this.emitStateChange();

      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onHead, head);
      }
    });

    bindNamed('model_ready', (event) => {
      const ready = parseModelReadyEvent(event?.data);
      if (!ready) return;
      this.hasEverBeenLive = true;
      if (ready.generation_id && !this.state.generationId) {
        this.state.generationId = ready.generation_id;
      }
      const statusChanged = this.state.status !== 'live';
      this.state.status = 'live';
      recordActivity();
      if (statusChanged) this.emitStateChange();

      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        if (subscriber.models !== null && !subscriber.models.has(ready.model)) continue;
        safeInvoke(subscriber.onModelReady, ready);
      }
    });

    bindNamed('rapid_swap_preview', (event) => {
      const preview = parseRapidSwapPreviewEvent(event?.data);
      if (!preview) return;
      this.hasEverBeenLive = true;
      const statusChanged = this.state.status !== 'live';
      this.state.status = 'live';
      recordActivity();
      if (statusChanged) this.emitStateChange();

      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onRapidSwapPreview, preview);
      }
    });

    bindNamed('app_layer_preview', (event) => {
      const preview = parseAppLayerPreviewEvent(event?.data);
      if (!preview) return;
      this.hasEverBeenLive = true;
      const statusChanged = this.state.status !== 'live';
      this.state.status = 'live';
      recordActivity();
      if (statusChanged) this.emitStateChange();

      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onAppLayerPreview, preview);
      }
    });

    bindNamed('stream_reset', (event) => {
      const reset = parseStreamResetEvent(event?.data);
      if (!reset) return;
      this.hasEverBeenLive = true;
      this.needsReconcileOnHello = false;
      if (reset.generation_id !== null) this.state.generationId = reset.generation_id;
      if (reset.head_height !== null) this.state.headHeight = reset.head_height;
      this.state.status = 'live';
      recordActivity();
      this.emitStateChange();

      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onReset, reset);
      }
    });

    bindNamed('stream_draining', (event) => {
      const draining = parseStreamDrainingEvent(event?.data);
      this.state.lastEventAt = this.now();
      if (this.hasEverBeenLive) {
        this.needsReconcileOnHello = true;
        this.reconcileReason = 'draining';
      }
      this.detachAndCloseSocket();
      if (this.destroyed || this.intentionallyClosed || this.paused || this.subscribers.size === 0) {
        return;
      }
      this.setStatus('reconnecting');
      const delay = draining.reconnect_ms !== null
        ? Math.min(60_000, draining.reconnect_ms)
        : this.computeBackoffMs(this.reconnectAttempt);
      this.scheduleReconnect(delay);
    });

    bindNamed('heartbeat', (event) => {
      const beat = parseHeartbeatEvent(event?.data);
      this.hasEverBeenLive = true;
      if (beat.generation_id && !this.state.generationId) {
        this.state.generationId = beat.generation_id;
      }
      const statusChanged = this.state.status !== 'live';
      this.state.status = 'live';
      recordActivity();
      if (statusChanged) this.emitStateChange();
    });

    source.onopen = (event) => {
      if (this.destroyed || generation !== this.socketGeneration) return;
      this.socketOpened = true;
      this.lastOpenEvent = event ?? { type: 'open' };
      this.hasEverBeenLive = true;
      this.reconnectAttempt = 0;
      this.armWatchdog(generation);
      this.setStatus('live');
      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onOpen, event);
      }
    };

    source.onerror = (event) => {
      if (this.destroyed || generation !== this.socketGeneration) return;
      for (const subscriber of [...this.subscribers]) {
        if (!this.subscribers.has(subscriber)) continue;
        safeInvoke(subscriber.onError, event);
      }
      if (this.intentionallyClosed || this.paused || this.subscribers.size === 0) {
        const readyState = resolveReadyState(source, this.EventSourceCtor);
        if (readyState === ES_CLOSED) this.detachAndCloseSocket();
        return;
      }
      if (this.hasEverBeenLive) {
        this.needsReconcileOnHello = true;
        this.reconcileReason = 'reconnected';
      }
      const readyState = resolveReadyState(source, this.EventSourceCtor);
      if (readyState === ES_CLOSED) {
        this.detachAndCloseSocket();
        this.setStatus('reconnecting');
        const delay = this.computeBackoffMs(this.reconnectAttempt);
        this.reconnectAttempt += 1;
        this.scheduleReconnect(delay);
        return;
      }
      // readyState === CONNECTING (or unknown test stub): let native EventSource retry
      // without scheduling a competing manual timer.
      this.clearTimer('reconnectTimer');
      this.setStatus('reconnecting');
      this.armWatchdog(generation);
    };

    this.activeCleanup = () => {
      for (const [eventName, wrapped] of listeners.entries()) {
        source.removeEventListener?.(eventName, wrapped);
      }
      source.onopen = null;
      source.onerror = null;
      source.close?.();
    };

    this.armWatchdog(generation);
    return source;
  }

  handleVisibilityChange() {
    if (this.destroyed || this.intentionallyClosed) return;
    if (!this.isVisible()) {
      this.clearTimer('hiddenPauseTimer');
      if (this.paused || this.subscribers.size === 0) return;
      this.hiddenPauseTimer = this.scheduleTimeout(() => {
        this.hiddenPauseTimer = null;
        if (this.destroyed || this.intentionallyClosed || this.isVisible() || this.subscribers.size === 0) {
          return;
        }
        this.pauseConnection('visibility_resume');
      }, this.hiddenPauseMs);
      return;
    }

    // Tab became visible.
    this.clearTimer('hiddenPauseTimer');
    if (this.subscribers.size === 0) return;
    if (this.paused) {
      this.resumeConnection();
      return;
    }
    if (!this.activeSource) {
      this.reconnectAttempt = 0;
      this.setStatus(this.hasEverBeenLive ? 'reconnecting' : 'connecting');
      this.scheduleReconnect(this.computeResumeJitterMs());
      return;
    }
    const referenceAt = this.state.lastEventAt ?? this.socketOpenedAt;
    if (referenceAt !== null && this.now() - referenceAt >= this.watchdogMs) {
      if (this.hasEverBeenLive) {
        this.needsReconcileOnHello = true;
        this.reconcileReason = 'visibility_resume';
      }
      this.detachAndCloseSocket();
      this.reconnectAttempt = 0;
      this.setStatus('reconnecting');
      this.scheduleReconnect(this.computeResumeJitterMs());
    }
  }

  handlePageHide() {
    if (this.destroyed || this.intentionallyClosed) return;
    this.pauseConnection('page_resume');
  }

  handlePageShow() {
    if (this.destroyed || this.intentionallyClosed || this.subscribers.size === 0) return;
    if (!this.paused || !this.isVisible()) return;
    this.resumeConnection();
  }

  pauseConnection(reason) {
    this.clearTimer('hiddenPauseTimer');
    this.clearTimer('reconnectTimer');
    this.clearTimer('watchdogTimer');
    this.paused = true;
    if (this.hasEverBeenLive) {
      this.needsReconcileOnHello = true;
      this.reconcileReason = reason;
    }
    this.detachAndCloseSocket();
    this.setStatus('paused');
  }

  resumeConnection() {
    this.clearTimer('hiddenPauseTimer');
    this.paused = false;
    this.reconnectAttempt = 0;
    this.setStatus(this.hasEverBeenLive ? 'reconnecting' : 'connecting');
    this.scheduleReconnect(this.computeResumeJitterMs());
  }

  performIdleClose() {
    this.clearAllTimers();
    this.intentionallyClosed = true;
    this.paused = false;
    this.reconnectAttempt = 0;
    this.hasEverBeenLive = false;
    this.needsReconcileOnHello = false;
    this.reconcileReason = 'reconnected';
    this.detachAndCloseSocket();
    this.detachLifecycleListeners();
    const wasClosed = this.state.status === 'closed';
    this.state = createClosedState();
    if (!wasClosed) this.emitStateChange();
  }

  addSubscriber(subscriber) {
    if (this.destroyed) return;
    this.clearTimer('idleCloseTimer');
    this.intentionallyClosed = false;
    this.subscribers.add(subscriber);
    this.attachLifecycleListeners();

    if (this.paused) {
      if (this.isVisible()) {
        this.resumeConnection();
      }
      return;
    }

    if (!this.activeSource && !this.reconnectTimer) {
      this.openSocket();
      if (!this.isVisible() && this.hiddenPauseTimer === null) {
        this.handleVisibilityChange();
      }
      return;
    }

    if (!this.isVisible() && this.hiddenPauseTimer === null) {
      this.handleVisibilityChange();
    }

    if (this.activeSource && this.state.status === 'live') {
      const generation = this.socketGeneration;
      const shouldReplayOpen = this.socketOpened;
      const openEvent = this.lastOpenEvent;
      const helloSnapshot = this.lastHello;
      queueMicrotask(() => {
        if (
          this.destroyed
          || !this.subscribers.has(subscriber)
          || generation !== this.socketGeneration
          || this.state.status !== 'live'
        ) {
          return;
        }
        if (shouldReplayOpen) safeInvoke(subscriber.onOpen, openEvent);
        if (helloSnapshot) safeInvoke(subscriber.onHello, helloSnapshot);
      });
    }
  }

  removeSubscriber(subscriber) {
    if (!this.subscribers.delete(subscriber)) return;
    if (this.subscribers.size > 0 || this.destroyed) return;

    this.clearTimer('idleCloseTimer');
    if (this.idleCloseMs === 0) {
      this.performIdleClose();
      return;
    }
    this.idleCloseTimer = this.scheduleTimeout(() => {
      this.idleCloseTimer = null;
      if (this.subscribers.size > 0 || this.destroyed) return;
      this.performIdleClose();
    }, this.idleCloseMs);
  }

  destroy() {
    this.destroyed = true;
    this.intentionallyClosed = true;
    this.paused = false;
    this.clearAllTimers();
    this.detachAndCloseSocket();
    this.detachLifecycleListeners();
    this.subscribers.clear();
    this.state = createClosedState();
  }
}

let managersByCtor = new WeakMap();
const activeManagers = new Set();

function getOrCreateManager(options = {}) {
  const EventSourceCtor = options.EventSourceImpl || options.EventSourceCtor || globalThis.EventSource;
  if (typeof EventSourceCtor !== 'function') return null;

  const url = buildChainEventStreamUrl(options);
  let byUrl = managersByCtor.get(EventSourceCtor);
  if (!byUrl) {
    byUrl = new Map();
    managersByCtor.set(EventSourceCtor, byUrl);
  }

  let manager = byUrl.get(url);
  if (!manager || manager.destroyed) {
    manager = new ChainStreamManager({
      ...options,
      url,
      EventSourceImpl: EventSourceCtor
    });
    byUrl.set(url, manager);
    activeManagers.add(manager);
  }
  return manager;
}

function findExistingManager(options = {}) {
  const EventSourceCtor = options.EventSourceImpl || options.EventSourceCtor || globalThis.EventSource;
  if (typeof EventSourceCtor !== 'function') return null;
  const byUrl = managersByCtor.get(EventSourceCtor);
  if (!byUrl) return null;
  const url = buildChainEventStreamUrl(options);
  const manager = byUrl.get(url);
  return manager && !manager.destroyed ? manager : null;
}

export function getChainStreamState(options = {}) {
  const manager = findExistingManager(options);
  return manager ? manager.getState() : createClosedState();
}

export function subscribeLiveStream(options = {}) {
  const EventSourceCtor = options.EventSourceImpl || options.EventSourceCtor || globalThis.EventSource;
  if (typeof EventSourceCtor !== 'function') {
    options.onUnavailable?.();
    return {
      close() {},
      getState: () => createClosedState(),
      source: null
    };
  }

  const manager = options.manager || getOrCreateManager(options);
  const subscriber = {
    onHead: options.onHead,
    onModelReady: options.onModelReady,
    onRapidSwapPreview: options.onRapidSwapPreview,
    onAppLayerPreview: options.onAppLayerPreview,
    onReset: options.onReset,
    onHello: options.onHello,
    onOpen: options.onOpen,
    onError: options.onError,
    onStateChange: options.onStateChange,
    models: normalizeModelFilter(options.models)
  };

  manager.addSubscriber(subscriber);
  let lastSource = manager.getActiveSource();
  let closed = false;

  return {
    get source() {
      const current = manager.getActiveSource();
      if (current) lastSource = current;
      return current || lastSource;
    },
    getState() {
      return manager.getState();
    },
    close() {
      if (closed) return;
      closed = true;
      const current = manager.getActiveSource();
      if (current) lastSource = current;
      manager.removeSubscriber(subscriber);
    }
  };
}

export function subscribeChainHeads(options = {}) {
  return subscribeLiveStream(options);
}

function disposeAllChainStreamManagers() {
  for (const manager of [...activeManagers]) {
    manager.destroy();
  }
  activeManagers.clear();
  managersByCtor = new WeakMap();
}

export function resetChainStreamManagersForTest() {
  disposeAllChainStreamManagers();
}

if (import.meta?.hot?.dispose) {
  import.meta.hot.dispose(() => {
    disposeAllChainStreamManagers();
  });
}

export { NAMED_EVENTS as CHAIN_STREAM_NAMED_EVENTS };
