import React, { useState } from 'react';
import { Check, Copy, KeyRound, ShieldAlert, Sparkles, X } from 'lucide-react';

export const EncryptionKeyGeneratorModal: React.FC<{
  open: boolean;
  onClose: () => void;
}> = ({ open, onClose }) => {
  const [hexKey, setHexKey] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [copied, setCopied] = useState<boolean>(false);

  if (!open) return null;

  const handleGenerate = () => {
    setErrorMsg('');
    setHexKey('');
    setCopied(false);

    try {
      if (typeof window === 'undefined' || !window.crypto || typeof window.crypto.getRandomValues !== 'function') {
        throw new Error('Cryptographically secure random number generation is not available in this environment.');
      }

      const bytes = new Uint8Array(32);
      window.crypto.getRandomValues(bytes);

      let hex = '';
      for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }

      if (hex.length !== 64) {
        throw new Error('Generated key length mismatch.');
      }

      setHexKey(hex);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate secure random key.');
    }
  };

  const handleCopy = async () => {
    if (!hexKey) return;
    try {
      await navigator.clipboard.writeText(hexKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="encryption-gen-title"
    >
      <div className="w-full max-w-lg rounded-3xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 shadow-2xl space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <KeyRound className="w-6 h-6" />
            </div>
            <div>
              <h2 id="encryption-gen-title" className="text-lg font-extrabold text-slate-900 dark:text-white">
                TOKEN_ENCRYPTION_KEY Generator
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Secure 256-bit AES-GCM key utility for Cloudflare Workers
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close generator"
            className="min-w-[36px] min-h-[36px] rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-500 hover:text-slate-900 dark:hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-3.5 flex items-start gap-3 text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div>
            <strong>Private &amp; Confidential:</strong> This key grants access to decrypt user tokens on your Cloudflare Worker. Keep it strictly private. It is generated entirely in your browser memory and is never transmitted, saved, or logged.
          </div>
        </div>

        <div className="space-y-3">
          <button
            type="button"
            onClick={handleGenerate}
            className="w-full min-h-[46px] rounded-2xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm shadow-md shadow-[#ff5a1f]/20 hover:opacity-95 inline-flex items-center justify-center gap-2"
          >
            <Sparkles className="w-4 h-4" />
            <span>Generate 32-Byte Hex Key</span>
          </button>

          {errorMsg && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-500/25 p-3 text-xs font-medium text-rose-600 dark:text-rose-400">
              {errorMsg}
            </div>
          )}

          {hexKey && (
            <div className="space-y-2 pt-1">
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400">
                Generated 64-character hex key (TOKEN_ENCRYPTION_KEY)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={hexKey}
                  onFocus={(e) => e.target.select()}
                  className="w-full h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-xs font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="shrink-0 min-h-[44px] px-4 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold inline-flex items-center gap-1.5"
                >
                  {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="pt-2 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Close Utility
          </button>
        </div>
      </div>
    </div>
  );
};
