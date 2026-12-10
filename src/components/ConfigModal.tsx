import React, { useEffect, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { SavedBet } from '../types';

export type ModalState =
  | { type: 'none' }
  | { type: 'oddsKey'; initial: string }
  | { type: 'sheet'; url: string; token: string }
  | { type: 'bankroll'; initial: number }
  | { type: 'stakePct'; initial: number }
  | { type: 'ntfy'; initial: string }
  | { type: 'editBet'; bet: SavedBet }
  | { type: 'deleteBet'; bet: SavedBet }
  | { type: 'backup'; json: string }
  | { type: 'restore' };

const APPS_SCRIPT_CODE = `// Leg Picker: Google Sheet sync + background alerts (Email, Webhook, or optional ntfy)
const TOKEN = 'pick-a-secret-word';
const ALERT_EMAIL = '';          // optional: your email for alerts with no extra app
const WEBHOOK_URL = '';          // optional: Discord/Slack webhook URL
const NTFY_TOPIC = '';           // optional: ntfy topic if you use the ntfy app
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const GAMELOG = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/';
const TZ = 'Australia/Sydney';
const DIGEST_HOUR = 8;
const STREAK_MIN = 10;
const RANGES = { PTS: [10, 25], AST: [2, 8], REB: [2, 8], '3PM': [1, 3] };

const sh = n => { const s = SpreadsheetApp.getActiveSpreadsheet(); return s.getSheetByName(n) || s.insertSheet(n); };
const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);

function allBets() {
  const d = sh('Data'), n = d.getLastRow();
  return n ? d.getRange(1, 1, n, 1).getValues().map(r => JSON.parse(r[0])) : [];
}

function doGet(e) {
  if (e.parameter.token !== TOKEN) return out({ error: 'bad token' });
  if (e.parameter.action === 'digest') { morningDigest(); return out({ ok: true }); }
  return out({ bets: allBets() });
}

function doPost(e) {
  const d = JSON.parse(e.postData.contents);
  if (d.token !== TOKEN) return out({ error: 'bad token' });
  const data = sh('Data'); data.clear();
  if (d.bets.length) data.getRange(1, 1, d.bets.length, 1).setValues(d.bets.map(b => [JSON.stringify(b)]));
  const s = sh('Bets'); s.clear();
  const rows = [['Date', 'Game', 'Legs', 'Stake', 'Odds', 'Status', 'Profit']];
  d.bets.filter(b => !b.del).forEach(b => rows.push([
    new Date(b.id), b.game,
    b.legs.map(l => l.name + ' ' + l.stat + ' ' + l.line + '+' + (l.res === true ? ' ✓' : l.res === false ? ' ✗' : '')).join(', '),
    b.stake, b.odds, b.status,
    b.status === 'won' ? b.stake * (b.odds - 1) : b.status === 'lost' ? -b.stake : 0
  ]));
  s.getRange(1, 1, rows.length, 7).setValues(rows);
  return out({ ok: true });
}`;

interface ConfigModalProps {
  modal: ModalState;
  onClose: () => void;
  onSaveOddsKey: (key: string) => void;
  onSaveSheet: (url: string, token: string) => void;
  onSaveBankroll: (amount: number) => void;
  onSaveStakePct: (pct: number) => void;
  onSaveNtfy: (topic: string) => void;
  onSaveEditBet: (id: number, stake: number, odds: number) => void;
  onConfirmDeleteBet: (id: number) => void;
  onRestoreBackup: (json: string) => void;
}

export const ConfigModal: React.FC<ConfigModalProps> = ({
  modal,
  onClose,
  onSaveOddsKey,
  onSaveSheet,
  onSaveBankroll,
  onSaveStakePct,
  onSaveNtfy,
  onSaveEditBet,
  onConfirmDeleteBet,
  onRestoreBackup,
}) => {
  const [v1, setV1] = useState('');
  const [v2, setV2] = useState('');
  const [copied, setCopied] = useState(false);
  const [showScript, setShowScript] = useState(false);

  useEffect(() => {
    setCopied(false);
    setShowScript(false);
    if (modal.type === 'oddsKey') setV1(modal.initial);
    else if (modal.type === 'sheet') {
      setV1(modal.url);
      setV2(modal.token);
    } else if (modal.type === 'bankroll') setV1(modal.initial ? String(modal.initial) : '');
    else if (modal.type === 'stakePct') setV1(String(modal.initial));
    else if (modal.type === 'ntfy') setV1(modal.initial);
    else if (modal.type === 'editBet') {
      setV1(String(modal.bet.stake));
      setV2(String(modal.bet.odds));
    } else if (modal.type === 'backup') setV1(modal.json);
    else if (modal.type === 'restore') setV1('');
  }, [modal]);

  if (modal.type === 'none') return null;

  const copyText = async (txt: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // user can select text directly
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-t-3xl sm:rounded-3xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 pb-[calc(20px+env(safe-area-inset-bottom))] shadow-2xl max-h-[88vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-lg font-bold text-slate-900 dark:text-white">
            {modal.type === 'oddsKey' && 'Odds API key'}
            {modal.type === 'sheet' && 'Google Sheet sync'}
            {modal.type === 'bankroll' && 'Starting bankroll'}
            {modal.type === 'stakePct' && 'Stake per game'}
            {modal.type === 'ntfy' && 'Lock-screen alerts (ntfy)'}
            {modal.type === 'editBet' && 'Edit bet'}
            {modal.type === 'deleteBet' && 'Delete bet'}
            {modal.type === 'backup' && 'Backup JSON'}
            {modal.type === 'restore' && 'Restore backup'}
          </h3>
          <button
            onClick={onClose}
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {modal.type === 'oddsKey' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSaveOddsKey(v1);
              onClose();
            }}
            className="space-y-4"
          >
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Paste your Odds API key. It stays on this device only.
            </p>
            <input
              type="text"
              value={v1}
              onChange={(e) => setV1(e.target.value)}
              placeholder="Paste Odds API key"
              className="w-full h-12 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3.5 text-sm font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Save key
              </button>
            </div>
          </form>
        )}

        {modal.type === 'sheet' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSaveSheet(v1, v2);
              onClose();
            }}
            className="space-y-3.5"
          >
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Connect your deployed Google Apps Script web app URL and secret word to sync bets and run the morning digest.
            </p>
            <div>
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                Web app URL
              </label>
              <input
                type="url"
                value={v1}
                onChange={(e) => setV1(e.target.value)}
                placeholder="https://script.google.com/macros/s/.../exec"
                className="w-full h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-sm text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                Secret word (TOKEN in script)
              </label>
              <input
                type="text"
                value={v2}
                onChange={(e) => setV2(e.target.value)}
                placeholder="Secret word"
                className="w-full h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-sm text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
              />
            </div>

            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowScript((s) => !s)}
                className="text-xs font-semibold text-[#ff5a1f] hover:underline"
              >
                {showScript ? 'Hide Apps Script code' : 'View / copy Google Apps Script code'}
              </button>
              {showScript && (
                <div className="mt-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      Full script is also in apps-script/leg-picker-script.gs
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText(APPS_SCRIPT_CODE)}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-[#ff5a1f]"
                    >
                      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="text-[11px] font-mono-num text-slate-700 dark:text-slate-300 overflow-x-auto max-h-40 whitespace-pre">
                    {APPS_SCRIPT_CODE}
                  </pre>
                </div>
              )}
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Save & Sync
              </button>
            </div>
          </form>
        )}

        {modal.type === 'bankroll' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSaveBankroll(parseFloat(v1) || 0);
              onClose();
            }}
            className="space-y-4"
          >
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Starting bankroll in $ (what you began with). Leave blank to clear.
            </p>
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              value={v1}
              onChange={(e) => setV1(e.target.value)}
              placeholder="e.g. 500"
              className="w-full h-12 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3.5 text-base font-semibold font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Save
              </button>
            </div>
          </form>
        )}

        {modal.type === 'stakePct' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSaveStakePct(parseFloat(v1) || 2);
              onClose();
            }}
            className="space-y-4"
          >
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Stake per game as a % of your balance (for example 2).
            </p>
            <input
              type="number"
              inputMode="decimal"
              step="0.1"
              min="0.1"
              max="100"
              value={v1}
              onChange={(e) => setV1(e.target.value)}
              className="w-full h-12 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3.5 text-base font-semibold font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Save
              </button>
            </div>
          </form>
        )}

        {modal.type === 'ntfy' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSaveNtfy(v1);
              onClose();
            }}
            className="space-y-4"
          >
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Enter your ntfy topic name (matching your Apps Script). Leave blank to remove it. Saving a topic sends a test alert.
            </p>
            <input
              type="text"
              value={v1}
              onChange={(e) => setV1(e.target.value)}
              placeholder="e.g. leg-picker-k39fj20dkq"
              className="w-full h-12 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3.5 text-sm font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Save & Test
              </button>
            </div>
          </form>
        )}

        {modal.type === 'editBet' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSaveEditBet(modal.bet.id, parseFloat(v1) || 0, parseFloat(v2) || modal.bet.odds);
              onClose();
            }}
            className="space-y-3.5"
          >
            <div className="text-sm font-medium text-slate-600 dark:text-slate-300">{modal.bet.game}</div>
            <div>
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">Stake $</label>
              <input
                type="number"
                inputMode="decimal"
                step="0.01"
                value={v1}
                onChange={(e) => setV1(e.target.value)}
                className="w-full h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-base font-semibold font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">Odds</label>
              <input
                type="number"
                inputMode="decimal"
                step="0.01"
                value={v2}
                onChange={(e) => setV2(e.target.value)}
                className="w-full h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-base font-semibold font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
              />
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Save changes
              </button>
            </div>
          </form>
        )}

        {modal.type === 'deleteBet' && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Delete your saved bet on <strong>{modal.bet.game}</strong>?
            </p>
            <div className="flex gap-2">
              <button
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  onConfirmDeleteBet(modal.bet.id);
                  onClose();
                }}
                className="flex-1 min-h-[46px] rounded-2xl bg-rose-600 text-white text-sm font-bold"
              >
                Delete
              </button>
            </div>
          </div>
        )}

        {modal.type === 'backup' && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Copy this backup text and store it somewhere safe like Notes.
            </p>
            <textarea
              readOnly
              value={v1}
              rows={5}
              onFocus={(e) => e.target.select()}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] p-3 text-xs font-mono-num text-slate-800 dark:text-slate-200"
            />
            <div className="flex gap-2">
              <button
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Close
              </button>
              <button
                onClick={() => copyText(v1)}
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center justify-center gap-1.5"
              >
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copied ? 'Copied' : 'Copy backup'}
              </button>
            </div>
          </div>
        )}

        {modal.type === 'restore' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onRestoreBackup(v1);
              onClose();
            }}
            className="space-y-4"
          >
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Paste your JSON backup below to merge bets onto this device.
            </p>
            <textarea
              value={v1}
              onChange={(e) => setV1(e.target.value)}
              rows={5}
              placeholder="Paste backup JSON here..."
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] p-3 text-xs font-mono-num text-slate-800 dark:text-slate-200 focus:outline-2 focus:outline-[#ff5a1f]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 min-h-[46px] rounded-2xl bg-[#ff5a1f] text-white text-sm font-bold"
              >
                Restore
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
