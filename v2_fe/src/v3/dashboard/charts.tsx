/// #1522: the dashboard's charts, drawn with Recharts through the app's chart
/// wrapper (components/ui/chart.tsx), so they get real scales, a value axis,
/// hover tooltips and theme colours in light and dark.
///
/// One axis per chart. Single-series charts use the primary colour and need no
/// legend (the card title names the series). The stacked one colours by task
/// STATUS with the app's own status tokens, in the board's order, always with
/// a legend. Text stays in text tokens; only marks carry colour.
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts"

import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"

const AXIS = { tickLine: false, axisLine: false, tickMargin: 6 } as const

/// One value per day as columns: tasks closed, spend.
export function DayColumns({ data, name, label, format = String }: {
  data: { key: string; label: string; value: number }[]
  /// What one column measures ("Tasks closed"), shown in the tooltip.
  name: string
  /// The chart's accessible description.
  label: string
  format?: (n: number) => string
}) {
  const config = { value: { label: name, color: "var(--primary)" } } satisfies ChartConfig
  // First, middle and last day: enough to read the range without crowding.
  const ticks = data.length ? [...new Set([data[0]!.label, data[Math.floor((data.length - 1) / 2)]!.label, data[data.length - 1]!.label])] : []
  return (
    <ChartContainer config={config} className="aspect-auto h-40 w-full" role="img" aria-label={label}>
      <BarChart data={data} margin={{ top: 6, right: 20, bottom: 0, left: 0 }} barCategoryGap={2}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="label" ticks={ticks} interval={0} {...AXIS} />
        <YAxis width={44} allowDecimals={false} tickCount={4} tickFormatter={(v: number) => format(v)} {...AXIS} />
        <ChartTooltip cursor={{ fill: "var(--muted)", opacity: 0.6 }} content={<ChartTooltipContent hideIndicator formatter={(v) => <span className="font-medium tabular-nums">{format(Number(v))}</span>} labelFormatter={(l) => `${name}, ${l}`} />} />
        <Bar dataKey="value" fill="var(--color-value)" radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
      </BarChart>
    </ChartContainer>
  )
}

/// One bar per person or agent, longest first: time worked.
export function RankedBars({ data, name, label, format }: {
  data: { key: string; label: string; value: number }[]
  name: string
  label: string
  format: (n: number) => string
}) {
  const config = { value: { label: name, color: "var(--primary)" } } satisfies ChartConfig
  return (
    <ChartContainer config={config} className="aspect-auto w-full" style={{ height: Math.max(96, data.length * 34 + 28) }} role="img" aria-label={label}>
      <BarChart data={data} layout="vertical" margin={{ top: 0, right: 12, bottom: 0, left: 0 }} barCategoryGap={8}>
        <CartesianGrid horizontal={false} strokeDasharray="3 3" />
        <XAxis type="number" tickCount={4} tickFormatter={(v: number) => format(v)} {...AXIS} />
        <YAxis type="category" dataKey="label" width={112} tickFormatter={clip} {...AXIS} />
        <ChartTooltip cursor={{ fill: "var(--muted)", opacity: 0.6 }} content={<ChartTooltipContent hideIndicator formatter={(v) => <span className="font-medium tabular-nums">{format(Number(v))}</span>} />} />
        <Bar dataKey="value" fill="var(--color-value)" radius={[0, 4, 4, 0]} maxBarSize={16} isAnimationActive={false} />
      </BarChart>
    </ChartContainer>
  )
}

export type StackSeries = { key: string; label: string; color: string }

/// One stacked bar per assignee, a segment per status: open work by assignee.
/// `series` is the fixed status order; a status keeps its colour whoever has it.
export function StackedBars({ data, series, label }: {
  data: ({ label: string } & Record<string, number | string>)[]
  series: StackSeries[]
  label: string
}) {
  const config = Object.fromEntries(series.map((s) => [s.key, { label: s.label, color: s.color }])) satisfies ChartConfig
  return (
    <ChartContainer config={config} className="aspect-auto w-full" style={{ height: Math.max(120, data.length * 34 + 64) }} role="img" aria-label={label}>
      <BarChart data={data} layout="vertical" margin={{ top: 0, right: 12, bottom: 0, left: 0 }} barCategoryGap={8}>
        <CartesianGrid horizontal={false} strokeDasharray="3 3" />
        <XAxis type="number" allowDecimals={false} tickCount={4} {...AXIS} />
        <YAxis type="category" dataKey="label" width={112} tickFormatter={clip} {...AXIS} />
        <ChartTooltip cursor={{ fill: "var(--muted)", opacity: 0.6 }} content={<ChartTooltipContent />} />
        {/* The board's status order, not alphabetical. */}
        <ChartLegend itemSorter={null} content={<ChartLegendContent />} />
        {series.map((s, i) => (
          // A 2px card-coloured stroke is the gap between segments.
          <Bar key={s.key} dataKey={s.key} stackId="open" fill={`var(--color-${s.key})`} stroke="var(--card)" strokeWidth={2} radius={i === series.length - 1 ? [0, 4, 4, 0] : 0} maxBarSize={18} isAnimationActive={false} />
        ))}
      </BarChart>
    </ChartContainer>
  )
}

function clip(v: string): string {
  return v.length > 15 ? `${v.slice(0, 14)}…` : v
}
