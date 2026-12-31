function normalizedChain(value) {
  return String(value || '').trim().toUpperCase() || 'UNKNOWN';
}

function overdueBlocks(transaction) {
  const value = Number(transaction?.overdue_blocks || 0);
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function compareTransactions(left, right) {
  const overdueDifference = overdueBlocks(right) - overdueBlocks(left);
  if (overdueDifference !== 0) return overdueDifference;
  return String(left?.tx_id || '').localeCompare(String(right?.tx_id || ''))
    || String(left?.stage || '').localeCompare(String(right?.stage || ''))
    || String(left?.stage_label || '').localeCompare(String(right?.stage_label || ''))
    || String(left?.asset || '').localeCompare(String(right?.asset || ''))
    || String(left?.destination || '').localeCompare(String(right?.destination || ''))
    || String(left?.amount || '').localeCompare(String(right?.amount || ''));
}

function transactionBaseRenderKey(transaction) {
  return [
    String(transaction?.tx_id || ''),
    String(transaction?.stage || ''),
    String(transaction?.stage_label || ''),
    String(transaction?.asset || ''),
    String(transaction?.destination || ''),
    String(transaction?.amount || ''),
    String(transaction?.scheduled_height ?? '')
  ].join(':');
}

export function groupStuckTransactionsByChain(transactions) {
  if (!Array.isArray(transactions)) return [];

  const byChain = new Map();
  for (const transaction of transactions) {
    const chain = normalizedChain(transaction?.chain);
    if (!byChain.has(chain)) byChain.set(chain, []);
    byChain.get(chain).push(transaction);
  }

  return [...byChain.entries()]
    .map(([chain, chainTransactions]) => {
      const seenKeys = new Map();
      const sortedTransactions = [...chainTransactions]
        .sort(compareTransactions)
        .map((transaction) => {
          const baseKey = transactionBaseRenderKey(transaction);
          const occurrence = seenKeys.get(baseKey) || 0;
          seenKeys.set(baseKey, occurrence + 1);
          return {
            ...transaction,
            renderKey: occurrence === 0 ? baseKey : `${baseKey}:${occurrence}`
          };
        });
      const stageLabels = [...new Set(sortedTransactions.map((transaction) => (
        String(transaction?.stage_label || '').trim() || 'Unknown stage'
      )))];
      return {
        chain,
        count: sortedTransactions.length,
        maxOverdueBlocks: sortedTransactions.reduce(
          (maximum, transaction) => Math.max(maximum, overdueBlocks(transaction)),
          0
        ),
        stageLabels,
        transactions: sortedTransactions
      };
    })
    .sort((left, right) => (
      right.maxOverdueBlocks - left.maxOverdueBlocks
      || left.chain.localeCompare(right.chain)
    ));
}
