import { dayTime, nextDay } from '../../../shared/protocol-fee-comparison/model.js';

import { CHAINFLIP_RPC } from '../../../shared/external-providers.js';
export { CHAINFLIP_RPC };
const TIMESTAMP_KEY = '0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb';
// Reviewed historical emissions + delegation paths; source references and
// boundary-block reconciliation are in knowledge/protocol-fee-comparison.md.
// Selected runtimes are pinned to the exact deployed WASM hashes in that review.
// Delegated runtimes refresh every 150 blocks before authorship; all cuts,
// including the operator's rounding remainder, sum exactly to the mint budget.
// Legacy runtimes use the separately guarded one-block-delayed rate below.
// 20222 has identical emission sources to 20221. 20307, 20310, and 20311 are
// admitted only while their fee-reward switch is inactive, checked at each
// day's last block; evidence is in knowledge/chainflip-runtime-20307-verification.json,
// knowledge/chainflip-runtime-20310-verification.json, and
// knowledge/chainflip-runtime-20311-verification.json.
// Unknown runtimes fail closed.
export const LEGACY_CHAINFLIP_RUNTIMES = new Set([11003, 11005, 11006]);
export const AUDITED_CHAINFLIP_RUNTIMES = new Set([
  11100, 11101, 11102, 11103, 11104, 11105, 11106, 11107, 11108, 11109, 11110, 11111, 11112,
  11200, 11201, 11202, 11203, 11204, 11205, 11206, 11207,
  20000, 20002, 20003, 20004, 20005, 20006, 20007, 20008, 20009, 20010, 20011, 20012, 20013,
  20100, 20101, 20102, 20103, 20104, 20105, 20106, 20107, 20108, 20109, 20110, 20111,
  20112, 20113, 20114, 20115, 20116, 20117, 20118, 20119, 20120,
  20200, 20201, 20202, 20203, 20204, 20205, 20206, 20207, 20208, 20209, 20210, 20211, 20212, 20213, 20214,
  20215, 20216, 20218, 20219, 20221, 20222,
  20307, 20310, 20311
]);
// Runtimes where validator rewards switch from minted FLIP to collected fees
// once Validator.CurrentEpoch >= Flip.FeeRewardsActivationEpoch.
export const FEE_REWARD_SWITCH_CHAINFLIP_RUNTIMES = new Set([20307, 20310, 20311]);
const FEE_REWARDS_ACTIVATION_KEY = '0xeb20d33519ac778c3e52b5f3678a05c84ed00ccd7fce2be012d284c859cdad44';
const CURRENT_EPOCH_KEY = '0xb6f721401e7d28a603334d8815fea1682fab6b64c3edd8d1058aa85954ea5db9';
const FEE_REWARDS_INACTIVE_EPOCH = 4294967295n; // pallet default (u32::MAX) when unset
export const CHAINFLIP_20210_CODE_HASH = '0xc4a17f29d03d3d0bb084e48d356b049cd22a3f55cbe99578e565eb5e83254cbc';
export const CHAINFLIP_REVIEWED_CODE_HASHES = Object.freeze({
  20210: CHAINFLIP_20210_CODE_HASH,
  20215: '0x9fb6db0053b59312bd56e4a0fa5a55f658f0d027ff168087cc95c102befa985d',
  20216: '0x869e4ddf6e4d7ae88b4dc92100a80ea9a32bd7763c640b9bf12b70a20f6aa073',
  20218: '0x7db87aa30a2c91bb9fc4148f9e70f79d00fd0dd549d5e5b19d819ca99eac79de',
  20219: '0x9643c0fc68dbecf366fb348422c66573c05eaf2e5019ee045ca154cd069ffb09',
  20221: '0x919738d09a31a59288cceadb76161280312bdcaea56c6cf9c9ed74f654bfa952',
  20222: '0xa096af48573cf28d5012dfff0a3a87d7fed3b4dd9813b72d023db442c95794ba',
  20307: '0x3fd3b50f343fce22605dec320a70f1ee117ff2899b45471c6c2c6a82d595eff6',
  20310: '0x82ef3b561e9b3de585846c08186543b6af0d3cf4f91528579ed2adbc9c8201bc',
  20311: '0xe3ce7a119cde1ed85ae669511f4f14e5a767429e6e8789c4664a8c766426663f'
});
export const COMPOUNDING_BLOCKS = 150;

function runtimeReview(message) {
  return Object.assign(new Error(`${message}; no subsidy estimate substituted`), { code: 'CHAINFLIP_RUNTIME_REVIEW' });
}

export function decodeLittleEndian(hex) {
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(hex || '')) throw new Error('Invalid Chainflip storage value');
  return BigInt(`0x${hex.slice(2).match(/../g).reverse().join('')}`);
}

export function sumIssuanceSegments(startHeight, endHeight, checkpoints) {
  if (!Number.isSafeInteger(startHeight) || endHeight <= startHeight || checkpoints[0]?.height !== startHeight) {
    throw new Error('Incomplete Chainflip issuance range');
  }
  let total = 0n;
  checkpoints.forEach((point, index) => {
    const end = checkpoints[index + 1]?.height ?? endHeight;
    if (end <= point.height || end > endHeight || BigInt(point.amount) < 0n) throw new Error('Invalid issuance checkpoint');
    total += BigInt(point.amount) * BigInt(end - point.height);
  });
  return total.toString();
}

/** Safe historical getters only. No archive event scan, net-supply proxy, or extrapolation. */
export function createChainflipReader({ request, boundaries = {} }) {
  let sequence = 0;
  const blocks = new Map();
  const versions = new Map();
  const rates = new Map();
  async function batch(calls, { allowNull = false } = {}) {
    const results = [];
    for (let i = 0; i < calls.length; i += 40) {
      const messages = calls.slice(i, i + 40).map(([method, params]) => ({ jsonrpc: '2.0', id: ++sequence, method, params }));
      const payload = await request(CHAINFLIP_RPC, { method: 'POST', body: messages });
      if (!Array.isArray(payload)) throw new Error('Chainflip RPC batch unavailable');
      const indexed = new Map(payload.map((row) => [row.id, row]));
      for (const message of messages) {
        const row = indexed.get(message.id);
        if (!row || row.error || row.result === undefined || (row.result === null && !allowNull)) {
          throw new Error(`Chainflip ${message.method}: ${row?.error?.message || 'missing historical state'}`);
        }
        results.push(row.result);
      }
    }
    return results;
  }
  const rpc = async (method, params = []) => (await batch([[method, params]]))[0];
  async function hashes(heights) {
    const missing = [...new Set(heights)].filter((height) => !blocks.has(height));
    const values = await batch(missing.map((height) => ['chain_getBlockHash', [height]]));
    missing.forEach((height, i) => blocks.set(height, { height, hash: values[i] }));
    return heights.map((height) => blocks.get(height));
  }
  async function block(height) {
    const [result] = await hashes([height]);
    if (result.timestamp === undefined) result.timestamp = Number(decodeLittleEndian(await rpc('state_getStorage', [TIMESTAMP_KEY, result.hash])));
    return result;
  }
  async function runtime(height) {
    if (!versions.has(height)) {
      const [entry] = await hashes([height]);
      const version = await rpc('state_getRuntimeVersion', [entry.hash]);
      if (version.specName !== 'chainflip-node' || (!AUDITED_CHAINFLIP_RUNTIMES.has(version.specVersion) && !LEGACY_CHAINFLIP_RUNTIMES.has(version.specVersion))) {
        throw runtimeReview(`Chainflip runtime ${version.specVersion} needs issuance review`);
      }
      const reviewedCodeHash = CHAINFLIP_REVIEWED_CODE_HASHES[version.specVersion];
      if (reviewedCodeHash && await rpc('state_getStorageHash', ['0x3a636f6465', entry.hash]) !== reviewedCodeHash) {
        throw runtimeReview(`Chainflip runtime ${version.specVersion} code hash needs issuance review`);
      }
      versions.set(height, version.specVersion);
    }
    return versions.get(height);
  }
  let finalized;
  async function head() {
    if (!finalized) {
      const hash = await rpc('chain_getFinalizedHead');
      const header = await rpc('chain_getHeader', [hash]);
      finalized = await block(Number(BigInt(header.number)));
    }
    return finalized;
  }
  async function boundary(day) {
    if (boundaries[day]) {
      const cached = boundaries[day];
      if (cached.source === 'chainflip-explorer-boundary') {
        const current = await block(cached.height), previous = await block(cached.height - 1);
        if (current.hash !== cached.hash || !(previous.timestamp < dayTime(day) && current.timestamp >= dayTime(day))) {
          throw new Error(`Unverified Chainflip day boundary ${day}`);
        }
        boundaries[day] = current;
      }
      return boundaries[day];
    }
    const latest = await head();
    const target = dayTime(day);
    if (target > latest.timestamp) throw new Error(`Chainflip has not finalized ${day}`);
    let low = 1, high = latest.height;
    // Reuse verified daily boundaries during sequential backfills.
    for (const [knownDay, entry] of Object.entries(boundaries)) {
      if (knownDay < day) low = Math.max(low, entry.height);
      if (knownDay > day) high = Math.min(high, entry.height);
    }
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((await block(middle)).timestamp < target) low = middle + 1;
      else high = middle;
    }
    const result = await block(low);
    const previous = await block(low - 1);
    if (!(previous.timestamp < target && result.timestamp >= target)) throw new Error(`Unverified Chainflip day boundary ${day}`);
    boundaries[day] = result;
    return result;
  }
  async function upgrades(start, end, leftVersion, rightVersion) {
    if (leftVersion === rightVersion) return [];
    if (end - start === 1) return [end];
    const middle = Math.floor((start + end) / 2);
    const version = await runtime(middle);
    return [...await upgrades(start, middle, leftVersion, version), ...await upgrades(middle, end, version, rightVersion)];
  }
  async function issuance(day) {
    const start = await boundary(day), end = await boundary(nextDay(day));
    const firstVersion = await runtime(start.height - 1), lastVersion = await runtime(end.height - 1);
    const changes = await upgrades(start.height - 1, end.height - 1, firstVersion, lastVersion);
    const runtimes = [...new Set([firstVersion, lastVersion, ...changes.map((height) => versions.get(height))])];
    if (runtimes.some(version => FEE_REWARD_SWITCH_CHAINFLIP_RUNTIMES.has(version))) {
      const [{ hash }] = await hashes([end.height - 1]);
      const [activation] = await batch([['state_getStorage', [FEE_REWARDS_ACTIVATION_KEY, hash]]], { allowNull: true });
      const activationEpoch = activation === null ? FEE_REWARDS_INACTIVE_EPOCH : decodeLittleEndian(activation);
      const currentEpoch = decodeLittleEndian(await rpc('state_getStorage', [CURRENT_EPOCH_KEY, hash]));
      if (currentEpoch >= activationEpoch) {
        throw runtimeReview(`Chainflip fee-funded rewards are active from epoch ${activationEpoch}; minted emissions need accounting`);
      }
    }
    const heights = new Set([start.height]);
    const hasLegacy = LEGACY_CHAINFLIP_RUNTIMES.has(firstVersion);
    for (let height = Math.ceil(start.height / COMPOUNDING_BLOCKS) * COMPOUNDING_BLOCKS; height < end.height; height += COMPOUNDING_BLOCKS) {
      heights.add(height);
      // Before delegation, Emissions minted before Reputation compounded.
      if (hasLegacy && height + 1 < end.height) heights.add(height + 1);
    }
    for (const height of changes) {
      if (height >= start.height) heights.add(height);
      if (height + 1 < end.height) heights.add(height + 1);
    }
    const sorted = [...heights].sort((a, b) => a - b);
    const versionAtExecution = (height) => {
      const change = changes.findLast(point => point < height);
      return change === undefined ? firstVersion : versions.get(change);
    };
    const rateHeights = sorted.map(height => LEGACY_CHAINFLIP_RUNTIMES.has(versionAtExecution(height)) ? height - 1 : height);
    const missing = [...new Set(rateHeights)].filter((height) => !rates.has(height));
    const entries = await hashes(missing);
    const values = await batch(entries.map(({ hash }) => ['cf_authority_emission_per_block', [hash]]));
    missing.forEach((height, i) => rates.set(height, BigInt(values[i]).toString()));
    if (hasLegacy) {
      const backupHeights = [...new Set([...rateHeights, end.height - 1])].filter(height => LEGACY_CHAINFLIP_RUNTIMES.has(versionAtExecution(height + 1)));
      const backupBlocks = await hashes(backupHeights);
      const backupRates = await batch(backupBlocks.map(({ hash }) => ['cf_backup_emission_per_block', [hash]]));
      if (backupRates.some(amount => BigInt(amount) !== 0n)) throw runtimeReview('Nonzero legacy Chainflip backup rewards need event-level accounting');
    }
    const checkpoints = sorted.map((height, index) => ({ height, amount: rates.get(rateHeights[index]) }));
    return { day, atomic: sumIssuanceSegments(start.height, end.height, checkpoints), start, end,
      runtimes,
      checkpoints, method: hasLegacy ? 'historical-onchain-legacy-emission-segments-v1' : 'historical-onchain-emission-segments-v1' };
  }
  return { issuance, boundary, boundaries, head };
}
