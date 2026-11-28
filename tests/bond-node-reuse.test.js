import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmptyUnknownNode, selectReusableBondNode, validateBondNodes } from '../src/lib/bond-tracker/shared-nodes.js';

const node = { node_address: 'thor-node', current_award: '0', bond_providers: { node_operator_fee: '100', providers: [] } };
const emptyUnknown = {
  node_address: '',
  status: 'Unknown',
  total_bond: '0',
  current_award: '0',
  bond_providers: { node_operator_fee: '0', providers: null }
};
const nowMs = Date.parse('2026-09-02T10:00:00Z');
test('reuse complete node data from a fresh successful shared observation', () => {
  assert.equal(selectReusableBondNode([node], 'thor-node', { fetched_at: new Date(nowMs - 1000).toISOString(), status: 'cached' }, nowMs), node);
});
test('stale, failed, future-dated, or incomplete shared nodes need a direct refresh', () => {
  for (const meta of [{}, { fetched_at: new Date(nowMs - 301000).toISOString(), status: 'fresh' }, { fetched_at: new Date(nowMs).toISOString(), status: 'reused' }, { fetched_at: new Date(nowMs + 1000).toISOString(), status: 'fresh' }]) {
    assert.equal(selectReusableBondNode([node], 'thor-node', meta, nowMs), null);
  }
  assert.equal(selectReusableBondNode([{ ...node, current_award: undefined }], 'thor-node', { fetched_at: new Date(nowMs).toISOString(), status: 'fresh' }, nowMs), null);
});
test('validateBondNodes ignores empty Unknown placeholders and rejects malformed rows', () => {
  assert.equal(isEmptyUnknownNode(emptyUnknown), true);
  assert.equal(isEmptyUnknownNode({ ...emptyUnknown, total_bond: '100' }), false);
  assert.equal(isEmptyUnknownNode({ ...emptyUnknown, status: 'Active' }), false);
  assert.equal(isEmptyUnknownNode({ ...emptyUnknown, bond_providers: { node_operator_fee: '0', providers: [{ bond_address: 'thor1a', bond: '1' }] } }), false);

  assert.deepEqual(validateBondNodes([node, emptyUnknown]), [node]);
  assert.deepEqual(validateBondNodes([]), []);

  for (const invalid of [
    null,
    [emptyUnknown],
    [node, { ...emptyUnknown, status: 'Active' }],
    [node, { ...emptyUnknown, total_bond: '100' }],
    [node, { ...node, bond_providers: { node_operator_fee: '100', providers: [{ bond_address: 'thor1a', bond: 'bad' }] } }]
  ]) {
    assert.throws(() => validateBondNodes(invalid), /Current bond data is unavailable/);
  }
});
