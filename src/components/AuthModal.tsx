import React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Cloud, Loader2, LogIn, LogOut, ShieldCheck, Upload, X } from 'lucide-react';
import type { User } from 'firebase/auth';

interface AuthModalProps {
  open: boolean;
  user: User | null;
  authLoading: boolean;
  authError: string;
  guestBetsCount: number;
  betsCount: number;
  onClose: () => void;
  onSignInGoogle: () => void;
  onSignOut: () => void;
  onImportGuestBets: () => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  open,
  user,
  authLoading,
  authError,
  guestBetsCount,
  betsCount,
  onClose,
  onSignInGoogle,
  onSignOut,
  onImportGuestBets,
}) => {
  const shouldReduceMotion = useReducedMotion();

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="auth-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.18 }}
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            key="auth-panel"
            initial={shouldReduceMotion ? { opacity: 0 } : { y: '100%', opacity: 0.92 }}
            animate={{ y: 0, opacity: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { y: '100%', opacity: 0.92 }}
            transition={
              shouldReduceMotion ? { duration: 0.05 } : { duration: 0.25, ease: [0.16, 1, 0.3, 1] }
            }
            className="bg-[#f4f5f8] dark:bg-[#0b0e14] w-full max-w-md rounded-t-3xl sm:rounded-3xl px-5 pt-3.5 pb-[calc(20px+env(safe-area-inset-bottom))] shadow-2xl border-t sm:border border-slate-200 dark:border-slate-800"
          >
            <div className="w-10 h-1 rounded-full bg-slate-300 dark:bg-slate-700 mx-auto mb-3.5" />

            <div className="flex items-center justify-between gap-2 mb-4">
              <h2 className="text-lg font-extrabold text-slate-900 dark:text-white">
                {user ? 'Your account' : 'Sign in to Leg Picker'}
              </h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close account dialog"
                className="min-w-[40px] min-h-[40px] rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {user ? (
              <div className="space-y-3">
                <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 flex items-center gap-3.5">
                  {user.photoURL ? (
                    <img
                      src={user.photoURL}
                      alt={user.displayName || 'Account avatar'}
                      referrerPolicy="no-referrer"
                      className="w-12 h-12 rounded-full object-cover shrink-0 bg-slate-100 dark:bg-slate-800"
                    />
                  ) : (
                    <div className="w-12 h-12 rounded-full bg-[#ff5a1f]/15 text-[#ff5a1f] font-extrabold text-base flex items-center justify-center shrink-0">
                      {(user.displayName || user.email || 'U').slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-bold text-slate-900 dark:text-white truncate">
                      {user.displayName || 'Leg Picker user'}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate">{user.email}</div>
                    <div className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                      <Cloud className="w-3.5 h-3.5" />
                      <span>Cloud sync active · {betsCount} bets</span>
                    </div>
                  </div>
                </div>

                {guestBetsCount > 0 && (
                  <div className="rounded-2xl bg-white dark:bg-[#141922] border border-[#ff5a1f]/35 p-4 space-y-2.5">
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      {guestBetsCount} local bet{guestBetsCount === 1 ? '' : 's'} found on this device from before you
                      signed in.
                    </div>
                    <button
                      type="button"
                      onClick={onImportGuestBets}
                      disabled={authLoading}
                      className="w-full min-h-[42px] rounded-xl bg-[#ff5a1f]/12 text-[#ff5a1f] font-bold text-xs flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Import local bets into my account</span>
                    </button>
                  </div>
                )}

                {authError && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-500/40 p-3 text-xs text-rose-700 dark:text-rose-300">
                    {authError}
                  </div>
                )}

                <button
                  type="button"
                  onClick={onSignOut}
                  disabled={authLoading}
                  className="w-full min-h-[48px] rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-700 text-rose-600 dark:text-rose-400 font-bold text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
                >
                  {authLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogOut className="w-4 h-4" />}
                  <span>Sign out</span>
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-2.5">
                  <div className="flex items-start gap-2.5 text-sm text-slate-700 dark:text-slate-200">
                    <ShieldCheck className="w-4 h-4 text-[#ff5a1f] shrink-0 mt-0.5" />
                    <span>
                      Each person gets their own private bets, bankroll, and stats synced across devices.
                    </span>
                  </div>
                  <div className="flex items-start gap-2.5 text-xs text-slate-500 dark:text-slate-400">
                    <Cloud className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                    <span>
                      Works alongside your phone Home Screen bookmark. You can also continue using the app locally
                      without signing in.
                    </span>
                  </div>
                </div>

                {authError && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-500/40 p-3 text-xs text-rose-700 dark:text-rose-300">
                    {authError}
                  </div>
                )}

                <button
                  type="button"
                  onClick={onSignInGoogle}
                  disabled={authLoading}
                  className="w-full min-h-[48px] rounded-2xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm shadow-md shadow-[#ff5a1f]/25 flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60"
                >
                  {authLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogIn className="w-4 h-4" />}
                  <span>Continue with Google</span>
                </button>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
