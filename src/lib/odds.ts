import { Bookmaker, CandidateLeg, StatKey, TeamInfo } from '../types';

export const MARKET_KEYS: Record<StatKey, string> = {
  PTS: 'player_points_alternate',
  AST: 'player_assists_alternate',
  REB: 'player_rebounds_alternate',
  '3PM': 'player_threes_alternate',
};

export function normalizePlayerName(s: string): string {
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z ]/g, '')
    .replace(/ (jr|sr|ii|iii|iv)$/, '')
    .trim();
}

interface OddsEvent {
  id: string;
  home_team: string;
  away_team: string;
}

interface OddsResponse {
  bookmakers?: Bookmaker[];
}

export async function fetchEventOdds(apiKey: string, teams: TeamInfo[]): Promise<Bookmaker[]> {
  const evRes = await fetch(`https://api.the-odds-api.com/v4/sports/basketball_nba/events?apiKey=${encodeURIComponent(apiKey)}`);
  if (!evRes.ok) throw new Error(`${evRes.status} fetching events`);
  const evs = (await evRes.json()) as OddsEvent[];
  const ev = evs.find((e) => teams.some((t) => t.name === e.home_team) && teams.some((t) => t.name === e.away_team));
  if (!ev) throw new Error('this game is not in the odds feed yet');

  const mk = Object.values(MARKET_KEYS).join(',');
  const oddsRes = await fetch(
    `https://api.the-odds-api.com/v4/sports/basketball_nba/events/${ev.id}/odds?regions=au&markets=${mk}&oddsFormat=decimal&apiKey=${encodeURIComponent(apiKey)}`
  );
  if (!oddsRes.ok) throw new Error(`${oddsRes.status} fetching odds`);
  const data = (await oddsRes.json()) as OddsResponse;
  return data.bookmakers || [];
}

export function applyBookmakerPrices(
  cands: CandidateLeg[],
  bookmaker: Bookmaker
): { nextCands: CandidateLeg[]; pricedCount: number } {
  let pricedCount = 0;
  const nextCands = cands.map((c) => {
    const m = bookmaker.markets.find((x) => x.key === MARKET_KEYS[c.stat]);
    const prices: Record<number, number> = {};
    if (m) {
      m.outcomes
        .filter((o) => o.name === 'Over' && normalizePlayerName(o.description) === normalizePlayerName(c.name))
        .forEach((o) => {
          prices[Math.round(o.point + 0.5)] = o.price;
        });
    }
    const odds = prices[c.sel] || 0;
    if (odds) pricedCount++;
    return { ...c, prices, odds };
  });
  return { nextCands, pricedCount };
}
