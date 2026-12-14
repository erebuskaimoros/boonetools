import { config } from '../lib/config.js';
import { requestFromProviders } from '../lib/provider-client.js';
import { providerLifecycleHooks } from './provider-cooldown.js';

export const BIFROST_SCANNER_PROVIDER = 'vanaheimex';

function nonNegativeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function scannerFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const scannerHeightDiff = nonNegativeNumber(value.scanner_height_diff);
  if (scannerHeightDiff === null) return null;

  const normalized = { scanner_height_diff: scannerHeightDiff };
  const chainHeight = nonNegativeNumber(value.chain_height);
  const blockScannerHeight = nonNegativeNumber(value.block_scanner_height);
  if (chainHeight !== null) normalized.chain_height = chainHeight;
  if (blockScannerHeight !== null) normalized.block_scanner_height = blockScannerHeight;
  if (typeof value.healthy === 'boolean') normalized.healthy = value.healthy;
  return normalized;
}

export function normalizeBifrostScannerInfo(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error('Invalid Bifrost scanner response: expected a non-empty node array');
  }

  const byNodeAddress = new Map();
  for (const row of payload) {
    const nodeAddress = String(row?.node_address || '').trim();
    if (!nodeAddress || !row?.scanner || typeof row.scanner !== 'object' || Array.isArray(row.scanner)) {
      continue;
    }

    const existing = byNodeAddress.get(nodeAddress) || { node_address: nodeAddress, scanner: {} };
    for (const [key, value] of Object.entries(row.scanner)) {
      const chain = String(value?.chain || key || '').trim().toUpperCase();
      const fields = scannerFields(value);
      if (!chain || !fields) continue;
      existing.scanner[chain] = fields;
    }
    if (Object.keys(existing.scanner).length > 0) byNodeAddress.set(nodeAddress, existing);
  }

  const normalized = [...byNodeAddress.values()];
  if (normalized.length === 0) {
    throw new Error('Invalid Bifrost scanner response: no usable scanner-height records');
  }
  return normalized;
}

export function isBifrostScannerInfo(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((row) => (
    typeof row?.node_address === 'string'
    && row.node_address.length > 0
    && row.scanner
    && typeof row.scanner === 'object'
    && !Array.isArray(row.scanner)
    && Object.keys(row.scanner).length > 0
    && Object.values(row.scanner).every((scanner) => (
      nonNegativeNumber(scanner?.scanner_height_diff) !== null
    ))
  ));
}

function endpointParts(configuredUrl) {
  let endpoint;
  try {
    endpoint = new URL(configuredUrl);
  } catch {
    throw new Error(`Invalid Bifrost scanner URL: ${configuredUrl}`);
  }
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error(`Invalid Bifrost scanner URL protocol: ${endpoint.protocol}`);
  }
  return {
    base: endpoint.origin,
    path: `${endpoint.pathname}${endpoint.search}`
  };
}

function finiteNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

export function normalizeRunebondListings(payload) {
  if (!Array.isArray(payload)) return [];
  const byAddress = new Map();
  for (const row of payload) {
    const nodeAddress = String(row?.node_address || '').trim();
    const rb = row?.runebond;
    if (!nodeAddress || !rb || typeof rb !== 'object' || rb.available !== true) continue;
    byAddress.set(nodeAddress, {
      node_address: nodeAddress,
      min_rune: finiteNumber(rb.minRune, 0),
      max_rune: finiteNumber(rb.maxRune, 0),
      description: String(rb.description || '').trim().slice(0, 320)
    });
  }
  return [...byAddress.values()];
}

export function isRunebondListings(value) {
  return Array.isArray(value) && value.every((row) => (
    typeof row?.node_address === 'string'
    && row.node_address.length > 0
    && Number.isFinite(Number(row?.min_rune))
    && Number.isFinite(Number(row?.max_rune))
  ));
}

const GENERIC_RUNEBOND_NAME = /^(?:node|\?)$/i;

export function normalizeRunebondProfileNames(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.data) ? payload.data : []);
  const byNodeAddress = new Map();
  for (const row of rows) {
    if (row?.isDelisted === true) continue;
    const nodeAddress = String(row?.nodeAddress || row?.node_address || '').trim();
    const rawName = String(row?.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!nodeAddress || !rawName || GENERIC_RUNEBOND_NAME.test(rawName)) continue;
    byNodeAddress.set(nodeAddress, rawName);
  }
  return byNodeAddress;
}

export function mergeRunebondProfileNames(listings = [], namesByNode = null, previousListings = []) {
  if (!Array.isArray(listings)) return [];
  const prevNames = new Map();
  for (const prev of Array.isArray(previousListings) ? previousListings : []) {
    const addr = String(prev?.node_address || '').trim();
    const name = String(prev?.name || '').trim();
    if (addr && name && !GENERIC_RUNEBOND_NAME.test(name)) {
      prevNames.set(addr, name);
    }
  }
  const hasFreshMap = namesByNode instanceof Map;
  return listings.map((row) => {
    const addr = String(row?.node_address || '').trim();
    const name = hasFreshMap
      ? (namesByNode.get(addr) || '')
      : (prevNames.get(addr) || String(row?.name || '').trim());
    return name ? { ...row, name } : { ...row };
  });
}

export async function fetchRunebondProfileNames(options = {}) {
  const { base, path } = endpointParts(options.url || config.runebondApiUrl);
  const raw = await requestFromProviders({
    bases: [base],
    path,
    timeoutMs: Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : config.runebondApiTimeoutMs,
    fetchImpl: options.fetchImpl,
    headers: {
      Accept: 'application/json',
      'x-client-id': config.providerClientId
    },
    ...providerLifecycleHooks({
      client: options.cooldownClient,
      enabled: options.sharedCooldown,
      scope: 'runebond-profiles'
    }),
    validateResponse: (payload) => {
      if (Array.isArray(payload) || Array.isArray(payload?.data)) return null;
      return 'Invalid RUNEBond nodes response';
    },
    errorMessage: ({ status }) => `RUNEBond profile request failed (${status}) for ${path}`
  });
  return normalizeRunebondProfileNames(raw);
}

export async function fetchVanaheimexNodesBundle(options = {}) {
  const { base, path } = endpointParts(options.url || config.bifrostScannerInfoUrl);
  const raw = await requestFromProviders({
    bases: [base],
    path,
    timeoutMs: Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : config.bifrostScannerInfoTimeoutMs,
    fetchImpl: options.fetchImpl,
    headers: {
      Accept: 'application/json',
      'x-client-id': config.providerClientId
    },
    ...providerLifecycleHooks({
      client: options.cooldownClient,
      enabled: options.sharedCooldown
    }),
    validateResponse: (payload) => {
      try {
        normalizeBifrostScannerInfo(payload);
        return null;
      } catch (error) {
        return error;
      }
    },
    errorMessage: ({ status }) => `Bifrost scanner request failed (${status}) for ${path}`
  });
  return {
    scanners: normalizeBifrostScannerInfo(raw),
    runebond: normalizeRunebondListings(raw)
  };
}

export async function fetchBifrostScannerInfo(options = {}) {
  const bundle = await fetchVanaheimexNodesBundle(options);
  return bundle.scanners;
}
