import { BarChart3 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { BarDataSource, BarStyle } from '@/types/option-chain'

interface BarSettingsDropdownProps {
  barDataSource: BarDataSource
  barStyle: BarStyle
  onBarDataSourceChange: (source: BarDataSource) => void
  onBarStyleChange: (style: BarStyle) => void
}

export function BarSettingsDropdown({
  barDataSource,
  barStyle,
  onBarDataSourceChange,
  onBarStyleChange,
}: BarSettingsDropdownProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" className="h-8 w-8" title="Bar settings">
          <BarChart3 className="h-4 w-4" />
          <span className="sr-only">Bar settings</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-52 bg-popover/95 backdrop-blur-md border border-border shadow-2xl p-1.5 z-50"
      >
        <DropdownMenuLabel className="text-xs font-semibold text-muted-foreground uppercase tracking-wider px-2 py-1">
          Bar Data
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={barDataSource}
          onValueChange={(v) => onBarDataSourceChange(v as BarDataSource)}
        >
          <DropdownMenuRadioItem
            value="oi"
            onSelect={(e) => e.preventDefault()}
            className={`cursor-pointer rounded-md my-0.5 ${barDataSource === 'oi' ? 'bg-primary/15 text-primary font-semibold' : ''}`}
          >
            Open Interest
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem
            value="volume"
            onSelect={(e) => e.preventDefault()}
            className={`cursor-pointer rounded-md my-0.5 ${barDataSource === 'volume' ? 'bg-primary/15 text-primary font-semibold' : ''}`}
          >
            Volume
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>

        <DropdownMenuSeparator className="my-1.5" />

        <DropdownMenuLabel className="text-xs font-semibold text-muted-foreground uppercase tracking-wider px-2 py-1">
          Bar Style
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={barStyle}
          onValueChange={(v) => onBarStyleChange(v as BarStyle)}
        >
          <DropdownMenuRadioItem
            value="gradient"
            onSelect={(e) => e.preventDefault()}
            className={`cursor-pointer rounded-md my-0.5 ${barStyle === 'gradient' ? 'bg-primary/15 text-primary font-semibold' : ''}`}
          >
            Gradient
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem
            value="solid"
            onSelect={(e) => e.preventDefault()}
            className={`cursor-pointer rounded-md my-0.5 ${barStyle === 'solid' ? 'bg-primary/15 text-primary font-semibold' : ''}`}
          >
            Solid
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
