import React, { useMemo } from 'react';
import { Loader2 } from 'lucide-react';
import { BoxScoreResult, SavedBet, SavedLeg } from '../types';
import { fmtAuDateTime } from '../lib/dates';
import { plOf } from '../lib/analytics';
import { MatchupLabel } from '../components/TeamLogo';
import { PlayerPhoto } from '../components/PlayerPhoto';

interface BetsScreenProps {
  bets: SavedBet[];
  liveBoxes: Record<string, BoxScoreResult>;
  settling: boolean;
  photosOn: boolean;
  isDark: boolean;
  onSettle: () => void;
  onMarkStatus: (id: number, status: 'won' | 'lost' | 'pending') => void;
  onEditBet: (bet: SavedBet) => void;
  onDeleteBet: (bet: SavedBet) => void;
}

export const BetsScreen: React.FC<BetsScreenProps> = ({
  bets,
  liveBoxes,
  settling,
  photosOn,
  isDark,
  onSettle,
  onMarkStatus,
  onEditBet,
  onDeleteBet,
}) => {
  const { won, lost, settledCount, staked, pl, roi, pend } = useMemo(() => {
    const w = bets.filter((x) => x.status === 'won');
    const l = bets.filter((x) => x.status === 'lost');
    const st = [...w, ...l];
    const stk = st.reduce((a, x) => a + x.stake, 0);
    const p = st.reduce((a, x) => a + plOf(x), 0);
    return {
      won: w.length,
      lost: l.length,
      settledCount: st.length,
      staked: stk,
      pl: p,
      roi: stk ? (p / stk) * 100 : 0,
      pend: bets.filter((x) => x.status === 'pending').length,
    };
  }, [bets]);

  const getTag = (x: SavedBet) => {
    const lv = x.eid ? liveBoxes[x.eid] : undefined;
    if (x.status === 'pending' && lv && lv.state === 'in') {
      const hit = x.legs.filter((l) => {
        const a = lv.m[l.pid];
        return a && !a.dnp && a[l.stat] >= l.line;
      }).length;
      return hit === x.legs.length ? 'ALL HIT' : `LIVE ${hit}/${x.legs.length}`;
    }
    return x.status.toUpperCase();
  };

  const renderLeg = (x: SavedBet, l: SavedLeg, idx: number) => {
    const lv = x.eid ? liveBoxes[x.eid] : undefined;
    const a = lv?.m[l.pid];
    let ic = '⏳';
    let tx = '';
    let pctBar: number | null = null;

    if (l.res === true) {
      ic = '✅';
      tx = l.act != null ? ` · got ${l.act}` : '';
    } else if (l.res === false) {
      ic = '❌';
      tx = l.act != null ? ` · got ${l.act}` : '';
    } else if (l.res === 'void') {
      ic = '⚪';
      tx = ' · did not play';
    } else if (a && !a.dnp && lv && lv.state !== 'pre') {
      const cur = a[l.stat];
      if (cur >= l.line) {
        ic = '🟢';
        tx = ` · hit with ${cur}`;
      } else {
        tx = ` · ${cur} of ${l.line}`;
        pctBar = Math.min(100, Math.round((100 * cur) / l.line));
      }
    }

    return (
      <div key={`${l.pid}-${l.stat}-${idx}`} className="mt-2.5">
        <div
          className={`flex items-center gap-2 text-sm flex-wrap ${
            l.res === false ? 'text-rose-600 dark:text-rose-400 font-medium' : 'text-slate-900 dark:text-slate-100'
          }`}
        >
          <span>{ic}</span>
          <PlayerPhoto pid={l.pid} name={l.name} size={22} enabled={photosOn} />
          <span className="font-medium">
            {l.name} {l.stat} {l.line}+
          </span>
          <span className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
            ${(+l.odds).toFixed(2)}
            {tx}
          </span>
        </div>
        {pctBar !== null && (
          <div className="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden mt-1.5">
            <div className="h-full bg-[#ff5a1f] rounded-full" style={{ width: `${pctBar}%` }} />
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {/* P/L Summary */}
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 flex items-center justify-between gap-3">
        <div>
          <div className="text-xs text-slate-500 dark:text-slate-400">Profit / loss</div>
          <div
            className={`text-3xl font-extrabold tracking-tight font-mono-num ${
              pl < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {pl < 0 ? '-' : ''}${Math.abs(pl).toFixed(2)}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
            ${staked.toFixed(2)} staked
          </div>
        </div>
        <div className="text-right">
          <div className="font-bold text-slate-900 dark:text-white font-mono-num">ROI {roi.toFixed(1)}%</div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {won} won · {lost} lost
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {settledCount ? Math.round((100 * won) / settledCount) : 0}% strike · {pend} pending
          </div>
        </div>
      </div>

      <button
        onClick={onSettle}
        disabled={settling}
        className="w-full min-h-[46px] rounded-2xl bg-white dark:bg-[#141922] border-2 border-[#ff5a1f] text-[#ff5a1f] font-bold text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
      >
        {settling && <Loader2 className="w-4 h-4 animate-spin" />}
        <span>{settling ? 'Checking results…' : 'Check results'}</span>
      </button>

      {!bets.length ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
          No saved bets yet. Build a slip and tap Save this bet.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {bets.map((x) => {
            const tag = getTag(x);
            const lv = x.eid ? liveBoxes[x.eid] : undefined;
            const gameSubtitle =
              lv && lv.state === 'in'
                ? `🔴 ${lv.detail} · ${lv.score}`
                : lv && lv.state === 'post' && x.status === 'pending'
                  ? `Final · ${lv.score}`
                  : fmtAuDateTime(x.start);

            return (
              <div
                key={x.id}
                className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="font-bold text-slate-900 dark:text-white">
                    <MatchupLabel name={x.game} size={18} isDark={isDark} />
                  </div>
                  <span
                    className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md whitespace-nowrap ${
                      x.status === 'won' || tag === 'ALL HIT'
                        ? 'bg-emerald-600 text-white'
                        : x.status === 'lost'
                          ? 'bg-rose-600 text-white'
                          : 'bg-[#ff5a1f]/12 text-[#ff5a1f]'
                    }`}
                  >
                    {tag}
                  </span>
                </div>

                {gameSubtitle && <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{gameSubtitle}</div>}

                <div>{x.legs.map((l, idx) => renderLeg(x, l, idx))}</div>

                <div className="text-xs text-slate-500 dark:text-slate-400 mt-3 font-mono-num">
                  ${x.stake.toFixed(2)} stake at ${(+x.odds).toFixed(2)}
                </div>

                <div className="flex flex-wrap gap-1.5 mt-3">
                  <button
                    onClick={() => onMarkStatus(x.id, 'won')}
                    className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200"
                  >
                    Won
                  </button>
                  <button
                    onClick={() => onMarkStatus(x.id, 'lost')}
                    className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200"
                  >
                    Lost
                  </button>
                  <button
                    onClick={() => onMarkStatus(x.id, 'pending')}
                    className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200"
                  >
                    Pending
                  </button>
                  <button
                    onClick={() => onEditBet(x)}
                    className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200"
                  >
                    Edit
                  </button>
                  <button
                    onClick={() => onDeleteBet(x)}
                    className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-rose-600 dark:text-rose-400"
                  >
                    Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
