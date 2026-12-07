/**
 * Team draft — pure helpers shared by server actions, queries and client
 * components. No DB, no IO.
 *
 * Two or three teams draft interlaced around the table (A-B-A-B or
 * A-B-C-A-B-C), and every match is between players on different teams.
 * Two teams play a cross-team round robin (a 3v3 is three rounds and nine
 * matches). Three teams play a fixed number of rounds — a full round robin
 * against both other teams would run six-plus rounds — with one bye per round
 * when the count is odd, rotated so every team sits out equally.
 *
 * Teams rank on match wins, then game wins, then it's a genuine tie. Byes
 * stay on a player's own line but never count for the team: with uneven
 * sides the larger team would otherwise bank a free win every round.
 * OMW% is meaningless at the team level, so it plays no part.
 */

export type TeamSide = "a" | "b" | "c";
export type TeamCount = 2 | 3;

export const TEAM_SIDES: readonly TeamSide[] = ["a", "b", "c"];

/** Three teams can't sensibly play every opposing member; this many rounds instead. */
export const THREE_TEAM_ROUNDS = 3;

export function isTeamSide(v: unknown): v is TeamSide {
  return v === "a" || v === "b" || v === "c";
}


/** The sides an event with this many teams uses, in order. */
export function sidesFor(teamCount: number): TeamSide[] {
  return teamCount === 3 ? ["a", "b", "c"] : ["a", "b"];
}

export const DEFAULT_TEAM_NAMES: Record<TeamSide, string> = {
  a: "Team A",
  b: "Team B",
  c: "Team C",
};

type TeamNameFields = {
  teamAName: string | null;
  teamBName: string | null;
  teamCName?: string | null;
};

export function teamDisplayName(side: TeamSide, event: TeamNameFields): string {
  const custom =
    side === "a" ? event.teamAName : side === "b" ? event.teamBName : event.teamCName;
  return custom?.trim() || DEFAULT_TEAM_NAMES[side];
}

export type TeamNames = Record<TeamSide, string>;

export function teamNamesFor(event: TeamNameFields): TeamNames {
  return {
    a: teamDisplayName("a", event),
    b: teamDisplayName("b", event),
    c: teamDisplayName("c", event),
  };
}

export function formatLabel(format: string, teamCount = 2): string {
  switch (format) {
    case "team_draft":
      return teamCount === 3 ? "Three-team draft" : "Team draft";
    case "swiss":
      return "Swiss";
    case "round_robin":
      return "Round robin";
    case "single_elim":
      return "Single elimination";
    case "commander_pod":
      return "Commander pod";
    default:
      return format;
  }
}

/** Partition a roster by side. Dropped seats are excluded from every team. */
export function splitTeams<
  T extends { team: TeamSide | null; droppedAt?: Date | null },
>(roster: T[]): Record<TeamSide, T[]> & { unassigned: T[] } {
  const out = { a: [] as T[], b: [] as T[], c: [] as T[], unassigned: [] as T[] };
  for (const seat of roster) {
    if (seat.droppedAt) continue;
    if (seat.team) out[seat.team].push(seat);
    else out.unassigned.push(seat);
  }
  return out;
}

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Snake-draft the roster into teams by rating: A, B, (C,) then back the
 * other way, so the ELO sums land as close as the ordering allows. Ties in
 * rating are broken by the pre-shuffle so repeated clicks give different
 * (equally balanced) splits.
 */
export function balancedTeamSplit(
  players: { playerId: string; elo: number }[],
  teamCount: number = 2,
  rng: () => number = Math.random
): Map<string, TeamSide> {
  const sides = sidesFor(teamCount);
  const k = sides.length;
  const sorted = shuffle(players, rng).sort((x, y) => y.elo - x.elo);
  const out = new Map<string, TeamSide>();
  sorted.forEach((p, i) => {
    const lap = Math.floor(i / k);
    const pos = i % k;
    out.set(p.playerId, sides[lap % 2 === 0 ? pos : k - 1 - pos]);
  });
  return out;
}

/** Random split, as even as the count allows. */
export function randomTeamSplit(
  playerIds: string[],
  teamCount: number = 2,
  rng: () => number = Math.random
): Map<string, TeamSide> {
  const sides = sidesFor(teamCount);
  const out = new Map<string, TeamSide>();
  shuffle(playerIds, rng).forEach((id, i) => out.set(id, sides[i % sides.length]));
  return out;
}

/**
 * Interlaced draft seating: one from each team in turn, clockwise, so nobody
 * passes to a teammate. With unequal teams the surplus players take the
 * remaining seats at the end.
 */
export function teamDraftSeatOrder(teams: string[][]): string[] {
  const out: string[] = [];
  const n = Math.max(0, ...teams.map((t) => t.length));
  for (let i = 0; i < n; i++) {
    for (const team of teams) if (i < team.length) out.push(team[i]);
  }
  return out;
}

export interface TeamRecord {
  /** Match wins actually played — byes don't count for the team. */
  wins: number;
  losses: number;
  draws: number;
  matchPoints: number;
  gameWins: number;
  gameLosses: number;
  gameDraws: number;
  players: number;
}

export type TeamDecision = "match_wins" | "game_wins" | "tie" | "none";

export type TeamStandings = Record<TeamSide, TeamRecord> & {
  /** The event's sides, best first; tied sides keep their letter order. */
  order: TeamSide[];
  /** 1-based finishing place per side; tied sides share a place. */
  places: Record<TeamSide, number>;
  /** Sole first place. Null while nothing has been played or when first is shared. */
  leader: TeamSide | null;
  /** What separated first place from second. */
  decidedBy: TeamDecision;
};

function emptyRecord(): TeamRecord {
  return {
    wins: 0,
    losses: 0,
    draws: 0,
    matchPoints: 0,
    gameWins: 0,
    gameLosses: 0,
    gameDraws: 0,
    players: 0,
  };
}

function compareRecords(x: TeamRecord, y: TeamRecord): number {
  if (x.wins !== y.wins) return y.wins - x.wins;
  return y.gameWins - x.gameWins;
}

/**
 * Team totals from per-player standings rows. Rows carry byes inside
 * `wins` / `gameWins` / `matchPoints` (a bye is a 2-0 win on the player's
 * own line); `byes` says how many to take back out for the team.
 */
export function computeTeamStandings(
  rows: Array<{
    team: TeamSide | null;
    wins: number;
    losses: number;
    draws: number;
    matchPoints: number;
    gameWins: number;
    gameLosses: number;
    gameDraws: number;
    byes?: number;
  }>,
  teamCount: number = 2
): TeamStandings {
  const records: Record<TeamSide, TeamRecord> = {
    a: emptyRecord(),
    b: emptyRecord(),
    c: emptyRecord(),
  };
  const sides = sidesFor(teamCount);
  for (const r of rows) {
    if (!r.team || !sides.includes(r.team)) continue;
    const t = records[r.team];
    const byes = r.byes ?? 0;
    t.players += 1;
    t.wins += r.wins - byes;
    t.losses += r.losses;
    t.draws += r.draws;
    t.matchPoints += r.matchPoints - byes * 3;
    t.gameWins += r.gameWins - byes * 2;
    t.gameLosses += r.gameLosses;
    t.gameDraws += r.gameDraws;
  }

  const order = sides.slice().sort((x, y) => compareRecords(records[x], records[y]));
  const places = { a: 1, b: 1, c: 1 } as Record<TeamSide, number>;
  order.forEach((side, i) => {
    places[side] =
      i > 0 && compareRecords(records[order[i - 1]], records[side]) === 0
        ? places[order[i - 1]]
        : i + 1;
  });

  const played = sides.some((s) => {
    const r = records[s];
    return r.wins + r.losses + r.draws > 0;
  });
  let leader: TeamSide | null = null;
  let decidedBy: TeamDecision = "none";
  if (played) {
    const [first, second] = order;
    const x = records[first];
    const y = records[second];
    if (x.wins !== y.wins) decidedBy = "match_wins";
    else if (x.gameWins !== y.gameWins) decidedBy = "game_wins";
    else decidedBy = "tie";
    if (decidedBy !== "tie") leader = first;
  }

  return { ...records, order, places, leader, decidedBy };
}

/**
 * Sort key for standings in a team draft: better-placed teams' players rank
 * above the rest. Returns < 0 when `x` outranks `y`; 0 when the comparison
 * should fall through to individual tiebreakers (same team, tied teams, or
 * nothing played yet — `places` null).
 */
export function compareByTeamResult(
  x: { team: TeamSide | null },
  y: { team: TeamSide | null },
  places: Record<TeamSide, number> | null
): number {
  if (!places || x.team === y.team) return 0;
  // Unassigned seats (late joins never placed) sink below every team.
  if (x.team === null) return 1;
  if (y.team === null) return -1;
  return places[x.team] - places[y.team];
}

/**
 * The draft pod's seat order for a team draft, or null while a seat is
 * unplaced (or on a side the event doesn't use) or a side is still empty.
 */
export function teamDraftSeating<
  T extends { playerId: string; team: TeamSide | null; droppedAt?: Date | null },
>(roster: T[], teamCount: number): string[] | null {
  const sides = sidesFor(teamCount);
  const teams = splitTeams(roster);
  const misplaced =
    teams.unassigned.length + (teamCount === 3 ? 0 : teams.c.length);
  if (misplaced > 0 || sides.some((s) => teams[s].length === 0)) return null;
  return teamDraftSeatOrder(sides.map((s) => teams[s].map((p) => p.playerId)));
}

/** Match wins in finishing order, e.g. "5–4" or "5–4–3". */
export function teamWinsLine(score: TeamStandings): string {
  return score.order.map((s) => score[s].wins).join("–");
}

/** Game wins in finishing order, e.g. "11–9" or "11–9–7". */
export function teamGameWinsLine(score: TeamStandings): string {
  return score.order.map((s) => score[s].gameWins).join("–");
}
