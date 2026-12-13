import { BoxScoreResult, MultiSlip, SavedBet } from '../types';
import { fmtAuDateTime } from './dates';
import { marginOf } from './analytics';

export interface ShareableSlipLeg {
  name: string;
  stat: string;
  line: number;
  odds: number;
  game?: string;
  margin?: number;
  res?: boolean | 'void' | null;
  act?: number | null;
}

export interface ShareableSlip {
  title: string;
  subtitle?: string;
  status?: 'won' | 'lost' | 'pending' | 'void' | 'open';
  statusLabel?: string;
  combinedOdds: number;
  stake?: number;
  legs: ShareableSlipLeg[];
  filenameSlug: string;
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'multi-slip'
  );
}

export function slipFromMulti(
  m: MultiSlip,
  opts: {
    gameName?: string;
    gameStart?: string;
    stake?: number;
    actualOdds?: number;
    confidenceTier?: string;
    label?: string;
  }
): ShareableSlip {
  const combinedOdds = opts.actualOdds && opts.actualOdds > 0 ? opts.actualOdds : m.total;
  const title = opts.gameName?.trim() || opts.label || 'Multi Slip';
  const datePart = opts.gameStart ? fmtAuDateTime(opts.gameStart) : '';
  const confPart = opts.confidenceTier ? `${opts.confidenceTier} confidence` : '';
  const subtitle = [datePart, `${m.legs.length} legs`, confPart].filter(Boolean).join(' · ');

  return {
    title,
    subtitle,
    status: 'open',
    statusLabel: m.manual ? 'CUSTOM SLIP' : 'MULTI SLIP',
    combinedOdds,
    stake: opts.stake && opts.stake > 0 ? opts.stake : undefined,
    legs: m.legs.map((c) => ({
      name: c.name,
      stat: c.stat,
      line: c.sel,
      odds: c.odds ?? 0,
      game: c.game,
      margin: marginOf(c),
    })),
    filenameSlug: slugify(`${title}-${m.legs.length}legs`),
  };
}

export function slipFromSavedBet(
  bet: SavedBet,
  lv?: BoxScoreResult,
  liveBoxes?: Record<string, BoxScoreResult>
): ShareableSlip {
  const dateLabel = fmtAuDateTime(bet.start);
  const subtitle = [dateLabel, `${bet.legs.length} legs`].filter(Boolean).join(' · ');

  const boxForLeg = (l: SavedBet['legs'][number]) => (l.eid && liveBoxes?.[l.eid]) || lv;
  const anyLiveIn = bet.legs.some((l) => boxForLeg(l)?.state === 'in');

  let statusLabel = bet.status.toUpperCase();
  if (bet.status === 'void') {
    statusLabel = 'VOID (REFUND)';
  } else if (bet.status === 'pending' && anyLiveIn) {
    const liveLegs = bet.legs.filter((l) => {
      if (l.res === 'void') return false;
      const legLv = boxForLeg(l);
      const a = legLv?.m[l.pid];
      if (a?.dnp && legLv && legLv.state !== 'pre') return false;
      return true;
    });
    const voidCount = bet.legs.length - liveLegs.length;
    const hit = liveLegs.filter((l) => {
      const legLv = boxForLeg(l);
      const a = legLv?.m[l.pid];
      return a && !a.dnp && a[l.stat] >= l.line;
    }).length;
    if (liveLegs.length === 0) {
      statusLabel = 'ALL VOID';
    } else if (hit === liveLegs.length) {
      statusLabel = voidCount ? `ALL HIT (${voidCount} VOID)` : 'ALL HIT';
    } else {
      statusLabel = voidCount ? `LIVE ${hit}/${liveLegs.length} (${voidCount} VOID)` : `LIVE ${hit}/${bet.legs.length}`;
    }
  } else if (bet.status === 'won') {
    const voidCount = bet.legs.filter((l) => l.res === 'void').length;
    if (voidCount) statusLabel = `WON (${voidCount} VOID)`;
  }

  return {
    title: bet.game || 'Multi Slip',
    subtitle,
    status: bet.status,
    statusLabel,
    combinedOdds: Number(bet.odds) || 0,
    stake: bet.stake > 0 ? bet.stake : undefined,
    legs: bet.legs.map((l) => {
      const legLv = boxForLeg(l);
      const liveStat = legLv?.m[l.pid];
      let act = l.act;
      let res = l.res;
      if (res == null && liveStat && legLv && legLv.state !== 'pre') {
        if (liveStat.dnp) {
          res = 'void';
        } else {
          act = liveStat[l.stat];
          if (act >= l.line) res = true;
        }
      }
      return {
        name: l.name,
        stat: l.stat,
        line: l.line,
        odds: Number(l.odds) || 0,
        game: l.game,
        res,
        act,
      };
    }),
    filenameSlug: slugify(`${bet.game || 'bet'}-${bet.id}`),
  };
}

export function formatSlipText(slip: ShareableSlip): string {
  const lines: string[] = [];
  const tag = slip.statusLabel && slip.statusLabel !== 'MULTI SLIP' ? ` [${slip.statusLabel}]` : '';
  const multiGame = new Set(slip.legs.map((l) => l.game).filter(Boolean)).size > 1;
  lines.push(`🏀 ${slip.title} (${slip.legs.length}-leg multi)${tag}`);
  if (slip.subtitle) lines.push(slip.subtitle);
  lines.push('');

  slip.legs.forEach((l) => {
    const prefix =
      l.res === true ? '✅' : l.res === false ? '❌' : l.res === 'void' ? '⚪' : '•';
    const oddsStr = l.odds > 0 ? ` ($${l.odds.toFixed(2)})` : '';
    const gameStr = multiGame && l.game ? ` [${l.game}]` : '';
    const actStr = l.act != null ? ` · got ${l.act}` : l.res === 'void' ? ' · DNP (Void)' : '';
    lines.push(`${prefix} ${l.name} — ${l.stat} ${l.line}+${gameStr}${oddsStr}${actStr}`);
  });

  lines.push('');
  lines.push(`Combined Odds: $${slip.combinedOdds.toFixed(2)}`);

  if (slip.stake && slip.stake > 0) {
    const payout = slip.stake * slip.combinedOdds;
    if (slip.status === 'won') {
      lines.push(`Stake: $${slip.stake.toFixed(2)} → Won $${payout.toFixed(2)}`);
    } else if (slip.status === 'lost') {
      lines.push(`Stake: $${slip.stake.toFixed(2)} (Settled Lost)`);
    } else if (slip.status === 'void') {
      lines.push(`Stake: $${slip.stake.toFixed(2)} (Refunded · Void)`);
    } else {
      lines.push(`Stake: $${slip.stake.toFixed(2)} → Est. Return $${payout.toFixed(2)}`);
    }
  }

  return lines.join('\n');
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

export async function renderSlipCardPng(slip: ShareableSlip, dark = true): Promise<Blob> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }

  const width = 760;
  const padX = 36;
  const headerH = 128;
  const rowH = 68;
  const legsBlockH = Math.max(slip.legs.length, 1) * rowH;
  const dividerH = 38;
  const footerH = slip.stake && slip.stake > 0 ? 132 : 112;
  const height = headerH + legsBlockH + dividerH + footerH;
  const dpr = 2;

  const canvas = document.createElement('canvas');
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.scale(dpr, dpr);

  const palette = dark
    ? {
        bg: '#0b0e14',
        card: '#141922',
        rowAlt: '#181f2b',
        border: '#242c3a',
        divider: '#2c3545',
        text: '#f8fafc',
        muted: '#94a3b8',
        subtle: '#64748b',
        accent: '#ff5a1f',
        accentSoft: 'rgba(255, 90, 31, 0.16)',
        green: '#10b981',
        greenSoft: 'rgba(16, 185, 129, 0.16)',
        red: '#f43f5e',
        redSoft: 'rgba(244, 63, 94, 0.16)',
      }
    : {
        bg: '#f1f3f7',
        card: '#ffffff',
        rowAlt: '#f8fafc',
        border: '#e2e8f0',
        divider: '#cbd5e1',
        text: '#0f172a',
        muted: '#475569',
        subtle: '#64748b',
        accent: '#ff5a1f',
        accentSoft: 'rgba(255, 90, 31, 0.12)',
        green: '#059669',
        greenSoft: 'rgba(5, 150, 105, 0.12)',
        red: '#e11d48',
        redSoft: 'rgba(225, 29, 72, 0.12)',
      };

  const sans = '"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const mono = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

  const cardPad = 14;
  const cardX = cardPad;
  const cardY = cardPad;
  const cardW = width - cardPad * 2;
  const cardH = height - cardPad * 2;

  roundRectPath(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.fillStyle = palette.card;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = palette.border;
  ctx.stroke();

  ctx.save();
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.clip();
  const grad = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY);
  grad.addColorStop(0, '#ff5a1f');
  grad.addColorStop(1, '#ff8a3d');
  ctx.fillStyle = grad;
  ctx.fillRect(cardX, cardY, cardW, 7);
  ctx.restore();

  const contentLeft = cardX + padX;
  const contentRight = cardX + cardW - padX;
  const contentW = contentRight - contentLeft;

  ctx.font = `700 12px ${sans}`;
  ctx.fillStyle = palette.accent;
  ctx.textBaseline = 'middle';
  ctx.fillText('LEG PICKER · NBA MULTI', contentLeft, cardY + 34);

  const badgeText = slip.statusLabel || 'MULTI SLIP';
  ctx.font = `800 12px ${sans}`;
  const badgeW = ctx.measureText(badgeText).width + 24;
  const badgeH = 26;
  const badgeX = contentRight - badgeW;
  const badgeY = cardY + 21;
  roundRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 8);
  if (slip.status === 'won' || badgeText.startsWith('ALL HIT') || badgeText.startsWith('WON')) {
    ctx.fillStyle = palette.greenSoft;
    ctx.fill();
    ctx.fillStyle = palette.green;
  } else if (slip.status === 'lost') {
    ctx.fillStyle = palette.redSoft;
    ctx.fill();
    ctx.fillStyle = palette.red;
  } else if (slip.status === 'void' || badgeText.startsWith('VOID')) {
    ctx.fillStyle = palette.border;
    ctx.fill();
    ctx.fillStyle = palette.muted;
  } else {
    ctx.fillStyle = palette.accentSoft;
    ctx.fill();
    ctx.fillStyle = palette.accent;
  }
  ctx.textAlign = 'center';
  ctx.fillText(badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2 + 0.5);
  ctx.textAlign = 'left';

  ctx.font = `800 28px ${sans}`;
  ctx.fillStyle = palette.text;
  ctx.fillText(truncateText(ctx, slip.title, contentW), contentLeft, cardY + 72);

  if (slip.subtitle) {
    ctx.font = `500 14px ${sans}`;
    ctx.fillStyle = palette.muted;
    ctx.fillText(truncateText(ctx, slip.subtitle, contentW), contentLeft, cardY + 102);
  }

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(contentLeft, headerH);
  ctx.lineTo(contentRight, headerH);
  ctx.stroke();

  const multiGame = new Set(slip.legs.map((l) => l.game).filter(Boolean)).size > 1;
  slip.legs.forEach((leg, i) => {
    const rowY = headerH + i * rowH;

    if (i % 2 === 1) {
      roundRectPath(ctx, contentLeft - 10, rowY + 4, contentW + 20, rowH - 8, 12);
      ctx.fillStyle = palette.rowAlt;
      ctx.fill();
    }

    const dotX = contentLeft + 13;
    const dotY = rowY + rowH / 2;
    ctx.beginPath();
    ctx.arc(dotX, dotY, 13, 0, Math.PI * 2);

    if (leg.res === true) {
      ctx.fillStyle = palette.greenSoft;
      ctx.fill();
      ctx.fillStyle = palette.green;
      ctx.font = `800 13px ${sans}`;
      ctx.textAlign = 'center';
      ctx.fillText('✓', dotX, dotY + 0.5);
    } else if (leg.res === false) {
      ctx.fillStyle = palette.redSoft;
      ctx.fill();
      ctx.fillStyle = palette.red;
      ctx.font = `800 13px ${sans}`;
      ctx.textAlign = 'center';
      ctx.fillText('✕', dotX, dotY + 0.5);
    } else if (leg.res === 'void') {
      ctx.fillStyle = palette.border;
      ctx.fill();
      ctx.fillStyle = palette.muted;
      ctx.font = `700 12px ${sans}`;
      ctx.textAlign = 'center';
      ctx.fillText('—', dotX, dotY + 0.5);
    } else {
      ctx.fillStyle = palette.accentSoft;
      ctx.fill();
      ctx.fillStyle = palette.accent;
      ctx.font = `800 12px ${mono}`;
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), dotX, dotY + 0.5);
    }
    ctx.textAlign = 'left';

    const oddsLabel = leg.odds > 0 ? `$${leg.odds.toFixed(2)}` : '—';
    ctx.font = `700 17px ${mono}`;
    ctx.fillStyle = palette.text;
    ctx.textAlign = 'right';
    ctx.fillText(oddsLabel, contentRight, rowY + 26);

    const subRight =
      leg.act != null
        ? `got ${leg.act}`
        : leg.res === 'void'
          ? 'DNP'
          : leg.margin != null
            ? `${leg.margin.toFixed(2)}x`
            : '';
    if (subRight) {
      ctx.font = `600 12px ${mono}`;
      ctx.fillStyle =
        leg.res === true
          ? palette.green
          : leg.res === false
            ? palette.red
            : leg.margin != null
              ? palette.accent
              : palette.muted;
      ctx.fillText(subRight, contentRight, rowY + 47);
    }
    ctx.textAlign = 'left';

    const textX = contentLeft + 38;
    const maxNameW = contentW - 130;
    ctx.font = `700 17px ${sans}`;
    ctx.fillStyle = leg.res === false ? palette.red : palette.text;
    ctx.fillText(truncateText(ctx, leg.name, maxNameW), textX, rowY + 25);

    ctx.font = `600 14px ${mono}`;
    ctx.fillStyle = palette.muted;
    const subLeft = `${leg.stat} ${leg.line}+${multiGame && leg.game ? ` · ${leg.game}` : ''}`;
    ctx.fillText(truncateText(ctx, subLeft, maxNameW), textX, rowY + 47);
  });

  const divY = headerH + legsBlockH + dividerH / 2;
  ctx.save();
  ctx.setLineDash([7, 7]);
  ctx.strokeStyle = palette.divider;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cardX + 18, divY);
  ctx.lineTo(cardX + cardW - 18, divY);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = palette.bg;
  ctx.beginPath();
  ctx.arc(cardX, divY, 12, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cardX + cardW, divY, 12, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(cardX, divY, 12, -Math.PI / 2, Math.PI / 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cardX + cardW, divY, 12, Math.PI / 2, (Math.PI * 3) / 2);
  ctx.stroke();

  const footTop = headerH + legsBlockH + dividerH + 6;
  ctx.font = `600 12px ${sans}`;
  ctx.fillStyle = palette.muted;
  ctx.fillText('COMBINED ODDS', contentLeft, footTop + 12);

  ctx.font = `800 36px ${mono}`;
  ctx.fillStyle = slip.status === 'lost' ? palette.red : slip.status === 'void' ? palette.muted : palette.green;
  ctx.fillText(`$${slip.combinedOdds.toFixed(2)}`, contentLeft, footTop + 48);

  if (slip.stake && slip.stake > 0) {
    const payout = slip.stake * slip.combinedOdds;
    const returnLabel =
      slip.status === 'won'
        ? 'WON RETURN'
        : slip.status === 'lost'
          ? 'SETTLED'
          : slip.status === 'void'
            ? 'REFUNDED'
            : 'EST. RETURN';
    ctx.textAlign = 'right';
    ctx.font = `600 12px ${sans}`;
    ctx.fillStyle = palette.muted;
    ctx.fillText(`STAKE $${slip.stake.toFixed(2)} · ${returnLabel}`, contentRight, footTop + 12);

    ctx.font = `800 32px ${mono}`;
    ctx.fillStyle = slip.status === 'lost' ? palette.muted : palette.text;
    ctx.fillText(
      slip.status === 'lost' ? '$0.00' : slip.status === 'void' ? `$${slip.stake.toFixed(2)}` : `$${payout.toFixed(2)}`,
      contentRight,
      footTop + 48
    );
    ctx.textAlign = 'left';
  }

  ctx.font = `500 11px ${sans}`;
  ctx.fillStyle = palette.subtle;
  ctx.fillText(`${slip.legs.length} legs · Shared from Leg Picker`, contentLeft, cardY + cardH - 22);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Could not export image'));
    }, 'image/png');
  });
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function supportsImageClipboard(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof ClipboardItem !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function'
  );
}

export async function copyImageBlobToClipboard(blob: Blob): Promise<boolean> {
  if (!supportsImageClipboard()) return false;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return true;
  } catch {
    return false;
  }
}

export function downloadSlipPng(blob: Blob, filenameSlug: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filenameSlug}.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function supportsWebShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export async function shareSlipNative(
  slip: ShareableSlip,
  blob: Blob | null
): Promise<'shared' | 'aborted' | 'unsupported'> {
  if (!supportsWebShare()) return 'unsupported';
  const text = formatSlipText(slip);

  try {
    if (blob) {
      const file = new File([blob], `${slip.filenameSlug}.png`, { type: 'image/png' });
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `${slip.title} Multi Slip`,
          text,
          files: [file],
        });
        return 'shared';
      }
    }
    await navigator.share({
      title: `${slip.title} Multi Slip`,
      text,
    });
    return 'shared';
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return 'aborted';
    return 'unsupported';
  }
}
