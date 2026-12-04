import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { parseFinancialPoolSwapFees, verifyFinancialSwapCandidates, loadSwapVerificationCandidates, readFinancialSwapLedgerDay, FINANCIAL_SWAP_CANDIDATE_RANK } from '../src/shared/financials-swap-candidates.js';
import { parseFinancialRevshareBlock, saveFinancialRewardBlocks } from '../src/shared/financials-reward-source.js';
import { readFinancialPoolSwapDay, loadPoolSwapVerificationCandidates } from '../src/shared/financials-pool-swaps.js';
import { handlePoolAnalysisSwaps } from '../src/handlers/pool-analysis.js';

const event = (id, pool, fee, count = 1, quantity = 1) => ({ type: 'swap', attributes: Object.entries({
  id, pool, coin: '100000000000 THOR.RUNE', emit_asset: `100000000 ${pool}`,
  liquidity_fee_in_rune: String(fee), streaming_swap_count: String(count), streaming_swap_quantity: String(quantity)
}).map(([key,value]) => ({key,value})) });
const block = (height, time, events = []) => ({ ...parseFinancialRevshareBlock({ result: { height,
  finalize_block_events: events } }, height), blockTime: time });
const action = (txId, fee = '100000000') => ({ type: 'swap', status: 'success', date: '1793260860000000000',
  in: [{txID:txId,coins:[{asset:'THOR.RUNE',amount:'100000000000'}]}],
  out: [{coins:[{asset:'ZEC.ZEC',amount:'100000000'}]}],
  metadata:{swap:{inPriceUSD:'0.5',liquidityFee:fee}} });

test('pool fee parsing keeps both route legs separate and sums streaming legs without inferring a missing pool', () => {
  const events = [event('route','BTC.BTC',100),event('route','ZEC.ZEC',200),event('route','ZEC.ZEC',300)];
  const parsed = parseFinancialPoolSwapFees(events);
  assert.deepEqual(parsed, {complete:true,fees:[
    {txId:'ROUTE',asset:'BTC.BTC',feeRuneE8:'100'}, {txId:'ROUTE',asset:'ZEC.ZEC',feeRuneE8:'500'}]});
  const encoded = events.map(item => ({type:Buffer.from(item.type).toString('base64'),attributes:item.attributes.map(({key,value})=>({
    key:Buffer.from(key).toString('base64'),value:Buffer.from(value).toString('base64')}))}));
  assert.deepEqual(parseFinancialPoolSwapFees(encoded), parsed);
  assert.equal(parseFinancialPoolSwapFees([event('bad','',100)]).complete, false);
  assert.equal(parseFinancialPoolSwapFees([event('bad','BTC.BTC','invalid')]).complete, false);
  assert.deepEqual(parseFinancialPoolSwapFees([event('zero','BTC.BTC',0)]).fees[0].feeRuneE8, '0');
});

const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const postgres = {skip:!databaseUrl};
async function database(run) {
  assert.match(new URL(databaseUrl).pathname,/^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const schema = `pool_swaps_${randomBytes(8).toString('hex')}`;
  const client = new pg.Client({connectionString:databaseUrl});
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`create schema "${schema}"`);
    await client.query(`set local search_path to "${schema}"`);
    await client.query("set local time zone 'Pacific/Honolulu'");
    for (const migration of ['043_chain_block_headers.sql','051_pool_analysis.sql','054_system_income_pol.sql',
      '066_pool_analysis_intraday_snapshots.sql','067_financials_reward_accounting.sql','068_financials_day_details.sql',
      '072_financials_background_rosters.sql','073_financials_swap_candidates.sql','075_financials_local_fee_rankings.sql',
      '076_financials_fee_candidates.sql','077_financials_pool_swap_fees.sql', '078_financials_verification_pause.sql', '084_financials_ws_intraday.sql']) {
      const sql = await readFile(new URL(`../migrations/${migration}`,import.meta.url),'utf8');
      await client.query(sql.replace(/^\s*(begin|commit);\s*$/gim,'').replaceAll('public.',''));
    }
    await client.query("update financials_swap_ledger set fee_started_at='2026-10-28T00:00:00Z',pool_started_at='2026-10-29T08:00:00Z'");
    await client.query("insert into pool_analysis_daily(asset,day,rune_price_usd) values ('BTC.BTC','2026-10-29',0.5),('BTC.BTC','2026-10-30',0.5)");
    await run(client);
  } finally {await client.query('rollback');await client.end();}
}
async function save(client, blocks) {
  await saveFinancialRewardBlocks(client,blocks);
  for (const item of blocks) await client.query(`insert into system_income_pol_blocks(height,block_time,source)
    values($1,$2,'test') on conflict do nothing`,[item.height,item.blockTime]);
}
const now = Date.parse('2026-10-29T08:12:00Z');

test('capture starts at rollout, persists both pool legs once, and discloses the partial first local day',postgres,async()=>database(async client=>{
  const blocks=[block(1,'2026-10-29T07:59:59Z',[event('old','ZEC.ZEC',9000000000)]),
    block(2,'2026-10-29T08:01:00Z',[event('route','BTC.BTC',100000000),event('route','ZEC.ZEC',300000000)]),
    block(3,'2026-10-29T08:12:00Z')];
  await save(client,blocks);await save(client,[...blocks].reverse());
  assert.deepEqual((await client.query('select asset,fee_rune_e8::text from financials_swap_pool_fees order by asset')).rows,
    [{asset:'BTC.BTC',fee_rune_e8:'100000000'},{asset:'ZEC.ZEC',fee_rune_e8:'300000000'}]);
  assert.equal((await client.query('select count(*)::int as n from financials_pool_swap_blocks')).rows[0].n,2);
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,getJson:async()=>({actions:[action('ROUTE','400000000')]})});
  const detail=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{timeZone:'America/New_York',now});
  assert.equal(detail.windowFrom,'2026-10-29T04:00:00.000Z');
  assert.equal(detail.partialCoverage,true);assert.equal(detail.coverageComplete,true);
  assert.equal(detail.swaps[0].feeUsd,1.5);assert.equal(detail.swaps[0].feeRune,3);
  const btc=await readFinancialPoolSwapDay(client,'BTC.BTC','2026-10-29',{timeZone:'America/New_York',now});
  assert.equal(btc.swaps[0].feeUsd,.5);
  const old=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-28',{now});
  assert.equal(old.availability,'before-tracking');assert.deepEqual(old.swaps,[]);
  assert.equal((await client.query("select count(*)::int as n from financials_pool_swap_windows where day='2026-10-28'")).rows[0].n,0);
}));

test('unviewed pools are not proactively verified; opening a pool verifies its leader within the bounded budget',postgres,async()=>database(async client=>{
  const events=Array.from({length:16},(_,i)=>event(`big-${i}`,'BTC.BTC',10000000000+i));
  await save(client,[block(10,'2026-10-29T08:01:00Z',[...events,event('small-pool-leader','ZEC.ZEC',100000000)])]);
  await client.query("update financials_swap_candidates set status='verified',verified_row=jsonb_build_object('feeRune',100) where tx_id like 'BIG-%'");
  const calls=[];
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,maxRequests:5,getJson:async route=>{
    const id=new URL(route,'https://test.invalid').searchParams.get('txid');calls.push(id);return {actions:[action(id)]};
  }});
  assert.deepEqual(calls,[],'unviewed pool leaders outside global top 12 must not spend Midgard calls proactively');
  // Opening the pool registers an on-demand window; next pass verifies its leader.
  const initial=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now});
  assert.equal(initial.pendingSwaps,1);
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,maxRequests:1,getJson:async route=>{
    const id=new URL(route,'https://test.invalid').searchParams.get('txid');calls.push(id);return {actions:[action(id)]};
  }});
  assert.deepEqual(calls,['SMALL-POOL-LEADER']);
  const detail=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now});
  assert.deepEqual(detail.swaps.map(row=>row.txId),['SMALL-POOL-LEADER']);
}));

test('top ten sort by pool fees rather than route fees or input notional, and exclude a prior local-day start',postgres,async()=>database(async client=>{
  await client.query("update financials_swap_ledger set pool_started_at='2026-10-29T00:00:00Z'");
  await save(client,[block(1,'2026-10-29T03:59:59Z',[event('prior-local-day','ZEC.ZEC',99900000000)]),
    block(2,'2026-10-29T08:01:00Z',Array.from({length:12},(_,i)=>event(`rank-${String(i).padStart(2,'0')}`,'ZEC.ZEC',(i+1)*100000000)))]);
  await client.query(`update financials_swap_candidates set status='verified',verified_row=jsonb_build_object(
    'feeRune',10000-fee_rune_e8/1e8,'volumeUsd',100000-fee_rune_e8/1e8,'inputAsset','THOR.RUNE','outputAsset','ZEC.ZEC')`);
  const detail=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{timeZone:'America/New_York',now});
  assert.deepEqual(detail.swaps.map(row=>row.txId),Array.from({length:10},(_,i)=>`RANK-${String(11-i).padStart(2,'0')}`));
  assert.deepEqual(detail.swaps.map(row=>row.feeUsd),[6,5.5,5,4.5,4,3.5,3,2.5,2,1.5]);
  assert.equal(detail.swaps[0].feeRate,6/(100000-12));
  await client.query('delete from pool_analysis_daily');
  const unpriced=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{timeZone:'America/New_York',now});
  assert.deepEqual(unpriced.swaps,[]);assert.equal(unpriced.unpricedSwaps,12);
}));

test('late stream completion accumulates only its pool fees and keeps the original local start day',postgres,async()=>database(async client=>{
  const blocks=[block(10,'2026-10-30T03:59:00Z',[event('stream','ZEC.ZEC',100000000,1,3)]),
    block(11,'2026-10-30T04:00:00Z',[event('stream','ZEC.ZEC',200000000,2,3)]),
    block(12,'2026-10-30T04:01:00Z',[event('stream','ZEC.ZEC',300000000,3,3),{type:'streaming_swap',attributes:
      Object.entries({tx_id:'stream',deposit:'300000000000 THOR.RUNE',out:'300000000 ZEC.ZEC'}).map(([key,value])=>({key,value}))}])];
  await save(client,[...blocks].reverse());await save(client,blocks);
  const lateNow=Date.parse('2026-10-30T04:12:00Z');
  await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{timeZone:'America/New_York',now:lateNow});
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>lateNow,getJson:async()=>({actions:[action('STREAM','600000000')]})});
  const before=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{timeZone:'America/New_York',now:lateNow});
  const after=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-30',{timeZone:'America/New_York',now:lateNow});
  assert.equal(before.swaps[0].feeUsd,3);assert.deepEqual(after.swaps,[]);
}));

test('missing or unattributed blocks stay explicit and unverified zero-fee swaps stay pending',postgres,async()=>database(async client=>{
  await save(client,[block(1,'2026-10-29T07:59:59Z'),block(2,'2026-10-29T08:01:00Z',[event('zero','ZEC.ZEC',0)]),
    block(4,'2026-10-29T08:10:00Z',[event('bad','',100)])]);
  const detail=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now});
  assert.equal(detail.missingBlocks,1);assert.equal(detail.unattributedBlocks,1);
  assert.equal(detail.coverageComplete,false);assert.equal(detail.pendingSwaps,1);assert.deepEqual(detail.swaps,[]);
}));

test('a budget-deferred pool leader remains eligible after the recent-day horizon without scanning history',postgres,async()=>database(async client=>{
  await save(client,[block(10,'2026-10-29T08:01:00Z',[event('late','ZEC.ZEC',100000000)])]);
  await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now});
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,getJson:async()=>{
    throw Object.assign(new Error('budget'),{code:'MIDGARD_BUDGET_DEFERRED',skipProvider:true});
  }});
  let calls=0;
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>Date.parse('2026-11-04T00:00:00Z'),getJson:async route=>{
    assert.match(route,/^\/actions\?txid=LATE&limit=50$/);calls++;return {actions:[action('LATE')]};
  }});
  assert.equal(calls,1);
  assert.equal((await client.query("select status from financials_swap_candidates where tx_id='LATE'")).rows[0].status,'verified');
}));

test('pool endpoint validates dates/timezones/assets before reading and forwards the canonical local window',async()=>{
  const calls=[];const options={now:()=>now,getReadModel:async()=>({payload:{pools:[{asset:'ZEC.ZEC'}]}}),
    readDay:async(...args)=>{calls.push(args);return {swaps:[]};}};
  const request=query=>handlePoolAnalysisSwaps(null,new URL(`https://test.invalid/pool-analysis-swaps?${query}`),options);
  for (const query of ['asset=ZEC.ZEC&day=2026-02-30','asset=ZEC.ZEC&day=2026-10-29&timeZone=Invalid/Zone','asset=bad&day=2026-10-29']) {
    assert.equal((await request(query)).status,400);
  }
  assert.equal(calls.length,0);
  assert.equal((await request('asset=ETH.ETH&day=2026-10-29')).status,404);
  const response=await request('asset=zec.zec&day=2026-10-29&timeZone=US/Eastern');
  assert.equal(response.status,200);assert.equal(response.headers['Cache-Control'],'no-store');
  assert.deepEqual(calls,[['ZEC.ZEC','2026-10-29',{now,timeZone:'America/New_York'}]]);
});

test('a verification budget pause survives reads with its real retry time and no fictitious completed check',postgres,async()=>database(async client=>{
  const retryAt = '2026-10-30T00:00:00.000Z';
  await save(client,[block(10,'2026-10-29T08:01:00Z',[event('budget-paused','ZEC.ZEC',100000000)])]);
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,getJson:async()=>{
    throw Object.assign(new Error('Midgard request budget exhausted'),{
      code:'MIDGARD_BUDGET_DEFERRED',skipProvider:true,retryAt,budgetReason:'total-day'
    });
  }});
  const candidate=(await client.query("select checks,next_check_at from financials_swap_candidates where tx_id='BUDGET-PAUSED'")).rows[0];
  assert.equal(candidate.checks,0);
  assert.equal(candidate.next_check_at?.toISOString(),retryAt);
  const detail=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now:now+60000});
  assert.equal(detail.settlement.checkedAt,null);
  assert.equal(detail.settlement.status,'pending');
  assert.equal(detail.settlement.deferred,true);
  assert.equal(detail.settlement.deferredReason,'request-budget');
  assert.equal(detail.settlement.nextCheckAt,retryAt);
}));

test('the shared verification pause covers new pool arrivals and clears after an admitted check',postgres,async()=>database(async client=>{
  const retryAt = '2026-10-30T00:00:00.000Z';
  await save(client,[block(10,'2026-10-29T08:01:00Z',[event('existing','ZEC.ZEC',100000000)])]);
  let calls = 0;
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,getJson:async()=>{
    calls++;
    throw Object.assign(new Error('private provider URL must not be stored'),{
      name:'ProviderCooldownError',skipProvider:true,blockedUntil:retryAt
    });
  }});
  await save(client,[block(11,'2026-10-29T08:11:00Z',[event('new-arrival','BTC.BTC',200000000)])]);
  const later = now + 600000;
  assert.equal(await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>later,getJson:async()=>{
    calls++;throw new Error('must not request during cooldown');
  }}),0);
  assert.equal(calls,1);
  const detail = await readFinancialPoolSwapDay(client,'BTC.BTC','2026-10-29',{now:later});
  assert.equal(detail.settlement.deferred,true);
  assert.equal(detail.settlement.deferredReason,'provider-cooldown');
  assert.equal(detail.settlement.nextCheckAt,retryAt);
  assert.equal(detail.settlement.checkedAt,null);
  const global = await readFinancialSwapLedgerDay(client,'2026-10-29',later);
  assert.equal(global.deferredReason,'provider-cooldown');
  assert.equal(global.nextCheckAt,retryAt);
  assert.equal(global.checkedAt,null);
  const saved = (await client.query('select tx_id,checks,last_error from financials_swap_candidates order by tx_id')).rows;
  assert.deepEqual(saved,[{tx_id:'EXISTING',checks:0,last_error:''},{tx_id:'NEW-ARRIVAL',checks:0,last_error:''}]);
  assert.equal((await client.query("select count(*)::int as n from financials_swap_verification_windows where tx_id='NEW-ARRIVAL'")).rows[0].n > 0,true);
  const resumed = Date.parse(retryAt) + 1000;
  assert.equal(await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>resumed,getJson:async route=>{
    calls++;return {actions:[action(new URL(route,'https://test.invalid').searchParams.get('txid'))]};
  }}),2);
  const finished = await readFinancialPoolSwapDay(client,'BTC.BTC','2026-10-29',{now:resumed});
  assert.equal(finished.settlement.status,'complete');
  assert.equal(finished.settlement.deferred,undefined);
  assert.equal(finished.settlement.nextCheckAt,null);
  assert.equal(finished.settlement.checkedAt,new Date(resumed).toISOString());
  assert.equal((await client.query('select verification_deferred_until from financials_swap_ledger')).rows[0].verification_deferred_until,null);
}));

test('a long-lived collector reuses its candidate selection between passes and refreshes it after fifteen minutes',async()=>{
  const from=new Date('2026-10-29T00:00:00Z'),to=new Date('2026-10-30T00:00:00Z');
  const row=tx_id=>({tx_id,status:'observed',checks:0,next_check_at:null,complete:true,completed_at:new Date('2026-10-29T08:01:00Z'),
    first_seen_at:new Date('2026-10-29T08:01:00Z'),fee_rune_e8:tx_id==='A'?'300000000':'200000000',verified_row:null,
    pool_asset:'ZEC.ZEC',window_from:from,window_to:to});
  let selections=0;
  const client={query:async sql=>{
    if(/financials_swap_pool_fees/.test(sql)&&/^\s*with windows/.test(sql)){selections++;return {rows:[row('A'),row('B')]};}
    return {rows:[]};
  }};
  const selection={},calls=[];
  const pass=at=>verifyFinancialSwapCandidates(client,{poolScopes:true,selection,now:()=>at,maxRequests:1,getJson:async route=>{
    const id=new URL(route,'https://test.invalid').searchParams.get('txid');calls.push(id);return {actions:[action(id)]};
  }});
  await pass(now);await pass(now+30_000);
  // The second pass sees A as verified from the first and moves to B without re-ranking in SQL.
  assert.deepEqual(calls,['A','B']);assert.equal(selections,1);
  await pass(now+15*60_000+1);assert.equal(selections,2);
});

test('a production-sized unverified backlog stays bounded in verification and both day reads',postgres,async()=>database(async client=>{
  // Production holds ~100k unverified candidates a day; loading them all exhausted the collector heap.
  const limit=4*FINANCIAL_SWAP_CANDIDATE_RANK,backlog=3000;
  await save(client,[block(10,'2026-10-29T08:01:00Z',[...Array.from({length:backlog},(_,i)=>event(`bulk-${i}`,'ZEC.ZEC',1000+i)),
    event('leader','ZEC.ZEC',900000000),event('other-pool','BTC.BTC',1)])]);
  // Register on-demand pool windows for ZEC.ZEC and BTC.BTC before verifying pool scopes.
  await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now});
  await readFinancialPoolSwapDay(client,'BTC.BTC','2026-10-29',{now});
  const utcDay=row=>new Date(row.window_from).toISOString()==='2026-10-29T00:00:00.000Z';
  const pool=(await loadPoolSwapVerificationCandidates(client,now,limit)).filter(utcDay);
  const zec=pool.filter(row=>row.pool_asset==='ZEC.ZEC');
  assert.equal(zec.length,limit);assert.equal(zec.some(row=>row.tx_id==='LEADER'),true);
  assert.equal(Math.min(...zec.map(row=>Number(row.fee_rune_e8))),1000+backlog-(limit-1));
  assert.deepEqual(pool.filter(row=>row.pool_asset==='BTC.BTC').map(row=>row.tx_id),['OTHER-POOL']);
  assert.equal(new Set(pool.map(row=>`${row.pool_asset}/${row.tx_id}`)).size,pool.length);
  const all=(await loadSwapVerificationCandidates(client,now,limit)).filter(utcDay);
  assert.equal(all.length,limit);assert.equal(all.some(row=>row.tx_id==='LEADER'),true);
  const calls=[];
  await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,maxRequests:1,getJson:async route=>{
    const id=new URL(route,'https://test.invalid').searchParams.get('txid');calls.push(id);return {actions:[action(id,'900000000')]};
  }});
  assert.deepEqual(calls,['LEADER']);
  const day=await readFinancialSwapLedgerDay(client,'2026-10-29',now);
  assert.deepEqual(day.swaps.map(row=>row.txId),['LEADER']);assert.ok(day.pending.length<=2*FINANCIAL_SWAP_CANDIDATE_RANK);
  const detail=await readFinancialPoolSwapDay(client,'ZEC.ZEC','2026-10-29',{now});
  assert.deepEqual(detail.swaps.map(row=>row.txId),['LEADER']);assert.ok(detail.pendingSwaps<=2*FINANCIAL_SWAP_CANDIDATE_RANK);
}));
test('a pool candidate set larger than the engine argument limit is still verified',async()=>{
  // Production reached ~125k window×pool rows; spreading them into push() threw
  // "Maximum call stack size exceeded" before any candidate was checked.
  const from=new Date('2026-10-29T00:00:00Z'),to=new Date('2026-10-30T00:00:00Z');
  const row=(tx_id,status)=>({tx_id,status,checks:0,next_check_at:null,complete:true,completed_at:new Date('2026-10-29T08:01:00Z'),
    first_seen_at:new Date('2026-10-29T08:01:00Z'),fee_rune_e8:'100000000',verified_row:status==='verified'?{feeRune:1}:null,
    pool_asset:'ZEC.ZEC',window_from:from,window_to:to});
  const poolRows=[row('DUE','observed'),...Array.from({length:130_000},(_,i)=>row(`V${i}`,'verified'))];
  const client={query:async sql=>/financials_swap_pool_fees/.test(sql)&&/^\s*with windows/.test(sql)?{rows:poolRows}:{rows:[]}};
  const calls=[];
  const checked=await verifyFinancialSwapCandidates(client,{poolScopes:true,now:()=>now,maxRequests:1,getJson:async route=>{
    calls.push(new URL(route,'https://test.invalid').searchParams.get('txid'));return {actions:[action('DUE')]};
  }});
  assert.deepEqual(calls,['DUE']);assert.equal(checked,1);
});

test('F6B settles WS-priced pool swaps without Midgard lookups when enabled', postgres, async () => database(async client => {
  const leg = (id, pool, coin, emit, fee) => ({ type: 'swap', attributes: Object.entries({
    id, pool, coin, emit_asset: emit, liquidity_fee_in_rune: fee,
    streaming_swap_count: '1', streaming_swap_quantity: '1'
  }).map(([key, value]) => ({ key, value })) });
  await save(client, [
    block(99, '2026-10-29T07:59:55Z'),
    block(100, '2026-10-29T08:01:00Z', [
      leg('WSPOOL', 'BTC.BTC', '100000000 BTC.BTC', '50000000000 THOR.RUNE', '500000000'),
      leg('WSPOOL', 'ETH.ETH', '50000000000 THOR.RUNE', '1000000000 ETH.ETH', '600000000')
    ]),
    block(101, '2026-10-29T08:02:00Z')
  ]);
  let midgardCalls = 0;
  const pool = await readFinancialPoolSwapDay(client, 'ETH.ETH', '2026-10-29', {
    now: Date.parse('2026-10-29T08:02:30Z'),
    wsSwapPricing: true
  });
  assert.equal(pool.pendingSwaps, 0);
  assert.equal(pool.swaps.length, 1);
  assert.equal(pool.swaps[0].txId, 'WSPOOL');
  assert.equal(pool.swaps[0].feeRune, 6);
  assert.equal(pool.swaps[0].feeUsd, 3);
  assert.ok(Math.abs(pool.swaps[0].volumeUsd - 505 * 0.5) < 1e-6);
  const checked = await verifyFinancialSwapCandidates(client, {
    now: () => Date.parse('2026-10-29T08:15:00Z'),
    poolScopes: true,
    wsSwapPricing: true,
    getJson: async () => { midgardCalls++; return { actions: [] }; }
  });
  assert.equal(checked, 0);
  assert.equal(midgardCalls, 0);
}));
