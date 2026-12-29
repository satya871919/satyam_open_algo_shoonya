import { fetchSharedExpiries, fetchSharedOptionChain } from '@/lib/optionChainSharedCache'
import type { OptionChainResponse } from '@/types/option-chain'
import { apiClient } from './client'

export interface ExpiryResponse {
  status: 'success' | 'error'
  data: string[]
  message?: string
}

export const optionChainApi = {
  getOptionChain: async (
    apiKey: string,
    underlying: string,
    exchange: string,
    expiryDate: string,
    strikeCount?: number,
    options: { withGreeks?: boolean } = {}
  ): Promise<OptionChainResponse> => {
    const resolvedStrikeCount = strikeCount ?? 5
    const withGreeks = Boolean(options.withGreeks)
    return fetchSharedOptionChain(
      underlying,
      exchange,
      expiryDate,
      resolvedStrikeCount,
      withGreeks,
      async () => {
        const response = await apiClient.post<OptionChainResponse>('/optionchain', {
          apikey: apiKey,
          underlying,
          exchange,
          expiry_date: expiryDate,
          strike_count: resolvedStrikeCount,
          ...(withGreeks ? { with_greeks: true } : {}),
        })
        return response.data
      }
    )
  },

  getExpiries: async (
    apiKey: string,
    symbol: string,
    exchange: string,
    instrumenttype: string = 'options'
  ): Promise<ExpiryResponse> => {
    return fetchSharedExpiries(symbol, exchange, instrumenttype, async () => {
      const response = await apiClient.post<ExpiryResponse>('/expiry', {
        apikey: apiKey,
        symbol,
        exchange,
        instrumenttype,
      })
      return response.data
    })
  },
}
