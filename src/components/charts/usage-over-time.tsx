'use client';

import { useState } from 'react';
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { DailyActivity } from '@/lib/claude-data/types';
import { useCostMode } from '@/lib/cost-mode-context';
import { formatTokens, formatCost } from '@/lib/format';
import { format, parseISO } from 'date-fns';
import { chartTooltip } from '@/components/charts/tooltip-style';

interface UsageOverTimeProps {
  data: DailyActivity[];
}

type MetricKey = 'messageCount' | 'sessionCount' | 'toolCallCount' | 'tokens' | 'cost';

const metrics: { key: MetricKey; label: string; color: string; fmt: (v: number) => string }[] = [
  { key: 'messageCount', label: 'Messages', color: '#D4764E', fmt: v => v.toLocaleString() },
  { key: 'sessionCount', label: 'Sessions', color: '#6B8AE6', fmt: v => v.toLocaleString() },
  { key: 'toolCallCount', label: 'Tool Calls', color: '#5CB87A', fmt: v => v.toLocaleString() },
  { key: 'tokens', label: 'Tokens', color: '#B07CD8', fmt: formatTokens },
  { key: 'cost', label: 'Cost', color: '#E0B04A', fmt: formatCost },
];

export function UsageOverTime({ data }: UsageOverTimeProps) {
  const [activeMetric, setActiveMetric] = useState<MetricKey | 'all'>('messageCount');
  const { pickCost } = useCostMode();

  const chartData = data.map(d => ({
    ...d,
    tokens: d.tokens || 0,
    cost: pickCost(d.costs),
    dateLabel: format(parseISO(d.date), 'MMM d'),
  }));

  // "All" overlays every metric; each gets its own hidden Y axis so scales don't flatten each other
  const shown = activeMetric === 'all' ? metrics : metrics.filter(m => m.key === activeMetric);
  const tabs = [...metrics, { key: 'all' as const, label: 'All' }];

  return (
    <Card className="border-border/50 shadow-sm">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm font-semibold">Usage Over Time</CardTitle>
          <div className="flex gap-1">
            {tabs.map(m => (
              <button
                key={m.key}
                onClick={() => setActiveMetric(m.key)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  activeMetric === m.key
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        <div className="h-[280px]">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 5, right: 5, left: 0, bottom: 0 }}>
              <defs>
                {shown.map(m => (
                  <linearGradient key={m.key} id={`gradient-${m.key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={m.color} stopOpacity={activeMetric === 'all' ? 0.08 : 0.2} />
                    <stop offset="95%" stopColor={m.color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
              <XAxis
                dataKey="dateLabel"
                tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                axisLine={false}
                tickLine={false}
              />
              {shown.map(m => (
                <YAxis
                  key={m.key}
                  yAxisId={m.key}
                  hide={activeMetric === 'all'}
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                  tickFormatter={m.fmt}
                  axisLine={false}
                  tickLine={false}
                />
              ))}
              <Tooltip
                {...chartTooltip}
                formatter={(value, name) => {
                  const m = metrics.find(x => x.label === name);
                  return [m ? m.fmt(Number(value)) : String(value), name];
                }}
              />
              {shown.map(m => (
                <Area
                  key={m.key}
                  yAxisId={m.key}
                  type="monotone"
                  dataKey={m.key}
                  name={m.label}
                  stroke={m.color}
                  strokeWidth={2}
                  fill={`url(#gradient-${m.key})`}
                />
              ))}
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}
