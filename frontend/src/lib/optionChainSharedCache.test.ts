import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OptionChainResponse } from '@/types/option-chain'
import {
  clearOptionChainSharedCache,
  fetchSharedExpiries,
  fetchSharedOptionChain,
} from './optionChainSharedCache'

function makeChainResponse(strikes: number[], atmStrike: number): OptionChainResponse {
  return {
    status: 'success',
    underlying: 'NIFTY',
    underlying_symbol: 'NIFTY',
    underlying_exchange: 'NSE_INDEX',
    underlying_ltp: atmStrike,
    underlying_prev_close: atmStrike,
    expiry_date: '29DEC26',
    atm_strike: atmStrike,
    chain: strikes.map((strike) => ({
      strike,
      ce: {
        symbol: `NIFTY29DEC26${strike}CE`,
        label: strike < atmStrike ? 'ITM' : strike === atmStrike ? 'ATM' : 'OTM',
        ltp: 100,
        bid: 99,
        ask: 101,
        open: 100,
        high: 105,
        low: 95,
        prev_close: 98,
        volume: 1000,
        oi: 50000,
        oi_change: 5000,
        lotsize: 75,
        tick_size: 0.05,
      },
      pe: {
        symbol: `NIFTY29DEC26${strike}PE`,
        label: strike > atmStrike ? 'ITM' : strike === atmStrike ? 'ATM' : 'OTM',
        ltp: 100,
        bid: 99,
        ask: 101,
        open: 100,
        high: 105,
        low: 95,
        prev_close: 98,
        volume: 1000,
        oi: 50000,
        oi_change: 5000,
        lotsize: 75,
        tick_size: 0.05,
      },
    })),
  }
}

describe('optionChainSharedCache', () => {
  afterEach(() => {
    clearOptionChainSharedCache()
  })

  it('deduplicates concurrent in-flight requests for the same option chain', async () => {
    const sample = makeChainResponse([25200, 25250, 25300, 25350, 25400], 25300)
    const fetcher = vi.fn(async () => sample)

    const [a, b] = await Promise.all([
      fetchSharedOptionChain('NIFTY', 'NSE_INDEX', '29DEC26', 2, true, fetcher),
      fetchSharedOptionChain('NIFTY', 'NSE_INDEX', '29DEC26', 2, true, fetcher),
    ])

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(a.chain).toHaveLength(5)
    expect(b.chain).toHaveLength(5)
  })

  it('reuses a superset cached chain (more strikes + greeks) for smaller requests', async () => {
    const sample = makeChainResponse([25150, 25200, 25250, 25300, 25350, 25400, 25450], 25300)
    const firstFetcher = vi.fn(async () => sample)
    const secondFetcher = vi.fn(async () => sample)

    await fetchSharedOptionChain('NIFTY', 'NSE_INDEX', '29DEC26', 3, true, firstFetcher)
    const sliced = await fetchSharedOptionChain('NIFTY', 'NSE_INDEX', '29DEC26', 1, false, secondFetcher)

    expect(firstFetcher).toHaveBeenCalledTimes(1)
    expect(secondFetcher).not.toHaveBeenCalled()
    expect(sliced.chain.map((r) => r.strike)).toEqual([25250, 25300, 25350])
  })

  it('caches and deduplicates expiry requests', async () => {
    const fetcher = vi.fn(async () => ({ status: 'success' as const, data: ['29DEC26', '05JAN27'] }))

    const [a, b] = await Promise.all([
      fetchSharedExpiries('NIFTY', 'NFO', 'options', fetcher),
      fetchSharedExpiries('NIFTY', 'NFO', 'options', fetcher),
    ])
    const c = await fetchSharedExpiries('NIFTY', 'NFO', 'options', fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(a.data).toEqual(['29DEC26', '05JAN27'])
    expect(b.data).toEqual(['29DEC26', '05JAN27'])
    expect(c.data).toEqual(['29DEC26', '05JAN27'])
  })
})
