import { Area, AreaChart, CartesianGrid, XAxis } from "recharts"
import { BarChart3 } from "lucide-react"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart"

export function TokenChart({
  title,
  description,
  empty,
  loading,
  data,
  config,
  series,
}: {
  title: string
  description: string
  empty: boolean
  loading: boolean
  data: Record<string, any>[]
  config: ChartConfig
  series: { key: string; fillId: string }[]
}) {
  return (
    <Card className="@container/card">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
        <CardAction>
          <Badge variant="outline">
            <BarChart3 />
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="px-2 pt-4 sm:px-6 sm:pt-6">
        {loading ? (
          <Skeleton className="h-[250px] w-full" />
        ) : empty ? (
          <div className="flex h-[250px] items-center justify-center">
            <div className="text-center">
              <BarChart3 className="h-8 w-8 mx-auto mb-2 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">No usage recorded in this period.</p>
            </div>
          </div>
        ) : (
          <ChartContainer config={config} className="aspect-auto h-[250px] w-full">
            <AreaChart data={data} margin={{ left: 12, right: 12 }}>
              <defs>
                {series.map((s) => (
                  <linearGradient key={s.fillId} id={s.fillId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={`var(--color-${s.key})`} stopOpacity={0.9} />
                    <stop offset="95%" stopColor={`var(--color-${s.key})`} stopOpacity={0.1} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="day"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                minTickGap={32}
              />
              <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="dot" />} />
              {series.map((s) => (
                <Area
                  key={s.key}
                  dataKey={s.key}
                  type="natural"
                  fill={`url(#${s.fillId})`}
                  stroke={`var(--color-${s.key})`}
                />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  )
}
