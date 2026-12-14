// Leg Picker: Google Sheet sync + background alerts (Email, Webhook, or optional ntfy)
const TOKEN = 'pick-a-secret-word';              // must match the secret word in the app
const ALERT_EMAIL = '';                          // optional: your email address for alerts with no extra app
const WEBHOOK_URL = '';                          // optional: Discord/Slack webhook URL for instant push alerts
const NTFY_TOPIC = '';                           // optional: ntfy topic if you use the ntfy app
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const GAMELOG = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/';
const TZ = 'Australia/Sydney';
const DIGEST_HOUR = 8;     // morning digest time (24h, Sydney time)
const STREAK_MIN = 10;     // hot streaks: games in a row to count
const RANGES = { PTS: [10, 25], AST: [2, 8], REB: [2, 8], '3PM': [1, 3], BLK: [1, 3], STL: [1, 3] };

const sh = n => { const s = SpreadsheetApp.getActiveSpreadsheet(); return s.getSheetByName(n) || s.insertSheet(n); };
const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);

function allBets() {
  const d = sh('Data'), n = d.getLastRow();
  return n ? d.getRange(1, 1, n, 1).getValues().map(r => JSON.parse(r[0])) : [];
}

// ---------- Sheet sync (used by the app) ----------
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
}

// ---------- Background alerts (no third-party app required if using Email) ----------
function push(title, msg, tags) {
  if (ALERT_EMAIL) {
    MailApp.sendEmail(ALERT_EMAIL, 'Leg Picker: ' + title, msg);
  }
  if (WEBHOOK_URL) {
    UrlFetchApp.fetch(WEBHOOK_URL, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ content: '**' + title + '**\n' + msg, text: '*' + title + '*\n' + msg }),
      muteHttpExceptions: true
    });
  }
  if (NTFY_TOPIC) {
    UrlFetchApp.fetch('https://ntfy.sh/' + NTFY_TOPIC, {
      method: 'post', payload: msg, headers: { Title: title, Tags: tags || 'basketball' }, muteHttpExceptions: true
    });
  }
}

function box(eid) {
  const r = UrlFetchApp.fetch(ESPN + '/summary?event=' + eid, { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return null;
  const j = JSON.parse(r.getContentText());
  const t = (((j.header || {}).competitions || [{}])[0].status || {}).type || {};
  const m = {};
  ((j.boxscore || {}).players || []).forEach(tm => {
    const st = (tm.statistics || [])[0]; if (!st) return;
    const L = st.labels || [], ix = k => L.indexOf(k);
    (st.athletes || []).forEach(a => {
      const x = a.stats || [];
      m[String(a.athlete.id)] = { dnp: !x.length, PTS: +x[ix('PTS')] || 0, AST: +x[ix('AST')] || 0, REB: +x[ix('REB')] || 0,
        '3PM': parseInt(String(x[ix('3PT')]).split('-')[0]) || 0, BLK: +x[ix('BLK')] || 0, STL: +x[ix('STL')] || 0 };
    });
  });
  return { done: t.completed === true || t.state === 'post', m: m };
}

function checkBets() {
  const now = Date.now();
  const pend = allBets().filter(x => !x.del && x.status === 'pending' && x.eid && x.start &&
    new Date(x.start).getTime() <= now && new Date(x.start).getTime() >= now - 10 * 3600e3);
  if (!pend.length) return;
  const props = PropertiesService.getScriptProperties();
  const sent = JSON.parse(props.getProperty('sent') || '[]');
  const once = k => { if (sent.indexOf(k) >= 0) return false; sent.push(k); return true; };
  const cache = {};
  pend.forEach(x => {
    const b = cache[x.eid] || (cache[x.eid] = box(x.eid)); if (!b) return;
    let hit = 0;
    x.legs.forEach((l, i) => {
      const a = b.m[l.pid];
      if (a && !a.dnp && a[l.stat] >= l.line) {
        hit++;
        if (once(x.id + '|' + i)) push('Leg hit', l.name + ' ' + l.stat + ' ' + l.line + '+ (now ' + a[l.stat] + ')', 'white_check_mark');
      }
    });
    if (hit && hit === x.legs.length && once(x.id + '|all')) push('Every leg has hit', x.game + ' is looking good. Waiting for the final buzzer.', 'tada');
    if (b.done && once(x.id + '|final')) {
      const played = x.legs.filter(l => { const a = b.m[l.pid]; return a && !a.dnp; });
      const miss = played.filter(l => b.m[l.pid][l.stat] < l.line).map(l => l.name + ' ' + l.stat + ' ' + l.line + '+ (got ' + b.m[l.pid][l.stat] + ')');
      if (!played.length) push('Bet void', x.game + ': none of your players played', 'warning');
      else push(miss.length ? 'Bet lost' : 'Bet won', x.game + (miss.length ? ': ' + miss.join(', ') : ': every leg hit'), miss.length ? 'x' : 'moneybag');
    }
  });
  props.setProperty('sent', JSON.stringify(sent.slice(-250)));
}

// ---------- Morning digest ----------
const ymd = d => Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
function fetchAllJ(urls) {
  const res = [];
  for (let i = 0; i < urls.length; i += 40) {
    UrlFetchApp.fetchAll(urls.slice(i, i + 40).map(u => ({ url: u, muteHttpExceptions: true })))
      .forEach(r => res.push(r.getResponseCode() === 200 ? JSON.parse(r.getContentText()) : null));
  }
  return res;
}
function parseLog(j) {
  const L = j.labels || [], ix = k => L.indexOf(k), ev = j.events || {}, m = [];
  (j.seasonTypes || []).forEach(st => (st.categories || []).forEach(c => (c.events || []).forEach(e => {
    const s = e.stats || [], min = parseFloat(s[ix('MIN')]); if (!(min > 0)) return;
    m.push({ d: (ev[e.eventId] || {}).gameDate || '', MIN: min, PTS: +s[ix('PTS')] || 0, AST: +s[ix('AST')] || 0, REB: +s[ix('REB')] || 0,
      '3PM': parseInt(String(s[ix('3PT')]).split('-')[0]) || 0, BLK: +s[ix('BLK')] || 0, STL: +s[ix('STL')] || 0 });
  })));
  return m.sort((a, b) => b.d.localeCompare(a.d));
}
function morningDigest() {
  const today = ymd(new Date()), prev = ymd(new Date(Date.now() - 864e5));
  const seen = {}, ev = [];
  fetchAllJ([prev, today].map(d => ESPN + '/scoreboard?dates=' + d.replace(/-/g, ''))).forEach(j => j && (j.events || []).forEach(e => {
    if (seen[e.id]) return; seen[e.id] = 1;
    if (e.status.type.completed || ymd(new Date(e.date)) !== today) return;
    ev.push(e);
  }));
  ev.sort((a, b) => new Date(a.date) - new Date(b.date));
  if (!ev.length) { push('Morning digest', 'No NBA games start today.', 'calendar'); return; }
  const lines = ['Games today (' + ev.length + '):'];
  ev.forEach(e => lines.push('- ' + e.shortName + '  ' + Utilities.formatDate(new Date(e.date), TZ, 'h:mm a')));

  const inj = {};
  const ij = fetchAllJ([ESPN + '/injuries'])[0];
  ij && (ij.injuries || []).forEach(tm => (tm.injuries || []).forEach(i => { inj[String(i.athlete && i.athlete.id)] = i.status || ''; }));

  const teams = [];
  ev.forEach(e => e.competitions[0].competitors.forEach(c => teams.push({ id: c.team.id, abbr: c.team.abbreviation })));
  const players = [];
  fetchAllJ(teams.map(t => ESPN + '/teams/' + t.id + '/roster')).forEach((r, k) => r && (r.athletes || []).forEach(a => {
    const id = String(a.id); if (!/out/i.test(inj[id] || '')) players.push({ id: id, name: a.displayName, team: teams[k].abbr });
  }));
  const rows = [];
  fetchAllJ(players.map(p => GAMELOG + p.id + '/gamelog')).forEach((j, i) => {
    if (!j) return;
    const m = parseLog(j).slice(0, 20);
    if (m.length < 5 || m.reduce((a, g) => a + g.MIN, 0) / m.length < 12) return;
    for (const s in RANGES) {
      const v = m.map(g => g[s]);
      for (let t = RANGES[s][1]; t >= RANGES[s][0]; t--) {
        let k = 0; while (k < v.length && v[k] >= t) k++;
        if (k >= STREAK_MIN) { rows.push({ name: players[i].name, team: players[i].team, s: s, t: t, k: k }); break; }
      }
    }
  });
  rows.sort((a, b) => b.k - a.k || b.t - a.t);
  lines.push('', 'Hot streaks (' + STREAK_MIN + '+ in a row):');
  if (rows.length) rows.slice(0, 8).forEach(r => lines.push('- ' + r.name + ' (' + r.team + ') ' + r.s + ' ' + r.t + '+, ' + (r.k >= 20 ? '20+' : r.k) + ' straight'));
  else lines.push('- None today');

  const done = {}, watch = [], cutoff = Date.now() - 60 * 864e5;
  allBets().filter(x => !x.del && x.id >= cutoff).forEach(x => x.legs.forEach(l => {
    if (done[l.pid]) return; done[l.pid] = 1;
    const st = inj[String(l.pid)]; if (st) watch.push(l.name + ' (' + st + ')');
  }));
  lines.push('', 'Injury watch (players you have bet on):');
  lines.push(watch.length ? '- ' + watch.join('\n- ') : '- All clear');
  push('Morning digest', lines.join('\n'), 'sunrise');
}

// Run this ONCE from the editor: switches on the 5-minute bet alerts and the daily digest.
function setupTrigger() {
  ScriptApp.getProjectTriggers().filter(t => ['checkBets', 'morningDigest'].indexOf(t.getHandlerFunction()) >= 0).forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkBets').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('morningDigest').timeBased().atHour(DIGEST_HOUR).everyDays(1).inTimezone(TZ).create();
}
