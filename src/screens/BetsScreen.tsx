import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Calendar, Loader2, Search, Share2, X } from 'lucide-react';
import { BoxScoreResult, SavedBet, SavedLeg } from '../types';
import { addDays, auDay, betDay, fmtAuDateTime } from '../lib/dates';
import { plOf } from '../lib/analytics';
import { formatMissReviewLine } from '../lib/missReview';
import { ShareableSlip, slipFromSavedBet } from '../lib/shareSlip';
import { MatchupLabel } from '../components/TeamLogo';
import { PlayerPhoto } from '../components/PlayerPhoto';

type StatusFilter = 'all' | 'pending' | 'won' | 'lost' | 'void';
type DatePreset = 'all' | 'today' | '7d' | 'custom';

interface BetsScreenProps {
  bets: SavedBet[];
  liveBoxes: Record<string, BoxScoreResult>;
  settling: boolean;
  photosOn: boolean;
  isDark: boolean;
  highlightedBetId?: number | null;
  onSettle: () => void;
  onMarkStatus: (id: number, status: 'won' | 'lost' | 'pending' | 'void') => void;
  onToggleLegVoid?: (betId: number, legPid: string) => void;
  onEditBet: (bet: SavedBet) => void;
  onDeleteBet: (bet: SavedBet) => void;
  onShareBet: (slip: ShareableSlip) => void;
}

interface BetCardProps {
  bet: SavedBet;
  index: number;
  lv?: BoxScoreResult;
  liveBoxes: Record<string, BoxScoreResult>;
  photosOn: boolean;
  isDark: boolean;
  highlighted?: boolean;
  prefersReduced: boolean;
  onMarkStatus: (id: number, status: 'won' | 'lost' | 'pending' | 'void') => void;
  onToggleLegVoid?: (betId: number, legPid: string) => void;
  onEditBet: (bet: SavedBet) => void;
  onDeleteBet: (bet: SavedBet) => void;
  onShareBet: (slip: ShareableSlip) => void;
}

const getBetTag = (bet: SavedBet, lv: BoxScoreResult | undefined, liveBoxes: Record<string, BoxScoreResult>) => {
  if (bet.status === 'void') return 'VOID (REFUND)';
  const boxForLeg = (l: SavedLeg) => (l.eid && liveBoxes[l.eid]) || lv;
  const anyLiveIn = bet.legs.some((l) => boxForLeg(l)?.state === 'in');

  const liveLegs = bet.legs.filter((l) => {
    if (l.res === 'void') return false;
    const legLv = boxForLeg(l);
    const a = legLv?.m[l.pid];
    if (a?.dnp && legLv && legLv.state !== 'pre') return false;
    return true;
  });
  const voidCount = bet.legs.length - liveLegs.length;

  if (bet.status === 'pending' && anyLiveIn) {
    if (!liveLegs.length) return 'ALL VOID';
    const hit = liveLegs.filter((l) => {
      const a = boxForLeg(l)?.m[l.pid];
      return a && !a.dnp && a[l.stat] >= l.line;
    }).length;
    if (hit === liveLegs.length) {
      return voidCount ? `ALL HIT (${voidCount} VOID)` : 'ALL HIT';
    }
    return voidCount ? `LIVE ${hit}/${liveLegs.length} (${voidCount} VOID)` : `LIVE ${hit}/${bet.legs.length}`;
  }
  if (bet.status === 'won') {
    return voidCount ? `WON (${voidCount} VOID)` : 'WON';
  }
  return bet.status.toUpperCase();
};

const BetCard: React.FC<BetCardProps> = ({
  bet,
  index,
  lv,
  liveBoxes,
  photosOn,
  isDark,
  highlighted = false,
  prefersReduced,
  onMarkStatus,
  onToggleLegVoid,
  onEditBet,
  onDeleteBet,
  onShareBet,
}) => {
  const prevStatusRef = useRef(bet.status);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [pulseKey, setPulseKey] = useState(0);

  useEffect(() => {
    if (highlighted && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'center' });
    }
  }, [highlighted, prefersReduced]);

  useEffect(() => {
    if (prevStatusRef.current !== bet.status) {
      prevStatusRef.current = bet.status;
      if (!prefersReduced) {
        setPulseKey((k) => k + 1);
      }
    }
  }, [bet.status, prefersReduced]);

  const liveLegs = useMemo(() => bet.legs.filter((l) => l.res !== 'void'), [bet.legs]);
  const hasVoidLegs = liveLegs.length < bet.legs.length;
  const voidCount = bet.legs.length - liveLegs.length;
  const distinctLegGames = useMemo(
    () => new Set(bet.legs.map((l) => l.game).filter((g): g is string => Boolean(g))).size,
    [bet.legs]
  );
  const isCrossGame = distinctLegGames > 1;

  const tag = getBetTag(bet, lv, liveBoxes);
  const legBoxes = bet.legs.map((l) => (l.eid && liveBoxes[l.eid]) || lv).filter((b): b is BoxScoreResult => Boolean(b));
  const liveBoxesIn = legBoxes.filter((b) => b.state === 'in');
  const gameSubtitle = isCrossGame
    ? liveBoxesIn.length > 0
      ? `🔴 ${liveBoxesIn.length} game${liveBoxesIn.length > 1 ? 's' : ''} live · ${fmtAuDateTime(bet.start)}`
      : `${distinctLegGames} games · ${fmtAuDateTime(bet.start)}`
    : lv && lv.state === 'in'
      ? `🔴 ${lv.detail} · ${lv.score}`
      : lv && lv.state === 'post' && bet.status === 'pending'
        ? `Final · ${lv.score}`
        : fmtAuDateTime(bet.start);

  const renderLeg = (l: SavedLeg, idx: number) => {
    const legLv = (l.eid && liveBoxes[l.eid]) || lv;
    const a = legLv?.m[l.pid];
    const isDnp = Boolean(a?.dnp && legLv && legLv.state !== 'pre');
    const isVoid = l.res === 'void' || isDnp;
    let ic = '⏳';
    let tx = '';
    let pctBar: number | null = null;

    if (l.res === true) {
      ic = '✅';
      tx = l.act != null ? ` · got ${l.act}` : '';
    } else if (l.res === false) {
      ic = '❌';
      tx = l.act != null ? ` · got ${l.act}` : '';
    } else if (isVoid) {
      ic = '⚪';
      tx = ' · Scratched / Out (Void)';
    } else if (a && !a.dnp && legLv && legLv.state !== 'pre') {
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
      <div key={`${l.eid || ''}-${l.pid}-${l.stat}-${idx}`} className="mt-2.5">
        <div className="flex items-center justify-between gap-2">
          <div
            className={`flex items-center gap-2 text-sm flex-wrap transition-colors duration-200 ${
              l.res === false
                ? 'text-rose-600 dark:text-rose-400 font-medium'
                : isVoid
                  ? 'text-slate-500 dark:text-slate-400'
                  : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            <span>{ic}</span>
            <PlayerPhoto pid={l.pid} name={l.name} size={22} enabled={photosOn} />
            <span className={isVoid ? 'line-through text-slate-500 dark:text-slate-400' : 'font-medium'}>
              {l.name} {l.stat} {l.line}+
            </span>
            {isCrossGame && l.game && (
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {l.game}
              </span>
            )}
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
              ${(+l.odds).toFixed(2)}
              {tx}
            </span>
          </div>
          {onToggleLegVoid && (
            <button
              type="button"
              onClick={() => onToggleLegVoid(bet.id, l.pid)}
              title={l.res === 'void' ? 'Restore leg to active' : 'Mark player as pulled out / DNP (Void)'}
              className={`text-[11px] px-2 py-0.5 rounded-lg border font-semibold transition-colors shrink-0 ${
                l.res === 'void'
                  ? 'bg-slate-200 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  : 'bg-transparent border-slate-200 dark:border-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {l.res === 'void' ? 'Unvoid' : 'Scratch / Out'}
            </button>
          )}
        </div>
        {pctBar !== null && !isVoid && (
          <div className="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden mt-1.5">
            <div
              className="h-full bg-[#ff5a1f] rounded-full transition-all duration-500 ease-out"
              style={{ width: `${pctBar}%` }}
            />
          </div>
        )}
        {l.res === false && l.missReason && (
          <div className="mt-1 pl-7 text-xs text-slate-500 dark:text-slate-400">
            {formatMissReviewLine(l)}
          </div>
        )}
      </div>
    );
  };

  const borderTone =
    bet.status === 'won'
      ? 'border-emerald-500/40 dark:border-emerald-500/35'
      : bet.status === 'lost'
        ? 'border-rose-500/40 dark:border-rose-500/35'
        : bet.status === 'void'
          ? 'border-slate-300 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-900/20'
          : 'border-slate-200 dark:border-slate-800';

  const pulseRingTone =
    bet.status === 'won'
      ? 'ring-emerald-500/35'
      : bet.status === 'lost'
        ? 'ring-rose-500/35'
        : bet.status === 'void'
          ? 'ring-slate-400/35'
          : 'ring-[#ff5a1f]/35';

  return (
    <motion.div
      ref={cardRef}
      layout={prefersReduced ? false : 'position'}
      initial={prefersReduced ? false : { opacity: 0, y: 12, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={prefersReduced ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.96 }}
      transition={
        prefersReduced
          ? { duration: 0.01 }
          : {
              opacity: { duration: 0.22, delay: Math.min(index, 8) * 0.025 },
              y: { duration: 0.26, delay: Math.min(index, 8) * 0.025, ease: [0.22, 1, 0.36, 1] },
              scale: { duration: 0.24, delay: Math.min(index, 8) * 0.025, ease: [0.22, 1, 0.36, 1] },
              layout: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
            }
      }
      className={`relative rounded-2xl bg-white dark:bg-[#141922] border ${borderTone} ${
        highlighted ? 'ring-2 ring-[#ff5a1f] ring-offset-2 ring-offset-[#f4f5f8] dark:ring-offset-[#0b0e14]' : ''
      } p-4 transition-colors duration-300`}
    >
      {pulseKey > 0 && !prefersReduced && (
        <motion.div
          key={pulseKey}
          initial={{ opacity: 0.75, scale: 0.99 }}
          animate={{ opacity: 0, scale: 1.02 }}
          transition={{ duration: 0.55, ease: 'easeOut' }}
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 rounded-2xl ring-2 ${pulseRingTone}`}
        />
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="font-bold text-slate-900 dark:text-white">
          <MatchupLabel name={bet.game} size={18} isDark={isDark} />
        </div>

        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={tag}
            initial={prefersReduced ? false : { opacity: 0, scale: 0.86, y: -2 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.86, y: 2 }}
            transition={{ duration: prefersReduced ? 0.01 : 0.16, ease: [0.22, 1, 0.36, 1] }}
            className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md whitespace-nowrap transition-colors duration-200 ${
              bet.status === 'won' || tag.startsWith('ALL HIT')
                ? 'bg-emerald-600 text-white'
                : bet.status === 'lost'
                  ? 'bg-rose-600 text-white'
                  : bet.status === 'void' || tag.startsWith('VOID')
                    ? 'bg-slate-600 text-white dark:bg-slate-700'
                    : 'bg-[#ff5a1f]/12 text-[#ff5a1f]'
            }`}
          >
            {tag}
          </motion.span>
        </AnimatePresence>
      </div>

      {gameSubtitle && <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{gameSubtitle}</div>}

      <div>{bet.legs.map((l, idx) => renderLeg(l, idx))}</div>

      {hasVoidLegs && (
        <div className="mt-3 rounded-xl bg-slate-100 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/80 px-3 py-2 text-xs text-slate-700 dark:text-slate-300 flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 font-medium">
            <span className="w-2 h-2 rounded-full bg-amber-500" />
            <span>
              {voidCount} player{voidCount > 1 ? 's' : ''} pulled out / void (Sportsbet rule)
            </span>
          </div>
          <span className="font-bold font-mono-num text-slate-900 dark:text-white">
            {liveLegs.length === 0 ? 'Full Refund (Not a loss)' : `Adjusted Odds: $${(+bet.odds).toFixed(2)}`}
          </span>
        </div>
      )}

      <div className="text-xs text-slate-500 dark:text-slate-400 mt-3 font-mono-num flex items-center justify-between">
        <span>${bet.stake.toFixed(2)} stake at ${(+bet.odds).toFixed(2)}</span>
        {bet.status === 'void' && (
          <span className="text-slate-600 dark:text-slate-400 font-semibold">Stake refunded (Not a loss)</span>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5 mt-3">
        <button
          onClick={() => onMarkStatus(bet.id, 'won')}
          aria-pressed={bet.status === 'won'}
          className={`min-h-[36px] px-3 rounded-xl border text-xs font-semibold transition-all active:scale-95 ${
            bet.status === 'won'
              ? 'border-emerald-600/50 bg-emerald-600/12 text-emerald-700 dark:text-emerald-300'
              : 'border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200'
          }`}
        >
          Won
        </button>
        <button
          onClick={() => onMarkStatus(bet.id, 'lost')}
          aria-pressed={bet.status === 'lost'}
          className={`min-h-[36px] px-3 rounded-xl border text-xs font-semibold transition-all active:scale-95 ${
            bet.status === 'lost'
              ? 'border-rose-600/50 bg-rose-600/12 text-rose-700 dark:text-rose-300'
              : 'border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200'
          }`}
        >
          Lost
        </button>
        <button
          onClick={() => onMarkStatus(bet.id, 'void')}
          aria-pressed={bet.status === 'void'}
          className={`min-h-[36px] px-3 rounded-xl border text-xs font-semibold transition-all active:scale-95 ${
            bet.status === 'void'
              ? 'border-slate-500/50 bg-slate-500/20 text-slate-900 dark:text-slate-100 font-bold'
              : 'border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200'
          }`}
        >
          Void
        </button>
        <button
          onClick={() => onMarkStatus(bet.id, 'pending')}
          aria-pressed={bet.status === 'pending'}
          className={`min-h-[36px] px-3 rounded-xl border text-xs font-semibold transition-all active:scale-95 ${
            bet.status === 'pending'
              ? 'border-[#ff5a1f]/45 bg-[#ff5a1f]/10 text-[#ff5a1f]'
              : 'border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200'
          }`}
        >
          Pending
        </button>
        <button
          onClick={() => onShareBet(slipFromSavedBet(bet, lv, liveBoxes))}
          className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5 transition-transform active:scale-95"
        >
          <Share2 className="w-3.5 h-3.5 text-[#ff5a1f]" />
          <span>Share</span>
        </button>
        <button
          onClick={() => onEditBet(bet)}
          className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 transition-transform active:scale-95"
        >
          Edit
        </button>
        <button
          onClick={() => onDeleteBet(bet)}
          className="min-h-[36px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-rose-600 dark:text-rose-400 transition-transform active:scale-95"
        >
          Delete
        </button>
      </div>
    </motion.div>
  );
};

export const BetsScreen: React.FC<BetsScreenProps> = ({
  bets,
  liveBoxes,
  settling,
  photosOn,
  isDark,
  highlightedBetId,
  onSettle,
  onMarkStatus,
  onToggleLegVoid,
  onEditBet,
  onDeleteBet,
  onShareBet,
}) => {
  const prefersReduced = Boolean(useReducedMotion());
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [customDate, setCustomDate] = useState('');

  useEffect(() => {
    if (!highlightedBetId) return;
    if (bets.some((b) => b.id === highlightedBetId)) {
      setSearch('');
      setStatusFilter('all');
      setDatePreset('all');
      setCustomDate('');
    }
  }, [bets, highlightedBetId]);

  const { won, lost, voidCount, settledCount, staked, pl, roi, pend } = useMemo(() => {
    const w = bets.filter((x) => x.status === 'won');
    const l = bets.filter((x) => x.status === 'lost');
    const v = bets.filter((x) => x.status === 'void');
    const st = [...w, ...l];
    const stk = st.reduce((a, x) => a + x.stake, 0);
    const p = st.reduce((a, x) => a + plOf(x), 0);
    return {
      won: w.length,
      lost: l.length,
      voidCount: v.length,
      settledCount: st.length,
      staked: stk,
      pl: p,
      roi: stk ? (p / stk) * 100 : 0,
      pend: bets.filter((x) => x.status === 'pending').length,
    };
  }, [bets]);

  const todayAu = auDay(new Date());
  const sevenDaysAgo = addDays(todayAu, -6);

  const filteredBets = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = bets.filter((x) => {
      if (statusFilter !== 'all' && x.status !== statusFilter) return false;

      if (datePreset !== 'all') {
        const d = betDay(x.start, x.id);
        if (datePreset === 'today' && d !== todayAu) return false;
        if (datePreset === '7d' && (d < sevenDaysAgo || d > todayAu)) return false;
        if (datePreset === 'custom' && customDate && d !== customDate) return false;
      }

      if (q) {
        const gameMatch = x.game.toLowerCase().includes(q);
        const legMatch = x.legs.some(
          (l) =>
            l.name.toLowerCase().includes(q) ||
            l.stat.toLowerCase().includes(q) ||
            (l.game || '').toLowerCase().includes(q) ||
            `${l.stat} ${l.line}+`.toLowerCase().includes(q)
        );
        if (!gameMatch && !legMatch) return false;
      }

      return true;
    });

    return list.sort((a, b) => {
      const aPending = a.status === 'pending';
      const bPending = b.status === 'pending';
      if (aPending && !bPending) return -1;
      if (!aPending && bPending) return 1;

      const aTime = a.start ? new Date(a.start).getTime() : a.id;
      const bTime = b.start ? new Date(b.start).getTime() : b.id;
      if (aPending && bPending) {
        return aTime - bTime;
      }
      return bTime - aTime;
    });
  }, [bets, search, statusFilter, datePreset, customDate, todayAu, sevenDaysAgo]);

  const hasActiveFilter =
    search.trim().length > 0 || statusFilter !== 'all' || (datePreset !== 'all' && (datePreset !== 'custom' || Boolean(customDate)));

  const clearFilters = () => {
    setSearch('');
    setStatusFilter('all');
    setDatePreset('all');
    setCustomDate('');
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
            {won} won · {lost} lost{voidCount ? ` · ${voidCount} void` : ''}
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

      {bets.length > 0 && (
        <div className="space-y-2.5 pt-0.5">
          {/* Search Input */}
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search player, team, or stat…"
              aria-label="Search bets"
              className="w-full h-11 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] pl-10 pr-10 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-2 focus:outline-[#ff5a1f]"
            />
            {search && (
              <button
                onClick={() => setSearch('')}
                className="min-w-[36px] min-h-[36px] absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                aria-label="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Status & Date Filter Row */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="flex gap-1.5 overflow-x-auto no-scrollbar py-0.5">
              {(
                [
                  { id: 'all', label: `All (${bets.length})` },
                  { id: 'pending', label: `Pending (${pend})` },
                  { id: 'won', label: `Won (${won})` },
                  { id: 'lost', label: `Lost (${lost})` },
                  { id: 'void', label: `Void (${voidCount})` },
                ] as const
              ).map(({ id, label }) => (
                <button
                  key={id}
                  onClick={() => setStatusFilter(id)}
                  className={`min-h-[38px] px-3.5 rounded-xl border text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    statusFilter === id
                      ? 'bg-[#ff5a1f] border-[#ff5a1f] text-white'
                      : 'bg-white dark:bg-[#141922] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
              {(
                [
                  { id: 'all', label: 'Any date' },
                  { id: 'today', label: 'Today' },
                  { id: '7d', label: 'Last 7d' },
                ] as const
              ).map(({ id, label }) => (
                <button
                  key={id}
                  onClick={() => {
                    setDatePreset(id);
                    setCustomDate('');
                  }}
                  className={`min-h-[38px] px-3 rounded-xl border text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    datePreset === id
                      ? 'bg-slate-900 dark:bg-white border-slate-900 dark:border-white text-white dark:text-slate-900'
                      : 'bg-white dark:bg-[#141922] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {label}
                </button>
              ))}

              <label
                className={`relative min-h-[38px] px-2.5 rounded-xl border inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  datePreset === 'custom' && customDate
                    ? 'bg-slate-900 dark:bg-white border-slate-900 dark:border-white text-white dark:text-slate-900'
                    : 'bg-white dark:bg-[#141922] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                <Calendar className="w-3.5 h-3.5 shrink-0" />
                <input
                  type="date"
                  value={customDate}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCustomDate(val);
                    setDatePreset(val ? 'custom' : 'all');
                  }}
                  aria-label="Filter by specific date"
                  className="bg-transparent text-xs font-medium outline-none w-[112px] cursor-pointer"
                />
              </label>
            </div>
          </div>

          {hasActiveFilter && (
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 px-1">
              <span>
                Showing {filteredBets.length} of {bets.length} bets
              </span>
              <button onClick={clearFilters} className="font-semibold text-[#ff5a1f] hover:underline">
                Reset filters
              </button>
            </div>
          )}
        </div>
      )}

      {!bets.length ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
          No saved bets yet. Build a slip and tap Save this bet.
        </div>
      ) : !filteredBets.length ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 flex items-center justify-between gap-3">
          <span className="text-sm text-slate-500 dark:text-slate-400">No bets match your search or filters.</span>
          <button
            onClick={clearFilters}
            className="min-h-[38px] px-3.5 rounded-xl bg-[#ff5a1f] text-white text-xs font-bold whitespace-nowrap shrink-0"
          >
            Clear filters
          </button>
        </div>
      ) : (
        <div className="relative grid grid-cols-1 md:grid-cols-2 gap-3">
          <AnimatePresence mode="popLayout">
            {filteredBets.map((x, index) => (
              <BetCard
                key={x.id}
                bet={x}
                index={index}
                lv={x.eid ? liveBoxes[x.eid] : undefined}
                liveBoxes={liveBoxes}
                photosOn={photosOn}
                isDark={isDark}
                highlighted={Boolean(highlightedBetId && x.id === highlightedBetId)}
                prefersReduced={prefersReduced}
                onMarkStatus={onMarkStatus}
                onToggleLegVoid={onToggleLegVoid}
                onEditBet={onEditBet}
                onDeleteBet={onDeleteBet}
                onShareBet={onShareBet}
              />
            ))}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
};
