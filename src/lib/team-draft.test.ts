import { describe, it, expect } from "vitest";
import {
  balancedTeamSplit,
  compareByTeamResult,
  computeTeamStandings,
  randomTeamSplit,
  splitTeams,
  teamDisplayName,
  teamDraftSeatOrder,
} from "./team-draft";

function seededRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

const row = (
  team: "a" | "b" | "c" | null,
  wins: number,
  losses: number,
  draws: number,
  gameWins: number,
  gameLosses: number,
  gameDraws = 0,
  byes = 0
) => ({
  team,
  byes,
  wins,
  losses,
  draws,
  matchPoints: wins * 3 + draws,
  gameWins,
  gameLosses,
  gameDraws,
});

describe("computeTeamStandings", () => {
  it("nothing played → no leader", () => {
    const s = computeTeamStandings([row("a", 0, 0, 0, 0, 0), row("b", 0, 0, 0, 0, 0)]);
    expect(s.leader).toBeNull();
    expect(s.decidedBy).toBe("none");
  });

  it("more match wins decides", () => {
    const s = computeTeamStandings([
      row("a", 2, 1, 0, 4, 3),
      row("a", 1, 2, 0, 3, 4),
      row("a", 2, 1, 0, 5, 2),
      row("b", 1, 2, 0, 3, 4),
      row("b", 2, 1, 0, 4, 3),
      row("b", 1, 2, 0, 2, 5),
    ]);
    expect(s.a.wins).toBe(5);
    expect(s.b.wins).toBe(4);
    expect(s.leader).toBe("a");
    expect(s.decidedBy).toBe("match_wins");
  });

  it("equal match wins → game wins break the tie", () => {
    const s = computeTeamStandings([
      row("a", 1, 1, 0, 4, 2),
      row("b", 1, 1, 0, 2, 4),
    ]);
    expect(s.leader).toBe("a");
    expect(s.decidedBy).toBe("game_wins");
  });

  it("dead level → tie", () => {
    const s = computeTeamStandings([
      row("a", 1, 1, 0, 3, 3),
      row("b", 1, 1, 0, 3, 3),
    ]);
    expect(s.leader).toBeNull();
    expect(s.decidedBy).toBe("tie");
  });

  it("draws count for both sides and don't change the leader on their own", () => {
    const s = computeTeamStandings([
      row("a", 1, 0, 1, 3, 1, 1),
      row("b", 0, 1, 1, 1, 3, 1),
    ]);
    expect(s.a.draws).toBe(1);
    expect(s.b.draws).toBe(1);
    expect(s.leader).toBe("a");
  });

  it("ignores unassigned seats", () => {
    const s = computeTeamStandings([row(null, 3, 0, 0, 6, 0), row("b", 1, 0, 0, 2, 0)]);
    expect(s.a.players).toBe(0);
    expect(s.leader).toBe("b");
  });
});

describe("computeTeamStandings with byes and three teams", () => {
  it("a bye stays off the team total", () => {
    // a1 won a match and had a bye (2 wins on the line, 4 game wins).
    const s = computeTeamStandings([
      row("a", 2, 1, 0, 4, 2, 0, 1),
      row("b", 1, 1, 0, 2, 2),
    ]);
    expect(s.a.wins).toBe(1);
    expect(s.a.gameWins).toBe(2);
    expect(s.a.matchPoints).toBe(3);
    expect(s.leader).toBeNull();
    expect(s.decidedBy).toBe("tie");
  });

  it("ranks three teams 1st, 2nd, 3rd", () => {
    const s = computeTeamStandings(
      [row("a", 2, 2, 0, 4, 4), row("b", 1, 3, 0, 3, 6), row("c", 4, 0, 0, 8, 1)],
      3
    );
    expect(s.order).toEqual(["c", "a", "b"]);
    expect(s.places).toMatchObject({ c: 1, a: 2, b: 3 });
    expect(s.leader).toBe("c");
    expect(s.decidedBy).toBe("match_wins");
  });

  it("tied teams share a place", () => {
    const s = computeTeamStandings(
      [row("a", 3, 1, 0, 6, 2), row("b", 3, 1, 0, 6, 2), row("c", 0, 4, 0, 0, 8)],
      3
    );
    expect(s.places).toMatchObject({ a: 1, b: 1, c: 3 });
    expect(s.leader).toBeNull();
    expect(s.decidedBy).toBe("tie");
  });

  it("a two-team event ignores side c", () => {
    const s = computeTeamStandings([row("a", 1, 0, 0, 2, 0), row("c", 5, 0, 0, 10, 0)]);
    expect(s.order).toEqual(["a", "b"]);
    expect(s.c.players).toBe(0);
  });
});

describe("compareByTeamResult", () => {
  const a = { team: "a" as const };
  const b = { team: "b" as const };
  const c = { team: "c" as const };
  const none = { team: null };
  const aFirst = { a: 1, b: 2, c: 3 };
  it("better-placed team first", () => {
    expect(compareByTeamResult(a, b, aFirst)).toBeLessThan(0);
    expect(compareByTeamResult(b, a, aFirst)).toBeGreaterThan(0);
    expect(compareByTeamResult(b, c, aFirst)).toBeLessThan(0);
  });
  it("falls through within a team, between tied teams, or with nothing played", () => {
    expect(compareByTeamResult(a, a, aFirst)).toBe(0);
    expect(compareByTeamResult(a, b, null)).toBe(0);
    expect(compareByTeamResult(b, c, { a: 1, b: 2, c: 2 })).toBe(0);
  });
  it("unassigned sinks below the last team", () => {
    expect(compareByTeamResult(none, c, aFirst)).toBeGreaterThan(0);
    expect(compareByTeamResult(c, none, aFirst)).toBeLessThan(0);
  });
});

describe("teamDraftSeatOrder", () => {
  it("interlaces A and B", () => {
    expect(teamDraftSeatOrder([["a1", "a2", "a3"], ["b1", "b2", "b3"]])).toEqual([
      "a1", "b1", "a2", "b2", "a3", "b3",
    ]);
  });
  it("rotates three teams", () => {
    expect(teamDraftSeatOrder([["a1", "a2"], ["b1", "b2"], ["c1", "c2"]])).toEqual([
      "a1", "b1", "c1", "a2", "b2", "c2",
    ]);
  });
  it("surplus players fill the end", () => {
    expect(teamDraftSeatOrder([["a1", "a2", "a3"], ["b1"]])).toEqual(["a1", "b1", "a2", "a3"]);
  });
});

describe("team splits", () => {
  const players = [
    { playerId: "p1", elo: 1400 },
    { playerId: "p2", elo: 1300 },
    { playerId: "p3", elo: 1250 },
    { playerId: "p4", elo: 1200 },
    { playerId: "p5", elo: 1150 },
    { playerId: "p6", elo: 1000 },
  ];

  it("balancedTeamSplit snakes by rating into 3v3", () => {
    const m = balancedTeamSplit(players, 2, seededRng(2));
    expect(m.get("p1")).toBe("a");
    expect(m.get("p2")).toBe("b");
    expect(m.get("p3")).toBe("b");
    expect(m.get("p4")).toBe("a");
    expect(m.get("p5")).toBe("a");
    expect(m.get("p6")).toBe("b");
  });

  it("balancedTeamSplit snakes three teams A-B-C-C-B-A", () => {
    const m = balancedTeamSplit(players, 3, seededRng(2));
    expect(["p1", "p2", "p3", "p4", "p5", "p6"].map((id) => m.get(id))).toEqual([
      "a", "b", "c", "c", "b", "a",
    ]);
    const r = randomTeamSplit(players.map((p) => p.playerId), 3, seededRng(4));
    for (const side of ["a", "b", "c"]) {
      expect([...r.values()].filter((v) => v === side)).toHaveLength(2);
    }
  });

  it("randomTeamSplit is as even as the count allows", () => {
    const m = randomTeamSplit(players.map((p) => p.playerId), 2, seededRng(4));
    const a = [...m.values()].filter((v) => v === "a").length;
    expect(a).toBe(3);
    const odd = randomTeamSplit(["x", "y", "z"], 2, seededRng(4));
    expect([...odd.values()].filter((v) => v === "a").length).toBe(2);
  });

  it("splitTeams drops dropped seats and keeps unassigned apart", () => {
    const r = splitTeams([
      { team: "a" as const, droppedAt: null },
      { team: "b" as const, droppedAt: new Date() },
      { team: null, droppedAt: null },
    ]);
    expect(r.a).toHaveLength(1);
    expect(r.b).toHaveLength(0);
    expect(r.unassigned).toHaveLength(1);
  });
});

describe("teamDisplayName", () => {
  it("falls back to Team A / Team B", () => {
    expect(teamDisplayName("a", { teamAName: null, teamBName: null })).toBe("Team A");
    expect(teamDisplayName("b", { teamAName: "", teamBName: "  " })).toBe("Team B");
    expect(teamDisplayName("a", { teamAName: "Goblins", teamBName: null })).toBe("Goblins");
    expect(teamDisplayName("c", { teamAName: null, teamBName: null })).toBe("Team C");
    expect(
      teamDisplayName("c", { teamAName: null, teamBName: null, teamCName: "Elves" })
    ).toBe("Elves");
  });
});
