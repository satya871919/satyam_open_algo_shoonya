/**
 * The one call into the Pine Script engine a backtest makes, written once for both threads.
 */

import { executePineProgram, type PineScriptProgram, type RuntimeBar } from '../pinescript'
import type { BacktestMessage, BacktestReply } from './backtestWorkerProtocol'

/**
 * One run, on whichever thread called this.
 */
export async function foldBacktest(message: BacktestMessage): Promise<BacktestReply> {
  try {
    const started = performance.now()
    const rawProgram =
      typeof message.program === 'string' ? JSON.parse(message.program) : message.program
    const program = rawProgram as PineScriptProgram

    const bars = message.bars as RuntimeBar[]
    const out = executePineProgram(program, bars, message.inputs, message.instrument)
    const ranMs = performance.now() - started

    const summary = {
      netProfit: out.strategySummary.netProfit,
      totalTrades: out.strategySummary.totalTrades,
      winningTrades: out.strategySummary.winningTrades,
      losingTrades: out.strategySummary.losingTrades,
      winRate: out.strategySummary.winRate,
      maxDrawdown: out.strategySummary.maxDrawdown,
      initialCapital: out.strategySummary.initialCapital,
      finalEquity: out.strategySummary.finalEquity,
    }

    return {
      ok: true,
      ranMs,
      report: {
        summary,
        trades: out.trades as unknown as Record<string, unknown>[],
        equity: out.equity as unknown as Record<string, unknown>[],
        markers: out.markers as unknown as Record<string, unknown>[],
      },
      stopped: null,
    }
  } catch (failed) {
    return {
      ok: false,
      code: '',
      message: failed instanceof Error ? failed.message : 'The engine could not run this program.',
    }
  }
}
