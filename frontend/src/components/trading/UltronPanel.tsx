import { Cpu, Mic, MicOff, Newspaper, RefreshCw, Send, Sparkles, Volume2, VolumeX } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { AgentChartCommand } from '@/lib/agent/stream'
import { cn } from '@/lib/utils'

interface ChartContextLike {
  symbol?: string
  exchange?: string
  interval?: string
}

interface NewsItem {
  title: string
  tag: string
}

interface OverlayPayload {
  status: string
  symbol: string
  exchange: string
  interval: string
  summary?: string
  kind?: string
  chart_commands?: AgentChartCommand[]
  kronos?: {
    status: string
    engine?: string
    direction?: string
    last_close?: number
    predicted_close?: number
    predicted_high?: number
    predicted_low?: number
    expected_move_pct?: number
    confidence?: number
    message?: string
  }
  ultron?: {
    status: string
    trend?: string
    score?: number
    ema20?: number
    ema50?: number
    rsi_14?: number | null
    smc_untouched_fvgs?: { bullish?: number; bearish?: number }
    news?: NewsItem[]
    research_notes?: string[]
    message?: string
  }
}

export function UltronPanel({
  getChartContext,
  onChartCommand,
}: {
  getChartContext: () => ChartContextLike | null
  onChartCommand?: (commands: AgentChartCommand[]) => void
}) {
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<OverlayPayload | null>(null)
  const [cmdText, setCmdText] = useState('')
  const [cmdStatus, setCmdStatus] = useState<string | null>(null)
  const [listening, setListening] = useState(false)
  const [speakEnabled, setSpeakEnabled] = useState(false)
  const recRef = useRef<unknown>(null)

  const speak = useCallback(
    (text: string) => {
      if (!speakEnabled || typeof window === 'undefined' || !('speechSynthesis' in window)) return
      try {
        window.speechSynthesis.cancel()
        const u = new SpeechSynthesisUtterance(text)
        u.rate = 1.05
        window.speechSynthesis.speak(u)
      } catch {
        // ignore TTS failures
      }
    },
    [speakEnabled]
  )

  const loadForChart = useCallback(async () => {
    const ctx = getChartContext()
    const sym = (ctx?.symbol || 'NIFTY').trim()
    const exch = (ctx?.exchange || 'NSE_INDEX').trim()
    const tf = (ctx?.interval || '5m').trim()
    setLoading(true)
    setCmdStatus(null)
    try {
      const res = await fetch(
        `/api/v1/ai/overlay?symbol=${encodeURIComponent(sym)}&exchange=${encodeURIComponent(exch)}&interval=${encodeURIComponent(tf)}&include_news=1`,
        { credentials: 'include' }
      )
      const json = (await res.json()) as OverlayPayload
      if (res.ok && json.status === 'success') {
        setData(json)
      }
    } catch {
      // ignore network error
    } finally {
      setLoading(false)
    }
  }, [getChartContext])

  useEffect(() => {
    void loadForChart()
  }, [loadForChart])

  const runCommand = useCallback(
    async (raw: string) => {
      const command = raw.trim()
      if (!command) return
      const ctx = getChartContext()
      setLoading(true)
      setCmdStatus(null)
      try {
        const res = await fetch('/api/v1/ai/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            command,
            symbol: ctx?.symbol || 'NIFTY',
            exchange: ctx?.exchange || 'NSE_INDEX',
            interval: ctx?.interval || '5m',
          }),
        })
        const json = (await res.json()) as OverlayPayload
        if (json.summary) {
          setCmdStatus(json.summary)
          speak(json.summary)
        }
        if (json.kind === 'analysis' && json.status === 'success') {
          setData(json)
        }
        if (json.chart_commands && json.chart_commands.length > 0 && onChartCommand) {
          onChartCommand(json.chart_commands)
        }
      } catch (e) {
        setCmdStatus(e instanceof Error ? e.message : 'Command failed')
      } finally {
        setLoading(false)
      }
    },
    [getChartContext, speak]
  )

  const toggleVoice = () => {
    if (listening && recRef.current && typeof (recRef.current as { stop?: () => void }).stop === 'function') {
      ;(recRef.current as { stop: () => void }).stop()
      setListening(false)
      return
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string
        interimResults: boolean
        maxAlternatives: number
        onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
        onerror: (() => void) | null
        onend: (() => void) | null
        start: () => void
      }
      webkitSpeechRecognition?: new () => {
        lang: string
        interimResults: boolean
        maxAlternatives: number
        onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
        onerror: (() => void) | null
        onend: (() => void) | null
        start: () => void
      }
    }
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition
    if (!SR) {
      setCmdStatus('Voice recognition not supported in this browser; type your command below.')
      return
    }
    const rec = new SR()
    rec.lang = 'en-IN'
    rec.interimResults = false
    rec.maxAlternatives = 1
    rec.onresult = (e) => {
      const transcript = e.results[0]?.[0]?.transcript || ''
      if (transcript) {
        setCmdText(transcript)
        void runCommand(transcript)
      }
    }
    rec.onerror = () => setListening(false)
    rec.onend = () => setListening(false)
    recRef.current = rec
    setListening(true)
    rec.start()
  }

  const k = data?.kronos
  const u = data?.ultron

  return (
    <div className="flex h-full flex-col bg-card text-xs">
      {/* Header */}
      <div className="flex items-center justify-between border-b px-3 py-2">
        <div className="flex items-center gap-1.5 font-semibold">
          <Cpu className="h-4 w-4 text-violet-400" />
          <span>Ultron AI + Kronos</span>
          {data?.symbol && (
            <Badge variant="outline" className="text-[10px] px-1.5 py-0">
              {data.symbol} · {data.interval}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => setSpeakEnabled((v) => !v)}
            title={speakEnabled ? 'Mute voice reply' : 'Speak AI reply aloud'}
          >
            {speakEnabled ? <Volume2 className="h-3.5 w-3.5 text-emerald-400" /> : <VolumeX className="h-3.5 w-3.5" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => void loadForChart()}
            disabled={loading}
            title="Refresh for active chart"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {cmdStatus && (
          <div className="rounded border border-violet-500/40 bg-violet-500/10 p-2 text-[11px] text-foreground">
            {cmdStatus}
          </div>
        )}

        {/* Kronos Card */}
        <div className="rounded-md border bg-muted/25 p-2.5 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1 font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
              <Sparkles className="h-3 w-3 text-violet-400" />
              Kronos Next-Candle
            </span>
            {k?.direction && (
              <Badge
                variant="outline"
                className={cn(
                  'text-[10px] px-1.5 py-0',
                  k.direction === 'BULLISH'
                    ? 'border-emerald-500/50 text-emerald-400'
                    : k.direction === 'BEARISH'
                      ? 'border-rose-500/50 text-rose-400'
                      : 'text-muted-foreground'
                )}
              >
                {k.direction}
              </Badge>
            )}
          </div>
          {k?.status === 'success' ? (
            <div className="grid grid-cols-2 gap-1 text-[11px]">
              <span className="text-muted-foreground">Pred Close:</span>
              <span className="text-right font-mono font-semibold">
                {k.predicted_close} ({k.expected_move_pct != null && k.expected_move_pct >= 0 ? '+' : ''}
                {k.expected_move_pct}%)
              </span>
              <span className="text-muted-foreground">Pred Range:</span>
              <span className="text-right font-mono">
                {k.predicted_low} – {k.predicted_high}
              </span>
              <span className="text-muted-foreground">Confidence:</span>
              <span className="text-right font-mono">
                {k.confidence != null ? `${Math.round(k.confidence * 100)}%` : '-'}
              </span>
            </div>
          ) : (
            <div className="text-muted-foreground text-[11px]">{k?.message || 'Loading...'}</div>
          )}
        </div>

        {/* MWS-Ultron + SMC Card */}
        <div className="rounded-md border bg-muted/25 p-2.5 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
              MWS-Ultron + SMC
            </span>
            {u?.trend && (
              <Badge
                variant="outline"
                className={cn(
                  'text-[10px] px-1.5 py-0',
                  u.trend === 'BULLISH'
                    ? 'border-emerald-500/50 text-emerald-400'
                    : u.trend === 'BEARISH'
                      ? 'border-rose-500/50 text-rose-400'
                      : 'text-muted-foreground'
                )}
              >
                {u.trend} ({u.score != null && u.score > 0 ? `+${u.score}` : u.score})
              </Badge>
            )}
          </div>
          {u?.status === 'success' ? (
            <div className="grid grid-cols-2 gap-1 text-[11px]">
              <span className="text-muted-foreground">EMA 20 / 50:</span>
              <span className="text-right font-mono">
                {u.ema20} / {u.ema50}
              </span>
              <span className="text-muted-foreground">RSI (14):</span>
              <span className="text-right font-mono">{u.rsi_14 ?? '-'}</span>
              <span className="text-muted-foreground">Untouched FVG:</span>
              <span className="text-right font-mono">
                {u.smc_untouched_fvgs?.bullish ?? 0} Bull / {u.smc_untouched_fvgs?.bearish ?? 0} Bear
              </span>
            </div>
          ) : (
            <div className="text-muted-foreground text-[11px]">{u?.message || 'Loading...'}</div>
          )}
        </div>

        {/* News & Research Card */}
        <div className="rounded-md border bg-muted/25 p-2.5 space-y-1.5">
          <div className="flex items-center gap-1 font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
            <Newspaper className="h-3 w-3 text-sky-400" />
            <span>Live News &amp; Research</span>
          </div>
          {u?.news && u.news.length > 0 ? (
            <ul className="space-y-1.5">
              {u.news.map((n, idx) => (
                <li key={idx} className="text-[11px] leading-snug border-b border-border/40 pb-1 last:border-0 last:pb-0">
                  <span className="mr-1.5 rounded bg-sky-500/15 px-1 py-0.5 text-[9px] font-semibold text-sky-400">
                    {n.tag}
                  </span>
                  <span>{n.title}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-[11px] text-muted-foreground">No recent headlines cached.</div>
          )}
          {u?.research_notes && u.research_notes.length > 0 && (
            <div className="pt-1 border-t border-border/40 space-y-1">
              <div className="text-[10px] font-semibold text-muted-foreground">Research Notes</div>
              {u.research_notes.map((note, idx) => (
                <p key={idx} className="text-[10.5px] text-muted-foreground line-clamp-3">
                  {note}
                </p>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Voice + Text Command Bar */}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void runCommand(cmdText)
        }}
        className="border-t p-2 flex items-center gap-1.5 bg-background/60"
      >
        <Button
          type="button"
          variant={listening ? 'destructive' : 'outline'}
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={toggleVoice}
          title={listening ? 'Stop voice command' : 'Speak voice command'}
        >
          {listening ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
        </Button>
        <input
          type="text"
          value={cmdText}
          onChange={(e) => setCmdText(e.target.value)}
          placeholder="Command: e.g. RELIANCE 15m or buy 1 NIFTY sandbox"
          className="h-8 flex-1 rounded border bg-background px-2 text-xs outline-none focus:border-violet-500"
        />
        <Button
          type="submit"
          size="icon"
          className="h-8 w-8 shrink-0"
          disabled={loading || !cmdText.trim()}
          title="Run command"
        >
          <Send className="h-3.5 w-3.5" />
        </Button>
      </form>
    </div>
  )
}
