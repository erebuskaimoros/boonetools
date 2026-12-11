<script>
  import { createEventDispatcher } from 'svelte';

  export let tool = 'Thorfolio';
  /** @type {any} */
  export let exposure = null;
  export let resetLabel = 'try another address';
  export let checking = false;

  const dispatch = createEventDispatcher();

  $: operators = exposure?.operators || [];
  $: blockedAddresses = exposure?.blockedAddresses || [];
  $: isOperatorOnly = Boolean(exposure?.isOperatorOnly);
</script>

<section class="censor-block-page" role="alert" aria-live="polite">
  <div class="censor-block-shell">
    <div class="censor-block-cmd">
      <span class="prompt">$</span>
      <span class="cmd">access</span>
      <span class="arg">--denied · {tool.toLowerCase()}</span>
    </div>

    <div class="censor-block-card">
      <div class="censor-block-head">
        <span class="censor-badge">
          {isOperatorOnly ? '⚑ CENSORIOUS OPERATOR BLOCKED' : '⚑ CENSORIOUS NODE BOND DETECTED'}
        </span>
        <span class="censor-tool-tag">{tool.toUpperCase()} UNAVAILABLE</span>
      </div>

      <h1 class="censor-block-title">
        {isOperatorOnly ? 'CENSORIOUS NODE OPERATOR' : 'BONDED TO A CENSORIOUS NODE'}<span class="cursor">_</span>
      </h1>

      {#if isOperatorOnly}
        <p class="censor-block-lead">
          {blockedAddresses.length > 1 ? 'These addresses belong to flagged THORChain node operators' : 'This address is a flagged THORChain node operator'}
          that voted against permissionless trading.
        </p>

        <p class="censor-block-body">
          BooneTools does not serve Thorfolio or Bond Tracker information to node operators that voted to censor
          THORChain.
        </p>
      {:else}
        <p class="censor-block-lead">
          {blockedAddresses.length > 1 ? 'One or more of your tracked addresses are' : 'This address is'} currently an
          active bond provider to a THORChain node operated by a validator that voted against permissionless trading.
        </p>

        <p class="censor-block-body">
          BooneTools does not serve Thorfolio or Bond Tracker information to active bond providers of censoring nodes.
          Please consider unbonding and moving your bond to a node operator that does not censor THORChain.
        </p>
      {/if}

      {#if operators.length}
        <div class="censor-details">
          <div class="censor-details-label">FLAGGED OPERATOR{operators.length === 1 ? '' : 'S'}</div>
          <ul class="censor-op-list">
            {#each operators as op (op.operatorAddress)}
              <li class="censor-op-item">
                <div class="censor-op-row">
                  <span class="censor-op-id">.{op.shortOp}</span>
                  {#if op.nodes?.length}
                    <span class="censor-node-ids">
                      node{op.nodes.length === 1 ? '' : 's'}: {op.nodes.map((n) => `.${n.shortNode}`).join(', ')}
                    </span>
                  {/if}
                </div>
                {#if op.flag?.detail}
                  <p class="censor-op-reason">{op.flag.detail}</p>
                {/if}
              </li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if blockedAddresses.length}
        <div class="censor-addr-note">
          <span class="censor-addr-label">MATCHED ADDRESS{blockedAddresses.length === 1 ? '' : 'ES'}:</span>
          <span class="censor-addr-vals">
            {blockedAddresses.map((entry) => `.${entry.shortAddress}`).join(', ')}
          </span>
        </div>
      {/if}

      <div class="censor-actions">
        <a class="censor-btn accent" href="/operators">
          <span class="bracket">[</span><span class="key">O</span><span class="bracket">]</span>
          {isOperatorOnly ? 'view operators' : 'find a non-censoring operator'}
        </a>
        <a class="censor-btn" href="/nodes">
          <span class="bracket">[</span><span class="key">N</span><span class="bracket">]</span>
          view nodes
        </a>
        {#if !isOperatorOnly}
          <button class="censor-btn" type="button" disabled={checking} on:click={() => dispatch('recheck')}>
            <span class="bracket">[</span><span class="key">R</span><span class="bracket">]</span>
            {checking ? 'rechecking…' : 'recheck status'}
          </button>
        {/if}
        <button class="censor-btn" type="button" on:click={() => dispatch('reset')}>
          <span class="bracket">[</span><span class="key">X</span><span class="bracket">]</span>
          {resetLabel}
        </button>
      </div>
    </div>
  </div>
</section>

<style>
  .censor-block-page {
    width: 100%;
    max-width: 780px;
    margin: 28px auto 48px;
    padding: 0 16px;
    box-sizing: border-box;
    color: var(--term-text-body, #f5f5f5);
    font-family: 'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif;
  }

  .censor-block-shell {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .censor-block-cmd {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    color: var(--term-text-muted, #e0e0e0);
  }

  .censor-block-cmd .prompt {
    color: #ff6b78;
    font-weight: 700;
  }

  .censor-block-cmd .cmd {
    color: #ffffff;
    font-weight: 600;
  }

  .censor-block-cmd .arg {
    color: var(--term-text-dimmer, #c8c8c8);
  }

  .censor-block-card {
    background: #0a0a0a;
    border: 1px solid rgba(255, 107, 120, 0.45);
    border-left: 3px solid #ff6b78;
    padding: 24px 26px 26px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .censor-block-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
  }

  .censor-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border: 1px solid rgba(255, 107, 120, 0.65);
    background: rgba(255, 59, 77, 0.16);
    color: #ff6b78;
    font-family: 'JetBrains Mono', monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }

  .censor-tool-tag {
    font-family: 'JetBrains Mono', monospace;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.16em;
    color: var(--term-text-dimmest, #b4b4b4);
    text-transform: uppercase;
  }

  .censor-block-title {
    margin: 0;
    font-family: 'JetBrains Mono', monospace;
    font-size: clamp(20px, 3vw, 28px);
    font-weight: 800;
    line-height: 1.15;
    letter-spacing: 0.05em;
    color: #ffffff;
    text-transform: uppercase;
  }

  .censor-block-title .cursor {
    color: #ff6b78;
    margin-left: 2px;
  }

  .censor-block-lead {
    margin: 0;
    font-size: 15px;
    line-height: 1.6;
    color: #ffffff;
  }

  .censor-block-body {
    margin: 0;
    font-size: 14px;
    line-height: 1.65;
    color: var(--term-text-muted, #e0e0e0);
  }

  .censor-details {
    background: #060606;
    border: 1px solid #1a1a1a;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .censor-details-label {
    font-family: 'JetBrains Mono', monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.16em;
    color: #ff6b78;
    text-transform: uppercase;
  }

  .censor-op-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .censor-op-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 8px;
    border-top: 1px solid #151515;
  }

  .censor-op-item:first-child {
    padding-top: 0;
    border-top: 0;
  }

  .censor-op-row {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 10px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
  }

  .censor-op-id {
    color: #ff6b78;
    font-weight: 700;
  }

  .censor-node-ids {
    color: var(--term-text-dim, #d4d4d4);
    font-size: 11px;
  }

  .censor-op-reason {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
    color: var(--term-text-dimmer, #c8c8c8);
  }

  .censor-addr-note {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 8px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-dimmest, #b4b4b4);
  }

  .censor-addr-label {
    letter-spacing: 0.12em;
  }

  .censor-addr-vals {
    color: var(--term-text-secondary, #ececec);
  }

  .censor-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    padding-top: 6px;
    border-top: 1px solid #1a1a1a;
  }

  .censor-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 7px 12px;
    background: transparent;
    border: 1px solid #2a2a2a;
    color: #ececec;
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
    transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
  }

  .censor-btn .bracket {
    color: #b4b4b4;
  }

  .censor-btn .key {
    color: #18e078;
    font-weight: 700;
  }

  .censor-btn:hover:not(:disabled) {
    border-color: #18e078;
    color: #18e078;
    background: rgba(24, 224, 120, 0.06);
  }

  .censor-btn.accent {
    border-color: rgba(24, 224, 120, 0.55);
    background: rgba(24, 224, 120, 0.08);
    color: #ffffff;
  }

  .censor-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  @media (max-width: 600px) {
    .censor-block-card {
      padding: 18px 16px 20px;
    }
  }
</style>
