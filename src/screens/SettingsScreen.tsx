import React from 'react';
import { ChevronRight, Cloud, Lock, LogIn, ScanFace } from 'lucide-react';
import type { User } from 'firebase/auth';
import { ThemeMode } from '../types';
import { PWAInstallButton } from '../components/PWAInstallButton';

interface SettingsScreenProps {
  user: User | null;
  biometricAvailable: boolean;
  biometricLabel: string;
  biometricEnabled: boolean;
  biometricBusy: boolean;
  oddsKeySaved: boolean;
  learnOn: boolean;
  confSizeOn: boolean;
  alertsOn: boolean;
  ntfySaved: boolean;
  notifStatus: string;
  photosOn: boolean;
  themeMode: ThemeMode;
  bankroll: number;
  stakePct: number;
  sheetConnected: boolean;
  onOpenAuth: () => void;
  onToggleBiometric: () => void;
  onLockNow: () => void;
  onOpenHelp: () => void;
  onOpenOddsKey: () => void;
  onToggleLearn: () => void;
  onToggleConfSize: () => void;
  onToggleAlerts: () => void;
  onOpenNtfy: () => void;
  onAskNotify: () => void;
  onTestNotify: () => void;
  onTogglePhotos: () => void;
  onCycleTheme: () => void;
  onOpenBankroll: () => void;
  onOpenStakePct: () => void;
  onOpenSheet: () => void;
  onSyncNow: () => void;
  onSendDigest: () => void;
  onExportCsv: () => void;
  onBackup: () => void;
  onRestore: () => void;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  user,
  biometricAvailable,
  biometricLabel,
  biometricEnabled,
  biometricBusy,
  oddsKeySaved,
  learnOn,
  confSizeOn,
  alertsOn,
  ntfySaved,
  notifStatus,
  photosOn,
  themeMode,
  bankroll,
  stakePct,
  sheetConnected,
  onOpenAuth,
  onToggleBiometric,
  onLockNow,
  onOpenHelp,
  onOpenOddsKey,
  onToggleLearn,
  onToggleConfSize,
  onToggleAlerts,
  onOpenNtfy,
  onAskNotify,
  onTestNotify,
  onTogglePhotos,
  onCycleTheme,
  onOpenBankroll,
  onOpenStakePct,
  onOpenSheet,
  onSyncNow,
  onSendDigest,
  onExportCsv,
  onBackup,
  onRestore,
}) => {
  const rowBtn =
    'w-full flex items-center justify-between px-4 py-3.5 min-h-[52px] text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 active:bg-slate-100 dark:active:bg-slate-800 transition-colors';

  const themeLabel = themeMode === 'system' ? 'Auto' : themeMode === 'dark' ? 'Dark' : 'Light';

  return (
    <div className="space-y-5 max-w-2xl mx-auto">
      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Account & Security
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
                  {user ? `${user.email} · Private account synced` : 'Sync your bets & stats across devices'}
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
                        ? 'Required when opening the app'
                        : 'Require device biometrics on launch'}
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
          Odds
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 overflow-hidden">
          <button onClick={onOpenOddsKey} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Odds API key</span>
            <span className="text-sm text-slate-500 dark:text-slate-400">{oddsKeySaved ? 'Saved ✓' : 'Not set'}</span>
          </button>
        </div>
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
          <button onClick={onToggleAlerts} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">In-app alerts and sound</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {alertsOn ? 'On' : 'Off'}
            </span>
          </button>
          <button onClick={onAskNotify} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">Phone notifications (no extra app)</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">{notifStatus}</span>
          </button>
          {notifStatus === 'Allowed' && (
            <button onClick={onTestNotify} className={rowBtn}>
              <span className="text-[15px] text-slate-900 dark:text-white pr-4">Test phone notification</span>
              <ChevronRight className="w-4 h-4 text-slate-400" />
            </button>
          )}
          <button onClick={onOpenNtfy} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white pr-4">Lock-screen alerts via ntfy (optional)</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 shrink-0">
              {ntfySaved ? 'Set ✓' : 'Not set'}
            </span>
          </button>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 px-1 mt-2">
          Built-in phone notifications work when added to your Home Screen (while open). For background alerts when the
          app is closed without installing ntfy, set ALERT_EMAIL in your Google Apps Script.
        </p>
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
          Sync across devices
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onOpenSheet} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Google Sheet</span>
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400">
              {sheetConnected ? 'Connected ✓' : 'Not connected'}
            </span>
          </button>
          <button onClick={onSyncNow} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Sync now</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
          <button onClick={onSendDigest} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Send morning digest now</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
        </div>
      </section>

      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Your data
        </h2>
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <button onClick={onExportCsv} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Export bets (CSV)</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
          <button onClick={onBackup} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Copy backup</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
          <button onClick={onRestore} className={rowBtn}>
            <span className="text-[15px] text-slate-900 dark:text-white">Restore from backup</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
        </div>
      </section>

      <div className="text-center text-xs text-slate-500 dark:text-slate-400 py-2">
        {user ? `Leg Picker · synced to ${user.email || 'your account'}` : 'Leg Picker · saved on this device'}
      </div>
    </div>
  );
};
