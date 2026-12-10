import React, { useState } from 'react';
import { Download, Share, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  variant?: 'row' | 'compact';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = 'row' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    if (variant === 'row') {
      return (
        <div className="flex items-center justify-between px-4 py-3.5 text-sm text-slate-600 dark:text-slate-400">
          <span>Home Screen app</span>
          <span className="font-semibold text-emerald-600 dark:text-emerald-400">Installed</span>
        </div>
      );
    }
    return null;
  }

  const handleAction = async () => {
    if (isInstallable) {
      await install();
    } else {
      setShowGuide(true);
    }
  };

  return (
    <>
      {variant === 'compact' ? (
        <button
          onClick={handleAction}
          className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141922] text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5 text-[#ff5a1f]" />
          <span>{isInstallable ? 'Install app' : 'Add to phone'}</span>
        </button>
      ) : (
        <button
          onClick={handleAction}
          className="w-full flex items-center justify-between px-4 py-3.5 min-h-[52px] text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors"
        >
          <div>
            <div className="text-[15px] font-semibold text-slate-900 dark:text-slate-100">
              {isInstallable ? 'Install Leg Picker app' : 'Add to Home Screen'}
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {isIOS
                ? 'Safari Share → Add to Home Screen for full-screen mode'
                : 'Install on your phone or desktop for instant access'}
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#ff5a1f] whitespace-nowrap shrink-0 ml-3">
            <Download className="w-4 h-4" />
            {isInstallable ? 'Install' : 'How'}
          </span>
        </button>
      )}

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-xs p-4"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-3xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                Add Leg Picker to your phone
              </h3>
              <button
                onClick={() => setShowGuide(false)}
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {isIOS ? (
              <ol className="space-y-2.5 text-sm text-slate-600 dark:text-slate-300 list-decimal pl-5">
                <li>
                  Open this page in <strong>Safari</strong> on your iPhone.
                </li>
                <li className="flex items-center gap-1.5 flex-wrap">
                  Tap the <strong>Share</strong> button <Share className="w-4 h-4 inline text-[#ff5a1f]" /> in Safari&apos;s toolbar.
                </li>
                <li>
                  Scroll down and tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.
                </li>
              </ol>
            ) : (
              <ol className="space-y-2.5 text-sm text-slate-600 dark:text-slate-300 list-decimal pl-5">
                <li>Open your browser menu (three dots in Chrome or Edge).</li>
                <li>
                  Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.
                </li>
                <li>Confirm to place Leg Picker on your home screen.</li>
              </ol>
            )}
            <p className="mt-4 text-xs text-slate-500 dark:text-slate-400">
              Note: Safari and a Home Screen app keep separate local storage, so connect your Google Sheet or export a backup before switching.
            </p>
            <button
              onClick={() => setShowGuide(false)}
              className="mt-5 w-full min-h-[46px] rounded-2xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-semibold text-sm hover:opacity-90 transition-opacity"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </>
  );
};
