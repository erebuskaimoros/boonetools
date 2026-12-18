const VOTE_DETAIL_FIELDS = ['node_votes', 'vote_history', 'detail_pagination'];
const NODE_DETAIL_FIELDS = ['vote_history', 'detail_pagination'];

function toIdentitySet(values) {
  if (!values) return null;
  if (values instanceof Set) return values;
  if (Array.isArray(values)) return new Set(values.map((v) => String(v || '').trim()).filter(Boolean));
  return null;
}

/**
 * Canonical stable identity for a vote history event row (B5).
 * Prefers server-supplied `event_id` / `id` / `canonical_key`, falling back to
 * `event_key` or the deterministic event tuple for legacy test fixtures.
 */
export function voteHistoryEventId(event) {
  if (!event || typeof event !== 'object') return '';
  const explicit = String(
    event.event_id
      || event.id
      || event.canonical_key
      || event.event_key
      || ''
  ).trim();
  if (explicit) return explicit;
  return [
    String(event.tx_id || '').trim().toUpperCase(),
    Number(event.block_height ?? event.height ?? 0) || 0,
    Number(event.event_index ?? 0) || 0,
    String(event.node_address || '').trim().toLowerCase(),
    String(event.mimir_key || event.vote_key || '').trim().toUpperCase(),
    String(event.vote_value ?? '').trim()
  ].join(':');
}

function rowDetailMetadataChanged(currentRow, refreshedRow) {
  if (!currentRow || !refreshedRow) return false;
  const currentCount = currentRow.detail?.event_count;
  const refreshedCount = refreshedRow.detail?.event_count;
  if (
    currentCount !== undefined
    && refreshedCount !== undefined
    && Number(currentCount) !== Number(refreshedCount)
  ) {
    return true;
  }
  const currentNodeVoteCount = currentRow.detail?.node_vote_count;
  const refreshedNodeVoteCount = refreshedRow.detail?.node_vote_count;
  if (
    currentNodeVoteCount !== undefined
    && refreshedNodeVoteCount !== undefined
    && Number(currentNodeVoteCount) !== Number(refreshedNodeVoteCount)
  ) {
    return true;
  }
  const currentHeight = currentRow.latest_height;
  const refreshedHeight = refreshedRow.latest_height;
  if (
    currentHeight !== undefined
    && refreshedHeight !== undefined
    && Number(currentHeight) !== Number(refreshedHeight)
  ) {
    return true;
  }
  const currentVoteAt = currentRow.latest_vote_at;
  const refreshedVoteAt = refreshedRow.latest_vote_at;
  if (
    currentVoteAt !== undefined
    && refreshedVoteAt !== undefined
    && currentVoteAt !== refreshedVoteAt
  ) {
    return true;
  }
  return false;
}

function rowSummaryVisuallyChanged(currentRow, refreshedRow) {
  if (!currentRow) return true;
  if (rowDetailMetadataChanged(currentRow, refreshedRow)) return true;
  if (currentRow.leader_count !== refreshedRow.leader_count) return true;
  if (currentRow.leader_value !== refreshedRow.leader_value) return true;
  if (currentRow.current_value !== refreshedRow.current_value) return true;
  if (currentRow.consensus_ready !== refreshedRow.consensus_ready) return true;
  if (currentRow.approval_count !== refreshedRow.approval_count) return true;
  if (currentRow.rejection_count !== refreshedRow.rejection_count) return true;
  if (currentRow.latest_stance_count !== refreshedRow.latest_stance_count) return true;
  if (currentRow.total_vote_events !== refreshedRow.total_vote_events) return true;
  if (currentRow.node_status !== refreshedRow.node_status) return true;
  return false;
}

/**
 * Identify vote keys and node addresses whose detail counts/heights or visible
 * summary counters changed between two dashboard snapshots (works for both SSE
 * and 60s safety-net polling).
 */
export function findChangedDashboardIdentities(currentDashboard, refreshedDashboard) {
  const changedVoteDetails = new Set();
  const changedNodeDetails = new Set();
  const changedVoteRows = new Set();
  const changedNodeRows = new Set();

  if (!currentDashboard || !refreshedDashboard) {
    return {
      changedVoteDetails,
      changedNodeDetails,
      changedVoteRows,
      changedNodeRows
    };
  }

  const currentVotes = new Map(
    (Array.isArray(currentDashboard.by_vote) ? currentDashboard.by_vote : [])
      .map((row) => [row?.mimir_key, row])
  );
  for (const row of Array.isArray(refreshedDashboard.by_vote) ? refreshedDashboard.by_vote : []) {
    const key = row?.mimir_key;
    if (!key) continue;
    const prev = currentVotes.get(key);
    if (!prev || rowDetailMetadataChanged(prev, row)) changedVoteDetails.add(key);
    if (!prev || rowSummaryVisuallyChanged(prev, row)) changedVoteRows.add(key);
  }

  const currentNodes = new Map(
    (Array.isArray(currentDashboard.by_node) ? currentDashboard.by_node : [])
      .map((row) => [row?.node_address, row])
  );
  for (const row of Array.isArray(refreshedDashboard.by_node) ? refreshedDashboard.by_node : []) {
    const address = row?.node_address;
    if (!address) continue;
    const prev = currentNodes.get(address);
    if (!prev || rowDetailMetadataChanged(prev, row)) changedNodeDetails.add(address);
    if (!prev || rowSummaryVisuallyChanged(prev, row)) changedNodeRows.add(address);
  }

  return {
    changedVoteDetails,
    changedNodeDetails,
    changedVoteRows,
    changedNodeRows
  };
}

function mergeRows(currentRows, refreshedRows, identityField, detailFields, options = {}) {
  if (!Array.isArray(refreshedRows)) return refreshedRows;

  const openIdentity = String(options.openIdentity || '');
  const invalidatedSet = toIdentitySet(options.invalidatedIdentities);
  const invalidateAllClosed = Boolean(options.invalidateAllClosed);
  const currentByIdentity = new Map(
    (Array.isArray(currentRows) ? currentRows : []).map((row) => [row?.[identityField], row])
  );

  return refreshedRows.map((refreshedRow) => {
    const identity = refreshedRow?.[identityField];
    const currentRow = currentByIdentity.get(identity);
    if (!currentRow) return refreshedRow;

    const isOpen = Boolean(openIdentity && identity === openIdentity);
    const shouldInvalidateClosed = !isOpen && (
      invalidateAllClosed
      || rowDetailMetadataChanged(currentRow, refreshedRow)
      || Boolean(invalidatedSet?.has(identity))
    );

    if (shouldInvalidateClosed) {
      return refreshedRow;
    }

    const mergedRow = { ...refreshedRow };
    for (const field of detailFields) {
      if (!Object.hasOwn(refreshedRow, field) && Object.hasOwn(currentRow, field)) {
        mergedRow[field] = currentRow[field];
      }
    }
    return mergedRow;
  });
}

export function mergeNodeVotesDashboard(currentDashboard, refreshedDashboard, options = {}) {
  if (!refreshedDashboard || typeof refreshedDashboard !== 'object') {
    return refreshedDashboard;
  }

  return {
    ...refreshedDashboard,
    by_vote: mergeRows(
      currentDashboard?.by_vote,
      refreshedDashboard.by_vote,
      'mimir_key',
      VOTE_DETAIL_FIELDS,
      {
        openIdentity: options.openVoteKey,
        invalidatedIdentities: options.invalidatedKeys,
        invalidateAllClosed: options.invalidateAllClosed
      }
    ),
    by_node: mergeRows(
      currentDashboard?.by_node,
      refreshedDashboard.by_node,
      'node_address',
      NODE_DETAIL_FIELDS,
      {
        openIdentity: options.openNodeAddress,
        invalidatedIdentities: options.invalidatedNodes,
        invalidateAllClosed: options.invalidateAllClosed
      }
    )
  };
}

function dedupeHistoryRows(rows) {
  const result = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = voteHistoryEventId(row);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    result.push(row);
  }
  return result;
}

/**
 * Overlap-proven drawer pagination merge (B5).
 *
 * - On `append: true`: appends older page onto existing history, deduplicated
 *   by canonical `event_id`, advancing `detail_pagination` / `oldestCursor`.
 * - On `append: false` (live refresh of page 1): merges fresh page 1 onto
 *   retained older pages ONLY if at least one existing `event_id` appears in
 *   refreshed page 1 (proving contiguous overlap with zero missing middle
 *   rows). If no overlap exists (e.g. >200 new votes arrived), cleanly
 *   restarts pagination from fresh page 1 rather than skipping middle pages.
 */
export function mergeDrawerHistoryPage({
  existingHistory = [],
  existingPagination = null,
  incomingHistory = [],
  incomingPagination = null,
  append = false
} = {}) {
  const existing = Array.isArray(existingHistory) ? existingHistory : [];
  const incoming = dedupeHistoryRows(incomingHistory);

  if (append) {
    const seen = new Set(existing.map(voteHistoryEventId).filter(Boolean));
    const appended = [];
    for (const row of incoming) {
      const id = voteHistoryEventId(row);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      appended.push(row);
    }
    const merged = [...existing, ...appended];
    return {
      vote_history: merged,
      detail_pagination: incomingPagination || null,
      oldestCursor: incomingPagination?.next_cursor || '',
      overlapProven: true,
      restartedPagination: false,
      newEventIds: []
    };
  }

  // Initial load (no prior history cached) or server returned empty history.
  if (existing.length === 0 || incoming.length === 0) {
    return {
      vote_history: incoming,
      detail_pagination: incomingPagination || null,
      oldestCursor: incomingPagination?.next_cursor || '',
      overlapProven: existing.length === 0,
      restartedPagination: existing.length > 0 && incoming.length === 0,
      newEventIds: existing.length === 0 ? [] : incoming.map(voteHistoryEventId).filter(Boolean)
    };
  }

  const existingIds = new Set(existing.map(voteHistoryEventId).filter(Boolean));
  const incomingIds = new Set(incoming.map(voteHistoryEventId).filter(Boolean));

  // Find the deepest existing row covered by fresh page 1.
  let lastOverlapIndex = -1;
  for (let index = 0; index < existing.length; index += 1) {
    const id = voteHistoryEventId(existing[index]);
    if (id && incomingIds.has(id)) {
      lastOverlapIndex = index;
    }
  }

  const newEventIds = incoming
    .map(voteHistoryEventId)
    .filter((id) => id && !existingIds.has(id));

  // No overlap proven (>200 new votes or completely diverged history):
  // cleanly restart pagination from fresh page 1 so middle pages are never skipped.
  if (lastOverlapIndex === -1) {
    return {
      vote_history: incoming,
      detail_pagination: incomingPagination || null,
      oldestCursor: incomingPagination?.next_cursor || '',
      overlapProven: false,
      restartedPagination: true,
      newEventIds
    };
  }

  const olderTail = existing
    .slice(lastOverlapIndex + 1)
    .filter((row) => {
      const id = voteHistoryEventId(row);
      return !id || !incomingIds.has(id);
    });

  const merged = [...incoming, ...olderTail];
  const nextPagination = olderTail.length > 0
    ? (existingPagination || incomingPagination || null)
    : (incomingPagination || null);

  return {
    vote_history: merged,
    detail_pagination: nextPagination,
    oldestCursor: nextPagination?.next_cursor || '',
    overlapProven: true,
    restartedPagination: false,
    newEventIds
  };
}

/**
 * Per-drawer state controller enforcing B5/H3 invariants:
 * - Tracks `{ revision, requestGeneration, oldestCursor, pendingRerun }` per drawer.
 * - Never drops invalidations while a request is in flight (queues 1 coalesced rerun).
 * - Rejects stale out-of-order completions via monotonic `requestGeneration`.
 */
export function createDrawerController() {
  const entries = new Map();

  function getOrCreate(key) {
    const id = String(key || '').trim();
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        revision: null,
        requestGeneration: 0,
        oldestCursor: '',
        inFlight: false,
        pendingRerun: false,
        pendingRevision: null,
        pendingForceRefresh: false
      };
      entries.set(id, entry);
    }
    return entry;
  }

  return {
    get(key) {
      const entry = entries.get(String(key || '').trim());
      return entry ? { ...entry } : null;
    },

    invalidate(key) {
      const id = String(key || '').trim();
      if (!id) return;
      const entry = getOrCreate(id);
      entry.requestGeneration += 1;
      entry.revision = null;
      entry.oldestCursor = '';
      entry.pendingRerun = false;
      entry.pendingRevision = null;
      entry.pendingForceRefresh = false;
    },

    invalidateAll() {
      for (const entry of entries.values()) {
        entry.requestGeneration += 1;
        entry.revision = null;
        entry.oldestCursor = '';
        entry.pendingRerun = false;
        entry.pendingRevision = null;
        entry.pendingForceRefresh = false;
      }
    },

    /**
     * Execute a drawer fetch (`append` or refresh) with generation guard and
     * busy-invalidation queueing.
     */
    async run(key, {
      append = false,
      silent = false,
      forceRefresh = false,
      revision = null,
      fetcher,
      getCurrentRow,
      onStart,
      onApply,
      onError,
      onFinally
    }) {
      const id = String(key || '').trim();
      if (!id) return { applied: false, queued: false };
      const entry = getOrCreate(id);

      if (entry.inFlight) {
        if (!append) {
          entry.pendingRerun = true;
          if (revision) entry.pendingRevision = revision;
          entry.pendingForceRefresh = entry.pendingForceRefresh || Boolean(forceRefresh);
          return { applied: false, queued: true };
        }
        return { applied: false, queued: false };
      }

      const rowBefore = getCurrentRow?.();
      if (!rowBefore) return { applied: false, queued: false };

      entry.inFlight = true;
      entry.requestGeneration += 1;
      const generation = entry.requestGeneration;
      const cursor = append
        ? (entry.oldestCursor || rowBefore.detail_pagination?.next_cursor || '')
        : '';

      onStart?.({ silent, append, generation });

      let applied = false;
      let mergeOutcome = null;
      try {
        const payload = await fetcher({
          key: id,
          cursor,
          append,
          forceRefresh: Boolean(forceRefresh),
          revision
        });

        // Reject stale completion if drawer was invalidated or superseded while in flight.
        if (generation !== entry.requestGeneration) {
          return { applied: false, stale: true, queued: false };
        }

        const latestRow = getCurrentRow?.() || rowBefore;
        mergeOutcome = mergeDrawerHistoryPage({
          existingHistory: latestRow?.vote_history || [],
          existingPagination: latestRow?.detail_pagination || null,
          incomingHistory: payload?.vote_history || [],
          incomingPagination: payload?.pagination || null,
          append
        });

        entry.oldestCursor = mergeOutcome.oldestCursor;
        entry.revision = payload?.model_revision || revision || entry.revision;
        applied = true;

        await onApply?.({
          payload,
          merged: mergeOutcome,
          append,
          silent,
          generation
        });
      } catch (error) {
        if (generation === entry.requestGeneration) {
          onError?.(error, { silent, append, generation });
        }
      } finally {
        const shouldRerun = entry.pendingRerun;
        const rerunRevision = entry.pendingRevision;
        const rerunForce = entry.pendingForceRefresh;
        entry.inFlight = false;
        entry.pendingRerun = false;
        entry.pendingRevision = null;
        entry.pendingForceRefresh = false;
        onFinally?.({ silent, append, generation });

        if (shouldRerun && getCurrentRow?.()) {
          // Execute 1 coalesced silent refresh now that the active request settled.
          await this.run(id, {
            append: false,
            silent: true,
            forceRefresh: rerunForce || true,
            revision: rerunRevision,
            fetcher,
            getCurrentRow,
            onStart,
            onApply,
            onError,
            onFinally
          });
        }
      }

      return { applied, queued: false, merged: mergeOutcome };
    }
  };
}

const KEY_PARAM = 'key';
const MAX_KEY_FILTER_LENGTH = 120;

/** The pre-filter from a `?key=` link, e.g. `/vote-tracker?key=ADR030`. */
export function voteTrackerKeyFilter(search) {
  const value = new URLSearchParams(String(search ?? '')).get(KEY_PARAM);
  return String(value ?? '').trim().slice(0, MAX_KEY_FILTER_LENGTH);
}

/** The query string with `key` set to the filter, or removed when it is empty. */
export function voteTrackerSearchWithKey(search, filter) {
  const params = new URLSearchParams(String(search ?? ''));
  const value = String(filter ?? '').trim().slice(0, MAX_KEY_FILTER_LENGTH);
  if (value) params.set(KEY_PARAM, value);
  else params.delete(KEY_PARAM);
  const query = params.toString();
  return query ? `?${query}` : '';
}

export function isVoteRemovalEvent(vote) {
  if (vote?.vote_removed === true) return true;
  const raw = vote?.vote_value ?? vote?.latest_action_value;
  if (raw === '' || raw == null) return false;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed < 0;
}

export function formatVoteEventValue(vote, { isUpgrade = false } = {}) {
  const raw = vote?.vote_value ?? vote?.latest_action_value;
  if (isVoteRemovalEvent(vote)) {
    return raw !== '' && raw != null ? String(raw) : '-1';
  }
  const value = raw ?? '-';
  return isUpgrade ? String(value).toUpperCase() : String(value);
}
