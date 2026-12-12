<script>
  export let columns;
  export let sort;
  export let selectSort;
</script>

<!-- Keep every sort option available when the table drops columns. -->
<div class="compact-sort">
  <label>
    <span>Sort by</span>
    <select aria-label="Sort by" value={sort.column} on:change={(event) => selectSort(event.currentTarget.value)}>
      {#each columns as column}
        {#if column.sortable !== false}
          <option value={column.id}>{column.label}</option>
        {/if}
      {/each}
    </select>
  </label>
  <button
    type="button"
    aria-label={sort.direction === 'asc' ? 'Sort descending' : 'Sort ascending'}
    on:click={() => selectSort(sort.column)}
  >
    {sort.direction === 'asc' ? '↑ ASC' : '↓ DESC'}
  </button>
</div>

<style>
  .compact-sort { display: none; }

  @container (max-width: 900px) {
    .compact-sort {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      max-width: 100%;
      flex: 1 1 244px;
    }
    label {
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--term-text-3);
      font: 11px var(--term-font-mono);
      text-transform: uppercase;
    }
    select, button {
      min-height: 42px;
      border: 1px solid var(--term-border);
      border-radius: 0;
      padding: 4px 8px;
      background: var(--term-surface-deep);
      color: var(--term-text);
      font: 16px var(--term-font-mono);
      cursor: pointer;
    }
    select { min-width: 0; flex: 1; }
    button { font-size: 12px; color: var(--term-accent); }
  }
  @container (max-width: 340px) {
    label span { display: none; }
  }
</style>
