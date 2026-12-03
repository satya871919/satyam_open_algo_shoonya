/**
 * Lightweight real-user performance tracking using native PerformanceObserver.
 * Records TTFB, FCP, LCP, and CLS into window.__OPENALGO_PERF__ without
 * adding external bundle dependencies.
 */

export interface PerfMetrics {
  ttfbMs?: number
  fcpMs?: number
  lcpMs?: number
  cls?: number
}

declare global {
  interface Window {
    __OPENALGO_PERF__?: PerfMetrics
  }
}

export function initWebVitalsTracking(): void {
  if (typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') {
    return
  }

  if (!window.__OPENALGO_PERF__) {
    window.__OPENALGO_PERF__ = {}
  }
  const metrics: PerfMetrics = window.__OPENALGO_PERF__

  try {
    const navEntry = performance.getEntriesByType('navigation')[0] as
      | PerformanceNavigationTiming
      | undefined
    if (navEntry && navEntry.responseStart > 0) {
      metrics.ttfbMs = Math.round(navEntry.responseStart - navEntry.requestStart)
    }
  } catch {
    // Ignore unsupported navigation timing
  }

  const observe = (type: string, handler: (entries: PerformanceEntryList) => void) => {
    try {
      if (!PerformanceObserver.supportedEntryTypes?.includes(type)) {
        return
      }
      const observer = new PerformanceObserver((list) => handler(list.getEntries()))
      observer.observe({ type, buffered: true } as PerformanceObserverInit)
    } catch {
      // Ignore unsupported observer types
    }
  }

  observe('paint', (entries) => {
    for (const entry of entries) {
      if (entry.name === 'first-contentful-paint') {
        metrics.fcpMs = Math.round(entry.startTime)
      }
    }
  })

  observe('largest-contentful-paint', (entries) => {
    const last = entries[entries.length - 1]
    if (last) {
      metrics.lcpMs = Math.round(last.startTime)
    }
  })

  let clsValue = 0
  observe('layout-shift', (entries) => {
    for (const entry of entries) {
      const shift = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number }
      if (!shift.hadRecentInput && typeof shift.value === 'number') {
        clsValue += shift.value
        metrics.cls = Number(clsValue.toFixed(4))
      }
    }
  })
}
