import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deriveComparisonDay, parseNearEmissions, priceDays, buildComparisonPayload, collectComparison, emptyComparisonCache } from '../src/protocol-fee-comparison/collector.js';
import { CHAINFLIP_REVIEWED_CODE_HASHES, createChainflipReader, decodeLittleEndian, sumIssuanceSegments } from '../src/protocol-fee-comparison/chainflip.js';
import { handleProtocolFeeComparison } from '../src/handlers/protocol-fee-comparison.js';
import { comparisonRequest } from '../src/jobs/protocol-fee-comparison.js';
import { requestFromProviders } from '../../shared/provider-client.js';
import { readComparisonCache, saveComparisonCache } from '../../scripts/dev-protocol-fee-comparison.mjs';
import { FEE_WALLETS, nearEpochMint, nearWalletDays } from '../src/protocol-fee-comparison/near.js';

test('historical reward coverage gaps do not mislabel fresh current source data as delayed', () => {
  const cache = emptyComparisonCache();
  cache.days['2026-10-13'] = {
    earnings: { liquidityFees: '10000000000', blockRewards: '-1000000', runePriceUSD: '2' },
    wallets: { frontend_near: 1, other_near: 3, source: 'fastnear-transfers-v1' },
    nearRevenue: 100, nearPrice: 2, nearNetIssuanceAtomic: '200000000000000000000000000',
    nearNetIssuanceMethod: 'onchain-utc-net-supply-v1', chainflipRevenue: 30,
    flipPrice: .5, flipIssuance: { atomic: '20000000000000000000' }
  };
  const payload = buildComparisonPayload(cache, { now: Date.parse('2026-10-14T11:00:00Z'), startDay: '2026-10-01' });
  assert.equal(payload.throughDay, '2026-10-13');
  assert.equal(payload.thorchainRewardAccounting.complete, false);
  assert.equal(payload.stale, false, 'historical coverage is not source freshness');
  assert.equal(buildComparisonPayload(cache, { now: Date.parse('2026-10-15T11:00:00Z'), startDay: '2026-10-01' }).stale, true);
  assert.equal(buildComparisonPayload(cache, { now: Date.parse('2026-10-14T11:00:00Z'), startDay: '2026-10-01', errors: ['Provider unavailable'] }).stale, true);
});

test('NEAR deducts net issuance once, retains deflation and never substitutes old gross data', () => {
  const raw = { nearRevenue: 100, nearPrice: 2, nearIssuance: 200,
    wallets: { frontend_near: 1, other_near: 3 }, nearNetIssuanceMethod: 'onchain-utc-net-supply-v1' };
  assert.equal(deriveComparisonDay('2026-09-01', raw).near.netUsd, null);
  for (const [atomic, subsidy, net] of [
    ['150000000000000000000000000', 300, -200], ['-10000000000000000000000000', -20, 120], ['0', 0, 100]
  ]) {
    const row = deriveComparisonDay('2026-09-01', { ...raw, nearNetIssuanceAtomic: atomic }).near;
    assert.ok(Math.abs(row.subsidyUsd - subsidy) < 1e-9); assert.ok(Math.abs(row.netUsd - net) < 1e-9);
    assert.equal(row.incomeUsd, 100);
  }
  for (const atomic of ['', null, 'NaN', '1.2']) assert.equal(deriveComparisonDay('2026-09-01', { ...raw, nearNetIssuanceAtomic: atomic }).near.netUsd, null);
});

test('retained NEAR income includes its frontend exactly once; THORChain residuals are not Reserve emissions', () => {
  const row = deriveComparisonDay('2026-09-17', {
    earnings: { liquidityFees: '10000000000', blockRewards: '-1000000', runePriceUSD: '2' },
    wallets: { frontend_near: 1, other_near: 3 }, nearRevenue: 100, nearPrice: 2, nearIssuance: 999,
    nearNetIssuanceAtomic: '200000000000000000000000000', nearNetIssuanceMethod: 'onchain-utc-net-supply-v1',
    chainflipRevenue: 30, flipPrice: .5, flipIssuance: { atomic: '20000000000000000000' }
  });
  assert.equal(row.thorchain.netUsd, null);
  assert.equal(row.thorchain.grossIncomeUsd, 200);
  assert.deepEqual(row.near, { incomeUsd: 100, frontendIncomeUsd: 25, otherIncomeUsd: 75, subsidyUsd: 400, netUsd: -300 });
  assert.deepEqual(row.chainflip, { incomeUsd: 30, subsidyUsd: 10, netUsd: 20 });
  assert.equal(deriveComparisonDay('2026-09-17', { nearRevenue: 0 }).near.netUsd, null);
  assert.equal(deriveComparisonDay('2026-09-17', { chainflipRevenue: 30, flipPrice: .5 }).chainflip.netUsd, null);
});

test('NEAR frontend allocation handles zero receipts and refuses missing or inconsistent observations', () => {
  const raw = { nearRevenue: 100, nearPrice: 2,
    nearNetIssuanceAtomic: '200000000000000000000000000', nearNetIssuanceMethod: 'onchain-utc-net-supply-v1' };
  const derive = wallets => deriveComparisonDay('2026-09-17', { ...raw, wallets }).near;
  assert.equal(derive({ frontend_near: 4, other_near: 0 }).incomeUsd, 100);
  assert.equal(derive({ frontend_near: 4, other_near: 0 }).frontendIncomeUsd, 100);
  assert.equal(derive({ frontend_near: 0, other_near: 4 }).frontendIncomeUsd, 0);
  for (const wallets of [undefined, { frontend_near: 1 }, { frontend_near: -1, other_near: 3 }, { frontend_near: 0, other_near: 0 }]) {
    assert.equal(derive(wallets).incomeUsd, null);
    assert.equal(derive(wallets).frontendIncomeUsd, null);
  }
  const zero = deriveComparisonDay('2026-09-17', { ...raw, nearRevenue: 0, wallets: { frontend_near: 0, other_near: 0 } }).near;
  assert.deepEqual(zero, { incomeUsd: 0, frontendIncomeUsd: 0, otherIncomeUsd: 0, subsidyUsd: 400, netUsd: -400 });
});

test('NEAR server props are decoded as JSON without executing script and missing model fails closed', () => {
  const data = { emissionsDaily: [{ date: '2026-09-17', value: 123 }] };
  const html = `<script>self.__next_f.push(${JSON.stringify([1, `18:${JSON.stringify(data)}`])})</script>`;
  assert.deepEqual(parseNearEmissions(html), data.emissionsDaily);
  assert.throws(() => parseNearEmissions('<script>alert(1)</script>'), /unavailable/);
});

test('NEAR dashboard YTD issuance is differenced only from a continuous Jan 1 baseline', () => {
  const data = { emissionsDaily: [{ date: '2026-09-17', value: 123 }], absoluteRevEmissions: [
    { date: '2026-01-01', emissionsNear: 100 }, { date: '2026-01-02', emissionsNear: 215 },
    { date: '2026-01-04', emissionsNear: 420 }
  ] };
  assert.deepEqual(parseNearEmissions(JSON.stringify(data)), [
    { date: '2026-01-01', value: 100 }, { date: '2026-01-02', value: 115 }, ...data.emissionsDaily
  ]);
  data.absoluteRevEmissions.shift();
  assert.deepEqual(parseNearEmissions(JSON.stringify(data)), data.emissionsDaily);
});

test('prices use historical UTC midnight with bounded tolerance, no present-price fallback', () => {
  const timestamp = Date.parse('2026-09-17') / 1000;
  const payload = { coins: { 'coingecko:chainflip': { prices: [{ timestamp: timestamp + 100, price: .4 }, { timestamp: timestamp + 12 * 3600, price: 99 }] } } };
  assert.deepEqual(priceDays(payload), { 'coingecko:chainflip': { '2026-09-17': .4 } });
});

test('issuance arithmetic is exact beyond JS safe integers, inclusive start and exclusive end', () => {
  assert.equal(sumIssuanceSegments(100, 200, [{ height: 100, amount: '9007199254740993' }, { height: 150, amount: '0' }]), '450359962737049650');
  assert.equal(decodeLittleEndian('0x0100000000000000'), 1n);
  assert.throws(() => sumIssuanceSegments(100, 200, []), /Incomplete/);
});

// Flip.FeeRewardsActivationEpoch and Validator.CurrentEpoch on Chainflip mainnet.
const FEE_REWARDS_ACTIVATION_KEY = '0xeb20d33519ac778c3e52b5f3678a05c84ed00ccd7fce2be012d284c859cdad44';
const CURRENT_EPOCH_KEY = '0xb6f721401e7d28a603334d8815fea1682fab6b64c3edd8d1058aa85954ea5db9';
const littleEndian = (value, hexDigits) => '0x' + BigInt(value).toString(16).padStart(hexDigits, '0').match(/../g).reverse().join('');

function rpcFixture(specVersion = 20213, {
  codeHash, startDay = '2026-09-17', backupRate = '0x0', authorityRate = height => 100n + BigInt(Math.floor(height / 150)),
  feeRewardsActivationEpoch = null
} = {}) {
  const startTime = Date.parse(startDay);
  const calls = [];
  const runtimeAt = height => typeof specVersion === 'function' ? specVersion(height) : specVersion;
  const hash = (height) => `0x${height.toString(16).padStart(64, '0')}`;
  const request = async (_url, { body }) => body.map(({ id, method, params }) => {
    calls.push(method);
    const height = Number(BigInt(params.at(-1) || 0));
    let result;
    if (method === 'chain_getFinalizedHead') result = hash(16000);
    else if (method === 'chain_getHeader') result = { number: `0x${height.toString(16)}` };
    else if (method === 'chain_getBlockHash') result = hash(params[0]);
    else if (method === 'state_getStorage' && params[0] === FEE_REWARDS_ACTIVATION_KEY) result = feeRewardsActivationEpoch === null ? null : littleEndian(feeRewardsActivationEpoch, 8);
    else if (method === 'state_getStorage' && params[0] === CURRENT_EPOCH_KEY) result = littleEndian(497, 8);
    else if (method === 'state_getStorage') result = '0x' + BigInt(startTime + (height - 1000) * 6000).toString(16).padStart(16, '0').match(/../g).reverse().join('');
    else if (method === 'state_getRuntimeVersion') result = { specName: 'chainflip-node', specVersion: runtimeAt(height) };
    else if (method === 'state_getStorageHash') result = (typeof codeHash === 'function' ? codeHash(height) : codeHash) ?? CHAINFLIP_REVIEWED_CODE_HASHES[runtimeAt(height)] ?? '0xunreviewed';
    else if (method === 'cf_authority_emission_per_block') result = `0x${authorityRate(height).toString(16)}`;
    else if (method === 'cf_backup_emission_per_block') result = backupRate;
    else throw new Error(method);
    return { id, result };
  }).reverse(); // JSON-RPC batch responses need not preserve request order.
  return { request, calls };
}

test('archive reader finds exact UTC boundaries and sums every historical emission segment', async () => {
  const fixture = rpcFixture();
  const reader = createChainflipReader(fixture);
  const row = await reader.issuance('2026-09-17');
  let expected = 0n;
  for (let height = 1000; height < 15400; height++) expected += 100n + BigInt(Math.floor(height / 150));
  assert.equal(row.atomic, expected.toString());
  assert.equal(row.start.height, 1000); assert.equal(row.end.height, 15400);
  assert.ok(row.checkpoints.length > 90);
  assert.ok(!fixture.calls.includes('cf_flip_supply'), 'gross issuance is not a net-supply proxy');
});

test('unreviewed Chainflip runtime fails closed rather than assuming continued or zero issuance', async () => {
  for (const specVersion of [20217, 20220, 20300]) {
    const fixture = rpcFixture(specVersion);
    await assert.rejects(createChainflipReader(fixture).issuance('2026-09-17'), {
      code: 'CHAINFLIP_RUNTIME_REVIEW', message: /needs issuance review; no subsidy estimate substituted/
    });
    assert.ok(!fixture.calls.includes('cf_authority_emission_per_block'));
  }
});

test('October 30 Chainflip issuance accepts the observed 20221 code hash and verifies the full day', async () => {
  // Observed on the public archive on November 4 and admitted only after
  // source review plus deployed mint-event reconciliation (see knowledge/).
  const codeHash = '0x919738d09a31a59288cceadb76161280312bdcaea56c6cf9c9ed74f654bfa952';
  const fixture = rpcFixture(20221, { codeHash, startDay: '2026-10-30' });
  const row = await createChainflipReader(fixture).issuance('2026-10-30');
  let expected = 0n;
  for (let height = 1000; height < 15400; height++) expected += 100n + BigInt(Math.floor(height / 150));
  assert.equal(row.atomic, expected.toString());
  assert.equal(CHAINFLIP_REVIEWED_CODE_HASHES[20221], codeHash);
  assert.deepEqual(row.runtimes, [20221]);
  assert.equal(row.start.height, 1000);
  assert.equal(row.end.height, 15400);
  assert.ok(fixture.calls.includes('state_getStorageHash'));
});

test('October 15 Chainflip issuance accepts the observed 20219 code hash and verifies the full day', async () => {
  // Observed through state_getStorageHash(:code) at finalized block 15,314,071.
  const codeHash = '0x9643c0fc68dbecf366fb348422c66573c05eaf2e5019ee045ca154cd069ffb09';
  const fixture = rpcFixture(20219, { codeHash, startDay: '2026-10-15' });
  const row = await createChainflipReader(fixture).issuance('2026-10-15');
  let expected = 0n;
  for (let height = 1000; height < 15400; height++) expected += 100n + BigInt(Math.floor(height / 150));
  assert.equal(row.atomic, expected.toString());
  assert.equal(CHAINFLIP_REVIEWED_CODE_HASHES[20219], codeHash);
  assert.deepEqual(row.runtimes, [20219]);
  assert.equal(row.start.height, 1000);
  assert.equal(row.end.height, 15400);
  assert.equal(row.method, 'historical-onchain-emission-segments-v1');
  assert.ok(fixture.calls.includes('state_getStorageHash'));
  assert.ok(!fixture.calls.includes('cf_flip_supply'));
});

test('20219 issuance recovery advances the common chart cutoff without replacing other saved sources', async () => {
  const raw = {
    earnings: { liquidityFees: '10000000000', blockRewards: '0', runePriceUSD: '2' },
    wallets: { frontend_near: 1, other_near: 3, source: 'fastnear-transfers-v1' },
    nearRevenue: 100, nearPrice: 2, nearNetIssuanceAtomic: '200000000000000000000000000',
    nearNetIssuanceMethod: 'onchain-utc-net-supply-v1', chainflipRevenue: 30, flipPrice: .5
  };
  const cache = emptyComparisonCache();
  cache.days['2026-10-14'] = { ...structuredClone(raw), flipIssuance: { atomic: '1000000000000000000' } };
  cache.days['2026-10-15'] = structuredClone(raw);
  const options = { now: Date.parse('2026-10-16T11:00:00Z'), startDay: '2026-10-14' };
  assert.equal(buildComparisonPayload(cache, options).throughDay, '2026-10-14');
  cache.days['2026-10-15'].flipIssuance = await createChainflipReader(rpcFixture(20219, {
    startDay: '2026-10-15'
  })).issuance('2026-10-15');
  const payload = buildComparisonPayload(cache, options);
  assert.equal(payload.throughDay, '2026-10-15');
  assert.equal(payload.stale, false);
  assert.equal(payload.daily.at(-1).chainflip.netUsd,
    30 - Number(BigInt(cache.days['2026-10-15'].flipIssuance.atomic)) / 1e18 * .5);
  const { flipIssuance, ...preserved } = cache.days['2026-10-15'];
  assert.deepEqual(preserved, raw);
});

test('20219 deployed mint-event evidence reconciles the upgrade and compounding boundary exactly', async () => {
  const proof = JSON.parse(await readFile(new URL('../../knowledge/chainflip-runtime-20219-verification.json', import.meta.url), 'utf8'));
  assert.equal(proof.deployedCodeHash, CHAINFLIP_REVIEWED_CODE_HASHES[20219]);
  assert.equal(proof.upgradeHeight, 15257358);
  assert.equal(proof.compoundHeight, 15314100);
  assert.deepEqual(proof.observations.map(row => row.height), [15257357, 15257358, 15257359, 15314099, 15314100, 15314101]);
  for (const row of proof.observations) {
    assert.equal(row.codeHash, CHAINFLIP_REVIEWED_CODE_HASHES[row.postVersion]);
    assert.equal(row.mintedAmountsAtomic.length, row.mintedEventCount);
    const minted = row.mintedAmountsAtomic.reduce((sum, amount) => sum + BigInt(amount), 0n);
    assert.equal(minted.toString(), row.mintedAtomic);
    assert.equal(minted.toString(), row.authorityEmissionAtomic);
    assert.equal(row.backupEmissionAtomic, '0');
  }
  assert.equal(proof.observations[1].executionVersion, 20218);
  assert.equal(proof.observations[2].executionVersion, 20219);
  assert.notEqual(proof.observations[3].mintedAtomic, proof.observations[4].mintedAtomic);
  assert.equal(proof.observations[4].mintedAtomic, proof.observations[5].mintedAtomic);
});

test('20221 issuance recovery advances the common cutoff and preserves the other saved sources', async () => {
  const raw = {
    earnings: { liquidityFees: '10000000000', blockRewards: '0', runePriceUSD: '2' },
    wallets: { frontend_near: 1, other_near: 3, source: 'fastnear-transfers-v1' },
    nearRevenue: 100, nearPrice: 2, nearNetIssuanceAtomic: '200000000000000000000000000',
    nearNetIssuanceMethod: 'onchain-utc-net-supply-v1', chainflipRevenue: 30, flipPrice: .5
  };
  const cache = emptyComparisonCache();
  cache.days['2026-10-29'] = { ...structuredClone(raw), flipIssuance: { atomic: '1000000000000000000' } };
  cache.days['2026-10-30'] = structuredClone(raw);
  const options = { now: Date.parse('2026-10-31T11:00:00Z'), startDay: '2026-10-29' };
  assert.equal(buildComparisonPayload(cache, options).throughDay, '2026-10-29');
  cache.days['2026-10-30'].flipIssuance = await createChainflipReader(rpcFixture(
    height => height < 10099 ? 20219 : 20221, { startDay: '2026-10-30' }
  )).issuance('2026-10-30');
  const payload = buildComparisonPayload(cache, options);
  assert.equal(payload.throughDay, '2026-10-30');
  assert.equal(payload.stale, false);
  assert.equal(payload.daily.at(-1).chainflip.netUsd,
    30 - Number(BigInt(cache.days['2026-10-30'].flipIssuance.atomic)) / 1e18 * .5);
  const { flipIssuance, ...preserved } = cache.days['2026-10-30'];
  assert.deepEqual(preserved, raw);
  assert.deepEqual(flipIssuance.runtimes, [20219, 20221]);
  for (const height of [10099, 10100]) {
    assert.deepEqual(flipIssuance.checkpoints.find(point => point.height === height), {
      height, amount: (100n + BigInt(Math.floor(height / 150))).toString()
    });
  }
});

test('20221 deployed mint-event evidence reconciles the direct upgrade and compounding boundary exactly', async () => {
  const proof = JSON.parse(await readFile(new URL('../../knowledge/chainflip-runtime-20221-verification.json', import.meta.url), 'utf8'));
  assert.equal(proof.deployedCodeHash, CHAINFLIP_REVIEWED_CODE_HASHES[20221]);
  assert.equal(proof.upgradeHeight, 15477430);
  assert.equal(proof.compoundHeight, 15541050);
  assert.deepEqual(proof.observations.map(row => row.height), [15477429, 15477430, 15477431, 15541049, 15541050, 15541051]);
  assert.deepEqual(proof.observations.map(row => row.mintedAtomic), [
    '653454343971088111', '653454343971088111', '653454343971088111',
    '649728671557123997', '649729392309117646', '649729392309117646'
  ]);
  for (const row of proof.observations) {
    assert.equal(row.codeHash, CHAINFLIP_REVIEWED_CODE_HASHES[row.postVersion]);
    assert.equal(row.mintedAmountsAtomic.length, row.mintedEventCount);
    const minted = row.mintedAmountsAtomic.reduce((sum, amount) => sum + BigInt(amount), 0n);
    assert.equal(minted.toString(), row.mintedAtomic);
    assert.equal(minted.toString(), row.authorityEmissionAtomic);
    assert.equal(row.backupEmissionAtomic, '0');
  }
  assert.equal(proof.observations[1].executionVersion, 20219);
  assert.equal(proof.observations[1].postVersion, 20221);
  assert.equal(proof.observations[2].executionVersion, 20221);
});

test('runtimes 20307, 20310 and 20311 are refused once fee-funded rewards replace minted emissions', async () => {
  // From 20307 a governance-set epoch switches validator rewards from newly
  // minted FLIP to collected fees; the stored emission rate then mints nothing.
  for (const specVersion of [20307, 20310, 20311]) {
    for (const feeRewardsActivationEpoch of [497, 400]) {
      const fixture = rpcFixture(specVersion, { feeRewardsActivationEpoch });
      await assert.rejects(createChainflipReader(fixture).issuance('2026-09-17'), {
        code: 'CHAINFLIP_RUNTIME_REVIEW', message: /fee-funded rewards/
      });
    }
    // A later epoch, or no stored value (the pallet default), still mints.
    for (const feeRewardsActivationEpoch of [498, 4294967295, null]) {
      const row = await createChainflipReader(rpcFixture(specVersion, { feeRewardsActivationEpoch })).issuance('2026-09-17');
      assert.deepEqual(row.runtimes, [specVersion]);
    }
  }
  // Earlier runtimes have no such switch and are not asked for it.
  const earlier = rpcFixture(20222, { feeRewardsActivationEpoch: 400 });
  assert.deepEqual((await createChainflipReader(earlier).issuance('2026-09-17')).runtimes, [20222]);
});

test('20222 and 20307 deployed mint events equal the emission rate across both upgrades', async () => {
  const proof = JSON.parse(await readFile(new URL('../../knowledge/chainflip-runtime-20307-verification.json', import.meta.url), 'utf8'));
  assert.equal(proof.deployedCodeHashes[20222], CHAINFLIP_REVIEWED_CODE_HASHES[20222]);
  assert.equal(proof.deployedCodeHashes[20307], CHAINFLIP_REVIEWED_CODE_HASHES[20307]);
  assert.deepEqual(proof.upgradeHeights, { 20222: 15619322, 20307: 15632240 });
  assert.equal(proof.observations.length, 15);
  for (const row of proof.observations) {
    assert.equal(row.codeHash, CHAINFLIP_REVIEWED_CODE_HASHES[row.postVersion]);
    assert.equal(row.mintedAmountsAtomic.length, row.mintedEventCount);
    const minted = row.mintedAmountsAtomic.reduce((sum, amount) => sum + BigInt(amount), 0n);
    assert.equal(minted.toString(), row.mintedAtomic);
    assert.equal(minted.toString(), row.authorityEmissionAtomic);
    assert.equal(row.feeRewardsActivationEpoch, null);
  }
  const at = height => proof.observations.find(row => row.height === height);
  assert.deepEqual([at(15619322).executionVersion, at(15619322).postVersion], [20221, 20222]);
  assert.deepEqual([at(15632240).executionVersion, at(15632240).postVersion], [20222, 20307]);
  assert.equal(at(15632241).executionVersion, 20307);
});

test('20310 deployed mint events equal the emission rate across the upgrade and compounding boundary', async () => {
  const proof = JSON.parse(await readFile(new URL('../../knowledge/chainflip-runtime-20310-verification.json', import.meta.url), 'utf8'));
  assert.equal(proof.deployedCodeHashes[20307], CHAINFLIP_REVIEWED_CODE_HASHES[20307]);
  assert.equal(proof.deployedCodeHashes[20310], CHAINFLIP_REVIEWED_CODE_HASHES[20310]);
  assert.deepEqual(proof.upgradeHeights, { 20310: 16123699 });
  assert.equal(proof.observations.length, 8);
  for (const row of proof.observations) {
    assert.equal(row.codeHash, CHAINFLIP_REVIEWED_CODE_HASHES[row.postVersion]);
    assert.equal(row.mintedAmountsAtomic.length, row.mintedEventCount);
    const minted = row.mintedAmountsAtomic.reduce((sum, amount) => sum + BigInt(amount), 0n);
    assert.equal(minted.toString(), row.mintedAtomic);
    assert.equal(minted.toString(), row.authorityEmissionAtomic);
    assert.equal(row.backupEmissionAtomic, '0');
    assert.equal(row.feeRewardsActivationEpoch, null);
  }
  const at = height => proof.observations.find(row => row.height === height);
  assert.deepEqual([at(16123699).executionVersion, at(16123699).postVersion], [20307, 20310]);
  assert.equal(at(16123700).executionVersion, 20310);
  assert.notEqual(at(16123800).authorityEmissionAtomic, at(16123799).authorityEmissionAtomic);
});

test('20311 deployed mint events equal the emission rate across the upgrade and compounding boundary', async () => {
  const proof = JSON.parse(await readFile(new URL('../../knowledge/chainflip-runtime-20311-verification.json', import.meta.url), 'utf8'));
  assert.equal(proof.deployedCodeHashes[20310], CHAINFLIP_REVIEWED_CODE_HASHES[20310]);
  assert.equal(proof.deployedCodeHashes[20311], CHAINFLIP_REVIEWED_CODE_HASHES[20311]);
  assert.deepEqual(proof.upgradeHeights, { 20311: 16166468 });
  assert.equal(proof.observations.length, 8);
  for (const row of proof.observations) {
    assert.equal(row.codeHash, CHAINFLIP_REVIEWED_CODE_HASHES[row.postVersion]);
    assert.equal(row.mintedAmountsAtomic.length, row.mintedEventCount);
    const minted = row.mintedAmountsAtomic.reduce((sum, amount) => sum + BigInt(amount), 0n);
    assert.equal(minted.toString(), row.mintedAtomic);
    assert.equal(minted.toString(), row.authorityEmissionAtomic);
    assert.equal(row.backupEmissionAtomic, '0');
    assert.equal(row.feeRewardsActivationEpoch, null);
  }
  const at = height => proof.observations.find(row => row.height === height);
  assert.deepEqual([at(16166468).executionVersion, at(16166468).postVersion], [20310, 20311]);
  assert.equal(at(16166469).executionVersion, 20311);
  assert.notEqual(at(16166550).authorityEmissionAtomic, at(16166549).authorityEmissionAtomic);
});

for (const specVersion of [20215, 20216, 20218, 20219, 20221, 20222, 20307, 20310, 20311]) {
  test(`post-September-29 Chainflip runtime ${specVersion} collects exact daily issuance`, async () => {
    assert.match(CHAINFLIP_REVIEWED_CODE_HASHES[specVersion], /^0x[0-9a-f]{64}$/);
    const fixture = rpcFixture(specVersion);
    const row = await createChainflipReader(fixture).issuance('2026-09-17');
    let expected = 0n;
    for (let height = 1000; height < 15400; height++) expected += 100n + BigInt(Math.floor(height / 150));
    assert.equal(row.atomic, expected.toString());
    assert.deepEqual(row.runtimes, [specVersion]);
    assert.ok(fixture.calls.includes('state_getStorageHash'));
  });

  test(`post-September-29 Chainflip runtime ${specVersion} rejects a different deployed WASM hash`, async () => {
    const fixture = rpcFixture(specVersion, { codeHash: CHAINFLIP_REVIEWED_CODE_HASHES[20210] });
    await assert.rejects(createChainflipReader(fixture).issuance('2026-09-17'), {
      code: 'CHAINFLIP_RUNTIME_REVIEW', message: new RegExp(`runtime ${specVersion} code hash needs issuance review; no subsidy estimate substituted`)
    });
    assert.ok(!fixture.calls.includes('cf_authority_emission_per_block'));
  });
}

test('reviewed Chainflip runtime upgrades preserve exact emission segments within a UTC day', async () => {
  const runtimeAt = height => height < 4099 ? 20214 : height < 8199 ? 20215 : height < 12199 ? 20216 : height < 14199 ? 20218 : 20219;
  const authorityRate = height => 100n + BigInt(Math.floor(height / 150)) + BigInt(runtimeAt(height)) * 1000n;
  const fixture = rpcFixture(runtimeAt, { authorityRate });
  const row = await createChainflipReader(fixture).issuance('2026-09-17');
  let expected = 0n;
  for (let height = 1000; height < 15400; height++) expected += authorityRate(height);
  assert.equal(row.atomic, expected.toString());
  assert.deepEqual([...row.runtimes].sort(), [20214, 20215, 20216, 20218, 20219]);
  for (const height of [4099, 4100, 8199, 8200, 12199, 12200, 14199, 14200]) {
    assert.deepEqual(row.checkpoints.find(point => point.height === height), { height, amount: authorityRate(height).toString() });
  }
  assert.equal(row.method, 'historical-onchain-emission-segments-v1');
  assert.ok(!fixture.calls.includes('cf_flip_supply'), 'gross issuance is not a net-supply proxy');
});

test('an unreviewed code hash on an intermediate Chainflip upgrade fails the whole day closed', async () => {
  const runtimeAt = height => height < 4099 ? 20215 : height < 12199 ? 20216 : 20218;
  const fixture = rpcFixture(runtimeAt, {
    codeHash: height => runtimeAt(height) === 20216 ? '0xunknown' : CHAINFLIP_REVIEWED_CODE_HASHES[runtimeAt(height)]
  });
  await assert.rejects(createChainflipReader(fixture).issuance('2026-09-17'), {
    code: 'CHAINFLIP_RUNTIME_REVIEW', message: /runtime 20216 code hash needs issuance review; no subsidy estimate substituted/
  });
  assert.ok(!fixture.calls.includes('cf_authority_emission_per_block'));
});

test('legacy Chainflip pays the preceding block rate and refuses nonzero unaccounted backup emissions', async () => {
  const row = await createChainflipReader(rpcFixture(11006)).issuance('2026-09-17');
  let expected = 0n;
  for (let height = 1000; height < 15400; height++) expected += 100n + BigInt(Math.floor((height - 1) / 150));
  assert.equal(row.atomic, expected.toString());
  assert.equal(row.method, 'historical-onchain-legacy-emission-segments-v1');
  await assert.rejects(createChainflipReader(rpcFixture(11006, { backupRate: '0x1' })).issuance('2026-09-17'), /backup rewards/);
});

test('indexed Chainflip date boundaries are verified against the archive before reuse', async () => {
  const boundaries = { '2026-09-17': { height: 1001, hash: 'bad', source: 'chainflip-explorer-boundary' } };
  await assert.rejects(createChainflipReader({ ...rpcFixture(), boundaries }).boundary('2026-09-17'), /Unverified/);
});

test('untagged 20210 is accepted only with the reviewed deployed WASM hash', async () => {
  const result = await createChainflipReader(rpcFixture(20210)).issuance('2026-09-17');
  assert.deepEqual(result.runtimes, [20210]);
  await assert.rejects(createChainflipReader(rpcFixture(20210, { codeHash: '0xunknown' })).issuance('2026-09-17'),
    { code: 'CHAINFLIP_RUNTIME_REVIEW' });
});

test('backfill checkpoints survive failures and unreviewed days do not starve later reviewed days', async () => {
  const cache = emptyComparisonCache(), seen = [], saved = [];
  const reader = { boundaries: {}, issuance: async (day) => {
    seen.push(day);
    if (day === '2026-08-01') throw Object.assign(new Error('Unreviewed version'), { code: 'CHAINFLIP_RUNTIME_REVIEW' });
    return { atomic: '12', start: { height: 1 }, end: { height: 3 } };
  } };
  const run = () => collectComparison({ cache, now: Date.parse('2026-08-04'), startDay: '2026-08-01',
    request: async () => { throw new Error('offline'); }, chainflipReader: reader,
    save: async (current) => { saved.push(structuredClone(current)); } });
  await run();
  assert.ok(!cache.days['2026-08-01']);
  assert.equal(cache.days['2026-08-03'].flipIssuance.atomic, '12');
  assert.ok(saved.some((row) => row.days['2026-08-03']?.flipIssuance && !row.days['2026-08-02']), 'current days are acquired before older history');
  seen.length = 0;
  await run();
  assert.deepEqual(seen, ['2026-08-01']);
});

test('empty, failed or stale acquisition does not fabricate monthly results', async () => {
  const cache = emptyComparisonCache();
  let saves = 0;
  const { payload } = await collectComparison({ cache, now: Date.parse('2026-08-02'), maxFlipDays: 0,
    request: async () => { throw new Error('offline'); }, save: async () => { saves++; } });
  assert.deepEqual(payload.months, []);
  assert.equal(payload.stale, true);
  assert.ok(payload.errors.length >= 5);
  assert.ok(saves > 0);
  assert.deepEqual(buildComparisonPayload(cache, { now: Date.parse('2026-08-02') }).months, []);
});

test('collector aligns independently refreshed daily sources and preserves verified data through an outage', async () => {
  const cache = emptyComparisonCache();
  const start = Date.parse('2026-08-01') / 1000;
  const days = ['2026-08-01', '2026-08-02'];
  for (const day of days) cache.days[day] = { rewardAccounting: {
    from: Date.parse(day) / 1000, through: Date.parse(day) / 1000 + 86400,
    complete: true, method: 'before-first-finalized-revshare-payout', revshareE8: '0',
    reserveEmissionsE8: '100000000', emissionsMethod: 'historical-reserve-formula-v1', emissionsComplete: true
  } };
  let walletParameters;
  const request = async (url) => {
    if (url.endsWith('/health')) return { lastAggregated: { timestamp: start + 2 * 86400 } };
    if (url.includes('/history/earnings')) return { intervals: days.map((_, i) => ({
      startTime: start + i * 86400, endTime: start + (i + 1) * 86400,
      liquidityFees: '10000000000', blockRewards: '100000000', runePriceUSD: '2'
    })) };
    if (url.includes('/summary/fees/')) return { totalDataChart: [[start, 100], [start + 86400, 100]] };
    if (url === 'https://revenue.near.org/') return JSON.stringify({ emissionsDaily: days.map((date) => ({ date, value: 200 })) });
    if (url.includes('coins.llama.fi/')) return { coins: Object.fromEntries(['near', 'chainflip'].map((coin) => [
      `coingecko:${coin}`, { prices: days.map((_, i) => ({ timestamp: start + i * 86400, price: 1 })) }
    ])) };
    throw new Error(`Unexpected URL ${url}`);
  };
  const result = await collectComparison({ cache, now: Date.parse('2026-08-03'), startDay: '2026-08-01', request,
    nearNetSupplyReader: async () => days.map(day => ({ day, nearNetIssuanceAtomic: '200000000000000000000000000', nearNetIssuanceMethod: 'onchain-utc-net-supply-v1' })),
    walletQuery: async (id, parameters) => {
      assert.equal(id, '8767542'); walletParameters = parameters;
      return { rows: days.map((day) => ({ day, frontend_near: 1, other_near: 3 })), executionId: 'verified-fixture' };
    }, chainflipReader: { boundaries: {}, issuance: async () => ({ atomic: '10000000000000000000', start: { height: 1 }, end: { height: 3 } }) } });
  assert.deepEqual(walletParameters, { start_date: '2026-08-01', end_date: '2026-08-03' });
  assert.equal(result.payload.stale, false);
  assert.equal(result.payload.throughDay, '2026-08-02');
  const points = result.payload.months[0].protocols;
  assert.equal(points.thorchain.netUsd, 396);
  assert.equal(points.near.netUsd, -200);
  assert.equal(points.near.frontendIncomeUsd, 50);
  assert.equal(points.near.otherIncomeUsd, 150);
  assert.equal(result.payload.methodology, 'retained-swap-income-less-network-subsidy-v4');
  assert.equal(points.chainflip.netUsd, 180);
  const failed = await collectComparison({ cache, now: Date.parse('2026-08-03'), startDay: '2026-08-01', request: async () => { throw new Error('offline'); } });
  assert.equal(failed.payload.stale, true);
  assert.deepEqual(failed.payload.months, result.payload.months);
});

test('public NEAR transfers page completely and exclude internal transfers, contract-call deposits and unrelated assets', async () => {
  const make = (extra = {}) => ({ account_id: FEE_WALLETS[0], amount: '1000000000000000000000000',
    asset_id: 'native:near', transfer_type: 'NativeTransfer', block_timestamp: String(BigInt(Date.parse('2026-08-01')) * 1000000n),
    receipt_id: 'receipt', transfer_index: 0, other_account_id: 'intents.near', ...extra });
  const calls = [];
  const rows = await nearWalletDays(async (_url, { body }) => {
    calls.push(body);
    if (body.account_id !== FEE_WALLETS[0]) return { transfers: [], resume_token: null };
    if (body.resume_token) return { transfers: [make({ receipt_id: 'wrap', asset_id: 'nep141:wrap.near' })], resume_token: null };
    return { transfers: [make(), make({ transfer_type: 'AttachedDeposit' }), make({ other_account_id: FEE_WALLETS[2] }),
      make({ asset_id: 'nep141:usdt.near' }), make({ amount: '-100' })], resume_token: 'page-2' };
  }, '2026-08-01', '2026-08-03');
  assert.equal(rows[0].frontend_near, 2);
  assert.equal(rows[0].other_near, 0);
  assert.equal(rows[1].frontend_near, 0, 'explicit zero only after every wallet has completed pagination');
  assert.equal(calls.length, 4);
  assert.deepEqual({ ...calls[1], resume_token: undefined }, { ...calls[0], resume_token: undefined });
  await assert.rejects(nearWalletDays(async () => ({ transfers: [], resume_token: 'loop' }), '2026-08-01', '2026-08-02'), /did not advance/);
  await assert.rejects(nearWalletDays(async () => ({ transfers: [] }), '2026-08-01', '2026-08-02'), /Incomplete/);
});

test('NEAR gross epoch mint adds only newly included chunk burns, without relying on an annual inflation rate', () => {
  const previous = { header: { height: 99, hash: 'previous', epoch_id: 'old', total_supply: '100000000000000000000000000000' } };
  const block = { header: { height: 101, hash: 'first', prev_height: 99, prev_hash: 'previous', epoch_id: 'new',
    latest_protocol_version: 86, total_supply: '100000000000000000000000001500', timestamp_nanosec: '1789603200000000000' },
    chunks: [{ height_included: 101, balance_burnt: '500' }, { height_included: 99, balance_burnt: '9000' }] };
  assert.equal(nearEpochMint(block, previous).atomic, '2000');
  assert.equal(nearEpochMint(block, previous).burnedAtomic, '500');
  assert.throws(() => nearEpochMint({ ...block, header: { ...block.header, latest_protocol_version: 87 } }, previous), /Unverified/);
  assert.throws(() => nearEpochMint({ ...block, header: { ...block.header, epoch_id: 'old' } }, previous), /Unverified/);
});

test('public GET is provider-free and ages cached snapshots', async () => {
  const cold = await handleProtocolFeeComparison({}, null, { getReadModel: async () => null });
  assert.equal(cold.status, 503);
  const result = await handleProtocolFeeComparison({}, null, { now: () => Date.parse('2026-09-20'),
    getReadModel: async () => ({ payload: { months: [{ protocols: { thorchain: { netUsd: 1 } } }], throughDay: '2026-09-17', stale: false }, stale: false }) });
  assert.equal(result.body.stale, true);
  assert.match(result.headers['Cache-Control'], /max-age=60/);
  const source = await readFile(new URL('../src/handlers/protocol-fee-comparison.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /fetch\(|collector|requestFromProviders/);
});

test('source transport is bounded, allowlisted and uses the existing provider lifecycle', async () => {
  let request;
  const fetchSource = comparisonRequest({}, { transport: async (args) => { request = args; } });
  await fetchSource('https://mainnet-archive.chainflip.io', { method: 'POST', body: [{ id: 1 }] });
  assert.equal(request.timeoutMs, 45000); assert.equal(request.request.method, 'POST');
  assert.equal(typeof request.beforeRequest, 'function');
  assert.throws(() => fetchSource('https://example.com/private'), /not allowlisted/);
});

test('expected public HTML is opt-in while API HTML and marked challenges remain rejected', async () => {
  const options = { bases: ['https://revenue.near.org'], responseType: 'text',
    fetchImpl: async () => new Response('<html>public dashboard</html>', { headers: { 'content-type': 'text/html' } }) };
  await assert.rejects(requestFromProviders(options), /Challenge/);
  assert.match(await requestFromProviders({ ...options, allowHtml: true }), /public dashboard/);
  await assert.rejects(requestFromProviders({ ...options, allowHtml: true, fetchImpl: async () => new Response('challenge', {
    headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }) }), /Challenge/);
});

test('development acquisition checkpoints preserve the last published snapshot', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'protocol-comparison-test-'));
  const file = path.join(directory, 'state.json');
  try {
    const cache = emptyComparisonCache();
    assert.equal((await readComparisonCache(file)).payload, null);
    await saveComparisonCache(cache, { throughDay: '2026-09-17' }, file);
    cache.days['2026-09-18'] = { nearRevenue: 123 };
    await saveComparisonCache(cache, undefined, file);
    const current = await readComparisonCache(file);
    assert.equal(current.payload.throughDay, '2026-09-17');
    assert.equal(current.cache.days['2026-09-18'].nearRevenue, 123);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
