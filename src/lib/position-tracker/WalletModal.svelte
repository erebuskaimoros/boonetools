<script>
  import { tick } from 'svelte';
  import { walletAccounts, connectedWallets } from '../limit-orders/store.js';
  import { walletConnectEnabled } from '../limit-orders/wallet-config.js';
  import { shortAddr } from './format.js';
  import {
    CHAIN_META,
    LEDGER_EVM_CHAINS,
    TRACKED_CHAINS,
    WALLETS,
    buildLedgerDerivationPath,
    describeLedgerError,
    getLedgerDerivationPresets,
    keystorePathPreview,
    normalizeSeedPhrase,
    orderWallets,
    parseCustomDerivationPath,
    parseDerivationIndex,
    parseKeystoreJson,
    resolveLedgerConnectChains,
    resolveLedgerTargets
  } from './wallet-modal.js';

  export let open = false;

  let walletModule = null;
  let walletLoading = false;
  let selected = null;
  let chains = [];

  // Ledger state
  let ledgerTarget = 'THOR';
  let ledgerPresetId = 'thor_default';
  let ledgerIndexInput = '0';
  let ledgerCustomPath = "m/44'/931'/0'/0/0";

  // Keystore state
  let keystoreMode = 'file'; // 'file' | 'phrase'
  let keystoreFileName = '';
  let keystoreData = null;
  let keystorePassword = '';
  let showPassword = false;
  let draggingKeystore = false;
  let phrase = '';
  let keystoreIndexInput = '0';
  let fileInput;

  // Connection state
  let connecting = false;
  let connectingLabel = '';
  let error = '';
  let notice = '';
  let noticeTone = 'ok'; // 'ok' | 'warn'
  let pairing = false;
  let connectButton;
  let wasOpen = false;
  let chainsSeededFor = '';

  $: if (open && !walletModule && !walletLoading) loadModule();
  $: if (open && walletModule && walletConnectEnabled()) walletModule.preloadWalletConnect();

  $: visibleWallets = WALLETS.filter((wallet) => wallet.kind !== 'remote' || walletConnectEnabled());
  $: connectedSet = new Set($connectedWallets);
  $: availableSet = new Set(
    visibleWallets
      .filter((wallet) => (walletModule ? walletModule.isWalletAvailable(wallet.option) : false))
      .map((wallet) => wallet.option)
  );
  $: orderedWallets = orderWallets(visibleWallets, { availableSet, connectedSet });

  // On desktop, pre-select the top wallet when opening fresh so the two-pane view is immediately actionable.
  $: if (open && !wasOpen) {
    wasOpen = true;
    if (!selected && typeof window !== 'undefined' && window.innerWidth >= 680 && orderedWallets.length) {
      choose(orderedWallets[0]);
    }
  } else if (!open && wasOpen) {
    wasOpen = false;
  }

  // Once walletModule finishes loading, seed default chains once for the selected wallet.
  $: if (open && walletModule && selected && selected.kind !== 'ledger' && chainsSeededFor !== selected.option) {
    const opts = supportedFor(selected, walletModule);
    if (opts.length) {
      chains = [...opts];
      chainsSeededFor = selected.option;
    }
  }

  $: supported = selected && walletModule ? supportedFor(selected, walletModule) : [];
  $: ledgerTargets = walletModule ? resolveLedgerTargets(walletModule.supportedChains.LEDGER || []) : ['THOR', 'EVM', 'BTC'];
  $: ledgerPresets = getLedgerDerivationPresets(ledgerTarget);
  $: ledgerIndex = parseDerivationIndex(ledgerIndexInput);
  $: ledgerResolved = ledgerPresetId === 'custom'
    ? parseCustomDerivationPath(ledgerCustomPath)
    : (() => {
        const built = buildLedgerDerivationPath(ledgerPresetId, ledgerIndex);
        return built ? { ...built, error: '' } : { pathArray: null, pathString: '', error: 'Select a derivation path.' };
      })();
  $: ledgerConnectChains = walletModule ? resolveLedgerConnectChains(ledgerTarget, walletModule.supportedChains.LEDGER || []) : [];

  $: keystoreIndex = parseDerivationIndex(keystoreIndexInput);
  $: phraseCheck = normalizeSeedPhrase(phrase);

  $: canConnect = (() => {
    if (!selected || !walletModule || connecting) return false;
    if (selected.kind === 'ledger') {
      return ledgerConnectChains.length > 0 && Array.isArray(ledgerResolved.pathArray) && !ledgerResolved.error;
    }
    if (selected.kind === 'keystore') {
      if (!chains.length) return false;
      return keystoreMode === 'file'
        ? Boolean(keystoreData && keystorePassword.length > 0)
        : phraseCheck.validLength;
    }
    return chains.length > 0;
  })();

  $: connectLabel = (() => {
    if (connecting) return connectingLabel || 'connecting…';
    if (!selected) return 'connect';
    if (selected.kind === 'ledger') {
      const targetLabel = ledgerTarget === 'EVM' ? `${ledgerConnectChains.length} EVMs` : ledgerTarget;
      return `connect ledger · ${targetLabel}`;
    }
    if (selected.kind === 'keystore') {
      const verb = keystoreMode === 'file' ? 'unlock & connect' : 'import & connect';
      return `${verb} (${chains.length})`;
    }
    return `connect ${selected.label.toLowerCase()} (${chains.length})`;
  })();

  $: grouped = $connectedWallets.map((provider) => {
    const meta = WALLETS.find((wallet) => wallet.option === provider);
    return {
      provider,
      label: meta?.label || provider,
      icon: meta?.icon || null,
      badge: meta?.badge || provider.slice(0, 2),
      accounts: $walletAccounts.filter((account) => account.provider === provider)
    };
  });

  function supportedFor(wallet, mod) {
    const list = mod?.supportedChains?.[wallet.option] || [];
    return TRACKED_CHAINS.filter((chain) => list.includes(chain));
  }

  async function loadModule() {
    walletLoading = true;
    try {
      walletModule = await import('../limit-orders/wallet.js');
    } catch (loadError) {
      error = `Wallet support failed to load: ${loadError.message}`;
    } finally {
      walletLoading = false;
    }
  }

  function clearFeedback() {
    error = '';
    notice = '';
    noticeTone = 'ok';
  }

  function clearSecrets() {
    phrase = '';
    keystorePassword = '';
    keystoreData = null;
    keystoreFileName = '';
    showPassword = false;
    draggingKeystore = false;
    if (fileInput) fileInput.value = '';
  }

  function choose(wallet) {
    selected = wallet;
    clearFeedback();
    clearSecrets();
    const opts = walletModule ? supportedFor(wallet, walletModule) : [];
    if (wallet.kind === 'ledger') {
      selectLedgerTarget('THOR');
      chains = ['THOR'];
      chainsSeededFor = wallet.option;
    } else {
      chains = [...opts];
      chainsSeededFor = opts.length ? wallet.option : '';
      if (wallet.kind === 'keystore') {
        keystoreMode = 'file';
        keystoreIndexInput = '0';
      }
    }
  }

  function selectLedgerTarget(target) {
    ledgerTarget = target;
    clearFeedback();
    const presets = getLedgerDerivationPresets(target);
    ledgerPresetId = presets[0]?.id || 'custom';
    ledgerIndexInput = '0';
    const built = buildLedgerDerivationPath(ledgerPresetId, 0);
    if (built) ledgerCustomPath = built.pathString;
  }

  function handleLedgerPresetChange(nextPresetId) {
    ledgerPresetId = nextPresetId;
    clearFeedback();
    if (nextPresetId !== 'custom') {
      const built = buildLedgerDerivationPath(nextPresetId, ledgerIndex);
      if (built) ledgerCustomPath = built.pathString;
    }
  }

  function stepLedgerIndex(delta) {
    ledgerIndexInput = String(Math.max(0, ledgerIndex + delta));
    clearFeedback();
  }

  function stepKeystoreIndex(delta) {
    keystoreIndexInput = String(Math.max(0, keystoreIndex + delta));
    clearFeedback();
  }

  function toggleChain(chain) {
    chains = chains.includes(chain) ? chains.filter((item) => item !== chain) : [...chains, chain];
  }

  function toggleAllChains() {
    chains = chains.length === supported.length ? [] : [...supported];
  }

  async function handleKeystoreFile(file) {
    clearFeedback();
    if (!file) return;
    try {
      const text = await file.text();
      const { keystore, error: parseError } = parseKeystoreJson(text);
      if (parseError || !keystore) {
        keystoreData = null;
        keystoreFileName = '';
        error = parseError || 'Invalid keystore file.';
        return;
      }
      keystoreData = keystore;
      keystoreFileName = file.name;
    } catch (readError) {
      keystoreData = null;
      keystoreFileName = '';
      error = `Could not read file: ${readError?.message || readError}`;
    }
  }

  function handleFileChange(event) {
    const file = event.currentTarget?.files?.[0];
    if (file) handleKeystoreFile(file);
  }

  function handleKeystoreDrop(event) {
    event.preventDefault();
    draggingKeystore = false;
    const file = event.dataTransfer?.files?.[0];
    if (file) handleKeystoreFile(file);
  }

  function removeKeystoreFile() {
    keystoreData = null;
    keystoreFileName = '';
    keystorePassword = '';
    if (fileInput) fileInput.value = '';
    clearFeedback();
  }

  async function connect() {
    if (!canConnect || !selected || !walletModule) return;
    const wallet = selected;
    connecting = true;
    clearFeedback();
    pairing = wallet.kind === 'remote';
    // Let WalletConnect's QR dialog own focus and pointer input while pairing.
    if (pairing) await tick();

    try {
      let requestedChains = [...chains];
      let config;
      let pathSummary = '';

      if (wallet.kind === 'ledger') {
        requestedChains = [...ledgerConnectChains];
        config = { derivationPath: ledgerResolved.pathArray };
        pathSummary = ledgerResolved.pathString;
        connectingLabel = `waiting for ledger (${CHAIN_META[ledgerTarget]?.app || ledgerTarget})…`;
      } else if (wallet.kind === 'keystore') {
        let resolvedPhrase = '';
        if (keystoreMode === 'file') {
          connectingLabel = 'decrypting keystore…';
          await new Promise((resolve) => setTimeout(resolve, 0));
          try {
            resolvedPhrase = await walletModule.decryptKeystoreFile(keystoreData, keystorePassword);
          } catch {
            throw new Error('Wrong decryption password or corrupted keystore file.');
          }
        } else {
          resolvedPhrase = phraseCheck.phrase;
          if (!walletModule.validateSeedPhrase(resolvedPhrase)) {
            throw new Error('That recovery phrase is not a valid BIP39 mnemonic. Check word spelling and order.');
          }
        }
        connectingLabel = `deriving ${requestedChains.length} chain${requestedChains.length === 1 ? '' : 's'}…`;
        config = {
          phrase: resolvedPhrase,
          derivationPath: keystoreIndex > 0 ? keystoreIndex : undefined
        };
        pathSummary = keystoreIndex > 0 ? `index ${keystoreIndex}` : '';
      } else {
        connectingLabel = `connecting ${wallet.label.toLowerCase()}…`;
      }

      const accounts = await walletModule.connectWallet(wallet.option, requestedChains, config);
      if (!accounts.length) {
        throw new Error('The wallet did not return any accounts. Unlock it and approve the connection.');
      }

      const missing = requestedChains.filter((chain) => !accounts.some((account) => account.network === chain));
      clearSecrets();

      if (wallet.kind === 'ledger') {
        const preview = accounts.length === 1
          ? `${accounts[0].network} ${shortAddr(accounts[0].address, 9, 6)}`
          : `${accounts.length} chains (${accounts.map((a) => a.network).join(', ')})`;
        notice = `Connected Ledger · ${preview} at ${pathSummary}`;
        noticeTone = missing.length ? 'warn' : 'ok';
        if (missing.length) notice += ` (skipped ${missing.join(', ')})`;
      } else if (missing.length) {
        notice = `Connected ${accounts.length} chain${accounts.length === 1 ? '' : 's'}. ${wallet.label} did not connect ${missing.join(', ')}.`;
        noticeTone = 'warn';
      } else {
        const extra = pathSummary ? ` (${pathSummary})` : '';
        notice = `Connected ${wallet.label}${extra} · ${accounts.length} chain${accounts.length === 1 ? '' : 's'}.`;
        noticeTone = 'ok';
      }
    } catch (connectError) {
      if (wallet.kind === 'remote' && walletModule.isWalletconnectDismissed(connectError)) {
        notice = 'Connection cancelled. You can try again.';
        noticeTone = 'warn';
      } else if (wallet.kind === 'ledger') {
        error = describeLedgerError(connectError, ledgerTarget);
      } else if (wallet.kind === 'remote') {
        error = walletModule.describeWalletConnectError(connectError);
      } else {
        error = connectError?.message || String(connectError);
      }
    } finally {
      connecting = false;
      connectingLabel = '';
      pairing = false;
      await tick();
      connectButton?.focus();
    }
  }

  function disconnect(option) {
    walletModule?.disconnectWallet(option);
    clearFeedback();
  }

  function close() {
    open = false;
    selected = null;
    chainsSeededFor = '';
    clearSecrets();
    clearFeedback();
  }

  function onKeydown(event) {
    if (open && !pairing && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }

  function walletStatus(wallet, connected, available) {
    if (connected.has(wallet.option)) return { text: 'connected', tone: 'ok' };
    if (wallet.kind === 'remote') return { text: 'mobile / qr', tone: 'dim' };
    if (wallet.kind === 'ledger') return { text: 'usb · paths', tone: 'dim' };
    if (wallet.kind === 'keystore') return { text: 'file / phrase', tone: 'dim' };
    if (available.has(wallet.option)) return { text: 'detected', tone: 'ok' };
    return { text: 'not detected', tone: 'muted' };
  }
</script>

<svelte:window on:keydown|capture={onKeydown} />

{#if open && !pairing}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="ptrack-modal-backdrop wallet-modal" on:click|self={close}>
    <div class="ptrack-modal wallet-dialog" role="dialog" aria-modal="true" aria-label="Wallet">
      <div class="modal-head">
        <span>
          <span class="prompt">$</span> wallet
          {#if selected}<span class="arg">--{selected.key}</span>{/if}
        </span>
        <div class="wallet-head-right">
          {#if grouped.length}
            <span class="wallet-head-pill">{grouped.length} connected</span>
          {/if}
          <button class="chip-x" type="button" aria-label="Close" on:click={close}>×</button>
        </div>
      </div>

      {#if grouped.length}
        <div class="wallet-connected-bar">
          {#each grouped as group (group.provider)}
            <div class="wallet-connected-group">
              <div class="wallet-connected-meta">
                {#if group.icon}
                  <img class="wallet-icon-sm" src={group.icon} alt="" width="16" height="16" />
                {:else}
                  <span class="wallet-badge-sm">{group.badge}</span>
                {/if}
                <b class="wallet-connected-name">{group.label}</b>
                <div class="wallet-connected-chips">
                  {#each group.accounts as account (account.network + account.address)}
                    <span class="wallet-acct-chip" title={`${account.network}: ${account.address}`}>
                      <span class="wallet-acct-chain">{account.network}</span>
                      <span>{shortAddr(account.address, 6, 4)}</span>
                    </span>
                  {/each}
                </div>
              </div>
              <button class="row-btn" type="button" on:click={() => disconnect(group.provider)}>disconnect</button>
            </div>
          {/each}
        </div>
      {/if}

      <div class="wallet-split" class:has-selection={!!selected}>
        <!-- Left rail: wallet providers -->
        <aside class="wallet-rail" aria-label="Wallet providers">
          <div class="wallet-rail-head">
            <span class="modal-label">wallets</span>
            <span class="mono-dim">{orderedWallets.length}</span>
          </div>
          <div class="wallet-rail-list">
            {#each orderedWallets as wallet (wallet.option)}
              {@const status = walletStatus(wallet, connectedSet, availableSet)}
              <button
                type="button"
                class="wallet-row"
                class:active={selected?.option === wallet.option}
                class:connected={connectedSet.has(wallet.option)}
                class:undetected={wallet.kind === 'browser' && !availableSet.has(wallet.option) && !connectedSet.has(wallet.option)}
                disabled={connecting}
                on:click={() => choose(wallet)}
              >
                <span class="wallet-row-icon">
                  {#if wallet.icon}
                    <img src={wallet.icon} alt="" width="20" height="20" />
                  {:else}
                    <span class="wallet-badge">{wallet.badge}</span>
                  {/if}
                </span>
                <span class="wallet-row-copy">
                  <b class="wallet-row-name">{wallet.label}</b>
                  <span class="wallet-row-status" class:ok={status.tone === 'ok'} class:muted={status.tone === 'muted'}>
                    {status.text}
                  </span>
                </span>
                <span class="wallet-row-tag" class:thor={wallet.thor}>
                  {wallet.thor ? 'THOR' : 'L1'}
                </span>
              </button>
            {/each}
          </div>
        </aside>

        <!-- Right pane: provider-specific config -->
        <div class="wallet-pane">
          {#if selected}
            <div class="wallet-pane-head">
              <div class="wallet-pane-title">
                <button
                  type="button"
                  class="wallet-mobile-back"
                  disabled={connecting}
                  on:click={() => { selected = null; clearFeedback(); }}
                >← wallets</button>
                {#if selected.icon}
                  <img class="wallet-icon-md" src={selected.icon} alt="" width="22" height="22" />
                {:else}
                  <span class="wallet-badge">{selected.badge}</span>
                {/if}
                <b>{selected.label}</b>
                <span class="wallet-row-tag" class:thor={selected.thor}>
                  {selected.thor ? 'THOR signing' : 'L1 only'}
                </span>
              </div>
              {#if selected.kind === 'browser' && !availableSet.has(selected.option) && selected.installUrl}
                <a class="wallet-install-link" href={selected.installUrl} target="_blank" rel="noopener noreferrer">install ↗</a>
              {/if}
            </div>

            <div class="wallet-pane-body">
              {#if selected.kind === 'ledger'}
                <!-- Ledger chain/app + derivation path flow -->
                <div class="wallet-block">
                  <div class="wallet-block-head">
                    <span class="modal-label">1. chain / ledger app</span>
                    <span class="mono-dim">one app at a time</span>
                  </div>
                  <div class="chain-tile-grid" role="radiogroup" aria-label="Ledger chain">
                    {#each ledgerTargets as target (target)}
                      {@const meta = CHAIN_META[target] || { label: target, icon: '' }}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={ledgerTarget === target}
                        class="chain-tile"
                        class:on={ledgerTarget === target}
                        disabled={connecting}
                        on:click={() => selectLedgerTarget(target)}
                      >
                        {#if target === 'EVM'}
                          <span class="chain-stack" aria-hidden="true">
                            {#each LEDGER_EVM_CHAINS as evmChain}
                              <img src={CHAIN_META[evmChain].icon} alt="" width="16" height="16" />
                            {/each}
                          </span>
                        {:else if meta.icon}
                          <img class="chain-tile-icon" src={meta.icon} alt="" width="18" height="18" />
                        {/if}
                        <span class="chain-tile-copy">
                          <b>{meta.label}</b>
                          <span>{target === 'EVM' ? LEDGER_EVM_CHAINS.join(' · ') : target}</span>
                        </span>
                      </button>
                    {/each}
                  </div>
                </div>

                <div class="wallet-block">
                  <div class="wallet-block-head">
                    <span class="modal-label">2. derivation path</span>
                    <span class="mono-dim">BIP32 / HD</span>
                  </div>
                  <div class="path-controls">
                    <label class="field path-preset-field">
                      <span class="field-sublabel">preset</span>
                      <select
                        class="field-input"
                        aria-label="Ledger derivation path preset"
                        value={ledgerPresetId}
                        disabled={connecting}
                        on:change={(e) => handleLedgerPresetChange(e.currentTarget.value)}
                      >
                        {#each ledgerPresets as preset (preset.id)}
                          <option value={preset.id}>
                            {preset.title}{preset.id !== 'custom' ? ` (${preset.template})` : ''}
                          </option>
                        {/each}
                      </select>
                    </label>

                    {#if ledgerPresetId !== 'custom'}
                      <div class="field path-index-field">
                        <span class="field-sublabel">index</span>
                        <div class="index-stepper">
                          <button type="button" class="step-btn" aria-label="Decrease derivation index" disabled={connecting || ledgerIndex <= 0} on:click={() => stepLedgerIndex(-1)}>−</button>
                          <input
                            class="field-input index-input"
                            aria-label="Ledger account index"
                            inputmode="numeric"
                            bind:value={ledgerIndexInput}
                            disabled={connecting}
                          />
                          <button type="button" class="step-btn" aria-label="Increase derivation index" disabled={connecting} on:click={() => stepLedgerIndex(1)}>+</button>
                        </div>
                      </div>
                    {/if}
                  </div>

                  {#if ledgerPresetId === 'custom'}
                    <label class="field custom-path-field">
                      <span class="field-sublabel">custom bip32 path</span>
                      <input
                        class="field-input"
                        aria-label="Custom BIP32 derivation path"
                        bind:value={ledgerCustomPath}
                        placeholder="m/44'/931'/0'/0/0"
                        spellcheck="false"
                        autocomplete="off"
                        disabled={connecting}
                      />
                    </label>
                  {/if}

                  <div class="path-preview" class:invalid={!!ledgerResolved.error}>
                    <span class="path-preview-tag">PATH</span>
                    <code>{ledgerResolved.error ? ledgerResolved.error : ledgerResolved.pathString}</code>
                  </div>

                  <p class="hint">
                    Open the <b>{CHAIN_META[ledgerTarget]?.app || ledgerTarget}</b> app on your Ledger before connecting.
                    {#if ledgerTarget === 'EVM'}
                      Derives {ledgerConnectChains.join(', ')} from one Ethereum app connection.
                    {:else}
                      Connecting another Ledger app keeps previously connected Ledger chains active.
                    {/if}
                  </p>
                </div>

              {:else if selected.kind === 'keystore'}
                <!-- Keystore file OR seed phrase + derivation index -->
                <div class="wallet-block">
                  <div class="seg" role="tablist" aria-label="Keystore import method">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={keystoreMode === 'file'}
                      class="seg-btn"
                      class:active={keystoreMode === 'file'}
                      disabled={connecting}
                      on:click={() => { keystoreMode = 'file'; clearFeedback(); }}
                    >keystore file</button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={keystoreMode === 'phrase'}
                      class="seg-btn"
                      class:active={keystoreMode === 'phrase'}
                      disabled={connecting}
                      on:click={() => { keystoreMode = 'phrase'; clearFeedback(); }}
                    >seed phrase</button>
                  </div>
                </div>

                {#if keystoreMode === 'file'}
                  <div class="wallet-block">
                    <span class="modal-label">keystore file (.json / .txt)</span>
                    <input
                      bind:this={fileInput}
                      type="file"
                      accept=".json,.txt,application/json,text/plain"
                      hidden
                      disabled={connecting}
                      on:change={handleFileChange}
                    />
                    {#if keystoreData}
                      <div class="keystore-loaded">
                        <span class="keystore-file-name">
                          <span class="prompt">✓</span> {keystoreFileName}
                        </span>
                        <button type="button" class="row-btn" disabled={connecting} on:click={removeKeystoreFile}>remove</button>
                      </div>
                    {:else}
                      <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                      <div
                        class="keystore-drop"
                        class:dragging={draggingKeystore}
                        on:click={() => !connecting && fileInput?.click()}
                        on:dragover|preventDefault={() => (draggingKeystore = true)}
                        on:dragleave={() => (draggingKeystore = false)}
                        on:drop={handleKeystoreDrop}
                      >
                        <span class="keystore-drop-title">Drop keystore file here or click to browse</span>
                        <span class="keystore-drop-sub">Compatible with THORChain, Asgardex, and swap.thorchain.org keystores</span>
                      </div>
                    {/if}

                    <label class="field password-field">
                      <span class="field-sublabel">decryption password</span>
                      <div class="field-row">
                        {#if showPassword}
                          <input
                            class="field-input"
                            type="text"
                            bind:value={keystorePassword}
                            placeholder="Keystore password"
                            autocomplete="off"
                            disabled={connecting}
                          />
                        {:else}
                          <input
                            class="field-input"
                            type="password"
                            bind:value={keystorePassword}
                            placeholder="Keystore password"
                            autocomplete="off"
                            disabled={connecting}
                          />
                        {/if}
                        <button type="button" class="row-btn" disabled={connecting} on:click={() => (showPassword = !showPassword)}>
                          {showPassword ? 'hide' : 'show'}
                        </button>
                      </div>
                    </label>
                  </div>
                {:else}
                  <div class="wallet-block">
                    <div class="wallet-block-head">
                      <span class="modal-label">recovery phrase</span>
                      <span class="mono-dim" class:ok-text={phraseCheck.validLength}>
                        {phraseCheck.wordCount} word{phraseCheck.wordCount === 1 ? '' : 's'}{phraseCheck.validLength ? ' ✓' : ''}
                      </span>
                    </div>
                    <textarea
                      class="phrase"
                      bind:value={phrase}
                      rows="3"
                      spellcheck="false"
                      autocomplete="off"
                      disabled={connecting}
                      placeholder="12 or 24 words, kept in memory for this browser tab only"
                    ></textarea>
                  </div>
                {/if}

                <div class="wallet-block">
                  <div class="wallet-block-head">
                    <span class="modal-label">derivation index</span>
                    <div class="index-stepper compact">
                      <button type="button" class="step-btn" aria-label="Decrease keystore index" disabled={connecting || keystoreIndex <= 0} on:click={() => stepKeystoreIndex(-1)}>−</button>
                      <input
                        class="field-input index-input"
                        aria-label="Keystore account index"
                        inputmode="numeric"
                        bind:value={keystoreIndexInput}
                        disabled={connecting}
                      />
                      <button type="button" class="step-btn" aria-label="Increase keystore index" disabled={connecting} on:click={() => stepKeystoreIndex(1)}>+</button>
                    </div>
                  </div>
                  <div class="path-preview">
                    <span class="path-preview-tag">PATHS</span>
                    <code>{keystorePathPreview(keystoreIndex)}</code>
                  </div>
                </div>

                <div class="wallet-block">
                  <div class="wallet-block-head">
                    <span class="modal-label">chains ({chains.length}/{supported.length})</span>
                    <button type="button" class="text-link-btn" disabled={connecting || !supported.length} on:click={toggleAllChains}>
                      {chains.length === supported.length ? 'clear' : 'select all'}
                    </button>
                  </div>
                  <div class="chain-grid">
                    {#each supported as chain (chain)}
                      <label class="chain-opt" class:on={chains.includes(chain)}>
                        <input type="checkbox" checked={chains.includes(chain)} disabled={connecting} on:change={() => toggleChain(chain)} />
                        {#if CHAIN_META[chain]?.icon}
                          <img class="chain-chip-icon" src={CHAIN_META[chain].icon} alt="" width="14" height="14" />
                        {/if}
                        {chain}
                      </label>
                    {/each}
                  </div>
                  <p class="hint warn-text">Only unlock a keystore or phrase on a device you trust. Keys stay in memory for this tab only.</p>
                </div>

              {:else}
                <!-- Browser extension or WalletConnect -->
                <div class="wallet-block">
                  <div class="wallet-block-head">
                    <span class="modal-label">chains ({chains.length}/{supported.length})</span>
                    <button type="button" class="text-link-btn" disabled={connecting || !supported.length} on:click={toggleAllChains}>
                      {chains.length === supported.length ? 'clear' : 'select all'}
                    </button>
                  </div>
                  {#if supported.length}
                    <div class="chain-tile-grid">
                      {#each supported as chain (chain)}
                        {@const meta = CHAIN_META[chain] || { label: chain, icon: '' }}
                        <button
                          type="button"
                          class="chain-tile"
                          class:on={chains.includes(chain)}
                          disabled={connecting}
                          on:click={() => toggleChain(chain)}
                        >
                          {#if meta.icon}
                            <img class="chain-tile-icon" src={meta.icon} alt="" width="18" height="18" />
                          {/if}
                          <span class="chain-tile-copy">
                            <b>{meta.label}</b>
                            <span>{chain}</span>
                          </span>
                        </button>
                      {/each}
                    </div>
                  {:else}
                    <p class="hint">Loading wallet support…</p>
                  {/if}

                  {#if selected.kind === 'remote'}
                    <p class="hint">Scan the QR code with THORWallet or another WalletConnect wallet. Only chains approved by your mobile wallet will connect.</p>
                  {:else if !availableSet.has(selected.option)}
                    <p class="hint warn-text">{selected.label} was not detected in this browser. Install or unlock the extension, then try again.</p>
                  {:else if !selected.thor}
                    <p class="hint">L1-only wallet: signs external chain deposits and TCY claims. Pair with a THOR wallet for bonding, RUNE LP, or TCY staking.</p>
                  {:else}
                    <p class="hint">Supports THORChain MsgDeposit signing (bonding, LP, and TCY) plus selected L1 chains.</p>
                  {/if}
                </div>
              {/if}
            </div>

            <div class="wallet-pane-foot">
              {#if error}
                <p class="hint err-text wallet-feedback" role="alert">{error}</p>
              {/if}
              {#if notice}
                <p class="hint wallet-feedback" class:ok-text={noticeTone === 'ok'} class:warn-text={noticeTone === 'warn'} role="status">{notice}</p>
              {/if}
              <div class="wallet-foot-actions">
                {#if grouped.length}
                  <button type="button" class="bracket-btn" disabled={connecting} on:click={close}>
                    <span class="bracket">[</span><span class="key">esc</span><span class="bracket">]</span> done
                  </button>
                {/if}
                <button
                  bind:this={connectButton}
                  type="button"
                  class="bracket-btn primary"
                  disabled={!canConnect}
                  on:click={connect}
                >
                  <span class="bracket">[</span><span class="key">↵</span><span class="bracket">]</span>
                  {connectLabel}
                </button>
              </div>
            </div>
          {:else}
            <div class="wallet-pane-empty">
              <p class="mono-dim">Select a wallet to configure chains or derivation paths.</p>
              <p class="hint">Bonding, the RUNE side of LP, and TCY staking require a wallet marked <b>THOR</b>. Ledger supports custom BIP32 paths and account indices.</p>
            </div>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}
