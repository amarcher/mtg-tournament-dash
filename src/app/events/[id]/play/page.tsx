import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { games, players, rounds } from "@/db/schema";
import { getCurrentLeaguePlayer, getCurrentPlayer } from "@/lib/auth";
import { getOrganizerView } from "@/lib/organizer-mode";
import { AppChrome } from "@/app/components/AppChrome";
import {
  getActiveMatchForPlayer,
  getEvent,
  getEventMatchHistory,
  getEventRoster,
  getEventStandings,
  getLeague,
  getPlayer,
  listOpenBonusGamesForEvent,
} from "@/db/queries";
import {
  findActiveBonusGameForPlayer,
  loadBonusOpponents,
} from "@/lib/bonus-game";
import type { BonusOpponent } from "@/lib/bonus-opponents";
import { BonusGameForm } from "@/app/components/BonusGameForm";
import { PlayClient } from "./PlayClient";
import { WaitForRound } from "./WaitForRound";
import { FinalRanking, type FinalRankingPlayer } from "../FinalRanking";
import {
  computeTeamStandings,
  teamGameWinsLine,
  teamNamesFor,
  teamWinsLine,
} from "@/lib/team-draft";
import { TEAM_STYLES } from "../TeamChip";

import { toTablePlayer } from "@/lib/table-player";
export const dynamic = "force-dynamic";

/**
 * Between-rounds (and after-event) bonus-game hub: return to your own open
 * game, join someone waiting for an opponent, or start a fresh one.
 */
function BonusGameSection({
  leagueSlug,
  eventId,
  myActiveMatchId,
  openGames,
  opponents,
}: {
  leagueSlug: string;
  eventId: string;
  myActiveMatchId: string | null;
  openGames: {
    matchId: string;
    playerAName: string;
    playerAAvatarUrl: string | null;
  }[];
  opponents: BonusOpponent[];
}) {
  return (
    <section className="mt-8 rounded-2xl border border-amber-500/30 bg-amber-500/5 p-5 text-left">
      <h2 className="text-sm font-medium uppercase tracking-wide text-amber-300">
        Bonus Games
      </h2>
      {myActiveMatchId ? (
        <Link
          href={`/matches/${myActiveMatchId}`}
          className="mt-3 block w-full rounded-xl btn-gold py-3 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
        >
          Return to your Bonus Game →
        </Link>
      ) : (
        <>
          {openGames.length > 0 && (
            <ul className="mt-3 space-y-2">
              {openGames.map((g) => (
                <li key={g.matchId}>
                  <Link
                    href={`/matches/${g.matchId}`}
                    className="flex items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 px-3 py-2 transition hover:border-emerald-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70"
                  >
                    {g.playerAAvatarUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={g.playerAAvatarUrl}
                        alt=""
                        className="h-10 w-10 shrink-0 rounded-full object-cover"
                      />
                    ) : (
                      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-dashed border-amber-500/60 font-mono text-amber-400/80">
                        {g.playerAName.charAt(0).toUpperCase()}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm text-zinc-200">
                      <strong>{g.playerAName}</strong> is looking for a game
                    </span>
                    <span className="shrink-0 text-xs font-semibold text-emerald-400">
                      Join →
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-zinc-400">
            Challenge any wizard in the league — even one sitting out the
            draft — and their phone jumps straight into the game. Or open a
            seat and let anyone scan the QR. Games until you quit, no ELO on
            the line.
          </p>
          <BonusGameForm
            leagueSlug={leagueSlug}
            eventId={eventId}
            opponents={opponents}
            idPrefix="bonus"
          />
        </>
      )}
    </section>
  );
}

async function loadBonusData(
  leagueId: string | undefined,
  eventId: string,
  playerId: string
) {
  if (!leagueId) {
    return {
      myActiveMatchId: null,
      openGames: [] as never[],
      opponents: [] as never[],
    };
  }
  const [mine, open, opponents] = await Promise.all([
    findActiveBonusGameForPlayer(leagueId, playerId),
    listOpenBonusGamesForEvent(eventId),
    loadBonusOpponents({ leagueId, me: playerId, eventId }),
  ]);
  return {
    myActiveMatchId: mine?.id ?? null,
    openGames: open.filter((g) => g.playerAId !== playerId),
    opponents,
  };
}

export default async function PlayPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const event = await getEvent(id);
  if (!event) notFound();
  const league = await getLeague(event.leagueId);

  const me = await getCurrentPlayer(id);
  // No (or stale) event cookie — the claim page can recover every case: it
  // recognizes league-cookie holders for a one-tap continue and shows the
  // roster grid to everyone else. Never strand the player on a dead end.
  // A finished event is the exception: its results link gets texted to the
  // whole group, and the ranking needs no seat to read.
  if (!me && event.status !== "complete") redirect(`/events/${id}/claim`);

  const [match, mePlayer, view] = await Promise.all([
    me ? getActiveMatchForPlayer(id, me.playerId) : null,
    me ? getPlayer(me.playerId) : getCurrentLeaguePlayer(event.leagueId),
    getOrganizerView(league),
  ]);
  const chrome = (children: React.ReactNode) => (
    <AppChrome
      league={league}
      player={mePlayer}
      isOrganizer={view.isOrganizer}
      organizerMode={view.organizerMode}
      active="play"
    >
      {children}
    </AppChrome>
  );

  if (event.status === "complete") {
    const [standings, roster, history] = await Promise.all([
      getEventStandings(id),
      getEventRoster(id),
      getEventMatchHistory(id),
    ]);
    const startingEloById = new Map(
      roster.map((r) => [r.playerId, r.startingElo])
    );
    const ranking: FinalRankingPlayer[] = standings.map((s) => {
      const rows = history[s.playerId] ?? [];
      const eventDelta = rows.reduce(
        (acc, h) => acc + (h.eloDelta ?? 0),
        0
      );
      const startingElo = startingEloById.get(s.playerId) ?? s.currentElo;
      return {
        playerId: s.playerId,
        displayName: s.displayName,
        wins: s.wins,
        losses: s.losses,
        draws: s.draws,
        byes: s.byes,
        matchPoints: s.matchPoints,
        startingElo,
        endingElo: startingElo + eventDelta,
        eventEloDelta: eventDelta,
        avatars: {
          fresh: s.avatarUrl,
          wounded: s.avatarWoundedUrl,
          critical: s.avatarCriticalUrl,
          victory: s.avatarVictoryUrl,
          defeat: s.avatarDefeatUrl,
        },
        history: rows,
        team: s.team,
      };
    });
    const myRank = me
      ? ranking.findIndex((r) => r.playerId === me.playerId) + 1
      : 0;
    const teamNames = teamNamesFor(event);
    const teamScore =
      event.format === "team_draft"
        ? computeTeamStandings(standings, event.teamCount)
        : null;
    const myTeam = me
      ? (standings.find((s) => s.playerId === me.playerId)?.team ?? null)
      : null;
    const myPlace =
      teamScore && myTeam && teamScore.order.includes(myTeam)
        ? teamScore.places[myTeam]
        : null;
    const teamLine = teamScore
      ? teamScore.leader === null
        ? teamScore.decidedBy === "tie"
          ? `A tie — ${teamWinsLine(teamScore)} on matches, ${teamGameWinsLine(teamScore)} on games`
          : "No results recorded"
        : `${teamNames[teamScore.leader]} ${myTeam === teamScore.leader ? "win — that's you!" : "win"} ${teamWinsLine(teamScore)}${teamScore.decidedBy === "game_wins" ? " on game wins" : ""}${
            teamScore.order.length === 3 && myTeam && myPlace && myTeam !== teamScore.leader
              ? ` · ${teamNames[myTeam]} ${myPlace === 2 ? "2nd" : "3rd"}`
              : ""
          }`
      : null;
    const bonus = me ? await loadBonusData(league?.id, id, me.playerId) : null;
    return chrome(
      <main className="mx-auto w-full max-w-md px-4 py-6">
        <div className="mb-4 text-center">
          <div className="text-xs uppercase tracking-[0.2em] text-amber-300">
            Tournament complete
          </div>
          <h1 className="mt-1 text-2xl font-semibold">{event.name}</h1>
          {teamLine && (
            <p
              className={`mt-2 text-base font-semibold ${
                teamScore?.leader ? TEAM_STYLES[teamScore.leader].text : "text-zinc-300"
              }`}
            >
              {teamLine}
            </p>
          )}
          {myRank > 0 && (
            <p className="mt-1 text-sm text-zinc-400">
              You finished{" "}
              <strong className="text-amber-300">#{myRank}</strong> of{" "}
              {ranking.length}
            </p>
          )}
        </div>
        <FinalRanking
          players={ranking}
          highlightPlayerId={me?.playerId}
          teams={teamScore ? { names: teamNames, score: teamScore } : null}
        />
        {league && bonus && (
          <BonusGameSection
            leagueSlug={league.slug}
            eventId={id}
            myActiveMatchId={bonus.myActiveMatchId}
            openGames={bonus.openGames}
            opponents={bonus.opponents}
          />
        )}
        <WaitForRound eventId={id} />
      </main>
    );
  }

  // Only a finished event renders without a seat, and that returned above.
  if (!me) redirect(`/events/${id}/claim`);

  // A complete match must never mount PlayClient: its poll sees
  // status "complete" and reloads, which re-renders the same complete match —
  // an infinite reload loop. Show the waiting room with the result instead.
  if (!match || match.status === "complete") {
    let resultLine: string | null = null;
    if (match && match.status === "complete") {
      const oppId =
        match.playerAId === me.playerId ? match.playerBId : match.playerAId;
      const opp = oppId
        ? (
            await db.select().from(players).where(eq(players.id, oppId))
          )[0]
        : null;
      const oppName = opp?.displayName ?? "your opponent";
      resultLine = !oppId
        ? "You had a bye this round."
        : match.isDraw
          ? `Your match against ${oppName} was a draw.`
          : match.winnerId === me.playerId
            ? `You won your match against ${oppName}!`
            : `You lost your match against ${oppName}.`;
    }
    const bonus = await loadBonusData(league?.id, id, me.playerId);
    return chrome(
      <main className="mx-auto max-w-md w-full px-6 py-10 text-center">
        <h1 className="text-2xl font-semibold">Hi {me.displayName}</h1>
        {resultLine && (
          <p className="mt-3 font-medium text-amber-300">{resultLine}</p>
        )}
        <p className="mt-3 text-zinc-400">
          {me.droppedAt
            ? "You've dropped from this event — everything you finished still counts in the standings. Up for a bonus game while the others play?"
            : match
              ? "Hang tight while the other tables finish — this page will jump to your next pairing automatically."
              : "No active match for you right now. This page will jump to your seat as soon as the organizer starts the next round."}
        </p>
        {league && (
          <BonusGameSection
            leagueSlug={league.slug}
            eventId={id}
            myActiveMatchId={bonus.myActiveMatchId}
            openGames={bonus.openGames}
            opponents={bonus.opponents}
          />
        )}
        <WaitForRound eventId={id} />
      </main>
    );
  }

  // Pull both player names + the active game.
  const [a] = await db
    .select()
    .from(players)
    .where(eq(players.id, match.playerAId));
  const b = match.playerBId
    ? (
        await db.select().from(players).where(eq(players.id, match.playerBId))
      )[0]
    : null;

  const allGames = await db
    .select()
    .from(games)
    .where(eq(games.matchId, match.id))
    .orderBy(games.gameNumber);
  const activeGame =
    allGames.find((g) => g.winnerId === null) ?? allGames[allGames.length - 1];

  const aWins = allGames.filter((g) => g.winnerId === a.id).length;
  const bWins = b
    ? allGames.filter((g) => g.winnerId === b.id).length
    : 0;

  // Figure out which side I am.
  const mySide: "a" | "b" = me.playerId === match.playerAId ? "a" : "b";

  const [round] = match.roundId
    ? await db.select().from(rounds).where(eq(rounds.id, match.roundId))
    : [undefined];

  return (
    <PlayClient
      eventId={id}
      eventName={event.name}
      leagueSlug={league?.slug ?? null}
      tableNumber={match.tableNumber}
      matchId={match.id}
      mySide={mySide}
      players={{ a: toTablePlayer(a), b: b ? toTablePlayer(b) : null }}
      startingLife={event.startingLife}
      initialGame={activeGame}
      initialWins={{ a: aWins, b: bWins }}
      initialTimeTurn={match.timeTurn}
      roundStartedAtIso={round?.startedAt?.toISOString() ?? null}
      roundDurationSec={event.roundDurationSec}
      earlyRoundNumber={
        match.lockedAt && round?.status === "pending" ? round.roundNumber : null
      }
      organizeHref={view.organizerMode ? `/events/${id}/manage` : undefined}
    />
  );
}
