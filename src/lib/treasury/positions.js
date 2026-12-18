import { buildConsolidatedSection, countUnpricedBalances } from '../../../shared/treasury/model.js';
import { getAssetDisplayName } from '../constants/assets.js';

const categories = [
  { key: 'lpPositions', label: 'Liquidity pools', tab: 'Pools', type: 'Pool', value: 'lpValue', color: 'var(--term-accent)' },
  { key: 'stakedPositions', label: 'Staked', tab: 'Staked', type: 'Staked', value: 'stakeValue', color: 'var(--term-info)' },
  { key: 'bonds', label: 'Node bonds', tab: 'Bonds', type: 'Bond', value: 'bondValue', color: 'var(--term-amber)' },
  { key: 'balances', label: 'Wallets', tab: 'Wallets', type: 'Wallet', value: 'walletValue', color: 'var(--term-text-6)' }
];

export function accountKey(entry) {
  return entry.chain + ':' + entry.address;
}

function positionKey(item) {
  return item.fullPool || item.asset || item.nodeAddress.toLowerCase();
}

function usdValue(item, runePrice) {
  if (item.nodeAddress) return runePrice > 0 ? item.amount * runePrice : null;
  if (item.fullPool) return item.totalUsdValue;
  if (item.hasMissingPrice && !item.usdValue) return null;
  return item.usdValue;
}

// Match by full pool/contract and category so wallet and staked TCY, or two
// tokens with the same ticker on different chains, remain distinct.
export function treasuryView(sections, consolidated, runePrice, scope = '') {
  const entries = sections.flatMap(section => section.entries);
  const group = sections.find(section => section.key === scope);
  const account = entries.find(entry => accountKey(entry) === scope);
  const selected = account ? [account] : group?.entries ?? entries;
  const data = !group && !account && consolidated
    ? consolidated
    : buildConsolidatedSection([{ entries: selected }]);
  const total = data.summary.totalValue;
  const rows = [];
  let offset = 0;
  const allocations = categories.map(category => {
    const items = data[category.key] || [];
    const value = data.summary[category.value] || 0;
    const percent = total > 0 ? value * 100 / total : 0;
    const allocation = { ...category, count: items.length, value, percent, offset };
    offset += percent;
    for (const item of items) {
      const id = positionKey(item);
      const sources = selected.flatMap(entry => (entry[category.key] || [])
        .filter(source => positionKey(source) === id)
        .map(source => ({ entry, item: source, value: usdValue(source, runePrice) })));
      const name = item.nodeAddress ? 'Node · ' + item.nodeAddress.slice(-4)
        : item.pool || getAssetDisplayName(item.asset);
      const chain = item.nodeAddress ? 'THOR' : item.chain || item.fullPool.split('.')[0];
      rows.push({
        id: category.key + ':' + id, name, chain, category, item, sources,
        value: usdValue(item, runePrice),
        search: [name, chain, id, item.nodeStatus, category.label].join(' ').toLowerCase()
      });
    }
    return allocation;
  });
  rows.sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
  return {
    scope: account ? accountKey(account) : group?.key || '',
    name: account?.label || group?.title || 'All addresses',
    entries: selected, total, rows, allocations,
    unpriced: countUnpricedBalances([{ entries: selected }])
  };
}

export function filterPositions(rows, category, search) {
  const term = search.trim().toLowerCase();
  return rows.filter(row => (!category || (category === 'unpriced'
    ? row.item.hasMissingPrice || row.value == null
    : category === row.category.key)) && row.search.includes(term));
}
