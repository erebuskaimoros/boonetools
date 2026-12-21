<script>
  import { onMount, tick } from 'svelte';
  import Footer from './lib/Footer.svelte';
  import SwapPanel from './lib/swap/SwapPanel.svelte';
  import Snow from './lib/Snow.svelte';
  import Banner from './lib/Banner.svelte';
  import { trackFirstPartyPageView } from './lib/page-view-analytics.js';
  import ToolNavigation from './lib/navigation/ToolNavigation.svelte';
  import { isNavigationSearchShortcut } from './lib/navigation/search.js';
  import { hasSavedWalletConnectSession } from './lib/limit-orders/wallet-config.js';
  import './lib/styles/variables.css';

  const BASE_PATH = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
  function stripBase(pathname) {
    return BASE_PATH && pathname.startsWith(BASE_PATH)
      ? pathname.slice(BASE_PATH.length) || '/'
      : pathname;
  }

  const HOLIDAY_MODE = new Date().getMonth() === 11; // Auto-enable in December
  const SHOW_BANNER = false; // Easy to toggle banner on/off
  const SHOW_LIMIT_ORDERS = import.meta.env.DEV;
  const SHOW_VOTE_TRACKER = true;

  // Check for desktop app iframe mode
  let isDesktopApp = false;

  let selectedApp = null;
  let loadedComponent = null;
  let isLoadingApp = false;
  let appLoadError = '';
  let componentLoadSequence = 0;

  const COMPONENT_RELOAD_KEY = 'boonetools-component-reload';
  const STALE_COMPONENT_ERROR = /(?:failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|chunkloaderror)/i;

  const rapidSwapsApp = {
    name: "Rapid Swaps",
    component: () => import("./lib/RapidSwaps.svelte"),
    icon: "⚡",
    path: "rapid-swaps",
    description: "Track live rapid streams plus the largest and latest recorded rapid swaps"
  };

  const statusApp = {
    name: "Network Status",
    component: () => import("./lib/StatusDashboard.svelte"),
    icon: "●",
    path: "status",
    description: "Live THORChain chain availability, network changes, and governance activity"
  };

  const tcFeeDashApp = {
    name: "TC Fee Dash",
    component: () => import("./lib/TCFeeDash.svelte"),
    icon: "$",
    path: "tc-fee-dash",
    description: "Track TC fee capture against global exchange volume"
  };

  const poolDislocationApp = {
    name: "Pool Dislocation",
    component: () => import("./lib/PoolDislocation.svelte"),
    icon: "±",
    path: "pool-dislocation",
    description: "Track seven-day THORChain pool price deviation from oracle and Binance references"
  };

  const poolAnalysisApp = {
    name: "Pool Analysis",
    component: () => import("./lib/PoolAnalysis.svelte"),
    icon: "∿",
    path: "pool-analysis",
    description: "Compare THORChain pool depth, volume, pool-generated liquidity fees, and all-time fee history"
  };

  const financialsApp = {
    name: "Financials",
    component: () => import("./lib/Financials.svelte"),
    icon: "▥",
    path: "financials",
    description: "Track THORChain protocol volume, system income, and daily bonding APR"
  };

  const polTvlApp = {
    name: "POL TVL",
    component: () => import("./lib/POLTracker.svelte"),
    icon: "≋",
    path: "pol-tvl",
    description: "Track daily synth backing, locked Treasury LP total, and Reserve POL"
  };

  const systemIncomePolApp = {
    name: "System Income POL",
    component: () => import("./lib/SystemIncomePOL.svelte"),
    icon: "◈",
    path: "pol-tracker",
    description: "Track live system income funding, deployments, pool positions, and estimated fees"
  };

  const burnTrackerApp = {
    name: "Burn Tracker",
    component: () => import("./lib/BurnTracker.svelte"),
    icon: "△",
    path: "burn-tracker",
    description: "Track daily and cumulative RUNE burned through system income"
  };

  const supplyApp = {
    name: "RUNE Supply",
    component: () => import("./lib/SupplyDashboard.svelte"),
    icon: "∑",
    path: "supply",
    keywords: ['rune', 'circulating', 'cex', 'binance', 'kraken', 'kucoin', 'bybit', 'burn', 'reserve', 'bonded', 'pooled'],
    description: "Track live RUNE supply composition, burn cap, daily stacked distribution, and verified CEX wallet holdings"
  };

  const wasmArbEconomicsApp = {
    name: "Wasm Arb Economics",
    component: () => import("./lib/WasmArbEconomics.svelte"),
    icon: "↔",
    path: "wasm-arb-economics",
    description: "Measure Wasm arb activity, liquidity fees, Rujira revenue, and value captured by THORChain"
  };

  const positionTrackerApp = {
    name: "Thorfolio",
    component: () => import("./lib/PositionTracker.svelte"),
    icon: "🔗",
    path: "thorfolio",
    keywords: ['portfolio', 'wallet', 'staking'],
    description: "Track and manage bonds, LP positions, and TCY across multiple addresses"
  };

  const bondTrackerApp = {
    name: "Bond Tracker",
    component: () => import("./lib/BondTrackerV2.svelte"),
    icon: "🔗",
    path: "bond-tracker",
    description: "Single-address bond tracker with churn history"
  };

  const vaultExplorerApp = {
    name: "Vault Explorer",
    component: () => import("./lib/VaultExplorer.svelte"),
    icon: "🏛️",
    path: "vault-explorer",
    description: "Explore vault asset distribution across Asgard vaults"
  };

  const treasuryTrackerApp = {
    name: "Treasury Tracker",
    component: () => import("./lib/Treasury.svelte"),
    icon: "🏦",
    path: "treasury",
    description: "Track original and active treasury addresses across THORChain and external chains"
  };

  const limitOrdersApp = {
    name: "Limit Orders",
    component: () => import("./lib/LimitOrders.svelte"),
    icon: "📊",
    path: "limit-orders",
    description: "Browse and place THORChain limit orders with full wallet support"
  };

  const appLayerBaseLayerApp = {
    name: "App Layer to Base Layer",
    component: () => import("./lib/AppLayerBaseLayerDashboard.svelte"),
    icon: "/assets/coins/RUJI.svg",
    path: "app-layer-base-layer",
    description: "Track observed Rujira fee sharing into the THORChain Reserve"
  };

  const nodesApp = {
    name: "Nodes",
    component: () => import("./lib/NodesDashboard.svelte"),
    icon: "▣",
    path: "nodes",
    keywords: ['validators', 'bond', 'churn', 'isp', 'bifrost', 'operators'],
    description: "Monitor THORChain validators, bond distribution, churn forecast, ISP share, and chain sync"
  };

  const bondProvidersApp = {
    name: "Bond Providers",
    component: () => import("./lib/BondProvidersDashboard.svelte"),
    icon: "⬡",
    path: "bond-providers",
    keywords: ['bp', 'whales', 'operators', 'concentration', 'gini', 'brune', 'coalition', 'autopayout'],
    description: "Analyze THORChain bond provider concentration, operator floors, coalitions, fee economics, and bRUNE"
  };

  const operatorsApp = {
    name: "Operators",
    component: () => import("./lib/OperatorsDashboard.svelte"),
    icon: "⊞",
    path: "operators",
    keywords: ['node operators', 'validators', 'fleets', 'own bond', 'self bond', 'slash', 'votes', 'governance', 'consensus'],
    description: "Compare THORChain node operators by fleet size, BPs, total vs. own bond, slash points, and 2/3-consensus vote response time"
  };

  const affiliatesApp = {
    name: "Affiliates",
    component: () => import("./lib/AffiliatesDashboard.svelte"),
    icon: "⇄",
    path: "affiliates",
    keywords: ['affiliate', 'frontends', 'wallets', 'swapkit', 'thorwallet', 'trust wallet', 'asgardex', 'fees', 'revenue', 'volume', 'thorname'],
    description: "Track THORChain affiliate swap volume, TC liquidity fees generated, affiliate revenue, market share, and daily history"
  };

  const voteTrackerApp = {
    name: "Vote Tracker",
    component: () => import("./lib/NodeVotes.svelte"),
    icon: "🗳️",
    path: "vote-tracker",
    description: "Track node Mimir vote history by vote key and node operator"
  };

  const dynamicFeeApp = {
    name: "ADR26 Dynamic Fees",
    component: () => import("./lib/DynamicFeeDashboard.svelte"),
    icon: "$",
    path: "adr26-dynamic-fees",
    description: "Track ADR26 dynamic L1 fee floors by thorname, pair, epoch, and controller signal"
  };

  const briefingsApp = {
    name: "Briefings",
    component: () => import("./lib/Briefings.svelte"),
    icon: "▤",
    path: "briefings",
    description: "Read BooneTools reports, research, and analysis"
  };

  const apps = [
    statusApp,
    financialsApp,
    poolAnalysisApp,
    ...(SHOW_VOTE_TRACKER ? [voteTrackerApp] : []),
    positionTrackerApp,
    systemIncomePolApp,
    polTvlApp,
    affiliatesApp,
    nodesApp,
    bondProvidersApp,
    operatorsApp,
    poolDislocationApp,
    tcFeeDashApp,
    vaultExplorerApp,
    treasuryTrackerApp,
    supplyApp,
    rapidSwapsApp,
    burnTrackerApp,
    dynamicFeeApp,
    ...(SHOW_LIMIT_ORDERS ? [limitOrdersApp] : []),
    appLayerBaseLayerApp,
    briefingsApp
  ];
  // Direct-only tools resolve normally but stay out of desktop/mobile nav.
  const hiddenApps = [wasmArbEconomicsApp, bondTrackerApp];
  // Retired paths that keep old links working; they resolve to the app and rewrite to its path.
  const routeAliases = {
    "bond-tracker-classic": bondTrackerApp.path,
    "rune-supply": supplyApp.path
  };

  // The site has no homepage: unknown paths and `/` land on the status page.
  const defaultApp = statusApp;

  function getAvailableApp(path) {
    const target = routeAliases[path] || path;
    return [...apps, ...hiddenApps].find(a => a.path === target) || null;
  }

  // Canonicalize aliases while preserving the tool's query parameters and fragment.
  function canonicalizeAliasUrl(path, app) {
    if (app.path === path) return;
    history.replaceState(null, '', `${BASE_PATH}/${app.path}${window.location.search}${window.location.hash}`);
  }

  function getAppParams(app) {
    const urlParams = new URLSearchParams(window.location.search);
    const params = new URLSearchParams();

    // Always preserve the desktop app flag
    if (isDesktopApp) {
      params.set('source', 'desktop-app');
    }

    if (app === positionTrackerApp) {
      const addresses = urlParams.get("addresses");
      if (addresses) params.set("addresses", addresses);
    }

    if (app === positionTrackerApp || app === bondTrackerApp) {
      const bondAddress = urlParams.get("bond_address");
      const nodeAddress = urlParams.get("node_address");
      if (bondAddress) params.set("bond_address", bondAddress);
      if (nodeAddress) params.set("node_address", nodeAddress);
    }

    return params.toString() ? `?${params.toString()}` : "";
  }

  async function loadComponent(app) {
    const loadSequence = ++componentLoadSequence;
    loadedComponent = null;
    isLoadingApp = true;
    appLoadError = '';
    try {
      const module = await app.component();
      if (loadSequence !== componentLoadSequence) return;
      loadedComponent = module.default;
      clearComponentReload(app);
    } catch (error) {
      console.error('Error loading component:', error);
      if (loadSequence !== componentLoadSequence) return;

      if (isStaleComponentError(error) && reloadWithFreshAssets(app)) {
        return;
      }

      appLoadError = 'This dashboard could not be loaded. The site may have been updated while this tab was open.';
    } finally {
      if (loadSequence === componentLoadSequence) {
        isLoadingApp = false;
      }
    }
  }

  function componentReloadValue(app) {
    return `${window.location.pathname}:${app.path}`;
  }

  function isStaleComponentError(error) {
    return STALE_COMPONENT_ERROR.test(String(error?.message || error || ''));
  }

  function clearComponentReload(app) {
    try {
      if (sessionStorage.getItem(COMPONENT_RELOAD_KEY) === componentReloadValue(app)) {
        sessionStorage.removeItem(COMPONENT_RELOAD_KEY);
      }
    } catch {
      // Storage can be unavailable in privacy-restricted browser contexts.
    }
  }

  function reloadWithFreshAssets(app) {
    try {
      const reloadValue = componentReloadValue(app);
      if (sessionStorage.getItem(COMPONENT_RELOAD_KEY) === reloadValue) return false;
      sessionStorage.setItem(COMPONENT_RELOAD_KEY, reloadValue);
    } catch {
      return false;
    }

    window.location.reload();
    return true;
  }

  function retryComponentLoad() {
    if (!selectedApp) return;
    clearComponentReload(selectedApp);
    loadComponent(selectedApp);
  }

  function trackAppView(app) {
    trackFirstPartyPageView(app.path, {
      basePath: BASE_PATH,
      isDesktopApp
    });

    if (typeof gtag === 'undefined') return;
    gtag('event', 'page_view', {
      page_title: app.name,
      page_path: window.location.pathname,
      page_location: window.location.href
    });
    gtag('event', 'app_usage', {
      app_name: app.name,
      app_path: app.path
    });
    gtag('event', 'open_app', {
      app_name: app.name,
      app_path: app.path
    });
  }

  async function selectApp(app, { replace = false } = {}) {
    if (app.externalUrl) {
      if (typeof gtag !== 'undefined') {
        gtag('event', 'open_app', {
          app_name: app.name,
          app_path: app.path
        });
      }

      if (app.externalTarget === '_self') {
        window.location.assign(app.externalUrl);
      } else {
        window.open(app.externalUrl, app.externalTarget || '_blank');
      }
      return;
    }

    selectedApp = app;
    navOpen = false;
    navQuery = '';
    const newUrl = `${BASE_PATH}/${app.path}${getAppParams(app)}`;
    if (replace) {
      history.replaceState(null, '', newUrl);
    } else {
      history.pushState(null, '', newUrl);
    }
    await loadComponent(app);
    trackAppView(app);
  }

  async function handlePopState() {
    // Re-check desktop app mode on navigation
    checkDesktopAppMode();
    navOpen = false;
    navQuery = '';

    const path = stripBase(window.location.pathname).slice(1).split('/')[0];
    const app = getAvailableApp(path) || defaultApp;
    canonicalizeAliasUrl(path, app);
    selectedApp = app;
    await loadComponent(app);
    trackAppView(app);
  }

  function checkDesktopAppMode() {
    const urlParams = new URLSearchParams(window.location.search);
    isDesktopApp = urlParams.get('source') === 'desktop-app';
  }

  onMount(() => {
    checkDesktopAppMode();

    // Most visitors never connect a wallet; keep the SDK lazy for those visits.
    // Restoration validates saved sessions without opening a pairing dialog.
    if (hasSavedWalletConnectSession()) {
      import('./lib/limit-orders/wallet.js')
        .then((wallet) => wallet.restoreWalletConnectSessions())
        .catch(() => console.warn('WalletConnect session could not be restored. Reconnect from the wallet menu.'));
    }

    // Route based on URL path; `/` and unknown paths default to status.
    // Load known routes in place so nested paths such as `/briefings/*` survive.
    const path = stripBase(window.location.pathname).slice(1).split('/')[0];
    const app = getAvailableApp(path);
    if (app) {
      canonicalizeAliasUrl(path, app);
      selectedApp = app;
      loadComponent(app);
      trackAppView(app);
    } else {
      selectApp(defaultApp, { replace: true });
    }

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  });

  // Mobile dropdown nav
  let navOpen = false;
  let navQuery = '';
  let desktopNavigation, mobileNavigation, navToggle;

  // Collapsible sidebar (persisted)
  const NAV_COLLAPSED_KEY = 'boonetools-nav-collapsed';
  let navCollapsed = localStorage.getItem(NAV_COLLAPSED_KEY) === '1';

  function toggleCollapsed() {
    navCollapsed = !navCollapsed;
    localStorage.setItem(NAV_COLLAPSED_KEY, navCollapsed ? '1' : '0');
  }

  async function focusNavigationSearch() {
    const mobile = isDesktopApp || window.matchMedia('(max-width: 1024px)').matches;
    if (mobile) navOpen = true;
    else if (navCollapsed) toggleCollapsed();
    await tick();
    (mobile ? mobileNavigation : desktopNavigation)?.focusSearch();
  }

  function handleNavigationShortcut(event) {
    if (!isNavigationSearchShortcut(event)) return;
    event.preventDefault();
    focusNavigationSearch();
  }

  function closeMobileNavigation() {
    navOpen = false;
    navToggle?.focus();
  }

  $: if (selectedApp) {
    document.title = `${selectedApp.name} - BOONE Tools`;
  } else {
    document.title = "BOONE Tools";
  }
</script>

<svelte:window on:keydown={handleNavigationShortcut} />

<svelte:head>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="anonymous">
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700;800&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    body {
      background-color: #080808;
      margin: 0;
      padding: 0;
      min-height: 100vh;
    }
  </style>
</svelte:head>

<main class:compact-mobile={selectedApp?.path === 'status' || selectedApp?.path === 'pol-tracker'} class:desktop-app={isDesktopApp} class:collapsed={navCollapsed}>
  {#if HOLIDAY_MODE}
    <Snow />
  {/if}

  <!-- Desktop sidebar -->
  <aside class="sidebar" class:collapsed={navCollapsed}>
    <div class="side-head">
      {#if !navCollapsed}
        <button class="brand" on:click={() => selectApp(defaultApp)} aria-label="Go to status page">
          <span class="brand-prompt">$</span>
          <span class="brand-name">boone.tools</span>
          <span class="cursor">_</span>
        </button>
      {/if}
      <button
        class="bracket-btn"
        on:click={toggleCollapsed}
        title={navCollapsed ? 'expand nav' : 'collapse nav'}
        aria-label={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}
      ><span class="bk">[</span>{navCollapsed ? '»' : '«'}<span class="bk">]</span></button>
    </div>

    <div class="side-label">
      {#if navCollapsed}
        <span class="ls-prompt">$</span>
      {:else}
        <span class="ls-line"><span class="ls-prompt">$</span> ls ./tools</span>
        <span class="side-label-count">[{apps.length}]</span>
      {/if}
    </div>

    <ToolNavigation bind:this={desktopNavigation} {apps} activePath={selectedApp?.path}
      bind:query={navQuery} compact={navCollapsed} onSelect={app => selectApp(app)}
      onExpandSearch={focusNavigationSearch} />

    <div class="side-status">
      <span class="status-dot"></span>
      {#if !navCollapsed}
        <span class="status-text">THORCHAIN ONLINE</span>
        <span class="status-ver">v2.0</span>
      {/if}
    </div>
  </aside>

  <!-- Mobile / desktop-app top bar -->
  <header class="topbar">
    <button class="brand" on:click={() => selectApp(defaultApp)} aria-label="Go to status page">
      <span class="brand-prompt">$</span>
      <span class="brand-name">boone.tools</span>
      <span class="cursor">_</span>
    </button>
    <div class="topbar-right">
      {#if selectedApp}
        <span class="topbar-app">> {selectedApp.path}</span>
      {/if}
      <button
        bind:this={navToggle}
        class="bracket-btn"
        on:click={() => navOpen = !navOpen}
        aria-expanded={navOpen}
        aria-label="Toggle navigation menu"
      ><span class="bk">[</span>≡<span class="bk">]</span> nav</button>
    </div>
  </header>

  {#if navOpen}
    <button class="nav-backdrop" on:click={() => navOpen = false} aria-label="Close navigation menu"></button>
    <div class="nav-drop">
      <ToolNavigation bind:this={mobileNavigation} {apps} activePath={selectedApp?.path}
        bind:query={navQuery} mobile onSelect={app => selectApp(app)} onClose={closeMobileNavigation} />
      <div class="drop-status">
        <span class="status-dot"></span>
        <span class="status-text">THORCHAIN ONLINE</span>
        <span class="status-ver">v2.0</span>
      </div>
    </div>
  {/if}

  {#if SHOW_BANNER}
    <Banner />
  {/if}

  <div class="content">
    {#if selectedApp && loadedComponent}
      <svelte:component this={loadedComponent} />
    {:else if isLoadingApp && selectedApp}
      <div class="app-loading">
        <span class="brand-prompt">$</span> loading {selectedApp.path}<span class="cursor">_</span>
      </div>
    {:else if appLoadError && selectedApp}
      <div class="app-load-error" role="alert">
        <div><span class="app-load-error-tag">ERR</span> {appLoadError}</div>
        <button class="bracket-btn" on:click={retryComponentLoad}><span class="bk">[</span>retry<span class="bk">]</span></button>
      </div>
    {/if}
  </div>

  {#if !isDesktopApp}
  <Footer />
  <!-- Outside the routed component so an open swap survives dashboard changes. -->
  <SwapPanel />
  {/if}
</main>

<style>
  :global(*) {
    font-family: 'DM Sans', -apple-system, sans-serif;
    box-sizing: border-box;
  }

  :global(html) {
    color-scheme: dark;
    font-size: 100%;
  }

  /* @walletconnect/modal writes --wcm-z-index: 89 onto :root, which layers behind
     site chrome (footer 100, sidebar 500) and app modals (1000+). Setting it on
     wcm-modal overrides the inherited :root value inside its shadow DOM. */
  :global(wcm-modal) {
    --wcm-z-index: 10050 !important;
  }

  :root {
    --background-color: #080808;
    --text-color: var(--term-text-body);
    --text-muted: var(--term-text-2);
    --sidebar-width: 232px;
    --sidebar-width-collapsed: 56px;
    --topbar-height: 40px;
    --footer-height: 41px;
  }

  main {
    /* The footer starts where the sidebar ends, continuing its status row. */
    --footer-inset: var(--sidebar-width);
    text-align: left;
    background-color: var(--background-color);
    min-height: 100vh;
    height: 100vh;
    height: 100dvh;
    color: var(--text-color);
    font-size: var(--term-type-body);
    line-height: var(--term-leading-body);
    position: relative;
    overflow: hidden;
  }

  /* ---- SHARED TERMINAL BITS ---- */

  .brand {
    display: flex;
    align-items: baseline;
    gap: 6px;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    font-family: 'JetBrains Mono', monospace;
  }

  .brand-prompt {
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 700;
    color: #00cc66;
  }

  .brand-name {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    font-weight: 700;
    color: var(--term-text);
    letter-spacing: 0.08em;
  }

  .cursor {
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 700;
    color: #00cc66;
    animation: cursor-blink 1s steps(1) infinite;
  }

  @keyframes cursor-blink {
    0%, 49% { opacity: 1; }
    50%, 100% { opacity: 0; }
  }

  .bracket-btn {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    line-height: var(--term-leading-compact);
    font-weight: 600;
    color: var(--term-text-2);
    background: transparent;
    border: 1px solid #1a1a1a;
    padding: 4px 8px;
    cursor: pointer;
    transition: border-color 0.15s ease, color 0.15s ease;
    white-space: nowrap;
  }

  .bracket-btn:hover {
    border-color: #00cc66;
    color: #00cc66;
  }

  .bracket-btn .bk {
    color: var(--term-text-5);
  }

  .status-dot {
    display: inline-block;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: #00cc66;
    box-shadow: 0 0 6px rgba(0, 204, 102, 0.4);
    flex-shrink: 0;
    animation: pulse-dot 2s infinite;
  }

  @keyframes pulse-dot {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
  }

  .status-text {
    font-family: 'JetBrains Mono', monospace;
    font-size: var(--term-type-label);
    line-height: var(--term-leading-compact);
    font-weight: 600;
    letter-spacing: 0.12em;
    color: var(--term-text-4);
    flex: 1;
  }

  .status-ver {
    font-family: 'JetBrains Mono', monospace;
    font-size: var(--term-type-label);
    color: var(--term-text-6);
  }

  /* ---- DESKTOP SIDEBAR ---- */

  .sidebar {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: var(--sidebar-width);
    background: #0a0a0a;
    border-right: 1px solid #1a1a1a;
    display: flex;
    flex-direction: column;
    z-index: 500;
  }

  .sidebar.collapsed {
    width: var(--sidebar-width-collapsed);
  }

  .side-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 44px;
    padding: 0 12px 0 14px;
    border-bottom: 1px solid #141414;
    flex-shrink: 0;
  }

  .sidebar.collapsed .side-head {
    justify-content: center;
    padding: 0;
  }

  .side-label {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding: 14px 14px 8px 12px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--term-text-3);
    flex-shrink: 0;
  }

  .sidebar.collapsed .side-label {
    justify-content: center;
    padding: 14px 0 8px;
  }

  .ls-line {
    font-family: 'JetBrains Mono', monospace;
  }

  .ls-prompt {
    font-family: 'JetBrains Mono', monospace;
    font-weight: 700;
    color: #00cc66;
  }

  .side-label-count {
    color: var(--term-text-6);
  }

  /* Same height as the footer, so the two read as one status line. */
  .side-status {
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    height: var(--footer-height);
    padding: 0 14px;
    border-top: 1px solid #141414;
    flex-shrink: 0;
  }

  .sidebar.collapsed .side-status {
    justify-content: center;
    padding: 0;
  }

  /* ---- MOBILE / DESKTOP-APP TOP BAR ---- */

  .topbar {
    display: none;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: var(--topbar-height);
    background: #0a0a0a;
    border-bottom: 1px solid #1a1a1a;
    z-index: 620;
    padding: 0 12px;
    align-items: center;
    justify-content: space-between;
  }

  .topbar-right {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }

  .topbar-app {
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--term-text-4);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .nav-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.65);
    border: none;
    padding: 0;
    z-index: 600;
    cursor: default;
  }

  .nav-drop {
    position: fixed;
    top: var(--topbar-height);
    left: 0;
    right: 0;
    z-index: 610;
    background: #0a0a0a;
    border-bottom: 1px solid #1a1a1a;
    max-height: calc(100vh - var(--topbar-height));
    max-height: calc(100dvh - var(--topbar-height));
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
  }

  .drop-status {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 16px;
  }

  /* ---- CONTENT ---- */

  .content {
    margin-left: var(--sidebar-width);
    height: calc(100vh - var(--footer-height));
    height: calc(100dvh - var(--footer-height));
    overflow-y: auto;
    overscroll-behavior-y: contain;
    scrollbar-color: #242424 #080808;
    scrollbar-width: thin;
    /* Keep z-index: auto so page modals/tooltips aren't trapped in a z-index: 1
       stacking context behind the footer (100), docked panels (150), sidebar (500),
       or mobile topbar (620). Positioned DOM order still keeps .content above Snow (0). */
    position: relative;
  }

  .content::-webkit-scrollbar {
    width: 8px;
  }

  .content::-webkit-scrollbar-track {
    background: #080808;
  }

  .content::-webkit-scrollbar-thumb {
    background: #242424;
    border: 2px solid #080808;
  }

  main.collapsed .content {
    margin-left: var(--sidebar-width-collapsed);
  }

  main.collapsed {
    --footer-inset: var(--sidebar-width-collapsed);
  }

  .app-loading {
    max-width: 650px;
    margin: 48px auto 0;
    padding: 0 16px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    font-weight: 600;
    color: var(--term-text-3);
  }

  .app-load-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    max-width: 720px;
    margin: 48px auto 0;
    padding: 16px;
    border: 1px solid #1a1a1a;
    background: #0a0a0a;
    color: var(--term-text-2);
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    line-height: var(--term-leading-body);
  }

  .app-load-error-tag {
    margin-right: 8px;
    color: var(--term-error);
    font-weight: 700;
  }

  /* ---- DESKTOP-APP IFRAME MODE: no sidebar, compact top bar ---- */

  main.desktop-app .sidebar {
    display: none;
  }

  main.desktop-app .topbar {
    display: flex;
  }

  main.desktop-app .content {
    margin-left: 0;
    height: 100vh;
    height: 100dvh;
    padding-top: var(--topbar-height);
  }

  /* ---- MOBILE: dropdown nav instead of sidebar ---- */

  @media (max-width: 1024px) {
    .sidebar { display: none; }
    .topbar { display: flex; }

    main,
    main.collapsed {
      --footer-inset: 0px;
    }

    main:not(.desktop-app) {
      --topbar-height: 140px;
      --footer-height: calc(42px + env(safe-area-inset-bottom, 0px));
    }

    /* Keep the scrollport between the fixed bars, including sticky controls. */
    main:not(.desktop-app) .content {
      margin-left: 0;
      top: var(--topbar-height);
      height: calc(100vh - var(--topbar-height) - var(--footer-height));
      height: calc(100dvh - var(--topbar-height) - var(--footer-height));
    }

    main:not(.desktop-app) .topbar {
      gap: 20px;
      padding: 0 24px;
    }

    main:not(.desktop-app) .brand {
      flex-shrink: 0;
      min-height: 88px;
      align-items: center;
      gap: 14px;
    }

    main:not(.desktop-app) .brand span {
      font-size: clamp(30px, 4.4vw, 40px);
    }

    main:not(.desktop-app) .topbar-right {
      gap: 20px;
    }

    main:not(.desktop-app) .topbar-app {
      font-size: clamp(22px, 3vw, 32px);
    }

    main:not(.desktop-app) .topbar .bracket-btn {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      min-height: 88px;
      padding: 16px 24px;
      border-width: 2px;
      border-color: #2e2e2e;
      font-size: clamp(26px, 3.4vw, 34px);
    }

    main:not(.desktop-app) .drop-status {
      gap: 16px;
      padding: 24px 28px;
    }

    main:not(.desktop-app) .drop-status .status-dot {
      width: 10px;
      height: 10px;
    }

    main:not(.desktop-app) .drop-status .status-text,
    main:not(.desktop-app) .drop-status .status-ver {
      font-size: 22px;
    }

    .nav-drop {
      display: flex;
      flex-direction: column;
      overscroll-behavior: contain;
    }
  }

  @media (max-width: 600px) {
    main:not(.desktop-app) {
      --topbar-height: 120px;
    }

    /* Keep the route visible even on tools without a separate page title. */
    main:not(.desktop-app) .topbar {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-rows: auto auto;
      align-content: center;
      row-gap: 4px;
      column-gap: 12px;
      padding: 12px 16px;
    }

    main:not(.desktop-app) .brand {
      min-height: 0;
      justify-self: start;
      align-self: end;
      align-items: baseline;
      grid-row: 1;
      grid-column: 1;
      gap: 6px;
    }

    main:not(.desktop-app) .brand span {
      font-size: clamp(20px, 5.4vw, 32px);
      line-height: 1.15;
    }

    main:not(.desktop-app) .topbar-right { display: contents; }

    main:not(.desktop-app) .topbar-app {
      grid-column: 1;
      grid-row: 2;
      align-self: start;
      font-size: clamp(18px, 4.6vw, 24px);
      line-height: 1.2;
      pointer-events: none;
    }

    main:not(.desktop-app) .topbar .bracket-btn {
      grid-column: 2;
      grid-row: 1 / 3;
      align-self: center;
      min-height: 76px;
      padding: 14px 14px;
      gap: 6px;
      font-size: clamp(20px, 5.4vw, 28px);
    }

    main:not(.desktop-app) .drop-status {
      gap: 12px;
      padding: 20px 20px;
    }

    main:not(.desktop-app) .drop-status .status-text,
    main:not(.desktop-app) .drop-status .status-ver {
      font-size: clamp(16px, 4.4vw, 20px);
    }
  }

  /* These dashboards have their own page titles. Leave room for data on phones. */
  @media (max-width: 1024px) {
    main.compact-mobile:not(.desktop-app) {
      --topbar-height: clamp(60px, min(12vw, 8svh), 104px);
      --footer-height: calc(clamp(42px, 5svh, 68px) + env(safe-area-inset-bottom, 0px));
    }
    main.compact-mobile .content { background: var(--term-bg); }
    main.compact-mobile :global(.site-footer) { --term-type-label: clamp(11px, min(2.35vw, 1.65svh), 24px); }
    main.compact-mobile :global(.swap-launcher span) { font-size: var(--term-type-label); }
    main.compact-mobile:not(.desktop-app) .topbar {
      display: flex;
      padding: 0 clamp(12px, 3vw, 24px);
    }
    main.compact-mobile:not(.desktop-app) .brand { min-height: 44px; align-self: center; align-items: center; }
    main.compact-mobile:not(.desktop-app) .brand span { font-size: clamp(18px, 4.6vw, 36px); }
    main.compact-mobile:not(.desktop-app) .topbar .bracket-btn {
      min-height: clamp(44px, min(8.5vw, 6svh), 76px);
      padding: .35em .6em;
      gap: .25em;
      font-size: clamp(16px, 3.4vw, 28px);
    }
  }
  @media (max-width: 600px) {
    main.compact-mobile:not(.desktop-app) .topbar-app { display: none; }
  }
</style>
