/**
 * Route chunk prefetcher for instant tab switching.
 * Triggers dynamic imports on hover/focus/touch or browser idle time so
 * lazy-loaded route chunks are already cached before the user clicks.
 */

const prefetchedPaths = new Set<string>()

const routeLoaders: Record<string, () => Promise<unknown>> = {
  '/positions': () => import('@/pages/Positions'),
  '/orderbook': () => import('@/pages/OrderBook'),
  '/tradebook': () => import('@/pages/TradeBook'),
  '/holdings': () => import('@/pages/Holdings'),
  '/trading': () => import('@/pages/Trading'),
  '/scalping': () => import('@/pages/Scalping'),
  '/optionchain': () => import('@/pages/OptionChain'),
  '/tools/option-chain': () => import('@/pages/OptionChain'),
  '/tools': () => import('@/pages/Tools'),
  '/sandbox': () => import('@/pages/Sandbox'),
  '/analyzer': () => import('@/pages/Analyzer'),
  '/pnl-tracker': () => import('@/pages/PnLTracker'),
  '/platforms': () => import('@/pages/Platforms'),
  '/market-lab': () => import('@/pages/MarketLab'),
  '/tradingview': () => import('@/pages/TradingView'),
  '/apikey': () => import('@/pages/ApiKey'),
  '/profile': () => import('@/pages/Profile'),
  '/search': () => import('@/pages/Search'),
  '/logs': () => import('@/pages/LogsIndex'),
  '/playground': () => import('@/pages/Playground'),
  '/strategy': () => import('@/pages/strategy/List'),
  '/python-strategy': () => import('@/pages/python-strategy/PythonStrategyIndex'),
  '/chartink': () => import('@/pages/chartink/ChartinkIndex'),
  '/flow': () => import('@/pages/flow/FlowIndex'),
  '/agent': () => import('@/pages/agent/AgentIndex'),
}

export function prefetchRoute(href: string): void {
  const path = href.split('?')[0].split('#')[0]
  if (prefetchedPaths.has(path)) {
    return
  }
  const loader = routeLoaders[path]
  if (!loader) {
    return
  }
  prefetchedPaths.add(path)
  void loader().catch(() => {
    prefetchedPaths.delete(path)
  })
}

const CORE_TRADING_ROUTES = [
  '/positions',
  '/orderbook',
  '/tradebook',
  '/holdings',
  '/tools/option-chain',
  '/trading',
]

/**
 * Prefetch the core trading tabs once the browser is idle so tab switches
 * happen without waiting for JS chunk downloads.
 */
export function prefetchCoreRoutesOnIdle(): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  const run = () => {
    for (const route of CORE_TRADING_ROUTES) {
      prefetchRoute(route)
    }
  }

  if ('requestIdleCallback' in window) {
    const id = window.requestIdleCallback(run, { timeout: 2500 })
    return () => window.cancelIdleCallback(id)
  }

  const timer = globalThis.setTimeout(run, 1500)
  return () => globalThis.clearTimeout(timer)
}
