/**
 * The worker's own handler, driven the way the browser drives it.
 *
 * The page cannot see what the worker hands the engine: it posts a message and
 * reads a reply. So a worker that dropped a field from the message would answer
 * a normal looking report for a different run, and nothing on the page could
 * tell. This calls the handler the module installs and looks at the engine call
 * it made.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BacktestMessage } from './backtestWorkerProtocol'

const executePineProgram = vi.fn()
vi.mock('../pinescript', () => ({
  executePineProgram: (...args: unknown[]) => executePineProgram(...args),
}))

// Installs `self.onmessage`, as it does in a real worker.
await import('./backtestWorkerEntry')

const MESSAGE: BacktestMessage = {
  program: { pinescript: {} },
  bars: [{ time: 1_700_000_000_000, open: 1, high: 1, low: 1, close: 1, volume: 1, oi: null }],
  contract: {
    currency: 'INR',
    symbol: 'AAA',
    exchange: 'XX',
    tickSize: 0.05,
    lotSize: 1,
    pointValue: 1,
    digits: 2,
  },
  inputs: {},
  instrument: {
    interval: '1D',
    timezone: 'Asia/Kolkata',
    session: { start: '09:00', end: '17:00', days: [1, 2, 3, 4, 5] },
    hasVolume: true,
  },
}

const report = {
  strategySummary: {
    netProfit: 1,
    totalTrades: 0,
    winningTrades: 0,
    losingTrades: 0,
    winRate: 0,
    maxDrawdown: 0,
    initialCapital: 100000,
    finalEquity: 100001,
  },
  trades: [],
  equity: [],
  markers: [],
}

let posted: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  posted = vi.fn()
  vi.spyOn(self, 'postMessage').mockImplementation(posted as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function deliver(message: BacktestMessage): Promise<void> {
  const handler = self.onmessage as unknown as (event: { data: BacktestMessage }) => Promise<void>
  await handler({ data: message })
}

describe('the worker', () => {
  it('hands the engine the instrument facts from the message', async () => {
    executePineProgram.mockReturnValue(report)

    await deliver(MESSAGE)

    expect(executePineProgram).toHaveBeenCalledTimes(1)
    expect(executePineProgram.mock.calls[0][3]).toEqual(MESSAGE.instrument)
  })

  it('answers the report and says the run was not stopped', async () => {
    executePineProgram.mockReturnValue(report)

    await deliver(MESSAGE)

    expect(posted).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, stopped: null, report: expect.any(Object) })
    )
  })
})
