<script>
  import { getChainLogo } from '../constants/assets.js';
  import { formatLocalTime } from '../utils/datetime.js';

  /** @type {Record<string, any> | null} */
  export let model = null;
  export let countdownNowMs = Date.now();
  export let heightAnchorMs = 0;
  export let consensusStalled = false;
  export let previewScenario = '';
  export let source = 'backend';

  const number = new Intl.NumberFormat('en-US');
  const usdExact = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  const COLLAPSED_STORAGE_KEY = 'boonetools:status:churn-tracker-collapsed';

  function readCollapsedPreference() {
    if (typeof window === 'undefined') return false;
    try {
      const saved = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
      if (saved === 'true' || saved === '1') return true;
      if (saved === 'false' || saved === '0') return false;
    } catch {
      // Ignore restricted storage environments.
    }
    return false;
  }

  /**
   * @param {boolean} value
   */
  function writeCollapsedPreference(value) {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(COLLAPSED_STORAGE_KEY, value ? 'true' : 'false');
    } catch {
      // Ignore restricted storage environments.
    }
  }

  let trackedHeight = 0;
  let trackedAsOf = '';
  let trackedPreview = '';
  let trackedAttemptHeight = 0;
  let localAnchorMs = Date.now();
  /** @type {boolean | null} */
  let userMissingExpanded = null;
  let collapsed = readCollapsedPreference();
  /** @type {Set<string>} */
  let expandedVaultKeys = new Set();

  function toggleCollapsed() {
    collapsed = !collapsed;
    writeCollapsedPreference(collapsed);
  }

  /**
   * @param {Record<string, any>} vault
   * @param {number} idx
   */
  function vaultRowKey(vault, idx) {
    return String(vault?.pub_key || vault?.keygen_id || `slot-${vault?.slot_index || idx}`);
  }

  /**
   * @param {string} key
   */
  function toggleVaultRow(key) {
    const next = new Set(expandedVaultKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    expandedVaultKeys = next;
  }

  function toggleAllVaultRows() {
    const vaults = Array.isArray(keygen?.vaults) ? keygen.vaults : [];
    const expandable = vaults
      .map((vault, idx) => ({ vault, key: vaultRowKey(vault, idx) }))
      .filter(({ vault }) => Array.isArray(vault?.members) && vault.members.length > 0);
    if (expandable.length === 0) return;
    if (expandable.every(({ key }) => expandedVaultKeys.has(key))) {
      expandedVaultKeys = new Set();
    } else {
      expandedVaultKeys = new Set(expandable.map(({ key }) => key));
    }
  }

  $: if (model) {
    const nextHeight = Number(model.height) || 0;
    const nextAsOf = String(model.as_of || '');
    const nextAttempt = Number(model.attempt_height) || 0;
    if (previewScenario !== trackedPreview || (nextAttempt > 0 && nextAttempt !== trackedAttemptHeight)) {
      userMissingExpanded = null;
      expandedVaultKeys = new Set();
      trackedAttemptHeight = nextAttempt;
    }
    if (
      nextHeight !== trackedHeight
      || nextAsOf !== trackedAsOf
      || previewScenario !== trackedPreview
    ) {
      trackedHeight = nextHeight;
      trackedAsOf = nextAsOf;
      trackedPreview = previewScenario;
      if (previewScenario) {
        localAnchorMs = Date.now();
      } else {
        const parsedAsOf = Date.parse(nextAsOf);
        localAnchorMs = Number.isFinite(parsedAsOf) && Math.abs(Date.now() - parsedAsOf) < 30_000
          ? parsedAsOf
          : Date.now();
      }
    }
  }

  $: effectiveAnchorMs = !previewScenario && heightAnchorMs > 0
    ? Math.max(heightAnchorMs, localAnchorMs)
    : localAnchorMs;
  $: secondsPerBlock = Number(model?.seconds_per_block) > 0 ? Number(model.seconds_per_block) : 6;

  $: stage = model?.stage || 'IDLE';
  $: substage = model?.substage || '';
  $: keygen = model?.keygen || null;
  $: migration = model?.migration || null;
  $: validators = model?.validators || { active_count: 0, target_count: 0, entering: [], leaving: [] };
  $: steps = Array.isArray(model?.steps) && model.steps.length > 0 ? model.steps : defaultSteps(model);

  $: hasXmrMonovault = Boolean(
    keygen?.expected_xmr_vault
    || keygen?.vaults?.some((vault) => vault.family === 'xmr')
    || migration?.retiring_vaults?.some((vault) => vault.family === 'xmr')
  );

  $: signingHaltedMigrationChains = stage === 'MIGRATING'
    ? (migration?.chains || []).filter((row) => row.signing_halted).map((row) => row.chain)
    : [];

  $: panelTone = resolvePanelTone(stage, substage, keygen, migration, signingHaltedMigrationChains);
  $: stagePillLabel = resolveStagePillLabel(stage, substage, migration);
  $: uncreditedMigrates = Array.isArray(migration?.uncredited_migrates) ? migration.uncredited_migrates : [];
  $: uncreditedMigrateChains = Array.isArray(migration?.uncredited_migrate_chains) ? migration.uncredited_migrate_chains : [];
  $: uncreditedMigrateCount = Math.max(0, Number(migration?.uncredited_migrate_count || 0));
  $: uncreditedValueUsd = Math.max(0, Number(migration?.uncredited_value_usd || 0));
  $: totalUnmigratedUsd = (Number(migration?.retiring_value_usd) || 0) + uncreditedValueUsd;
  $: collapsedSummary = stage === 'KEYGEN' && keygen
    ? `${number.format(keygen.completed_vaults)}/${number.format(keygen.expected_vaults)} vaults`
    : (stage === 'MIGRATING' && migration
      ? (Number(migration.retiring_value_usd || 0) === 0 && uncreditedValueUsd > 0
        ? `${migrationPct.toFixed(1)}% · ${formatUsd(uncreditedValueUsd)} confirming`
        : `${migrationPct.toFixed(1)}% · ${formatUsd(totalUnmigratedUsd)} left`)
      : '');

  $: keygenVaultPct = keygen && keygen.expected_vaults > 0
    ? Math.min(100, Math.round((keygen.completed_vaults / keygen.expected_vaults) * 100))
    : 0;

  $: sortedMissingNodes = keygen && Array.isArray(keygen.missing_nodes)
    ? [...keygen.missing_nodes].sort((a, b) => {
        const aSuffix = (String(a?.short || '').replace(/^\./, '') || String(a?.address || '').slice(-4)).toLowerCase();
        const bSuffix = (String(b?.short || '').replace(/^\./, '') || String(b?.address || '').slice(-4)).toLowerCase();
        return aSuffix.localeCompare(bSuffix, 'en')
          || String(a?.address || '').localeCompare(String(b?.address || ''), 'en');
      })
    : [];
  $: missingReadyCount = sortedMissingNodes.filter((node) => String(node?.status || '').toLowerCase() === 'ready').length;
  $: missingActiveCount = sortedMissingNodes.length - missingReadyCount;
  $: missingOpen = userMissingExpanded === null ? sortedMissingNodes.length <= 12 : userMissingExpanded;

  /**
   * @param {Event} event
   */
  function handleMissingToggle(event) {
    const details = /** @type {HTMLDetailsElement} */ (event.currentTarget);
    if (missingOpen !== details.open) {
      userMissingExpanded = details.open;
    }
  }

  $: latestFailure = keygen?.failures?.length ? keygen.failures[0] : null;
  $: allBlamedNodes = dedupeBlamedNodes(keygen?.failures || []);
  $: hasVaultMembers = Boolean(keygen?.vaults?.some((vault) => Array.isArray(vault?.members) && vault.members.length > 0));
  $: allVaultsExpanded = hasVaultMembers && (keygen?.vaults || [])
    .map((vault, idx) => ({ vault, key: vaultRowKey(vault, idx) }))
    .filter(({ vault }) => Array.isArray(vault?.members) && vault.members.length > 0)
    .every(({ key }) => expandedVaultKeys.has(key));
  $: pendingVaultsWithVotes = (keygen?.vaults || []).filter(
    (vault) => vault.status !== 'InitVault' && !vault.failure && Number(vault?.votes?.success_votes || 0) > 0
  );
  $: preConsensusBlames = Array.isArray(keygen?.pre_consensus_blames) ? keygen.pre_consensus_blames : [];
  $: migrationChains = Array.isArray(migration?.chains) ? migration.chains : [];
  $: retiringVaults = Array.isArray(migration?.retiring_vaults) ? migration.retiring_vaults : [];
  $: drainedChainsCount = migrationChains.filter(
    (row) => !row.signing_halted
      && !row.gas_hold
      && !row.stalled
      && Number(row.remaining_assets || 0) === 0
      && Number(row.pending_migrates || 0) === 0
      && Number(row.uncredited_migrates || 0) === 0
  ).length;
  $: migrationPct = migration ? Math.max(0, Math.min(100, Number(migration.progress_pct) || 0)) : 0;
  $: activeMigrates = Array.isArray(migration?.active_migrates) ? migration.active_migrates : [];
  $: activeMigrateChains = Array.isArray(migration?.active_migrate_chains) ? migration.active_migrate_chains : [];
  $: activeMigratesTotalUsd = activeMigrateChains.reduce((sum, entry) => sum + (Number(entry?.value_usd) || 0), 0);
  $: anyActiveMigrateOverdue = activeMigrates.some((item) => item?.overdue);
  $: pendingBatches = Array.isArray(migration?.pending_batches) ? migration.pending_batches : [];
  $: stalePendingBatches = pendingBatches.filter((batch) => batch?.past_signing_window);
  $: totalVaultPendingTxCount = retiringVaults.reduce((sum, vault) => sum + (Number(vault?.pending_tx_count) || 0), 0);
  $: stalePendingCount = Number(migration?.stale_pending_count)
    || stalePendingBatches.reduce((sum, batch) => sum + (Number(batch?.pending_count) || 0), 0)
    || (pendingBatches.length === 0 && Number(migration?.pending_migrate_count || 0) === 0 ? totalVaultPendingTxCount : 0);
  $: nextPruneBatch = stalePendingBatches.length > 0 ? stalePendingBatches[0] : null;
  $: gasHoldChainNames = migrationChains.filter((row) => row.gas_hold).map((row) => row.chain);
  $: remainingChainsCount = migrationChains.filter(
    (row) => Number(row.remaining_assets || 0) > 0
      || Number(row.pending_migrates || 0) > 0
      || Number(row.uncredited_migrates || 0) > 0
  ).length;
  $: totalRemainingCoins = retiringVaults.reduce((sum, vault) => sum + (Number(vault?.remaining_coins_count) || 0), 0);
  $: subDustVaultsCount = retiringVaults.filter((vault) => vault?.sub_dust_only).length;
  $: migrationRoundBadge = resolveMigrationRoundBadge(substage);
  $: alerts = buildAlerts(model, keygen, migration, latestFailure, signingHaltedMigrationChains);

  /**
   * @param {Record<string, any> | null} current
   */
  function defaultSteps(current) {
    if (!current) return [];
    const isMigrating = current.stage === 'MIGRATING';
    return [
      {
        id: 'keygen',
        index: '01',
        label: 'KEYGEN',
        status: isMigrating ? 'done' : (current.substage === 'KEYGEN_BLAMED' ? 'err' : current.substage === 'KEYGEN_RETRYING' ? 'warn' : 'active'),
        summary: isMigrating ? 'Vaults finalized' : 'Waiting on TSS keygen'
      },
      {
        id: 'rotation',
        index: '02',
        label: 'ROTATION',
        status: isMigrating ? 'done' : 'pending',
        summary: isMigrating ? `Block #${number.format(current.migration?.rotation_height || current.attempt_height || 0)}` : 'Awaiting vault quorum'
      },
      {
        id: 'migration',
        index: '03',
        label: 'MIGRATION',
        status: isMigrating ? (current.substage === 'MIGRATING_PAUSED' ? 'err' : current.substage === 'MIGRATING_GAS_HOLD' ? 'warn' : 'active') : 'pending',
        summary: isMigrating ? `R${current.migration?.current_round || 1}` : 'Pending rotation'
      }
    ];
  }

  /**
   * @param {string} currentStage
   * @param {string} currentSubstage
   * @param {Record<string, any> | null} currentKeygen
   * @param {Record<string, any> | null} currentMigration
   * @param {string[]} haltedChains
   */
  function resolvePanelTone(currentStage, currentSubstage, currentKeygen, currentMigration, haltedChains) {
    if (
      currentSubstage === 'KEYGEN_BLAMED'
      || currentSubstage === 'MIGRATING_PAUSED'
      || haltedChains.length > 0
      || (currentKeygen?.failures?.length || 0) > 0
    ) {
      return 'err';
    }
    if (
      currentSubstage === 'KEYGEN_RETRYING'
      || currentSubstage === 'MIGRATING_GAS_HOLD'
      || currentSubstage === 'MIGRATING_DUST_CLEANUP'
      || currentKeygen?.chain_mismatch_warning
      || currentMigration?.chains?.some((row) => row.stalled)
    ) {
      return 'warn';
    }
    if (currentStage === 'KEYGEN' || currentStage === 'MIGRATING') {
      return 'ok';
    }
    return 'ok';
  }

  /**
   * @param {string} currentStage
   * @param {string} currentSubstage
   * @param {Record<string, any> | null} currentMigration
   */
  function resolveStagePillLabel(currentStage, currentSubstage, currentMigration) {
    if (currentStage === 'KEYGEN') {
      if (currentSubstage === 'KEYGEN_BLAMED') return 'KEYGEN · BLAMED';
      if (currentSubstage === 'KEYGEN_RETRYING') return 'KEYGEN · RETRYING';
      return 'KEYGEN · SIGNING';
    }
    if (currentStage === 'MIGRATING') {
      if (currentSubstage === 'MIGRATING_CONFIRMING') return 'MIGRATING · CONFIRMING';
      if (currentSubstage === 'MIGRATING_PAUSED') return 'MIGRATING · PAUSED';
      if (currentSubstage === 'MIGRATING_GAS_HOLD') return 'MIGRATING · GAS HOLD';
      if (currentSubstage === 'MIGRATING_GAS_SWEEP') return 'MIGRATING · GAS SWEEP';
      if (currentSubstage === 'MIGRATING_DUST_CLEANUP') return 'MIGRATING · DUST SWEEP';
      const round = Number(currentMigration?.current_round) || 1;
      return `MIGRATING · R${round}`;
    }
    return currentStage;
  }

  /**
   * @param {string} currentSubstage
   */
  function resolveMigrationRoundBadge(currentSubstage) {
    if (currentSubstage === 'MIGRATING_CONFIRMING') return { label: 'CONFIRMING', tone: 'info' };
    if (currentSubstage === 'MIGRATING_PAUSED') return { label: 'PAUSED', tone: 'err' };
    if (currentSubstage === 'MIGRATING_GAS_HOLD') return { label: 'GAS HOLD', tone: 'warn' };
    if (currentSubstage === 'MIGRATING_GAS_SWEEP') return { label: 'GAS SWEEP', tone: 'info' };
    if (currentSubstage === 'MIGRATING_DUST_CLEANUP') return { label: 'DUST SWEEP', tone: 'warn' };
    return { label: 'MIGRATING', tone: 'ok' };
  }

  /**
   * @param {Array<Record<string, any>>} failures
   */
  function dedupeBlamedNodes(failures) {
    const seen = new Set();
    const out = [];
    for (const failure of Array.isArray(failures) ? failures : []) {
      for (const node of Array.isArray(failure?.blamed_nodes) ? failure.blamed_nodes : []) {
        const key = String(node?.address || node?.short || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(node);
      }
    }
    return out;
  }

  /**
   * @param {Record<string, any> | null} failure
   */
  function failureRoundLabel(failure) {
    if (!failure) return 'TSS';
    if (failure.round) return String(failure.round);
    if (/fail to sync before keygen/i.test(String(failure.reason || ''))) return 'PRE-SYNC';
    return 'TSS';
  }

  /**
   * @param {Record<string, any> | null} failure
   */
  function shortFailureSummary(failure) {
    if (!failure) return 'blame consensus reached';
    const reason = String(failure.reason || '').trim();
    if (/fail to sync before keygen/i.test(reason)) return 'pre-keygen peer sync failed';
    if (/timeout/i.test(reason)) {
      return failure.round ? `timeout in ${failure.round}` : 'TSS round timeout';
    }
    if (reason) return reason.length > 42 ? `${reason.slice(0, 41)}…` : reason;
    return failure.round ? `failed in ${failure.round}` : 'TSS keygen failed';
  }

  /**
   * @param {Array<Record<string, any>>} failures
   */
  function explainKeygenFailure(failures) {
    const list = Array.isArray(failures) ? failures : [];
    const uniqueReasons = [...new Set(list.map((item) => String(item?.reason || '').trim()).filter(Boolean))];
    const primaryReason = uniqueReasons[0] || '';
    if (/fail to sync before keygen/i.test(primaryReason)) {
      return `Pending vault members failed the pre-keygen P2P peer sync handshake before TSS rounds could start (“${primaryReason}”).`;
    }
    if (/timeout/i.test(primaryReason)) {
      const rounds = [...new Set(list.map((item) => String(item?.round || '').trim()).filter(Boolean))];
      const roundText = rounds.length > 0 ? ` during ${rounds.join(', ')}` : '';
      return `Pending vault members timed out waiting for TSS peer messages${roundText} (“${primaryReason}”).`;
    }
    if (primaryReason) {
      return `On-chain TSS blame consensus reported: “${primaryReason}”.`;
    }
    return 'One or more pending vaults reached 2/3 TSS failure blame consensus on-chain.';
  }

  /**
   * @param {Record<string, any> | null} current
   * @param {Record<string, any> | null} currentKeygen
   * @param {Record<string, any> | null} currentMigration
   * @param {Record<string, any> | null} failure
   * @param {string[]} haltedChains
   */
  function buildAlerts(current, currentKeygen, currentMigration, failure, haltedChains) {
    /** @type {Array<{ id: string, tone: 'err' | 'warn' | 'info', tag: string, text: string, txId?: string }>} */
    const rows = [];
    if (!current) return rows;

    const failures = Array.isArray(currentKeygen?.failures) ? currentKeygen.failures : [];
    if (failures.length > 0 && failure) {
      const uniqueBlamed = dedupeBlamedNodes(failures);
      const blamedShorts = uniqueBlamed.slice(0, 6).map((node) => node.short || shortAddr(node.address)).join(', ');
      const extraCount = uniqueBlamed.length > 6 ? ` +${uniqueBlamed.length - 6} more` : '';
      const landedHeight = Number(failure.tx_height || failure.height) || 0;
      if (failures.length > 1) {
        rows.push({
          id: 'keygen-blame',
          tone: 'err',
          tag: 'ERR',
          text: `${failures.length} vaults hit TSS keygen failure at #${number.format(landedHeight)}: ${failure.reason || 'blame consensus reached'}.${blamedShorts ? ` Blamed (${uniqueBlamed.length}): ${blamedShorts}${extraCount}.` : ''}`,
          txId: failure.tx_id || ''
        });
      } else {
        const roundLabel = failure.round ? `during round ${failure.round}` : (failureRoundLabel(failure) === 'PRE-SYNC' ? 'during pre-keygen sync' : 'during TSS keygen');
        const unicastLabel = failure.is_unicast ? ' (unicast)' : '';
        rows.push({
          id: 'keygen-blame',
          tone: 'err',
          tag: 'ERR',
          text: `Keygen failure at #${number.format(landedHeight)} ${roundLabel}${unicastLabel}: ${failure.reason || 'blame consensus reached'}.${blamedShorts ? ` Blamed (${uniqueBlamed.length}): ${blamedShorts}${extraCount}.` : ''}`,
          txId: failure.tx_id || ''
        });
      }
    } else if (Array.isArray(currentKeygen?.pre_consensus_blames) && currentKeygen.pre_consensus_blames.length > 0) {
      const first = currentKeygen.pre_consensus_blames[0];
      const accused = (Array.isArray(first.blamed_nodes) ? first.blamed_nodes : [])
        .map((n) => n.short || shortAddr(n.address))
        .join(', ');
      rows.push({
        id: 'keygen-pre-blame',
        tone: 'warn',
        tag: 'WRN',
        text: `${first.vault_label} has ${number.format(first.vote_count)}/${number.format(first.quorum_needed)} pre-consensus blame votes (${shortFailureSummary(first)})${accused ? ` naming ${accused}` : ''}.`
      });
    }

    if (currentKeygen?.chain_mismatch_warning) {
      rows.push({
        id: 'chain-mismatch',
        tone: 'warn',
        tag: 'WRN',
        text: 'InitVault chain sets disagree across finalized vaults. THORNode defers rotation until late MsgTssPool reports unify chains or the attempt expires.'
      });
    }

    if (haltedChains.length > 0) {
      rows.push({
        id: 'signing-halt-migration',
        tone: 'err',
        tag: 'ERR',
        text: `Outbound signing is halted on ${haltedChains.join(', ')}. Bifrost cannot sign MIGRATE outbounds for halted chains until signing resumes.`
      });
    }

    if (current.stage === 'MIGRATING' && (current.substage === 'MIGRATING_PAUSED' || Number(currentMigration?.interval_blocks) === 0)) {
      rows.push({
        id: 'migration-paused',
        tone: 'warn',
        tag: 'WRN',
        text: 'FUNDMIGRATIONINTERVAL is set to 0. New migration outbound rounds are paused until the interval is restored.'
      });
    }

    if (current.halt_churning) {
      rows.push({
        id: 'halt-churning-mid',
        tone: 'info',
        tag: 'INF',
        text: 'HALTCHURNING=1 blocks future churn attempts, but does not abort an in-flight keygen finalization, rotation, or active fund migration.'
      });
    }

    if (Array.isArray(current.warnings) && current.warnings.length > 0) {
      const extraWarnings = current.warnings.filter((msg) => {
        const text = String(msg || '');
        if (current.halt_churning && /HALTCHURNING/i.test(text)) return false;
        if (currentKeygen?.chain_mismatch_warning && /InitVault chain sets/i.test(text)) return false;
        if (haltedChains.length > 0 && /Outbound signing halted on retiring/i.test(text)) return false;
        if (current.stage === 'MIGRATING' && Number(currentMigration?.interval_blocks) === 0 && /FUNDMIGRATIONINTERVAL/i.test(text)) {
          return false;
        }
        return true;
      });
      if (extraWarnings.length > 0) {
        rows.push({
          id: 'extra-warnings',
          tone: 'warn',
          tag: 'WRN',
          text: extraWarnings.slice(0, 2).join(' ')
        });
      }
    }

    return rows;
  }

  /**
   * @param {number | null | undefined} blocks
   * @param {number | null | undefined} [etaMs]
   * @param {number} [nowMs]
   */
  function formatTickingCountdown(blocks, etaMs = 0, nowMs = countdownNowMs) {
    if (consensusStalled && !previewScenario) return 'STALLED';
    if (blocks === null || blocks === undefined || !Number.isFinite(Number(blocks))) return '—';
    const remainingBlocks = Math.max(0, Math.trunc(Number(blocks)));
    if (remainingBlocks === 0) return 'DUE NOW';
    const parsedEtaMs = Number(etaMs);
    const remainingSec = Number.isFinite(parsedEtaMs) && parsedEtaMs > 0
      ? Math.max(0, Math.ceil((parsedEtaMs - nowMs) / 1_000))
      : Math.max(0, Math.ceil((remainingBlocks * secondsPerBlock) - Math.max(0, (nowMs - effectiveAnchorMs) / 1_000)));
    if (remainingSec <= 0) return 'DUE NOW';
    const hours = Math.floor(remainingSec / 3_600);
    const minutes = Math.floor((remainingSec % 3_600) / 60);
    const seconds = remainingSec % 60;
    if (hours > 0) {
      return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
    }
    if (minutes > 0) {
      return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
    }
    return `${seconds}s`;
  }

  /**
   * @param {number | null | undefined} value
   */
  function formatUsd(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
    const n = Number(value);
    if (n === 0) return '$0';
    if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `$${(n / 1_000).toFixed(1)}K`;
    if (n >= 0.01) return usdExact.format(n);
    return '<$0.01';
  }

  /**
   * @param {number | null | undefined} value
   */
  function formatRune(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
    const n = Number(value);
    if (n <= 0) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
    return number.format(Math.round(n));
  }

  /**
   * @param {number | null | undefined} ms
   */
  function formatDurationMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '—';
    const totalSec = Number(ms) / 1_000;
    if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = Math.round(totalSec % 60);
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }

  /**
   * @param {string} address
   */
  function shortAddr(address) {
    const raw = String(address || '').trim();
    if (!raw) return '—';
    if (raw.length <= 10) return raw;
    return `…${raw.slice(-8)}`;
  }

  /**
   * @param {string} txId
   */
  function txUrl(txId) {
    return `https://thorchain.net/tx/${encodeURIComponent(txId)}`;
  }

  /**
   * @param {string} stepStatus
   */
  function stepStatusGlyph(stepStatus) {
    if (stepStatus === 'done') return '✓ DONE';
    if (stepStatus === 'active') return '● LIVE';
    if (stepStatus === 'warn') return '! WARN';
    if (stepStatus === 'err') return '✕ ALERT';
    return '○ WAIT';
  }

  /**
   * @param {string} reason
   */
  function leavingReasonBadge(reason) {
    if (reason === 'forced') return { label: 'FORCED', tone: 'err' };
    if (reason === 'requested') return { label: 'REQUESTED', tone: 'warn' };
    return { label: 'SCORE', tone: 'info' };
  }

  /**
   * @param {Record<string, any>} row
   */
  function chainMigrationBadge(row) {
    if (row.signing_halted) {
      return {
        label: 'SIGNING HALT',
        tone: 'err',
        title: row.stall_reason || `Outbound signing is halted on ${row.chain}`
      };
    }
    if (row.stalled) {
      const hasOverdueQueue = Number(row.pending_migrates || 0) > 0 && row.oldest_migrate_age_blocks != null;
      const hasHeldBatch = Number(row.held_migrate_count || 0) > 0;
      return {
        label: hasOverdueQueue ? 'OVERDUE' : (hasHeldBatch ? 'RETRY HOLD' : 'STALLED'),
        tone: 'warn',
        title: row.stall_reason || 'Migration appears delayed past expected protocol window'
      };
    }
    if (row.gas_hold) {
      const sweepRound = (Number(migration?.configured_rounds) || 2) + 1;
      return {
        label: 'GAS HOLD',
        tone: 'warn',
        title: `Gas asset deferred until the Round ${sweepRound} gas sweep so token migrates have gas to pay fees`
      };
    }
    if (row.all_remaining_sub_dust && Number(row.pending_migrates || 0) === 0 && Number(row.uncredited_migrates || 0) === 0) {
      return {
        label: 'SUB-DUST',
        tone: 'info',
        title: `Only sub-dust gas remainders left on ${row.chain}; burned once migration completes`
      };
    }
    if (Number(row.uncredited_migrates || 0) > 0 && row.remaining_assets === 0 && Number(row.pending_migrates || 0) === 0) {
      const count = Number(row.uncredited_migrates);
      return {
        label: 'CONFIRMING',
        tone: 'info',
        title: `${number.format(count)} ${row.chain} MIGRATE tx${count === 1 ? '' : 's'} (${formatUsd(row.uncredited_value_usd)}) broadcast & debited from retiring vaults, awaiting L1 confirmation to credit new ActiveVaults`
      };
    }
    if (row.remaining_assets === 0 && Number(row.pending_migrates || 0) === 0 && Number(row.uncredited_migrates || 0) === 0) {
      return {
        label: 'CREDITED',
        tone: 'ok',
        title: `All retiring vault balances on ${row.chain} have migrated and been credited to active vaults`
      };
    }
    return {
      label: 'MIGRATING',
      tone: 'ok',
      title: Number(row.pending_migrates || 0) > 0
        ? `${number.format(row.pending_migrates)} MIGRATE outbound${row.pending_migrates === 1 ? '' : 's'} currently signing on ${row.chain}`
        : (Number(row.uncredited_migrates || 0) > 0
          ? `${number.format(row.uncredited_migrates)} ${row.chain} MIGRATE tx${row.uncredited_migrates === 1 ? '' : 's'} (${formatUsd(row.uncredited_value_usd)}) awaiting L1 credit; remaining retiring balance queued for next round`
          : `Remaining ${row.chain} balance scheduled for the next migration round`)
    };
  }

  /**
   * @param {string[]} chains
   */
  function formatChainsPreview(chains) {
    if (!Array.isArray(chains) || chains.length === 0) return '—';
    if (chains.length <= 4) return chains.join(', ');
    return `${chains.length} chains`;
  }

  /**
   * @param {Record<string, any>} member
   * @param {string} majorityVer
   */
  function formatMemberTooltip(member, majorityVer) {
    const parts = [member.address, String(member.status || 'Unknown')];
    if (member.version) {
      parts.push(
        member.version_mismatch && majorityVer
          ? `v${member.version} (active majority v${majorityVer})`
          : `v${member.version}`
      );
    }
    if (member.jailed) parts.push('JAILED');
    if (member.preflight_status && member.preflight_status !== 'Ready') {
      parts.push(`preflight: ${member.preflight_status}${member.preflight_reason ? ` (${member.preflight_reason})` : ''}`);
    }
    if (member.observe_chains_count !== null && member.observe_chains_count !== undefined) {
      parts.push(`observing ${member.observe_chains_count} chains`);
    }
    if (member.vote === 'success') {
      const timeStr = member.keygen_time_ms ? ` · ${formatDurationMs(member.keygen_time_ms)}` : '';
      const chainStr = member.declared_chains_count ? ` · ${member.declared_chains_count} chains` : '';
      const heightStr = member.vote_height ? ` at #${number.format(member.vote_height)}` : '';
      parts.push(`MsgTssPool success voted${heightStr}${timeStr}${chainStr}`);
    } else if (member.vote === 'blame') {
      const heightStr = member.vote_height ? ` at #${number.format(member.vote_height)}` : '';
      parts.push(`MsgTssPool blame voted${heightStr}`);
    } else {
      parts.push('no MsgTssPool vote yet');
    }
    if (member.is_blamed) parts.push('BLAMED in failure report');
    return parts.join(' · ');
  }

  /**
   * @param {number | null | undefined} ms
   */
  function formatShortSec(ms) {
    const numeric = Number(ms);
    if (!Number.isFinite(numeric) || numeric <= 0) return '';
    return `${Math.round(numeric / 1000)}s`;
  }
</script>

{#if model?.active}
  <section
    class="ct-panel tone-{panelTone}"
    class:collapsed
    aria-label="Live THORChain validator churn tracker"
  >
    <!-- 1. HEADER BAR -->
    <div class="ct-header">
      <div class="ct-header-left">
        <h2>
          <button
            type="button"
            class="ct-title-toggle"
            aria-expanded={!collapsed}
            aria-controls="churn-tracker-body"
            on:click={toggleCollapsed}
          >
            <span class="ct-marker" aria-hidden="true">▌</span>
            <span class="ct-caret" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
            <span>LIVE CHURN TRACKER</span>
          </button>
        </h2>
        <span class="ct-stage-pill {panelTone}">
          <span class="ct-dot" aria-hidden="true"></span>
          {stagePillLabel}
        </span>
        {#if collapsed && collapsedSummary}
          <span class="ct-collapsed-summary">{collapsedSummary}</span>
        {/if}
        {#if model.halt_churning}
          <span
            class="ct-chip warn"
            title="HALTCHURNING=1 prevents new churn ticks without aborting an in-flight attempt or migration"
          >[HALTCHURNING=1]</span>
        {/if}
        {#if hasXmrMonovault}
          <span
            class="ct-chip info"
            title="Includes dedicated XMR FROST monovault keygen/rotation"
          >[XMR MONOVAULT]</span>
        {/if}
        {#if previewScenario}
          <span
            class="ct-chip info"
            title={`Development preview scenario: ${previewScenario}`}
          >[DEV PREVIEW]</span>
        {/if}
      </div>

      <div class="ct-header-right">
        <span class="ct-meta-tag">
          [{stage === 'MIGRATING' ? 'ROTATED' : 'ATTEMPT'} #{number.format(Number(model.attempt_height) || 0)} · +{number.format(Number(model.elapsed_blocks) || 0)} BLKS]
        </span>
        <button
          type="button"
          class="ct-collapse-btn"
          aria-expanded={!collapsed}
          aria-controls="churn-tracker-body"
          on:click={toggleCollapsed}
        >
          <span>[{collapsed ? '+' : '-'}]</span> {collapsed ? 'expand' : 'collapse'}
        </button>
        <a
          class="ct-ext-link"
          href="https://churn.thorchain.org/"
          target="_blank"
          rel="noopener noreferrer"
        >[churn.thorchain.org ↗]</a>
      </div>
    </div>

    {#if !collapsed}
    <div id="churn-tracker-body">
    <!-- 2. 3-STEP HORIZONTAL STAGE RAIL -->
    <ol class="ct-rail" aria-label="Churn progress stages">
      {#each steps as step, index (step.id)}
        <li class="ct-step step-{step.status}">
          <div class="ct-step-top">
            <span class="ct-step-idx">{step.index || String(index + 1).padStart(2, '0')}</span>
            <strong class="ct-step-label">{step.label}</strong>
            <span class="ct-step-state {step.status}">{stepStatusGlyph(step.status)}</span>
          </div>
          <div class="ct-step-summary">
            {#if step.id === 'migration' && stage === 'MIGRATING' && migration && substage !== 'MIGRATING_PAUSED'}
              R{number.format(migration.current_round)} · {migrationPct.toFixed(1)}%
            {:else}
              {step.summary}
            {/if}
          </div>
          {#if index < steps.length - 1}
            <span class="ct-step-arrow" aria-hidden="true">→</span>
          {/if}
        </li>
      {/each}
    </ol>

    <!-- 3. CONDITIONAL ALERT ROWS -->
    {#if alerts.length > 0}
      <div class="ct-alerts">
        {#each alerts as alert (alert.id)}
          <div class="ct-alert {alert.tone}" role={alert.tone === 'err' ? 'alert' : 'status'}>
            <span class="ct-alert-tag">{alert.tag}</span>
            <p class="ct-alert-text">
              {alert.text}
              {#if alert.txId}
                <a
                  class="ct-inline-link"
                  href={txUrl(alert.txId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={alert.txId}
                >[tx ↗]</a>
              {/if}
            </p>
          </div>
        {/each}
      </div>
    {/if}

    <!-- 4. FLUSH 4-CELL TELEMETRY STRIP -->
    {#if stage === 'KEYGEN' && keygen}
      <div class="ct-telemetry" aria-label="Keygen live telemetry">
        <div class="ct-cell">
          <span class="ct-cell-idx">01</span>
          <span class="ct-cell-label">VAULTS READY</span>
          <strong class="ct-cell-val" class:tone-ok={keygen.pending_vaults === 0} class:tone-warn={keygen.pending_vaults > 0 && substage === 'KEYGEN_RETRYING'} class:tone-err={substage === 'KEYGEN_BLAMED'}>
            {number.format(keygen.completed_vaults)}/{number.format(keygen.expected_vaults)}
          </strong>
          <div class="ct-bar" aria-hidden="true">
            <i
              style={`width: ${keygenVaultPct}%`}
              class:warn={substage === 'KEYGEN_RETRYING'}
              class:err={substage === 'KEYGEN_BLAMED'}
            ></i>
          </div>
          <small class="ct-cell-sub">
            {number.format(keygen.pending_vaults)} pending{#if keygen.expected_xmr_vault} · incl. XMR{/if}
          </small>
        </div>

        <div class="ct-cell">
          <span class="ct-cell-idx">02</span>
          <span class="ct-cell-label">NEXT BIFROST RETRY</span>
          {#if keygen.blocks_until_keygen_retry !== null && keygen.blocks_until_keygen_retry !== undefined && Number(keygen.retry_interval_blocks) > 0}
            <strong class="ct-cell-val" aria-live="off">
              {formatTickingCountdown(keygen.blocks_until_keygen_retry, keygen.keygen_retry_eta_ms, countdownNowMs)}
            </strong>
            <small class="ct-cell-sub">
              #{number.format(keygen.next_keygen_retry_height)} · R{(keygen.retry_round || 0) + 1}{keygen.max_retry_rounds > 0 ? `/${keygen.max_retry_rounds}` : ''} · {number.format(keygen.blocks_until_keygen_retry)} blks
            </small>
          {:else if keygen.is_final_retry_round}
            <strong class="ct-cell-val" class:tone-err={substage === 'KEYGEN_BLAMED'} class:tone-warn={substage !== 'KEYGEN_BLAMED'}>
              {substage === 'KEYGEN_BLAMED' ? 'BLAMED' : `FINAL R${keygen.retry_round}`}
            </strong>
            <small class="ct-cell-sub">
              {substage === 'KEYGEN_BLAMED' ? 'waiting on next churn retry' : 'no further Bifrost retries'}
            </small>
          {:else}
            <strong class="ct-cell-val tone-muted">—</strong>
            <small class="ct-cell-sub">
              {substage === 'KEYGEN_BLAMED' ? 'waiting on next churn retry' : 'retry interval disabled'}
            </small>
          {/if}
        </div>

        <div class="ct-cell">
          <span class="ct-cell-idx">03</span>
          <span class="ct-cell-label">ATTEMPT EXPIRY / RETRY</span>
          <strong class="ct-cell-val" class:tone-warn={Number(keygen.blocks_until_expiry) <= 120} aria-live="off">
            {formatTickingCountdown(keygen.blocks_until_expiry, keygen.expiry_eta_ms, countdownNowMs)}
          </strong>
          <small class="ct-cell-sub">
            retry #{number.format(keygen.next_churn_retry_height || keygen.expiry_height)} · {number.format(Math.max(0, Number(keygen.blocks_until_expiry) || 0))} blks
          </small>
        </div>

        <div class="ct-cell">
          <span class="ct-cell-idx">04</span>
          <span class="ct-cell-label">VALIDATOR DELTA</span>
          <strong class="ct-cell-val">
            {number.format(validators.active_count)} → {number.format(validators.target_count)}
          </strong>
          <small class="ct-cell-sub">
            <span class="tone-ok">+{number.format(validators.entering.length)} in</span>
            <span class="ct-sep"> / </span>
            <span class="tone-warn">-{number.format(validators.leaving.length)} out</span>
          </small>
        </div>
      </div>
    {:else if stage === 'MIGRATING' && migration}
      <div class="ct-telemetry" aria-label="Fund migration live telemetry">
        <div class="ct-cell">
          <span class="ct-cell-idx">01</span>
          <span class="ct-cell-label">OVERALL MIGRATION</span>
          <strong class="ct-cell-val tone-ok">
            {migrationPct.toFixed(1)}%
          </strong>
          <div class="ct-bar" aria-hidden="true">
            <i
              style={`width: ${migrationPct}%`}
              class:info={substage === 'MIGRATING_CONFIRMING'}
              class:warn={substage === 'MIGRATING_GAS_HOLD' || substage === 'MIGRATING_DUST_CLEANUP'}
              class:err={substage === 'MIGRATING_PAUSED' || signingHaltedMigrationChains.length > 0}
            ></i>
          </div>
          <small
            class="ct-cell-sub"
            title={migration.progress_basis === 'origin_vaults'
              ? 'Weighted against retiring vaults at rotation height — excludes unconfirmed MIGRATE txs until THORChain credits ActiveVaults'
              : 'Weighted by credited ActiveVault balances vs remaining retiring + unconfirmed MIGRATE balances'}
          >
            {#if uncreditedValueUsd > 0}
              {formatUsd(migration.retiring_value_usd)} retiring · {formatUsd(uncreditedValueUsd)} confirming · {formatUsd(migration.active_value_usd)} credited
            {:else}
              {formatUsd(migration.retiring_value_usd)} left · {formatUsd(migration.active_value_usd)} credited
            {/if}
          </small>
        </div>

        <div class="ct-cell">
          <span class="ct-cell-idx">02</span>
          <span class="ct-cell-label">MIGRATION ROUND</span>
          <div class="ct-val-inline">
            <strong class="ct-cell-val">
              R{number.format(migration.current_round)}
            </strong>
            <span class="ct-badge {migrationRoundBadge.tone}">{migrationRoundBadge.label}</span>
          </div>
          <small class="ct-cell-sub">
            #{number.format(migration.rotation_height)} · {number.format(migration.interval_blocks)} blk/rd
          </small>
        </div>

        <div class="ct-cell">
          <span class="ct-cell-idx">03</span>
          <span class="ct-cell-label">NEXT ROUND TICK</span>
          {#if Number(migration.interval_blocks) > 0 && migration.blocks_until_next_round !== null && migration.blocks_until_next_round !== undefined}
            <strong class="ct-cell-val" aria-live="off">
              {formatTickingCountdown(migration.blocks_until_next_round, migration.next_round_eta_ms, countdownNowMs)}
            </strong>
            <small class="ct-cell-sub">
              #{number.format(migration.next_round_height)} · {number.format(migration.blocks_until_next_round)} blks
            </small>
          {:else}
            <strong class="ct-cell-val tone-err">PAUSED</strong>
            <small class="ct-cell-sub">FUNDMIGRATIONINTERVAL=0</small>
          {/if}
        </div>

        <div class="ct-cell">
          <span class="ct-cell-idx">04</span>
          <span class="ct-cell-label">IN-FLIGHT MIGRATES</span>
          <strong
            class="ct-cell-val"
            class:tone-ok={migration.pending_migrate_count > 0 && uncreditedMigrateCount === 0}
            class:tone-info={uncreditedMigrateCount > 0}
          >
            {number.format((Number(migration.pending_migrate_count) || 0) + uncreditedMigrateCount)}
          </strong>
          <small class="ct-cell-sub">
            {#if uncreditedMigrateCount > 0}
              {number.format(migration.pending_migrate_count)} signing · {number.format(uncreditedMigrateCount)} confirming
            {:else}
              outbound{migration.pending_migrate_count === 1 ? '' : 's'} · {number.format(retiringVaults.length)} retiring vault{retiringVaults.length === 1 ? '' : 's'}
            {/if}
          </small>
        </div>
      </div>
    {/if}

    <!-- 5. 2-COLUMN DETAIL BODY -->
    {#if stage === 'KEYGEN' && keygen}
      <div class="ct-detail-grid">
        <!-- LEFT: VAULT KEYGEN MATRIX + COLLAPSIBLE MISSING NODES -->
        <div class="ct-col">
          <div class="ct-subpanel">
            <div class="ct-subhead">
              <h3>VAULT KEYGEN MATRIX</h3>
              <div class="ct-subhead-actions">
                {#if hasVaultMembers}
                  <button
                    type="button"
                    class="ct-sub-toggle"
                    on:click={toggleAllVaultRows}
                  >{allVaultsExpanded ? '[- collapse vaults]' : '[+ inspect members]'}</button>
                {/if}
                <span>[{number.format(keygen.completed_vaults)}/{number.format(keygen.expected_vaults)} FINALIZED]</span>
              </div>
            </div>

            <div class="ct-table-wrap">
              <table class="ct-table">
                <thead>
                  <tr>
                    <th>VAULT</th>
                    <th>STATE</th>
                    <th class="num">MEMBERS</th>
                    <th>PROGRESS / TIMING</th>
                    <th>{substage === 'KEYGEN_BLAMED' || preConsensusBlames.length > 0 ? 'CHAINS / BLAME' : 'CHAINS / SIGNALS'}</th>
                  </tr>
                </thead>
                <tbody>
                  {#each keygen.vaults as vault, idx (vaultRowKey(vault, idx))}
                    {@const rowKey = vaultRowKey(vault, idx)}
                    {@const hasMembers = Array.isArray(vault.members) && vault.members.length > 0}
                    {@const isExpanded = hasMembers && expandedVaultKeys.has(rowKey)}
                    {@const votes = vault.votes || null}
                    {@const quorumNeeded = Number(votes?.quorum_needed || 0)}
                    {@const successVotes = Number(votes?.success_votes || 0)}
                    {@const blameVotes = Number(votes?.blame_votes || 0)}
                    {@const rowTone = vault.status === 'InitVault'
                      ? 'ok'
                      : (vault.failure || blameVotes > 0 ? 'err' : (successVotes > 0 ? 'ok' : 'warn'))}
                    <tr
                      class:row-warn={vault.status !== 'InitVault' && !vault.failure && blameVotes === 0}
                      class:row-err={vault.status !== 'InitVault' && (Boolean(vault.failure) || blameVotes > 0)}
                      class:row-expandable={hasMembers}
                      class:row-expanded={isExpanded}
                    >
                      <td class="ct-vault-cell">
                        {#if hasMembers}
                          <button
                            type="button"
                            class="ct-vault-toggle"
                            aria-expanded={isExpanded}
                            aria-controls={`ct-vault-drawer-${idx}`}
                            on:click={() => toggleVaultRow(rowKey)}
                            title={vault.pub_key
                              ? `${vault.pub_key} · click to inspect ${vault.members.length} members`
                              : `${vault.keygen_id ? `Keygen ${vault.keygen_id} · ` : ''}click to inspect ${vault.members.length} assigned members`}
                          >
                            <span class="ct-row-caret" aria-hidden="true">{isExpanded ? '▾' : '▸'}</span>
                            <span class="ct-mono-strong">{vault.short_key || 'pending'}</span>
                          </button>
                        {:else}
                          <span class="ct-mono-strong" title={vault.pub_key || 'Pending TSS pubkey'}>
                            {vault.short_key || 'pending'}
                          </span>
                        {/if}
                        {#if vault.family === 'xmr'}
                          <span class="ct-badge info">XMR</span>
                        {/if}
                      </td>
                      <td>
                        {#if vault.status === 'InitVault'}
                          <span class="ct-badge ok">INITVAULT</span>
                        {:else if vault.failure}
                          <span class="ct-badge err">FAILED</span>
                        {:else if blameVotes > 0}
                          <span class="ct-badge err">BLAME {blameVotes}/{quorumNeeded || '?'}</span>
                        {:else if successVotes > 0}
                          <span class="ct-badge ok">VOTING {successVotes}/{quorumNeeded || '?'}</span>
                        {:else}
                          <span class="ct-badge warn">PENDING</span>
                        {/if}
                      </td>
                      <td class="num">
                        {vault.member_count > 0 ? number.format(vault.member_count) : '—'}
                      </td>
                      <td>
                        {#if vault.status === 'InitVault'}
                          <span class="ct-mono-val">#{number.format(vault.block_height)}</span>
                          {#if vault.median_duration_ms}
                            <span class="ct-muted"> · {formatDurationMs(vault.median_duration_ms)}</span>
                          {/if}
                          {#if votes && votes.total_signers > 0 && vault.member_count > 0}
                            <span
                              class="ct-vote-tag"
                              class:tone-ok={votes.total_signers >= vault.member_count}
                              title={`${votes.total_signers} of ${vault.member_count} members broadcast MsgTssPool (2/3 quorum = ${quorumNeeded})`}
                            >
                              · {votes.total_signers}/{vault.member_count} voted
                            </span>
                          {/if}
                        {:else if vault.failure}
                          <span
                            class="tone-err"
                            title={`${vault.failure.reason || 'TSS keygen failure consensus'}${blameVotes > 0 ? ` · ${blameVotes}/${vault.member_count || quorumNeeded} voted blame` : ''}`}
                          >
                            {#if vault.failure.tx_height || vault.failure.height}
                              #{number.format(vault.failure.tx_height || vault.failure.height)} ·
                            {/if}
                            {shortFailureSummary(vault.failure)}
                            {#if blameVotes > 0}
                              <span class="ct-muted"> ({blameVotes}/{vault.member_count || quorumNeeded})</span>
                            {/if}
                          </span>
                        {:else if blameVotes > 0 && votes?.leading_blame}
                          <span class="tone-err" title={votes.leading_blame.reason || 'Pre-consensus blame votes'}>
                            {blameVotes}/{quorumNeeded || '?'} blame · {shortFailureSummary(votes.leading_blame)}
                          </span>
                        {:else if successVotes > 0}
                          <span class="ct-inline-quorum">
                            <span class="tone-ok">{successVotes}/{quorumNeeded || '?'} votes</span>
                            {#if votes?.success_candidate_short}
                              <span class="ct-muted">→ {votes.success_candidate_short}</span>
                            {/if}
                          </span>
                        {:else if substage === 'KEYGEN_BLAMED'}
                          <span class="ct-muted">
                            {#if quorumNeeded > 0}0/{quorumNeeded} · {/if}no blame reported · awaiting expiry
                          </span>
                        {:else if keygen.in_ceremony_window}
                          <span
                            class="tone-warn"
                            title={`Bifrost retry round R${keygen.retry_round || 0} started ${keygen.blocks_since_retry_start || 0} blocks ago; P2P TSS ceremony runs ~40–75s before MsgTssPool votes appear`}
                          >
                            {#if quorumNeeded > 0}0/{quorumNeeded} · {/if}R{keygen.retry_round || 0} ceremony (+{number.format(keygen.blocks_since_retry_start || 0)}b)
                          </span>
                        {:else if keygen.next_keygen_retry_height != null}
                          <span
                            class="ct-muted"
                            title={`No MsgTssPool votes in R${keygen.retry_round || 0}; Bifrost holds blame during intermediate retries and retries at #${number.format(keygen.next_keygen_retry_height)}`}
                          >
                            {#if quorumNeeded > 0}0/{quorumNeeded} · {/if}R{keygen.retry_round || 0} idle → R{(keygen.retry_round || 0) + 1} ({formatTickingCountdown(keygen.blocks_until_keygen_retry, keygen.keygen_retry_eta_ms, countdownNowMs)})
                          </span>
                        {:else if keygen.is_final_retry_round}
                          <span class="tone-warn">
                            {#if quorumNeeded > 0}0/{quorumNeeded} · {/if}final R{keygen.retry_round || 0} · awaiting blame
                          </span>
                        {:else}
                          <span class="ct-muted">
                            {#if quorumNeeded > 0}0/{quorumNeeded} · {/if}awaiting TSS quorum
                          </span>
                        {/if}
                      </td>
                      <td>
                        {#if Array.isArray(vault.chains) && vault.chains.length > 0}
                          <span
                            class="ct-chains-val"
                            class:tone-warn={keygen.chain_mismatch_warning}
                            title={vault.chains.join(', ')}
                          >
                            {formatChainsPreview(vault.chains)}
                          </span>
                        {:else if vault.failure?.blamed_nodes?.length > 0}
                          <span
                            class="ct-chains-val tone-err"
                            title={`Blamed nodes: ${vault.failure.blamed_nodes.map((n) => n.address).join(', ')}`}
                          >
                            {vault.failure.blamed_nodes.map((n) => n.short || shortAddr(n.address)).join(', ')}
                          </span>
                        {:else if votes?.leading_blame?.blamed_nodes?.length > 0}
                          <span
                            class="ct-chains-val tone-err"
                            title={`Pre-consensus blamed nodes: ${votes.leading_blame.blamed_nodes.map((n) => n.address).join(', ')}`}
                          >
                            {votes.leading_blame.blamed_nodes.map((n) => n.short || shortAddr(n.address)).join(', ')}
                          </span>
                        {:else if hasMembers}
                          <span class="ct-signals-inline">
                            {#if vault.jailed_count > 0}
                              <span class="ct-sig err">{vault.jailed_count} jailed</span>
                            {/if}
                            {#if vault.ready_count > 0}
                              <span class="ct-sig ok">{vault.ready_count} ready</span>
                            {/if}
                            {#if vault.outdated_version_count > 0}
                              <span
                                class="ct-sig warn"
                                title={`${vault.outdated_version_count} member${vault.outdated_version_count === 1 ? '' : 's'} not on active majority v${keygen.majority_active_version}`}
                              >{vault.outdated_version_count} old ver</span>
                            {/if}
                            {#if !vault.jailed_count && !vault.ready_count && !vault.outdated_version_count}
                              <span class="ct-muted">all active · current ver</span>
                            {/if}
                          </span>
                        {:else}
                          <span class="ct-muted">—</span>
                        {/if}
                      </td>
                    </tr>
                    {#if isExpanded}
                      <tr id={`ct-vault-drawer-${idx}`} class="ct-vault-drawer-row">
                        <td colspan="5" class="ct-vault-drawer-cell">
                          <div class="ct-vault-drawer tone-{rowTone}">
                            <div class="ct-vault-drawer-meta">
                              <div class="ct-vault-drawer-left">
                                {#if vault.keygen_short_id}
                                  <span class="ct-drawer-tag" title={`Keygen ID: ${vault.keygen_id}`}>
                                    KEYGEN #{vault.keygen_short_id}
                                  </span>
                                {/if}
                                <span class="ct-drawer-tag">
                                  {#if vault.status === 'InitVault'}
                                    {number.format(votes?.total_signers || vault.member_count)}/{number.format(vault.member_count)} VOTED · QUORUM {number.format(quorumNeeded)}
                                  {:else if blameVotes > 0}
                                    BLAME {number.format(blameVotes)}/{number.format(quorumNeeded)} NEEDED ({number.format(vault.member_count)} MEMBERS)
                                  {:else}
                                    VOTES {number.format(successVotes)}/{number.format(quorumNeeded)} NEEDED ({number.format(vault.member_count)} MEMBERS)
                                  {/if}
                                </span>
                                {#if votes?.minority_blame_votes > 0}
                                  <span class="ct-drawer-tag warn">
                                    +{number.format(votes.minority_blame_votes)} MINORITY BLAME
                                  </span>
                                {/if}
                                {#if votes?.min_chains && votes?.max_chains && votes.min_chains !== votes.max_chains}
                                  <span class="ct-drawer-tag warn">
                                    CHAIN SKEW {votes.min_chains}–{votes.max_chains}
                                  </span>
                                {/if}
                              </div>
                              <div class="ct-vault-drawer-right">
                                {#if vault.ready_count > 0}
                                  <span class="ct-sig ok">{vault.ready_count} READY</span>
                                {/if}
                                {#if vault.outdated_version_count > 0}
                                  <span class="ct-sig warn">
                                    {vault.outdated_version_count} OLD VER (MAJORITY {keygen.majority_active_version})
                                  </span>
                                {/if}
                                {#if vault.jailed_count > 0}
                                  <span class="ct-sig err">{vault.jailed_count} JAILED</span>
                                {/if}
                              </div>
                            </div>

                            <div class="ct-vault-members">
                              {#each vault.members as member (member.address)}
                                <span
                                  class="ct-member-chip"
                                  class:voted-ok={member.vote === 'success'}
                                  class:voted-err={member.vote === 'blame' || member.is_blamed}
                                  class:is-ready={member.status === 'Ready'}
                                  title={formatMemberTooltip(member, keygen.majority_active_version)}
                                >
                                  <i class="ct-member-dot" aria-hidden="true">
                                    {member.is_blamed ? '!' : member.vote === 'success' ? '✓' : member.vote === 'blame' ? '✕' : '·'}
                                  </i>
                                  <span class="ct-member-addr">{member.short || shortAddr(member.address)}</span>
                                  {#if member.is_blamed}
                                    <em class="tag-err">BLAMED</em>
                                  {:else if member.jailed}
                                    <em class="tag-err">JAIL</em>
                                  {:else if member.status === 'Ready'}
                                    <em class="tag-ok">RDY</em>
                                  {:else if member.version_mismatch}
                                    <em class="tag-warn">{member.version}</em>
                                  {:else if member.vote === 'success' && member.keygen_time_ms}
                                    <em class="tag-dim">{formatShortSec(member.keygen_time_ms)}</em>
                                  {/if}
                                </span>
                              {/each}
                            </div>
                          </div>
                        </td>
                      </tr>
                    {/if}
                  {/each}
                </tbody>
              </table>
            </div>

            <div class="ct-explain tone-{panelTone}">
              <div class="ct-explain-row">
                <span class="ct-explain-key">
                  {#if substage === 'KEYGEN_BLAMED'}
                    WHY IT FAILED
                  {:else if keygen.chain_mismatch_warning}
                    WHY IT STALLED
                  {:else if substage === 'KEYGEN_RETRYING'}
                    WHY PENDING
                  {:else}
                    WHAT'S HAPPENING
                  {/if}
                </span>
                <p class="ct-explain-text">
                  {#if substage === 'KEYGEN_BLAMED'}
                    {explainKeygenFailure(keygen.failures)}
                    {#if keygen.completed_vaults > 0}
                      All {number.format(keygen.expected_vaults)} target vaults must finalize in the same attempt before THORNode rotates validators, so the {number.format(keygen.completed_vaults)} finalized InitVault{keygen.completed_vaults === 1 ? '' : 's'} cannot rotate alone.
                    {/if}
                    {#if allBlamedNodes.length > 0}
                      Blamed active nodes are slashed; blamed Ready candidates are jailed and returned to Standby.
                    {/if}
                  {:else if keygen.chain_mismatch_warning}
                    Finalized InitVaults reported differing chain sets across vaults, so THORNode deferred rotation until chain sets converge.
                  {:else if preConsensusBlames.length > 0}
                    {preConsensusBlames[0].vault_label} has {number.format(preConsensusBlames[0].vote_count)}/{number.format(preConsensusBlames[0].quorum_needed)} pre-consensus blame votes ({shortFailureSummary(preConsensusBlames[0])}) while {number.format(keygen.pending_vaults)} of {number.format(keygen.expected_vaults)} vaults remain pending. Click any vault row above to inspect its assigned members and votes.
                  {:else if pendingVaultsWithVotes.length > 0}
                    Live MsgTssPool votes are streaming in for {pendingVaultsWithVotes.map((v) => `${v.short_key} (${v.votes.success_votes}/${v.votes.quorum_needed})`).join(', ')}. Once a vault reaches 2/3 signer quorum it finalizes as an InitVault. Click any vault row to inspect member vote status.
                  {:else if substage === 'KEYGEN_RETRYING'}
                    {number.format(keygen.pending_vaults)} of {number.format(keygen.expected_vaults)} vault{keygen.expected_vaults === 1 ? '' : 's'} {keygen.pending_vaults === 1 ? 'is' : 'are'} at 0 MsgTssPool votes in Bifrost retry R{keygen.retry_round || 1}{keygen.max_retry_rounds > 0 ? `/${keygen.max_retry_rounds}` : ''}. Off-chain P2P TSS rounds run privately between each vault's assigned Bifrost daemons, and Bifrost intentionally withholds on-chain blame during intermediate retries{keygen.max_retry_rounds > 1 ? ` (R0–R${keygen.max_retry_rounds - 1})` : ''} so transient P2P hiccups do not immediately slash or jail validators.{hasVaultMembers ? ' Click any vault row to inspect its 19 assigned members and version/readiness health.' : ''}
                  {:else}
                    Validators are running multi-party TSS keygen to form {number.format(keygen.expected_vaults)} new vault{keygen.expected_vaults === 1 ? '' : 's'} ({number.format(keygen.completed_vaults)}/{number.format(keygen.expected_vaults)} finalized so far).{#if !keygen.in_ceremony_window && keygen.pending_vaults > 0 && keygen.max_retry_rounds > 0} The initial R0 P2P ceremony window has passed with 0 MsgTssPool votes on the pending vault{keygen.pending_vaults === 1 ? '' : 's'}; Bifrost suppresses on-chain blame until retries are exhausted.{/if}{hasVaultMembers ? ' Click any vault row above to inspect its assigned members.' : ''}
                  {/if}
                </p>
              </div>
              <div class="ct-explain-row">
                <span class="ct-explain-key">NEXT STEP</span>
                <p class="ct-explain-text">
                  {#if substage === 'KEYGEN_BLAMED'}
                    Attempt #{number.format(keygen.keygen_height)} expires at #{number.format(keygen.expiry_height)} ({formatTickingCountdown(keygen.blocks_until_expiry, keygen.expiry_eta_ms, countdownNowMs)}).
                    {#if model.halt_churning}
                      Partial InitVaults will be discarded; because HALTCHURNING=1 is set, no automatic retry will start until churning resumes.
                    {:else}
                      At block #{number.format(keygen.next_churn_retry_height || keygen.expiry_height)}, THORNode discards the partial InitVaults and schedules a fresh keygen attempt with an updated validator set (excluding jailed candidates).
                    {/if}
                  {:else if keygen.chain_mismatch_warning}
                    Late MsgTssPool reports can still unify chain sets and trigger rotation before #{number.format(keygen.expiry_height)} ({formatTickingCountdown(keygen.blocks_until_expiry, keygen.expiry_eta_ms, countdownNowMs)}); otherwise THORNode resets and retries at #{number.format(keygen.next_churn_retry_height || keygen.expiry_height)}.
                  {:else}
                    {#if keygen.next_keygen_retry_height != null && Number(keygen.retry_interval_blocks) > 0}
                      Bifrost retries pending vaults at #{number.format(keygen.next_keygen_retry_height)} (R{(keygen.retry_round || 0) + 1} in {formatTickingCountdown(keygen.blocks_until_keygen_retry, keygen.keygen_retry_eta_ms, countdownNowMs)}).
                    {/if}
                    {#if keygen.final_retry_height != null && !keygen.is_final_retry_round}
                      If still unresolved by final retry R{keygen.max_retry_rounds} (#{number.format(keygen.final_retry_height)}, {formatTickingCountdown(keygen.blocks_until_final_retry, keygen.final_retry_eta_ms, countdownNowMs)}), Bifrost broadcasts on-chain blame ~1m later.
                    {:else if keygen.is_final_retry_round}
                      Final retry R{keygen.retry_round} is active; if it fails, Bifrost broadcasts on-chain blame before attempt expiry.
                    {/if}
                    If all {number.format(keygen.expected_vaults)} vaults finalize with matching chains before #{number.format(keygen.expiry_height)} ({formatTickingCountdown(keygen.blocks_until_expiry, keygen.expiry_eta_ms, countdownNowMs)}), THORNode rotates immediately; otherwise it discards partial InitVaults and starts a fresh churn attempt at #{number.format(keygen.next_churn_retry_height || keygen.expiry_height)}.
                  {/if}
                </p>
              </div>
            </div>
          </div>

          {#if sortedMissingNodes.length > 0}
            <details class="ct-missing" open={missingOpen} on:toggle={handleMissingToggle}>
              <summary>
                <div class="ct-missing-title">
                  <span class="ct-toggle-glyph" aria-hidden="true"></span>
                  <strong>MISSING FROM INITVAULTS ({number.format(sortedMissingNodes.length)})</strong>
                </div>
                <span class="ct-missing-counts">
                  {#if missingReadyCount > 0}
                    <span class="tone-ok">{number.format(missingReadyCount)} READY</span>
                    {#if missingActiveCount > 0} · {/if}
                  {/if}
                  {#if missingActiveCount > 0}
                    <span>{number.format(missingActiveCount)} ACTIVE</span>
                  {/if}
                </span>
              </summary>
              <div class="ct-missing-grid">
                {#each sortedMissingNodes as node (node.address)}
                  <span class="ct-node-chip" title={node.address}>
                    <span>{node.short || shortAddr(node.address)}</span>
                    <em class={String(node.status || '').toLowerCase() === 'ready' ? 'ready' : 'active'}>
                      {String(node.status || 'ACTIVE').toUpperCase()}
                    </em>
                  </span>
                {/each}
              </div>
            </details>
          {/if}
        </div>

        <!-- RIGHT: VALIDATOR TRANSITION + BLAMED NODES -->
        <div class="ct-col">
          <div class="ct-subpanel">
            <div class="ct-subhead">
              <h3>VALIDATOR TRANSITION</h3>
              <span>+{number.format(validators.entering.length)} / -{number.format(validators.leaving.length)}</span>
            </div>

            <div class="ct-transition-body">
              <div class="ct-transition-group">
                <div class="ct-group-title tone-ok">
                  +{number.format(validators.entering.length)} ENTERING (READY)
                </div>
                {#if validators.entering.length === 0}
                  <div class="ct-empty-row">No entering validators in this attempt.</div>
                {:else}
                  <ul class="ct-node-list">
                    {#each validators.entering as node (node.address)}
                      <li>
                        <span class="ct-node-addr" title={node.address}>{node.short || shortAddr(node.address)}</span>
                        {#if Number(node.bond_rune) > 0}
                          <span class="ct-node-bond">{formatRune(node.bond_rune)} ᚱ</span>
                        {/if}
                        {#if node.in_vault}
                          <span class="ct-badge ok">✓ IN VAULT</span>
                        {:else}
                          <span class="ct-badge warn">… PENDING</span>
                        {/if}
                      </li>
                    {/each}
                  </ul>
                {/if}
              </div>

              <div class="ct-transition-group">
                <div class="ct-group-title tone-warn">
                  -{number.format(validators.leaving.length)} LEAVING (ACTIVE)
                </div>
                {#if validators.leaving.length === 0}
                  <div class="ct-empty-row">No leaving validators marked for churn-out.</div>
                {:else}
                  <ul class="ct-node-list">
                    {#each validators.leaving as node (node.address)}
                      {@const reasonBadge = leavingReasonBadge(node.reason)}
                      <li>
                        <span class="ct-node-addr" title={node.address}>{node.short || shortAddr(node.address)}</span>
                        {#if Number(node.bond_rune) > 0}
                          <span class="ct-node-bond">{formatRune(node.bond_rune)} ᚱ</span>
                        {/if}
                        <span
                          class="ct-badge {reasonBadge.tone}"
                          title={node.reason === 'score' && node.leave_score
                            ? `LeaveScore: ${number.format(node.leave_score)}`
                            : `Leave reason: ${node.reason}`}
                        >
                          {reasonBadge.label}
                        </span>
                      </li>
                    {/each}
                  </ul>
                {/if}
              </div>
            </div>
          </div>

          {#if keygen.failures && keygen.failures.length > 0}
            <div class="ct-subpanel ct-blame-panel">
              <div class="ct-subhead">
                <h3 class="tone-err">BLAMED NODES &amp; FAILURES</h3>
                <span class="tone-err">[{number.format(keygen.failures.length)} EVENT{keygen.failures.length === 1 ? '' : 'S'}]</span>
              </div>

              <div class="ct-failure-list">
                {#each keygen.failures as failure, idx (failure.tx_id || `${failure.height}-${idx}`)}
                  <div class="ct-failure-item">
                    <div class="ct-failure-top">
                      <strong>#{number.format(failure.tx_height || failure.height)} · {failureRoundLabel(failure)}</strong>
                      <div class="ct-failure-tags">
                        {#if failure.is_unicast}
                          <span class="ct-badge warn">UNICAST</span>
                        {/if}
                        {#if failure.tx_id}
                          <a
                            class="ct-inline-link"
                            href={txUrl(failure.tx_id)}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={failure.tx_id}
                          >tx ↗</a>
                        {/if}
                      </div>
                    </div>
                    <p class="ct-failure-reason">{failure.reason || 'Keygen blame reached consensus'}</p>
                    {#if Array.isArray(failure.blamed_nodes) && failure.blamed_nodes.length > 0}
                      <div class="ct-blamed-chips">
                        {#each failure.blamed_nodes as blamed (blamed.address)}
                          <span class="ct-blamed-chip" title={blamed.address}>
                            <span>{blamed.short || shortAddr(blamed.address)}</span>
                            <em>{String(blamed.status || 'NODE').toUpperCase()}</em>
                          </span>
                        {/each}
                      </div>
                    {/if}
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      </div>
    {:else if stage === 'MIGRATING' && migration}
      <div class="ct-detail-grid">
        <!-- LEFT: PER-CHAIN MIGRATION TABLE -->
        <div class="ct-col">
          <div class="ct-subpanel">
            <div class="ct-subhead">
              <h3>PER-CHAIN MIGRATION</h3>
              <span>[{number.format(drainedChainsCount)}/{number.format(migrationChains.length)} CREDITED]</span>
            </div>

            {#if migrationChains.length === 0}
              <div class="ct-empty-row">No chain balances remaining in retiring vaults.</div>
            {:else}
              <div class="ct-table-wrap">
                <table class="ct-table">
                  <thead>
                    <tr>
                      <th>CHAIN</th>
                      <th>PROGRESS</th>
                      <th class="num">REMAINING</th>
                      <th class="num">QUEUE</th>
                      <th>STATUS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each migrationChains as row (row.chain)}
                      {@const statusBadge = chainMigrationBadge(row)}
                      {@const logo = getChainLogo(row.chain)}
                      {@const rowPct = Math.max(0, Math.min(100, Number(row.progress_pct) || 0))}
                      {@const rowUncreditedCount = Math.max(0, Number(row.uncredited_migrates || 0))}
                      {@const rowUncreditedUsd = Math.max(0, Number(row.uncredited_value_usd || 0))}
                      {@const rowTotalLeftUsd = (Number(row.remaining_value_usd) || 0) + rowUncreditedUsd}
                      {@const rowConfirmingOnly = !row.signing_halted && !row.stalled && !row.gas_hold && row.remaining_assets === 0 && rowUncreditedCount > 0}
                      <tr class:row-err={row.signing_halted} class:row-warn={!row.signing_halted && (row.stalled || row.gas_hold)}>
                        <td>
                          <div class="ct-chain-cell">
                            {#if logo}
                              <img class="ct-chain-icon" src={logo} alt="" aria-hidden="true" />
                            {:else}
                              <span class="ct-chain-fallback">{row.chain.slice(0, 2)}</span>
                            {/if}
                            <strong class="ct-mono-strong">{row.chain}</strong>
                          </div>
                        </td>
                        <td class="ct-prog-cell">
                          <div
                            class="ct-prog-inline"
                            title={rowUncreditedCount > 0
                              ? `${rowPct.toFixed(1)}% credited to new vaults · ${formatUsd(rowUncreditedUsd)} across ${number.format(rowUncreditedCount)} tx${rowUncreditedCount === 1 ? '' : 's'} awaiting L1 confirmation`
                              : `${rowPct.toFixed(1)}% credited to new vaults`}
                          >
                            <div class="ct-bar ct-bar-sm" aria-hidden="true">
                              <i
                                style={`width: ${rowPct}%`}
                                class:info={rowConfirmingOnly}
                                class:warn={row.gas_hold || row.stalled}
                                class:err={row.signing_halted}
                              ></i>
                            </div>
                            <span class="ct-prog-pct">{rowPct.toFixed(1)}%</span>
                          </div>
                        </td>
                        <td
                          class="num"
                          title={rowUncreditedCount > 0
                            ? `${formatUsd(row.remaining_value_usd)} in retiring vaults + ${formatUsd(rowUncreditedUsd)} across ${number.format(rowUncreditedCount)} broadcast MIGRATE tx${rowUncreditedCount === 1 ? '' : 's'} awaiting ActiveVault credit`
                            : undefined}
                        >
                          <span class="ct-mono-strong">{formatUsd(rowTotalLeftUsd)}</span>
                          {#if row.remaining_assets > 0 && rowUncreditedCount > 0}
                            <span class="ct-muted"> · {number.format(row.remaining_assets)}a + {number.format(rowUncreditedCount)}u</span>
                          {:else if rowUncreditedCount > 0}
                            <span class="tone-info"> · {number.format(rowUncreditedCount)} unconf</span>
                          {:else}
                            <span class="ct-muted"> · {number.format(row.remaining_assets)}a</span>
                          {/if}
                        </td>
                        <td
                          class="num"
                          title={row.pending_migrates > 0
                            ? `${number.format(row.pending_migrates)} MIGRATE outbound${row.pending_migrates === 1 ? '' : 's'} signing`
                            : (rowUncreditedCount > 0
                              ? `${number.format(rowUncreditedCount)} broadcast MIGRATE tx${rowUncreditedCount === 1 ? '' : 's'} awaiting L1 confirmation & ActiveVault credit`
                              : undefined)}
                        >
                          {#if row.pending_migrates > 0}
                            <span class="tone-info">{number.format(row.pending_migrates)}</span>
                          {:else if rowUncreditedCount > 0}
                            <span class="tone-info">{number.format(rowUncreditedCount)}</span>
                          {:else}
                            <span class="ct-muted">0</span>
                          {/if}
                        </td>
                        <td>
                          <span
                            class="ct-badge {statusBadge.tone}"
                            class:ct-badge-tip={Boolean(statusBadge.title)}
                            title={statusBadge.title}
                          >{statusBadge.label}</span>
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </div>
        </div>

        <!-- RIGHT: RETIRING VAULTS + ROTATION SUMMARY -->
        <div class="ct-col">
          <div class="ct-subpanel">
            <div class="ct-subhead">
              <h3>RETIRING VAULTS</h3>
              <span>[{number.format(retiringVaults.length)} ACTIVE DRAIN]</span>
            </div>

            {#if retiringVaults.length === 0}
              <div class="ct-empty-row">
                {#if uncreditedMigrateCount > 0}
                  All retiring vaults broadcast; awaiting L1 confirmation for {number.format(uncreditedMigrateCount)} tx{uncreditedMigrateCount === 1 ? '' : 's'} ({formatUsd(uncreditedValueUsd)}).
                {:else}
                  All retiring vaults drained.
                {/if}
              </div>
            {:else}
              <div class="ct-table-wrap">
                <table class="ct-table ct-table-compact">
                  <thead>
                    <tr>
                      <th>VAULT</th>
                      <th>PROGRESS</th>
                      <th class="num">REMAINING</th>
                      <th class="num">TXS</th>
                      <th>FLAGS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each retiringVaults as vault (vault.pub_key)}
                      {@const hasVaultPct = vault.progress_pct !== null && vault.progress_pct !== undefined && Number.isFinite(Number(vault.progress_pct))}
                      {@const vaultPct = hasVaultPct ? Math.max(0, Math.min(100, Number(vault.progress_pct))) : 0}
                      {@const vaultUncredited = Math.max(0, Number(vault.uncredited_migrates || 0))}
                      {@const vaultUncreditedUsd = Math.max(0, Number(vault.uncredited_value_usd || 0))}
                      {@const vaultLeftUsd = (Number(vault.remaining_value_usd) || 0) + vaultUncreditedUsd}
                      {@const vaultWarn = vault.sub_dust_only || (vault.gas_hold_chains?.length || 0) > 0}
                      <tr class:row-err={vault.has_deficit} class:row-warn={!vault.has_deficit && vaultWarn}>
                        <td class="ct-vault-cell">
                          <span class="ct-mono-strong" title={vault.pub_key}>{vault.short_key}</span>
                          {#if vault.family === 'xmr'}
                            <span class="ct-badge info">XMR</span>
                          {/if}
                        </td>
                        <td class="ct-prog-cell ct-prog-cell-compact">
                          {#if hasVaultPct}
                            <div
                              class="ct-prog-inline"
                              title={vault.origin_value_usd != null
                                ? `${vaultPct.toFixed(1)}% credited · ${formatUsd(vaultLeftUsd)} of ${formatUsd(vault.origin_value_usd)} left${vaultUncredited > 0 ? ` (${formatUsd(vaultUncreditedUsd)} confirming)` : ''}`
                                : `${vaultPct.toFixed(1)}% credited`}
                            >
                              <div class="ct-bar ct-bar-sm" aria-hidden="true">
                                <i
                                  style={`width: ${vaultPct}%`}
                                  class:info={!vault.has_deficit && !vaultWarn && vaultUncredited > 0 && vault.remaining_coins_count === 0}
                                  class:warn={!vault.has_deficit && vaultWarn}
                                  class:err={vault.has_deficit}
                                ></i>
                              </div>
                              <span class="ct-prog-pct">{vaultPct.toFixed(1)}%</span>
                            </div>
                          {:else}
                            <span class="ct-muted" title="Origin vault balance snapshot unavailable">—</span>
                          {/if}
                        </td>
                        <td
                          class="num"
                          title={vault.origin_value_usd != null
                            ? `${formatUsd(vault.remaining_value_usd)} retiring${vaultUncredited > 0 ? ` + ${formatUsd(vaultUncreditedUsd)} confirming` : ''} of ${formatUsd(vault.origin_value_usd)} (${number.format(vault.remaining_coins_count)} coins)`
                            : `${formatUsd(vaultLeftUsd)} (${number.format(vault.remaining_coins_count)} coins)`}
                        >
                          <span class="ct-mono-strong">{formatUsd(vaultLeftUsd)}</span>
                          {#if vaultUncredited > 0 && vault.remaining_coins_count === 0}
                            <span class="tone-info"> · {number.format(vaultUncredited)}u</span>
                          {:else if vaultUncredited > 0}
                            <span class="ct-muted"> · {number.format(vault.remaining_coins_count)}c+{number.format(vaultUncredited)}u</span>
                          {:else}
                            <span class="ct-muted"> · {number.format(vault.remaining_coins_count)}c</span>
                          {/if}
                        </td>
                        <td class="num">{number.format((Number(vault.pending_tx_count) || 0) + vaultUncredited)}</td>
                        <td>
                          <div class="ct-flag-group">
                            {#if vaultUncredited > 0}
                              <span
                                class="ct-badge info"
                                title={`${number.format(vaultUncredited)} MIGRATE tx${vaultUncredited === 1 ? '' : 's'} (${formatUsd(vaultUncreditedUsd)}) awaiting L1 confirmation to credit new ActiveVault`}
                              >CONFIRMING</span>
                            {/if}
                            {#if vault.sub_dust_only}
                              <span class="ct-badge warn" title="Only sub-dust gas remainders left; burned after final round">SUB-DUST</span>
                            {/if}
                            {#if vault.has_deficit}
                              <span class="ct-badge err" title="Vault carries a recorded coin deficit">DEFICIT</span>
                            {/if}
                            {#if Array.isArray(vault.gas_hold_chains) && vault.gas_hold_chains.length > 0}
                              <span class="ct-badge warn" title={`Gas held for chains: ${vault.gas_hold_chains.join(', ')}`}>GAS HOLD</span>
                            {/if}
                            {#if vaultUncredited === 0 && !vault.sub_dust_only && !vault.has_deficit && !(vault.gas_hold_chains?.length > 0)}
                              <span class="ct-badge ok">DRAINING</span>
                            {/if}
                          </div>
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </div>

          <div class="ct-subpanel">
            <div class="ct-subhead">
              <h3>ACTIVE MIGRATION STEPS</h3>
              <span>
                {#if Number(migration.pending_migrate_count || 0) > 0}
                  [{number.format(migration.pending_migrate_count)} SIGNING NOW{#if uncreditedMigrateCount > 0} · {number.format(uncreditedMigrateCount)} CONFIRMING{/if}]
                {:else if uncreditedMigrateCount > 0}
                  [{number.format(uncreditedMigrateCount)} CONFIRMING ON L1]
                {:else if stalePendingCount > 0 && nextPruneBatch}
                  [{number.format(stalePendingCount)} HELD · PRUNE IN {formatTickingCountdown(nextPruneBatch.blocks_until_prune, nextPruneBatch.prune_eta_ms, countdownNowMs)}]
                {:else if stalePendingCount > 0}
                  [{number.format(stalePendingCount)} HELD PAST WINDOW]
                {:else if substage === 'MIGRATING_PAUSED'}
                  [ROUNDS PAUSED]
                {:else}
                  [ROUND {number.format(migration.current_round)} ACTIVE]
                {/if}
              </span>
            </div>

            <ol class="ct-motion-list" aria-label="Active migration steps in motion">
              <!-- STEP 01: LIVE MOTION RIGHT NOW -->
              <li class="ct-motion-item">
                <div class="ct-motion-top">
                  <div class="ct-motion-head">
                    <span class="ct-motion-idx">01</span>
                    {#if Number(migration.pending_migrate_count || 0) > 0}
                      <span class="ct-badge {anyActiveMigrateOverdue ? 'warn' : 'ok'}">
                        {anyActiveMigrateOverdue ? 'OVERDUE' : 'SIGNING'}
                      </span>
                      <strong class="ct-motion-title">
                        {number.format(migration.pending_migrate_count)} MIGRATE outbound{migration.pending_migrate_count === 1 ? '' : 's'} signing now
                      </strong>
                    {:else if uncreditedMigrateCount > 0}
                      <span class="ct-badge info">CONFIRMING</span>
                      <strong class="ct-motion-title">
                        {number.format(uncreditedMigrateCount)} MIGRATE tx{uncreditedMigrateCount === 1 ? '' : 's'} awaiting L1 confirmation &amp; vault credit
                      </strong>
                    {:else if stalePendingCount > 0}
                      <span class="ct-badge warn">RETRY HOLD</span>
                      <strong class="ct-motion-title">
                        {number.format(stalePendingCount)} unobserved migrate{stalePendingCount === 1 ? '' : 's'} awaiting {number.format(migration.stale_prune_blocks || 3000)}-blk auto-prune
                      </strong>
                    {:else if substage === 'MIGRATING_PAUSED'}
                      <span class="ct-badge err">PAUSED</span>
                      <strong class="ct-motion-title">Migration rounds paused (FUNDMIGRATIONINTERVAL=0)</strong>
                    {:else if signingHaltedMigrationChains.length > 0}
                      <span class="ct-badge err">BLOCKED</span>
                      <strong class="ct-motion-title">
                        Outbound signing halted on {signingHaltedMigrationChains.join(', ')}
                      </strong>
                    {:else}
                      <span class="ct-badge ok">ACTIVE</span>
                      <strong class="ct-motion-title">
                        {#if Number(migration.current_round) < Number(migration.configured_rounds || 2)}
                          Round {number.format(migration.current_round)} split transfers confirmed
                        {:else if gasHoldChainNames.length > 0}
                          Holding gas on {gasHoldChainNames.join(', ')} while tokens confirm
                        {:else}
                          Round {number.format(migration.current_round)} transfers confirmed
                        {/if}
                      </strong>
                    {/if}
                  </div>
                  {#if Number(migration.pending_migrate_count || 0) > 0 && activeMigratesTotalUsd > 0}
                    <span class="ct-motion-meta">{formatUsd(activeMigratesTotalUsd)}</span>
                  {:else if Number(migration.pending_migrate_count || 0) === 0 && uncreditedValueUsd > 0}
                    <span class="ct-motion-meta">{formatUsd(uncreditedValueUsd)}</span>
                  {/if}
                </div>

                {#if Number(migration.pending_migrate_count || 0) > 0}
                  {#if activeMigrateChains.length > 0}
                    <div class="ct-motion-pills">
                      {#each activeMigrateChains as entry (entry.chain)}
                        <span
                          class="ct-motion-pill"
                          class:warn={entry.overdue}
                          title={`${entry.count} MIGRATE outbound${entry.count === 1 ? '' : 's'} on ${entry.chain} (${formatUsd(entry.value_usd)}) · oldest ${entry.max_age_blocks} blks`}
                        >
                          <b>{entry.chain}</b> {number.format(entry.count)}
                          {#if entry.value_usd > 0}
                            <em class="ct-muted">· {formatUsd(entry.value_usd)}</em>
                          {/if}
                        </span>
                      {/each}
                    </div>
                  {/if}
                  {#if activeMigrates.length > 0}
                    <div class="ct-active-tx-list">
                      {#each activeMigrates.slice(0, 5) as item, i (`${item.chain}-${item.from_vault}-${item.asset}-${i}`)}
                        <div class="ct-active-tx-row" class:warn={item.overdue}>
                          <span class="ct-active-tx-route">
                            <b>{item.from_vault || 'vault'}</b>
                            {#if item.to_vault}
                              <span class="ct-muted">→</span> <b>{item.to_vault}</b>
                            {/if}
                          </span>
                          <span class="ct-active-tx-coin">
                            {number.format(item.amount)} {item.symbol}
                          </span>
                          <span class="ct-active-tx-usd">{formatUsd(item.value_usd)}</span>
                          <span class="ct-active-tx-age" class:tone-warn={item.overdue}>
                            +{number.format(item.age_blocks)}b
                          </span>
                        </div>
                      {/each}
                    </div>
                  {/if}
                  {#if uncreditedMigrateCount > 0 && uncreditedMigrateChains.length > 0}
                    <div class="ct-motion-pills">
                      {#each uncreditedMigrateChains as entry (entry.chain)}
                        <span
                          class="ct-motion-pill"
                          title={`${entry.count} broadcast ${entry.chain} MIGRATE tx${entry.count === 1 ? '' : 's'} (${formatUsd(entry.value_usd)}) awaiting L1 confirmation & ActiveVault credit`}
                        >
                          <b>{entry.chain}</b> {number.format(entry.count)} confirming
                          {#if entry.value_usd > 0}
                            <em class="ct-muted">· {formatUsd(entry.value_usd)}</em>
                          {/if}
                        </span>
                      {/each}
                    </div>
                  {/if}
                {:else if uncreditedMigrateCount > 0}
                  <p class="ct-motion-desc">
                    Broadcast &amp; debited from retiring vaults, but THORChain has not credited the destination ActiveVaults yet — waiting on L1 confirmations.
                  </p>
                  {#if uncreditedMigrateChains.length > 0}
                    <div class="ct-motion-pills">
                      {#each uncreditedMigrateChains as entry (entry.chain)}
                        <span
                          class="ct-motion-pill"
                          title={`${entry.count} ${entry.chain} MIGRATE tx${entry.count === 1 ? '' : 's'} (${formatUsd(entry.value_usd)}) awaiting L1 confirmation`}
                        >
                          <b>{entry.chain}</b> {number.format(entry.count)}
                          {#if entry.value_usd > 0}
                            <em class="ct-muted">· {formatUsd(entry.value_usd)}</em>
                          {/if}
                        </span>
                      {/each}
                    </div>
                  {/if}
                  {#if uncreditedMigrates.length > 0}
                    <div class="ct-active-tx-list">
                      {#each uncreditedMigrates.slice(0, 5) as item (`${item.out_hash}`)}
                        <div class="ct-active-tx-row">
                          <span class="ct-active-tx-route">
                            <b>{item.from_vault || 'vault'}</b>
                            {#if item.to_vault}
                              <span class="ct-muted">→</span> <b>{item.to_vault}</b>
                            {/if}
                          </span>
                          <span class="ct-active-tx-coin">
                            {number.format(item.amount)} {item.symbol}
                          </span>
                          <span class="ct-active-tx-usd">{formatUsd(item.value_usd)}</span>
                          <a
                            class="ct-inline-link"
                            href={txUrl(item.out_hash)}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={item.out_hash}
                          >tx ↗</a>
                        </div>
                      {/each}
                    </div>
                  {/if}
                {:else if stalePendingCount > 0}
                  <p class="ct-motion-desc">
                    Aged past the {number.format(migration.signing_period_blocks || 300)}-blk signing window — THORNode holds re-scheduling on affected chains until expired txouts auto-prune.
                  </p>
                  {#if stalePendingBatches.length > 0}
                    <div class="ct-batch-list">
                      {#each stalePendingBatches as batch (batch.height)}
                        {@const prunePct = Math.min(100, Math.max(0, Math.round((Number(batch.age_blocks || 0) / Math.max(1, Number(batch.prune_window_blocks || 3000))) * 100)))}
                        <div class="ct-batch-card">
                          <div class="ct-batch-top">
                            <span class="ct-batch-id">
                              {#if batch.round}<b>R{number.format(batch.round)}</b> · {/if}#{number.format(batch.height)}
                              {#if batch.total_migrates != null}
                                <span class="ct-muted">
                                  · {number.format(batch.observed_migrates)}/{number.format(batch.total_migrates)} done
                                </span>
                              {/if}
                              · <b class="tone-warn">{number.format(batch.pending_count)} pending</b>
                            </span>
                            <span
                              class="ct-batch-eta"
                              aria-live="off"
                              title={`Auto-prunes at block #${number.format(batch.prune_height)} (${number.format(batch.age_blocks)}/${number.format(batch.prune_window_blocks)} blks elapsed)`}
                            >
                              prunes in <b>{formatTickingCountdown(batch.blocks_until_prune, batch.prune_eta_ms, countdownNowMs)}</b>
                              <span class="ct-muted">(#{number.format(batch.prune_height)})</span>
                            </span>
                          </div>
                          <div
                            class="ct-bar ct-bar-xs"
                            aria-hidden="true"
                            title={`${number.format(batch.age_blocks)} / ${number.format(batch.prune_window_blocks)} blocks elapsed (${prunePct}%)`}
                          >
                            <i class="warn" style={`width: ${prunePct}%`}></i>
                          </div>
                          {#if Array.isArray(batch.by_chain) && batch.by_chain.length > 0}
                            <div class="ct-motion-pills">
                              {#each batch.by_chain as ch (ch.chain)}
                                <span class="ct-motion-pill warn">
                                  <b>{ch.chain}</b> {number.format(ch.count)}
                                </span>
                              {/each}
                            </div>
                          {:else if Array.isArray(batch.vaults) && batch.vaults.length > 0}
                            <div class="ct-motion-pills">
                              {#each batch.vaults as vShort (vShort)}
                                <span class="ct-motion-pill">{vShort}</span>
                              {/each}
                            </div>
                          {/if}
                        </div>
                      {/each}
                    </div>
                  {/if}
                {:else if signingHaltedMigrationChains.length > 0}
                  <p class="ct-motion-desc">
                    Retiring vaults cannot sign migrations on halted chains until signing resumes.
                  </p>
                {:else}
                  <p class="ct-motion-desc">
                    No active migrate outbounds queued; waiting for the next scheduled sweep tick.
                  </p>
                {/if}
              </li>

              <!-- STEP 02: NEXT SCHEDULED ROUND TICK -->
              <li class="ct-motion-item">
                <div class="ct-motion-top">
                  <div class="ct-motion-head">
                    <span class="ct-motion-idx">02</span>
                    <span class="ct-badge {Number(migration.interval_blocks) > 0 ? 'info' : 'err'}">
                      {Number(migration.interval_blocks) > 0 ? 'NEXT' : 'PAUSED'}
                    </span>
                    <strong class="ct-motion-title">
                      {#if Number(migration.interval_blocks) > 0 && migration.next_round_height != null}
                        Round {number.format((Number(migration.current_round) || 0) + 1)} sweep tick · #{number.format(migration.next_round_height)}
                      {:else}
                        Next round tick paused
                      {/if}
                    </strong>
                  </div>
                  {#if Number(migration.interval_blocks) > 0 && migration.blocks_until_next_round != null}
                    <span class="ct-motion-meta" aria-live="off">
                      {formatTickingCountdown(migration.blocks_until_next_round, migration.next_round_eta_ms, countdownNowMs)} · {number.format(migration.blocks_until_next_round)} blks
                    </span>
                  {/if}
                </div>
                <p class="ct-motion-desc">
                  {#if Number(migration.interval_blocks) <= 0}
                    Resume FUNDMIGRATIONINTERVAL to schedule further vault drains.
                  {:else if Number(migration.current_round) < Number(migration.configured_rounds || 2)}
                    Schedules final non-gas token sweeps and holds chain gas assets until token transfers confirm.
                  {:else if gasHoldChainNames.length > 0}
                    Sweeps held-back gas assets on {gasHoldChainNames.join(', ')} once pending token migrates observe.
                  {:else if stalePendingCount > 0}
                    Re-schedules unblocked chains every {number.format(migration.interval_blocks)} blks; held chains retry on the first tick after auto-prune.
                  {:else}
                    Schedules remaining transfers across {number.format(remainingChainsCount)} active chain{remainingChainsCount === 1 ? '' : 's'}.
                  {/if}
                </p>
              </li>

              <!-- STEP 03: VAULT RETIREMENT GATE -->
              <li class="ct-motion-item">
                <div class="ct-motion-top">
                  <div class="ct-motion-head">
                    <span class="ct-motion-idx">03</span>
                    <span class="ct-badge {retiringVaults.length === 0 && uncreditedMigrateCount > 0 ? 'info' : (subDustVaultsCount > 0 && subDustVaultsCount === retiringVaults.length ? 'warn' : 'muted')}">
                      {retiringVaults.length === 0 && uncreditedMigrateCount > 0 ? 'CONFIRMING' : (subDustVaultsCount > 0 && subDustVaultsCount === retiringVaults.length ? 'FINALIZING' : 'PENDING')}
                    </span>
                    <strong class="ct-motion-title">
                      {#if retiringVaults.length === 0 && uncreditedMigrateCount > 0}
                        Credit {number.format(uncreditedMigrateCount)} unconfirmed MIGRATE tx{uncreditedMigrateCount === 1 ? '' : 's'} to finish churn
                      {:else}
                        Retire {number.format(retiringVaults.length)} draining vault{retiringVaults.length === 1 ? '' : 's'} to finish churn
                      {/if}
                    </strong>
                  </div>
                  <span class="ct-motion-meta">
                    {number.format(drainedChainsCount)}/{number.format(migrationChains.length)} credited
                  </span>
                </div>
                <p class="ct-motion-desc">
                  {#if retiringVaults.length === 0 && uncreditedMigrateCount > 0}
                    All retiring vaults have broadcast their balances; waiting on L1 confirmations for {formatUsd(uncreditedValueUsd)} so THORChain credits the new ActiveVaults.
                  {:else if subDustVaultsCount > 0 && subDustVaultsCount === retiringVaults.length}
                    Only sub-dust gas remainders left — burned automatically on retirement to unlock the next churn.
                  {:else}
                    {formatUsd(migration.retiring_value_usd)} across {number.format(totalRemainingCoins)} coins remaining{#if uncreditedMigrateCount > 0}{' '}plus {formatUsd(uncreditedValueUsd)} across {number.format(uncreditedMigrateCount)} unconfirmed tx{uncreditedMigrateCount === 1 ? '' : 's'} awaiting vault credit{/if}{#if subDustVaultsCount > 0}{' '}({number.format(subDustVaultsCount)} vault{subDustVaultsCount === 1 ? '' : 's'} sub-dust only){/if}; churn completes once all retiring vaults empty and every MIGRATE is credited.
                  {/if}
                </p>
              </li>
            </ol>
          </div>
        </div>
      </div>
    {/if}

    <!-- COMPACT FOOTER LINE -->
    <div class="ct-footer">
      <span>
        Block #{number.format(Number(model.height) || 0)} · {secondsPerBlock.toFixed(1)}s/blk
      </span>
      <span>
        {#if previewScenario}
          Dev preview ({previewScenario})
        {:else}
          {source === 'direct-fallback' ? 'Direct THORNode + RPC fallback' : 'Shared per-block read model'}
          {#if model.as_of} · {formatLocalTime(model.as_of)}{/if}
        {/if}
      </span>
    </div>
    </div>
    {/if}
  </section>
{/if}

<style>
  .ct-panel {
    margin-bottom: 16px;
    border: 1px solid var(--term-border, #1a1a1a);
    border-left: 2px solid var(--term-accent, #18e078);
    border-radius: 0;
    background: var(--term-surface, #0a0a0a);
    color: var(--term-text-body, #f5f5f5);
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
  }
  .ct-panel.tone-warn {
    border-left-color: var(--term-amber, #f2be36);
  }
  .ct-panel.tone-err {
    border-left-color: var(--term-error, #ff6b78);
  }

  /* 1. HEADER */
  .ct-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 14px;
    min-height: 44px;
    padding: 9px 16px;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
  }
  .ct-header-left,
  .ct-header-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    min-width: 0;
  }
  .ct-panel.collapsed .ct-header {
    border-bottom: none;
  }
  .ct-header h2 {
    margin: 0;
    color: var(--term-text, #ffffff);
    font: 700 12px/1.3 var(--term-font-mono, 'JetBrains Mono', monospace);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .ct-title-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    cursor: pointer;
  }
  .ct-title-toggle:hover,
  .ct-title-toggle:focus-visible {
    color: var(--term-accent, #18e078);
    outline: none;
  }
  .ct-caret {
    color: var(--term-text-4, #b4b4b4);
    font-size: 11px;
    line-height: 1;
  }
  .ct-title-toggle:hover .ct-caret {
    color: var(--term-accent, #18e078);
  }
  .ct-marker {
    color: var(--term-accent, #18e078);
    margin-right: 1px;
  }
  .ct-collapsed-summary {
    color: var(--term-text-3, #e0e0e0);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .ct-collapse-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border: 1px solid var(--term-border, #1a1a1a);
    background: transparent;
    color: var(--term-text-2, #ececec);
    font: 600 11px/1.3 var(--term-font-mono, 'JetBrains Mono', monospace);
    letter-spacing: 0.04em;
    cursor: pointer;
    white-space: nowrap;
  }
  .ct-collapse-btn span {
    color: var(--term-accent, #18e078);
  }
  .ct-collapse-btn:hover,
  .ct-collapse-btn:focus-visible {
    border-color: var(--term-accent, #18e078);
    color: var(--term-accent, #18e078);
    outline: none;
  }
  .ct-panel.tone-warn .ct-marker { color: var(--term-amber, #f2be36); }
  .ct-panel.tone-err .ct-marker { color: var(--term-error, #ff6b78); }

  .ct-stage-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 9px;
    border: 1px solid var(--term-border, #1a1a1a);
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .ct-stage-pill.ok {
    border-color: rgba(24, 224, 120, 0.45);
    background: rgba(24, 224, 120, 0.1);
    color: var(--term-accent, #18e078);
  }
  .ct-stage-pill.warn {
    border-color: rgba(242, 190, 54, 0.45);
    background: rgba(242, 190, 54, 0.09);
    color: var(--term-amber, #f2be36);
  }
  .ct-stage-pill.err {
    border-color: rgba(255, 107, 120, 0.45);
    background: rgba(255, 107, 120, 0.1);
    color: var(--term-error, #ff6b78);
  }

  .ct-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    animation: ct-pulse 2s infinite;
  }
  .ct-stage-pill.ok .ct-dot {
    background: var(--term-accent, #18e078);
    box-shadow: 0 0 6px rgba(24, 224, 120, 0.45);
  }
  .ct-stage-pill.warn .ct-dot {
    background: var(--term-amber, #f2be36);
  }
  .ct-stage-pill.err .ct-dot {
    background: var(--term-error, #ff6b78);
  }

  .ct-chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 6px;
    border: 1px solid var(--term-border, #1a1a1a);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    white-space: nowrap;
  }
  .ct-chip.warn {
    border-color: rgba(242, 190, 54, 0.4);
    background: rgba(242, 190, 54, 0.08);
    color: var(--term-amber, #f2be36);
  }
  .ct-chip.info {
    border-color: rgba(120, 176, 255, 0.4);
    background: rgba(120, 176, 255, 0.08);
    color: var(--term-info, #78b0ff);
  }

  .ct-meta-tag {
    color: var(--term-text-3, #e0e0e0);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.05em;
    white-space: nowrap;
  }
  .ct-ext-link {
    color: var(--term-text-3, #e0e0e0);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-decoration: none;
    white-space: nowrap;
    transition: color 0.15s ease;
  }
  .ct-ext-link:hover {
    color: var(--term-accent, #18e078);
  }
  .ct-ext-link:focus-visible,
  .ct-inline-link:focus-visible,
  .ct-missing summary:focus-visible {
    outline: 1px solid var(--term-accent, #18e078);
    outline-offset: 2px;
  }

  /* 2. 3-STEP HORIZONTAL STAGE RAIL */
  .ct-rail {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    margin: 0;
    padding: 0;
    list-style: none;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface-inset, #060606);
  }
  .ct-step {
    position: relative;
    padding: 11px 16px;
    border-right: 1px solid var(--term-border, #1a1a1a);
    min-width: 0;
  }
  .ct-step:last-child {
    border-right: 0;
  }
  .ct-step.step-active {
    border-left: 2px solid var(--term-accent, #18e078);
    background: rgba(24, 224, 120, 0.06);
  }
  .ct-step.step-warn {
    border-left: 2px solid var(--term-amber, #f2be36);
    background: rgba(242, 190, 54, 0.06);
  }
  .ct-step.step-err {
    border-left: 2px solid var(--term-error, #ff6b78);
    background: rgba(255, 107, 120, 0.07);
  }
  .ct-step.step-done {
    background: var(--term-surface, #0a0a0a);
  }
  .ct-step.step-pending {
    background: var(--term-surface-inset, #060606);
  }

  .ct-step-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .ct-step-idx {
    color: var(--term-accent, #18e078);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    flex-shrink: 0;
  }
  .ct-step.step-warn .ct-step-idx { color: var(--term-amber, #f2be36); }
  .ct-step.step-err .ct-step-idx { color: var(--term-error, #ff6b78); }
  .ct-step.step-pending .ct-step-idx { color: var(--term-text-5, #c8c8c8); }

  .ct-step-label {
    color: var(--term-text, #ffffff);
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .ct-step.step-pending .ct-step-label {
    color: var(--term-text-4, #d4d4d4);
  }

  .ct-step-state {
    margin-left: auto;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    white-space: nowrap;
  }
  .ct-step-state.done,
  .ct-step-state.active { color: var(--term-accent, #18e078); }
  .ct-step-state.warn { color: var(--term-amber, #f2be36); }
  .ct-step-state.err { color: var(--term-error, #ff6b78); }
  .ct-step-state.pending { color: var(--term-text-5, #c8c8c8); }

  .ct-step-summary {
    margin-top: 5px;
    color: var(--term-text-3, #e0e0e0);
    font-size: 11px;
    line-height: 1.4;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ct-step.step-pending .ct-step-summary {
    color: var(--term-text-5, #c8c8c8);
  }

  .ct-step-arrow {
    position: absolute;
    top: 50%;
    right: -9px;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 17px;
    height: 17px;
    transform: translateY(-50%);
    border: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface, #0a0a0a);
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
    line-height: 1;
  }

  /* 3. CONDITIONAL ALERTS */
  .ct-alerts {
    border-bottom: 1px solid var(--term-border, #1a1a1a);
  }
  .ct-alert {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 9px 16px;
    border-top: 1px solid var(--term-border-faint, #111111);
  }
  .ct-alert:first-child { border-top: 0; }
  .ct-alert.err {
    background: rgba(255, 107, 120, 0.07);
  }
  .ct-alert.warn {
    background: rgba(242, 190, 54, 0.06);
  }
  .ct-alert.info {
    background: rgba(120, 176, 255, 0.06);
  }
  .ct-alert-tag {
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.1em;
    flex-shrink: 0;
  }
  .ct-alert.err .ct-alert-tag { color: var(--term-error, #ff6b78); }
  .ct-alert.warn .ct-alert-tag { color: var(--term-amber, #f2be36); }
  .ct-alert.info .ct-alert-tag { color: var(--term-info, #78b0ff); }

  .ct-alert-text {
    margin: 0;
    color: var(--term-text-2, #ececec);
    font-family: var(--term-font-body, 'DM Sans', -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.5;
  }
  .ct-inline-link {
    margin-left: 6px;
    color: var(--term-accent, #18e078);
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
    font-size: 11px;
    font-weight: 700;
    text-decoration: none;
    white-space: nowrap;
  }
  .ct-inline-link:hover {
    color: var(--term-text, #ffffff);
    text-decoration: underline;
  }

  /* 4. FLUSH 4-CELL TELEMETRY STRIP */
  .ct-telemetry {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface, #0a0a0a);
  }
  .ct-cell {
    position: relative;
    padding: 13px 16px;
    border-right: 1px solid var(--term-border, #1a1a1a);
    min-width: 0;
  }
  .ct-cell:last-child {
    border-right: 0;
  }
  .ct-cell-idx {
    position: absolute;
    top: 11px;
    right: 12px;
    color: var(--term-text-5, #c8c8c8);
    font-size: 11px;
    font-weight: 600;
  }
  .ct-cell-label {
    display: block;
    padding-right: 24px;
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  .ct-cell-val {
    display: block;
    margin-top: 8px;
    color: var(--term-text, #ffffff);
    font-size: 20px;
    font-weight: 800;
    line-height: 1.15;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .ct-val-inline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .ct-val-inline .ct-cell-val {
    margin-top: 0;
  }
  .ct-cell-sub {
    display: block;
    margin-top: 6px;
    color: var(--term-text-3, #e0e0e0);
    font-size: 11px;
    line-height: 1.4;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ct-bar {
    height: 4px;
    margin-top: 7px;
    background: #1a1a1a;
  }
  .ct-bar i {
    display: block;
    height: 100%;
    background: var(--term-accent, #18e078);
  }
  .ct-bar i.info { background: #64d2ff; }
  .ct-bar i.warn { background: var(--term-amber, #f2be36); }
  .ct-bar i.err { background: var(--term-error, #ff6b78); }
  .ct-bar-sm {
    flex: 1;
    min-width: 54px;
    margin-top: 0;
  }

  /* 5. 2-COLUMN DETAIL BODY */
  .ct-detail-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(0, 0.95fr);
    background: var(--term-surface, #0a0a0a);
  }
  .ct-col {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .ct-col:first-child {
    border-right: 1px solid var(--term-border, #1a1a1a);
  }

  .ct-subpanel {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .ct-subpanel + .ct-subpanel {
    border-top: 1px solid var(--term-border, #1a1a1a);
  }
  .ct-subhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 16px;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface-inset, #060606);
  }
  .ct-subhead h3 {
    margin: 0;
    color: var(--term-text-2, #ececec);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  .ct-subhead span {
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .ct-subhead-actions {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }
  .ct-sub-toggle {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--term-accent, #18e078);
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    cursor: pointer;
    white-space: nowrap;
  }
  .ct-sub-toggle:hover {
    text-decoration: underline;
  }

  /* TABLES */
  .ct-table-wrap {
    overflow-x: auto;
  }
  .ct-table {
    width: 100%;
    min-width: 480px;
    border-collapse: collapse;
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
  }
  .ct-table.ct-table-compact {
    min-width: 390px;
  }
  .ct-table th {
    padding: 8px 14px;
    background: #080808;
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-align: left;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .ct-table td {
    padding: 8px 14px;
    border-top: 1px solid var(--term-border-faint, #111111);
    color: var(--term-text-2, #ececec);
    font-size: 11px;
    line-height: 1.4;
    vertical-align: middle;
    white-space: nowrap;
  }
  .ct-table th.num,
  .ct-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .ct-table tbody tr:hover {
    background: var(--term-surface-hover, #0d0d0d);
  }
  .ct-table tbody tr.row-warn {
    background: rgba(242, 190, 54, 0.03);
  }
  .ct-table tbody tr.row-err {
    background: rgba(255, 107, 120, 0.05);
  }

  .ct-vault-cell {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .ct-vault-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .ct-vault-toggle:hover .ct-mono-strong {
    color: var(--term-accent, #18e078);
  }
  .ct-row-caret {
    display: inline-block;
    width: 9px;
    color: var(--term-text-4, #a0a0a0);
    font-size: 10px;
    text-align: center;
  }
  .ct-vault-toggle:hover .ct-row-caret,
  .ct-table tbody tr.row-expanded .ct-row-caret {
    color: var(--term-accent, #18e078);
  }
  .ct-vote-tag {
    color: var(--term-text-4, #b0b0b0);
    font-size: 10px;
  }
  .ct-inline-quorum {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
  }
  .ct-signals-inline {
    display: inline-flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 5px;
  }
  .ct-sig {
    display: inline-block;
    padding: 1px 5px;
    border: 1px solid #262626;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  .ct-sig.ok {
    border-color: rgba(24, 224, 120, 0.32);
    background: rgba(24, 224, 120, 0.08);
    color: var(--term-accent, #18e078);
  }
  .ct-sig.warn {
    border-color: rgba(242, 190, 54, 0.35);
    background: rgba(242, 190, 54, 0.08);
    color: var(--term-amber, #f2be36);
  }
  .ct-sig.err {
    border-color: rgba(255, 107, 120, 0.38);
    background: rgba(255, 107, 120, 0.1);
    color: var(--term-error, #ff6b78);
  }
  .ct-table tbody tr.ct-vault-drawer-row,
  .ct-table tbody tr.ct-vault-drawer-row:hover {
    background: var(--term-surface-inset, #060606);
  }
  .ct-table td.ct-vault-drawer-cell {
    padding: 0;
    white-space: normal;
  }
  .ct-vault-drawer {
    padding: 10px 14px 12px;
    border-left: 2px solid var(--term-border-strong, #2a2a2a);
    background: #050505;
  }
  .ct-vault-drawer.tone-ok { border-left-color: var(--term-accent, #18e078); }
  .ct-vault-drawer.tone-warn { border-left-color: var(--term-amber, #f2be36); }
  .ct-vault-drawer.tone-err { border-left-color: var(--term-error, #ff6b78); }
  .ct-vault-drawer-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 12px;
    margin-bottom: 8px;
  }
  .ct-vault-drawer-left,
  .ct-vault-drawer-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .ct-drawer-tag {
    padding: 1px 6px;
    border: 1px solid #222222;
    background: #0b0b0b;
    color: var(--term-text-3, #d8d8d8);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.05em;
  }
  .ct-drawer-tag.warn {
    border-color: rgba(242, 190, 54, 0.35);
    color: var(--term-amber, #f2be36);
  }
  .ct-vault-members {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .ct-member-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 7px;
    border: 1px solid #1d1d1d;
    background: #0b0b0b;
    color: var(--term-text-2, #e8e8e8);
    font-size: 10.5px;
    line-height: 1.2;
    cursor: help;
  }
  .ct-member-chip.voted-ok {
    border-color: rgba(24, 224, 120, 0.28);
    background: rgba(24, 224, 120, 0.05);
  }
  .ct-member-chip.voted-err {
    border-color: rgba(255, 107, 120, 0.42);
    background: rgba(255, 107, 120, 0.08);
  }
  .ct-member-chip.is-ready:not(.voted-err) {
    border-color: rgba(24, 224, 120, 0.35);
  }
  .ct-member-dot {
    font-style: normal;
    font-weight: 700;
    color: var(--term-text-5, #777777);
  }
  .ct-member-chip.voted-ok .ct-member-dot {
    color: var(--term-accent, #18e078);
  }
  .ct-member-chip.voted-err .ct-member-dot {
    color: var(--term-error, #ff6b78);
  }
  .ct-member-addr {
    font-weight: 700;
    color: var(--term-text, #ffffff);
  }
  .ct-member-chip em {
    font-style: normal;
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.04em;
  }
  .ct-member-chip em.tag-ok { color: var(--term-accent, #18e078); }
  .ct-member-chip em.tag-warn { color: var(--term-amber, #f2be36); }
  .ct-member-chip em.tag-err { color: var(--term-error, #ff6b78); }
  .ct-member-chip em.tag-dim { color: var(--term-text-4, #9c9c9c); }
  .ct-chain-cell {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .ct-chain-icon {
    width: 16px;
    height: 16px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .ct-chain-fallback {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border: 1px solid #262626;
    color: var(--term-text-3, #e0e0e0);
    font-size: 10px;
    font-weight: 700;
  }
  .ct-prog-cell {
    min-width: 132px;
  }
  .ct-prog-cell-compact {
    min-width: 112px;
  }
  .ct-prog-inline {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ct-prog-pct {
    min-width: 44px;
    text-align: right;
    color: var(--term-text, #ffffff);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .ct-mono-strong {
    color: var(--term-text, #ffffff);
    font-weight: 700;
  }
  .ct-mono-val {
    color: var(--term-text-2, #ececec);
    font-weight: 600;
  }
  .ct-chains-val {
    color: var(--term-text-3, #e0e0e0);
    cursor: help;
  }
  .ct-badge-tip {
    cursor: help;
  }
  .ct-explain {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-top: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-inset, #060606);
  }
  .ct-explain-row {
    display: grid;
    grid-template-columns: 118px minmax(0, 1fr);
    gap: 6px 12px;
    align-items: baseline;
  }
  .ct-explain-key {
    color: var(--term-text-4, #b4b4b4);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .ct-explain.tone-err .ct-explain-row:first-child .ct-explain-key {
    color: var(--term-error, #ff6b78);
  }
  .ct-explain.tone-warn .ct-explain-row:first-child .ct-explain-key {
    color: var(--term-amber, #f2be36);
  }
  .ct-explain.tone-ok .ct-explain-row:first-child .ct-explain-key {
    color: var(--term-accent, #18e078);
  }
  .ct-explain-row:last-child .ct-explain-key {
    color: var(--term-accent, #18e078);
  }
  .ct-explain-text {
    margin: 0;
    color: var(--term-text-2, #ececec);
    font-family: var(--term-font-body, 'DM Sans', -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.5;
  }
  @media (max-width: 640px) {
    .ct-explain-row {
      grid-template-columns: 1fr;
      gap: 3px;
    }
  }
  .ct-muted {
    color: var(--term-text-5, #c8c8c8);
  }
  .ct-sep {
    color: var(--term-text-5, #c8c8c8);
  }

  /* BADGES */
  .ct-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border: 1px solid var(--term-border, #1a1a1a);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .ct-badge.ok {
    border-color: rgba(24, 224, 120, 0.38);
    background: rgba(24, 224, 120, 0.08);
    color: var(--term-accent, #18e078);
  }
  .ct-badge.warn {
    border-color: rgba(242, 190, 54, 0.42);
    background: rgba(242, 190, 54, 0.08);
    color: var(--term-amber, #f2be36);
  }
  .ct-badge.err {
    border-color: rgba(255, 107, 120, 0.44);
    background: rgba(255, 107, 120, 0.1);
    color: var(--term-error, #ff6b78);
  }
  .ct-badge.info {
    border-color: rgba(120, 176, 255, 0.42);
    background: rgba(120, 176, 255, 0.09);
    color: var(--term-info, #78b0ff);
  }
  .ct-flag-group {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  /* COLLAPSIBLE MISSING NODES */
  .ct-missing {
    border-top: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface-inset, #060606);
  }
  .ct-missing summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 16px;
    cursor: pointer;
    list-style: none;
    font-size: 11px;
    color: var(--term-text-2, #ececec);
  }
  .ct-missing summary::-webkit-details-marker { display: none; }
  .ct-missing summary:hover {
    background: var(--term-surface-hover, #0d0d0d);
  }
  .ct-missing-title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .ct-toggle-glyph::before {
    content: '[+]';
    color: var(--term-amber, #f2be36);
    font-weight: 700;
  }
  .ct-missing[open] .ct-toggle-glyph::before {
    content: '[-]';
    color: var(--term-accent, #18e078);
  }
  .ct-missing-counts {
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
    font-weight: 600;
  }
  .ct-missing-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 10px 16px 14px;
    border-top: 1px solid var(--term-border-faint, #111111);
    background: var(--term-surface, #0a0a0a);
  }
  .ct-node-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 7px;
    border: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface-inset, #060606);
    color: var(--term-text-2, #ececec);
    font-size: 11px;
    cursor: default;
  }
  .ct-node-chip em {
    font-style: normal;
    font-size: 11px;
    font-weight: 700;
  }
  .ct-node-chip em.ready { color: var(--term-accent, #18e078); }
  .ct-node-chip em.active { color: var(--term-text-4, #d4d4d4); }

  /* VALIDATOR TRANSITION */
  .ct-transition-body {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ct-transition-group {
    padding: 10px 14px 12px;
    min-width: 0;
  }
  .ct-transition-group:first-child {
    border-right: 1px solid var(--term-border-faint, #111111);
  }
  .ct-group-title {
    margin-bottom: 8px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .ct-node-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ct-node-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border: 1px solid var(--term-border-faint, #111111);
    background: var(--term-surface-inset, #060606);
    font-size: 11px;
  }
  .ct-node-addr {
    color: var(--term-text, #ffffff);
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-node-bond {
    margin-left: auto;
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
    white-space: nowrap;
  }
  .ct-empty-row {
    padding: 10px 14px;
    color: var(--term-text-4, #d4d4d4);
    font-family: var(--term-font-body, 'DM Sans', -apple-system, sans-serif);
    font-size: 13px;
  }
  .ct-transition-group .ct-empty-row {
    padding: 4px 0;
  }

  /* BLAME PANEL */
  .ct-blame-panel {
    background: rgba(255, 107, 120, 0.03);
  }
  .ct-failure-list {
    display: flex;
    flex-direction: column;
  }
  .ct-failure-item {
    padding: 10px 16px;
    border-top: 1px solid var(--term-border-faint, #111111);
  }
  .ct-failure-item:first-child { border-top: 0; }
  .ct-failure-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    color: var(--term-text, #ffffff);
  }
  .ct-failure-tags {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .ct-failure-reason {
    margin: 5px 0 0;
    color: var(--term-text-2, #ececec);
    font-family: var(--term-font-body, 'DM Sans', -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.45;
  }
  .ct-blamed-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 8px;
  }
  .ct-blamed-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 7px;
    border: 1px solid rgba(255, 107, 120, 0.4);
    background: rgba(255, 107, 120, 0.09);
    color: var(--term-text, #ffffff);
    font-size: 11px;
  }
  .ct-blamed-chip em {
    font-style: normal;
    color: var(--term-error, #ff6b78);
    font-weight: 700;
  }

  /* ACTIVE MIGRATION STEPS (MIGRATING) */
  .ct-motion-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .ct-motion-item {
    padding: 10px 14px;
    border-bottom: 1px solid var(--term-border-faint, #111111);
  }
  .ct-motion-item:last-child {
    border-bottom: 0;
  }
  .ct-motion-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 10px;
  }
  .ct-motion-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .ct-motion-idx {
    color: var(--term-text-5, #b4b4b4);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.1em;
  }
  .ct-motion-title {
    color: var(--term-text, #ffffff);
    font-size: 12px;
    font-weight: 700;
  }
  .ct-motion-meta {
    color: var(--term-text-3, #e0e0e0);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .ct-motion-desc {
    margin: 6px 0 0;
    color: var(--term-text-3, #d4d4d4);
    font-family: var(--term-font-body, 'DM Sans', -apple-system, sans-serif);
    font-size: 12.5px;
    line-height: 1.45;
  }
  .ct-motion-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 7px;
  }
  .ct-motion-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border: 1px solid var(--term-border-strong, #2a2a2a);
    background: var(--term-surface-inset, #060606);
    color: var(--term-text-2, #ececec);
    font-size: 10.5px;
  }
  .ct-motion-pill b {
    color: var(--term-text, #ffffff);
    font-weight: 700;
  }
  .ct-motion-pill em {
    font-style: normal;
  }
  .ct-motion-pill.warn {
    border-color: rgba(242, 190, 54, 0.38);
    background: rgba(242, 190, 54, 0.06);
  }
  .ct-motion-pill.warn b {
    color: var(--term-amber, #f2be36);
  }
  .ct-batch-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
  }
  .ct-batch-card {
    padding: 8px 10px;
    border: 1px solid var(--term-border, #1a1a1a);
    border-left: 2px solid var(--term-amber, #f2be36);
    background: var(--term-surface-inset, #060606);
  }
  .ct-batch-top {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px 10px;
    font-size: 11px;
  }
  .ct-batch-id {
    color: var(--term-text-2, #ececec);
  }
  .ct-batch-id b {
    color: var(--term-text, #ffffff);
  }
  .ct-batch-id b.tone-warn {
    color: var(--term-amber, #f2be36);
  }
  .ct-batch-eta {
    color: var(--term-text-3, #d4d4d4);
    font-size: 11px;
    white-space: nowrap;
  }
  .ct-batch-eta b {
    color: var(--term-amber, #f2be36);
  }
  .ct-bar.ct-bar-xs {
    height: 3px;
    margin-top: 6px;
  }
  .ct-active-tx-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 8px;
  }
  .ct-active-tx-row {
    display: grid;
    grid-template-columns: minmax(0, 1.1fr) minmax(0, 1.1fr) auto auto;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    border: 1px solid var(--term-border-faint, #111111);
    background: var(--term-surface-inset, #060606);
    font-size: 11px;
  }
  .ct-active-tx-row.warn {
    border-color: rgba(242, 190, 54, 0.35);
  }
  .ct-active-tx-route {
    color: var(--term-text-2, #ececec);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ct-active-tx-coin {
    color: var(--term-text, #ffffff);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ct-active-tx-usd {
    color: var(--term-accent, #18e078);
    font-weight: 600;
    white-space: nowrap;
  }
  .ct-active-tx-age {
    color: var(--term-text-4, #d4d4d4);
    white-space: nowrap;
  }

  /* FOOTER */
  .ct-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 16px;
    border-top: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface-inset, #060606);
    color: var(--term-text-4, #d4d4d4);
    font-size: 11px;
  }

  /* TONES */
  .tone-ok { color: var(--term-accent, #18e078); }
  .tone-warn { color: var(--term-amber, #f2be36); }
  .tone-err { color: var(--term-error, #ff6b78); }
  .tone-info { color: var(--term-info, #78b0ff); }
  .tone-muted { color: var(--term-text-5, #c8c8c8); }

  @keyframes ct-pulse {
    50% { opacity: 0.45; }
  }

  /* RESPONSIVE CONTAINER QUERIES (inherits status-dash container from StatusDashboard) */
  @container status-dash (max-width: 1100px) {
    .ct-transition-body {
      grid-template-columns: 1fr;
    }
    .ct-transition-group:first-child {
      border-right: 0;
      border-bottom: 1px solid var(--term-border-faint, #111111);
    }
  }

  @container status-dash (max-width: 960px) {
    .ct-detail-grid {
      grid-template-columns: 1fr;
    }
    .ct-col:first-child {
      border-right: 0;
      border-bottom: 1px solid var(--term-border, #1a1a1a);
    }
    .ct-transition-body {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .ct-transition-group:first-child {
      border-right: 1px solid var(--term-border-faint, #111111);
      border-bottom: 0;
    }
  }

  @container status-dash (max-width: 820px) {
    .ct-telemetry {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .ct-cell:nth-child(2) {
      border-right: 0;
    }
    .ct-cell:nth-child(-n + 2) {
      border-bottom: 1px solid var(--term-border, #1a1a1a);
    }
  }

  @container status-dash (max-width: 640px) {
    .ct-rail {
      grid-template-columns: 1fr;
    }
    .ct-step {
      border-right: 0;
      border-bottom: 1px solid var(--term-border, #1a1a1a);
    }
    .ct-step:last-child {
      border-bottom: 0;
    }
    .ct-step-arrow {
      display: none;
    }
    .ct-transition-body {
      grid-template-columns: 1fr;
    }
    .ct-transition-group:first-child {
      border-right: 0;
      border-bottom: 1px solid var(--term-border-faint, #111111);
    }
    .ct-active-tx-row {
      grid-template-columns: minmax(0, 1fr) auto auto;
    }
    .ct-active-tx-route {
      grid-column: 1 / -1;
    }
  }

  @container status-dash (max-width: 480px) {
    .ct-header,
    .ct-step,
    .ct-cell,
    .ct-subhead,
    .ct-footer {
      padding-left: 12px;
      padding-right: 12px;
    }
    .ct-cell-idx {
      display: none;
    }
    .ct-cell-val {
      font-size: 17px;
    }
  }
</style>
