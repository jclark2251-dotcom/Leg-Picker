import React, { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, Copy, Download, Image as ImageIcon, Loader2, Share2, X } from 'lucide-react';
import {
  copyImageBlobToClipboard,
  copyTextToClipboard,
  downloadSlipPng,
  formatSlipText,
  renderSlipCardPng,
  ShareableSlip,
  shareSlipNative,
  supportsImageClipboard,
  supportsWebShare,
} from '../lib/shareSlip';

interface ShareSlipModalProps {
  slip: ShareableSlip | null;
  defaultDark: boolean;
  onClose: () => void;
}

export const ShareSlipModal: React.FC<ShareSlipModalProps> = ({ slip, defaultDark, onClose }) => {
  const shouldReduceMotion = useReducedMotion();
  const [cardDark, setCardDark] = useState<boolean>(defaultDark);
  const [pngBlob, setPngBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [rendering, setRendering] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ kind: 'text' | 'image' | 'save' | 'share' | 'warn'; msg: string } | null>(
    null
  );

  useEffect(() => {
    setCardDark(defaultDark);
  }, [defaultDark, slip]);

  useEffect(() => {
    if (!slip) {
      setPngBlob(null);
      setPreviewUrl('');
      setFeedback(null);
      return;
    }

    let cancelled = false;
    let objectUrl = '';
    setRendering(true);

    renderSlipCardPng(slip, cardDark)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setPngBlob(blob);
        setPreviewUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) {
          setPngBlob(null);
          setPreviewUrl('');
        }
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [slip, cardDark]);

  useEffect(() => {
    if (!feedback) return;
    const t = window.setTimeout(() => setFeedback(null), 2600);
    return () => window.clearTimeout(t);
  }, [feedback]);

  const formattedText = useMemo(() => (slip ? formatSlipText(slip) : ''), [slip]);
  const canWebShare = supportsWebShare();
  const canImgClip = supportsImageClipboard();

  const handleCopyText = async () => {
    if (!formattedText) return;
    const ok = await copyTextToClipboard(formattedText);
    setFeedback(
      ok
        ? { kind: 'text', msg: 'Text copied to clipboard' }
        : { kind: 'warn', msg: 'Could not copy automatically — select the text above' }
    );
  };

  const handleCopyImage = async () => {
    if (!pngBlob) return;
    const ok = await copyImageBlobToClipboard(pngBlob);
    setFeedback(
      ok
        ? { kind: 'image', msg: 'Ticket image copied' }
        : { kind: 'warn', msg: 'Browser blocked image copy — use Save PNG or Share instead' }
    );
  };

  const handleDownloadPng = () => {
    if (!pngBlob || !slip) return;
    downloadSlipPng(pngBlob, slip.filenameSlug);
    setFeedback({ kind: 'save', msg: 'Saved PNG image' });
  };

  const handleNativeShare = async () => {
    if (!slip) return;
    const res = await shareSlipNative(slip, pngBlob);
    if (res === 'shared') {
      setFeedback({ kind: 'share', msg: 'Shared slip' });
    } else if (res === 'unsupported') {
      setFeedback({ kind: 'warn', msg: 'Direct share unavailable here — copy or save below' });
    }
  };

  return (
    <AnimatePresence>
      {slip && (
        <motion.div
          key="share-slip-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.18, ease: 'easeOut' }}
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            key="share-slip-panel"
            initial={shouldReduceMotion ? { opacity: 0 } : { y: '100%', opacity: 0.92 }}
            animate={{ y: 0, opacity: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { y: '100%', opacity: 0.92 }}
            transition={
              shouldReduceMotion ? { duration: 0.05 } : { duration: 0.26, ease: [0.16, 1, 0.3, 1] }
            }
            className="bg-[#f4f5f8] dark:bg-[#0b0e14] w-full max-w-lg rounded-t-3xl sm:rounded-3xl px-4 pt-3 pb-[calc(18px+env(safe-area-inset-bottom))] max-h-[92vh] overflow-y-auto shadow-2xl border-t sm:border border-slate-200 dark:border-slate-800"
          >
            <div className="w-10 h-1 rounded-full bg-slate-300 dark:bg-slate-700 mx-auto mb-3" />

            <div className="flex items-center justify-between gap-3 mb-3">
              <div>
                <h2 className="font-bold text-base text-slate-900 dark:text-white">Share multi slip</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Export as a ticket card image or formatted text
                </p>
              </div>
              <button
                onClick={onClose}
                aria-label="Close share sheet"
                className="min-w-[40px] min-h-[40px] rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300 active:scale-95 transition-transform"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 mb-2 px-0.5">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Image preview
              </span>
              <div className="grid grid-cols-2 bg-slate-200/80 dark:bg-slate-800 rounded-lg p-0.5 gap-0.5">
                <button
                  type="button"
                  onClick={() => setCardDark(true)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                    cardDark
                      ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Dark
                </button>
                <button
                  type="button"
                  onClick={() => setCardDark(false)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                    !cardDark
                      ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Light
                </button>
              </div>
            </div>

            <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-2 overflow-hidden">
              {rendering && !previewUrl ? (
                <div className="h-48 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
                  <span>Rendering slip card…</span>
                </div>
              ) : previewUrl ? (
                <img
                  src={previewUrl}
                  alt={`${slip.title} multi slip preview`}
                  className="w-full h-auto rounded-xl block"
                />
              ) : (
                <div className="h-32 flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
                  Image preview unavailable on this browser.
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-3">
              {canWebShare && (
                <button
                  type="button"
                  onClick={() => void handleNativeShare()}
                  className="col-span-2 sm:col-span-1 min-h-[46px] px-3 rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md shadow-[#ff5a1f]/20 active:scale-[0.98] transition-transform"
                >
                  <Share2 className="w-4 h-4" />
                  <span>Share</span>
                </button>
              )}

              {canImgClip && (
                <button
                  type="button"
                  onClick={() => void handleCopyImage()}
                  disabled={!pngBlob}
                  className="min-h-[46px] px-3 rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white font-semibold text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-50"
                >
                  {feedback?.kind === 'image' ? (
                    <Check className="w-4 h-4 text-emerald-500" />
                  ) : (
                    <ImageIcon className="w-4 h-4 text-[#ff5a1f]" />
                  )}
                  <span>{feedback?.kind === 'image' ? 'Copied' : 'Copy image'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleDownloadPng}
                disabled={!pngBlob}
                className="min-h-[46px] px-3 rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white font-semibold text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-50"
              >
                {feedback?.kind === 'save' ? (
                  <Check className="w-4 h-4 text-emerald-500" />
                ) : (
                  <Download className="w-4 h-4 text-[#ff5a1f]" />
                )}
                <span>{feedback?.kind === 'save' ? 'Saved' : 'Save PNG'}</span>
              </button>
            </div>

            <div className="mt-4">
              <div className="flex items-center justify-between gap-2 mb-1.5 px-0.5">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Text summary
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText()}
                  className="min-h-[34px] px-3 rounded-lg bg-[#ff5a1f]/12 text-[#ff5a1f] text-xs font-bold inline-flex items-center gap-1.5 active:scale-95 transition-transform"
                >
                  {feedback?.kind === 'text' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{feedback?.kind === 'text' ? 'Copied text' : 'Copy text'}</span>
                </button>
              </div>
              <pre className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3 text-xs leading-relaxed text-slate-800 dark:text-slate-200 whitespace-pre-wrap font-mono-num select-all">
                {formattedText}
              </pre>
            </div>

            {feedback && (
              <div
                className={`mt-2.5 text-center text-xs font-semibold ${
                  feedback.kind === 'warn'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {feedback.msg}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
