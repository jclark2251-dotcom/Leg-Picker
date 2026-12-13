import React from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Check, Loader2, Lock, LogIn, RefreshCw, ScanFace, ShieldCheck } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { LastAccountInfo } from '../lib/biometrics';

interface LoginScreenProps {
  mode: 'signin' | 'lock';
  user: User | null;
  lastAccount: LastAccountInfo | null;
  rememberMe: boolean;
  biometricLabel: string;
  biometricAvailable: boolean;
  hasSavedBiometricForLastAccount: boolean;
  loading: boolean;
  error: string;
  onToggleRememberMe: (next: boolean) => void;
  onSignInGoogle: () => void;
  onUnlockBiometric: () => void;
  onSwitchAccount: () => void;
  onSkipSignIn?: () => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({
  mode,
  user,
  lastAccount,
  rememberMe,
  biometricLabel,
  biometricAvailable,
  hasSavedBiometricForLastAccount,
  loading,
  error,
  onToggleRememberMe,
  onSignInGoogle,
  onUnlockBiometric,
  onSwitchAccount,
  onSkipSignIn,
}) => {
  const shouldReduceMotion = useReducedMotion();
  const isLockMode = mode === 'lock' && Boolean(user);
  const firstName =
    lastAccount?.displayName?.split(' ')[0] || lastAccount?.email?.split('@')[0] || 'back';

  return (
    <div className="min-h-screen bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-900 dark:text-[#eef1f7] flex flex-col justify-center px-4 py-8 pt-safe pb-safe">
      <div className="max-w-5xl w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-center">
        {/* Brand & Overview Column */}
        <motion.div
          initial={shouldReduceMotion ? { opacity: 1 } : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.24, ease: [0.16, 1, 0.3, 1] }}
          className="lg:col-span-6 text-center lg:text-left"
        >
          <div className="inline-flex lg:flex items-center gap-3.5 justify-center lg:justify-start">
            <img
              src="/assets/aistudio/IMG_7144_daba7416.png"
              alt="Leg Picker"
              className="w-14 h-14 rounded-2xl shadow-lg shadow-[#ff5a1f]/20 object-cover shrink-0"
            />
            <div className="text-left">
              <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-slate-900 dark:text-white text-balance">
                Leg Picker
              </h1>
              <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                NBA Multi Builder & Tracker
              </p>
            </div>
          </div>

          <p className="mt-4 text-sm sm:text-base text-slate-600 dark:text-slate-300 max-w-md mx-auto lg:mx-0 leading-relaxed">
            Pick high-hit same-game legs, compare bookmaker odds, and track your own bets and bankroll across every device.
          </p>

          <div className="hidden lg:block mt-7 space-y-3 text-sm text-slate-600 dark:text-slate-300 max-w-md">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-[#ff5a1f] shrink-0 mt-0.5" />
              <span>Private bets, stats, and bankroll tied to your own Google account</span>
            </div>
            <div className="flex items-start gap-2.5">
              <Check className="w-4 h-4 text-[#ff5a1f] shrink-0 mt-0.5" />
              <span>Stay signed in automatically with Remember me across visits</span>
            </div>
            <div className="flex items-start gap-2.5">
              <ScanFace className="w-4 h-4 text-[#ff5a1f] shrink-0 mt-0.5" />
              <span>Optional {biometricLabel} app lock on supported phones and laptops</span>
            </div>
          </div>
        </motion.div>

        {/* Auth / Lock Card Column */}
        <motion.div
          initial={shouldReduceMotion ? { opacity: 1 } : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.28, delay: 0.04, ease: [0.16, 1, 0.3, 1] }}
          className="lg:col-span-6 w-full max-w-md mx-auto lg:ml-auto"
        >
          <div className="rounded-3xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 sm:p-7 shadow-xl shadow-slate-900/5 dark:shadow-black/30">
            {isLockMode && user ? (
              <div className="space-y-5">
                <div className="flex flex-col items-center text-center">
                  {user.photoURL ? (
                    <img
                      src={user.photoURL}
                      alt={user.displayName || 'Account avatar'}
                      referrerPolicy="no-referrer"
                      className="w-16 h-16 rounded-full object-cover bg-slate-100 dark:bg-slate-800 mb-3"
                    />
                  ) : (
                    <div className="w-16 h-16 rounded-full bg-[#ff5a1f]/15 text-[#ff5a1f] font-extrabold text-xl flex items-center justify-center mb-3">
                      {(user.displayName || user.email || 'U').slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                    <Lock className="w-3.5 h-3.5 text-[#ff5a1f]" />
                    <span>App locked</span>
                  </div>
                  <h2 className="text-xl font-extrabold text-slate-900 dark:text-white truncate max-w-full">
                    {user.displayName || 'Welcome back'}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate max-w-full mt-0.5">
                    {user.email}
                  </p>
                </div>

                {error && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-500/40 p-3 text-xs text-rose-700 dark:text-rose-300">
                    {error}
                  </div>
                )}

                <div className="space-y-2.5">
                  <button
                    type="button"
                    onClick={onUnlockBiometric}
                    disabled={loading}
                    className="w-full min-h-[50px] rounded-2xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm shadow-md shadow-[#ff5a1f]/25 flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
                  >
                    {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ScanFace className="w-5 h-5" />}
                    <span>Unlock with {biometricLabel}</span>
                  </button>

                  <button
                    type="button"
                    onClick={onSignInGoogle}
                    disabled={loading}
                    className="w-full min-h-[46px] rounded-2xl bg-slate-100 dark:bg-slate-800/80 text-slate-800 dark:text-slate-100 font-semibold text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
                  >
                    <LogIn className="w-4 h-4" />
                    <span>Verify with Google instead</span>
                  </button>

                  <button
                    type="button"
                    onClick={onSwitchAccount}
                    disabled={loading}
                    className="w-full min-h-[44px] rounded-xl text-xs font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors"
                  >
                    Sign out or switch account
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                {lastAccount ? (
                  <div>
                    <h2 className="text-xl font-extrabold text-slate-900 dark:text-white">
                      Welcome back
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                      Sign in to open your synced bets and stats.
                    </p>
                    <div className="mt-4 rounded-2xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 p-3.5 flex items-center gap-3">
                      {lastAccount.photoURL ? (
                        <img
                          src={lastAccount.photoURL}
                          alt={lastAccount.displayName}
                          referrerPolicy="no-referrer"
                          className="w-10 h-10 rounded-full object-cover shrink-0 bg-slate-200 dark:bg-slate-800"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-full bg-[#ff5a1f]/15 text-[#ff5a1f] font-extrabold text-sm flex items-center justify-center shrink-0">
                          {(lastAccount.displayName || lastAccount.email).slice(0, 1).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                          {lastAccount.displayName}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {lastAccount.email}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div>
                    <h2 className="text-xl font-extrabold text-slate-900 dark:text-white">
                      Sign in to Leg Picker
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                      Sign in with your Google account to keep your bets, stats, and settings private and synced.
                    </p>
                  </div>
                )}

                {error && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-500/40 p-3 text-xs text-rose-700 dark:text-rose-300">
                    {error}
                  </div>
                )}

                {/* Remember Me Toggle */}
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={rememberMe}
                  onClick={() => onToggleRememberMe(!rememberMe)}
                  className="w-full min-h-[48px] rounded-2xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8]/70 dark:bg-[#0b0e14]/70 px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-colors"
                >
                  <div>
                    <div className="text-sm font-semibold text-slate-900 dark:text-white">
                      Remember me
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {rememberMe
                        ? 'Stay signed in on this device'
                        : 'Sign out automatically when browser closes'}
                    </div>
                  </div>
                  <div
                    className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 transition-colors ${
                      rememberMe
                        ? 'bg-[#ff5a1f] border-[#ff5a1f] text-white'
                        : 'bg-white dark:bg-[#141922] border-slate-300 dark:border-slate-700 text-transparent'
                    }`}
                  >
                    <Check className="w-4 h-4" strokeWidth={3} />
                  </div>
                </button>

                <div className="space-y-2.5">
                  <button
                    type="button"
                    onClick={onSignInGoogle}
                    disabled={loading}
                    className="w-full min-h-[50px] rounded-2xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm shadow-md shadow-[#ff5a1f]/25 flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
                  >
                    {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogIn className="w-4 h-4" />}
                    <span>{lastAccount ? `Continue as ${firstName}` : 'Continue with Google'}</span>
                  </button>

                  {lastAccount && (
                    <button
                      type="button"
                      onClick={onSignInGoogle}
                      disabled={loading}
                      className="w-full min-h-[44px] rounded-2xl bg-slate-100 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 font-semibold text-xs flex items-center justify-center gap-1.5 active:scale-[0.98] transition-transform disabled:opacity-60"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Use a different Google account</span>
                    </button>
                  )}

                  {onSkipSignIn && (
                    <button
                      type="button"
                      onClick={onSkipSignIn}
                      disabled={loading}
                      className="w-full min-h-[44px] rounded-xl text-xs font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors"
                    >
                      Continue without signing in
                    </button>
                  )}
                </div>

                {biometricAvailable && (
                  <div className="pt-1 border-t border-slate-100 dark:border-slate-800/80 flex items-start gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                    <ScanFace className="w-4 h-4 text-[#ff5a1f] shrink-0 mt-0.5" />
                    <span>
                      {hasSavedBiometricForLastAccount
                        ? `${biometricLabel} lock is enabled for this device—sign in once to keep your session ready for ${biometricLabel}.`
                        : `You can enable ${biometricLabel} app lock right after signing in.`}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        </motion.div>
      </div>
    </div>
  );
};
