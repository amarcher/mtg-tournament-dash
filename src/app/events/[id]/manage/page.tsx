import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getEvent,
  getEventRoster,
  getEventRounds,
  getLeague,
  getGameWinsByMatch,
  getMatchIdsWithRecordedGames,
  getPairingInputs,
  getResultsSincePendingDraw,
  getPendingRound,
  getRoundMatches,
  getEventStandings,
  listLeaguePlayers,
  listRunningEventMatches,
  sweepStaleWizardJobs,
} from "@/db/queries";
import {
  addExistingPlayerToEventAction,
  addManualPairingAction,
  addRoundAction,
  autoSplitTeamsAction,
  cancelPendingRoundAction,
  completeRoundAction,
  confirmRoundAction,
  dropPendingMatchAction,
  endEventAction,
  lockEarlyPairingAction,
  previewNextRoundAction,
  regeneratePendingPairingsAction,
  removeEventPlayerAction,
  reopenEventAction,
  revertRoundToPairingsAction,
  setEventTeamsAction,
  swapActiveMatchPlayersAction,
  swapMatchPlayersAction,
  unlockEarlyPairingAction,
  updateEventAction,
} from "@/app/events/actions";
import { qrDataUrl } from "@/lib/qr";
import { getPublicBaseUrl } from "@/lib/public-url";
import { formatPollDate } from "@/lib/schedule-types";
import { AppChrome, StatusBadge } from "@/app/components/AppChrome";
import { OrganizerGate } from "@/app/components/OrganizerGate";
import { isLeagueOrganizer } from "@/lib/authz";
import { readOrganizerModeCookie } from "@/lib/organizer-mode";
import { getCurrentLeaguePlayer } from "@/lib/auth";
import { CopyButton } from "@/app/components/CopyButton";
import { ShareButton } from "@/app/components/ShareButton";
import { formatPct } from "@/lib/format";
import { draftSeatOrder } from "@/lib/draft-seating";
import { lockablePlayers } from "@/lib/pairings/early";
import {
  computeTeamStandings,
  formatLabel,
  sidesFor,
  splitTeams,
  TEAM_SIDES,
  teamDraftSeating,
  teamGameWinsLine,
  teamNamesFor,
  teamWinsLine,
  THREE_TEAM_ROUNDS,
  type TeamSide,
} from "@/lib/team-draft";
import { TeamChip, TEAM_STYLES } from "../TeamChip";
import { ResultButton, TimeButton, UndoResultButton } from "./ResultButtons";
import { outcomeAtTime } from "@/lib/time-call";
import { PairingBuilder } from "./PairingBuilder";
import { DraftSeating } from "../DraftSeating";

export const dynamic = "force-dynamic";

/** The event's lifecycle, drawn as a five-segment progress bar. */
const STEPS = ["Seat", "Pair", "Play", "Close", "Finish"];

export default async function ManagePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const event = await getEvent(id);
  if (!event) notFound();

  // Gate before any work: this page exposes per-player join-token QRs on top
  // of the admin controls, so unauthorized visits shouldn't render (or write)
  // anything.
  const gatedLeague = await getLeague(event.leagueId);
  if (!(await isLeagueOrganizer(event.leagueId))) {
    return (
      <OrganizerGate league={gatedLeague} next={`/events/${id}/manage`} />
    );
  }

  // Reap stale wizardize jobs across the league before rendering the roster
  // (manage view shows every player's spinner state).
  await sweepStaleWizardJobs();

  const league = gatedLeague;
  const [roster, rounds, standings, pendingRound, leaguePlayers, leagueMe] =
    await Promise.all([
      getEventRoster(id),
      getEventRounds(id),
      getEventStandings(id),
      getPendingRound(id),
      listLeaguePlayers(event.leagueId),
      getCurrentLeaguePlayer(event.leagueId),
    ]);
  const rosterIds = new Set(roster.map((p) => p.playerId));
  // The organizer's own seat, if this browser knows which wizard they are —
  // "My table" goes through the join route so it sets the event cookie too.
  const myRosterRow = leagueMe
    ? roster.find((p) => p.playerId === leagueMe.id)
    : undefined;
  const addablePlayers = leaguePlayers.filter((p) => !rosterIds.has(p.id));

  const pendingMatches = pendingRound
    ? await getRoundMatches(pendingRound.id)
    : [];
  // Tables the organizer locked in early are already playing; the rest of the
  // pending round is the draw, and the round only counts as "previewed" once
  // that draw exists.
  const lockedPending = pendingMatches.filter(
    ({ match }) => match.lockedAt !== null
  );
  const draftedPending = pendingMatches.filter(
    ({ match }) => match.lockedAt === null
  );
  const lockedIds = new Set(
    lockedPending.flatMap(({ match }) =>
      match.playerBId ? [match.playerAId, match.playerBId] : [match.playerAId]
    )
  );
  const pairedIds = new Set<string>();
  for (const { match } of pendingMatches) {
    pairedIds.add(match.playerAId);
    if (match.playerBId) pairedIds.add(match.playerBId);
  }
  const pendingDrawn =
    draftedPending.length > 0 ||
    (lockedPending.length > 0 &&
      roster.every((p) => p.droppedAt || pairedIds.has(p.playerId)));
  const pendingPlayersById = new Map(
    pendingMatches.flatMap(({ playerA, playerB }) =>
      [playerA, playerB].flatMap((p) =>
        p
          ? [
              [
                p.id,
                { playerId: p.id, name: p.displayName, avatarUrl: p.avatarUrl },
              ] as const,
            ]
          : []
      )
    )
  );
  const isTeamDraft = event.format === "team_draft";
  const teams = splitTeams(roster);
  const teamSides = sidesFor(event.teamCount);
  const threeTeams = isTeamDraft && event.teamCount === 3;
  const teamNames = teamNamesFor(event);
  const teamSeating = teamDraftSeating(roster, event.teamCount);
  const teamsReady = teamSeating !== null;
  const teamSizes = teamSides.map((side) => teams[side].length);
  const teamsEven = new Set(teamSizes).size === 1;
  // Seats on a side the event no longer uses (it was switched down from
  // three teams) count as unplaced.
  const unplacedSeats = [
    ...teams.unassigned,
    ...TEAM_SIDES.filter((side) => !teamSides.includes(side)).flatMap((side) => teams[side]),
  ];
  const teamScore = isTeamDraft
    ? computeTeamStandings(standings, event.teamCount)
    : null;
  // Round-1 pairings previewed before the event starts define the draft pod's
  // seating (the broadcast shows the same chart). A team draft seats by side
  // instead — A, B, (C,) A, B, (C,) … — and needs no pairings at all.
  const draftSeats =
    isTeamDraft && event.status === "draft" && teamSeating
      ? teamSeating.map((pid) => {
          const p = roster.find((r) => r.playerId === pid)!;
          return {
            playerId: p.playerId,
            name: p.displayName,
            avatarUrl: p.avatarUrl,
            team: p.team,
          };
        })
      : !isTeamDraft &&
          pendingRound?.roundNumber === 1 &&
          event.status === "draft"
        ? draftSeatOrder(pendingMatches.map(({ match }) => match)).map(
            (pid) => pendingPlayersById.get(pid)!
          )
        : [];
  const nameById = new Map(roster.map((p) => [p.playerId, p.displayName]));
  const lateResults = pendingRound && pendingDrawn
    ? (await getResultsSincePendingDraw(id, pendingRound.id)).map(
        ({ match }) => {
          const a = nameById.get(match.playerAId) ?? "?";
          const b = match.playerBId ? nameById.get(match.playerBId) ?? "?" : null;
          if (!b) return `${a} (bye)`;
          if (match.isDraw) return `${a} drew ${b}`;
          return match.winnerId === match.playerAId
            ? `${a} beat ${b}`
            : `${b} beat ${a}`;
        }
      )
    : [];
  const pastOpponents = pendingRound
    ? Object.fromEntries(
        (await getPairingInputs(id)).map((p) => [p.playerId, p.opponentsFaced])
      )
    : {};
  const unpaired = pendingRound
    ? roster.filter((p) => !pairedIds.has(p.playerId) && !p.droppedAt)
    : [];

  // Use the same LAN-aware base URL helper as the broadcast view so the QRs
  // here resolve to a host phones can actually reach (not localhost).
  const baseUrl = await getPublicBaseUrl();
  const rosterQrs = await Promise.all(
    roster.map((p) =>
      qrDataUrl(`${baseUrl}/events/${id}/join/${p.joinToken}`)
    )
  );
  const rosterJoinUrls = roster.map(
    (p) => `${baseUrl}/events/${id}/join/${p.joinToken}`
  );

  const activeRound = rounds.find((r) => r.status === "active");
  const activeMatches = activeRound
    ? await getRoundMatches(activeRound.id)
    : [];
  const gameWinsByMatch = await getGameWinsByMatch(
    [...activeMatches, ...lockedPending]
      .filter(({ match }) => match.status !== "complete")
      .map(({ match }) => match.id)
  );
  const timeLabel = ({
    match,
    playerA,
    playerB,
  }: (typeof activeMatches)[number]) => {
    const wins = gameWinsByMatch.get(match.id);
    const a = wins?.get(playerA.id) ?? 0;
    const b = playerB ? wins?.get(playerB.id) ?? 0 : 0;
    const outcome = outcomeAtTime(a, b);
    if (outcome === "draw") return `Time — draw (${a}–${b})`;
    return outcome === "a"
      ? `Time — ${playerA.displayName} wins ${a}–${b}`
      : `Time — ${playerB!.displayName} wins ${b}–${a}`;
  };
  const incompleteCount = activeMatches.filter(
    (r) => r.match.status !== "complete"
  ).length;
  // Tables with a recorded game winner: no longer safe to re-seat or revert.
  const matchIdsWithGames = activeRound
    ? await getMatchIdsWithRecordedGames(activeRound.id)
    : [];
  const roundHasAnyResult =
    activeMatches.some(
      ({ match }) =>
        match.playerBId !== null &&
        (match.status === "complete" || match.isDraw)
    ) || matchIdsWithGames.length > 0;
  const swappableActive = activeMatches.filter(
    ({ match }) =>
      match.status === "in_progress" &&
      match.playerBId !== null &&
      !matchIdsWithGames.includes(match.id)
  );
  const completedRoundsCount = rounds.filter(
    (r) => r.status === "complete"
  ).length;
  const isComplete = event.status === "complete";
  // Early pairings: two players done with the running round can be seated
  // for the next one now. Who qualifies is the pure helper's call; the lists
  // here just feed the form.
  const earlyRoundNumber =
    pendingRound?.roundNumber ??
    completedRoundsCount + (activeRound ? 1 : 0) + 1;
  const canLockEarly =
    !isComplete &&
    !isTeamDraft &&
    event.status === "active" &&
    earlyRoundNumber <= event.totalRounds;
  const lockable = canLockEarly
    ? lockablePlayers(
        roster,
        (await listRunningEventMatches(id)).map((r) => r.match),
        lockedPending.map(({ match }) => match)
      )
    : [];
  const earlyIdsWithGames = pendingRound
    ? await getMatchIdsWithRecordedGames(pendingRound.id)
    : [];
  const showEarlyPanel =
    lockedPending.length > 0 || (canLockEarly && lockable.length >= 2);
  // Rounds whose results would count if the organizer ended right now: every
  // closed round, plus the active one once its last match is reported.
  const roundsIfEndedNow =
    completedRoundsCount + (activeRound && incompleteCount === 0 ? 1 : 0);
  // Name the champion from the locked-in placements, not live standings —
  // results can still be edited after completion, and the banner must agree
  // with the finalStanding table shown below it. A team draft names the team.
  const champion = teamScore
    ? teamScore.leader
      ? teamNames[teamScore.leader]
      : null
    : (roster.find((p) => p.finalStanding === 1)?.displayName ??
      standings[0]?.displayName);
  const roundsRemaining =
    event.totalRounds -
    (completedRoundsCount +
      (activeRound ? 1 : 0) +
      (pendingRound && pendingDrawn ? 1 : 0));
  const nextRoundNumber = completedRoundsCount + (activeRound ? 1 : 0) + 1;
  const now: { step: number; title: string; detail: string } = isComplete
    ? { step: 5, title: "Finished", detail: "Final standings are locked in." }
    : pendingRound && pendingDrawn
      ? {
          step: 2,
          title: `Round ${pendingRound.roundNumber} · review pairings`,
          detail: "Swap, drop or re-roll, then start the round.",
        }
      : activeRound
        ? incompleteCount > 0
          ? {
              step: 3,
              title: `Round ${activeRound.roundNumber} in progress`,
              detail: `${incompleteCount} of ${activeMatches.length} table${
                activeMatches.length === 1 ? "" : "s"
              } still playing.`,
            }
          : {
              step: 4,
              title: `Round ${activeRound.roundNumber} · every table reported`,
              detail: "Close the round to lock results, or preview the next one.",
            }
        : roundsRemaining > 0
          ? completedRoundsCount === 0
            ? {
                step: 1,
                title: isTeamDraft ? "Pick the teams" : "Get everyone seated",
                detail: isTeamDraft
                  ? teamsReady && teamsEven
                    ? `Teams are set — seat everyone ${threeTeams ? "A-B-C-A-B-C" : "A-B-A-B"}, draft, then preview round 1.`
                    : "Put every player on a team (equal sizes), then preview round 1."
                  : "Share join links or the claim QR, then preview round 1.",
              }
            : {
                step: 2,
                title: `Ready for round ${nextRoundNumber}`,
                detail: "Preview pairings when everyone's back at the table.",
              }
          : {
              step: 4,
              title: "All rounds played",
              detail: "End the event to tabulate the winner.",
            };

  const previewNext = async () => {
    "use server";
    await previewNextRoundAction(id);
  };
  const confirmPending = async () => {
    "use server";
    await confirmRoundAction(id);
  };
  const cancelPending = async () => {
    "use server";
    await cancelPendingRoundAction(id);
  };
  const revertActive = async () => {
    "use server";
    await revertRoundToPairingsAction(id);
  };
  const regeneratePending = async () => {
    "use server";
    await regeneratePendingPairingsAction(id);
  };
  const completeActive = async () => {
    "use server";
    await completeRoundAction(id);
  };
  const endEvent = async () => {
    "use server";
    await endEventAction(id);
  };
  const reopenEvent = async () => {
    "use server";
    await reopenEventAction(id);
  };
  const addRound = async () => {
    "use server";
    await addRoundAction(id);
  };

  return (
    <AppChrome
      league={league}
      player={leagueMe}
      isOrganizer
      organizerMode={await readOrganizerModeCookie()}
      active="organize"
    >
      <main className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
        <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold sm:text-3xl">{event.name}</h1>
              <StatusBadge status={event.status} />
            </div>
            <p className="mt-1 text-sm text-ink-dim">
              {formatLabel(event.format, event.teamCount)} · {event.totalRounds} rounds · life {event.startingLife}
              {event.setName && <> · {event.setName}</>}
              {event.scheduledAt && <> · {formatPollDate(event.scheduledAt)}</>}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {myRosterRow && !isComplete && (
              <Link
                href={`/events/${id}/join/${myRosterRow.joinToken}`}
                className="rounded-[8px] px-4 py-2.5 text-sm btn-gold"
              >
                My table →
              </Link>
            )}
            <Link
              href={`/events/${id}/broadcast`}
              target="_blank"
              className="rounded-[8px] px-4 py-2.5 text-sm btn-ghost"
            >
              Broadcast ↗
            </Link>
            <ShareButton
              label={isComplete ? "Share results" : "Share with players"}
              className="rounded-[8px] px-4 py-2.5 text-sm btn-ghost"
            />
          </div>
        </div>


      <section className="mb-8 rounded-panel border border-line-strong bg-[linear-gradient(135deg,rgb(255_215_106/0.12),rgb(255_160_60/0.03)_60%),var(--color-surface)] p-5 shadow-e2">
        <div className="flex items-center gap-1.5" aria-hidden>
          {STEPS.map((label, index) => {
            const step = index + 1;
            return (
              <span
                key={label}
                className={`h-1.5 flex-1 rounded-full ${
                  step < now.step
                    ? "bg-emerald-400/70"
                    : step === now.step
                      ? "bg-gold"
                      : "bg-white/10"
                }`}
              />
            );
          })}
        </div>
        <div className="mt-4 label-caps text-gold">
          Step {now.step} of {STEPS.length} · {STEPS[now.step - 1]}
        </div>
        <h2 className="mt-1.5 text-xl font-bold">{now.title}</h2>
        <p className="mt-1 text-sm text-ink-dim">{now.detail}</p>
        <div className="mt-4">
      {isComplete ? (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm text-zinc-300">
                {teamScore ? (
                  <>
                    {champion ? (
                      <>
                        <strong className="text-amber-200">{champion}</strong> win{" "}
                        {teamWinsLine(teamScore)}
                        {teamScore.decidedBy === "game_wins" && (
                          <> on game wins ({teamGameWinsLine(teamScore)})</>
                        )}
                      </>
                    ) : (
                      <>
                        A tie — {teamWinsLine(teamScore)} on matches and{" "}
                        {teamGameWinsLine(teamScore)} on games
                      </>
                    )}{" "}
                    · locked in after {completedRoundsCount} round
                    {completedRoundsCount === 1 ? "" : "s"}.
                  </>
                ) : champion ? (
                  <>
                    Champion: <strong className="text-amber-200">{champion}</strong> · final
                    standings locked in after {completedRoundsCount} round
                    {completedRoundsCount === 1 ? "" : "s"}.
                  </>
                ) : (
                  "Final standings are locked in below."
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-start gap-2">
              <Link
                href={`/events/${id}/broadcast`}
                target="_blank"
                className="rounded-[8px] px-5 py-3 text-sm btn-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
              >
                View results
              </Link>
              <form action={addRound}>
                <button
                  type="submit"
                  className="rounded-[8px] px-5 py-3 text-sm btn-ghost focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                  title="Reopen the event and schedule one more round"
                >
                  Add a round
                </button>
              </form>
              <details className="group">
                <summary className="cursor-pointer list-none rounded-[8px] px-5 py-3 text-sm btn-ghost focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70">
                  Reopen…
                </summary>
                <div className="mt-2 w-full max-w-md rounded-[10px] border border-line bg-canvas p-4">
                  <p className="mb-3 text-xs text-zinc-400">
                    Unlock final standings and set the event back to in-progress
                    so you can play more rounds or re-end it. Match results and
                    ELO are kept.
                  </p>
                  <form action={reopenEvent}>
                    <button
                      type="submit"
                      className="rounded-[8px] px-5 py-3 text-sm btn-ghost focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                    >
                      Reopen event
                    </button>
                  </form>
                </div>
              </details>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-start gap-3">
          {!(pendingRound && pendingDrawn) && roundsRemaining > 0 && (
            <div>
              <form action={previewNext}>
                <button
                  type="submit"
                  className="rounded-[8px] px-5 py-3 text-sm btn-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                >
                  {lockedPending.length > 0
                    ? `Pair the rest of round ${nextRoundNumber}`
                    : `Preview round ${nextRoundNumber}`}
                </button>
              </form>
              {activeRound && incompleteCount > 0 && (
                <p className="mt-2 max-w-xs text-xs text-amber-200">
                  {incompleteCount} table{incompleteCount === 1 ? "" : "s"}{" "}
                  haven&apos;t reported yet — pairings previewed now won&apos;t
                  see those results. Waiting on them (or re-rolling once
                  they&apos;re in) gives better matchups.
                </p>
              )}
            </div>
          )}
          {activeRound && (
            <form action={completeActive}>
              <button
                type="submit"
                disabled={incompleteCount > 0}
                className="rounded-[8px] bg-emerald-400 px-5 py-3 text-sm font-bold text-zinc-950 shadow-e1 transition hover:bg-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 disabled:cursor-not-allowed disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-faint disabled:shadow-none"
                title={
                  incompleteCount > 0
                    ? `${incompleteCount} match(es) need a result first`
                    : ""
                }
              >
                {incompleteCount > 0
                  ? `Complete round (${incompleteCount} pending)`
                  : `Complete round ${activeRound.roundNumber}`}
              </button>
            </form>
          )}
          {activeRound && !roundHasAnyResult && !pendingRound && (
            <details className="group">
              <summary className="cursor-pointer list-none rounded-[8px] px-5 py-3 text-sm btn-ghost focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70">
                Un-start round…
              </summary>
              <div className="mt-2 w-full max-w-md rounded-[10px] border border-line bg-canvas p-4">
                <p className="mb-3 text-xs text-zinc-400">
                  Retract round {activeRound.roundNumber} and go back to the
                  review-pairings screen — swap, drop, or re-roll, then confirm
                  again. Players&apos; phones return to the waiting room. Any
                  life taps this round are discarded. Unavailable once a result
                  is reported.
                </p>
                <form action={revertActive}>
                  <button
                    type="submit"
                    className="rounded-[8px] px-5 py-3 text-sm btn-ghost focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                  >
                    Back to pairings
                  </button>
                </form>
              </div>
            </details>
          )}
          {(completedRoundsCount >= 1 || activeRound) && (
            <details className="group">
              <summary className="cursor-pointer list-none rounded-[8px] border border-rose-400/40 bg-rose-500/10 px-5 py-3 text-sm font-semibold text-rose-200 transition hover:bg-rose-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/70">
                End event early…
              </summary>
              <div className="mt-2 w-full max-w-md rounded-[10px] border border-rose-400/30 bg-canvas p-4">
                {activeRound && incompleteCount > 0 ? (
                  <p className="text-xs text-amber-200">
                    Report the {incompleteCount} pending match
                    {incompleteCount === 1 ? "" : "es"} in round{" "}
                    {activeRound.roundNumber} before ending the event.
                  </p>
                ) : (
                  <>
                    <p className="mb-3 text-xs text-zinc-400">
                      Finish the tournament now and tabulate the winner from the{" "}
                      {roundsIfEndedNow} round{roundsIfEndedNow === 1 ? "" : "s"}{" "}
                      played so far. Final standings get locked in and this
                      can&apos;t be undone.
                      {lockedPending.some(({ match }) => match.status === "complete")
                        ? ` Round ${earlyRoundNumber} already has a finished early table — clear its result (or play the round out) first.`
                        : lockedPending.length > 0
                          ? ` The early table${lockedPending.length === 1 ? "" : "s"} for round ${earlyRoundNumber} won't count.`
                          : ""}
                    </p>
                    <form action={endEvent}>
                      <button
                        type="submit"
                        className="rounded-[8px] bg-rose-400 px-5 py-3 text-sm font-bold text-zinc-950 transition hover:bg-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/70"
                      >
                        End event &amp; tabulate winner
                      </button>
                    </form>
                  </>
                )}
              </div>
            </details>
          )}
        </div>
      )}
        </div>
      </section>

      {isTeamDraft && !isComplete && (
        <section className="mb-10 rounded-xl border border-line bg-surface p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="text-sm font-medium uppercase tracking-[0.2em] text-zinc-400">
              Teams
            </h2>
            {event.status === "draft" && (
              <div className="flex flex-wrap gap-2">
                <form action={autoSplitTeamsAction}>
                  <input type="hidden" name="eventId" value={id} />
                  <input type="hidden" name="mode" value="balanced" />
                  <button
                    type="submit"
                    className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
                    title="Snake-draft by ELO so the rating totals are close"
                  >
                    Balance by ELO
                  </button>
                </form>
                <form action={autoSplitTeamsAction}>
                  <input type="hidden" name="eventId" value={id} />
                  <input type="hidden" name="mode" value="random" />
                  <button
                    type="submit"
                    className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
                  >
                    Shuffle
                  </button>
                </form>
              </div>
            )}
          </div>
          {event.status === "draft" ? (
            threeTeams ? (
              <p className="mb-3 text-xs text-zinc-500">
                Every match is against another team, best of three —{" "}
                {event.totalRounds} round{event.totalRounds === 1 ? "" : "s"}, with
                any bye rotating so each team sits out equally. Byes don&apos;t
                count toward a team&apos;s total. Rename the teams under Event
                details. Sides lock when round 1 starts.
              </p>
            ) : (
              <p className="mb-3 text-xs text-zinc-500">
                Every {teamNames.a} player faces every {teamNames.b} player once,
                best of three — {Math.max(teams.a.length, teams.b.length)} round
                {Math.max(teams.a.length, teams.b.length) === 1 ? "" : "s"}. Rename
                the teams under Event details. Sides lock when round 1 starts.
              </p>
            )
          ) : (
            <p className="mb-3 text-xs text-zinc-500">
              Sides are locked for the rest of the event. A player added late
              can still be placed.
            </p>
          )}
          {(!teamsReady || !teamsEven) && event.status === "draft" && (
            <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-200">
              {unplacedSeats.length > 0
                ? `${unplacedSeats.length} player${unplacedSeats.length === 1 ? " isn't" : "s aren't"} on a team yet.`
                : teamSides.some((side) => teams[side].length === 0)
                  ? "Every team needs at least one player."
                  : `Teams are ${teamSizes.join(" vs ")} — they need to match before round 1.`}
            </p>
          )}
          <form action={setEventTeamsAction}>
            <input type="hidden" name="eventId" value={id} />
            <div className={`grid gap-3 ${threeTeams ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
              {teamSides.map((side) => (
                <div
                  key={side}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 p-3"
                >
                  <div className={`mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide ${TEAM_STYLES[side].text}`}>
                    <span className={`h-2 w-2 rounded-full ${TEAM_STYLES[side].dot}`} />
                    {teamNames[side]}
                    <span className="font-normal text-zinc-500">
                      · {teams[side].length}
                    </span>
                  </div>
                  <ul className="space-y-1.5">
                    {teams[side].map((p) => (
                      <TeamSeatRow
                        key={p.playerId}
                        seat={p}
                        locked={event.status !== "draft"}
                        teamNames={teamNames}
                        sides={teamSides}
                      />
                    ))}
                    {teams[side].length === 0 && (
                      <li className="text-xs text-zinc-600">Nobody yet</li>
                    )}
                  </ul>
                </div>
              ))}
            </div>
            {unplacedSeats.length > 0 && (
              <div className="mt-3 rounded-lg border border-amber-500/30 bg-zinc-950 p-3">
                <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-300">
                  Unassigned · {unplacedSeats.length}
                </div>
                <ul className="space-y-1.5">
                  {unplacedSeats.map((p) => (
                    <TeamSeatRow
                      key={p.playerId}
                      seat={p}
                      locked={false}
                      teamNames={teamNames}
                      sides={teamSides}
                    />
                  ))}
                </ul>
              </div>
            )}
            {(event.status === "draft" || unplacedSeats.length > 0) && (
              <button
                type="submit"
                className="mt-3 rounded-[8px] px-4 py-2.5 text-sm btn-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
              >
                Save teams
              </button>
            )}
          </form>

          {draftSeats.length > 0 && (
            <div className="mt-5 rounded-lg border border-zinc-800 bg-zinc-950 p-3">
              <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-medium uppercase tracking-[0.2em] text-zinc-400">
                  Draft seating
                </h3>
                <p className="text-xs text-zinc-500">
                  Teams alternate around the table. Also on the broadcast screen.
                </p>
              </div>
              <DraftSeating
                seats={draftSeats}
                setName={event.setName}
                teamNames={teamNames}
                className="mx-auto max-w-lg"
              />
            </div>
          )}
        </section>
      )}

      {pendingRound && pendingDrawn && (
        <section className="mb-10 rounded-xl border border-amber-500/40 bg-amber-500/5 p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="text-sm font-medium uppercase tracking-[0.2em] text-amber-300">
              Round {pendingRound.roundNumber} — review pairings
            </h2>
            <div className="flex flex-wrap gap-2">
              <form action={regeneratePending}>
                <button
                  type="submit"
                  className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
                >
                  Re-roll auto pairings
                </button>
              </form>
              <form action={cancelPending}>
                <button
                  type="submit"
                  className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800"
                >
                  Cancel preview
                </button>
              </form>
              <form action={confirmPending}>
                <button
                  type="submit"
                  className={
                    lateResults.length > 0
                      ? "rounded-md border border-emerald-500/50 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/10"
                      : "rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400"
                  }
                >
                  {lateResults.length > 0
                    ? "Start with these anyway →"
                    : "Confirm and start →"}
                </button>
              </form>
            </div>
          </div>
          {activeRound && incompleteCount > 0 && (
            <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-200">
              {incompleteCount} table{incompleteCount === 1 ? "" : "s"} in round{" "}
              {activeRound.roundNumber} still {incompleteCount === 1 ? "hasn't" : "haven't"}{" "}
              reported — these pairings don&apos;t reflect those results.
              Re-roll once they&apos;re in (unless you&apos;re excusing that
              pair from this round).
            </p>
          )}
          {lateResults.length > 0 && (
            <div className="mb-3 rounded-md border border-rose-400/50 bg-rose-500/10 px-3 py-3">
              <p className="text-sm font-semibold text-rose-100">
                These pairings were drawn before{" "}
                {lateResults.length === 1
                  ? "a result"
                  : `${lateResults.length} results`}{" "}
                came in
              </p>
              <p className="mt-1 text-xs text-rose-200/80">
                {lateResults.join(" · ")} — the draw didn&apos;t count{" "}
                {lateResults.length === 1 ? "it" : "them"}, so players may be
                paired against the wrong records.
              </p>
              <form action={regeneratePending} className="mt-3">
                <button
                  type="submit"
                  className="min-h-11 rounded-md btn-gold px-4 py-2 text-sm"
                >
                  Re-roll with latest results
                </button>
              </form>
            </div>
          )}
          <p className="mb-3 text-xs text-amber-200/70">
            Players won&apos;t see this round until you confirm. Swap players
            between tables, drop a pair that doesn&apos;t want to play (they
            keep their current match open on their phone), or add a manual
            pairing.
          </p>

          {!isTeamDraft && draftSeats.length > 0 && (
            <div className="mb-5 rounded-lg border border-amber-500/20 bg-zinc-950 p-3">
              <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-medium uppercase tracking-[0.2em] text-amber-300">
                  Draft seating
                </h3>
                <p className="text-xs text-zinc-500">
                  Round-1 opponents sit across from each other. Also on the
                  broadcast screen.
                </p>
              </div>
              <DraftSeating
                seats={draftSeats}
                setName={event.setName}
                className="mx-auto max-w-lg"
              />
            </div>
          )}

          <ul className="space-y-2">
            {lockedPending.map(({ match, playerA, playerB }) => (
              <li
                key={match.id}
                className="flex flex-wrap items-center gap-3 rounded-md border border-sky-500/30 bg-sky-500/5 p-3"
              >
                <span className="font-mono text-xs text-zinc-500">
                  T{match.tableNumber}
                </span>
                <span className="flex-1 text-sm">
                  <strong>{playerA.displayName}</strong>{" "}
                  <span className="text-zinc-500">vs</span>{" "}
                  <strong>{playerB?.displayName ?? "BYE"}</strong>
                </span>
                <span className="rounded-full bg-sky-500/15 px-2.5 py-0.5 text-xs font-medium text-sky-200">
                  {match.status === "complete" ? "early · finished" : "early · playing now"}
                </span>
              </li>
            ))}
            {draftedPending.map(({ match, playerA, playerB }) => (
              <li
                key={match.id}
                className="flex flex-wrap items-center gap-3 rounded-md border border-amber-500/30 bg-zinc-900 p-3"
              >
                <span className="font-mono text-xs text-zinc-500">
                  T{match.tableNumber}
                </span>
                {isTeamDraft && (
                  <TeamSeatDot team={roster.find((r) => r.playerId === playerA.id)?.team} />
                )}
                <SwapPicker
                  label={playerA.displayName}
                  matchId={match.id}
                  side="a"
                  pendingMatches={draftedPending}
                  unpaired={unpaired}
                />
                <span className="text-zinc-500">vs</span>
                {isTeamDraft && playerB && (
                  <TeamSeatDot team={roster.find((r) => r.playerId === playerB.id)?.team} />
                )}
                <SwapPicker
                  label={playerB?.displayName ?? "BYE"}
                  matchId={match.id}
                  side="b"
                  pendingMatches={draftedPending}
                  unpaired={unpaired}
                  isBye={playerB === null}
                />
                <form
                  action={async () => {
                    "use server";
                    await dropPendingMatchAction({ matchId: match.id });
                  }}
                  className="ml-auto"
                >
                  <button
                    type="submit"
                    className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 transition hover:bg-red-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/70"
                    title="Excuse this pair from the round — their previous match stays playable"
                  >
                    Drop pair
                  </button>
                </form>
              </li>
            ))}
          </ul>

          <details className="group mt-4 rounded-md border border-zinc-800 bg-zinc-950">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-sm font-medium text-zinc-200 hover:bg-zinc-900 active:bg-zinc-900">
              Pair everyone by hand
              <span className="text-xs text-zinc-500 group-open:hidden">
                ignore records, pick every matchup
              </span>
            </summary>
            <div className="border-t border-zinc-800 p-3">
              <PairingBuilder
                key={draftedPending
                  .map(({ match }) => `${match.playerAId}:${match.playerBId}`)
                  .join(",")}
                eventId={id}
                players={roster
                  .filter((p) => !p.droppedAt && !lockedIds.has(p.playerId))
                  .map((p) => ({
                    playerId: p.playerId,
                    displayName: p.displayName,
                  }))}
                initialTables={draftedPending.map(({ match }) => ({
                  a: match.playerAId,
                  b: match.playerBId,
                }))}
                pastOpponents={pastOpponents}
              />
            </div>
          </details>

          {unpaired.length > 0 && (
            <div className="mt-4 rounded-md border border-zinc-800 bg-zinc-950 p-3">
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-400">
                Unpaired this round ({unpaired.length})
              </div>
              <div className="mb-3 flex flex-wrap gap-1.5">
                {unpaired.map((p) => (
                  <span
                    key={p.playerId}
                    className="rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-0.5 text-xs text-zinc-300"
                  >
                    {p.displayName}
                  </span>
                ))}
              </div>
              {unpaired.length >= 1 && (
                <form
                  action={async (fd) => {
                    "use server";
                    const playerAId = String(fd.get("playerAId") ?? "");
                    const playerBId = String(fd.get("playerBId") ?? "");
                    await addManualPairingAction({
                      roundId: pendingRound.id,
                      playerAId,
                      playerBId: playerBId || null,
                    });
                  }}
                  className="flex flex-wrap items-center gap-2"
                >
                  <select
                    name="playerAId"
                    required
                    defaultValue=""
                    className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs"
                  >
                    <option value="" disabled>
                      Player A
                    </option>
                    {unpaired.map((p) => (
                      <option key={p.playerId} value={p.playerId}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>
                  <span className="text-xs text-zinc-500">vs</span>
                  <select
                    name="playerBId"
                    defaultValue=""
                    className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs"
                  >
                    <option value="">(bye)</option>
                    {unpaired.map((p) => (
                      <option key={p.playerId} value={p.playerId}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>
                  <button
                    type="submit"
                    className="rounded-md btn-gold px-3 py-1.5 text-xs"
                  >
                    Add pairing
                  </button>
                </form>
              )}
            </div>
          )}
        </section>
      )}

      {showEarlyPanel && (
        <section className="mb-10 rounded-xl border border-sky-500/30 bg-sky-500/5 p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="text-sm font-medium uppercase tracking-[0.2em] text-sky-300">
              Round {earlyRoundNumber} — early tables
            </h2>
            <p className="text-xs text-zinc-400">
              Two players who are done for this round can start their round{" "}
              {earlyRoundNumber} match now. When you pair round{" "}
              {earlyRoundNumber}, everyone else is seated around them.
            </p>
          </div>
          {lockedPending.length > 0 && (
            <ul className="mb-4 space-y-2">
              {lockedPending.map(({ match, playerA, playerB }) => {
                const done = match.status === "complete";
                const winnerName =
                  done && match.winnerId
                    ? match.winnerId === playerA.id
                      ? playerA.displayName
                      : playerB?.displayName ?? null
                    : null;
                const untouched = !earlyIdsWithGames.includes(match.id);
                return (
                  <li
                    key={match.id}
                    className={`flex flex-wrap items-center gap-3 rounded-md border p-4 ${
                      done
                        ? "border-zinc-800 bg-zinc-900/60"
                        : "border-sky-500/40 bg-zinc-900"
                    }`}
                  >
                    <span className="font-mono text-xs text-zinc-500">
                      T{match.tableNumber}
                    </span>
                    <span className="flex-1">
                      <strong>{playerA.displayName}</strong>{" "}
                      <span className="text-zinc-500">vs</span>{" "}
                      <strong>{playerB?.displayName ?? "BYE"}</strong>
                    </span>
                    {done ? (
                      <span className="flex items-center gap-3">
                        <span className="text-xs text-emerald-400">
                          {match.isDraw
                            ? "draw"
                            : winnerName
                              ? `✓ ${winnerName}`
                              : "complete"}
                        </span>
                        {playerB && <UndoResultButton matchId={match.id} />}
                      </span>
                    ) : (
                      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
                        <TimeButton
                          matchId={match.id}
                          label={timeLabel({ match, playerA, playerB })}
                        />
                        <ResultButton
                          matchId={match.id}
                          outcome="a"
                          label={`${playerA.displayName} wins`}
                        />
                        <ResultButton
                          matchId={match.id}
                          outcome="b"
                          label={`${playerB!.displayName} wins`}
                        />
                        <ResultButton
                          matchId={match.id}
                          outcome="draw"
                          label="Draw"
                          variant="muted"
                        />
                        {untouched && (
                          <form
                            action={async () => {
                              "use server";
                              await unlockEarlyPairingAction({ matchId: match.id });
                            }}
                          >
                            <button
                              type="submit"
                              className="min-h-11 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                              title="Take the pairing back — possible until a game is recorded"
                            >
                              Unpair
                            </button>
                          </form>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {canLockEarly && lockable.length >= 2 && (
            <form
              action={async (fd) => {
                "use server";
                await lockEarlyPairingAction({
                  eventId: id,
                  playerAId: String(fd.get("playerAId") ?? ""),
                  playerBId: String(fd.get("playerBId") ?? ""),
                });
              }}
              className="flex flex-wrap items-center gap-2"
            >
              <select
                name="playerAId"
                required
                defaultValue=""
                className="min-h-11 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-base sm:text-sm"
              >
                <option value="" disabled>
                  Player
                </option>
                {lockable.map((p) => (
                  <option key={p.playerId} value={p.playerId}>
                    {p.displayName}
                  </option>
                ))}
              </select>
              <span className="text-xs text-zinc-500">vs</span>
              <select
                name="playerBId"
                required
                defaultValue=""
                className="min-h-11 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-base sm:text-sm"
              >
                <option value="" disabled>
                  Player
                </option>
                {lockable.map((p) => (
                  <option key={p.playerId} value={p.playerId}>
                    {p.displayName}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="min-h-11 rounded-md btn-gold px-4 py-2 text-sm"
              >
                Start round {earlyRoundNumber} now
              </button>
              <span className="text-xs text-zinc-500">
                {lockable.length} finished and free
              </span>
            </form>
          )}
        </section>
      )}

      {activeRound && (
        <section className="mb-10">
          <h2 className="mb-3 text-sm font-medium uppercase tracking-wide text-zinc-400">
            Round {activeRound.roundNumber} — in progress
          </h2>
          {incompleteCount > 0 && (
            <p className="mb-3 text-xs text-zinc-500">
              Pick a winner below to finalize any matches that didn&apos;t
              report through the phone view. This records a real result — the
              players&apos; phones end the match and ELO updates — so
              don&apos;t use it to sketch out hypotheticals. Out of time?
              &ldquo;Time&rdquo; scores it from the games finished: a game
              lead wins, level games are a draw.
              {swappableActive.length >= 2 && (
                <>
                  {" "}
                  Wrong seats? Tap a player&apos;s name to swap them with
                  someone from another table — possible until a result is
                  recorded.
                </>
              )}
            </p>
          )}
          <ul className="space-y-2">
            {activeMatches.map(({ match, playerA, playerB }) => {
              const isBye = playerB === null;
              const isComplete = match.status === "complete";
              const winnerName =
                isComplete && match.winnerId
                  ? match.winnerId === playerA.id
                    ? playerA.displayName
                    : playerB?.displayName ?? null
                  : null;
              return (
                <li
                  key={match.id}
                  className={`flex flex-wrap items-center gap-3 rounded-md border p-4 ${
                    isComplete
                      ? "border-zinc-800 bg-zinc-900/60"
                      : "border-amber-500/40 bg-zinc-900"
                  }`}
                >
                  <span className="font-mono text-xs text-zinc-500">
                    T{match.tableNumber}
                  </span>
                  {swappableActive.length >= 2 &&
                  swappableActive.some((s) => s.match.id === match.id) ? (
                    <span className="flex flex-1 flex-wrap items-center gap-1">
                      <ActiveSwapPicker
                        label={playerA.displayName}
                        matchId={match.id}
                        side="a"
                        swappable={swappableActive}
                      />
                      <span className="text-zinc-500">vs</span>
                      <ActiveSwapPicker
                        label={playerB!.displayName}
                        matchId={match.id}
                        side="b"
                        swappable={swappableActive}
                      />
                    </span>
                  ) : (
                    <span className="flex-1">
                      <strong>{playerA.displayName}</strong>{" "}
                      <span className="text-zinc-500">vs</span>{" "}
                      <strong>{playerB?.displayName ?? "BYE"}</strong>
                    </span>
                  )}
                  {isComplete ? (
                    <span className="flex items-center gap-3">
                      <span className="text-xs text-emerald-400">
                        {match.isDraw
                          ? "draw"
                          : winnerName
                            ? `✓ ${winnerName}`
                            : "complete"}
                      </span>
                      {!isBye && <UndoResultButton matchId={match.id} />}
                    </span>
                  ) : isBye ? (
                    <span className="text-xs text-zinc-500">automatic</span>
                  ) : (
                    <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
                      <TimeButton
                        matchId={match.id}
                        label={timeLabel({ match, playerA, playerB })}
                      />
                      <ResultButton
                        matchId={match.id}
                        outcome="a"
                        label={`${playerA.displayName} wins`}
                      />
                      <ResultButton
                        matchId={match.id}
                        outcome="b"
                        label={`${playerB!.displayName} wins`}
                      />
                      <ResultButton
                        matchId={match.id}
                        outcome="draw"
                        label="Draw"
                        variant="muted"
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section>
        <h2 className="mb-3 text-sm font-medium uppercase tracking-wide text-zinc-400">
          Standings
        </h2>
        {teamScore && threeTeams && (
          <div className="mb-4 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3">
            <div className="grid grid-cols-3 gap-3">
              {teamSides.map((side) => {
                const rec = teamScore[side];
                const leading = teamScore.leader === side;
                return (
                  <div key={side} className="text-center">
                    <div
                      className={`flex items-center justify-center gap-2 text-xs font-semibold uppercase tracking-wide ${TEAM_STYLES[side].text}`}
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${TEAM_STYLES[side].dot}`} />
                      <span className="truncate">{teamNames[side]}</span>
                    </div>
                    <div className={`text-3xl font-bold tabular-nums ${leading ? "text-white" : "text-zinc-400"}`}>
                      {rec.wins}
                    </div>
                    <div className="font-mono text-xs text-zinc-500">
                      games {rec.gameWins}-{rec.gameLosses}
                      {rec.draws > 0 && <> · {rec.draws} draw{rec.draws === 1 ? "" : "s"}</>}
                    </div>
                    {teamScore.decidedBy !== "none" && (
                      <div className="mt-0.5 text-[0.65rem] uppercase tracking-[0.2em] text-zinc-500">
                        {placeLabel(teamScore.places[side])}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="mt-2 text-center text-xs uppercase tracking-[0.2em] text-zinc-500">
              {teamScore.decidedBy === "none"
                ? "match wins · byes don't count"
                : teamScore.decidedBy === "tie"
                  ? "tied for first"
                  : teamScore.decidedBy === "game_wins"
                    ? `${teamNames[teamScore.leader!]} on games`
                    : `${teamNames[teamScore.leader!]} ${isComplete ? "win" : "lead"}`}
            </div>
          </div>
        )}
        {teamScore && !threeTeams && (
          <div className="mb-4 grid grid-cols-[1fr_auto_1fr] items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3">
            {(["a", "b"] as const).map((side, i) => {
              const rec = teamScore[side];
              const leading = teamScore.leader === side;
              return (
                <div
                  key={side}
                  className={`${i === 0 ? "text-left" : "text-right"} ${i === 1 ? "order-3" : ""}`}
                >
                  <div className={`flex items-center gap-2 text-xs font-semibold uppercase tracking-wide ${TEAM_STYLES[side].text} ${i === 1 ? "justify-end" : ""}`}>
                    <span className={`h-2 w-2 rounded-full ${TEAM_STYLES[side].dot}`} />
                    {teamNames[side]}
                  </div>
                  <div className={`text-3xl font-bold tabular-nums ${leading ? "text-white" : "text-zinc-400"}`}>
                    {rec.wins}
                  </div>
                  <div className="font-mono text-xs text-zinc-500">
                    games {rec.gameWins}-{rec.gameLosses}
                    {rec.draws > 0 && <> · {rec.draws} draw{rec.draws === 1 ? "" : "s"}</>}
                  </div>
                </div>
              );
            })}
            <div className="order-2 text-center text-xs uppercase tracking-[0.2em] text-zinc-500">
              {teamScore.decidedBy === "none"
                ? "match wins"
                : teamScore.decidedBy === "tie"
                  ? "tied"
                  : teamScore.decidedBy === "game_wins"
                    ? `${teamNames[teamScore.leader!]} on games`
                    : `${teamNames[teamScore.leader!]} ${isComplete ? "win" : "lead"}`}
            </div>
          </div>
        )}
        <div className="overflow-x-auto rounded-lg border border-zinc-800">
          <table className="w-full min-w-[680px] text-sm">
            <thead className="bg-zinc-900/70 text-left text-xs uppercase tracking-wide text-zinc-500">
              <tr>
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Player</th>
                {isTeamDraft && <th className="px-3 py-2">Team</th>}
                <th className="px-3 py-2 text-right">W-L-D</th>
                <th className="px-3 py-2 text-right">Pts</th>
                <th
                  className="px-3 py-2 text-right"
                  title="Opponents' Match-Win Percentage — primary MTG tiebreaker"
                >
                  OMW%
                </th>
                <th
                  className="px-3 py-2 text-right"
                  title="Game-Win Percentage — secondary MTG tiebreaker"
                >
                  GW%
                </th>
                <th
                  className="px-3 py-2 text-right"
                  title="Opponents' Game-Win Percentage — tertiary MTG tiebreaker"
                >
                  OGW%
                </th>
                <th className="px-3 py-2 text-right">ELO</th>
              </tr>
            </thead>
            <tbody>
              {standings.map((s, i) => (
                <tr
                  key={s.playerId}
                  className="border-t border-zinc-800 hover:bg-zinc-900"
                >
                  <td className="px-3 py-2 font-mono text-zinc-500">{i + 1}</td>
                  <td className="px-3 py-2 font-medium">
                    {s.displayName}
                    {s.droppedAt && (
                      <span className="ml-2 rounded bg-rose-500/15 px-1.5 py-0.5 text-[0.65rem] font-semibold uppercase tracking-wide text-rose-300">
                        Dropped
                      </span>
                    )}
                  </td>
                  {isTeamDraft && (
                    <td className="px-3 py-2">
                      {s.team ? (
                        <TeamChip side={s.team} label={teamNames[s.team]} />
                      ) : (
                        <span className="text-xs text-zinc-600">—</span>
                      )}
                    </td>
                  )}
                  <td className="px-3 py-2 text-right font-mono">
                    {s.wins}-{s.losses}-{s.draws}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">{s.matchPoints}</td>
                  <td className="px-3 py-2 text-right font-mono text-zinc-400">
                    {formatPct(s.opponentMatchWinPct)}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-zinc-400">
                    {formatPct(s.gameWinPct)}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-zinc-400">
                    {formatPct(s.opponentGameWinPct)}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-zinc-400">
                    {s.currentElo}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <details
        open={event.status === "draft"}
        className="mt-10 rounded-[10px] border border-line bg-surface"
      >
        <summary className="flex min-h-14 cursor-pointer select-none items-center justify-between gap-3 px-4 py-3 font-semibold">
          <span>
            Roster &amp; join links
            <span className="ml-2 text-sm font-normal text-ink-dim">
              {roster.length} player{roster.length === 1 ? "" : "s"}
            </span>
          </span>
          <span className="label-caps text-ink-faint">Show</span>
        </summary>
        <div className="px-4 pb-4">
      <section>
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium uppercase tracking-wide text-zinc-400">
              Player join links
            </h2>
            <p className="mt-1 text-xs text-zinc-500">
              Share a direct link or QR with each player. The link identifies them and opens the scorekeeper.
            </p>
          </div>
          <Link
            href={`/events/${id}/claim`}
            className="rounded-md border border-zinc-700 px-3 py-2 text-sm font-medium transition hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
          >
            Open shared claim grid
          </Link>
        </div>
        {event.status !== "complete" && addablePlayers.length > 0 && (
          <form
            action={addExistingPlayerToEventAction}
            className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3"
          >
            <input type="hidden" name="eventId" value={id} />
            <label
              htmlFor="add-roster-player"
              className="text-xs uppercase tracking-wide text-zinc-500"
            >
              Add player
            </label>
            <select
              id="add-roster-player"
              name="playerId"
              className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-2 text-base sm:text-sm"
            >
              {addablePlayers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName}
                </option>
              ))}
            </select>
            <button
              type="submit"
              className="rounded-[8px] px-4 py-2.5 text-sm btn-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
            >
              Add to event
            </button>
            {event.status === "active" && (
              <p className="w-full text-xs text-zinc-500">
                Late additions join the next round&apos;s pairings with no
                history.
              </p>
            )}
          </form>
        )}
        <ul className="grid gap-3 sm:grid-cols-2">
          {roster.map((p, i) => (
            <li
              key={p.playerId}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-3"
            >
              <div className="flex items-center gap-3">
                {p.avatarUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={p.avatarUrl}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <Link
                    href={`/players/${p.playerId}`}
                    title="Add wizard portrait"
                    className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-dashed border-amber-500/50 text-xs text-amber-500/80 transition hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                  >
                    +
                  </Link>
                )}
                <div className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <Link
                      href={`/players/${p.playerId}`}
                      className="font-medium transition hover:text-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                    >
                      {p.displayName}
                    </Link>
                    {p.droppedAt && (
                      <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[0.65rem] font-semibold uppercase tracking-wide text-rose-300">
                        Dropped
                      </span>
                    )}
                    {isTeamDraft && p.team && (
                      <TeamChip side={p.team} label={teamNames[p.team]} />
                    )}
                  </span>
                  <code className="mt-1 hidden truncate rounded bg-zinc-950 px-2 py-1 font-mono text-[0.65rem] text-zinc-500 sm:block">
                    {rosterJoinUrls[i]}
                  </code>
                </div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={rosterQrs[i]}
                  alt={`QR join link for ${p.displayName}`}
                  title={rosterJoinUrls[i]}
                  className="h-14 w-14 shrink-0 rounded bg-white p-0.5"
                />
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <CopyButton value={rosterJoinUrls[i]} />
                {/* Plain <a>, not <Link>: the join route sets the player
                    cookie, and <Link>'s viewport prefetch would claim every
                    roster seat in turn for whoever views this page. */}
                <a
                  href={`/events/${id}/join/${p.joinToken}`}
                  className="rounded-md border border-zinc-700 px-3 py-2 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                >
                  Open
                </a>
                {event.status !== "complete" &&
                  (p.droppedAt ? (
                    <form action={addExistingPlayerToEventAction}>
                      <input type="hidden" name="eventId" value={id} />
                      <input
                        type="hidden"
                        name="playerId"
                        value={p.playerId}
                      />
                      <button
                        type="submit"
                        className="rounded-md border border-emerald-500/50 px-3 py-2 text-sm font-medium text-emerald-300 transition hover:bg-emerald-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70"
                      >
                        Reinstate
                      </button>
                    </form>
                  ) : (
                    <form action={removeEventPlayerAction}>
                      <input type="hidden" name="eventId" value={id} />
                      <input
                        type="hidden"
                        name="playerId"
                        value={p.playerId}
                      />
                      <button
                        type="submit"
                        title={
                          event.status === "draft"
                            ? "Take this player off the roster"
                            : "Completed rounds keep counting; future opponents get byes"
                        }
                        className="rounded-md border border-rose-500/40 px-3 py-2 text-sm font-medium text-rose-300 transition hover:bg-rose-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                      >
                        {event.status === "draft" ? "Remove" : "Drop"}
                      </button>
                    </form>
                  ))}
              </div>
            </li>
          ))}
        </ul>
      </section>
        </div>
      </details>

        <details className="mt-3 rounded-[10px] border border-line bg-surface">
          <summary className="flex min-h-14 cursor-pointer select-none items-center px-4 py-3 font-semibold">
            Event details
          </summary>
          {/* Keyed on the saved details so the form remounts with fresh
              defaultValues after a save — see the PairingBuilder key above
              for the same React form-reset timing issue. */}
          <form
            key={[
              event.name,
              event.setName,
              event.format,
              event.teamCount,
              event.teamAName,
              event.teamBName,
              event.teamCName,
            ].join("|")}
            action={updateEventAction}
            className="grid gap-4 p-4 pt-1"
          >
            <input type="hidden" name="eventId" value={id} />
            <div>
              <label
                htmlFor="edit-event-name"
                className="mb-1 block text-xs font-medium uppercase tracking-wide text-zinc-400"
              >
                Event name
              </label>
              <input
                id="edit-event-name"
                name="name"
                required
                defaultValue={event.name}
                className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="edit-event-set"
                className="mb-1 block text-xs font-medium uppercase tracking-wide text-zinc-400"
              >
                Set being drafted (optional)
              </label>
              <input
                id="edit-event-set"
                name="setName"
                defaultValue={event.setName ?? ""}
                placeholder="e.g. The Lord of the Rings: Tales of Middle-earth"
                className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="edit-event-format"
                className="mb-1 block text-xs font-medium uppercase tracking-wide text-zinc-400"
              >
                Format
              </label>
              <select
                id="edit-event-format"
                name="format"
                defaultValue={
                  threeTeams ? "three_team_draft" : isTeamDraft ? "team_draft" : "swiss"
                }
                disabled={event.status !== "draft"}
                className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none disabled:opacity-60"
              >
                <option value="swiss">Swiss — everyone for themselves</option>
                <option value="team_draft">
                  Team draft — two teams, every cross-team matchup once
                </option>
                <option value="three_team_draft">
                  Three-team draft — three teams, {THREE_TEAM_ROUNDS} rounds
                </option>
              </select>
              <p className="mt-1 text-xs text-zinc-500">
                {event.status === "draft"
                  ? "Switching to team draft deals balanced teams you can rearrange above."
                  : "Locked once the first round starts."}
              </p>
            </div>
            {isTeamDraft && (
              <div className={`grid gap-3 ${threeTeams ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2"}`}>
                <div>
                  <label
                    htmlFor="edit-team-a"
                    className="mb-1 block text-xs font-medium uppercase tracking-wide text-sky-300"
                  >
                    Team A name
                  </label>
                  <input
                    id="edit-team-a"
                    name="teamAName"
                    defaultValue={event.teamAName ?? ""}
                    placeholder="Team A"
                    maxLength={40}
                    className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="edit-team-b"
                    className="mb-1 block text-xs font-medium uppercase tracking-wide text-fuchsia-300"
                  >
                    Team B name
                  </label>
                  <input
                    id="edit-team-b"
                    name="teamBName"
                    defaultValue={event.teamBName ?? ""}
                    placeholder="Team B"
                    maxLength={40}
                    className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
                  />
                </div>
                {threeTeams && (
                  <div>
                    <label
                      htmlFor="edit-team-c"
                      className="mb-1 block text-xs font-medium uppercase tracking-wide text-lime-300"
                    >
                      Team C name
                    </label>
                    <input
                      id="edit-team-c"
                      name="teamCName"
                      defaultValue={event.teamCName ?? ""}
                      placeholder="Team C"
                      maxLength={40}
                      className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                )}
              </div>
            )}
            <div>
              <button
                type="submit"
                className="rounded-full btn-gold px-5 py-2 text-sm"
              >
                Save details
              </button>
            </div>
          </form>
        </details>
      </main>
    </AppChrome>
  );
}

function placeLabel(place: number): string {
  return place === 1 ? "1st" : place === 2 ? "2nd" : place === 3 ? "3rd" : `${place}th`;
}

function TeamSeatDot({ team }: { team: TeamSide | null | undefined }) {
  if (!team) return null;
  return (
    <span
      className={`inline-block h-2 w-2 shrink-0 rounded-full ${TEAM_STYLES[team].dot}`}
      aria-hidden
    />
  );
}

/**
 * One seat inside the Teams panel: name plus a side picker. The select is
 * named `team:<playerId>` so a single Save submits every seat at once. Locked
 * seats (event already started) render the side as text instead.
 */
function TeamSeatRow({
  seat,
  locked,
  teamNames,
  sides,
}: {
  seat: { playerId: string; displayName: string; team: TeamSide | null; avatarUrl: string | null };
  locked: boolean;
  teamNames: Record<TeamSide, string>;
  sides: TeamSide[];
}) {
  return (
    <li className="flex items-center gap-2">
      {seat.avatarUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={seat.avatarUrl}
          alt=""
          className="h-7 w-7 shrink-0 rounded-full object-cover"
        />
      ) : (
        <span className="h-7 w-7 shrink-0 rounded-full border border-dashed border-zinc-700" />
      )}
      <span className="min-w-0 flex-1 truncate text-sm">{seat.displayName}</span>
      {locked ? (
        seat.team && <TeamChip side={seat.team} label={teamNames[seat.team]} />
      ) : (
        <select
          name={`team:${seat.playerId}`}
          defaultValue={seat.team && sides.includes(seat.team) ? seat.team : ""}
          aria-label={`Team for ${seat.displayName}`}
          className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs"
        >
          {sides.map((side) => (
            <option key={side} value={side}>
              {teamNames[side]}
            </option>
          ))}
          <option value="">Not playing a side</option>
        </select>
      )}
    </li>
  );
}

type PendingMatchRow = {
  match: {
    id: string;
    tableNumber: number;
    playerAId: string;
    playerBId: string | null;
  };
  playerA: { id: string; displayName: string };
  playerB: { id: string; displayName: string } | null;
};

/**
 * Same interaction as SwapPicker, but for a round that is already running:
 * swap this seat with a seat at another still-virgin table (no recorded
 * results). Calls `swapActiveMatchPlayersAction`, which also resets both
 * tables' life totals and broadcasts a reload to every phone.
 */
function ActiveSwapPicker({
  label,
  matchId,
  side,
  swappable,
}: {
  label: string;
  matchId: string;
  side: "a" | "b";
  swappable: PendingMatchRow[];
}) {
  return (
    <details className="group">
      <summary className="cursor-pointer rounded-md px-2 py-1 text-sm font-semibold text-zinc-100 hover:bg-zinc-800">
        {label}
      </summary>
      <form
        action={async (fd) => {
          "use server";
          const target = String(fd.get("target") ?? "");
          if (!target) return;
          const [otherMatchId, otherSide] = target.split(":");
          await swapActiveMatchPlayersAction({
            matchAId: matchId,
            sideA: side,
            matchBId: otherMatchId,
            sideB: otherSide as "a" | "b",
          });
        }}
        className="mt-1 flex flex-wrap items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950 p-2"
      >
        <select
          name="target"
          required
          defaultValue=""
          className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs"
        >
          <option value="" disabled>
            Swap with…
          </option>
          {swappable
            .filter((row) => row.match.id !== matchId)
            .flatMap((row) => [
              <option key={`${row.match.id}:a`} value={`${row.match.id}:a`}>
                T{row.match.tableNumber} · {row.playerA.displayName}
              </option>,
              <option key={`${row.match.id}:b`} value={`${row.match.id}:b`}>
                T{row.match.tableNumber} · {row.playerB!.displayName}
              </option>,
            ])}
        </select>
        <button
          type="submit"
          className="rounded-md btn-gold px-3 py-1 text-xs"
        >
          Swap
        </button>
      </form>
    </details>
  );
}

/**
 * Lets the organizer swap the player on a given side of a pending match with
 * any other player from any other pending match in the round. The select
 * options enumerate every other slot using the format "T1 · Alice (A)" so the
 * destination is unambiguous. Submitting picks a side from each match and
 * calls `swapMatchPlayersAction` to atomically swap.
 */
function SwapPicker({
  label,
  matchId,
  side,
  pendingMatches,
  unpaired,
  isBye,
}: {
  label: string;
  matchId: string;
  side: "a" | "b";
  pendingMatches: PendingMatchRow[];
  unpaired: { playerId: string; displayName: string }[];
  isBye?: boolean;
}) {
  return (
    <details className="group">
      <summary
        className={`cursor-pointer rounded-md px-2 py-1 text-sm font-medium ${
          isBye
            ? "text-zinc-500 hover:bg-zinc-800"
            : "text-zinc-100 hover:bg-zinc-800"
        }`}
      >
        {label}
      </summary>
      <form
        action={async (fd) => {
          "use server";
          const target = String(fd.get("target") ?? "");
          if (!target) return;
          const [otherMatchId, otherSide] = target.split(":");
          await swapMatchPlayersAction({
            matchAId: matchId,
            sideA: side,
            matchBId: otherMatchId,
            sideB: otherSide as "a" | "b",
          });
        }}
        className="mt-1 flex flex-wrap items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950 p-2"
      >
        <select
          name="target"
          required
          defaultValue=""
          className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs"
        >
          <option value="" disabled>
            Swap with…
          </option>
          {pendingMatches.flatMap((row) => {
            const opts: React.ReactElement[] = [];
            if (!(row.match.id === matchId && side === "a")) {
              opts.push(
                <option key={`${row.match.id}:a`} value={`${row.match.id}:a`}>
                  T{row.match.tableNumber} · {row.playerA.displayName}
                </option>
              );
            }
            if (
              row.match.playerBId !== null &&
              !(row.match.id === matchId && side === "b")
            ) {
              opts.push(
                <option key={`${row.match.id}:b`} value={`${row.match.id}:b`}>
                  T{row.match.tableNumber} · {row.playerB?.displayName ?? "?"}
                </option>
              );
            }
            return opts;
          })}
        </select>
        <button
          type="submit"
          className="rounded-md bg-zinc-800 px-2 py-1 text-xs font-medium transition hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
        >
          Swap
        </button>
        {unpaired.length > 0 && (
          <span className="text-[0.65rem] text-zinc-500">
            (use the unpaired list below to bring in {unpaired[0].displayName})
          </span>
        )}
      </form>
    </details>
  );
}

