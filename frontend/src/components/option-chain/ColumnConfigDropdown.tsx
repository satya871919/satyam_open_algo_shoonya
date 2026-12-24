import { Check, RotateCcw, Settings2 } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { ColumnKey } from '@/types/option-chain'
import { LOGICAL_COLUMNS } from '@/types/option-chain'

interface ColumnConfigDropdownProps {
  visibleColumns: ColumnKey[]
  onToggleColumn: (columnKey: ColumnKey | ColumnKey[]) => void
  onResetToDefaults: () => void
}

export function ColumnConfigDropdown({
  visibleColumns,
  onToggleColumn,
  onResetToDefaults,
}: ColumnConfigDropdownProps) {
  const [open, setOpen] = useState(false)

  // The chain is mirrored, so each entry covers the CALL and PUT column
  // together. Listing them per side meant unchecking Delta twice to get it off
  // the table, and doubled the length of this menu.
  const groups = [
    { label: 'Price & Orderbook', group: 'price' },
    { label: 'OHLC', group: 'ohlc' },
    { label: 'Greeks', group: 'greek' },
    { label: 'Analytics', group: 'analytics' },
    { label: 'Exposure (GEX / DEX)', group: 'exposure' },
  ] as const

  const handleSelectAll = () => {
    LOGICAL_COLUMNS.forEach((col) => {
      const isVisible = col.keys.some((key) => visibleColumns.includes(key))
      if (!isVisible) onToggleColumn(col.keys)
    })
  }

  const handleClearAll = () => {
    LOGICAL_COLUMNS.forEach((col) => {
      const isVisible = col.keys.some((key) => visibleColumns.includes(key))
      if (isVisible) onToggleColumn(col.keys)
    })
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" className="h-8 w-8">
          <Settings2 className="h-4 w-4" />
          <span className="sr-only">Column settings</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60 max-h-[70vh] overflow-y-auto">
        <div className="flex items-center justify-between px-2 py-1.5 sticky top-0 bg-popover z-10 border-b border-border/50">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={handleSelectAll}
            >
              Select All
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={handleClearAll}
            >
              Clear
            </Button>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setOpen(false)}
          >
            <Check className="mr-1 h-3 w-3" />
            Done
          </Button>
        </div>

        {groups.map((grp, index) => {
          const columns = LOGICAL_COLUMNS.filter(
            (col) => (col.group ?? (col.isGreek ? 'greek' : 'price')) === grp.group
          )
          if (columns.length === 0) return null

          return (
            <div key={grp.label}>
              {index > 0 && <DropdownMenuSeparator />}
              <DropdownMenuLabel>{grp.label}</DropdownMenuLabel>
              {columns.map((col) => (
                <DropdownMenuCheckboxItem
                  key={col.label}
                  checked={col.keys.some((key) => visibleColumns.includes(key))}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={() => onToggleColumn(col.keys)}
                >
                  {col.label}
                </DropdownMenuCheckboxItem>
              ))}
            </div>
          )
        })}

        <DropdownMenuSeparator />

        <div className="flex items-center gap-1 p-1 sticky bottom-0 bg-popover border-t border-border/50">
          <Button
            variant="ghost"
            size="sm"
            className="flex-1 justify-start px-2 h-7 text-xs"
            onClick={onResetToDefaults}
          >
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
            Reset
          </Button>
          <Button
            variant="default"
            size="sm"
            className="h-7 px-3 text-xs"
            onClick={() => setOpen(false)}
          >
            Done
          </Button>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
