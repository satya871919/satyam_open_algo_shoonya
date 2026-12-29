import type { OptionChainResponse } from '@/types/option-chain'

const CHAIN_CACHE_TTL_MS = 4500
const EXPIRY_CACHE_TTL_MS = 5 * 60 * 1000
const CHANNEL_NAME = 'openalgo_option_chain_sync'

interface CachedChainEntry {
  underlying: string
  exchange: string
  expiryDate: string
  strikeCount: number
  withGreeks: boolean
  data: OptionChainResponse
  ts: number
}

interface CachedExpiryEntry {
  data: { status: 'success' | 'error'; data: string[]; message?: string }
  ts: number
}

const chainCache = new Map<string, CachedChainEntry>()
const chainInflight = new Map<string, Promise<OptionChainResponse>>()

const expiryCache = new Map<string, CachedExpiryEntry>()
const expiryInflight = new Map<
  string,
  Promise<{ status: 'success' | 'error'; data: string[]; message?: string }>
>()

let syncChannel: BroadcastChannel | null = null
let channelInitialized = false

function ensureBroadcastChannel(): BroadcastChannel | null {
  if (channelInitialized) return syncChannel
  channelInitialized = true
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    syncChannel = new BroadcastChannel(CHANNEL_NAME)
    syncChannel.onmessage = (event: MessageEvent) => {
      const msg = event.data
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'chain' && msg.key && msg.entry) {
        const existing = chainCache.get(msg.key)
        if (!existing || msg.entry.ts > existing.ts) {
          chainCache.set(msg.key, msg.entry as CachedChainEntry)
        }
      } else if (msg.type === 'expiry' && msg.key && msg.entry) {
        const existing = expiryCache.get(msg.key)
        if (!existing || msg.entry.ts > existing.ts) {
          expiryCache.set(msg.key, msg.entry as CachedExpiryEntry)
        }
      }
    }
  } catch {
    syncChannel = null
  }
  return syncChannel
}

function makeChainKey(
  underlying: string,
  exchange: string,
  expiryDate: string,
  strikeCount: number,
  withGreeks: boolean
): string {
  return `${underlying.trim().toUpperCase()}|${exchange.trim().toUpperCase()}|${expiryDate.trim().toUpperCase()}|${strikeCount}|${withGreeks ? 1 : 0}`
}

function makeExpiryKey(symbol: string, exchange: string, instrumenttype: string): string {
  return `${symbol.trim().toUpperCase()}|${exchange.trim().toUpperCase()}|${instrumenttype.trim().toLowerCase()}`
}

function sliceChainResponse(
  data: OptionChainResponse,
  requestedStrikeCount: number
): OptionChainResponse {
  const chain = data.chain
  if (!Array.isArray(chain) || chain.length === 0) return data
  const maxLen = 2 * requestedStrikeCount + 1
  if (chain.length <= maxLen) return data

  const atmStrike = data.atm_strike
  let atmIdx = Math.floor(chain.length / 2)
  if (typeof atmStrike === 'number' && Number.isFinite(atmStrike)) {
    let bestDiff = Number.POSITIVE_INFINITY
    for (let i = 0; i < chain.length; i++) {
      const diff = Math.abs(chain[i].strike - atmStrike)
      if (diff < bestDiff) {
        bestDiff = diff
        atmIdx = i
      }
    }
  }

  let start = Math.max(0, atmIdx - requestedStrikeCount)
  let end = start + maxLen
  if (end > chain.length) {
    end = chain.length
    start = Math.max(0, end - maxLen)
  }

  return {
    ...data,
    chain: chain.slice(start, end),
  }
}

export function getCachedOptionChain(
  underlying: string,
  exchange: string,
  expiryDate: string,
  strikeCount: number,
  withGreeks: boolean
): OptionChainResponse | null {
  ensureBroadcastChannel()
  const now = Date.now()
  const exactKey = makeChainKey(underlying, exchange, expiryDate, strikeCount, withGreeks)
  const exact = chainCache.get(exactKey)
  if (exact && now - exact.ts < CHAIN_CACHE_TTL_MS) {
    return exact.data
  }

  const normUnderlying = underlying.trim().toUpperCase()
  const normExchange = exchange.trim().toUpperCase()
  const normExpiry = expiryDate.trim().toUpperCase()

  for (const entry of chainCache.values()) {
    if (now - entry.ts >= CHAIN_CACHE_TTL_MS) continue
    if (
      entry.underlying === normUnderlying &&
      entry.exchange === normExchange &&
      entry.expiryDate === normExpiry &&
      entry.strikeCount >= strikeCount &&
      (entry.withGreeks || !withGreeks)
    ) {
      return sliceChainResponse(entry.data, strikeCount)
    }
  }

  return null
}

export async function fetchSharedOptionChain(
  underlying: string,
  exchange: string,
  expiryDate: string,
  strikeCount: number,
  withGreeks: boolean,
  fetcher: () => Promise<OptionChainResponse>
): Promise<OptionChainResponse> {
  const cached = getCachedOptionChain(underlying, exchange, expiryDate, strikeCount, withGreeks)
  if (cached) {
    return cached
  }

  const exactKey = makeChainKey(underlying, exchange, expiryDate, strikeCount, withGreeks)
  const inflight = chainInflight.get(exactKey)
  if (inflight) {
    return inflight
  }

  const promise = (async () => {
    const result = await fetcher()
    if (result?.status === 'success' && Array.isArray(result.chain) && result.chain.length > 0) {
      const entry: CachedChainEntry = {
        underlying: underlying.trim().toUpperCase(),
        exchange: exchange.trim().toUpperCase(),
        expiryDate: expiryDate.trim().toUpperCase(),
        strikeCount,
        withGreeks,
        data: result,
        ts: Date.now(),
      }
      if (chainCache.size > 64) {
        const now = Date.now()
        for (const [k, v] of chainCache.entries()) {
          if (now - v.ts >= CHAIN_CACHE_TTL_MS) chainCache.delete(k)
        }
      }
      chainCache.set(exactKey, entry)
      ensureBroadcastChannel()?.postMessage({ type: 'chain', key: exactKey, entry })
    }
    return result
  })()

  chainInflight.set(exactKey, promise)
  try {
    return await promise
  } finally {
    if (chainInflight.get(exactKey) === promise) {
      chainInflight.delete(exactKey)
    }
  }
}

export function clearOptionChainSharedCache(): void {
  chainCache.clear()
  chainInflight.clear()
  expiryCache.clear()
  expiryInflight.clear()
}

export async function fetchSharedExpiries(
  symbol: string,
  exchange: string,
  instrumenttype: string,
  fetcher: () => Promise<{ status: 'success' | 'error'; data: string[]; message?: string }>
): Promise<{ status: 'success' | 'error'; data: string[]; message?: string }> {
  ensureBroadcastChannel()
  const key = makeExpiryKey(symbol, exchange, instrumenttype)
  const now = Date.now()
  const cached = expiryCache.get(key)
  if (cached && now - cached.ts < EXPIRY_CACHE_TTL_MS) {
    return cached.data
  }

  const inflight = expiryInflight.get(key)
  if (inflight) {
    return inflight
  }

  const promise = (async () => {
    const result = await fetcher()
    if (result?.status === 'success' && Array.isArray(result.data) && result.data.length > 0) {
      const entry: CachedExpiryEntry = { data: result, ts: Date.now() }
      expiryCache.set(key, entry)
      ensureBroadcastChannel()?.postMessage({ type: 'expiry', key, entry })
    }
    return result
  })()

  expiryInflight.set(key, promise)
  try {
    return await promise
  } finally {
    if (expiryInflight.get(key) === promise) {
      expiryInflight.delete(key)
    }
  }
}
