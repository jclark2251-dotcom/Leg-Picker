import React from 'react';

interface BalanceChartProps {
  pts: Array<{ v: number }>;
  w: number;
  h: number;
  mini?: boolean;
}

export const BalanceChart: React.FC<BalanceChartProps> = ({ pts, w, h, mini = false }) => {
  if (pts.length < 2) return null;
  const vs = pts.map((p) => p.v);
  const mn = Math.min(...vs);
  const mx = Math.max(...vs);
  const pad = mini ? 3 : 20;
  const rng = mx - mn || 1;
  const n = pts.length;
  const X = (i: number) => pad + (w - 2 * pad) * (n > 1 ? i / (n - 1) : 0);
  const Y = (v: number) => h - pad - ((h - 2 * pad) * (v - mn)) / rng;

  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(' ');
  const isUp = pts[n - 1].v >= pts[0].v;
  const col = isUp ? '#0e9f6e' : '#e5484d';
  const base = Y(pts[0].v).toFixed(1);
  const area = `${d} L${X(n - 1).toFixed(1)} ${h - pad} L${X(0).toFixed(1)} ${h - pad} Z`;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full block overflow-visible" role="img" aria-label="Balance chart">
      <path d={area} fill={col} opacity={0.12} />
      <line
        x1={pad}
        x2={w - pad}
        y1={base}
        y2={base}
        stroke="currentColor"
        className="text-slate-400 dark:text-slate-600"
        opacity={0.5}
        strokeDasharray="3 4"
      />
      <path d={d} fill="none" stroke={col} strokeWidth={mini ? 2 : 2.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={X(n - 1).toFixed(1)} cy={Y(pts[n - 1].v).toFixed(1)} r={mini ? 3 : 4.5} fill={col} />
      {!mini && (
        <>
          <text x={pad} y={12} fontSize="11" className="fill-slate-500 dark:fill-slate-400 font-mono-num">
            ${mx.toFixed(0)}
          </text>
          <text x={pad} y={h - 4} fontSize="11" className="fill-slate-500 dark:fill-slate-400 font-mono-num">
            ${mn.toFixed(0)}
          </text>
        </>
      )}
    </svg>
  );
};
