function tryDecode(value) {
  const raw = String(value ?? '');
  if (!raw) return '';
  try {
    if (raw.length >= 4 && raw.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
      const decoded = Buffer.from(raw, 'base64').toString('utf8');
      if (/^[\x20-\x7E]+$/.test(decoded) && Buffer.from(decoded, 'utf8').toString('base64') === raw) {
        return decoded;
      }
    }
  } catch {
    // Tendermint versions may already provide decoded attributes.
  }
  return raw;
}

function integer(value) {
  const normalized = String(value ?? '').trim();
  return /^\d+$/.test(normalized) ? BigInt(normalized) : null;
}

export function parseSystemIncomeBurnEvents(events = []) {
  let observed = false;
  let total = 0n;
  for (const event of Array.isArray(events) ? events : []) {
    if (tryDecode(event?.type).toLowerCase() !== 'rewards') continue;
    for (const attribute of Array.isArray(event?.attributes) ? event.attributes : []) {
      if (tryDecode(attribute?.key).toLowerCase() !== 'income_burn') continue;
      const amount = integer(tryDecode(attribute?.value));
      if (amount === null) continue;
      observed = true;
      total += amount;
    }
  }
  return observed ? total.toString() : null;
}

/**
 * Inspect finalized block events for rewards.income_burn, distinguishing an
 * inspected zero-burn block (`observed: true, burnE8: '0'`) from an unobserved
 * payload (`observed: false, burnE8: null`).
 */
export function observeSystemIncomeBurnEvents(events) {
  if (!Array.isArray(events)) {
    return { observed: false, burnE8: null };
  }
  const amount = parseSystemIncomeBurnEvents(events);
  return { observed: true, burnE8: amount ?? '0' };
}

export function observeSystemIncomeBurnBlock(data = {}) {
  const finalize = data?.result_finalize_block || data?.result_end_block || data?.result || data;
  const events = Array.isArray(finalize?.events)
    ? finalize.events
    : Array.isArray(finalize?.finalize_block_events)
      ? finalize.finalize_block_events
      : Array.isArray(finalize?.end_block_events)
        ? finalize.end_block_events
        : null;
  return observeSystemIncomeBurnEvents(events);
}
