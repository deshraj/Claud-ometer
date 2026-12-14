// Shared Recharts tooltip styling: theme colors for text (series colors can be too dark
// on the card) and a subtle hover band instead of Recharts' default bright #ccc.
export const chartTooltip = {
  contentStyle: {
    backgroundColor: 'var(--popover)',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    fontSize: '12px',
  },
  labelStyle: { color: 'var(--popover-foreground)', fontWeight: 500 },
  itemStyle: { color: 'var(--popover-foreground)' },
  cursor: { fill: 'var(--accent)', fillOpacity: 0.5, stroke: 'var(--border)' },
};
