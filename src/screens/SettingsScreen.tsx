import React, { useState } from 'react';
import { ChevronRight, Cloud, KeyRound, Loader2, Lock, LogIn, RefreshCw, ScanFace } from 'lucide-react';
import type { User } from 'firebase/auth';
import { ApiMetricsSnapshot, ThemeMode } from '../types';
import {
  clearPushDiagnostics,
  forceServiceWorkerUpdate,
  getFallbackSwDiagnostics,
  inspectClientPushDiagnostics,
  readPushDiagnostics,
  SW_DIAG_VERSION,
  testSwDiagnosticLogging,
  type ClientPushDiagnosticsInfo,
  type FallbackSwDiagnosticEntry,
  type PushDiagnosticEvent,
  type PushTestResultDisplay,
  type SwDiagnosticLogTestResult,
} from '../lib/push';
import { PWAInstallButton } from '../components/PWAInstallButton';
import { OddsSetupGuide } from '../components/OddsSetupGuide';

interface SettingsScreenProps {
  user: User | null;
  isAdmin: boolean;
  biometricAvailable: boolean;
  biometricLabel: string;
  biometricEnabled: boolean;
  biometricLockOnOpen: boolean;
  biometricBusy: boolean;
  oddsServerConfigured: boolean;
  apiMetrics: ApiMetricsSnapshot | null;
  learnOn: boolean;
  confSizeOn: boolean;
  maxLegs: number;
  alertsOn: boolean;
  notifyTargetReached: boolean;
  notifyAllLegsHit: boolean;
  notifyPlayerUnavailable: boolean;
  notifyBetWon: boolean;
  notifyBetLost: boolean;
  notifyBetVoid: boolean;
  notifyWeeklyReview: boolean;
  pushSubscribed: boolean;
  pushBusy: boolean;
  pushStatusLabel: string;
  pushServerConfigured: boolean;
  pushTestRemainingSec?: number;
  pushTestBusy?: boolean;
  pushTestResult?: PushTestResultDisplay | null;
  onDismissPushTestResult?: () => void;
  ntfySaved: boolean;
  notifStatus: string;
  photosOn: boolean;
  themeMode: ThemeMode;
  bankroll: number;
  stakePct: number;
  onOpenAuth: () => void;
  onToggleBiometric: () => void;
  onLockNow: () => void;
  onOpenHelp: () => void;
  onRefreshApiMetrics: () => void;
  onToggleLearn: () => void;
  onToggleConfSize: () => void;
  onChangeMaxLegs: (maxLegs: number) => void;
  onToggleAlerts: () => void;
  onToggleBackgroundPush: () => void;
  onToggleNotifyTargetReached: () => void;
  onToggleNotifyAllLegsHit: () => void;
  onToggleNotifyPlayerUnavailable: () => void;
  onToggleNotifyBetWon: () => void;
  onToggleNotifyBetLost: () => void;
  onToggleNotifyBetVoid: () => void;
  onToggleNotifyWeeklyReview: () => void;
  onTestBackgroundPush: () => void;
  onTestImmediatePush: () => void;
  onOpenNtfy: () => void;
  onAskNotify: () => void;
  onTestNotify: () => void;
  onTogglePhotos: () => void;
  onCycleTheme: () => void;
  onOpenBankroll: () => void;
  onOpenStakePct: () => void;
  onExportCsv: () => void;
  onExportShadowLog: () => void;
  onOpenResearch: () => void;
  onUpdateDailyBudget: (limit: number) => void;
  onSaveOddsKey: (apiKey: string) => Promise<void>;
  onRemoveOddsKey: () => Promise<void>;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  user,
  isAdmin,
  biometricAvailable,
  biometricLabel,
  biometricEnabled,
  biometricLockOnOpen,
  biometricBusy,
  oddsServerConfigured,
  apiMetrics,
  learnOn,
  confSizeOn,
  maxLegs,
  alertsOn,
  notifyTargetReached,
  notifyAllLegsHit,
  notifyPlayerUnavailable,
  notifyBetWon,
  notifyBetLost,
  notifyBetVoid,
  notifyWeeklyReview,
  pushSubscribed,
  pushBusy,
  pushStatusLabel,
  pushServerConfigured,
  pushTestRemainingSec = 0,
  pushTestBusy = false,
  pushTestResult = null,
  onDismissPushTestResult = () => {},
  ntfySaved,
  notifStatus,
  photosOn,
  themeMode,
  bankroll,
  stakePct,
  onOpenAuth,
  onToggleBiometric,
  onLockNow,
  onOpenHelp,
  onRefreshApiMetrics,
  onToggleLearn,
  onToggleConfSize,
  onChangeMaxLegs,
  onToggleAlerts,
  onToggleBackgroundPush,
  onToggleNotifyTargetReached,
  onToggleNotifyAllLegsHit,
  onToggleNotifyPlayerUnavailable,
  onToggleNotifyBetWon,
  onToggleNotifyBetLost,
  onToggleNotifyBetVoid,
  onToggleNotifyWeeklyReview,
  onTestBackgroundPush,
  onTestImmediatePush,
  onOpenNtfy,
  onAskNotify,
  onTestNotify,
  onTogglePhotos,
  onCycleTheme,
  onOpenBankroll,
  onOpenStakePct,
  onExportCsv,
  onExportShadowLog,
  onOpenResearch,
  onUpdateDailyBudget,
  onSaveOddsKey,
  onRemoveOddsKey,
}) => {
  const [keyInput, setKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState('');
  const [adminOpen, setAdminOpen] = React.useState(false);
  const [clientDiag, setClientDiag] = React.useState<ClientPushDiagnosticsInfo | null>(null);
  const [swDiagEvents, setSwDiagEvents] = React.useState<PushDiagnosticEvent[]>([]);
  const [swDiagReadError, setSwDiagReadError] = React.useState<string | null>(null);
  const [fallbackSwDiag, setFallbackSwDiag] = React.useState<FallbackSwDiagnosticEntry[]>([]);
  const [liveSwNotice, setLiveSwNotice] = React.useState<{
    timestamp: number;
    title?: string;
    showSuccess?: boolean;
    error?: string;
    diagLogOk?: boolean;
    diagLogError?: string;
  } | null>(null);
  const [swLogTestBusy, setSwLogTestBusy] = React.useState(false);
  const [swLogTestResult, setSwLogTestResult] = React.useState<SwDiagnosticLogTestResult | null>(null);
  const [swUpdateBusy, setSwUpdateBusy] = React.useState(false);
  const [swUpdateResult, setSwUpdateResult] = React.useState<{ ok: boolean; message: string } | null>(null);
  const [loadingDiag, setLoadingDiag] = React.useState(false);

  const refreshDiagnostics = React.useCallback(async () => {
    if (!isAdmin) return;
    setLoadingDiag(true);
    try {
      const [c, readRes, fb] = await Promise.all([
        inspectClientPushDiagnostics(user?.uid),
        readPushDiagnostics(15),
        getFallbackSwDiagnostics(),
      ]);
      setClientDiag(c);
      setSwDiagEvents(readRes.events);
      setSwDiagReadError(readRes.error || null);
      setFallbackSwDiag(fb);
    } finally {
      setLoadingDiag(false);
    }
  }, [isAdmin, user?.uid]);

  React.useEffect(() => {
    if (!isAdmin || !adminOpen) return;
    void refreshDiagnostics();
  }, [isAdmin, adminOpen, refreshDiagnostics, pushTestResult, pushSubscribed]);

  React.useEffect(() => {
    if (!isAdmin || !adminOpen) return;
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        timestamp?: number;
        title?: string;
        showSuccess?: boolean;
        error?: string;
        diagLogOk?: boolean;
        diagLogError?: string;
      } | null;
      if (!data || data.type !== 'SW_PUSH_EVENT_DIAGNOSTIC') return;
      setLiveSwNotice({
        timestamp: Number(data.timestamp) || Date.now(),
        title: data.title,
        showSuccess: data.showSuccess,
        error: data.error,
        diagLogOk: data.diagLogOk,
        diagLogError: data.diagLogError,
      });
      void refreshDiagnostics();
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [isAdmin, adminOpen, refreshDiagnostics]);

  const handleRunSwLogTest = async () => {
    setSwLogTestBusy(true);
    setSwLogTestResult(null);
    try {
      const res = await testSwDiagnosticLogging();
      setSwLogTestResult(res);
      await refreshDiagnostics();
    } finally {
      setSwLogTestBusy(false);
    }
  };

  const handleCheckSwUpdate = async () => {
    setSwUpdateBusy(true);
    setSwUpdateResult(null);
    try {
      const res = await forceServiceWorkerUpdate();
      setSwUpdateResult(res);
      await refreshDiagnostics();
    } finally {
      setSwUpdateBusy(false);
    }
  };

  const currentBudget = apiMetrics?.dailyOddsBudget?.limit ?? 30;
  const rowBtn =
    'w-full flex items-center justify-between px-4 py-3.5 min-h-[52px] text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 active:bg-slate-100 dark:active:bg-slate-800 transition-colors';

  const themeLabel = themeMode === 'system' ? 'Auto' : themeMode === 'dark' ? 'Dark' : 'Light';

  const dayRows = apiMetrics
    ? Object.entries(apiMetrics.days)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 7)
    : [];

  return (
    <div className="space-y-5 max-w-2xl mx-auto">
      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Account &amp; Security
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onOpenAuth} className={rowBtn}>
            <div className="flex items-center gap-3 min-w-0 pr-3">
              {user?.photoURL ? (
                <img
                  src={user.photoURL}
                  alt={user.displayName || 'Account'}
                  referrerPolicy="no-referrer"
                  className="w-9 h-9 rounded-full object-cover shrink-0 bg-slate-100 dark:bg-slate-800"
                />
              ) : (
                <div className="w-9 h-9 rounded-full bg-[#ff5a1f]/12 text-[#ff5a1f] flex items-center justify-center shrink-0">
                  {user ? <Cloud className="w-4 h-4" /> : <LogIn className="w-4 h-4" />}
                </div>
              )}
              <div className="min-w-0">
                <div className="font-semibold text-[15px] text-slate-900 dark:text-white truncate">
                  {user ? user.displayName || user.email || 'Signed in' : 'Sign in for cloud sync'}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {user ? `${user.email} · Private account synced` : 'Sync bets across devices & get alerts'}
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
          </button>

          {user && (
            <button onClick={onToggleBiometric} disabled={biometricBusy} className={rowBtn}>
              <div className="flex items-center gap-3 min-w-0 pr-3">
                <div className="w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                  <ScanFace className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="font-semibold text-[15px] text-slate-900 dark:text-white truncate">
                    {biometricLabel} lock
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {!biometricAvailable
                      ? 'Unavailable in this browser'
                      : biometricEnabled
                        ? biometricLockOnOpen
                          ? 'Required when opening the app'
                          : 'Enabled · tap Account to lock on launch'
                        : 'Optional device lock for this app'}
                  </div>
                </div>
              </div>
              <span className="text-sm font-semibold text-slate-500 dark:text-slate-400 shrink-0">
                {biometricBusy ? 'Checking…' : !biometricAvailable ? 'Unavailable' : biometricEnabled ? 'On' : 'Off'}
              </span>
            </button>
          )}

          {user && biometricEnabled && (
            <button onClick={onLockNow} className={rowBtn}>
              <div className="flex items-center gap-3 min-w-0 pr-3">
                <div className="w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                  <Lock className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="font-semibold text-[15px] text-slate-900 dark:text-white truncate">
                    Lock app now
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    Require {biometricLabel} before showing your bets
                  </div>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
            </button>
          )}
        </div>
      </section>

      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
        <button onClick={onOpenHelp} className={rowBtn}>
          <div>
            <div className="font-semibold text-[15px] text-slate-900 dark:text-white">Help and guides</div>
            <div className="text-xs text-slate-500 dark:text-slate-400">How every feature works</div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>
        <PWAInstallButton variant="row" />
      </div>

      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Notifications &amp; Alerts
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onToggleBackgroundPush} disabled={pushBusy} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] font-semibold text-slate-900 dark:text-white">
                Background push on this device
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {pushSubscribed
                  ? 'Tap to turn off on this phone or browser'
                  : 'Receive alerts even when Leg Picker is closed'}
              </div>
            </div>
            <span
              className={`text-sm font-semibold shrink-0 ${
                pushSubscribed
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {pushBusy ? 'Working…' : pushStatusLabel}
            </span>
          </button>

          <button onClick={onToggleNotifyTargetReached} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Player target reached</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify when a player reaches their PTS, REB, AST, 3PM, BLK or STL target
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyTargetReached ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleNotifyAllLegsHit} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Every leg has hit</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify when every leg of a live multi has hit before the final buzzer
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyAllLegsHit ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleNotifyPlayerUnavailable} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Player unavailable</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify if a player in a saved bet becomes Out or injured
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyPlayerUnavailable ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleNotifyBetWon} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Bet automatically won</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify when an existing bet automatically settles as won
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyBetWon ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleNotifyBetLost} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Bet automatically lost</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify when an existing bet automatically settles as lost
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyBetLost ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleNotifyBetVoid} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Bet voided / refunded</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify when a bet is voided because players did not play
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyBetVoid ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleNotifyWeeklyReview} className={rowBtn}>
            <div className="min-w-0 pr-4">
              <div className="text-[15px] text-slate-900 dark:text-white">Weekly review ready</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Notify on Mondays when your weekly performance review is ready
              </div>
            </div>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {notifyWeeklyReview ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onToggleAlerts} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">In-app alerts and sound</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {alertsOn ? 'On' : 'Off'}
            </span>
          </button>

          <button onClick={onAskNotify} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">Browser notification permission</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">{notifStatus}</span>
          </button>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 px-1 mt-2">
          On iPhone/iPad, add Leg Picker to your Home Screen first (Safari Share → Add to Home Screen) so background
          notifications stay active when closed.
        </p>
      </section>

      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Smart features
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onToggleLearn} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">
              Skip legs my history says to avoid
            </span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {learnOn ? 'On' : 'Off'}
            </span>
          </button>
          <button onClick={onToggleConfSize} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">Size stakes by confidence</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {confSizeOn ? 'On' : 'Off'}
            </span>
          </button>
          <div className="w-full flex items-center justify-between px-4 py-3.5 min-h-[52px]">
            <div className="min-w-0 pr-4">
              <label htmlFor="max-legs-select" className="block text-[15px] text-slate-900 dark:text-white">
                Max legs per multi
              </label>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Caps each automatic multi between 3 and {maxLegs} legs
              </div>
            </div>
            <select
              id="max-legs-select"
              value={maxLegs}
              onChange={(e) => onChangeMaxLegs(Number(e.target.value))}
              className="h-9 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 text-sm font-semibold text-slate-800 dark:text-slate-100 focus:outline-2 focus:outline-[#ff5a1f] shrink-0"
            >
              {[3, 4, 5, 6, 7, 8].map((n) => (
                <option key={n} value={n}>
                  {n} legs
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Bankroll
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onOpenBankroll} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Starting bankroll</span>
            <span className="text-sm font-mono-num text-slate-500 dark:text-slate-400">
              {bankroll ? `$${bankroll.toFixed(2)}` : 'Not set'}
            </span>
          </button>
          <button onClick={onOpenStakePct} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Stake per game</span>
            <span className="text-sm font-mono-num text-slate-500 dark:text-slate-400">{stakePct}% of balance</span>
          </button>
        </div>
      </section>

      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Display
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onTogglePhotos} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Show player photos</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400">{photosOn ? 'On' : 'Off'}</span>
          </button>
          <button onClick={onCycleTheme} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Appearance</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400">{themeLabel}</span>
          </button>
        </div>
      </section>

      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Data Export
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onExportCsv} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Export bets (CSV)</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
        </div>
      </section>

      {isAdmin && (
        <section>
          <button
            type="button"
            onClick={() => setAdminOpen((v) => !v)}
            aria-expanded={adminOpen}
            className="w-full flex items-center justify-between px-1 py-1 text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"
          >
            <span>Admin &amp; Diagnostics</span>
            <ChevronRight className={`w-3.5 h-3.5 transition-transform ${adminOpen ? 'rotate-90' : ''}`} />
          </button>

          {adminOpen && (
            <div className="mt-3 space-y-4">
              {/* Admin Shared Cache & Daily API Log */}
              <div>
                <div className="flex items-center justify-between px-1 mb-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Shared Cache &amp; Daily API Log
                  </h3>
                  <button
                    type="button"
                    onClick={onRefreshApiMetrics}
                    className="text-xs font-semibold text-[#ff5a1f] inline-flex items-center gap-1"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Refresh</span>
                  </button>
                </div>
                <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
                  <div className="flex items-center justify-between px-4 py-3.5 min-h-[50px]">
                    <div>
                      <div className="text-[15px] text-slate-900 dark:text-white">
                        Odds API (
                        {apiMetrics?.oddsQuota?.keyScope === 'personal'
                          ? 'personal key'
                          : apiMetrics?.oddsQuota?.keyScope === 'shared'
                            ? 'shared server key'
                            : 'server-side'}
                        )
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {apiMetrics?.oddsQuota?.keyStatus === 'delegated_auth_stale'
                          ? 'Sign-in refresh needed before reading your personal key'
                          : apiMetrics?.oddsQuota?.keyStatus === 'firestore_key_lookup_failed'
                            ? 'Firestore key lookup failed — not falling back to old key'
                            : apiMetrics?.oddsQuota?.keyScope === 'personal'
                              ? 'Your personal Odds API quota · 10 min shared cache'
                              : '10 min cache · fetches only needed stat markets'}
                      </div>
                    </div>
                    <span
                      className={`text-sm font-semibold ${
                        oddsServerConfigured
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : apiMetrics?.oddsQuota?.keyStatus === 'delegated_auth_stale' ||
                              apiMetrics?.oddsQuota?.keyStatus === 'firestore_key_lookup_failed'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {oddsServerConfigured
                        ? 'Configured ✓'
                        : apiMetrics?.oddsQuota?.keyStatus === 'delegated_auth_stale'
                          ? 'Auth stale'
                          : apiMetrics?.oddsQuota?.keyStatus === 'firestore_key_lookup_failed'
                            ? 'Lookup failed'
                            : 'Not configured'}
                    </span>
                  </div>

                  {apiMetrics?.oddsQuota && (
                    <div className="px-4 py-3 space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-600 dark:text-slate-300 font-medium">
                          {apiMetrics.oddsQuota.keyScope === 'personal'
                            ? `Your monthly credits${apiMetrics.oddsQuota.monthlyLimit != null ? ` (${apiMetrics.oddsQuota.monthlyLimit}/mo)` : ''}`
                            : `Monthly credits${apiMetrics.oddsQuota.monthlyLimit != null ? ` (${apiMetrics.oddsQuota.monthlyLimit}/mo)` : ''}`}
                        </span>
                        <span
                          className={`font-mono-num font-bold ${
                            apiMetrics.oddsQuota.remaining != null && apiMetrics.oddsQuota.remaining <= 50
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-900 dark:text-white'
                          }`}
                        >
                          {apiMetrics.oddsQuota.quotaCacheStatus === 'unavailable'
                            ? 'Unavailable (D1)'
                            : apiMetrics.oddsQuota.remaining != null
                              ? apiMetrics.oddsQuota.monthlyLimit != null
                                ? `${apiMetrics.oddsQuota.remaining} / ${apiMetrics.oddsQuota.monthlyLimit} left`
                                : `${apiMetrics.oddsQuota.remaining} left`
                              : 'Not called yet'}
                        </span>
                      </div>
                      {apiMetrics.oddsQuota.remaining != null && apiMetrics.oddsQuota.monthlyLimit != null && (
                        <svg
                          viewBox="0 0 100 4"
                          preserveAspectRatio="none"
                          className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 block"
                          aria-label="Remaining monthly Odds API credits"
                        >
                          <rect
                            x="0"
                            y="0"
                            height="4"
                            rx="2"
                            width={Math.min(
                              100,
                              Math.max(
                                0,
                                Math.round(
                                  (apiMetrics.oddsQuota.remaining / apiMetrics.oddsQuota.monthlyLimit) * 100
                                )
                              )
                            )}
                            className={apiMetrics.oddsQuota.remaining <= 50 ? 'fill-amber-500' : 'fill-emerald-500'}
                          />
                        </svg>
                      )}
                    </div>
                  )}

                  <details open={apiMetrics?.oddsQuota?.keyScope !== 'personal'} className="group">
                    <summary className="list-none cursor-pointer px-4 py-3 text-sm font-semibold text-slate-900 dark:text-white flex items-center justify-between gap-2 hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <span>How to get your free Odds API key</span>
                      <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
                    </summary>
                    <div className="px-4 pb-4 pt-1">
                      <OddsSetupGuide
                        userEmail={user?.email}
                        keyScope={apiMetrics?.oddsQuota?.keyScope || 'none'}
                        compact
                      />
                    </div>
                  </details>

                  <div className="px-4 py-3.5 space-y-3 border-t border-slate-100 dark:border-slate-800">
                    <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {apiMetrics?.oddsQuota?.keyScope === 'personal' ? 'Change your Odds API key' : 'Add your personal Odds API key'}
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={keyInput}
                        onChange={(e) => setKeyInput(e.target.value)}
                        placeholder="Paste Odds API key..."
                        className="flex-1 min-h-[38px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-mono-num text-slate-900 dark:text-white"
                      />
                      <button
                        type="button"
                        disabled={keyBusy || !keyInput.trim()}
                        onClick={async () => {
                          setKeyBusy(true);
                          setKeyError('');
                          try {
                            await onSaveOddsKey(keyInput.trim());
                            setKeyInput('');
                          } catch (e) {
                            setKeyError((e as Error)?.message || 'Could not save key');
                          } finally {
                            setKeyBusy(false);
                          }
                        }}
                        className="min-h-[38px] px-3.5 rounded-xl bg-[#ff5a1f] text-white text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1 shrink-0"
                      >
                        {keyBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
                        <span>Save Key</span>
                      </button>
                    </div>
                    {keyError && <div className="text-xs text-rose-600 dark:text-rose-400">{keyError}</div>}
                    {apiMetrics?.oddsQuota?.keyScope === 'personal' && (
                      <div className="pt-1 flex items-center justify-between">
                        <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
                          Personal key active {apiMetrics.oddsQuota.keyLast4 ? `(...${apiMetrics.oddsQuota.keyLast4})` : ''}
                        </span>
                        <button
                          type="button"
                          disabled={keyBusy}
                          onClick={async () => {
                            if (!window.confirm('Remove your personal Odds API key and revert to default?')) return;
                            setKeyBusy(true);
                            setKeyError('');
                            try {
                              await onRemoveOddsKey();
                            } catch (e) {
                              setKeyError((e as Error)?.message || 'Could not remove key');
                            } finally {
                              setKeyBusy(false);
                            }
                          }}
                          className="text-[11px] font-semibold text-rose-600 dark:text-rose-400 hover:underline"
                        >
                          Remove key
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="px-4 py-3.5 space-y-2.5">
                    <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                      <span>Daily ESPN calls &amp; Odds credits vs cache hits</span>
                      {apiMetrics?.scheduler?.lastDaily6amDay && (
                        <span className="font-mono-num">6am AEDT sync: {apiMetrics.scheduler.lastDaily6amDay}</span>
                      )}
                    </div>

                    {dayRows.length === 0 ? (
                      <div className="text-xs text-slate-500 dark:text-slate-400">No API calls logged yet today.</div>
                    ) : (
                      <div className="space-y-2">
                        {dayRows.map(([day, m]) => {
                          const espnTotal = m.espnLive + m.espnCached;
                          const oddsTotal = m.oddsLive + m.oddsCached;
                          const totalAll = espnTotal + oddsTotal;
                          const savedAll = m.espnCached + m.oddsCached;
                          const savedPct = totalAll > 0 ? Math.round((savedAll / totalAll) * 100) : 0;
                          return (
                            <div
                              key={day}
                              className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs space-y-1"
                            >
                              <div className="flex items-center justify-between font-semibold text-slate-900 dark:text-white">
                                <span className="font-mono-num">{day}</span>
                                <span className="text-emerald-600 dark:text-emerald-400 font-mono-num">
                                  {savedPct}% cached ({savedAll} saved)
                                </span>
                              </div>
                              <div className="grid grid-cols-2 gap-2 text-[11px] font-mono-num text-slate-600 dark:text-slate-300">
                                <div>
                                  ESPN: <strong>{m.espnLive}</strong> live · <strong>{m.espnCached}</strong> cached
                                </div>
                                <div className="text-right">
                                  Odds: <strong>{m.oddsLive}</strong> cr · <strong>{m.oddsCached}</strong> saved
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {apiMetrics?.dailyOddsBudget && (
                      <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs space-y-1.5">
                        <div className="flex items-center justify-between font-semibold text-slate-900 dark:text-white">
                          <span>Closing snapshots (top 3 legs / game)</span>
                          <span className="font-mono-num text-slate-700 dark:text-slate-200">
                            {apiMetrics.dailyOddsBudget.closingSnapshotsToday} today ·{' '}
                            {apiMetrics.dailyOddsBudget.closingCreditsUsedToday ?? 0} cr used
                          </span>
                        </div>
                        <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400 flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>Watched: {apiMetrics.dailyOddsBudget.watchedGamesCount}</span>
                          <span>In window: {apiMetrics.dailyOddsBudget.inWindowCount ?? 0}</span>
                          <span>Captured total: {apiMetrics.dailyOddsBudget.closingCapturedCount}</span>
                          {(apiMetrics.dailyOddsBudget.failedCount ?? 0) > 0 && (
                            <span className="text-amber-600 dark:text-amber-400">
                              Failed/missed: {apiMetrics.dailyOddsBudget.failedCount}
                            </span>
                          )}
                          <span>
                            Background auth:{' '}
                            {apiMetrics.dailyOddsBudget.delegatedAuthStale
                              ? 'Needs reopen'
                              : apiMetrics.dailyOddsBudget.delegatedAuthConfigured
                                ? 'Ready'
                                : 'Not saved yet'}
                          </span>
                          {apiMetrics.dailyOddsBudget.lastPollAt && (
                            <span>
                              Last poll:{' '}
                              {new Date(apiMetrics.dailyOddsBudget.lastPollAt).toLocaleTimeString('en-AU', {
                                hour: 'numeric',
                                minute: '2-digit',
                              })}
                            </span>
                          )}
                        </div>
                        {apiMetrics.dailyOddsBudget.failureReasons &&
                          apiMetrics.dailyOddsBudget.failureReasons.length > 0 && (
                            <div className="space-y-1 pt-1 border-t border-slate-200/70 dark:border-slate-800 text-[11px] text-amber-700 dark:text-amber-300">
                              {apiMetrics.dailyOddsBudget.failureReasons.slice(0, 5).map((f) => (
                                <div key={f.eid} className="truncate">
                                  {f.game}: {f.reason}
                                </div>
                              ))}
                            </div>
                          )}
                        {apiMetrics.dailyOddsBudget.recentClosingLogs &&
                          apiMetrics.dailyOddsBudget.recentClosingLogs.length > 0 && (
                            <div className="space-y-1 pt-1 border-t border-slate-200/70 dark:border-slate-800 text-[11px] font-mono-num text-slate-600 dark:text-slate-300">
                              {apiMetrics.dailyOddsBudget.recentClosingLogs.slice(0, 5).map((entry, idx) => (
                                <div key={`${entry.eid}-${idx}`} className="flex items-center justify-between gap-2">
                                  <span className="truncate">
                                    {entry.game} ({entry.matchedLegsCount}/{entry.topLegsCount} legs)
                                  </span>
                                  <span className="shrink-0 font-semibold">{entry.creditsUsed} cr</span>
                                </div>
                              ))}
                            </div>
                          )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Admin Research, Budget & Shadow Log */}
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
                  Research &amp; Data
                </h3>
                <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
                  <button onClick={onOpenResearch} className={rowBtn}>
                    <div>
                      <div className="font-semibold text-[15px] text-slate-900 dark:text-white">Research</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        Daily season backtest, Wilson 95% intervals &amp; price CLV
                      </div>
                    </div>
                    <ChevronRight className="w-4 h-4 text-slate-400" />
                  </button>

                  <div className="flex items-center justify-between px-4 py-3.5 min-h-[52px] gap-3">
                    <div>
                      <div className="text-[15px] text-slate-900 dark:text-white">Daily Odds API budget</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                        {apiMetrics?.dailyOddsBudget
                          ? `${apiMetrics.dailyOddsBudget.usedToday}/${currentBudget} cr today · ${apiMetrics.dailyOddsBudget.closingSnapshotsToday} closing (${apiMetrics.dailyOddsBudget.closingCreditsUsedToday ?? 0} cr)`
                          : `${currentBudget} credits/day cap for closing snapshots`}
                      </div>
                    </div>
                    <select
                      aria-label="Daily Odds API credit budget"
                      value={currentBudget}
                      onChange={(e) => onUpdateDailyBudget(Number(e.target.value))}
                      className="h-9 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 text-xs font-mono-num font-bold text-slate-900 dark:text-white"
                    >
                      {[0, 5, 10, 15, 25, 30, 40, 60].map((n) => (
                        <option key={n} value={n}>
                          {n}/day
                        </option>
                      ))}
                    </select>
                  </div>

                  <button onClick={onExportShadowLog} className={rowBtn}>
                    <span className="text-[15px] text-slate-900 dark:text-white">Export shadow leg log (CSV)</span>
                    <ChevronRight className="w-4 h-4 text-slate-400" />
                  </button>
                </div>
              </div>

              {/* Admin Push Tests & Service Worker Diagnostics */}
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
                  Push Testing &amp; Service Worker Diagnostics
                </h3>
                <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
                  {notifStatus === 'Allowed' && (
                    <button onClick={onTestNotify} className={rowBtn}>
                      <span className="text-[15px] text-slate-900 dark:text-white pr-4">Test browser notification</span>
                      <ChevronRight className="w-4 h-4 text-slate-400" />
                    </button>
                  )}

                  <button onClick={onOpenNtfy} className={rowBtn}>
                    <span className="text-[15px] text-slate-900 dark:text-white pr-4">
                      Lock-screen alerts via ntfy (optional)
                    </span>
                    <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
                      {ntfySaved ? 'Set ✓' : 'Not set'}
                    </span>
                  </button>

                  {pushSubscribed && pushServerConfigured && (
                    <>
                      <button onClick={onTestImmediatePush} disabled={pushTestBusy || pushBusy} className={rowBtn}>
                        <div className="min-w-0 pr-4">
                          <div className="text-[15px] text-slate-900 dark:text-white">
                            {pushTestBusy ? 'Sending immediate push test...' : 'Send immediate test push (0s)'}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            Tests delivery right now and returns real HTTP status &amp; error results
                          </div>
                        </div>
                        <span className="text-xs font-semibold text-sky-600 dark:text-sky-400 shrink-0">
                          {pushTestBusy ? 'Testing…' : 'Test now'}
                        </span>
                      </button>

                      <button onClick={onTestBackgroundPush} disabled={pushBusy} className={rowBtn}>
                        <div className="min-w-0 pr-4">
                          <div className="text-[15px] text-slate-900 dark:text-white">
                            {pushTestRemainingSec > 0
                              ? `Background test scheduled (${pushTestRemainingSec}s)`
                              : 'Send background test push (10s delay)'}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {pushTestRemainingSec > 0
                              ? 'You can lock your phone or exit the app now — push will arrive shortly'
                              : 'Waits 10 seconds so you can turn off your screen or close the app'}
                          </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                      </button>

                      {(pushTestBusy || pushTestResult) && (
                        <div className="p-4 bg-slate-50 dark:bg-[#0f141d] border-t border-slate-200 dark:border-slate-800 space-y-3 text-sm">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-900 dark:text-white">
                              {pushTestBusy
                                ? 'Running Test Push...'
                                : `Test Push Results (${new Date(pushTestResult!.timestamp).toLocaleTimeString()})`}
                            </span>
                            {!pushTestBusy && pushTestResult && (
                              <button
                                onClick={onDismissPushTestResult}
                                className="text-xs px-2.5 py-1 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg transition"
                              >
                                Dismiss
                              </button>
                            )}
                          </div>

                          {pushTestBusy ? (
                            <div className="py-3 text-center text-xs text-slate-500 dark:text-slate-400">
                              Sending push payload via VAPID and querying push service endpoints...
                            </div>
                          ) : pushTestResult?.error ? (
                            <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/50 rounded-xl text-red-700 dark:text-red-300 text-xs">
                              <strong>Error:</strong> {pushTestResult.error}
                            </div>
                          ) : pushTestResult ? (
                            <>
                              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                                <div className="p-2 bg-white dark:bg-[#141922] rounded-xl border border-slate-200 dark:border-slate-800">
                                  <div className="text-slate-500 dark:text-slate-400">Found</div>
                                  <div className="text-base font-bold text-slate-900 dark:text-white">
                                    {pushTestResult.totalSubs}
                                  </div>
                                </div>
                                <div className="p-2 bg-white dark:bg-[#141922] rounded-xl border border-slate-200 dark:border-slate-800">
                                  <div className="text-emerald-600 dark:text-emerald-400">Sent</div>
                                  <div className="text-base font-bold text-emerald-600 dark:text-emerald-400">
                                    {pushTestResult.sent}
                                  </div>
                                </div>
                                <div className="p-2 bg-white dark:bg-[#141922] rounded-xl border border-slate-200 dark:border-slate-800">
                                  <div className="text-red-600 dark:text-red-400">Failed</div>
                                  <div className="text-base font-bold text-red-600 dark:text-red-400">
                                    {pushTestResult.failed}
                                  </div>
                                </div>
                              </div>

                              {pushTestResult.attempts && pushTestResult.attempts.length > 0 ? (
                                <div className="space-y-2">
                                  <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                                    Device Attempts:
                                  </div>
                                  {pushTestResult.attempts.map((att, i) => (
                                    <div
                                      key={i}
                                      className={`p-2.5 rounded-xl border text-xs flex flex-col gap-1 ${
                                        att.ok
                                          ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/40 text-emerald-900 dark:text-emerald-200'
                                          : 'bg-red-50/50 dark:bg-red-950/20 border-red-200 dark:border-red-900/40 text-red-900 dark:text-red-200'
                                      }`}
                                    >
                                      <div className="flex items-center justify-between font-mono">
                                        <span className="font-semibold">
                                          Sub: {att.subId.slice(0, 12)}...
                                          {clientDiag?.subId === att.subId && (
                                            <span className="ml-1 text-[11px] px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200 font-sans font-medium">
                                              This device
                                            </span>
                                          )}
                                        </span>
                                        <span className="font-bold">
                                          HTTP {att.status} ({att.ok ? 'SUCCESS' : 'FAILED'})
                                        </span>
                                      </div>
                                      {att.error && (
                                        <div className="text-[11px] opacity-90 break-words font-sans">{att.error}</div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <div className="text-xs text-slate-500 dark:text-slate-400 italic">
                                  No subscription delivery attempts recorded.
                                </div>
                              )}
                            </>
                          ) : null}
                        </div>
                      )}
                    </>
                  )}

                  {pushServerConfigured && (
                    <div className="p-4 bg-white dark:bg-[#141922] border-t border-slate-200 dark:border-slate-800 space-y-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-semibold text-slate-900 dark:text-white text-[13px]">
                          iPhone PWA &amp; Service Worker Status
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => void handleCheckSwUpdate()}
                            disabled={swUpdateBusy}
                            className="px-2 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg transition"
                          >
                            {swUpdateBusy ? 'Updating...' : 'Check SW Update'}
                          </button>
                          <button
                            onClick={() => void refreshDiagnostics()}
                            disabled={loadingDiag}
                            className="px-2 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg transition"
                          >
                            {loadingDiag ? 'Checking...' : 'Refresh'}
                          </button>
                          {swDiagEvents.length > 0 && (
                            <button
                              onClick={async () => {
                                await clearPushDiagnostics();
                                void refreshDiagnostics();
                              }}
                              className="px-2 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 hover:text-red-600 rounded-lg transition"
                            >
                              Clear SW Log
                            </button>
                          )}
                        </div>
                      </div>

                      {swUpdateResult && (
                        <div
                          className={`p-2 rounded-xl border text-[11px] ${
                            swUpdateResult.ok
                              ? 'bg-sky-50/70 dark:bg-sky-950/30 border-sky-200 dark:border-sky-900/40 text-sky-800 dark:text-sky-200'
                              : 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-900/40 text-red-800 dark:text-red-200'
                          }`}
                        >
                          {swUpdateResult.message}
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-2 text-[11px]">
                        <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800">
                          <div className="text-slate-500 dark:text-slate-400 font-medium">Home Screen Mode (iOS)</div>
                          <div
                            className={`font-semibold mt-0.5 ${
                              clientDiag?.isStandalone
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            {clientDiag?.isStandalone
                              ? 'Standalone PWA (Home Screen) ✓'
                              : 'Browser Tab (Not installed)'}
                          </div>
                        </div>

                        <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800">
                          <div className="text-slate-500 dark:text-slate-400 font-medium">
                            Notification Permission
                          </div>
                          <div
                            className={`font-semibold mt-0.5 ${
                              clientDiag?.notificationPermission === 'granted'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            {clientDiag?.notificationPermission === 'granted'
                              ? 'Granted ✓'
                              : clientDiag?.notificationPermission || 'Unknown'}
                          </div>
                        </div>

                        <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800">
                          <div className="text-slate-500 dark:text-slate-400 font-medium">This Device Sub ID</div>
                          <div
                            className="font-mono font-medium text-slate-800 dark:text-slate-200 mt-0.5 truncate"
                            title={clientDiag?.subId}
                          >
                            {clientDiag?.subId ? clientDiag.subId.slice(0, 14) + '...' : 'None'}
                          </div>
                          {clientDiag?.endpointHost ? (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 font-mono truncate">
                              Host: {clientDiag.endpointHost}
                            </div>
                          ) : (
                            <div className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5 break-words">
                              {clientDiag?.subLookupError ||
                                (!clientDiag?.hasRegistration
                                  ? 'No SW registration yet'
                                  : clientDiag.isIOS && !clientDiag.isStandalone
                                    ? 'Open from Home Screen PWA to check subscription'
                                    : 'No browser PushSubscription stored on reg.pushManager')}
                            </div>
                          )}
                        </div>

                        <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800">
                          <div className="text-slate-500 dark:text-slate-400 font-medium">Registrations</div>
                          <div className="font-semibold text-slate-800 dark:text-slate-200 mt-0.5">
                            {clientDiag?.swRegistrationCount ?? 0} total · Target SW {SW_DIAG_VERSION}
                          </div>
                          {clientDiag?.serviceWorkerScope && (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 break-all font-mono">
                              Scope: {clientDiag.serviceWorkerScope}
                            </div>
                          )}
                        </div>

                        <div className="col-span-2 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800 space-y-1 text-[10px]">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                            Service Worker Slots (Controller vs Registration)
                          </div>
                          <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-slate-700 dark:text-slate-300">
                            <div className="break-all">
                              <span className="font-sans text-slate-500 dark:text-slate-400">controller: </span>
                              {clientDiag?.controllerWorker.present ? (
                                <strong className="text-emerald-600 dark:text-emerald-400">
                                  {clientDiag.controllerWorker.scriptPath || clientDiag.controllerWorker.scriptURL} (
                                  {clientDiag.controllerWorker.state})
                                </strong>
                              ) : (
                                <strong className="text-amber-600 dark:text-amber-400">null (uncontrolled)</strong>
                              )}
                            </div>
                            <div className="break-all">
                              <span className="font-sans text-slate-500 dark:text-slate-400">reg.active: </span>
                              {clientDiag?.activeWorker.present ? (
                                <strong className="text-emerald-600 dark:text-emerald-400">
                                  {clientDiag.activeWorker.scriptPath || clientDiag.activeWorker.scriptURL} (
                                  {clientDiag.activeWorker.state})
                                </strong>
                              ) : (
                                <strong className="text-red-600 dark:text-red-400">null</strong>
                              )}
                            </div>
                            <div className="break-all">
                              <span className="font-sans text-slate-500 dark:text-slate-400">reg.waiting: </span>
                              <strong>
                                {clientDiag?.waitingWorker.present
                                  ? `${clientDiag.waitingWorker.scriptPath || clientDiag.waitingWorker.scriptURL} (${clientDiag.waitingWorker.state})`
                                  : 'none'}
                              </strong>
                            </div>
                            <div className="break-all">
                              <span className="font-sans text-slate-500 dark:text-slate-400">reg.installing: </span>
                              <strong>
                                {clientDiag?.installingWorker.present
                                  ? `${clientDiag.installingWorker.scriptPath || clientDiag.installingWorker.scriptURL} (${clientDiag.installingWorker.state})`
                                  : 'none'}
                              </strong>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800 space-y-2 text-[11px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-700 dark:text-slate-200">
                            Subscription Lifecycle &amp; Cloud Match
                          </span>
                          <span
                            className={`font-semibold ${
                              clientDiag?.storedMatchStatus === 'match'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : clientDiag?.storedMatchStatus === 'mismatch' ||
                                    clientDiag?.storedMatchStatus === 'missing_in_cloud'
                                  ? 'text-red-600 dark:text-red-400'
                                  : 'text-slate-500 dark:text-slate-400'
                            }`}
                          >
                            {clientDiag?.storedMatchStatus === 'match'
                              ? 'Stored Matches Browser ✓'
                              : clientDiag?.storedMatchStatus === 'mismatch'
                                ? 'Key / Endpoint Mismatch'
                                : clientDiag?.storedMatchStatus === 'missing_in_cloud'
                                  ? 'Not Found in Cloud'
                                  : clientDiag?.storedMatchStatus === 'signed_out'
                                    ? 'Signed Out'
                                    : 'No Browser Sub'}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-slate-600 dark:text-slate-300">
                          <div>
                            Endpoint Host:{' '}
                            <strong className="font-mono text-slate-800 dark:text-slate-100">
                              {clientDiag?.endpointHost || '—'}
                            </strong>
                          </div>
                          <div>
                            VAPID Key:{' '}
                            <strong
                              className={
                                clientDiag?.vapidKeyMatches === 'match'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : clientDiag?.vapidKeyMatches === 'mismatch'
                                    ? 'text-red-600 dark:text-red-400'
                                    : ''
                              }
                            >
                              {clientDiag?.vapidKeyMatches === 'match'
                                ? 'Matches Server ✓'
                                : clientDiag?.vapidKeyMatches === 'mismatch'
                                  ? 'Mismatch'
                                  : 'Unknown'}
                            </strong>
                          </div>
                          <div>
                            Browser Keys:{' '}
                            <strong>
                              {clientDiag?.hasP256dh && clientDiag?.hasAuth
                                ? `p256dh (${clientDiag.p256dhByteLength ?? 65}B) · auth (${clientDiag.authByteLength ?? 16}B)`
                                : 'Missing'}
                            </strong>
                          </div>
                          <div>
                            Cloud Sync:{' '}
                            <strong>
                              {clientDiag?.storedMatchStatus === 'match'
                                ? 'Endpoint, p256dh, auth match ✓'
                                : clientDiag?.storedMatchStatus === 'mismatch'
                                  ? `ep:${clientDiag.endpointMatches ? '✓' : '✗'} p256:${clientDiag.p256dhMatches ? '✓' : '✗'} auth:${clientDiag.authMatches ? '✓' : '✗'}`
                                  : clientDiag?.storedMatchStatus === 'missing_in_cloud'
                                    ? 'Missing in Firestore'
                                    : '—'}
                            </strong>
                          </div>
                          <div>
                            Created:{' '}
                            <strong>
                              {clientDiag?.storedCreatedAtMs
                                ? new Date(clientDiag.storedCreatedAtMs).toLocaleString()
                                : '—'}
                            </strong>
                          </div>
                          <div>
                            Last Updated:{' '}
                            <strong>
                              {clientDiag?.storedUpdatedAtMs
                                ? new Date(clientDiag.storedUpdatedAtMs).toLocaleString()
                                : '—'}
                            </strong>
                          </div>
                        </div>

                        {clientDiag?.cloudLookupError && (
                          <div className="text-[10px] text-red-600 dark:text-red-400">
                            Cloud check error: {clientDiag.cloudLookupError}
                          </div>
                        )}

                        {clientDiag?.cloudSubsSummary && clientDiag.cloudSubsSummary.length > 0 && (
                          <div className="pt-1.5 border-t border-slate-200/70 dark:border-slate-800 space-y-1">
                            <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">
                              Cloud Subscriptions ({clientDiag.cloudSubCount ?? clientDiag.cloudSubsSummary.length}{' '}
                              stored):
                            </div>
                            {clientDiag.cloudSubsSummary.map((item, idx) => (
                              <div
                                key={idx}
                                className="flex items-center justify-between gap-2 text-[10px] font-mono text-slate-700 dark:text-slate-300"
                              >
                                <span className="truncate">
                                  {item.subIdPrefix} ({item.endpointHost} · {item.platform || 'web'})
                                  {item.isCurrentDevice ? ' [This device]' : ''}
                                </span>
                                <span className="shrink-0 text-slate-500 dark:text-slate-400 font-sans">
                                  {item.createdAtMs ? new Date(item.createdAtMs).toLocaleDateString() : '—'}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="space-y-2 pt-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-medium text-slate-600 dark:text-slate-400 text-[11px]">
                            Service Worker Diagnostics Log (IndexedDB): <strong>{swDiagEvents.length}</strong> recorded
                          </div>
                          <button
                            onClick={() => void handleRunSwLogTest()}
                            disabled={swLogTestBusy}
                            className="px-2.5 py-1 bg-sky-50 dark:bg-sky-950/40 hover:bg-sky-100 dark:hover:bg-sky-900/50 border border-sky-200 dark:border-sky-800 text-sky-700 dark:text-sky-300 rounded-lg text-[11px] font-semibold transition"
                          >
                            {swLogTestBusy ? 'Testing SW Log…' : 'Test SW Logger (No Push)'}
                          </button>
                        </div>

                        {swLogTestResult && (
                          <div
                            className={`p-2.5 rounded-xl border text-[11px] space-y-1.5 ${
                              swLogTestResult.ok
                                ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/40 text-emerald-800 dark:text-emerald-200'
                                : 'bg-red-50/60 dark:bg-red-950/20 border-red-200 dark:border-red-900/40 text-red-800 dark:text-red-200'
                            }`}
                          >
                            <div className="font-semibold">
                              {swLogTestResult.ok
                                ? `SW message test succeeded (#${swLogTestResult.id ?? '?'}) — verifies local SW logging only, not push delivery.`
                                : 'SW message test failed'}
                            </div>
                            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10px]">
                              <div>
                                Target: <strong className="font-mono">{swLogTestResult.targetUsed}</strong>
                              </div>
                              <div>
                                Controller:{' '}
                                <strong className="font-mono">
                                  {swLogTestResult.controller.present
                                    ? `${swLogTestResult.controller.scriptPath || swLogTestResult.controller.scriptURL} (${swLogTestResult.controller.state})`
                                    : 'null'}
                                </strong>
                              </div>
                              <div>
                                Active SW:{' '}
                                <strong className="font-mono">
                                  {swLogTestResult.activeWorker.present
                                    ? `${swLogTestResult.activeWorker.scriptPath || swLogTestResult.activeWorker.scriptURL} (${swLogTestResult.activeWorker.state})`
                                    : 'null'}
                                </strong>
                              </div>
                              <div>
                                Worker Received:{' '}
                                <strong>{swLogTestResult.workerReceivedMessage ? 'Yes ✓' : 'No ✗'}</strong>
                              </div>
                              <div>
                                IndexedDB Written:{' '}
                                <strong>
                                  {swLogTestResult.idbWritten ? `Yes (#${swLogTestResult.id ?? '?'}) ✓` : 'No ✗'}
                                </strong>
                              </div>
                              <div>
                                Response Returned:{' '}
                                <strong>
                                  {swLogTestResult.responseReturned
                                    ? `Yes (${swLogTestResult.roundTripMs ?? 0}ms) ✓`
                                    : `No (timed out ${swLogTestResult.roundTripMs ?? 8000}ms)`}
                                </strong>
                              </div>
                              <div className="col-span-2">
                                SW Version:{' '}
                                <strong className="font-mono">
                                  {swLogTestResult.swVersion || 'none returned (older /sw.js or suspended)'}
                                </strong>{' '}
                                (expected <span className="font-mono">{swLogTestResult.expectedSwVersion}</span>)
                              </div>
                            </div>
                            {swLogTestResult.error && (
                              <div className="text-[10px] break-words border-t border-current/15 pt-1">
                                <strong>Detail:</strong> {swLogTestResult.error}
                              </div>
                            )}
                          </div>
                        )}

                        {liveSwNotice && (
                          <div
                            className={`p-2.5 rounded-xl border text-[11px] space-y-0.5 ${
                              liveSwNotice.diagLogOk === false
                                ? 'bg-red-50/60 dark:bg-red-950/20 border-red-200 dark:border-red-900/40 text-red-800 dark:text-red-200'
                                : 'bg-sky-50/60 dark:bg-sky-950/20 border-sky-200 dark:border-sky-900/40 text-sky-800 dark:text-sky-200'
                            }`}
                          >
                            <div className="font-semibold">
                              Live SW Push Message ({new Date(liveSwNotice.timestamp).toLocaleTimeString()})
                            </div>
                            <div>
                              {liveSwNotice.title || 'Push'} · showNotification:{' '}
                              {liveSwNotice.showSuccess ? 'OK' : `FAILED (${liveSwNotice.error || 'unknown'})`}
                            </div>
                            {liveSwNotice.diagLogOk === false && (
                              <div className="font-mono text-[10px]">
                                IndexedDB logging error reported by SW: {liveSwNotice.diagLogError}
                              </div>
                            )}
                          </div>
                        )}

                        {swDiagReadError && (
                          <div className="p-2.5 rounded-xl border bg-red-50/60 dark:bg-red-950/20 border-red-200 dark:border-red-900/40 text-red-800 dark:text-red-200 text-[11px]">
                            <strong>IndexedDB Read Error:</strong> {swDiagReadError}
                          </div>
                        )}

                        {fallbackSwDiag.length > 0 && (
                          <div className="p-2.5 rounded-xl border bg-amber-50/60 dark:bg-amber-950/20 border-amber-200 dark:border-amber-900/40 text-amber-900 dark:text-amber-200 text-[11px] space-y-1">
                            <div className="font-semibold">
                              SW Fallback Error Log ({fallbackSwDiag.length}): IndexedDB write failed during SW
                              execution
                            </div>
                            {fallbackSwDiag.map((fb, idx) => (
                              <div key={idx} className="text-[10px] font-mono break-words">
                                {new Date(fb.timestamp).toLocaleTimeString()} [{fb.source}/{fb.stage}]:{' '}
                                {fb.idbError || fb.showError || 'Unknown error'}
                              </div>
                            ))}
                          </div>
                        )}

                        {swDiagEvents.length === 0 ? (
                          <div className="p-3 bg-slate-50 dark:bg-slate-900/40 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl text-slate-500 dark:text-slate-400 text-[11px] leading-relaxed">
                            No events have been written to IndexedDB by the Service Worker yet.
                            <div className="mt-1 text-[10px] opacity-80">
                              Tap <strong>Test SW Logger (No Push)</strong> above to verify that this Service Worker can
                              receive messages and write to IndexedDB. Real Web Push arrivals also log here
                              automatically.
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-2 max-h-48 overflow-y-auto">
                            {swDiagEvents.map((evt, idx) => (
                              <div
                                key={evt.id ?? idx}
                                className={`p-2.5 rounded-xl border text-[11px] space-y-1 ${
                                  evt.source === 'sw_message_test'
                                    ? 'bg-indigo-50/50 dark:bg-indigo-950/20 border-indigo-200 dark:border-indigo-900/40 text-indigo-900 dark:text-indigo-200'
                                    : !evt.showNotificationCalled
                                      ? 'bg-sky-50/50 dark:bg-sky-950/20 border-sky-200 dark:border-sky-900/40 text-sky-900 dark:text-sky-200'
                                      : evt.showNotificationSuccess || evt.fallbackSuccess
                                        ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/40 text-emerald-900 dark:text-emerald-200'
                                        : 'bg-red-50/50 dark:bg-red-950/20 border-red-200 dark:border-red-900/40 text-red-900 dark:text-red-200'
                                }`}
                              >
                                <div className="flex items-center justify-between font-mono">
                                  <span>{new Date(evt.timestamp).toLocaleTimeString()}</span>
                                  <span className="font-bold">
                                    {evt.source === 'sw_message_test'
                                      ? 'SW Log Test (No Push)'
                                      : !evt.showNotificationCalled
                                        ? 'SW Push Received'
                                        : evt.showNotificationSuccess
                                          ? 'showNotification: OK'
                                          : evt.fallbackSuccess
                                            ? 'Fallback OK'
                                            : 'showNotification: FAILED'}
                                  </span>
                                </div>
                                <div className="font-medium text-[11px]">
                                  {evt.title || 'Notification'} {evt.bodyPreview ? `— ${evt.bodyPreview}` : ''}
                                </div>
                                {evt.showNotificationError && (
                                  <div className="text-[10px] text-red-600 dark:text-red-400 font-mono break-words">
                                    Error: {evt.showNotificationError}
                                  </div>
                                )}
                                {evt.fallbackAttempted && (
                                  <div className="text-[10px] opacity-85">
                                    Fallback attempted:{' '}
                                    {evt.fallbackSuccess ? 'Succeeded' : `Failed (${evt.fallbackError || 'unknown'})`}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      <div className="text-center text-xs text-slate-500 dark:text-slate-400 py-2">
        {user ? `Leg Picker · synced to ${user.email || 'your account'}` : 'Leg Picker · saved on this device'}
      </div>
    </div>
  );
};
