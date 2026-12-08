/**
 * Geometry for the two-sided chain flow chart: every chain is a bar on the
 * left (volume leaving it) and on the right (volume arriving), joined by one
 * ribbon per direction.
 */

const NODE_WIDTH = 10;

/**
 * @param {{ chains: Array<{ chain: string, outRune: number, inRune: number }>,
 *   flows: Array<{ from: string, to: string, rune: number }>, totalRune: number }} data
 */
export function layoutChainFlow(data, { width = 680, height = 360, labelWidth = 150, gap = 8, top = 6 } = {}) {
  const chains = data?.chains || [];
  const total = data?.totalRune || 0;
  if (!chains.length || !(total > 0)) return { width, height, left: [], right: [], ribbons: [] };

  const usable = Math.max(1, height - top * 2 - gap * (chains.length - 1));
  const scale = usable / total;
  const xLeft = labelWidth;
  const xRight = width - labelWidth - NODE_WIDTH;

  const stack = (key) => {
    let y = top;
    return chains.map((chain) => {
      const size = chain[key] * scale;
      const node = { chain: chain.chain, y, height: size, value: chain[key] };
      y += size + gap;
      return node;
    });
  };
  const left = stack('outRune').map((node) => ({ ...node, x: xLeft, width: NODE_WIDTH }));
  const right = stack('inRune').map((node) => ({ ...node, x: xRight, width: NODE_WIDTH }));

  const order = new Map(chains.map((chain, index) => [chain.chain, index]));
  const leftCursor = new Map(left.map((node) => [node.chain, node.y]));
  const rightCursor = new Map(right.map((node) => [node.chain, node.y]));
  const curve = (xRight - xLeft - NODE_WIDTH) * 0.45;

  // Stack ribbons in destination order on the left and source order on the
  // right so ribbons leaving or entering one bar never cross each other.
  const bySource = [...(data.flows || [])]
    .filter((flow) => flow.rune > 0 && order.has(flow.from) && order.has(flow.to))
    .sort((a, b) => order.get(a.from) - order.get(b.from) || order.get(a.to) - order.get(b.to));
  const startY = new Map();
  for (const flow of bySource) {
    const size = flow.rune * scale;
    startY.set(`${flow.from}>${flow.to}`, leftCursor.get(flow.from) + size / 2);
    leftCursor.set(flow.from, leftCursor.get(flow.from) + size);
  }
  const byTarget = [...bySource]
    .sort((a, b) => order.get(a.to) - order.get(b.to) || order.get(a.from) - order.get(b.from));
  const ribbons = byTarget.map((flow) => {
    const size = flow.rune * scale;
    const y1 = startY.get(`${flow.from}>${flow.to}`);
    const y2 = rightCursor.get(flow.to) + size / 2;
    rightCursor.set(flow.to, rightCursor.get(flow.to) + size);
    const x1 = xLeft + NODE_WIDTH, x2 = xRight;
    return {
      ...flow,
      thickness: size,
      path: `M${x1.toFixed(1)} ${y1.toFixed(1)} C${(x1 + curve).toFixed(1)} ${y1.toFixed(1)} ${(x2 - curve).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
    };
  });

  return { width, height, left, right, ribbons };
}

/** Totals for one chain, in the unit the caller picks. */
export function chainFlowSummary(data, chain) {
  const row = (data?.chains || []).find((item) => item.chain === chain);
  if (!row) return null;
  const usd = row.outUsd !== null && row.outUsd !== undefined;
  const sent = usd ? row.outUsd : row.outRune;
  const received = usd ? row.inUsd : row.inRune;
  return { chain, unit: usd ? 'usd' : 'rune', sent, received, net: received - sent };
}

/** From × to matrix rows for the table view, in chain order. */
export function chainFlowMatrix(data) {
  const chains = (data?.chains || []).map((chain) => chain.chain);
  const lookup = new Map((data?.flows || []).map((flow) => [`${flow.from}>${flow.to}`, flow]));
  return {
    chains,
    rows: chains.map((from) => ({
      from,
      cells: chains.map((to) => lookup.get(`${from}>${to}`) || null)
    }))
  };
}
