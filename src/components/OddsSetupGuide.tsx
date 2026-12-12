import React, { useState } from 'react';
import { Check, Copy, ExternalLink, KeyRound, X } from 'lucide-react';

interface OddsSetupGuideProps {
  userEmail?: string | null;
  keyScope?: 'personal' | 'shared' | 'none';
  compact?: boolean;
}

export const OddsSetupGuide: React.FC<OddsSetupGuideProps> = ({
  userEmail,
  keyScope = 'none',
  compact = false,
}) => {
  const [copiedEmail, setCopiedEmail] = useState(false);

  const handleCopyEmail = async () => {
    if (!userEmail) return;
    try {
      await navigator.clipboard.writeText(userEmail);
      setCopiedEmail(true);
      window.setTimeout(() => setCopiedEmail(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className={compact ? 'space-y-2.5 text-xs text-slate-600 dark:text-slate-300' : 'space-y-3 text-sm text-slate-600 dark:text-slate-300'}>
      <p className="leading-relaxed">
        Live Sportsbet &amp; AU player props come from <strong>The Odds API</strong> (free tier:{' '}
        <strong>500 credits/month</strong>). Giving each person their own key keeps your 500 monthly credits separate
        while still sharing the 10-minute server cache.
      </p>

      <ol className="list-decimal pl-5 space-y-1.5 leading-relaxed">
        <li>
          Sign up for a free key on The Odds API (no card required — 500 credits/month).
        </li>
        <li>
          Open the confirmation email from The Odds API and copy your API key.
        </li>
        <li>
          {keyScope === 'personal' ? (
            <span>
              Your personal key is active on the server. Keep your key private and never paste it into browser code or shared chats.
            </span>
          ) : (
            <span>
              API keys are kept strictly server-side (never entered in the browser). Add{' '}
              <code className="font-mono-num text-[11px]">ODDS_API_KEY</code> (shared) or{' '}
              <code className="font-mono-num text-[11px]">ODDS_API_KEYS</code> (per-email mapping) in{' '}
              <strong>Google AI Studio Secrets</strong> for preview or{' '}
              <strong>Cloudflare Worker Secrets</strong> (<code className="font-mono-num text-[11px]">wrangler secret put</code>)
              for deployment—or{' '}
              {keyScope === 'shared'
                ? 'use the shared server key / type Sportsbet odds by hand.'
                : 'type Sportsbet odds by hand on any leg.'}
            </span>
          )}
        </li>
      </ol>

      {userEmail && (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2">
          <div className="min-w-0">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Your sign-in email</div>
            <div className="text-xs font-mono-num font-semibold text-slate-900 dark:text-white truncate">
              {userEmail}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyEmail()}
            className="shrink-0 min-h-[32px] px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141922] text-xs font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1 hover:border-[#ff5a1f]"
          >
            {copiedEmail ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-500" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      )}

      <div className="flex flex-wrap gap-2 pt-0.5">
        <a
          href="https://the-odds-api.com/#get-access"
          target="_blank"
          rel="noopener noreferrer"
          className="min-h-[38px] px-3.5 rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-sm shadow-[#ff5a1f]/20 hover:opacity-95"
        >
          <span>Get free API key</span>
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
        <a
          href="https://the-odds-api.com/liveapi/guides/v4/"
          target="_blank"
          rel="noopener noreferrer"
          className="min-h-[38px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5 hover:border-[#ff5a1f]"
        >
          <span>How credits work (v4 guide)</span>
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>
    </div>
  );
};

interface FirstLoginOddsModalProps {
  open: boolean;
  userEmail?: string | null;
  keyScope?: 'personal' | 'shared' | 'none';
  onDismiss: () => void;
  onOpenSettings: () => void;
}

export const FirstLoginOddsModal: React.FC<FirstLoginOddsModalProps> = ({
  open,
  userEmail,
  keyScope = 'none',
  onDismiss,
  onOpenSettings,
}) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="odds-setup-title"
    >
      <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 pb-safe shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-[#ff5a1f]/12 text-[#ff5a1f] flex items-center justify-center shrink-0">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h2 id="odds-setup-title" className="text-base font-extrabold text-slate-900 dark:text-white">
                Set up your Odds API key
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Get your own free 500 credits/month for live prices
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Close setup prompt"
            className="min-w-[36px] min-h-[36px] rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-500 hover:text-slate-900 dark:hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <OddsSetupGuide userEmail={userEmail} keyScope={keyScope} />

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex-1 min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-semibold text-slate-800 dark:text-slate-200"
          >
            View in Settings
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="flex-1 min-h-[44px] rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-bold"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
