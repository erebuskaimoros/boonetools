import { defineConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import path from 'path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createAffiliatesDevPlugin } from './scripts/dev-affiliates.mjs'
import { createFinancialsDevPlugin } from './scripts/dev-financials.mjs'
import { createProtocolFeeComparisonDevPlugin } from './scripts/dev-protocol-fee-comparison.mjs'
import { createSupplyDevPlugin } from './scripts/dev-supply.mjs'
import { requestFromProviders } from './shared/provider-client.js'
import { LIQUIFY_THORNODE, NATIVESWAP_THORNODE, RPC_PUBLIC_URLS, THORNODE_PUBLIC_URLS } from './shared/thorchain-providers.js'

const THORNODE_PRIMARY = LIQUIFY_THORNODE
export const THORNODE_ARCHIVE = LIQUIFY_THORNODE
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RUJIRA_BASE_LAYER_DATA_DIR = path.resolve(__dirname, '../docs/rujira-base-layer-fees')
const RUJIRA_BASE_LAYER_DATA_FILES = new Map([
  ['rujira-base-layer-fees.csv', 'text/csv; charset=utf-8'],
  ['rujira-base-layer-fees-events.json', 'application/json; charset=utf-8'],
  ['rujira-base-layer-fees-meta.json', 'application/json; charset=utf-8'],
  ['rujira-app-layer-swap-fees.json', 'application/json; charset=utf-8'],
  ['rujira-app-layer-swap-fees-weekly.csv', 'text/csv; charset=utf-8'],
  ['rujira-app-layer-swap-fees-events.csv', 'text/csv; charset=utf-8'],
  ['rujira-app-layer-swap-fees-routes.csv', 'text/csv; charset=utf-8']
])
const COINGECKO_NETWORK_BY_CHAIN = {
  ETH: 'ethereum',
  BSC: 'binance-smart-chain',
  AVAX: 'avalanche',
  BASE: 'base'
}

function filterForwardHeaders(headers) {
  const forwarded = new Headers()

  for (const [key, value] of Object.entries(headers)) {
    if (value == null) continue
    if (['host', 'connection', 'content-length'].includes(key.toLowerCase())) continue

    if (Array.isArray(value)) {
      for (const entry of value) {
        forwarded.append(key, entry)
      }
      continue
    }

    forwarded.set(key, value)
  }

  return forwarded
}

export async function proxyThorNodeRequest(req, res, upstreams, prefix) {
  const upstreamPath = req.url.replace(prefix, '') || '/'
  try {
    const response = await requestFromProviders({
      bases: upstreams, path: upstreamPath, responseType: 'response', timeoutMs: 10000,
      request: { method: req.method, headers: Object.fromEntries(filterForwardHeaders(req.headers)) }
    })
    const contentType = response.headers.get('content-type')
    if (contentType) res.setHeader('Content-Type', contentType)
    res.statusCode = response.status
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    res.statusCode = error.status || 502
    res.setHeader('Content-Type', 'application/json')
    // Preserve the provider's bounded error body: protocol absence (for example
    // an address without a TCY stake) must remain distinct from a failed route.
    const detail = typeof error.body === 'string' ? error.body.slice(0, 240) : ''
    let payload
    try {
      payload = JSON.parse(detail)
    } catch {
      payload = { error: detail || error.message || `Failed to proxy ${upstreamPath}` }
    }
    res.end(JSON.stringify(payload))
  }
  return true
}

function createTreasuryLpProxy() {
  const cacheTtlMs = 60_000
  const lpConcurrency = 8
  const tokenPriceCacheTtlMs = 5 * 60_000
  let poolCache = {
    assets: [],
    expiresAt: 0
  }
  const addressCache = new Map()
  const tokenPriceCache = new Map()

  async function fetchJson(path) {
    return requestFromProviders({ bases: THORNODE_PUBLIC_URLS, path, timeoutMs: 10000 })
  }

  async function mapWithConcurrency(items, concurrency, worker) {
    const results = new Array(items.length)
    let index = 0

    async function runWorker() {
      while (index < items.length) {
        const currentIndex = index++
        results[currentIndex] = await worker(items[currentIndex], currentIndex)
      }
    }

    const workers = Array.from(
      { length: Math.min(concurrency, items.length) },
      () => runWorker()
    )

    await Promise.all(workers)
    return results
  }

  async function getAvailablePoolAssets() {
    if (Date.now() < poolCache.expiresAt && poolCache.assets.length > 0) {
      return poolCache.assets
    }

    const pools = await fetchJson('/thorchain/pools')
    poolCache = {
      assets: pools.filter((pool) => pool.status === 'Available').map((pool) => pool.asset),
      expiresAt: Date.now() + cacheTtlMs
    }

    return poolCache.assets
  }

  async function scanAddress(address) {
    const cached = addressCache.get(address)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data
    }

    const poolAssets = await getAvailablePoolAssets()
    const results = await mapWithConcurrency(poolAssets, lpConcurrency, async (asset) => {
      try {
        return await fetchJson(
          `/thorchain/pool/${encodeURIComponent(asset)}/liquidity_provider/${address}`
        )
      } catch (error) {
        if (error.message.includes('HTTP 404')) {
          return null
        }
        throw error
      }
    })

    const data = results.filter(Boolean)
    addressCache.set(address, {
      data,
      expiresAt: Date.now() + cacheTtlMs
    })

    return data
  }

  async function fetchCoingeckoTokenPrice(chain, contractAddress) {
    const network = COINGECKO_NETWORK_BY_CHAIN[chain]
    const normalizedContract = contractAddress?.toLowerCase()

    if (!network || !normalizedContract) {
      throw new Error(`Unsupported token price lookup: ${chain}:${contractAddress}`)
    }

    const cacheKey = `${chain}:${normalizedContract}`
    const cached = tokenPriceCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.usd
    }

    const response = await fetch(
      `https://api.coingecko.com/api/v3/simple/token_price/${network}?contract_addresses=${encodeURIComponent(normalizedContract)}&vs_currencies=usd`
    )

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for CoinGecko ${network}:${normalizedContract}`)
    }

    const payload = await response.json()
    const usd = Number(payload?.[normalizedContract]?.usd ?? 0)
    const value = Number.isFinite(usd) && usd > 0 ? usd : null

    tokenPriceCache.set(cacheKey, {
      usd: value,
      expiresAt: Date.now() + tokenPriceCacheTtlMs
    })

    return value
  }

  return {
    name: 'treasury-lp-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method === 'GET' && req.url?.startsWith('/__thornode_primary')) {
          await proxyThorNodeRequest(
            req,
            res,
            [THORNODE_PRIMARY],
            '/__thornode_primary'
          )
          return
        }

        if (req.method === 'GET' && req.url?.startsWith('/__thornode_archive')) {
          await proxyThorNodeRequest(req, res, THORNODE_PUBLIC_URLS, '/__thornode_archive')
          return
        }

        if (req.method === 'GET' && req.url?.startsWith('/__thornode_fallback')) {
          await proxyThorNodeRequest(req, res, [NATIVESWAP_THORNODE], '/__thornode_fallback')
          return
        }

        if (req.method === 'GET' && req.url?.startsWith('/__rpc_primary')) {
          await proxyThorNodeRequest(req, res, RPC_PUBLIC_URLS, '/__rpc_primary')
          return
        }

        if (!req.url?.startsWith('/__treasury_lp_scan')) {
          if (!req.url?.startsWith('/__coingecko_token_price')) {
            return next()
          }

          try {
            const requestUrl = new URL(req.url, 'http://localhost')
            const chain = requestUrl.searchParams.get('chain')
            const contract = requestUrl.searchParams.get('contract')

            if (!chain || !contract) {
              res.statusCode = 400
              res.setHeader('Content-Type', 'application/json')
              res.end(JSON.stringify({ error: 'chain and contract are required' }))
              return
            }

            const usd = await fetchCoingeckoTokenPrice(chain, contract)
            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ usd }))
          } catch (error) {
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: error.message }))
          }
          return
        }

        try {
          const requestUrl = new URL(req.url, 'http://localhost')
          const address = requestUrl.searchParams.get('address')

          if (!address) {
            res.statusCode = 400
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: 'address is required' }))
            return
          }

          const data = await scanAddress(address)
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(data))
        } catch (error) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: error.message }))
        }
      })
    }
  }
}

function createRujiraBaseLayerDataProxy() {
  return {
    name: 'rujira-base-layer-data',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/__rujira_base_layer_data/')) {
          return next()
        }

        const fileName = decodeURIComponent(
          req.url.replace('/__rujira_base_layer_data/', '').split('?')[0]
        )
        const contentType = RUJIRA_BASE_LAYER_DATA_FILES.get(fileName)

        if (!contentType) {
          res.statusCode = 404
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'Unknown Rujira base layer data file' }))
          return
        }

        try {
          const body = await readFile(path.join(RUJIRA_BASE_LAYER_DATA_DIR, fileName))
          res.statusCode = 200
          res.setHeader('Content-Type', contentType)
          res.setHeader('Cache-Control', 'no-store')
          res.end(body)
        } catch (error) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: error.message }))
        }
      })
    }
  }
}

function createNodesBondProgramsDevProxy() {
  const BRUNE_CONTRACT = 'thor1enhmz57mpn4umspa8hqgqwwqpe02q4hpqmqr0k2zftxr8fu3nxmqjy3tqx'
  const BRUNE_PATH = `/cosmwasm/wasm/v1/contract/${BRUNE_CONTRACT}/smart/eyJzdGF0ZSI6e319`
  const CACHE_TTL_MS = 60_000
  let cache = { data: null, expiresAt: 0 }

  async function loadPrograms() {
    if (cache.data && Date.now() < cache.expiresAt) return cache.data
    const [bruneRes, vanaRes, upgradeRes] = await Promise.allSettled([
      requestFromProviders({ bases: THORNODE_PUBLIC_URLS, path: BRUNE_PATH, timeoutMs: 10_000 }),
      requestFromProviders({ bases: ['https://vanaheimex.com'], path: '/api/nodesInfo', timeoutMs: 12_000 }),
      requestFromProviders({ bases: THORNODE_PUBLIC_URLS, path: '/thorchain/upgrade_proposals', timeoutMs: 10_000 })
    ])

    let bruneNodes = null
    if (bruneRes.status === 'fulfilled') {
      const state = bruneRes.value?.data || bruneRes.value
      const rawNodes = Array.isArray(state?.nodes?.nodes) ? state.nodes.nodes : []
      if (rawNodes.length > 0) {
        bruneNodes = {
          contract: BRUNE_CONTRACT,
          minted: String(state?.minted ?? '0'),
          bond: String(state?.nodes?.bond ?? '0'),
          capacity: String(state?.nodes?.capacity ?? '0'),
          nodes: rawNodes
            .filter((row) => row?.addr)
            .map((row) => ({
              addr: String(row.addr).trim(),
              bond: String(row.bond ?? '0'),
              capacity: String(row.capacity ?? '0'),
              fee: String(row.fee ?? '0'),
              weight: String(row.weight ?? '0'),
              status: String(row.status || '').trim(),
              is_leaving: Boolean(row.is_leaving)
            }))
        }
      }
    }

    const runebondNodes = []
    if (vanaRes.status === 'fulfilled' && Array.isArray(vanaRes.value)) {
      for (const row of vanaRes.value) {
        const addr = String(row?.node_address || '').trim()
        const rb = row?.runebond
        if (!addr || !rb || rb.available !== true) continue
        runebondNodes.push({
          node_address: addr,
          min_rune: Number(rb.minRune) || 0,
          max_rune: Number(rb.maxRune) || 0,
          description: String(rb.description || '').trim().slice(0, 320)
        })
      }
    }

    let upgradeProposals = []
    if (upgradeRes.status === 'fulfilled') {
      const rawUpgrades = Array.isArray(upgradeRes.value)
        ? upgradeRes.value
        : (Array.isArray(upgradeRes.value?.upgrade_proposals) ? upgradeRes.value.upgrade_proposals : [])
      upgradeProposals = rawUpgrades
    }

    const data = {
      brune_nodes: bruneNodes,
      runebond_nodes: runebondNodes,
      upgrade_proposals: upgradeProposals
    }
    if (bruneNodes || runebondNodes.length > 0 || upgradeProposals.length > 0) {
      cache = { data, expiresAt: Date.now() + CACHE_TTL_MS }
    }
    return data
  }

  return {
    name: 'nodes-bond-programs-dev-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' || !req.url?.startsWith('/__dev/nodes-bond-programs')) {
          return next()
        }
        try {
          const data = await loadPrograms()
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Cache-Control', 'no-store')
          res.end(JSON.stringify(data))
        } catch (error) {
          res.statusCode = 502
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: error.message }))
        }
      })
    }
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    svelte(),
    nodePolyfills({ include: ['buffer', 'crypto', 'stream', 'process'] }),
    createTreasuryLpProxy(),
    createNodesBondProgramsDevProxy(),
    createAffiliatesDevPlugin(),
    createFinancialsDevPlugin(),
    createProtocolFeeComparisonDevPlugin(),
    createSupplyDevPlugin(),
    createRujiraBaseLayerDataProxy()
  ],
  // The production SPA is served from the domain root. Root-relative entry
  // assets keep direct nested routes (for example `/briefings/*`) loadable.
  base: '/',
  server: {
    // LAN access must be explicitly requested with Vite's --host option.
    host: '127.0.0.1',
    proxy: {
      '/__thornode_primary': {
        target: THORNODE_PRIMARY,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/__thornode_primary/, '')
      },
      '/__thornode_archive': {
        target: THORNODE_ARCHIVE,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/__thornode_archive/, '')
      },
      '/__thornode_fallback': {
        target: NATIVESWAP_THORNODE,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/__thornode_fallback/, '')
      },
      '/__rpc_primary': {
        target: RPC_PUBLIC_URLS[0],
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/__rpc_primary/, '')
      }
    }
  },
  publicDir: 'public',
  resolve: {
    alias: {
      '$lib': path.resolve('./src/lib'),
      './libsodium-sumo.mjs': path.resolve('./node_modules/libsodium-sumo/dist/modules-sumo-esm/libsodium-sumo.mjs')
    }
  },
  optimizeDeps: {
    exclude: ['libsodium-wrappers-sumo'],
    esbuildOptions: {
      define: { global: 'globalThis' }
    }
  },
  build: {
    commonjsOptions: {
      transformMixedEsModules: true
    }
  }
})
