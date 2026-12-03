import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@/test/test-utils'
import { ANNOUNCE_DELAY_MS, PageLoader } from './page-loader'

describe('PageLoader', () => {
  it('renders skeleton loading placeholders', () => {
    const { container } = render(<PageLoader />)

    expect(screen.getByTestId('page-skeleton')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0)
  })

  it('has correct container classes', () => {
    const { container } = render(<PageLoader />)

    const mainDiv = container.firstChild as HTMLElement
    expect(mainDiv).toHaveClass('min-h-screen')
    expect(mainDiv).toHaveClass('bg-background')
  })

  describe('accessibility', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('announces the loading message as a status once the region is in place', () => {
      render(<PageLoader />)

      // The region exists before it has anything to say: a screen reader that
      // only announces changes would stay silent if it appeared already full.
      const status = screen.getByRole('status')
      expect(status).toBeEmptyDOMElement()

      act(() => {
        vi.advanceTimersByTime(ANNOUNCE_DELAY_MS)
      })
      expect(status).toHaveTextContent('Loading...')
    })

    it('says nothing for a load that finishes before the delay', () => {
      const view = render(<PageLoader />)
      act(() => {
        vi.advanceTimersByTime(ANNOUNCE_DELAY_MS - 1)
      })
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      // Unmounting clears the timer rather than setting state on a gone component.
      view.unmount()
      act(() => {
        vi.advanceTimersByTime(ANNOUNCE_DELAY_MS)
      })
    })

    it('keeps the visual skeleton out of the accessibility tree', () => {
      render(<PageLoader />)

      expect(screen.getByTestId('page-skeleton')).toHaveAttribute('aria-hidden', 'true')
    })
  })
})
