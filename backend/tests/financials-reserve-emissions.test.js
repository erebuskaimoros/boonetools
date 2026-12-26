import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { BinaryWriter } from 'cosmjs-types/binary.js';
import { QueryBalanceResponse } from 'cosmjs-types/cosmos/bank/v1beta1/query.js';
import {
  FINANCIAL_RESERVE_ADDRESS, calculateFinancialReserveEmissionE8,
  fetchFinancialReserveAnchor, parseFinancialReserveObservation,
  replayFinancialReserveEmissions, replayFinancialReserveEmissionsForward
} from '../src/shared/financials-reserve-emissions.js';

const height = 28204118;
const event = (type, attributes) => ({ type, attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: String(value) })) });
const received = (amount) => event('coin_received', { receiver: FINANCIAL_RESERVE_ADDRESS, amount: `${amount}rune` });
const spent = (amount) => event('coin_spent', { spender: FINANCIAL_RESERVE_ADDRESS, amount: `${amount}rune` });
const allocations = { bond_reward: '146041506', dev_fund_reward: '14116495', income_burn: '2823299',
  tcy_stake_reward: '28232991', marketing_fund_reward: '14116495', pol_reserve_reward: '56465981',
  'BSC.USDT-0X55D398326F99059FF775485246999027B3197955': '557731', 'ETH.ETH': '10200461',
  'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T': '9774948' };

// Compact amounts verified from Liquify block 28204118 and height-verified
// historical Bank Balance/Version/MimirValues ABCI on 2026-10-13.
function blockPayload() {
  return { result: { height: String(height), txs_results: [{ code: 0, events: [received('10000000')] }],
    finalize_block_events: [received('282472710'), spent('147625'), event('rev_share', { payout: '147625' }),
      ...Object.values(allocations).map(spent), event('rewards', { ...allocations, mode: 'EndBlock' }),
      spent('2064617340'), received('2064617340')] } };
}
const anchor = { height, reserveBalanceE8: '2534440071363139', version: '3.20.3',
  emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000' };

test('compact Reserve observation includes transaction and finalized bank movements once', () => {
  const point = parseFinancialReserveObservation(blockPayload(), height);
  assert.deepEqual(point, { schemaVersion: 1, height, reserveDeltaE8: '9995178', afterRewardsDeltaE8: '0',
    rewardTransfersE8: '282329907', rewardEventCount: 1, configChanges: [] });
  const payload = blockPayload();
  payload.result.finalize_block_events.push(spent('7'));
  assert.equal(parseFinancialReserveObservation(payload, height).afterRewardsDeltaE8, '-7');
});

test('finalized ante fees remain Reserve receipts when a transaction message fails', () => {
  // Observed at block 28232330: a code-99 transaction retains its committed
  // 2,000,000 e8 Reserve fee; the failed message does not refund the ante fee.
  const payload = blockPayload();
  payload.result.txs_results = [{ code: 6, events: [] },
    { code: 99, events: [received('2000000')] }];
  assert.equal(parseFinancialReserveObservation(payload, height).reserveDeltaE8, '1995178');
});

test('failed-transaction fee replay reconciles independently verified historical bank balances', () => {
  // Liquify height-verified ABCI snapshots for 28232330 and 28232329 on
  // 2026-10-13. Condense unrelated successful events, retaining the exact
  // Reserve delta and event-time rewards boundary from block_results.
  const fixtureHeight = 28232330;
  const payout = { bond_reward: '65865109', dev_fund_reward: '6276010', income_burn: '1255202',
    tcy_stake_reward: '12552020', marketing_fund_reward: '6276010', pol_reserve_reward: '25104040',
    'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913': '14822',
    'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D': '13279',
    'BSC.USDT-0X55D398326F99059FF775485246999027B3197955': '3763', 'ETH.ETH': '2711539',
    'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48': '1384702', 'TRON.TRX': '4063704' };
  const payload = { result: { height: String(fixtureHeight), txs_results: [
    { code: 6, events: [] }, { code: 99, events: [received('2000000')] },
    { code: 0, events: [received('4000000')] }
  ], finalize_block_events: [received('163422077'), ...Object.values(payout).map(spent),
    event('rewards', { ...payout, mode: 'EndBlock' }), spent('49821002')] } };
  const point = parseFinancialReserveObservation(payload, fixtureHeight);
  assert.equal(point.reserveDeltaE8, '-5919125');
  assert.equal(point.afterRewardsDeltaE8, '-49821002');
  const result = replayFinancialReserveEmissions([point], {
    ...anchor, height: fixtureHeight, reserveBalanceE8: '2534953042560596'
  });
  assert.equal(result.previousReserveBalanceE8, '2534953048479721');
  assert.equal(result.blocks[0].reserveEmissionsE8, '4823');
});

test('failed transaction event acceptance retains amount and result-code validation', () => {
  for (const transaction of [
    { code: -1, events: [received('2000000')] },
    { code: 'bad', events: [received('2000000')] },
    { code: 99, events: [event('coin_received', { receiver: FINANCIAL_RESERVE_ADDRESS, amount: 'bad' })] }
  ]) {
    const payload = blockPayload(); payload.result.txs_results = [transaction];
    assert.throws(() => parseFinancialReserveObservation(payload, height));
  }
});

test('capturing EndBlock alone is incomplete, never a full-block balance replay', () => {
  const payload = blockPayload();
  delete payload.result.txs_results;
  assert.equal(parseFinancialReserveObservation(payload, height), null);
  assert.equal(parseFinancialReserveObservation({ result: { height, end_block_events: [] } }, height), null);
});

test('parser handles NewBlock envelopes and base64 attributes without double counting tx results', () => {
  const payload = blockPayload().result;
  const base64Event = (entry) => ({ ...entry, attributes: entry.attributes.map(({ key, value }) => ({
    key: Buffer.from(key).toString('base64'), value: Buffer.from(value).toString('base64') })) });
  const envelope = { block: { header: { height: String(height) } }, result_finalize_block: {
    events: payload.finalize_block_events.map(base64Event), tx_results: payload.txs_results.map(row => ({ ...row, events: row.events.map(base64Event) })) } };
  assert.deepEqual(parseFinancialReserveObservation(envelope, height), parseFinancialReserveObservation({ result: payload }, height));
});

test('malformed reserve amounts, negative rewards, duplicate attributes and wrong heights fail closed', () => {
  assert.throws(() => parseFinancialReserveObservation(blockPayload(), height + 1), /height/);
  for (const bad of [event('coin_spent', { spender: FINANCIAL_RESERVE_ADDRESS, amount: 'bad' }),
    event('rewards', { bond_reward: '-1' }), event('rewards', { mystery_reward: '1' })]) {
    const payload = blockPayload(); payload.result.finalize_block_events.push(bad);
    assert.throws(() => parseFinancialReserveObservation(payload, height));
  }
  const payload = blockPayload(); payload.result.finalize_block_events[0].attributes.push({ key: 'amount', value: '1rune' });
  assert.throws(() => parseFinancialReserveObservation(payload, height), /Duplicate/);
});

test('exact replay matches known emission and independently verified previous closing Reserve', () => {
  const result = replayFinancialReserveEmissions([parseFinancialReserveObservation(blockPayload(), height)], anchor);
  assert.deepEqual(result, { blocks: [{ height, reserveEmissionsE8: '4822', reserveBeforeRewardsE8: '2534440353693046' }],
    previousHeight: height - 1, previousReserveBalanceE8: '2534440061367961', method: 'historical-reserve-formula-v1' });
});

test('replay uses reward-event position, not closing Reserve when later transfers exist', () => {
  const payload = blockPayload(); payload.result.finalize_block_events.push(spent('1000000000000'));
  const result = replayFinancialReserveEmissions([parseFinancialReserveObservation(payload, height)], {
    ...anchor, reserveBalanceE8: (BigInt(anchor.reserveBalanceE8) - 1000000000000n).toString()
  });
  assert.equal(result.blocks[0].reserveEmissionsE8, '4822');
  assert.equal(result.previousReserveBalanceE8, '2534440061367961');
});

test('formula reproduces SDK half-to-even rounding, Reserve cap override, and exact large balances', () => {
  const params = { ...anchor, blocksPerYear: '5256000', emissionCurve: '2' };
  assert.equal(calculateFinancialReserveEmissionE8('5256000', params), '0');
  assert.equal(calculateFinancialReserveEmissionE8('15768000', params), '2');
  assert.equal(calculateFinancialReserveEmissionE8('26280000', params), '2');
  assert.equal(calculateFinancialReserveEmissionE8('31536001', { ...params, reserveMaxCapE8: '31536000' }), '1');
  assert.equal(calculateFinancialReserveEmissionE8('9007199254740993', anchor), '17137');
});

test('replay rejects gaps, unsupported versions/configurations, missing rewards and invalid balance anchors', () => {
  const point = parseFinancialReserveObservation(blockPayload(), height);
  for (const bad of [{ ...anchor, height: height + 1 }, { ...anchor, version: '3.23.0' },
    { ...anchor, reserveBalanceE8: '-1' }, { ...anchor, emissionCurve: '0' }, { ...anchor, blocksPerYear: '1' }]) {
    assert.throws(() => replayFinancialReserveEmissions([point], bad));
  }
  assert.throws(() => replayFinancialReserveEmissions([point, { ...point, height: height - 2 }], anchor), /contiguous/);
  assert.throws(() => replayFinancialReserveEmissions([{ ...point, rewardEventCount: 0 }], anchor), /rewards/);
  assert.throws(() => replayFinancialReserveEmissions([{ ...point, reserveDeltaE8: '9999999999999999999' }], anchor), /balance/);
});

test('relevant Mimir and version changes require another explicit anchor rather than guessing historical configuration', () => {
  for (const change of [event('set_mimir', { key: 'EmissionCurve', value: '200000' }), event('version', { version: '3.20.3' })]) {
    const payload = blockPayload(); payload.result.finalize_block_events.push(change);
    const observation = parseFinancialReserveObservation(payload, height);
    assert.equal(observation.configChanges.length, 1);
    assert.throws(() => replayFinancialReserveEmissions([observation], anchor), /configuration/);
  }
});

// Compact observations for the 3.20.3 -> 3.21.0 upgrade (block 28366100 carries
// the version event and the upgrade's Reserve migration transfers). Balances are
// Liquify height-verified Bank Balance ABCI at 28366101 and 28366098 on 2026-10-26.
const upgradeHeight = 28366100;
const upgradeObservations = [
  { schemaVersion: 1, height: 28366101, reserveDeltaE8: '25995328', afterRewardsDeltaE8: '0',
    rewardTransfersE8: '386376606', rewardEventCount: 1, configChanges: [] },
  { schemaVersion: 1, height: upgradeHeight, reserveDeltaE8: '-79694928482546', afterRewardsDeltaE8: '0',
    rewardTransfersE8: '3841376895', rewardEventCount: 1, configChanges: [{ type: 'version', version: '3.21.0' }] },
  { schemaVersion: 1, height: 28366099, reserveDeltaE8: '1995175', afterRewardsDeltaE8: '0',
    rewardTransfersE8: '5086087', rewardEventCount: 1, configChanges: [] }
];
const upgradeAnchor = { height: 28366101, reserveBalanceE8: '2456239632252315', version: '3.21.0',
  emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000' };

test('THORNode 3.21.0 keeps the reviewed v3.20.3 Reserve emission formula', () => {
  assert.equal(calculateFinancialReserveEmissionE8('2534440353693046', { ...anchor, version: '3.21.0' }),
    calculateFinancialReserveEmissionE8('2534440353693046', anchor));
});

test('the 3.20.3 to 3.21.0 upgrade block replays against verified historical balances', () => {
  const result = replayFinancialReserveEmissions(upgradeObservations, upgradeAnchor);
  assert.deepEqual(result.blocks.map((block) => [block.height, block.reserveEmissionsE8]),
    [[28366101, '4673'], [upgradeHeight, '4673'], [28366099, '4825']]);
  // 28366099 already holds 4825 from its own 3.20.3 anchor in production.
  assert.equal(result.previousHeight, 28366098);
  assert.equal(result.previousReserveBalanceE8, '2535934532744358');
});

test('THORNode 3.21.1 to 3.21.3 keep the emission formula and replay across their upgrade blocks', () => {
  for (const version of ['3.21.1', '3.21.2', '3.21.3']) {
    assert.equal(calculateFinancialReserveEmissionE8('2534440353693046', { ...anchor, version }),
      calculateFinancialReserveEmissionE8('2534440353693046', anchor));
  }
  const [top, boundary, below] = upgradeObservations;
  const expected = replayFinancialReserveEmissions(upgradeObservations, upgradeAnchor).blocks;
  for (const version of ['3.21.1', '3.21.2', '3.21.3']) {
    const bump = { ...boundary, configChanges: [{ type: 'version', version }] };
    assert.deepEqual(replayFinancialReserveEmissions([top, bump, below], { ...upgradeAnchor, version }).blocks, expected);
  }
});

test('THORNode 3.21.5 Reserve anchor and formula are supported', async () => {
  const result = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/Version': abciResponse(BinaryWriter.create().uint32(10).string('3.21.5').finish())
  }) });
  assert.equal(result.version, '3.21.5');
  assert.equal(calculateFinancialReserveEmissionE8('2534440353693046', { ...anchor, version: '3.21.5' }),
    calculateFinancialReserveEmissionE8('2534440353693046', anchor));
});

test('3.21.5 activation replays observed blocks and agrees with independent Reserve outflows', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/financials-reserve-3215.json', import.meta.url)));
  const { observations, anchor: upper, lowerAnchor: lower, upgradeHeight } = fixture;
  assert.equal(upper.version, '3.21.5');
  assert.equal(lower.version, '3.21.3');
  const result = replayFinancialReserveEmissions(observations, upper);
  assert.equal(result.blocks.length, 100);
  assert.equal(result.previousHeight, lower.height);
  assert.equal(result.previousReserveBalanceE8, lower.reserveBalanceE8);
  assert.deepEqual(observations.find(row => row.height === upgradeHeight).configChanges,
    [{ type: 'version', version: '3.21.5' }]);

  // Independent bank-event outflow through the rewards event, excluding later
  // Reserve transfers. Net-income blocks contain additional receipts and cannot
  // isolate emissions this way. Two base units = 0.00000002 RUNE.
  const checked = { before: 0, after: 0 };
  for (const [index, row] of observations.entries()) {
    const netThroughRewards = BigInt(row.endBlockReserveDeltaE8) - BigInt(row.afterRewardsDeltaE8);
    if (netThroughRewards >= 0n) continue;
    const residual = BigInt(result.blocks[index].reserveEmissionsE8) + netThroughRewards;
    assert.ok(residual >= -2n && residual <= 2n, `Reserve payout mismatch at ${row.height}`);
    checked[row.height >= upgradeHeight ? 'after' : 'before']++;
  }
  assert.deepEqual(checked, { before: 39, after: 43 });
});

test('THORNode 3.21.6 and 3.22.0 anchors, transitions, and production upgrade blocks replay exactly', async () => {
  for (const version of ['3.21.6', '3.22.0']) {
    const result = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
      '/types.Query/Version': abciResponse(BinaryWriter.create().uint32(10).string(version).finish())
    }) });
    assert.equal(result.version, version);
    assert.equal(calculateFinancialReserveEmissionE8('2534440353693046', { ...anchor, version }),
      calculateFinancialReserveEmissionE8('2534440353693046', anchor));
  }

  // Verified mainnet 3.21.5 -> 3.21.6 activation at block 29031656.
  const obs3216 = [
    { schemaVersion: 1, height: 29031657, reserveDeltaE8: '23995227', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '852230899', rewardEventCount: 1, configChanges: [] },
    { schemaVersion: 1, height: 29031656, reserveDeltaE8: '27995227', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '921156192', rewardEventCount: 1, configChanges: [{ type: 'version', version: '3.21.6' }] },
    { schemaVersion: 1, height: 29031655, reserveDeltaE8: '21995227', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '850035988', rewardEventCount: 1, configChanges: [] }
  ];
  const replay3216 = replayFinancialReserveEmissions(obs3216, {
    height: 29031657, reserveBalanceE8: '2508513510433870', version: '3.21.6',
    emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000'
  });
  assert.equal(replay3216.previousHeight, 29031654);
  assert.equal(replay3216.previousReserveBalanceE8, '2508513436448189');
  assert.deepEqual(replay3216.blocks.map((block) => [block.height, block.reserveEmissionsE8]),
    [[29031657, '4773'], [29031656, '4773'], [29031655, '4773']]);

  // Verified mainnet 3.21.6 -> 3.22.0 activation at block 29048000 (includes
  // BeginBlock Reserve migration payout before EndBlock rewards).
  const obs3220 = [
    { schemaVersion: 1, height: 29048001, reserveDeltaE8: '173544546', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '1271354042', rewardEventCount: 1, configChanges: [] },
    { schemaVersion: 1, height: 29048000, reserveDeltaE8: '-8047118799582', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '1254432785', rewardEventCount: 1, configChanges: [{ type: 'version', version: '3.22.0' }] },
    { schemaVersion: 1, height: 29047999, reserveDeltaE8: '25995227', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '1255453907', rewardEventCount: 1, configChanges: [] }
  ];
  const replay3220 = replayFinancialReserveEmissions(obs3220, {
    height: 29048001, reserveBalanceE8: '2500764223769380', version: '3.22.0',
    emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000'
  });
  assert.equal(replay3220.previousHeight, 29047998);
  assert.equal(replay3220.previousReserveBalanceE8, '2508811143029189');
  assert.deepEqual(replay3220.blocks.map((block) => [block.height, block.reserveEmissionsE8]),
    [[29048001, '4758'], [29048000, '4758'], [29047999, '4773']]);
});

test('THORNode 3.22.2 and 3.22.3 anchors, transitions, and production upgrade blocks replay exactly', async () => {
  for (const version of ['3.22.2', '3.22.3']) {
    const result = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
      '/types.Query/Version': abciResponse(BinaryWriter.create().uint32(10).string(version).finish())
    }) });
    assert.equal(result.version, version);
    assert.equal(calculateFinancialReserveEmissionE8('2534440353693046', { ...anchor, version }),
      calculateFinancialReserveEmissionE8('2534440353693046', anchor));
  }

  // Verified mainnet 3.22.0 -> 3.22.2 activation at block 29124245 (3.22.1 skipped).
  const obs3222 = [
    { schemaVersion: 1, height: 29124246, reserveDeltaE8: '1995221', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '2836445', rewardEventCount: 1, configChanges: [] },
    { schemaVersion: 1, height: 29124245, reserveDeltaE8: '1995221', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '7685390', rewardEventCount: 1, configChanges: [{ type: 'version', version: '3.22.2' }] },
    { schemaVersion: 1, height: 29124244, reserveDeltaE8: '9995220', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '373318348', rewardEventCount: 1, configChanges: [] }
  ];
  const replay3222 = replayFinancialReserveEmissions(obs3222, {
    height: 29124246, reserveBalanceE8: '2511595175878384', version: '3.22.2',
    emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000'
  });
  assert.equal(replay3222.previousHeight, 29124243);
  assert.equal(replay3222.previousReserveBalanceE8, '2511595161892722');
  assert.deepEqual(replay3222.blocks.map((block) => [block.height, block.reserveEmissionsE8]),
    [[29124246, '4779'], [29124245, '4779'], [29124244, '4779']]);

  // Verified mainnet 3.22.2 -> 3.22.3 activation at block 29133196.
  const obs3223 = [
    { schemaVersion: 1, height: 29133197, reserveDeltaE8: '7995221', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '154840961', rewardEventCount: 1, configChanges: [] },
    { schemaVersion: 1, height: 29133196, reserveDeltaE8: '9995221', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '311141086', rewardEventCount: 1, configChanges: [{ type: 'version', version: '3.22.3' }] },
    { schemaVersion: 1, height: 29133195, reserveDeltaE8: '11995221', afterRewardsDeltaE8: '0',
      rewardTransfersE8: '314928752', rewardEventCount: 1, configChanges: [] }
  ];
  const replay3223 = replayFinancialReserveEmissions(obs3223, {
    height: 29133197, reserveBalanceE8: '2511725787308208', version: '3.22.3',
    emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000'
  });
  assert.equal(replay3223.previousHeight, 29133194);
  assert.equal(replay3223.previousReserveBalanceE8, '2511725757322545');
  assert.deepEqual(replay3223.blocks.map((block) => [block.height, block.reserveEmissionsE8]),
    [[29133197, '4779'], [29133196, '4779'], [29133195, '4779']]);
});

test('3.22.0 anchor fails closed when BLOCKTIMEMS deviates from 6000ms or STABLERESERVEENABLED is turned on', async () => {
  const version3220 = abciResponse(BinaryWriter.create().uint32(10).string('3.22.0').finish());
  // Default 6000ms and disabled StableReserve pass cleanly.
  const ok = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/Version': version3220,
    '/types.Query/MimirValues': abciResponse(mimirBytes([
      ['EMISSIONCURVE', '100000'], ['BLOCKTIMEMS', '6000'], ['STABLERESERVEENABLED', '0']
    ]))
  }) });
  assert.equal(ok.version, '3.22.0');

  await assert.rejects(fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/Version': version3220,
    '/types.Query/MimirValues': abciResponse(mimirBytes([['EMISSIONCURVE', '100000'], ['BLOCKTIMEMS', '2000']]))
  }) }), /Unsupported Reserve BLOCKTIMEMS/);

  await assert.rejects(fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/Version': version3220,
    '/types.Query/MimirValues': abciResponse(mimirBytes([['EMISSIONCURVE', '100000'], ['STABLERESERVEENABLED', '1']]))
  }) }), /Unsupported Reserve STABLERESERVEENABLED/);
});

test('unobserved 3.21.4, 3.22.1 and future 3.22.4 remain unsupported', async () => {
  for (const version of ['3.21.4', '3.22.1', '3.22.4']) {
    assert.throws(() => calculateFinancialReserveEmissionE8('2534440353693046', { ...anchor, version }), /Unsupported/);
    await assert.rejects(fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
      '/types.Query/Version': abciResponse(BinaryWriter.create().uint32(10).string(version).finish())
    }) }), /Unsupported/);
    const [top, boundary, below] = upgradeObservations;
    assert.throws(() => replayFinancialReserveEmissions([
      top, { ...boundary, configChanges: [{ type: 'version', version }] }, below
    ], { ...upgradeAnchor, version: '3.22.3' }), /configuration/);
  }
});

test('unreviewed versions and version transitions still require an explicit review', () => {
  const [top, boundary, below] = upgradeObservations;
  const bump = { ...boundary, configChanges: [{ type: 'version', version: '3.23.0' }] };
  assert.throws(() => replayFinancialReserveEmissions([top, bump, below], { ...upgradeAnchor, version: '3.23.0' }), /Unsupported|configuration/);
  assert.throws(() => replayFinancialReserveEmissions([top, bump, below], upgradeAnchor), /configuration/);
  // An anchor older than a later version event cannot describe the blocks above it.
  assert.throws(() => replayFinancialReserveEmissions([top, boundary, below], { ...upgradeAnchor, version: '3.20.3' }), /configuration/);
  const mimir = { ...boundary, configChanges: [{ type: 'mimir', key: 'EMISSIONCURVE', value: '200000' }] };
  assert.throws(() => replayFinancialReserveEmissions([top, mimir, below], upgradeAnchor), /configuration/);
});

test('anchor acquisition accepts the reviewed 3.21.0 protocol version', async () => {
  const result = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/Version': abciResponse(BinaryWriter.create().uint32(10).string('3.21.0').finish())
  }) });
  assert.equal(result.version, '3.21.0');
});

function abciResponse(value, atHeight = height) {
  return { result: { response: { code: 0, height: String(atHeight), value: Buffer.from(value).toString('base64') } } };
}
function mimirBytes(entries) {
  const writer = BinaryWriter.create();
  for (const [key, value] of entries) {
    const item = BinaryWriter.create().uint32(10).string(key);
    if (value !== '0') item.uint32(16).int64(BigInt(value));
    writer.uint32(10).bytes(item.finish());
  }
  return writer.finish();
}
function anchorGetJson(overrides = {}) {
  return async (url) => {
    const params = new URL(url, 'https://provider.invalid').searchParams;
    assert.equal(params.get('height'), String(height));
    const route = JSON.parse(params.get('path'));
    if (overrides[route]) return overrides[route];
    if (route.endsWith('/Balance')) return abciResponse(QueryBalanceResponse.encode({ balance: { denom: 'rune', amount: anchor.reserveBalanceE8 } }).finish());
    if (route.endsWith('/Version')) return abciResponse(BinaryWriter.create().uint32(10).string('3.20.3').finish());
    if (route.endsWith('/MimirValues')) return abciResponse(mimirBytes([['EMISSIONCURVE', '100000'], ['SYNTHYIELDBASISPOINTS', '0']]));
    throw new Error('Unexpected request');
  };
}

test('anchor acquisition verifies historical bank, protocol version and Mimir heights', async () => {
  const result = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson() });
  assert.deepEqual(result, { ...anchor, method: 'historical-reserve-formula-v1',
    source: 'thorchain-rpc:height-verified-bank-version-mimirs' });
  await assert.rejects(fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/cosmos.bank.v1beta1.Query/Balance': abciResponse(QueryBalanceResponse.encode({ balance: { denom: 'rune', amount: '1' } }).finish(), height + 1)
  }) }), /height/);
});

test('anchor uses pinned constant defaults only for absent or disabled Mimir overrides', async () => {
  const result = await fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/MimirValues': abciResponse(mimirBytes([['EMISSIONCURVE', '-1'], ['RESERVEMAXCAP', '9']]))
  }) });
  assert.equal(result.emissionCurve, '6');
  assert.equal(result.reserveMaxCapE8, '9');
  await assert.rejects(fetchFinancialReserveAnchor(height, { getJson: anchorGetJson({
    '/types.Query/Version': abciResponse(BinaryWriter.create().uint32(10).string('3.20.4').finish())
  }) }), /Unsupported/);
});

test('F9-M forward replay reproduces exact backward replay balances and rejects config transitions or height gaps', () => {
  const obs = parseFinancialReserveObservation(blockPayload(), height);
  const backward = replayFinancialReserveEmissions([obs], anchor);
  const forward = replayFinancialReserveEmissionsForward([obs], {
    ...anchor,
    height: backward.previousHeight,
    reserveBalanceE8: backward.previousReserveBalanceE8
  });
  assert.equal(forward.finalHeight, height);
  assert.equal(forward.finalReserveBalanceE8, anchor.reserveBalanceE8);
  assert.equal(forward.blocks[0].reserveEmissionsE8, backward.blocks[0].reserveEmissionsE8);
  assert.equal(forward.blocks[0].reserveBeforeRewardsE8, backward.blocks[0].reserveBeforeRewardsE8);
  assert.equal(forward.blocks[0].postBlockReserveBalanceE8, anchor.reserveBalanceE8);

  assert.throws(() => replayFinancialReserveEmissionsForward(
    [{ ...obs, configChanges: [{ type: 'version', version: '3.21.0' }] }],
    { ...anchor, height: backward.previousHeight, reserveBalanceE8: backward.previousReserveBalanceE8 }
  ), /configuration changed/);
  assert.throws(() => replayFinancialReserveEmissionsForward(
    [{ ...obs, height: height + 1 }],
    { ...anchor, height: backward.previousHeight, reserveBalanceE8: backward.previousReserveBalanceE8 }
  ), /contiguous ascending/);
});
