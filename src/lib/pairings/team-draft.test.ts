import { describe, it, expect } from "vitest";
import {
  generateTeamDraftPairings,
  generateThreeTeamPairings,
  type TeamPlayer,
  type ThreeTeamPlayer,
} from "./team-draft";

function seededRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

function team(prefix: string, n: number): TeamPlayer[] {
  return Array.from({ length: n }, (_, i) => ({
    playerId: `${prefix}${i + 1}`,
    opponentsFaced: [],
  }));
}

function record(team: TeamPlayer[], oppId: string, selfId: string) {
  team.find((p) => p.playerId === selfId)!.opponentsFaced.push(oppId);
}

describe("generateTeamDraftPairings", () => {
  it("3v3 round 1: three cross-team tables, no byes, A on side A", () => {
    const a = team("a", 3);
    const b = team("b", 3);
    const pairings = generateTeamDraftPairings(a, b, { rng: seededRng(7) });
    expect(pairings).toHaveLength(3);
    for (const p of pairings) {
      expect(p.playerAId.startsWith("a")).toBe(true);
      expect(p.playerBId!.startsWith("b")).toBe(true);
    }
    expect(new Set(pairings.flatMap((p) => [p.playerAId, p.playerBId!])).size).toBe(6);
    expect(pairings.map((p) => p.tableNumber)).toEqual([1, 2, 3]);
  });

  it("completes the cross-team round robin over |team| rounds with no rematches", () => {
    const a = team("a", 3);
    const b = team("b", 3);
    const rng = seededRng(3);
    const seen = new Set<string>();
    for (let round = 0; round < 3; round++) {
      const pairings = generateTeamDraftPairings(a, b, { rng });
      for (const p of pairings) {
        const key = `${p.playerAId}|${p.playerBId}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
        record(a, p.playerBId!, p.playerAId);
        record(b, p.playerAId, p.playerBId!);
      }
    }
    expect(seen.size).toBe(9);
    for (const p of a) expect(new Set(p.opponentsFaced).size).toBe(3);
  });

  it("works around a hand-edited round 1 that broke the natural rotation", () => {
    const a = team("a", 3);
    const b = team("b", 3);
    // Organizer paired a1-b2, a2-b1, a3-b3 by hand.
    for (const [x, y] of [
      ["a1", "b2"],
      ["a2", "b1"],
      ["a3", "b3"],
    ] as const) {
      record(a, y, x);
      record(b, x, y);
    }
    for (let round = 0; round < 2; round++) {
      const pairings = generateTeamDraftPairings(a, b, { rng: seededRng(round + 1) });
      for (const p of pairings) {
        const ap = a.find((q) => q.playerId === p.playerAId)!;
        expect(ap.opponentsFaced).not.toContain(p.playerBId);
        record(a, p.playerBId!, p.playerAId);
        record(b, p.playerAId, p.playerBId!);
      }
    }
    for (const p of a) expect([...p.opponentsFaced].sort()).toEqual(["b1", "b2", "b3"]);
  });

  it("unequal teams: the surplus side takes byes, smaller side all paired", () => {
    const a = team("a", 3);
    const b = team("b", 2);
    const pairings = generateTeamDraftPairings(a, b, { rng: seededRng(5) });
    expect(pairings).toHaveLength(3);
    const byes = pairings.filter((p) => p.playerBId === null);
    expect(byes).toHaveLength(1);
    expect(byes[0].playerAId.startsWith("a")).toBe(true);
    const real = pairings.filter((p) => p.playerBId !== null);
    expect(new Set(real.map((p) => p.playerBId)).size).toBe(2);
  });

  it("surplus on team B still keeps team A on side A of real matches", () => {
    const a = team("a", 2);
    const b = team("b", 3);
    const pairings = generateTeamDraftPairings(a, b, { rng: seededRng(9) });
    const real = pairings.filter((p) => p.playerBId !== null);
    expect(real).toHaveLength(2);
    for (const p of real) {
      expect(p.playerAId.startsWith("a")).toBe(true);
      expect(p.playerBId!.startsWith("b")).toBe(true);
    }
    expect(pairings.filter((p) => p.playerBId === null)[0].playerAId.startsWith("b")).toBe(true);
  });

  it("falls back to the fewest rematches once the round robin is exhausted", () => {
    const a = team("a", 2);
    const b = team("b", 2);
    for (const x of a) for (const y of b) {
      record(a, y.playerId, x.playerId);
      record(b, x.playerId, y.playerId);
    }
    const pairings = generateTeamDraftPairings(a, b, { rng: seededRng(1) });
    expect(pairings).toHaveLength(2);
    expect(pairings.every((p) => p.playerBId !== null)).toBe(true);
  });

  it("empty input → no pairings", () => {
    expect(generateTeamDraftPairings([], [])).toEqual([]);
  });
});

describe("generateThreeTeamPairings", () => {
  type P = ThreeTeamPlayer;
  const roster = (sizes: Record<"a" | "b" | "c", number>): P[] =>
    (["a", "b", "c"] as const).flatMap((t) =>
      Array.from({ length: sizes[t] }, (_, i) => ({
        playerId: `${t}${i + 1}`,
        team: t,
        opponentsFaced: [] as string[],
        byes: 0,
      }))
    );

  function play(players: P[], rounds: number, seed: number) {
    const rng = seededRng(seed);
    const byId = new Map(players.map((p) => [p.playerId, p]));
    const history: ReturnType<typeof generateThreeTeamPairings>[] = [];
    for (let r = 0; r < rounds; r++) {
      const pairings = generateThreeTeamPairings(players, { rng });
      history.push(pairings);
      for (const m of pairings) {
        if (m.playerBId === null) {
          byId.get(m.playerAId)!.byes += 1;
          continue;
        }
        byId.get(m.playerAId)!.opponentsFaced.push(m.playerBId);
        byId.get(m.playerBId)!.opponentsFaced.push(m.playerAId);
      }
    }
    return history;
  }

  const teamOf = (id: string) => id[0];

  it("3×3 over three rounds: four cross-team tables and one bye each round", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = roster({ a: 3, b: 3, c: 3 });
      const history = play(players, 3, seed);
      const byeTeams: string[] = [];
      const pairCounts = new Map<string, number>();
      for (const round of history) {
        const real = round.filter((m) => m.playerBId !== null);
        const byes = round.filter((m) => m.playerBId === null);
        expect(real).toHaveLength(4);
        expect(byes).toHaveLength(1);
        expect(round.map((m) => m.tableNumber)).toEqual([1, 2, 3, 4, 5]);
        byeTeams.push(teamOf(byes[0].playerAId));
        for (const m of real) {
          const [x, y] = [teamOf(m.playerAId), teamOf(m.playerBId!)];
          expect(x).not.toBe(y);
          expect(x < y).toBe(true);
          const key = `${x}${y}`;
          pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
        }
      }
      expect(byeTeams.slice().sort()).toEqual(["a", "b", "c"]);
      expect(players.every((p) => p.byes <= 1)).toBe(true);
      expect([...pairCounts.values()]).toEqual([4, 4, 4]);
      for (const p of players) {
        expect(new Set(p.opponentsFaced).size).toBe(p.opponentsFaced.length);
      }
    }
  });

  it("4×3 (twelve players): no byes, six tables, balanced team pairs", () => {
    const players = roster({ a: 4, b: 4, c: 4 });
    const history = play(players, 3, 5);
    const pairCounts = new Map<string, number>();
    for (const round of history) {
      expect(round).toHaveLength(6);
      for (const m of round) {
        expect(m.playerBId).not.toBeNull();
        const key = `${teamOf(m.playerAId)}${teamOf(m.playerBId!)}`;
        pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      }
    }
    expect([...pairCounts.values()].sort()).toEqual([6, 6, 6]);
    for (const p of players) {
      expect(new Set(p.opponentsFaced).size).toBe(p.opponentsFaced.length);
    }
  });

  it("a lopsided roster after drops gives the surplus byes, never a teammate", () => {
    const players = roster({ a: 4, b: 1, c: 1 });
    const pairings = generateThreeTeamPairings(players, { rng: seededRng(9) });
    const byes = pairings.filter((m) => m.playerBId === null);
    expect(byes).toHaveLength(2);
    expect(byes.every((m) => teamOf(m.playerAId) === "a")).toBe(true);
    for (const m of pairings.filter((m) => m.playerBId !== null)) {
      expect(teamOf(m.playerAId)).not.toBe(teamOf(m.playerBId!));
    }
  });

  it("big rosters keep the bye rules: 7/6/6 with a bye already on each team", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = roster({ a: 7, b: 6, c: 6 });
      for (const id of ["a1", "b1", "c1"]) players.find((p) => p.playerId === id)!.byes = 1;
      const started = Date.now();
      const pairings = generateThreeTeamPairings(players, { rng: seededRng(seed) });
      expect(Date.now() - started).toBeLessThan(1500);
      const bye = pairings.filter((m) => m.playerBId === null);
      expect(bye).toHaveLength(1);
      expect(["a1", "b1", "c1"]).not.toContain(bye[0].playerAId);
      expect(pairings.filter((m) => m.playerBId !== null)).toHaveLength(9);
    }
  });

  it("big rosters rotate the bye to the team that hasn't sat out", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = roster({ a: 6, b: 6, c: 7 });
      players.find((p) => p.playerId === "a1")!.byes = 1;
      players.find((p) => p.playerId === "b1")!.byes = 1;
      const pairings = generateThreeTeamPairings(players, { rng: seededRng(seed) });
      const bye = pairings.find((m) => m.playerBId === null)!;
      expect(teamOf(bye.playerAId)).toBe("c");
    }
  });

  it("7×3 over three rounds: one bye per team, nobody twice", () => {
    for (let seed = 1; seed <= 5; seed++) {
      const players = roster({ a: 7, b: 7, c: 7 });
      const history = play(players, 3, seed);
      const byeTeams = history.map((round) => teamOf(round.find((m) => m.playerBId === null)!.playerAId));
      expect(byeTeams.slice().sort()).toEqual(["a", "b", "c"]);
      expect(players.every((p) => p.byes <= 1)).toBe(true);
    }
  });

  it("the bye skips a player who already had one", () => {
    const players = roster({ a: 3, b: 3, c: 3 });
    for (const p of players) if (p.playerId !== "b2") p.byes = 1;
    const pairings = generateThreeTeamPairings(players, { rng: seededRng(2) });
    expect(pairings.find((m) => m.playerBId === null)!.playerAId).toBe("b2");
  });
});
