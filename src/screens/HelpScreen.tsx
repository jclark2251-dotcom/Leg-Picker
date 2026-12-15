import React from 'react';
import { ChevronRight } from 'lucide-react';

interface HelpScreenProps {
  isAdmin?: boolean;
  logs: string[];
  onClearLogs: () => void;
}

export const HelpScreen: React.FC<HelpScreenProps> = ({ isAdmin = false, logs, onClearLogs }) => {
  const detailsCls =
    'rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 overflow-hidden group';
  const summaryCls =
    'list-none cursor-pointer px-4 py-3.5 font-semibold text-[15px] text-slate-900 dark:text-white flex items-center justify-between gap-2';
  const bodyCls = 'px-4 pb-4 text-sm leading-relaxed text-slate-600 dark:text-slate-300 space-y-2';

  return (
    <div className="space-y-2.5 max-w-2xl mx-auto">
      <div className="text-xs text-slate-500 dark:text-slate-400 px-1 mb-1">Tap a topic to open it.</div>

      <details open className={detailsCls}>
        <summary className={summaryCls}>
          <span>Quick start: your daily routine</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ol className="list-decimal pl-5 space-y-1.5">
            <li>
              <strong>Home</strong> shows today&apos;s games in Sydney time. Tap one, or use the <strong>Picks</strong>{' '}
              tab.
            </li>
            <li>
              <strong>Who&apos;s out:</strong> red names are ruled out by ESPN. Tap anyone else who is out. Dashed names
              are questionable, so tap them to treat them as out.
            </li>
            <li>
              Tap <strong>Find legs</strong>. The page checks every player&apos;s recent games.
            </li>
            <li>
              On <strong>Legs</strong>, tap <strong>Get odds</strong> or type Sportsbet&apos;s odds by hand. It checks
              exact lines first and automatically matches a <code>.5</code>-lower line (such as Over 6.5 for 7+) or
              standard Over/Under player props when needed. Leave odds blank for legs Sportsbet doesn&apos;t offer.
            </li>
            <li>
              Tap <strong>Build</strong> to automatically create as many valid multis as possible, or tap{' '}
              <strong>+ Add</strong> on legs (including across matchups) and then <strong>Build from my picks</strong>.
            </li>
            <li>
              Enter your stake and Sportsbet&apos;s real price, then tap <strong>Save this bet</strong>. Place the bet
              in Sportsbet yourself.
            </li>
            <li>
              Follow it on the <strong>Bets</strong> tab. It settles on its own when the game ends.
            </li>
          </ol>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Who&apos;s out and Find legs</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <p>
            For every player, the page checks his last 5 games, and his last 5 games with your out players missing. A leg
            only shows if he cleared the line in all of them.
          </p>
          <p>
            Lines checked: points 10 to 25, assists 2 to 8, rebounds 2 to 8, threes 1 to 3, blocks 1 to 3, and steals 1
            to 3.
          </p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Streak 7+ vs Watch only (5–6):</strong> strong 7+ game streaks live on the main tab, while 5–6
              game streaks sit under <strong>Watch only (5–6)</strong> so the list stays easy to scan.
            </li>
            <li>
              <strong>Flag when fewer games:</strong> players with fewer games without your out players than this get a
              &quot;small sample&quot; tag instead of being hidden.
            </li>
            <li>
              <strong>Minimum minutes:</strong> set to Any to include bench players. Raise it to cut them out.
            </li>
          </ul>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Reading a leg card</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Line buttons:</strong> swipe sideways. These are the lines he cleared every time. The darkest one
              is selected.
            </li>
            <li>
              <strong>Last 5 / Out:</strong> his stat in each recent game, and in games with your out players missing.
            </li>
            <li>
              <strong>🔥 streak:</strong> games in a row at that line. It shows from 6, and turns green at your streak
              setting (10 by default).
            </li>
            <li>
              <strong>Amber or red tags:</strong> questionable or ruled out, back-to-back, or blowout risk (a spread of
              10 or more).
            </li>
            <li>
              <strong>&quot;BOS allow +18% PTS&quot;:</strong> how the opponent&apos;s defence compares with a typical
              team. Green is soft, red is tough.
            </li>
            <li>
              <strong>History:</strong> your own past results on that kind of leg. Red means it has been losing for you.
            </li>
          </ul>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>{isAdmin ? 'Odds and credits' : 'Live odds'}</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          {isAdmin ? (
            <>
              <p>
                Tap <strong>Get odds</strong> on the Legs screen and pick a bookmaker from the dropdown. Live odds use
                the free tier (500 credits per month) through the server&apos;s 10-minute shared cache, checking your exact
                line first, then any <code>.5</code>-lower line (such as Over 6.5 for 7+) and standard Over/Under player
                props when alternate lines are unavailable. You can still type or edit odds by hand.
              </p>
              <ul className="list-disc pl-5 space-y-1.5">
                <li>
                  Each person can be assigned their own server-side key so hitting your 500/month limit never uses anyone
                  else&apos;s credits.
                </li>
                <li>
                  Finding the game event list costs 0 credits; each stat market with legs costs 1 credit (up to 6 stat
                  categories per game: PTS, AST, REB, 3PM, BLK, STL).
                </li>
                <li>
                  The 10-minute cache is still shared—if someone else just checked a game, everyone gets those prices
                  for 0 credits.
                </li>
                <li>Switching bookmaker is free, and Admin Settings tracks remaining monthly credits for your key.</li>
              </ul>
            </>
          ) : (
            <p>
              Tap <strong>Get odds</strong> on the Legs screen and pick a bookmaker from the dropdown to fill in live
              prices. Exact lines are checked first, followed automatically by any <code>.5</code>-lower line (such as
              Over 6.5 for 7+) or standard Over/Under player prop markets. You can also type or edit Sportsbet odds by
              hand at any time.
            </p>
          )}
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Building multis</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <p>
            <strong>Automatic:</strong> tap <strong>Build</strong> to automatically generate as many valid multis as
            possible (from 3 up to your Max legs setting—4 by default, adjustable next to Build or in Settings) without
            using any leg twice (preferring different players inside each multi)—none under $1.20, aiming for $2.50 or
            more combined. The strongest legs go in first, and a longer streak wins a close call.
          </p>
          <p>
            Players ruled out are skipped, and so are legs your history says to avoid (you can turn that off in
            Settings). After you have saved 3 bets, the target allows for Sportsbet&apos;s usual price cut.
          </p>
          <p>
            <strong>Manual &amp; multi-game slips:</strong> tap <strong>+ Add</strong> on any legs, from any tab, then{' '}
            <strong>Build from my picks</strong>. Use <strong>Add from another game</strong> on the slip to combine legs
            across different matchups. There are no limits, just warnings.
          </p>
          <p>
            On the slip, check the stake and type Sportsbet&apos;s actual price, then <strong>Save this bet</strong>.
            With several multis, <strong>Save all multis</strong> saves them together.
          </p>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Confidence and stake sizing</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <p>
            Each multi gets a High, Medium or Low confidence rating. It looks at margins above the line, streaks, small
            samples, injuries, defence, back-to-backs and your own history, and the weakest leg counts extra.
          </p>
          <p>
            With a bankroll set, the suggested stake runs from half to one and a half times your normal stake, depending
            on confidence. It is capped at 1.5 times your stake percentage. Turn this off in Settings for flat stakes.
          </p>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Saving and tracking bets</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              The <strong>Bets</strong> tab updates every 45 seconds while the app is open. A leg turns 🟢 once it hits,
              with a progress bar until then.
            </li>
            <li>
              The tag reads <strong>LIVE 1/2</strong> while games run, and <strong>ALL HIT</strong> when every leg is
              in.
            </li>
            <li>
              When the game ends the bet settles by itself. Tap <strong>Check results</strong> to do it now. ✅ is a
              hit, ❌ a miss, with the real number.
            </li>
            <li>
              ⚪ means a player did not play, or you can tap <strong>Scratch / Out</strong> (and <strong>Unvoid</strong>)
              on any individual leg to adjust remaining odds automatically. If every leg is scratched/DNP, the bet settles
              as <strong>Void (Refund)</strong>.
            </li>
            <li>
              <strong>Won, Lost, Pending, Edit, Share, Delete</strong> let you adjust odds or stake, export a slip image
              or text summary, or manage saved bets anytime.
            </li>
          </ul>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Stats explained</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Balance over time:</strong> your balance after each settled bet, with best and worst runs.
            </li>
            <li>
              <strong>vs odds:</strong> your hit rate minus the chance the odds implied. Above zero means you beat the
              price.
            </li>
            <li>
              <strong>What your results suggest:</strong> groups of legs that keep losing or winning for you, once there
              are enough legs.
            </li>
            <li>
              <strong>Price check:</strong> how much Sportsbet pays compared with simply multiplying the legs.
            </li>
            <li>
              <strong>By stat, odds, streak, margin, confidence:</strong> where your wins come from. Small samples are
              noisy, so wait for about 20 legs before trusting them.
            </li>
          </ul>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Bankroll and staking</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <p>
            Set your starting bankroll and stake percentage under <strong>Settings → Bankroll</strong>. Your balance is
            your starting bankroll plus settled profit and loss. Top-ups are not counted, so change the starting
            bankroll if you add funds.
          </p>
          <p>Home shows your balance and how much is at risk on pending bets.</p>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Alerts and notifications</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>In-app alerts:</strong> a banner and beep when a leg hits or a bet settles, while the app is open.
            </li>
            <li>
              <strong>Background push alerts:</strong> add Leg Picker to your Home Screen (iOS 16.4+ Safari Share → Add to
              Home Screen, or Android/Desktop), sign in, and turn on <strong>Background push on this device</strong> in
              Settings to get lock-screen notifications even when the app is closed.
            </li>
            <li>
              <strong>Alert choices:</strong> toggle Player target reached, Every leg has hit, Player unavailable, Bet
              automatically won, Bet automatically lost, Bet voided / refunded, and Weekly review ready individually in
              Settings.
            </li>
            {isAdmin && (
              <li>
                <strong>Legacy Apps Script / ntfy:</strong> optional fallback settings remain inside Admin &amp;
                Diagnostics in Settings.
              </li>
            )}
          </ul>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Home: hot streaks and weekly review</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <p>
            <strong>Hot streaks:</strong> tap <strong>Scan today&apos;s games</strong>. It lists players who cleared a
            line 5, 7, 10 or 15 games in a row, with the highest line each one cleared. Tap a player to open his game.
          </p>
          <p>
            <strong>Weekly review:</strong> tap the card to open it. It covers last week or this week, with your
            results, best and weakest groups and tips. It opens by itself on Mondays.
          </p>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Account, sync and export</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Cloud sync &amp; Keep me signed in:</strong> sign in with Google in Settings (or top-right) to sync
              your bets and preferences across devices. Keep <strong>Keep me signed in</strong> enabled to stay signed
              in between visits, or turn it off to sign out when the browser tab closes.
            </li>
            <li>
              <strong>Biometric app lock (optional):</strong> enable Face ID, Touch ID, or device passkey lock in
              Settings with <strong>Require when opening app</strong>, <strong>Auto-lock after leaving app</strong>, or{' '}
              <strong>Lock app now</strong>.
            </li>
            <li>
              <strong>Export bets (CSV):</strong> download your saved bets and leg results for a spreadsheet in Settings.
            </li>
            {isAdmin && (
              <li>
                <strong>Shadow leg log (CSV):</strong> available in Admin &amp; Diagnostics in Settings.
              </li>
            )}
            <li>The Home Screen app and Safari store local data separately. Sign in to sync before deleting the app.</li>
          </ul>
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Troubleshooting</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Games won&apos;t load:</strong> check your connection and tap ↻. ESPN is sometimes down for a few
              minutes.
            </li>
            <li>
              <strong>A game is missing:</strong> dates use Sydney time. A game that tips off tomorrow Sydney time shows
              tomorrow.
            </li>
            <li>
              <strong>&quot;No legs hit every game&quot;:</strong> untick a player from the out list and set minimum
              minutes to Any.
            </li>
            <li>
              <strong>Get odds fails:</strong> the game&apos;s props may not be posted yet, or you may need to sign in
              first. You can always type odds by hand.
            </li>
            <li>
              <strong>Logos or photos missing:</strong> they come from ESPN and are hidden if they can&apos;t load.
              Photos can be turned off in Settings.
            </li>
            <li>
              <strong>A bet won&apos;t settle:</strong> wait for ESPN&apos;s final box score, then tap Check results.
              Otherwise tap Won or Lost.
            </li>
          </ul>
          {isAdmin && (
            <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Debug log:
                </span>
                {logs.length > 0 && (
                  <button onClick={onClearLogs} className="text-xs font-semibold text-[#ff5a1f]">
                    Clear
                  </button>
                )}
              </div>
              <pre className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400 whitespace-pre-wrap break-all">
                {logs.length ? logs.join('\n') : 'No errors logged.'}
              </pre>
            </div>
          )}
        </div>
      </details>

      <details className={detailsCls}>
        <summary className={summaryCls}>
          <span>Glossary</span>
          <ChevronRight className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-90 shrink-0" />
        </summary>
        <div className={bodyCls}>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Margin:</strong> his weakest recent game divided by the line. 1.5x means even his worst game
              cleared it by half.
            </li>
            <li>
              <strong>Streak:</strong> games in a row he cleared the line.
            </li>
            <li>
              <strong>With-out:</strong> games where your selected out players did not play.
            </li>
            <li>
              <strong>Simple multiply:</strong> the leg odds multiplied together. Sportsbet&apos;s same game multi price
              is usually lower.
            </li>
            <li>
              <strong>Hot Legs:</strong> Sportsbet&apos;s list of lines based on a player&apos;s last 5 games.
            </li>
            <li>
              <strong>Void leg:</strong> a leg removed because the player did not play.
            </li>
          </ul>
        </div>
      </details>

      <div className="text-center text-xs text-slate-500 dark:text-slate-400 py-3">
        Leg Picker · your bets stay on this phone unless you sync them
      </div>
    </div>
  );
};
