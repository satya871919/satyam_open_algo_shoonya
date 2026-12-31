import { webClient } from './client'

export interface StraddleDataPoint {
  time: number
  spot: number
  atm_strike: number
  ce_price: number
  pe_price: number
  straddle: number
  synthetic_future: number
}

export interface StraddleChartData {
  underlying: string
  underlying_ltp: number
  expiry_date: string
  interval: string
  days_to_expiry: number
  series: StraddleDataPoint[]
}

export interface StraddleChartResponse {
  status: 'success' | 'error'
  message?: string
  data?: StraddleChartData
}

export interface IntervalsData {
  seconds: string[]
  minutes: string[]
  hours: string[]
}

export interface IntervalsResponse {
  status: 'success' | 'error'
  message?: string
  data?: IntervalsData
}

let inFlightIntervals: Promise<IntervalsResponse> | null = null
const inFlightStraddleData = new Map<string, Promise<StraddleChartResponse>>()

export const straddleChartApi = {
  getStraddleData: async (params: {
    underlying: string
    exchange: string
    expiry_date: string
    interval: string
    days?: number
  }): Promise<StraddleChartResponse> => {
    const key = `${params.exchange}:${params.underlying}:${params.expiry_date}:${params.interval}:${params.days ?? ''}`
    const existing = inFlightStraddleData.get(key)
    if (existing) {
      return existing
    }
    const req = webClient
      .post<StraddleChartResponse>('/straddle/api/straddle-data', params, { timeout: 60_000 })
      .then((response) => response.data)
      .finally(() => {
        inFlightStraddleData.delete(key)
      })
    inFlightStraddleData.set(key, req)
    return req
  },

  getIntervals: async (): Promise<IntervalsResponse> => {
    if (inFlightIntervals) {
      return inFlightIntervals
    }
    inFlightIntervals = webClient
      .get<IntervalsResponse>('/straddle/api/intervals')
      .then((response) => response.data)
      .finally(() => {
        inFlightIntervals = null
      })
    return inFlightIntervals
  },
}
