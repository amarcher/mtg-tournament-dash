/**
 * Team-draft pairings — pure functions. No DB, no IO.
 *
 * Each round pairs every team-A player against a team-B player they haven't
 * faced, so over |team| rounds the cross-team round robin completes. Derived
 * from history rather than a fixed rotation, so an organizer who swapped
 * seats by hand in an earlier round still gets a valid remainder.
 *
 * Backtracking over the bipartite matchings minimises the rematch count
 * (zero whenever the history allows it). If the teams are unequal — someone
 * dropped mid-event — the surplus players on the larger team take byes.
 */
import type { PairingResult, PairingOptions } from "./swiss";
import type { TeamSide } from "../team-draft";

export interface TeamPlayer {
  playerId: string;
  /** Player ids already faced in this event. */
  opponentsFaced: string[];
}

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function timesFaced(a: TeamPlayer, b: TeamPlayer): number {
  let n = 0;
  for (const id of a.opponentsFaced) if (id === b.playerId) n++;
  return n;
}

function findMinRematchMatching(
  left: TeamPlayer[],
  right: TeamPlayer[]
): Array<[TeamPlayer, TeamPlayer | null]> {
  let best: Array<[TeamPlayer, TeamPlayer | null]> | null = null;
  let bestCost = Infinity;

  function recurse(
    i: number,
    used: Set<string>,
    pairs: Array<[TeamPlayer, TeamPlayer | null]>,
    cost: number
  ) {
    if (cost >= bestCost) return;
    if (i === left.length) {
      best = pairs.slice();
      bestCost = cost;
      return;
    }
    const a = left[i];
    const slotsLeft = left.length - i;
    const partnersLeft = right.length - used.size;
    // Only hand out a bye when there aren't enough right-side players for
    // the remaining left-side players.
    if (partnersLeft < slotsLeft) {
      recurse(i + 1, used, [...pairs, [a, null]], cost);
    }
    for (const b of right) {
      if (used.has(b.playerId)) continue;
      used.add(b.playerId);
      recurse(i + 1, used, [...pairs, [a, b]], cost + timesFaced(a, b));
      used.delete(b.playerId);
    }
  }

  recurse(0, new Set(), [], 0);
  return best ?? [];
}

export function generateTeamDraftPairings(
  teamA: TeamPlayer[],
  teamB: TeamPlayer[],
  options: PairingOptions = {}
): PairingResult[] {
  const rng = options.rng ?? Math.random;
  if (teamA.length === 0 && teamB.length === 0) return [];

  // Search from the larger side so the smaller side is always fully used
  // and byes land on the surplus.
  const aIsLarger = teamA.length >= teamB.length;
  const left = shuffle(aIsLarger ? teamA : teamB, rng);
  const right = shuffle(aIsLarger ? teamB : teamA, rng);

  const matching = findMinRematchMatching(left, right);

  let tableNumber = 1;
  const real = matching.filter(([, b]) => b !== null);
  const byes = matching.filter(([, b]) => b === null);
  const pairings: PairingResult[] = real.map(([l, r]) => ({
    // Keep team A on side A of the match row regardless of search order.
    playerAId: aIsLarger ? l.playerId : r!.playerId,
    playerBId: aIsLarger ? r!.playerId : l.playerId,
    tableNumber: tableNumber++,
  }));
  for (const [l] of byes) {
    pairings.push({ playerAId: l.playerId, playerBId: null, tableNumber: tableNumber++ });
  }
  return pairings;
}

export interface ThreeTeamPlayer {
  playerId: string;
  team: TeamSide;
  /** Player ids already faced in this event. */
  opponentsFaced: string[];
  /** Byes this player has already had in this event. */
  byes: number;
}

const COST_PAIR_BALANCE = 1e3;
const COST_REMATCH = 1;
const SEARCH_NODE_LIMIT = 200_000;

function sidePairKey(x: TeamSide, y: TeamSide): string {
  return x < y ? `${x}${y}` : `${y}${x}`;
}

/** Everyone left can sit at a cross-team table: an even count, no team over half. */
function canPairAcrossTeams(players: ThreeTeamPlayer[]): boolean {
  const sizes = new Map<TeamSide, number>();
  for (const p of players) sizes.set(p.team, (sizes.get(p.team) ?? 0) + 1);
  const largest = Math.max(0, ...sizes.values());
  return players.length % 2 === 0 && largest * 2 <= players.length;
}

function* combinations<T>(items: T[], k: number, start = 0): Generator<T[]> {
  if (k === 0) {
    yield [];
    return;
  }
  for (let i = start; i <= items.length - k; i++) {
    for (const rest of combinations(items, k - 1, i + 1)) yield [items[i], ...rest];
  }
}

/**
 * Who sits out this round. Decided before the matching so the bye rules can
 * never lose to the search running out of budget: fewest repeat byes first,
 * then the most even spread of byes across teams. Candidates come in shuffled
 * order and only a strictly better set replaces the first, so equals are
 * picked at random.
 */
function chooseByes(
  order: ThreeTeamPlayer[],
  byesNeeded: number,
  teamByes: Map<TeamSide, number>
): ThreeTeamPlayer[] {
  if (byesNeeded === 0) return [];
  // When one team outnumbers the other two, every bye has to come from it.
  const sizes = new Map<TeamSide, number>();
  for (const p of order) sizes.set(p.team, (sizes.get(p.team) ?? 0) + 1);
  const [largestTeam, largest] = [...sizes.entries()].sort((x, y) => y[1] - x[1])[0];
  const pool =
    largest * 2 > order.length ? order.filter((p) => p.team === largestTeam) : order;

  let best: ThreeTeamPlayer[] = [];
  let bestRepeat = Infinity;
  let bestSpread = Infinity;
  for (const set of combinations(pool, byesNeeded)) {
    const chosen = new Set(set.map((p) => p.playerId));
    if (!canPairAcrossTeams(order.filter((p) => !chosen.has(p.playerId)))) continue;
    const repeat = set.reduce((n, p) => n + p.byes, 0);
    const after = new Map(teamByes);
    for (const p of set) after.set(p.team, (after.get(p.team) ?? 0) + 1);
    const spread = [...after.values()].reduce((n, v) => n + v * v, 0);
    if (repeat < bestRepeat || (repeat === bestRepeat && spread < bestSpread)) {
      best = set;
      bestRepeat = repeat;
      bestSpread = spread;
    }
  }
  return best;
}

/**
 * Three-team pairings — every match is between players on different teams.
 *
 * Over the event it keeps three things fair, in this order: byes rotate so
 * no player sits twice and each team sits equally often; each pair of teams
 * meets about equally often, so no team just drew the strongest opposition;
 * and rematches are avoided. With three equal teams of n and an odd roster,
 * rotating the bye already forces the team-vs-team counts level (the team
 * on the bye is short one player, which fixes how the rest must pair).
 *
 * The byes are settled first (chooseByes); the rest is a branch-and-bound
 * over cross-team matchings, cheapest partners first, with a node cap as a
 * guard so a big roster still returns the best draw found rather than hang.
 */
export function generateThreeTeamPairings(
  players: ThreeTeamPlayer[],
  options: PairingOptions = {}
): PairingResult[] {
  const rng = options.rng ?? Math.random;
  if (players.length === 0) return [];

  const byId = new Map(players.map((p) => [p.playerId, p]));
  const teamByes = new Map<TeamSide, number>();
  const teamSize = new Map<TeamSide, number>();
  for (const p of players) {
    teamByes.set(p.team, (teamByes.get(p.team) ?? 0) + p.byes);
    teamSize.set(p.team, (teamSize.get(p.team) ?? 0) + 1);
  }

  // History counts each match from both ends, so halve it. A match against
  // someone who has since dropped is seen from one end only — close enough.
  const pairCount = new Map<string, number>([
    ["ab", 0],
    ["ac", 0],
    ["bc", 0],
  ]);
  for (const p of players) {
    for (const oppId of p.opponentsFaced) {
      const opp = byId.get(oppId);
      if (!opp || opp.team === p.team) continue;
      const key = sidePairKey(p.team, opp.team);
      pairCount.set(key, (pairCount.get(key) ?? 0) + 0.5);
    }
  }

  const n = players.length;
  const largest = Math.max(...teamSize.values());
  const byesNeeded = Math.max(n % 2, 2 * largest - n);

  const order = shuffle(players, rng);
  const byes = chooseByes(order, byesNeeded, teamByes);
  const sitting = new Set(byes.map((p) => p.playerId));
  const field = order.filter((p) => !sitting.has(p.playerId));

  const assigned = new Set<string>();
  const current: Array<[ThreeTeamPlayer, ThreeTeamPlayer]> = [];
  let best: Array<[ThreeTeamPlayer, ThreeTeamPlayer]> = [];
  let bestCost = Infinity;
  let nodes = 0;

  const stepCost = (p: ThreeTeamPlayer, q: ThreeTeamPlayer) =>
    (2 * pairCount.get(sidePairKey(p.team, q.team))! + 1) * COST_PAIR_BALANCE +
    p.opponentsFaced.filter((id) => id === q.playerId).length * COST_REMATCH;

  function recurse(cost: number) {
    if (nodes++ > SEARCH_NODE_LIMIT) return;
    // Counts only grow, so every table still to seat costs at least this.
    const tablesLeft = (field.length - assigned.size) / 2;
    const cheapest = (2 * Math.min(...pairCount.values()) + 1) * COST_PAIR_BALANCE;
    if (cost + tablesLeft * cheapest >= bestCost) return;
    const p = field.find((x) => !assigned.has(x.playerId));
    if (!p) {
      best = current.slice();
      bestCost = cost;
      return;
    }
    assigned.add(p.playerId);
    const partners = field
      .filter((q) => !assigned.has(q.playerId) && q.team !== p.team)
      .map((q) => ({ q, step: stepCost(p, q) }))
      .sort((x, y) => x.step - y.step);
    for (const { q, step } of partners) {
      const key = sidePairKey(p.team, q.team);
      const met = pairCount.get(key)!;
      assigned.add(q.playerId);
      pairCount.set(key, met + 1);
      current.push([p, q]);
      recurse(cost + step);
      current.pop();
      pairCount.set(key, met);
      assigned.delete(q.playerId);
    }
    assigned.delete(p.playerId);
  }

  recurse(0);

  let tableNumber = 1;
  const pairings: PairingResult[] = [];
  for (const [x, y] of best) {
    // Earlier team letter on side A, so every screen reads A-B, A-C, B-C.
    const [first, second] = x.team < y.team ? [x, y] : [y, x];
    pairings.push({
      playerAId: first.playerId,
      playerBId: second.playerId,
      tableNumber: tableNumber++,
    });
  }
  for (const p of byes) {
    pairings.push({ playerAId: p.playerId, playerBId: null, tableNumber: tableNumber++ });
  }
  return pairings;
}
