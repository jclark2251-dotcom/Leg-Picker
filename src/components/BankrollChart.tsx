import React, { useMemo } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BankrollPoint } from '../lib/analytics';

interface BankrollChartProps {
  data: BankrollPoint[];
  baseline: number;
  isDark: boolean;
}

function fmtAxisMoney(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1000) {
    const k = abs / 1000;
    return `${sign}$${k >= 10 ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtExactMoney(v: number): string {
  return `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{ payload: BankrollPoint }>;
}

const BankrollTooltip: React.FC<CustomTooltipProps> = ({ active, payload }) => {
  const pt = payload?.[0]?.payload;
  if (!active || !pt) return null;

  const isStart = pt.status === 'start';
  const badgeClass =
    pt.status === 'won'
      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
      : pt.status === 'lost'
        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
        : pt.status === 'void'
          ? 'bg-slate-500/15 text-slate-600 dark:text-slate-300'
          : 'bg-[#ff5a1f]/15 text-[#ff5a1f]';

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-[#141922]/95 backdrop-blur-xs px-3 py-2.5 shadow-xl text-xs min-w-[175px] max-w-[230px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-slate-500 dark:text-slate-400">{pt.fullDate}</span>
        <span className={`px-1.5 py-0.5 rounded-md font-bold uppercase text-[10px] ${badgeClass}`}>
          {pt.status}
        </span>
      </div>
      {!isStart && (
        <div className="mt-1 font-semibold text-slate-900 dark:text-white truncate">{pt.game}</div>
      )}
      {!isStart && (
        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
          ${pt.stake.toFixed(2)} @ ${Number(pt.odds).toFixed(2)}
        </div>
      )}
      <div className="mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-800 flex items-baseline justify-between gap-3 font-mono-num">
        <span className="font-extrabold text-sm text-slate-900 dark:text-white">{fmtExactMoney(pt.v)}</span>
        {!isStart && (
          <span
            className={`font-bold ${
              pt.delta > 0
                ? 'text-emerald-600 dark:text-emerald-400'
                : pt.delta < 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            {pt.delta > 0 ? '+' : ''}
            {fmtExactMoney(pt.delta)}
          </span>
        )}
      </div>
    </div>
  );
};

export const BankrollChart: React.FC<BankrollChartProps> = ({ data, baseline, isDark }) => {
  const { yMin, yMax, isPositive } = useMemo(() => {
    const vals = data.map((d) => d.v);
    const minVal = Math.min(...vals, baseline);
    const maxVal = Math.max(...vals, baseline);
    const span = maxVal - minVal || Math.max(Math.abs(maxVal) * 0.1, 20);
    const pad = span * 0.12;
    const latest = data[data.length - 1]?.v ?? baseline;
    return {
      yMin: Math.floor(minVal - pad),
      yMax: Math.ceil(maxVal + pad),
      isPositive: latest >= baseline,
    };
  }, [data, baseline]);

  const indexedData = useMemo(
    () => data.map((d, i) => ({ ...d, idx: i })),
    [data]
  );

  if (indexedData.length < 2) return null;

  const lineColor = isPositive ? (isDark ? '#10b981' : '#0e9f6e') : isDark ? '#f43f5e' : '#e11d48';
  const gridColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(148, 163, 184, 0.25)';
  const tickColor = isDark ? '#94a3b8' : '#64748b';
  const refColor = isDark ? '#475569' : '#94a3b8';
  const showAllDots = indexedData.length <= 24;

  return (
    <div className="w-full h-[220px] sm:h-[255px]" role="img" aria-label="Bankroll growth over time line graph">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <LineChart data={indexedData} margin={{ top: 10, right: 10, left: -12, bottom: 2 }}>
          <CartesianGrid stroke={gridColor} strokeDasharray="3 4" vertical={false} />
          <XAxis
            dataKey="idx"
            type="number"
            domain={[0, indexedData.length - 1]}
            tickCount={Math.min(indexedData.length, 5)}
            allowDecimals={false}
            minTickGap={24}
            tickFormatter={(val) => indexedData[Math.round(Number(val))]?.label ?? ''}
            tick={{ fontSize: 11, fill: tickColor }}
            axisLine={{ stroke: gridColor }}
            tickLine={false}
          />
          <YAxis
            domain={[yMin, yMax]}
            tickFormatter={fmtAxisMoney}
            tick={{ fontSize: 11, fill: tickColor }}
            axisLine={false}
            tickLine={false}
            width={56}
          />
          <ReferenceLine
            y={baseline}
            stroke={refColor}
            strokeDasharray="4 4"
            strokeWidth={1.25}
          />
          <Tooltip
            content={<BankrollTooltip />}
            cursor={{ stroke: '#ff5a1f', strokeWidth: 1, strokeDasharray: '3 3' }}
          />
          <Line
            type="monotone"
            dataKey="v"
            stroke={lineColor}
            strokeWidth={2.75}
            isAnimationActive={true}
            animationDuration={450}
            dot={
              showAllDots
                ? (props) => {
                    const { cx, cy, payload } = props as {
                      cx?: number;
                      cy?: number;
                      payload?: BankrollPoint;
                    };
                    if (cx == null || cy == null || !payload) return <g key="empty" />;
                    const fill =
                      payload.status === 'won'
                        ? lineColor
                        : payload.status === 'lost'
                          ? isDark
                            ? '#f43f5e'
                            : '#e11d48'
                          : payload.status === 'void'
                            ? '#94a3b8'
                            : isDark
                              ? '#cbd5e1'
                              : '#475569';
                    return (
                      <circle
                        key={`dot-${payload.idx}`}
                        cx={cx}
                        cy={cy}
                        r={3.5}
                        fill={fill}
                        stroke={isDark ? '#141922' : '#ffffff'}
                        strokeWidth={1.5}
                      />
                    );
                  }
                : false
            }
            activeDot={{
              r: 5.5,
              fill: '#ff5a1f',
              stroke: isDark ? '#141922' : '#ffffff',
              strokeWidth: 2,
            }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
};
