// Keep a stable column order as the matrix narrows. A sort on a secondary
// metric replaces the lowest priority field while keeping the row identity.
export function compactTableLayout(columns, width, sortColumn, priority) {
  if (width > 900) return { visible: columns, details: [] };

  const capacity = width >= 610 ? 6 : width >= 490 ? 5 : width >= 345 ? 4 : 3;
  const available = new Set(columns.map(({ id }) => id));
  const selected = priority.filter(id => available.has(id)).slice(0, capacity);
  if (available.has(sortColumn) && !selected.includes(sortColumn)) {
    selected[selected.length - 1] = sortColumn;
  }

  return {
    visible: columns.filter(({ id }) => selected.includes(id)),
    details: columns.filter(({ id }) => !selected.includes(id))
  };
}
