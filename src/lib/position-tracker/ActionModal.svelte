<script>
  import { createEventDispatcher, onMount } from 'svelte';
  import {
    planAddLiquidityAsset,
    planAddLiquidityRune,
    planBond,
    planBondYield,
    planClaimTcy,
    planStakeTcy,
    planUnbond,
    planUnstakeTcy,
    planWithdrawLiquidity
  } from './memos.js';
  import { pickSigner } from './actions-signer.js';
  import { fmtAmount, poolTicker, shortAddr, txUrl } from './format.js';
  import { bondYieldAssetOptions, loadBondYieldReview, recheckBondYieldBeforeSigning, requireBondYieldName } from './bond-yield.js';
  import { bondYieldNameFields, connectedBondYieldOwner, createBondYieldNameLookup, loadBondYieldName } from './bond-yield-names.js';
  import { findCensorBondTarget } from './model.js';
  import { midgard, thornode } from '../api/index.js';

  export let spec;
  export let accounts = [];
  export let market = { pools: [], prices: {} };
  export let gates = {};
  export let nodes = [];
  export let thorAddresses = [];

  const dispatch = createEventDispatcher();

  const TITLES = {
    bond: 'bond rune',
    unbond: 'unbond rune',
    'bond-yield': 'bond yield payouts',
    'lp-add': 'add liquidity',
    'lp-withdraw': 'withdraw liquidity',
    'tcy-stake': 'stake tcy',
    'tcy-unstake': 'unstake tcy',
    'tcy-claim': 'claim tcy'
  };
  const ROUTE_NOTE = {
    'thor-deposit': 'THORChain MsgDeposit signed by your THOR wallet',
    inbound: 'L1 send to the current Asgard inbound vault (router for EVM chains)',
    'inbound-dust': 'minimum L1 send to the inbound vault carrying the memo'
  };
  // Shown while the form can't produce a transaction yet, so a disabled sign button has a reason.
  const NEXT_STEP = {
    bond: 'Enter a node address and an amount to review the transaction.',
    unbond: 'Enter an amount to review the transaction.',
    'lp-add': 'Choose a pool and enter the amounts to review the transactions.',
    'tcy-stake': 'Enter an amount to review the transaction.'
  };

  /** Focus the first field still waiting for input when the form opens. */
  function focusFirstField(node) {
    const fields = [...node.querySelectorAll('input:not([readonly]):not([disabled]), select:not([disabled])')];
    /** @type {HTMLInputElement | HTMLSelectElement | undefined} */
    const field = fields.find((item) => !item.value) || fields[0];
    field?.focus();
  }

  const kind = spec.kind;
  const row = spec.row || null;

  // ---------- form state ----------
  let nodeAddress = spec.nodeAddress || '';
  let amount = '';
  let fallbackNodes = [];
  let censorChecked = false;
  let censorConfirmedNode = '';
  let lastCensorNodeKey = '';
  let assetAmount = '';
  let percent = kind === 'tcy-unstake' || kind === 'lp-withdraw' ? 100 : 50;
  let pool = spec.pool || '';
  let lpMode = row ? row.type : 'sym';
  let withdrawTarget = '';
  let claimDestination = thorAddresses[0] || '';
  let signerKeys = {};
  let payoutPercent = String((spec.bondYield?.bps ?? 0) / 100);
  const savedPayoutTarget = spec.bondYield?.target || '';
  let payoutMode = savedPayoutTarget && !(/^thor1/i.test(savedPayoutTarget) && savedPayoutTarget.length > 30) ? 'thorname' : 'provider';
  let payoutTarget = payoutMode === 'thorname' ? savedPayoutTarget : '';
  let payoutAsset = '';
  let payoutAddress = '';
  let acceptNameUpdate = false;
  let sentNameUpdate = '';
  let yieldCheckKey = '';
  let yieldCheckedKey = '';
  let yieldChecking = false;
  let yieldCheckError = '';
  let yieldDestination = null;
  let yieldRequestId = 0;
  let lastYieldKey = '';
  let nameLookup = null;
  let ownedNameChoice = '';
  let nameState = { owner: '', names: [], unavailableCount: 0, loading: false, error: '' };
  let payoutNameRecord = null;
  let payoutNameLoading = false;
  let payoutNameError = '';
  let payoutNameRequest = 0;

  onMount(() => {
    if (kind === 'bond' && (!Array.isArray(nodes) || !nodes.length)) {
      thornode.getNodes().then((list) => {
        if (Array.isArray(list) && list.length) fallbackNodes = list;
      }).catch(() => {});
    }
    if (kind !== 'bond-yield') return;
    nameLookup = createBondYieldNameLookup(midgard, thornode, (value) => nameState = value);
    if (payoutTarget) void loadPayoutName();
    return () => { nameLookup?.dispose(); payoutNameRequest++; };
  });
  $: nameOwner = kind === 'bond-yield' ? connectedBondYieldOwner(accounts, spec.owner) : '';
  $: if (nameLookup) void nameLookup.setOwner(nameOwner);
  $: selectedOwnedName = nameState.names.find((record) => record.name === ownedNameChoice && record.name === payoutTarget.trim().toLowerCase());
  $: verifiedPayoutName = payoutNameRecord?.name === payoutTarget.trim().toLowerCase() ? payoutNameRecord : null;

  let phase = 'form'; // form | signing | done
  let results = [];
  let signError = '';

  $: payoutAssets = bondYieldAssetOptions(market.pools || []);
  $: payoutChain = payoutAsset.split('.')[0];

  function fillPayoutName(record) {
    payoutNameRecord = record;
    const fields = bondYieldNameFields(record, payoutAssets);
    payoutTarget = fields.payoutTarget;
    payoutAsset = fields.payoutAsset;
    payoutAddress = fields.payoutAddress;
  }

  function choosePayoutName(name) {
    payoutNameRequest++;
    payoutNameLoading = false;
    payoutNameError = '';
    const record = nameState.names.find((item) => item.name === name);
    ownedNameChoice = record?.name || '';
    payoutNameRecord = null;
    if (!record) { payoutTarget = ''; payoutAsset = ''; payoutAddress = ''; return; }
    fillPayoutName(record);
  }

  async function loadPayoutName() {
    const id = ++payoutNameRequest;
    const target = payoutTarget.trim().toLowerCase();
    payoutNameLoading = true;
    payoutNameError = '';
    payoutNameRecord = null;
    try {
      const record = await loadBondYieldName(thornode, spec.owner, target);
      if (id === payoutNameRequest && payoutTarget.trim().toLowerCase() === target) fillPayoutName(record);
    } catch (error) {
      if (id === payoutNameRequest && payoutTarget.trim().toLowerCase() === target) payoutNameError = error.message;
    } finally {
      if (id === payoutNameRequest) payoutNameLoading = false;
    }
  }

  function choosePayoutAsset(asset) {
    payoutAsset = asset;
    payoutAddress = verifiedPayoutName
      ? bondYieldNameFields({ ...verifiedPayoutName, preferred_asset: asset }, payoutAssets).payoutAddress : '';
  }

  $: poolInfo = (market.pools || []).find((item) => item.asset === pool) || null;
  $: assetChain = pool ? pool.split('.')[0] : '';
  $: depthRatio = poolInfo && Number(poolInfo.balance_rune) > 0 ? Number(poolInfo.balance_asset) / Number(poolInfo.balance_rune) : 0;

  function owners() {
    if (row) return { THOR: row.runeAddress, [assetChain]: row.assetAddress };
    if (kind === 'tcy-claim') return { [spec.claim.chain]: spec.claim.address };
    return { THOR: spec.owner || '' };
  }

  // ---------- plan building ----------
  let plans = [];
  let formError = '';
  $: {
    try {
      formError = '';
      plans = buildPlans(kind, { nodeAddress, amount, assetAmount, percent, pool, lpMode, withdrawTarget, claimDestination, signerKeys, accounts, payoutPercent, payoutMode, payoutTarget, verifiedPayoutName });
    } catch (error) {
      plans = [];
      formError = error.message;
    }
  }

  function signerFor(plan, keys, list) {
    const key = keys[plan.chain];
    const chosen = key ? list.find((account) => `${account.provider}:${account.address}` === key) : null;
    return chosen || pickSigner(list, plan, owners()[plan.chain]);
  }

  function buildPlans(currentKind, form) {
    switch (currentKind) {
      case 'bond':
        if (!form.amount) return [];
        return [planBond({ nodeAddress: form.nodeAddress, amount: form.amount })];
      case 'unbond':
        if (!form.amount) return [];
        return [planUnbond({ nodeAddress: form.nodeAddress, amount: form.amount })];
      case 'bond-yield':
        if (Number(form.payoutPercent) > 0 && form.payoutMode === 'thorname') {
          if (!form.payoutTarget.trim()) return [];
          requireBondYieldName(form.payoutTarget);
          if (!form.verifiedPayoutName) return [];
        }
        return [planBondYield({ nodeAddress: form.nodeAddress, percent: form.payoutPercent,
          payoutTarget: form.payoutMode === 'provider' ? spec.owner : form.payoutTarget })];
      case 'lp-add': {
        if (!form.pool) return [];
        const thorSigner = signerFor({ chain: 'THOR' }, form.signerKeys, form.accounts);
        const assetSigner = signerFor({ chain: form.pool.split('.')[0] }, form.signerKeys, form.accounts);
        const runePaired = row?.assetAddress || assetSigner?.address || '';
        const thorPaired = row?.runeAddress || thorSigner?.address || '';
        if (form.lpMode === 'rune') {
          return form.amount ? [planAddLiquidityRune({ pool: form.pool, amount: form.amount })] : [];
        }
        if (form.lpMode === 'asset') {
          return form.assetAmount ? [planAddLiquidityAsset({ pool: form.pool, amount: form.assetAmount })] : [];
        }
        if (!form.amount || !form.assetAmount) return [];
        if (!runePaired) throw new Error(`Connect a ${form.pool.split('.')[0]} account to pair the asset side`);
        if (!thorPaired) throw new Error('Connect a THOR account to pair the RUNE side');
        return [
          planAddLiquidityRune({ pool: form.pool, amount: form.amount, pairedAddress: runePaired }),
          planAddLiquidityAsset({ pool: form.pool, amount: form.assetAmount, pairedThorAddress: thorPaired })
        ];
      }
      case 'lp-withdraw':
        return [planWithdrawLiquidity({ pool: form.pool, percent: form.percent, side: row?.type === 'asset' ? 'asset' : 'rune', target: form.withdrawTarget })];
      case 'tcy-stake':
        return form.amount ? [planStakeTcy({ amount: form.amount })] : [];
      case 'tcy-unstake':
        return [planUnstakeTcy({ percent: form.percent })];
      case 'tcy-claim':
        if (!form.claimDestination) throw new Error('Track or connect a thor1 address to receive the TCY');
        return [planClaimTcy({ chain: spec.claim.chain, thorAddress: form.claimDestination })];
      default:
        return [];
    }
  }

  $: effectiveNodes = Array.isArray(nodes) && nodes.length ? nodes : fallbackNodes;
  $: normalizedBondNode = kind === 'bond' ? nodeAddress.trim().toLowerCase() : '';
  $: censorTarget = kind === 'bond' ? findCensorBondTarget(nodeAddress, effectiveNodes) : null;
  $: if (normalizedBondNode !== lastCensorNodeKey) {
    lastCensorNodeKey = normalizedBondNode;
    censorChecked = false;
    censorConfirmedNode = '';
  }
  $: censorConfirmed = !censorTarget || (censorChecked && censorConfirmedNode === normalizedBondNode);

  function confirmCensorBond() {
    if (!censorTarget || !censorChecked) return;
    censorConfirmedNode = normalizedBondNode;
  }

  // ---------- review checks ----------
  $: yieldCheckKey = kind === 'bond-yield' && plans[0]
    ? `${plans[0].memo}|${signerFor(plans[0], signerKeys, accounts)?.address || ''}|${payoutMode}|${payoutAsset}|${payoutAddress}` : '';
  $: if (yieldCheckKey !== lastYieldKey) {
    lastYieldKey = yieldCheckKey;
    yieldDestination = null;
    yieldCheckError = '';
    acceptNameUpdate = false;
  }
  $: reviewPlans = kind === 'bond-yield' && yieldDestination?.setupPlan ? [yieldDestination.setupPlan] : plans;
  $: reviews = reviewPlans.map((plan) => {
    const signer = signerFor(plan, signerKeys, accounts);
    const options = accounts.filter((account) => account.network === plan.chain);
    const owner = owners()[plan.chain];
    const warnings = [];
    let blocked = '';
    if (!signer) blocked = `Connect a wallet with a ${plan.chain} account to sign this.`;
    const mustOwn = ['unbond', 'bond-yield', 'bond-yield-asset', 'lp-withdraw', 'tcy-unstake', 'tcy-claim'].includes(plan.action);
    if (signer && owner && signer.address.toLowerCase() !== owner.toLowerCase()) {
      if (mustOwn) blocked = `This position belongs to …${owner.slice(-4)}, but the connected ${plan.chain} account is …${signer.address.slice(-4)}.`;
      else warnings.push(`Signing from …${signer.address.slice(-4)}, not the tracked …${owner.slice(-4)}.`);
    }
    if (plan.action === 'bond' && signer) {
      const targetAddr = plan.memo.split(':')[1]?.toLowerCase() || '';
      const node = effectiveNodes.find((item) => String(item.node_address || '').toLowerCase() === targetAddr);
      const listed = node?.bond_providers?.providers?.some((provider) => provider.bond_address === signer.address);
      if (!node) warnings.push('This node is not in the current node list; double-check the address.');
      else if (!listed && node.node_operator_address !== signer.address) {
        warnings.push('This address is not a whitelisted bond provider on the node. THORChain will refund the bond unless the operator adds it first.');
      }
    }
    if (plan.action === 'bond' && censorTarget && !censorConfirmed) {
      blocked = 'Check the box and click the confirmation button acknowledging this node operator voted against permissionless THORChain before signing.';
    }
    if (plan.action === 'unbond' && spec.nodeStatus === 'Active') {
      warnings.push('The node is Active. THORChain only releases bond from Standby nodes, so this will likely be refunded until the node churns out.');
    }
    if ((plan.action === 'bond-yield' || plan.action === 'bond-yield-asset') && !blocked) {
      if (!yieldDestination || yieldCheckedKey !== yieldCheckKey) {
        blocked = yieldChecking ? 'Checking payout settings…' : yieldCheckError || gates.bondYieldReason || 'Check payout settings before signing.';
      }
      if (plan.action === 'bond-yield-asset') {
        if (!acceptNameUpdate) blocked = 'Confirm the THORName change before signing.';
        if (sentNameUpdate === plan.memo) blocked = 'Waiting for the THORName update to confirm. Check payout settings again shortly.';
        warnings.push('This transaction updates your THORName only. Once confirmed, review and sign the bond payout configuration separately. A normal RUNE network fee applies to each transaction.');
      } else {
        warnings.push('This changes future reward payouts. Existing bond and already-accrued rewards stay bonded. Your wallet charges the normal RUNE network fee.');
      }
    }
    if (gates.globalHalt) blocked = 'THORChain is halted by mimir right now.';
    if (plan.action.startsWith('lp-') && gates.lpPaused) blocked = 'Liquidity actions are paused by mimir.';
    if (plan.route !== 'thor-deposit') warnings.push('Your wallet will add the network fee for this chain.');
    return { plan, signer, options, warnings, blocked };
  });
  $: canSign = phase === 'form' && reviews.length > 0 && reviews.every((review) => !review.blocked) && (!censorTarget || censorConfirmed);

  async function checkYield() {
    const plan = plans[0];
    const signer = plan && signerFor(plan, signerKeys, accounts);
    if (!plan || !signer) return;
    const id = ++yieldRequestId;
    const key = yieldCheckKey;
    yieldChecking = true;
    yieldCheckError = '';
    yieldCheckedKey = '';
    yieldDestination = null;
    acceptNameUpdate = false;
    try {
      if (plan.bps > 0 && payoutMode === 'thorname' && (!payoutAsset || !payoutAddress.trim())) {
        throw new Error('Choose a payout asset and enter its receiving address.');
      }
      const result = await loadBondYieldReview(thornode, { plan, owner: spec.owner, signer: signer.address,
        preferredAsset: plan.bps > 0 && payoutMode === 'thorname' ? payoutAsset : '',
        payoutAddress: plan.bps > 0 && payoutMode === 'thorname' ? payoutAddress : '' });
      if (id === yieldRequestId && key === yieldCheckKey) {
        yieldCheckedKey = key;
        yieldDestination = result;
      }
    } catch (error) {
      if (id === yieldRequestId && key === yieldCheckKey) yieldCheckError = error.message;
    } finally {
      if (id === yieldRequestId) yieldChecking = false;
    }
  }

  function selectSigner(chain, value) {
    signerKeys = { ...signerKeys, [chain]: value };
  }

  function matchRatio() {
    if (!depthRatio) return;
    const rune = Number(amount);
    if (rune > 0) assetAmount = String(Number((rune * depthRatio).toFixed(8)));
  }

  function setMax() {
    if (spec.max) amount = String(Number(Number(spec.max).toFixed(8)));
  }

  async function sign() {
    if (!canSign) return;
    const submittedReviews = [...reviews];
    phase = 'signing';
    signError = '';
    results = reviews.map((review) => ({ title: review.plan.title, status: 'queued', hash: '', note: '' }));
    let actions;
    try {
      actions = await import('./actions.js');
    } catch (error) {
      signError = `Wallet support failed to load: ${error.message}`;
      phase = 'form';
      return;
    }
    for (let index = 0; index < submittedReviews.length; index += 1) {
      const { plan, signer } = submittedReviews[index];
      results[index] = { ...results[index], status: 'signing', note: 'Preparing transaction…' };
      try {
        if (plan.action === 'bond-yield' || plan.action === 'bond-yield-asset') {
          await recheckBondYieldBeforeSigning(thornode, { plan: plans[0], owner: spec.owner, signer: signer.address,
            preferredAsset: plans[0].bps > 0 && payoutMode === 'thorname' ? payoutAsset : '',
            payoutAddress: plans[0].bps > 0 && payoutMode === 'thorname' ? payoutAddress : '' }, yieldDestination);
        }
        const hash = await actions.executePlan(plan, signer, {
          onStatus: (note) => { results[index] = { ...results[index], note }; }
        });
        results[index] = { ...results[index], status: 'sent', hash: String(hash || ''), note: '' };
        if (plan.action === 'bond-yield-asset') sentNameUpdate = plan.memo;
        if (plan.action === 'bond-yield') sentNameUpdate = '';
      } catch (error) {
        results[index] = { ...results[index], status: 'failed', note: error?.message || String(error) };
        signError = 'Stopped. Nothing after the failed step was sent.';
        phase = 'done';
        dispatch('submitted');
        return;
      }
    }
    phase = 'done';
    dispatch('submitted');
  }

  async function continueYield() {
    phase = 'form';
    yieldDestination = null;
    yieldCheckedKey = '';
    acceptNameUpdate = false;
    signError = '';
    await checkYield();
  }

  function close() {
    if (phase === 'signing') return;
    dispatch('close');
  }

  function onKeydown(event) {
    if (event.defaultPrevented || document.querySelector('.ptrack-modal-backdrop.wallet-modal')) return;
    if (event.key === 'Escape') close();
  }
</script>

<svelte:window on:keydown={onKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
<div class="ptrack-modal-backdrop" class:bond-yield-modal={kind === 'bond-yield'} on:click|self={close}>
  <div class="ptrack-modal wide" role="dialog" aria-modal="true" aria-label={TITLES[kind]}>
    <div class="modal-head">
      <span><span class="prompt">$</span> {TITLES[kind]}{pool ? ` --pool ${poolTicker(pool)}` : ''}</span>
      <button class="chip-x" aria-label="Close" on:click={close} disabled={phase === 'signing'}>×</button>
    </div>

    {#if phase === 'form'}
      <div class="modal-section form-grid" use:focusFirstField>
        {#if kind === 'bond' || kind === 'unbond'}
          <label class="field">
            <span class="modal-label">node address</span>
            <input class="field-input" bind:value={nodeAddress} placeholder="thor1… node address" spellcheck="false" readonly={kind === 'unbond'} />
          </label>
          <label class="field">
            <span class="modal-label">amount (rune){#if spec.max} · bonded {fmtAmount(spec.max, 2)}{/if}</span>
            <div class="field-row">
              <input class="field-input" bind:value={amount} inputmode="decimal" placeholder="0.0" />
              {#if spec.max}<button class="row-btn" type="button" on:click={setMax}>max</button>{/if}
            </div>
          </label>
          {#if kind === 'bond' && censorTarget}
            <div class="censor-bond-gate" class:confirmed={censorConfirmed} role="alert">
              <div class="censor-gate-head">
                <span class="censor-gate-badge">⚑ CENSOR OPERATOR</span>
                <span class="censor-gate-op" title={censorTarget.operatorAddress}>.{censorTarget.flag.shortOp}</span>
              </div>
              <p class="censor-gate-copy">
                This node is operated by <strong>.{censorTarget.flag.shortOp}</strong>, who voted against permissionless THORChain.
                {censorTarget.flag.detail}
              </p>
              <label class="censor-confirm-check">
                <input
                  type="checkbox"
                  bind:checked={censorChecked}
                  on:change={() => { if (!censorChecked) censorConfirmedNode = ''; }}
                />
                <span>I understand that this node operator voted against permissionless THORChain.</span>
              </label>
              {#if censorConfirmed}
                <div class="censor-gate-acked">
                  ✓ Confirmed — you acknowledged this NO voted against permissionless THORChain.
                </div>
              {:else}
                <button
                  type="button"
                  class="bracket-btn censor-confirm-btn"
                  disabled={!censorChecked}
                  on:click={confirmCensorBond}
                >
                  <span class="bracket">[</span><span class="key">!</span><span class="bracket">]</span>
                  I understand this NO voted against permissionless
                </button>
              {/if}
            </div>
          {/if}
        {/if}

        {#if kind === 'bond-yield'}
          <p class="hint">Choose how much of each future reward is paid out. The remainder is added to your bond. Existing bond and accrued rewards stay bonded. If a payout fails, that reward is rebonded.</p>
          <p class="hint">Provider <span title={spec.owner}>{shortAddr(spec.owner, 4, 4)}</span> · node <span title={nodeAddress}>{shortAddr(nodeAddress, 4, 4)}</span> · currently {fmtAmount((spec.bondYield?.bps ?? 0) / 100, 2)}% payout.</p>
          <label class="field">
            <span class="modal-label">payout percentage</span>
            <input class="field-input" bind:value={payoutPercent} inputmode="decimal" placeholder="0–100" />
          </label>
          <div class="seg">
            {#each [0, 25, 50, 100] as value}
              <button class="seg-btn" type="button" class:active={Number(payoutPercent) === value} on:click={() => payoutPercent = String(value)}>{value === 0 ? 'off' : `${value}%`}</button>
            {/each}
          </div>
          {#if plans[0]}
            <p class="hint">{plans[0].bps / 100}% paid out · {(10000 - plans[0].bps) / 100}% rebonded.</p>
          {/if}
          <label class="field">
            <span class="modal-label">payout destination</span>
            <select class="field-input" bind:value={payoutMode} disabled={!(Number(payoutPercent) > 0)}>
              <option value="provider">RUNE → bond provider address</option>
              <option value="thorname">Stream to THORName</option>
            </select>
          </label>
          {#if Number(payoutPercent) > 0}
            {#if payoutMode !== 'provider'}
              <div class="field">
                <label class="modal-label" for="payout-owned-name">your thornames</label>
                <div class="field-row">
                  <select id="payout-owned-name" class="field-input" value={selectedOwnedName?.name || ''} on:change={(event) => choosePayoutName(event.currentTarget.value)} disabled={!nameState.names.length}>
                    <option value="">{nameState.loading ? 'looking up your THORNames…' : 'enter manually'}</option>
                    {#each nameState.names as record (record.name)}
                      <option value={record.name}>{record.name} · {record.preferred_asset && record.preferred_asset !== '.' ? record.preferred_asset : 'RUNE'}</option>
                    {/each}
                  </select>
                  <button class="row-btn" type="button" aria-label="Refresh owned THORNames" disabled={!nameOwner || nameState.loading} on:click={() => nameLookup?.setOwner(nameOwner, { refresh: true })}>refresh</button>
                </div>
              </div>
              {#if !nameOwner}
                <p class="hint">Connect provider …{spec.owner.slice(-4)} to find its THORNames automatically.</p>
              {:else if nameState.error}
                <p class="hint warn-text" role="status">{nameState.error}</p>
              {:else if !nameState.loading && !nameState.names.length && !nameState.unavailableCount}
                <p class="hint" role="status">No active THORNames found for provider …{spec.owner.slice(-4)}. You can enter a recently registered name manually.</p>
              {/if}
              {#if nameState.unavailableCount}
                <p class="hint warn-text" role="status">{nameState.unavailableCount} name(s) could not be verified. Refresh or enter a name manually.</p>
              {/if}
              {#if !selectedOwnedName}
                <div class="field">
                  <label class="modal-label" for="payout-manual-name">provider-owned thorname</label>
                  <div class="field-row">
                    <input id="payout-manual-name" class="field-input" bind:value={payoutTarget} on:input={() => payoutNameError = ''} placeholder="your registered THORName" spellcheck="false" autocomplete="off" />
                    <button class="row-btn" type="button" disabled={!payoutTarget.trim() || payoutNameLoading} on:click={loadPayoutName}>{payoutNameLoading ? 'loading…' : 'load name'}</button>
                  </div>
                </div>
              {/if}
              {#if payoutNameError}<p class="hint err-text" role="status">{payoutNameError}</p>{/if}
            {/if}
            {#if payoutMode === 'thorname' && verifiedPayoutName}
              <label class="field">
                <span class="modal-label">payout asset</span>
                <select class="field-input" value={payoutAsset} on:change={(event) => choosePayoutAsset(event.currentTarget.value)}>
                  <option value="">select an asset</option>
                  <option value="THOR.RUNE">RUNE</option>
                  {#each payoutAssets as asset (asset)}
                    <option value={asset}>{asset}</option>
                  {/each}
                </select>
              </label>
              {#if !payoutAssets.length}<p class="hint warn-text">No other payout assets loaded. Refresh the portfolio to try again.</p>{/if}
              <label class="field">
                <span class="modal-label">{payoutChain || 'asset chain'} receiving address</span>
                <input class="field-input" bind:value={payoutAddress} placeholder={payoutChain ? `${payoutChain} mainnet address` : 'Choose an asset first'} disabled={!payoutAsset} spellcheck="false" autocomplete="off" />
              </label>
              <p class="hint">Choose the asset and receiving address for {verifiedPayoutName.name}. Any name update is reviewed and confirmed before enabling bond payouts.</p>
              {#if payoutAsset === 'THOR.RUNE'}
                <p class="hint">RUNE goes to this name’s THOR receiving address without a swap.</p>
              {:else}
                <p class="hint">Rewards accumulate as RUNE in the THORName collector, then swap and pay out when its threshold is reached. Swap and outbound fees apply; unavailable routes can delay payment.</p>
              {/if}
            {:else if payoutMode === 'thorname'}
              <p class="hint">Choose a THORName or load one manually to see its payout asset and receiving address.</p>
            {:else}
              <p class="hint">RUNE goes directly to provider …{spec.owner.slice(-4)}, replacing any previously configured destination.</p>
            {/if}
          {:else if plans[0]}
            <p class="hint">Turning payouts off rebonds all future rewards and clears the saved destination. Choose a payout percentage above zero to select a currency and destination.</p>
          {/if}
          {#if !gates.bondYieldEnabled && !yieldDestination}<p class="hint warn-text">{gates.bondYieldReason || 'Checking network activation…'}</p>{/if}
        {/if}

        {#if kind === 'lp-add'}
          <label class="field">
            <span class="modal-label">pool</span>
            <select class="field-input" bind:value={pool} disabled={!!row}>
              <option value="">select a pool</option>
              {#each market.pools as item (item.asset)}
                <option value={item.asset}>{poolTicker(item.asset)} · {item.asset}</option>
              {/each}
            </select>
          </label>
          <div class="field">
            <span class="modal-label">deposit type{row ? ' (matches the existing position)' : ''}</span>
            <div class="seg">
              {#each [['sym', 'symmetric'], ['rune', 'rune only'], ['asset', 'asset only']] as [value, label]}
                <button type="button" class="seg-btn" class:active={lpMode === value} disabled={!!row && row.type !== value} on:click={() => (lpMode = value)}>{label}</button>
              {/each}
            </div>
          </div>
          {#if lpMode !== 'asset'}
            <label class="field">
              <span class="modal-label">rune amount</span>
              <input class="field-input" bind:value={amount} inputmode="decimal" placeholder="0.0" on:input={() => lpMode === 'sym' && matchRatio()} />
            </label>
          {/if}
          {#if lpMode !== 'rune'}
            <label class="field">
              <span class="modal-label">{pool ? poolTicker(pool) : 'asset'} amount{#if lpMode === 'sym' && depthRatio} · pool ratio filled in{/if}</span>
              <input class="field-input" bind:value={assetAmount} inputmode="decimal" placeholder="0.0" />
            </label>
          {/if}
          {#if lpMode === 'sym'}
            <p class="hint">Symmetric adds send two transactions: RUNE from your THOR wallet, then the asset from its chain. THORChain holds the first side as pending until the second arrives.</p>
          {/if}
        {/if}

        {#if kind === 'lp-withdraw'}
          <div class="field">
            <span class="modal-label">withdraw {percent}% of {poolTicker(pool)}</span>
            <input class="range" type="range" min="1" max="100" step="1" bind:value={percent} />
            <div class="seg">
              {#each [25, 50, 75, 100] as value}
                <button type="button" class="seg-btn" class:active={Number(percent) === value} on:click={() => (percent = value)}>{value}%</button>
              {/each}
            </div>
            {#if row}
              <p class="hint">≈ {fmtAmount(row.runeRedeem * percent / 100, 2)} RUNE + {fmtAmount(row.assetRedeem * percent / 100, 6)} {poolTicker(pool)} at current depth, before outbound fees.</p>
            {/if}
          </div>
          {#if row?.type === 'sym'}
            <div class="field">
              <span class="modal-label">receive as</span>
              <div class="seg">
                {#each [['', 'both sides'], ['rune', 'all rune'], ['asset', `all ${poolTicker(pool)}`]] as [value, label]}
                  <button type="button" class="seg-btn" class:active={withdrawTarget === value} on:click={() => (withdrawTarget = value)}>{label}</button>
                {/each}
              </div>
            </div>
          {/if}
        {/if}

        {#if kind === 'tcy-stake'}
          <label class="field">
            <span class="modal-label">amount (tcy){#if spec.max} · in wallet {fmtAmount(spec.max, 2)}{/if}</span>
            <div class="field-row">
              <input class="field-input" bind:value={amount} inputmode="decimal" placeholder="0.0" />
              {#if spec.max}<button class="row-btn" type="button" on:click={setMax}>max</button>{/if}
            </div>
          </label>
        {/if}

        {#if kind === 'tcy-unstake'}
          <div class="field">
            <span class="modal-label">unstake {percent}% · ≈ {fmtAmount((spec.max || 0) * percent / 100, 2)} TCY</span>
            <input class="range" type="range" min="1" max="100" step="1" bind:value={percent} />
          </div>
        {/if}

        {#if kind === 'tcy-claim'}
          <p class="hint">Claiming {fmtAmount(spec.claim.amount, 2)} TCY owed to {shortAddr(spec.claim.address)} ({spec.claim.asset}).</p>
          <label class="field">
            <span class="modal-label">send tcy to</span>
            <select class="field-input" bind:value={claimDestination}>
              {#each thorAddresses as address}
                <option value={address}>{shortAddr(address, 10, 6)}</option>
              {/each}
            </select>
          </label>
        {/if}
      </div>

      {#if formError}<p class="hint err-text pad">{formError}</p>
      {:else if !reviews.length && NEXT_STEP[kind]}<p class="hint pad">{NEXT_STEP[kind]}</p>{/if}

      {#if reviews.length}
        <div class="modal-section">
          <h3 class="modal-label">review</h3>
          {#each reviews as review, index (index)}
            <div class="review">
              <div class="review-title">{reviews.length > 1 ? `${index + 1}/${reviews.length} · ` : ''}{review.plan.title}</div>
              <dl class="review-grid">
                <dt>signer</dt>
                <dd>
                  {#if review.options.length > 1}
                    <select class="field-input slim" value={review.signer ? `${review.signer.provider}:${review.signer.address}` : ''} on:change={(event) => selectSigner(review.plan.chain, event.currentTarget.value)}>
                      {#each review.options as option}
                        <option value={`${option.provider}:${option.address}`}>{option.provider.toLowerCase()} · {shortAddr(option.address, 10, 6)}</option>
                      {/each}
                    </select>
                  {:else if review.signer}
                    {review.signer.provider.toLowerCase()} · <span title={review.signer.address}>{shortAddr(review.signer.address, 10, 6)}</span>
                  {:else}
                    <span class="err-text">no {review.plan.chain} account connected</span>
                  {/if}
                </dd>
                <dt>sends</dt>
                <dd>{review.plan.route === 'inbound-dust' ? 'dust amount' : `${review.plan.amount} ${review.plan.asset}`}</dd>
                <dt>memo</dt>
                <dd><code class="inline-code">{review.plan.memo}</code></dd>
                <dt>route</dt>
                <dd>{ROUTE_NOTE[review.plan.route]}</dd>
                {#if (review.plan.action === 'bond-yield' || review.plan.action === 'bond-yield-asset') && yieldDestination}
                  <dt>payout</dt>
                  <dd>{plans[0]?.bps === 0 ? 'Disabled; all rewards rebond' : `${plans[0]?.bps / 100}% in ${yieldDestination.asset} → ${yieldDestination.destination}`}</dd>
                  {#if yieldDestination.thorname}
                    <dt>thorname</dt><dd>{yieldDestination.thorname} · collector payouts</dd>
                  {/if}
                  {#if yieldDestination.setupPlan}
                    <dt>current asset</dt><dd>{yieldDestination.currentAsset || 'RUNE'}</dd>
                    <dt>current {payoutChain} address</dt><dd>{yieldDestination.currentDestination || 'No alias for this chain'}</dd>
                  {/if}
                {/if}
              </dl>
              {#if review.plan.action === 'bond-yield-asset'}
                <label class="hint name-update-confirm">
                  <input type="checkbox" bind:checked={acceptNameUpdate} />
                  <span>I understand this changes the THORName’s preferred asset for all its collector payouts and its {payoutChain} receiving address for anyone using this name.</span>
                </label>
              {/if}
              {#each review.warnings as warning}<p class="hint warn-text">⚠ {warning}</p>{/each}
              {#if review.blocked}<p class="hint err-text">✕ {review.blocked}</p>{/if}
            </div>
          {/each}
        </div>
      {/if}

      <div class="modal-actions">
        {#if kind === 'bond-yield'}
          <button class="bracket-btn" disabled={yieldChecking || !plans.length || !reviews[0]?.signer} on:click={checkYield}>
            {yieldChecking ? 'checking…' : 'check payout settings'}
          </button>
        {/if}
        {#if !accounts.length || reviews.some((review) => !review.signer)}
          <button class="bracket-btn" on:click={() => dispatch('connect')}>
            <span class="bracket">[</span><span class="key">W</span><span class="bracket">]</span> connect wallet
          </button>
        {/if}
        <button class="bracket-btn primary" disabled={!canSign} on:click={sign}>
          <span class="bracket">[</span><span class="key">S</span><span class="bracket">]</span>
          {yieldDestination?.setupPlan ? 'update THORName in wallet' : reviews.length > 1 ? `sign ${reviews.length} transactions` : 'sign in wallet'}
        </button>
      </div>
    {:else}
      <div class="modal-section">
        {#each results as result, index (index)}
          <div class="review">
            <div class="review-title">
              <span class="pill" class:ok={result.status === 'sent'} class:warn={result.status === 'signing' || result.status === 'queued'} class:err={result.status === 'failed'}>{result.status}</span>
              {result.title}
            </div>
            {#if result.note}<p class="hint" class:err-text={result.status === 'failed'}>{result.note}</p>{/if}
            {#if result.hash}
              <p class="hint">tx <a href={txUrl(result.hash)} target="_blank" rel="noopener noreferrer">{shortAddr(result.hash, 10, 8)}</a> · positions refresh shortly after THORChain observes it</p>
            {/if}
          </div>
        {/each}
        {#if signError}<p class="hint err-text">{signError}</p>{/if}
        {#if sentNameUpdate && !signError}
          <p class="hint">THORName update submitted. After it confirms, check the settings again to review and sign the bond payout configuration.</p>
        {/if}
      </div>
      <div class="modal-actions">
        {#if sentNameUpdate && phase === 'done'}
          <button class="bracket-btn primary" on:click={continueYield}>check confirmation & continue</button>
        {/if}
        <button class="bracket-btn" disabled={phase === 'signing'} on:click={close}>
          <span class="bracket">[</span><span class="key">esc</span><span class="bracket">]</span> close
        </button>
      </div>
    {/if}
  </div>
</div>
