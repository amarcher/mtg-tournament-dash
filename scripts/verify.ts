/**
 * End-to-end verification harness.
 *
 *   npm run verify
 *
 * Creates an isolated 8-player tournament under a `_verify_` prefix, drives
 * every code path (game-by-game phone reports, organizer overrides, a draw,
 * a premature round-end attempt that should throw, ELO updates, full event
 * completion), then deletes everything it created. If the dev/prod server is
 * reachable on $VERIFY_PORT (default 3002), it also fetches every page route
 * and asserts a 200 + a few key markers.
 *
 * Idempotent: cleans up any leftover `_verify_` rows on entry and exit, so
 * a crashed previous run can't break the next one.
 */
import { config } from "dotenv";
config({ path: ".env.local" });
config({ path: ".env" });

import { asc, eq, like, and, inArray, isNull, sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { db } from "../src/db/client";
import {
  events,
  eventPlayers,
  games,
  leagues,
  matches,
  players,
  rounds,
} from "../src/db/schema";
import {
  addManualPairingAction,
  addRoundAction,
  autoSplitTeamsAction,
  setEventTeamsAction,
  cancelPendingRoundAction,
  castPollVotesAction,
  createGameNightsAction,
  deleteGameNightAction,
  promoteGameNightAction,
  rsvpGameNightAction,
  updateGameNightAction,
  completeRoundAction,
  confirmRoundAction,
  createDatePollAction,
  dropPendingMatchAction,
  endEventAction,
  finalizeDatePollAction,
  lockEarlyPairingAction,
  unlockEarlyPairingAction,
  previewNextRoundAction,
  promoteDatePollAction,
  updateEventAction,
  reopenEventAction,
  regeneratePendingPairingsAction,
  setPendingPairingsAction,
  revertRoundToPairingsAction,
  callTimeAction,
  clearMatchResultAction,
  setMatchResultAction,
  startNextRoundAction,
  swapActiveMatchPlayersAction,
  swapMatchPlayersAction,
  sendLeagueMessageAction,
  assignWizardAction,
  releaseWizardAction,
  setClaimPolicyAction,
  nudgeNightRsvpsAction,
} from "../src/app/events/actions";
import {
  applyGameWinner,
  applyLifeAdjust,
  applyTimeTurn,
  undoLastGameWin,
} from "../src/lib/match-mutations";
import {
  createBonusGame,
  endBonusGame,
  findActiveBonusGameForPlayer,
  joinBonusGame,
  listUnfinishedBonusGamesForPlayer,
  loadBonusOpponents,
  startAnotherBonusGame,
} from "../src/lib/bonus-game";
import {
  addPlayerToEventRoster,
  removePlayerFromEventRoster,
} from "../src/lib/event-roster";
import {
  applyPortraitToPlayer,
  deletePortraitForPlayer,
  snapshotCurrentPortrait,
  startWizardGeneration,
} from "../src/lib/wizard-job";
import { fetchStoredSelfie } from "../src/lib/wizard";
import { generateJoinToken } from "../src/lib/auth";
import {
  getActiveMatchForPlayer,
  getCurrentRound,
  getDatePoll,
  getEventBySourceNight,
  getPlayerByLeagueToken,
  getEventPlayerByToken,
  getNightDetail,
  listPastNights,
  listUpcomingNights,
  getEvent,
  getEventBySourcePoll,
  getEventMatchHistory,
  getEventRoster,
  getEventRounds,
  getEventStandings,
  getPendingRound,
  getResultsSincePendingDraw,
  getPollDetail,
  getRoundMatches,
  listOpenBonusGamesForEvent,
  listRunningEventMatches,
  sweepStaleWizardJobs,
  listLeagueMessages,
  getEventPlayerForUser,
  getPlayerForUser,
  listPlayersForUser,
  listWizardOwners,
} from "../src/db/queries";
import { user } from "../src/db/auth-schema";
import { releaseWizard, takeWizard } from "../src/lib/wizard-claims";
import { pickLeadingOptionId } from "../src/lib/poll-tally";
import {
  datePolls,
  eloChanges,
  gameNights,
  nightRsvps,
  playerPortraits,
  pushDevicePlayers,
  pushDevices,
  pushLog,
} from "../src/db/schema";
import {
  getPushDeviceByToken,
  registerPushDevice,
  removePushDevice,
  updatePushDevicePrefs,
  countMessageReach,
  countScheduleReach,
} from "../src/lib/push-devices";
import { generateDateSeries } from "../src/lib/recurrence";
import { computeTeamStandings, splitTeams } from "../src/lib/team-draft";
import { parseDateTimeLocal } from "../src/lib/schedule-types";

const PREFIX = "_verify_";
const VERIFY_PORT = process.env.VERIFY_PORT ?? "3002";

let okCount = 0;
let failCount = 0;

function ok(msg: string) {
  okCount++;
  console.log(`  ✓ ${msg}`);
}
function fail(msg: string, err?: unknown) {
  failCount++;
  console.log(`  ✗ ${msg}`);
  if (err) console.log(`      ${err instanceof Error ? err.message : err}`);
}
function assert(cond: unknown, msg: string): asserts cond {
  if (cond) ok(msg);
  else throw new Error(`assertion failed: ${msg}`);
}

async function cleanup() {
  // push_log only SETs NULL when its player or device goes, and a device the
  // real gateway rejected mid-run is already gone, so delete the rows by
  // player while the verify players still exist.
  const verifyLeagues = db
    .select({ id: leagues.id })
    .from(leagues)
    .where(like(leagues.slug, `${PREFIX}%`));
  const verifyPlayers = db
    .select({ id: players.id })
    .from(players)
    .where(inArray(players.leagueId, verifyLeagues));
  await db.delete(pushLog).where(inArray(pushLog.playerId, verifyPlayers));
  // Delete events first so the matches/elo_changes cascade clears out the
  // elo_changes rows that reference players (elo_changes.player_id has no
  // ON DELETE CASCADE). Then deleting the league cascades to its players.
  await db.delete(events).where(like(events.name, `${PREFIX}%`));
  await db.delete(leagues).where(like(leagues.slug, `${PREFIX}%`));
  await db.delete(user).where(like(user.id, `${PREFIX}%`));
  // Push devices hang off tokens, not leagues; their log rows only SET NULL
  // on delete, so clear those by device id before the devices go.
  const devices = await db
    .select({ id: pushDevices.id })
    .from(pushDevices)
    .where(like(pushDevices.token, `${PREFIX}%`));
  if (devices.length > 0) {
    await db.delete(pushLog).where(
      inArray(
        pushLog.deviceId,
        devices.map((d) => d.id)
      )
    );
    await db.delete(pushDevices).where(like(pushDevices.token, `${PREFIX}%`));
  }
}

/**
 * A fake phone: the token never reaches a store unless APNs/FCM are
 * configured in .env.local, and even then it is refused as a bad token and
 * the row deleted — either way a push_log row records the attempt, which is
 * what the assertions below read.
 */
async function registerVerifyDevice(
  name: string,
  playerIds: string[],
  platform: "ios" | "android" = "ios"
) {
  const token = `${PREFIX}${name}_${crypto.randomUUID().replace(/-/g, "")}`;
  await registerPushDevice({ token, platform, appBuild: "verify", playerIds });
  return token;
}

async function pushLogFor(playerId: string, kind: string) {
  return db
    .select()
    .from(pushLog)
    .where(and(eq(pushLog.playerId, playerId), eq(pushLog.kind, kind)));
}

async function runPushDevicePass(playerA: string, playerB: string) {
  const token = await registerVerifyDevice("lifecycle", [playerA]);
  await registerVerifyDevice("lifecycle-ignored", [playerB]);
  // Same phone, re-registered after claiming a second wizard: one row, two links.
  await registerPushDevice({ token, platform: "ios", playerIds: [playerA, playerB] });
  const device = await getPushDeviceByToken(token);
  assert(device !== null, "device row exists after re-registration");
  const links = await db
    .select()
    .from(pushDevicePlayers)
    .where(eq(pushDevicePlayers.deviceId, device!.id));
  assert(links.length === 2, "re-registering the same token links the new player (2 links, 1 device)");
  assert(device!.notifyRounds && device!.notifySchedule, "switches default on");

  const flipped = await updatePushDevicePrefs(token, { notifySchedule: false });
  assert(flipped?.notifySchedule === false && flipped.notifyRounds, "a switch flips independently");

  await removePushDevice(token);
  assert((await getPushDeviceByToken(token)) === null, "unregister deletes the device");
  const orphanLinks = await db
    .select()
    .from(pushDevicePlayers)
    .where(eq(pushDevicePlayers.deviceId, device!.id));
  assert(orphanLinks.length === 0, "deleting the device cascades to its player links");
}

/**
 * The organizer's one-off push. Fresh phones are registered here because a
 * real APNs refuses the fake tokens above and deletes their rows mid-run.
 */
async function runLeagueMessagePass(
  leagueId: string,
  eventId: string,
  hears: string,
  quiet: string
) {
  await registerVerifyDevice("note-on", [hears]);
  const quietToken = await registerVerifyDevice("note-off", [quiet], "android");
  await updatePushDevicePrefs(quietToken, { notifyMessages: false });
  const reach = await countMessageReach(leagueId);
  assert(reach.phones >= 1 && reach.players >= 1, "reach counts the phone with notes on");

  const send = (fields: Record<string, string>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ leagueId, ...fields })) fd.set(k, v);
    return sendLeagueMessageAction({ status: "idle", error: null }, fd);
  };

  const refused = await send({
    title: "Nope",
    body: "x",
    destination: "event:00000000-0000-4000-8000-000000000000",
  });
  assert(refused.status === "error", "a destination outside the league is refused");

  const sent = await send({
    title: "  Results   are in ",
    body: "Round 1 is done — see the standings.",
    destination: `event:${eventId}`,
  });
  assert(sent.status === "sent" && sent.title === "Results are in", "the note is sent with its text tidied");
  const heard = await pushLogFor(hears, "league_message");
  assert(
    heard.length >= 1 && heard.every((r) => r.outcome !== "opted_out"),
    "a phone with notes on is attempted (logged)"
  );
  const muted = await pushLogFor(quiet, "league_message");
  assert(
    muted.length >= 1 && muted.every((r) => r.outcome === "opted_out"),
    "a phone with notes switched off is logged as opted_out, never sent"
  );
  const [row] = await listLeagueMessages(leagueId, 1);
  assert(
    row?.title === "Results are in" && row.url === `/events/${eventId}/play`,
    "the note is recorded with its destination path"
  );

  const again = await send({ title: "Again", body: "x", destination: "schedule" });
  assert(again.status === "error", "a second note inside the guard window is refused");
}

/**
 * Wizard ownership at the data layer: an account takes an unowned wizard
 * once, never a second in the same league, and a release frees it. The
 * rules about who may try are pure and unit-tested (wizard-ownership.ts);
 * the session side cannot run outside a request.
 */
async function runWizardOwnershipPass(
  leagueId: string,
  eventId: string,
  first: string,
  second: string
) {
  const [alice, bob] = await db
    .insert(user)
    .values(
      ["alice", "bob"].map((n) => ({
        id: `${PREFIX}user_${n}`,
        name: `${PREFIX}${n}`,
        email: `${PREFIX}${n}@example.invalid`,
      }))
    )
    .returning();

  const tokensOf = async (playerId: string) => {
    const [p] = await db.select().from(players).where(eq(players.id, playerId));
    const [seat] = await db
      .select()
      .from(eventPlayers)
      .where(
        and(eq(eventPlayers.eventId, eventId), eq(eventPlayers.playerId, playerId))
      );
    return { league: p.leagueToken, seat: seat.joinToken };
  };
  const before = await tokensOf(first);

  assert(
    (await takeWizard(first, alice.id)) === "taken",
    "an account takes an unowned wizard"
  );
  const taken = await tokensOf(first);
  assert(
    taken.league !== before.league && taken.seat !== before.seat,
    "taking a wizard replaces its league and seat tokens"
  );
  assert(
    (await getPlayerByLeagueToken(before.league)) === null &&
      (await getEventPlayerByToken(before.seat)) === null,
    "a cookie or link from before the take no longer finds the wizard"
  );
  assert(
    (await takeWizard(first, alice.id)) === "already_mine",
    "the owner tapping again on a second phone is not told it is someone else's"
  );
  assert(
    (await takeWizard(first, bob.id)) === "owned_by_other",
    "a wizard that is already owned cannot be taken by another account"
  );
  assert(
    (await takeWizard(second, alice.id)) === "has_wizard",
    "an account cannot own a second wizard in the same league"
  );
  assert(
    (await getPlayerForUser(leagueId, alice.id))?.id === first &&
      (await getPlayerForUser(leagueId, bob.id)) === null,
    "the league resolves each account to its own wizard"
  );
  assert(
    (await getEventPlayerForUser(eventId, alice.id))?.playerId === first,
    "the owner's seat in an event is found from the account alone"
  );
  assert(
    (await listPlayersForUser(alice.id)).length === 1,
    "an account lists the wizards it owns"
  );
  const owners = await listWizardOwners(leagueId);
  assert(
    owners.length === 1 && owners[0].email === alice.email,
    "the organizer's list shows the owner by email"
  );
  assert(
    (await getEventRoster(eventId)).find((r) => r.playerId === first)?.userId === alice.id,
    "the roster carries the owner so the claim grid can lock the card"
  );

  await setClaimPolicyAction(makeFormData({ leagueId, policy: "members" }));
  const [policed] = await db.select().from(leagues).where(eq(leagues.id, leagueId));
  assert(policed.claimPolicy === "members", "the organizer sets the claim policy");
  try {
    await setClaimPolicyAction(makeFormData({ leagueId, policy: "everyone" }));
    fail("an unknown claim policy should throw");
  } catch {
    ok("rejects an unknown claim policy");
  }
  await setClaimPolicyAction(makeFormData({ leagueId, policy: "anyone" }));

  await releaseWizardAction(makeFormData({ playerId: first }));
  assert(
    (await getPlayerForUser(leagueId, alice.id)) === null,
    "releasing a wizard detaches it from its account"
  );
  const released = await tokensOf(first);
  assert(
    released.league !== taken.league && released.seat !== taken.seat,
    "releasing a wizard replaces its tokens, so the old owner's phones lose it"
  );

  try {
    await assignWizardAction(
      makeFormData({ playerId: second, email: `${PREFIX}nobody@example.invalid` })
    );
    fail("handing a wizard to an unknown email should throw");
  } catch {
    ok("refuses to hand a wizard to an email with no account");
  }
  await assignWizardAction(
    makeFormData({ playerId: second, email: alice.email.toUpperCase() })
  );
  assert(
    (await getPlayerForUser(leagueId, alice.id))?.id === second,
    "the organizer hands an unowned wizard to an account by email"
  );
  try {
    await assignWizardAction(makeFormData({ playerId: first, email: alice.email }));
    fail("handing a second wizard to the same account should throw");
  } catch {
    ok("refuses to hand an account a second wizard");
  }
  await releaseWizard(second);
  await db.delete(user).where(like(user.id, `${PREFIX}%`));
}

async function setupEvent(playerCount: number) {
  const slug = `${PREFIX}league`;
  // Mint an organizer token so checkRoutes can exercise the cookie-unlock
  // path against the manage/settings pages.
  const [league] = await db
    .insert(leagues)
    .values({
      slug,
      name: `${PREFIX}League`,
      organizerToken: generateJoinToken(),
    })
    .returning();

  const inserted = await db
    .insert(players)
    .values(
      Array.from({ length: playerCount }, (_, i) => ({
        leagueId: league.id,
        leagueToken: generateJoinToken(),
        displayName: `${PREFIX}P${i + 1}`,
      }))
    )
    .returning();

  const [event] = await db
    .insert(events)
    .values({
      leagueId: league.id,
      name: `${PREFIX}event`,
      totalRounds: 3,
      startingLife: 20,
    })
    .returning();

  await db.insert(eventPlayers).values(
    inserted.map((p, i) => ({
      eventId: event.id,
      playerId: p.id,
      seed: i + 1,
      startingElo: p.currentElo,
      joinToken: generateJoinToken(),
    }))
  );

  return { event, league, players: inserted };
}

function makeFormData(entries: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    if (Array.isArray(v)) for (const item of v) fd.append(k, item);
    else fd.set(k, v);
  }
  return fd;
}

// Actions that end in redirect() throw NEXT_REDIRECT even outside a request
// scope — for the harness that's the success path, not a failure.
function isNextRedirect(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    "digest" in e &&
    String((e as { digest: unknown }).digest).startsWith("NEXT_REDIRECT")
  );
}

async function driveRound1ViaPhones(eventId: string) {
  await startNextRoundAction(eventId);

  // Un-start escape hatch: retract the just-confirmed round back to the
  // pairing-review screen, then confirm again — the full undo loop.
  await revertRoundToPairingsAction(eventId);
  const revertedPending = await getPendingRound(eventId);
  assert(revertedPending, "revert flips the active round back to pending");
  const revertedMs = await getRoundMatches(revertedPending!.id);
  assert(
    revertedMs.every(
      ({ match }) => match.status === "pending" && match.winnerId === null
    ),
    "reverted matches are pending with no winner"
  );
  const revertedGames = await db
    .select()
    .from(games)
    .where(
      inArray(
        games.matchId,
        revertedMs.map((r) => r.match.id)
      )
    );
  assert(revertedGames.length === 0, "revert deletes the round's game rows");
  const [evAfterRevert] = await db
    .select()
    .from(events)
    .where(eq(events.id, eventId));
  assert(
    evAfterRevert.status === "draft",
    "reverting round 1 reopens the draft window"
  );
  await confirmRoundAction(eventId);

  const round = await getCurrentRound(eventId);
  assert(round, "round 1 active after startNextRoundAction");
  const ms = await getRoundMatches(round!.id);

  // In-round seat swap: exchange the A seats of the first two tables and
  // swap back — legal while both tables are virgin.
  const realMs = ms.filter((m) => m.playerB);
  if (realMs.length >= 2) {
    const [t1m, t2m] = realMs;
    await swapActiveMatchPlayersAction({
      matchAId: t1m.match.id,
      sideA: "a",
      matchBId: t2m.match.id,
      sideB: "a",
    });
    const [t1Swapped] = await db
      .select()
      .from(matches)
      .where(eq(matches.id, t1m.match.id));
    assert(
      t1Swapped.playerAId === t2m.match.playerAId,
      "active swap re-seats players across tables"
    );
    await swapActiveMatchPlayersAction({
      matchAId: t1m.match.id,
      sideA: "a",
      matchBId: t2m.match.id,
      sideB: "a",
    });
    const [t1Back] = await db
      .select()
      .from(matches)
      .where(eq(matches.id, t1m.match.id));
    assert(
      t1Back.playerAId === t1m.match.playerAId,
      "active swap back restores the original seats"
    );
  }

  // Exercise the life-adjust path on table 1 before reporting.
  const t1 = ms.find((m) => m.playerB);
  if (t1) {
    const [g1] = await db
      .select()
      .from(games)
      .where(and(eq(games.matchId, t1.match.id), isNull(games.winnerId)))
      .orderBy(games.gameNumber)
      .limit(1);
    assert(g1, "active game exists for table 1");
    const res = await applyLifeAdjust({
      matchId: t1.match.id,
      side: "a",
      delta: -3,
      gameId: g1.id,
      expectedLife: g1.playerALife,
    });
    assert(
      res.ok && res.life === g1.playerALife - 3,
      "applyLifeAdjust returns the new life total"
    );
    // Compare-and-set rejects a write whose expected life no longer holds
    // (e.g. a duplicated/retried tap or a stale cross-game delta).
    const stale = await applyLifeAdjust({
      matchId: t1.match.id,
      side: "a",
      delta: -1,
      gameId: g1.id,
      expectedLife: g1.playerALife,
    });
    assert(
      !stale.ok && stale.reason === "stale_life",
      "applyLifeAdjust rejects a stale-expected write"
    );
    // A winner report carrying a gameId that is no longer the open game
    // (backgrounded tab that missed a game flip) must be dropped.
    await applyGameWinner({
      matchId: t1.match.id,
      winnerId: t1.playerA.id,
      gameId: "00000000-0000-0000-0000-000000000000",
    });
    const [g1After] = await db
      .select()
      .from(games)
      .where(eq(games.id, g1.id));
    assert(
      g1After.winnerId === null,
      "applyGameWinner drops a report for a non-open gameId"
    );
  }

  for (const { match, playerA, playerB } of ms) {
    if (!playerB) continue;
    const winner =
      playerA.displayName < playerB.displayName ? playerA : playerB;
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
  }

  // With results recorded, both escape hatches must refuse.
  let revertBlocked = false;
  try {
    await revertRoundToPairingsAction(eventId);
  } catch {
    revertBlocked = true;
  }
  assert(revertBlocked, "revert refuses once results are recorded");
  if (realMs.length >= 2) {
    let swapBlocked = false;
    try {
      await swapActiveMatchPlayersAction({
        matchAId: realMs[0].match.id,
        sideA: "a",
        matchBId: realMs[1].match.id,
        sideB: "a",
      });
    } catch {
      swapBlocked = true;
    }
    assert(swapBlocked, "active swap refuses once results are recorded");
  }

  // Previewing the next round BEFORE tapping "Complete round" must still see
  // the results that are already in — pairing reads completed matches, not
  // completed round rows. (A blind preview paired a round-1 rematch at the
  // July 2026 draft night.)
  const winners = new Set(
    ms
      .filter((m) => m.playerB)
      .map(({ playerA, playerB }) =>
        (playerA.displayName < playerB!.displayName ? playerA : playerB!).id
      )
  );
  const playedPairs = new Set(
    ms
      .filter((m) => m.playerB)
      .map(({ playerA, playerB }) =>
        [playerA.id, playerB!.id].sort().join("+")
      )
  );
  await previewNextRoundAction(eventId);
  const preCompletePending = await getPendingRound(eventId);
  assert(preCompletePending, "round 2 previewable before round 1 row closes");
  const previewedMs = await getRoundMatches(preCompletePending!.id);
  const hasRematch = previewedMs.some(
    ({ playerA, playerB }) =>
      playerB && playedPairs.has([playerA.id, playerB.id].sort().join("+"))
  );
  const hasCrossGroup = previewedMs.some(
    ({ playerA, playerB }) =>
      playerB && winners.has(playerA.id) !== winners.has(playerB.id)
  );
  assert(!hasRematch, "pre-complete preview avoids round-1 rematches");
  assert(!hasCrossGroup, "pre-complete preview pairs within score groups");
  await cancelPendingRoundAction(eventId);

  await completeRoundAction(eventId);
}

async function driveRound2WithOverridesAndDraw(eventId: string) {
  await startNextRoundAction(eventId);
  const round = await getCurrentRound(eventId);
  const ms = await getRoundMatches(round!.id);
  const real = ms.filter((m) => m.playerB);

  // A wizard dealt a table this round can't be challenged to a bonus game,
  // and the refusal names the round.
  const eventRow = await getEvent(eventId);
  let roundRefusal = "";
  try {
    await createBonusGame({
      leagueId: eventRow!.leagueId,
      playerAId: real[1].playerA.id,
      playerBId: real[0].playerA.id,
    });
  } catch (err) {
    roundRefusal = String(err);
  }
  assert(
    /playing round 2 of/.test(roundRefusal),
    "challenging a wizard who is mid-round is refused, naming the round"
  );

  // First match: a draw via override
  await setMatchResultAction(
    makeFormData({
      matchId: real[0].match.id,
      outcome: "draw",
    })
  );

  // Second match: override, then undo it — the accidental-override recovery
  // path (Aug 31 draft night) — then override again for real.
  {
    const { match, playerA, playerB } = real[1];
    const eloBefore = new Map(
      (
        await db
          .select()
          .from(players)
          .where(inArray(players.id, [playerA.id, playerB!.id]))
      ).map((p) => [p.id, p.currentElo])
    );
    await setMatchResultAction(
      makeFormData({ matchId: match.id, outcome: "a" })
    );
    const eloRows = await db
      .select()
      .from(eloChanges)
      .where(eq(eloChanges.matchId, match.id));
    assert(eloRows.length === 2, "override writes an ELO change per player");

    await clearMatchResultAction(makeFormData({ matchId: match.id }));
    const [reopened] = await db
      .select()
      .from(matches)
      .where(eq(matches.id, match.id));
    assert(
      reopened.status === "in_progress" && reopened.winnerId === null,
      "clearMatchResultAction reopens the match with no winner"
    );
    const eloAfterClear = await db
      .select()
      .from(players)
      .where(inArray(players.id, [playerA.id, playerB!.id]));
    assert(
      eloAfterClear.every((p) => p.currentElo === eloBefore.get(p.id)),
      "clearMatchResultAction restores both players' ELO"
    );
    const eloRowsAfter = await db
      .select()
      .from(eloChanges)
      .where(eq(eloChanges.matchId, match.id));
    assert(
      eloRowsAfter.length === 0,
      "clearMatchResultAction deletes the match's ELO changes"
    );
    const gs = await db
      .select()
      .from(games)
      .where(eq(games.matchId, match.id));
    assert(
      gs.length === 1 && gs[0].winnerId === null,
      "clearMatchResultAction leaves exactly one open game"
    );
  }

  // Same match, now finished 2-0 on the phones and then cleared: only the
  // deciding game unwinds; game 1 stays A's and the match is live again.
  {
    const { match, playerA } = real[1];
    await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
    await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
    await clearMatchResultAction(makeFormData({ matchId: match.id }));
    const [reopened] = await db
      .select()
      .from(matches)
      .where(eq(matches.id, match.id));
    const gs = await db
      .select()
      .from(games)
      .where(eq(games.matchId, match.id))
      .orderBy(games.gameNumber);
    assert(
      reopened.status === "in_progress" &&
        gs.map((g) => g.winnerId ?? "open").join() ===
          [playerA.id, "open"].join(),
      "clearing a phone-finished 2-0 unwinds only the deciding game"
    );
  }

  // Third match: 1-1 on the phones with game 3 unfinished, then the organizer
  // calls the match for A. Recorded games stand exactly as played — the call
  // settles the match, it never rewrites or invents games (Sept 28 draft
  // night rewrote B's game-1 win this way).
  {
    const { match, playerA, playerB } = real[2];
    await applyGameWinner({ matchId: match.id, winnerId: playerB!.id });
    await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
    await setMatchResultAction(
      makeFormData({ matchId: match.id, outcome: "a" })
    );
    const gs = await db
      .select()
      .from(games)
      .where(eq(games.matchId, match.id))
      .orderBy(games.gameNumber);
    assert(
      gs.map((g) => g.winnerId ?? "open").join() ===
        [playerB!.id, playerA.id, "open"].join(),
      "override leaves phone-recorded games exactly as played"
    );
    await clearMatchResultAction(makeFormData({ matchId: match.id }));
    const [g1] = await db
      .select()
      .from(games)
      .where(and(eq(games.matchId, match.id), eq(games.gameNumber, 1)));
    assert(
      g1.winnerId === playerB!.id,
      "clearing that override leaves the phone-recorded game 1 intact"
    );

    // Back at 1-1 with game 3 open: time is a draw.
    await callTimeAction(makeFormData({ matchId: match.id }));
    const [timed] = await db
      .select()
      .from(matches)
      .where(eq(matches.id, match.id));
    assert(
      timed.status === "complete" && timed.isDraw && timed.winnerId === null,
      "time on a 1-1 match records a draw"
    );
  }

  // Fourth match: A wins game 1, then time runs out mid game 2 — a 1-0
  // match win for A, not a synthesized 2-0.
  {
    const { match, playerA } = real[3];
    await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
    await callTimeAction(makeFormData({ matchId: match.id }));
    const [timed] = await db
      .select()
      .from(matches)
      .where(eq(matches.id, match.id));
    const gs = await db.select().from(games).where(eq(games.matchId, match.id));
    assert(
      timed.winnerId === playerA.id &&
        gs.filter((g) => g.winnerId === playerA.id).length === 1 &&
        gs.every((g) => g.winnerId === null || g.winnerId === playerA.id),
      "time on a 1-0 match records a 1-0 win for the leader"
    );
  }

  // Remaining: a/b override based on names
  for (const { match, playerA, playerB } of real.slice(1, 2)) {
    await setMatchResultAction(
      makeFormData({
        matchId: match.id,
        outcome:
          playerA.displayName < playerB!.displayName ? "a" : "b",
      })
    );
  }
  await completeRoundAction(eventId);
}

async function driveRound3WithPrematureEnd(eventId: string) {
  await startNextRoundAction(eventId);
  const round = await getCurrentRound(eventId);
  const ms = await getRoundMatches(round!.id);
  const real = ms.filter((m) => m.playerB);

  // Resolve all but one match.
  for (const { match, playerA, playerB } of real.slice(0, -1)) {
    await setMatchResultAction(
      makeFormData({
        matchId: match.id,
        outcome:
          playerA.displayName < playerB!.displayName ? "a" : "b",
      })
    );
  }

  // Premature complete should throw.
  let threw = false;
  try {
    await completeRoundAction(eventId);
  } catch {
    threw = true;
  }
  assert(threw, "completeRoundAction throws when matches still in progress");

  // Resolve the last and complete normally.
  const last = real[real.length - 1];
  await setMatchResultAction(
    makeFormData({
      matchId: last.match.id,
      outcome:
        last.playerA.displayName < last.playerB!.displayName ? "a" : "b",
    })
  );
  await completeRoundAction(eventId);
}

/**
 * End-to-end wizardize: drive `startWizardGeneration` against the local FLUX
 * server using a bundled fixture selfie, assert all three tier files land on
 * disk and the player row gets all three URL columns populated, then clean
 * up the generated jpgs (the player row itself is purged by `cleanup()`).
 *
 * Skips silently when FLUX isn't reachable or `SKIP_FLUX=1` is set, so this
 * doesn't block CI environments without the local image-gen server.
 */
async function runWizardizeIntegrationTest(playerId: string) {
  if (process.env.SKIP_FLUX === "1") {
    console.log("  · wizardize skipped (SKIP_FLUX=1)");
    return;
  }

  // Probe FLUX before starting — we don't want to wait 30s for a hard timeout.
  const fluxUrl = process.env.IMAGEGEN_URL ?? "http://127.0.0.1:8000";
  try {
    const res = await fetch(`${fluxUrl}/health`, { cache: "no-store" });
    if (!res.ok) throw new Error(`status ${res.status}`);
  } catch {
    console.log(
      `  · wizardize skipped (no FLUX server on ${fluxUrl}; export SKIP_FLUX=1 to silence)`
    );
    return;
  }

  const fixturePath = join(
    process.cwd(),
    "scripts",
    "fixtures",
    "test-selfie.jpg"
  );
  let selfieBytes: Buffer;
  try {
    selfieBytes = await readFile(fixturePath);
  } catch {
    fail(`wizardize skipped: fixture missing at ${fixturePath}`);
    return;
  }

  const t0 = Date.now();
  // Drive the domain core directly — the generateWizardAction wrapper now
  // authorizes via the league cookie, which doesn't exist outside a request.
  await startWizardGeneration({
    playerId,
    theme: "standard",
    archetype: "frost mage",
    freeform: "",
    selfie: new File([new Uint8Array(selfieBytes)], "test-selfie.jpg", {
      type: "image/jpeg",
    }),
  });
  // The core returns immediately and runs FLUX in the background. Poll the
  // DB until wizard_job_started_at clears (success or failure).
  let row: {
    avatarUrl: string | null;
    avatarWoundedUrl: string | null;
    avatarCriticalUrl: string | null;
    avatarVictoryUrl: string | null;
    avatarDefeatUrl: string | null;
    selfieUrl: string | null;
    wizardArchetype: string | null;
    wizardJobStartedAt: Date | null;
  } | undefined;
  // 5 tiers × ~30 s each = up to 3 min of FLUX work. Generous deadline.
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    [row] = await db
      .select({
        avatarUrl: players.avatarUrl,
        avatarWoundedUrl: players.avatarWoundedUrl,
        avatarCriticalUrl: players.avatarCriticalUrl,
        avatarVictoryUrl: players.avatarVictoryUrl,
        avatarDefeatUrl: players.avatarDefeatUrl,
        selfieUrl: players.selfieUrl,
        wizardArchetype: players.wizardArchetype,
        wizardJobStartedAt: players.wizardJobStartedAt,
      })
      .from(players)
      .where(eq(players.id, playerId));
    if (row && row.wizardJobStartedAt === null && row.avatarUrl !== null) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!row) {
    fail("could not read player row");
    return;
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  ok(`startWizardGeneration completed end-to-end against FLUX (${elapsed}s)`);
  // Storage shape depends on env: with BLOB_READ_WRITE_TOKEN the pipeline
  // writes absolute Vercel Blob URLs with per-generation versioned keys
  // `avatars/<playerId>/<portraitId>/<tier>.jpg`; without it, the legacy
  // PUT-to-image-gen path stores `/files/wizard-...`.
  const blobMode = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
  const tiers = {
    fresh: row.avatarUrl,
    wounded: row.avatarWoundedUrl,
    critical: row.avatarCriticalUrl,
    victory: row.avatarVictoryUrl,
    defeat: row.avatarDefeatUrl,
  } as const;
  const versionedKey = (tier: string) =>
    new RegExp(`avatars/${playerId}/[0-9a-f-]{36}/${tier}\\.jpg`);
  for (const [tier, url] of Object.entries(tiers)) {
    const matches = blobMode
      ? versionedKey(tier).test(url ?? "")
      : url?.includes(`wizard-${playerId}-${tier}.jpg`);
    assert(
      matches,
      `${tier} URL written to players.avatar_*_url (versioned key)`
    );
  }
  assert(
    blobMode
      ? versionedKey("selfie").test(row.selfieUrl ?? "")
      : row.selfieUrl?.includes(`selfie-${playerId}.jpg`),
    "selfie URL persisted"
  );
  assert(row.wizardArchetype === "frost mage", "wizardArchetype persisted");

  // The generation must also land in the wardrobe catalog, with the row id
  // matching the versioned segment of the Blob key.
  const catalogRows = await db
    .select()
    .from(playerPortraits)
    .where(eq(playerPortraits.playerId, playerId));
  const generated = catalogRows.find((c) => c.avatarUrl === row.avatarUrl);
  assert(generated, "generation wrote a player_portraits catalog row");
  if (blobMode) {
    assert(
      row.avatarUrl?.includes(`avatars/${playerId}/${generated!.id}/`),
      "catalog row id matches the Blob key's versioned segment"
    );
  }
  if (blobMode) {
    assert(
      row.avatarUrl?.startsWith("https://"),
      "URLs are absolute Blob URLs"
    );
  } else {
    assert(row.avatarUrl?.startsWith("/files/"), "URLs point at /files/");
    assert(row.avatarUrl?.includes("?v="), "fresh URL has cache-buster");
  }

  // Each stored variant should be a real JPEG, not a 0-byte error response.
  for (const [tier, url] of Object.entries(tiers)) {
    if (!url) continue;
    const probeUrl = url.startsWith("http") ? url : `${fluxUrl}${url}`;
    const res = await fetch(probeUrl);
    if (!res.ok) {
      fail(`${tier} variant GET → ${res.status}`);
      continue;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    assert(
      bytes.length > 50_000,
      `${tier} variant > 50KB in storage (${bytes.length} B)`
    );
  }

  // The stored seed selfie must be re-fetchable — the "reuse saved selfie"
  // regen path depends on it.
  try {
    const saved = await fetchStoredSelfie(row.selfieUrl!);
    assert(
      saved.size > 10_000,
      `stored seed selfie re-fetchable for reuse (${saved.size} B)`
    );
  } catch (e) {
    fail("stored seed selfie re-fetchable for reuse", e);
  }

  // Clean up the uploaded artifacts for this throwaway player. Keys are
  // versioned per generation, so derive them from the stored URLs (del()
  // accepts absolute Blob URLs; strip the ?v= cache buster first).
  if (blobMode) {
    const { del } = await import("@vercel/blob");
    const urls = [...Object.values(tiers), row.selfieUrl]
      .filter((u): u is string => Boolean(u))
      .map((u) => u.split("?")[0]);
    await del(urls).catch(() => undefined);
  } else {
    const token = process.env.IMAGEGEN_FILES_TOKEN ?? "";
    for (const name of [
      ...Object.keys(tiers).map((tier) => `wizard-${playerId}-${tier}.jpg`),
      `selfie-${playerId}.jpg`,
    ]) {
      await fetch(`${fluxUrl}/files/${name}`, {
        method: "DELETE",
        headers: { "X-Files-Token": token },
      }).catch(() => undefined);
    }
  }
  ok("post-clean generated wizard/selfie files");
}

/**
 * 6-player Swiss correctness pass. Asserts the exact pairing structure the
 * organizer expects on game night:
 *   • R1: all 6 paired into 3 matches.
 *   • R2: exactly one W-vs-W, one L-vs-L, and one cross (W-vs-L) match.
 *     No rematches.
 *   • R3: small matchpoint diffs only, no rematches across the event.
 *   • Final: event auto-completes, standings sorted, final_standing 1..6.
 *
 * Drives every match via the phone path (reportGameWinnerAction × 2 = 2-0 BO3
 * sweep) so we exercise the same code paths a real tournament uses.
 */
async function runSixPlayerSwissPass() {
  console.log("\n--- 6-player Swiss correctness pass ---");
  await cleanup();

  const { event } = await setupEvent(6);
  ok(`set up 6-player event ${event.id.slice(0, 8)}`);

  // === Round 1 ===
  await startNextRoundAction(event.id);
  let round = await getCurrentRound(event.id);
  let ms = await getRoundMatches(round!.id);
  assert(ms.length === 3, "R1: exactly 3 matches");
  assert(ms.every((m) => m.playerB !== null), "R1: no bye (even count)");

  for (const { match, playerA, playerB } of ms) {
    if (!playerB) continue;
    const winner =
      playerA.displayName < playerB.displayName ? playerA : playerB;
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
  }
  await completeRoundAction(event.id);

  let standings = await getEventStandings(event.id);
  const r1Winners = new Set(
    standings.filter((s) => s.matchPoints === 3).map((s) => s.playerId)
  );
  const r1Losers = new Set(
    standings.filter((s) => s.matchPoints === 0).map((s) => s.playerId)
  );
  assert(r1Winners.size === 3, "R1: 3 winners at 3 pts");
  assert(r1Losers.size === 3, "R1: 3 losers at 0 pts");

  // === Round 2 ===
  await startNextRoundAction(event.id);
  round = await getCurrentRound(event.id);
  ms = await getRoundMatches(round!.id);
  assert(ms.length === 3, "R2: exactly 3 matches");
  assert(ms.every((m) => m.playerB !== null), "R2: no bye");

  const tier = (id: string) => (r1Winners.has(id) ? "W" : "L");
  const r2Tiers = ms.map(({ playerA, playerB }) =>
    [tier(playerA.id), tier(playerB!.id)].sort().join("")
  );
  assert(
    r2Tiers.filter((t) => t === "WW").length === 1,
    "R2: exactly one W-vs-W match"
  );
  assert(
    r2Tiers.filter((t) => t === "LL").length === 1,
    "R2: exactly one L-vs-L match"
  );
  assert(
    r2Tiers.filter((t) => t === "LW").length === 1,
    "R2: exactly one cross (W-vs-L) match"
  );

  // Cumulative pair set, for rematch checking.
  const seenPairs = new Set<string>();
  const r1Round = (await getEventRounds(event.id)).find(
    (r) => r.roundNumber === 1
  )!;
  for (const m of await getRoundMatches(r1Round.id)) {
    if (m.playerB) seenPairs.add([m.playerA.id, m.playerB.id].sort().join("|"));
  }
  for (const m of ms) {
    const k = [m.playerA.id, m.playerB!.id].sort().join("|");
    assert(!seenPairs.has(k), `R2 pair is not an R1 rematch`);
    seenPairs.add(k);
  }

  for (const { match, playerA, playerB } of ms) {
    if (!playerB) continue;
    const winner =
      playerA.displayName < playerB.displayName ? playerA : playerB;
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
  }
  await completeRoundAction(event.id);

  standings = await getEventStandings(event.id);
  const pointsById = new Map(standings.map((s) => [s.playerId, s.matchPoints]));

  // === Round 3 ===
  await startNextRoundAction(event.id);
  round = await getCurrentRound(event.id);
  ms = await getRoundMatches(round!.id);
  assert(ms.length === 3, "R3: exactly 3 matches");
  assert(ms.every((m) => m.playerB !== null), "R3: no bye");

  for (const m of ms) {
    const k = [m.playerA.id, m.playerB!.id].sort().join("|");
    assert(!seenPairs.has(k), `R3 pair is not a prior rematch`);
    seenPairs.add(k);

    const pa = pointsById.get(m.playerA.id)!;
    const pb = pointsById.get(m.playerB!.id)!;
    // Swiss should keep matchpoint diffs tight. With 6 players the worst
    // achievable diff after R2 (given the rematch constraint) is 3.
    assert(
      Math.abs(pa - pb) <= 3,
      `R3 pair ${m.playerA.displayName}(${pa}) vs ${m.playerB!.displayName}(${pb}): diff ≤ 3`
    );
  }

  for (const { match, playerA, playerB } of ms) {
    if (!playerB) continue;
    const winner =
      playerA.displayName < playerB.displayName ? playerA : playerB;
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
  }
  await completeRoundAction(event.id);

  // === Final assertions ===
  const [final] = await db.select().from(events).where(eq(events.id, event.id));
  assert(final.status === "complete", "6p event auto-marked complete");

  const finalStandings = await getEventStandings(event.id);
  assert(finalStandings.length === 6, "final standings: 6 players");
  for (const s of finalStandings) {
    assert(
      s.opponentsFaced.length === 3 && new Set(s.opponentsFaced).size === 3,
      `${s.displayName}: 3 unique opponents`
    );
  }
  for (let i = 1; i < finalStandings.length; i++) {
    const prev = finalStandings[i - 1];
    const cur = finalStandings[i];
    const order =
      prev.matchPoints > cur.matchPoints
        ? true
        : prev.matchPoints < cur.matchPoints
          ? false
          : prev.opponentMatchWinPct > cur.opponentMatchWinPct
            ? true
            : prev.opponentMatchWinPct < cur.opponentMatchWinPct
              ? false
              : prev.gameWinPct > cur.gameWinPct
                ? true
                : prev.gameWinPct < cur.gameWinPct
                  ? false
                  : prev.opponentGameWinPct > cur.opponentGameWinPct
                    ? true
                    : prev.opponentGameWinPct < cur.opponentGameWinPct
                      ? false
                      : prev.currentElo >= cur.currentElo;
    assert(
      order,
      `final standings row ${i - 1} ≥ row ${i} (MTG tiebreakers)`
    );
  }
  // GW% sanity for the 6-player run: P1 swept 3 matches (2-0 each) → 6/6
  // games → 100% GW%. P6 lost every match (0-2 each) → 0/6 games → 0% GW%.
  const top = finalStandings[0];
  const bot = finalStandings[finalStandings.length - 1];
  assert(top.gameWinPct === 1, "top player has 100% GW%");
  assert(bot.gameWinPct === 0, "bottom player has 0% GW%");

  const finalRoster = await db
    .select({
      playerId: eventPlayers.playerId,
      finalStanding: eventPlayers.finalStanding,
    })
    .from(eventPlayers)
    .where(eq(eventPlayers.eventId, event.id));
  const fsValues = finalRoster
    .map((r) => r.finalStanding)
    .sort((a, b) => (a ?? 0) - (b ?? 0));
  assert(
    JSON.stringify(fsValues) === JSON.stringify([1, 2, 3, 4, 5, 6]),
    "event_players.final_standing populated 1..6"
  );

  // Print a tidy leaderboard so the operator can eyeball it.
  console.log("\n  Final leaderboard (6p):");
  console.log(
    "    #  Player                MP  W-L-D   OMW%   GW%   OGW%   ELO"
  );
  for (let i = 0; i < finalStandings.length; i++) {
    const s = finalStandings[i];
    const pct = (n: number) => (n * 100).toFixed(1).padStart(5);
    console.log(
      `    ${(i + 1).toString().padStart(2)}. ${s.displayName.padEnd(20)} ` +
        `${s.matchPoints.toString().padStart(2)}  ` +
        `${s.wins}-${s.losses}-${s.draws}   ` +
        `${pct(s.opponentMatchWinPct)} ${pct(s.gameWinPct)} ${pct(
          s.opponentGameWinPct
        )}  ${s.currentElo}`
    );
  }
  console.log("");

  ok("6-player Swiss: clean leaderboard after 3 rounds");

  // === Final-ranking data shape ===
  const history = await getEventMatchHistory(event.id);
  const roster6 = await getEventRoster(event.id);
  const startingEloById6 = new Map(
    roster6.map((r) => [r.playerId, r.startingElo])
  );
  for (const s of finalStandings) {
    const rows = history[s.playerId] ?? [];
    assert(rows.length === 3, `${s.displayName}: 3 rounds in match history`);
    assert(
      rows.every((r, i) => r.roundNumber === i + 1),
      `${s.displayName}: history rounds are 1..3 in order`
    );
    assert(
      rows.every((r) => r.outcome === "W" || r.outcome === "L" || r.outcome === "BYE"),
      `${s.displayName}: every row has a sane outcome`
    );
    // Each decisive match writes an eloChanges row → eloDelta should be set.
    assert(
      rows.every((r) => r.outcome === "BYE" || typeof r.eloDelta === "number"),
      `${s.displayName}: decisive history rows carry an ELO delta`
    );

    const eventDelta = rows.reduce((acc, r) => acc + (r.eloDelta ?? 0), 0);
    const startingElo = startingEloById6.get(s.playerId)!;
    assert(
      startingElo + eventDelta === s.currentElo,
      `${s.displayName}: startingElo + Σ deltas == currentElo`
    );
  }
  // Round-1 sweep winner should show three Ws; sweep loser should show three Ls.
  const topHistory = history[finalStandings[0].playerId] ?? [];
  const botHistory =
    history[finalStandings[finalStandings.length - 1].playerId] ?? [];
  assert(
    topHistory.every((r) => r.outcome === "W"),
    "top player history is all W"
  );
  assert(
    botHistory.every((r) => r.outcome === "L"),
    "bottom player history is all L"
  );

  await cleanup();
  ok("post-clean 6-player rows");
}

/**
 * Exercise the new manage-page flows: preview-then-confirm with a manual swap,
 * a "drop pair" excuse that carries an in-progress match into the next round,
 * a phone-side `reportMatchDrawAction`, and the `getActiveMatchForPlayer`
 * fallback that finds an in_progress match even after its round closed.
 */
async function runReviewFlowPass() {
  console.log("\n--- pairing review + excused pair pass ---");
  await cleanup();

  const { event } = await setupEvent(6);
  ok(`set up 6-player event ${event.id.slice(0, 8)} for review-flow pass`);

  // --- R1: drive via reportMatchDrawAction on one match, decisive on others
  await previewNextRoundAction(event.id);
  const r1Pending = await getPendingRound(event.id);
  assert(r1Pending !== null, "previewNextRoundAction creates a pending round");

  let r1Matches = await getRoundMatches(r1Pending!.id);
  assert(
    r1Matches.length === 3 && r1Matches.every((m) => m.match.status === "pending"),
    "pending round has 3 pending matches"
  );

  // Swap a player from T1 with a player from T2 and confirm both matches stay
  // well-formed.
  const t1 = r1Matches[0];
  const t2 = r1Matches[1];
  const beforeAId = t1.match.playerAId;
  const beforeBId = t2.match.playerBId!;
  await swapMatchPlayersAction({
    matchAId: t1.match.id,
    sideA: "a",
    matchBId: t2.match.id,
    sideB: "b",
  });
  r1Matches = await getRoundMatches(r1Pending!.id);
  assert(
    r1Matches.find((m) => m.match.id === t1.match.id)!.match.playerAId ===
      beforeBId,
    "swap moved player to T1 side A"
  );
  assert(
    r1Matches.find((m) => m.match.id === t2.match.id)!.match.playerBId ===
      beforeAId,
    "swap moved player to T2 side B"
  );

  await confirmRoundAction(event.id);
  const round = await getCurrentRound(event.id);
  assert(round?.roundNumber === 1, "confirmed round is now active R1");

  const r1Active = await getRoundMatches(round!.id);
  // Pick one match to end as a draw; others decisive. (Driven via the
  // organizer override here since the harness has no participant cookie for
  // the phone-side reportMatchDrawAction; both funnel through the same
  // finalize path.)
  await setMatchResultAction(
    makeFormData({ matchId: r1Active[0].match.id, outcome: "draw" })
  );
  const [drawn] = await db
    .select()
    .from(matches)
    .where(eq(matches.id, r1Active[0].match.id));
  assert(drawn.status === "complete" && drawn.isDraw === true,
    "draw marks the match complete + isDraw");

  for (const { match, playerA, playerB } of r1Active.slice(1)) {
    if (!playerB) continue;
    const winner = playerA.displayName < playerB.displayName ? playerA : playerB;
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
  }
  await completeRoundAction(event.id);
  ok("R1 — drove a phone-side match draw alongside decisive results");

  // --- R2: pending preview, re-roll, then drop a pair (they keep playing R1)
  // First: stage an in-progress R1 match that we'll carry past the round.
  // We need to mimic an excused pair, so leave one match unfinished. Restart:
  // simpler — preview R2, then forcibly create an in_progress carryover match
  // in R1 by inserting a fresh game row.
  await previewNextRoundAction(event.id);
  let r2Pending = await getPendingRound(event.id);
  assert(r2Pending !== null, "R2 pending round created");

  await regeneratePendingPairingsAction(event.id);
  r2Pending = await getPendingRound(event.id);
  let r2Matches = await getRoundMatches(r2Pending!.id);
  assert(
    r2Matches.length === 3,
    "regenerate kept the pending round with 3 matches"
  );

  // Excuse the first pair from R2 — they're going to keep playing.
  const excusedPair = r2Matches[0];
  const excusedAId = excusedPair.match.playerAId;
  const excusedBId = excusedPair.match.playerBId!;
  await dropPendingMatchAction({ matchId: excusedPair.match.id });
  r2Matches = await getRoundMatches(r2Pending!.id);
  assert(r2Matches.length === 2, "drop pair removed the match");

  // Open a fresh R1 in_progress match for the excused pair so we can verify
  // getActiveMatchForPlayer picks it up after R2 starts. (In real life this
  // would be a leftover match the round closed prematurely; here we synthesize
  // the equivalent state.)
  const [carryRound] = await db
    .insert(rounds)
    .values({
      eventId: event.id,
      roundNumber: 99, // sentinel — not a real round, just an in-progress holder
      status: "complete",
      startedAt: new Date(),
      completedAt: new Date(),
    })
    .returning();
  const [carryMatch] = await db
    .insert(matches)
    .values({
      roundId: carryRound.id,
      tableNumber: 99,
      playerAId: excusedAId,
      playerBId: excusedBId,
      status: "in_progress",
    })
    .returning();
  await db.insert(games).values({
    matchId: carryMatch.id,
    gameNumber: 1,
    playerALife: 20,
    playerBLife: 20,
  });

  await confirmRoundAction(event.id);
  ok("R2 confirmed with one pair excused (drop pair)");

  // Excused players' active match should be the carryover, not anything in R2.
  const aActive = await getActiveMatchForPlayer(event.id, excusedAId);
  assert(
    aActive?.id === carryMatch.id,
    "excused player A still points at the carried in_progress match"
  );
  const bActive = await getActiveMatchForPlayer(event.id, excusedBId);
  assert(
    bActive?.id === carryMatch.id,
    "excused player B still points at the carried in_progress match"
  );

  // Done verifying the carry semantics — tear down the synthetic round so the
  // rest of the pass operates on the natural R1+R2 history and isn't polluted
  // by an extra "complete" round inflating event.totalRounds bookkeeping.
  await db.delete(games).where(eq(games.matchId, carryMatch.id));
  await db.delete(matches).where(eq(matches.id, carryMatch.id));
  await db.delete(rounds).where(eq(rounds.id, carryRound.id));

  // Finish R2's pending matches so the round is closeable.
  const r2Live = await getRoundMatches((await getCurrentRound(event.id))!.id);
  for (const { match, playerA, playerB } of r2Live) {
    if (!playerB) continue;
    const winner = playerA.displayName < playerB.displayName ? playerA : playerB;
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: match.id, winnerId: winner.id });
  }
  await completeRoundAction(event.id);

  await previewNextRoundAction(event.id);
  const r3Pending = await getPendingRound(event.id);
  assert(r3Pending !== null, "R3 preview created");

  // A result that lands after the draw marks the preview stale until a
  // re-roll (Sept 28: a round-1 result recorded 31 s after round 2 was drawn).
  assert(
    (await getResultsSincePendingDraw(event.id, r3Pending!.id)).length === 0,
    "a fresh preview has no results newer than its draw"
  );
  const lateMatch = r2Live.find((m) => m.playerB)!.match;
  await db
    .update(matches)
    .set({ completedAt: sql`now() + interval '1 minute'` })
    .where(eq(matches.id, lateMatch.id));
  const late = await getResultsSincePendingDraw(event.id, r3Pending!.id);
  assert(
    late.length === 1 && late[0].match.id === lateMatch.id,
    "a result recorded after the draw flags the preview as stale"
  );
  await db
    .update(matches)
    .set({ completedAt: lateMatch.completedAt })
    .where(eq(matches.id, lateMatch.id));
  await regeneratePendingPairingsAction(event.id);
  assert(
    (await getResultsSincePendingDraw(event.id, r3Pending!.id)).length === 0,
    "re-rolling clears the stale-preview flag"
  );
  await cancelPendingRoundAction(event.id);
  const r3PendingAfterCancel = await getPendingRound(event.id);
  assert(
    r3PendingAfterCancel === null,
    "cancelPendingRoundAction tears down the pending round"
  );

  // Re-preview and add a manual pairing on top of auto-generated ones to
  // exercise addManualPairingAction's roster + duplicate-pair checks.
  await previewNextRoundAction(event.id);
  const r3FreshPending = await getPendingRound(event.id);
  const r3FreshMatches = await getRoundMatches(r3FreshPending!.id);
  // Drop one match so two players are unpaired, then re-add them manually.
  const dropMe = r3FreshMatches[0];
  const unpairedA = dropMe.match.playerAId;
  const unpairedB = dropMe.match.playerBId!;
  await dropPendingMatchAction({ matchId: dropMe.match.id });
  await addManualPairingAction({
    roundId: r3FreshPending!.id,
    playerAId: unpairedA,
    playerBId: unpairedB,
  });
  const r3FinalMatches = await getRoundMatches(r3FreshPending!.id);
  assert(
    r3FinalMatches.some(
      (m) =>
        (m.match.playerAId === unpairedA && m.match.playerBId === unpairedB) ||
        (m.match.playerAId === unpairedB && m.match.playerBId === unpairedA)
    ),
    "addManualPairingAction re-paired the dropped pair"
  );

  // Double-pair should throw.
  let pairThrew = false;
  try {
    await addManualPairingAction({
      roundId: r3FreshPending!.id,
      playerAId: unpairedA,
      playerBId: unpairedB,
    });
  } catch {
    pairThrew = true;
  }
  assert(pairThrew, "addManualPairingAction rejects already-paired players");

  // Pair the whole round by hand: rotate everyone one seat so every table is
  // a new matchup, then check the round holds exactly those pairs.
  const ids = r3FinalMatches.flatMap((m) =>
    m.match.playerBId ? [m.match.playerAId, m.match.playerBId] : [m.match.playerAId]
  );
  const rotated = [...ids.slice(1), ids[0]];
  const handPairs = [];
  for (let i = 0; i + 1 < rotated.length; i += 2) {
    handPairs.push({ playerAId: rotated[i], playerBId: rotated[i + 1] });
  }
  await setPendingPairingsAction({ eventId: event.id, pairings: handPairs });
  const handMatches = await getRoundMatches(r3FreshPending!.id);
  assert(
    handMatches.length === handPairs.length &&
      handPairs.every((p, i) =>
        handMatches[i].match.tableNumber === i + 1 &&
        handMatches[i].match.playerAId === p.playerAId &&
        handMatches[i].match.playerBId === p.playerBId
      ),
    "setPendingPairingsAction replaces the round with the hand-built tables"
  );

  let handThrew = false;
  try {
    await setPendingPairingsAction({
      eventId: event.id,
      pairings: [
        { playerAId: ids[0], playerBId: ids[1] },
        { playerAId: ids[1], playerBId: ids[2] },
      ],
    });
  } catch {
    handThrew = true;
  }
  assert(
    handThrew && (await getRoundMatches(r3FreshPending!.id)).length === handPairs.length,
    "setPendingPairingsAction rejects double-seating and leaves the round intact"
  );

  await cleanup();
  ok("post-clean review-flow rows");
}

/**
 * Early pairings: while a round is still running, two finished players are
 * locked together as a next-round table and start at once. The lock is a real
 * in_progress match in a pending round; the Swiss draw, re-roll, cancel and
 * confirm all have to work around it, and its result only counts once that
 * round closes.
 */
async function runEarlyPairingPass() {
  console.log("\n--- early pairing pass ---");
  await cleanup();

  const { event } = await setupEvent(6);
  ok(`set up 6-player event ${event.id.slice(0, 8)} for early-pairing pass`);

  const finish = async (m: Awaited<ReturnType<typeof getRoundMatches>>[number]) => {
    const winner = m.playerA.displayName < m.playerB!.displayName ? m.playerA : m.playerB!;
    await applyGameWinner({ matchId: m.match.id, winnerId: winner.id });
    await applyGameWinner({ matchId: m.match.id, winnerId: winner.id });
    return winner.id;
  };
  const expectThrow = async (fn: () => Promise<unknown>, msg: string, re: RegExp) => {
    let err: unknown = null;
    try {
      await fn();
    } catch (e) {
      err = e;
    }
    assert(err instanceof Error && re.test(err.message), `${msg} (${String(err)})`);
  };

  // --- R1 running: tables 1 and 2 finish, table 3 plays on.
  await startNextRoundAction(event.id);
  const r1 = (await getCurrentRound(event.id))!;
  const r1Matches = await getRoundMatches(r1.id);
  assert(r1Matches.length === 3, "R1 has 3 tables");
  const [t1, t2, t3] = r1Matches;
  await finish(t1);
  await finish(t2);
  const slowA = t3.match.playerAId;
  const slowB = t3.match.playerBId!;
  const earlyA = t1.match.playerAId;
  const earlyB = t2.match.playerBId!;
  const otherA = t1.match.playerBId!;
  const otherB = t2.match.playerAId;

  await expectThrow(
    () => lockEarlyPairingAction({ eventId: event.id, playerAId: earlyA, playerBId: slowA }),
    "locking a player still at a table is refused",
    /finished with the current round/
  );
  await expectThrow(
    () => lockEarlyPairingAction({ eventId: event.id, playerAId: earlyA, playerBId: earlyA }),
    "locking a player with themselves is refused",
    /themselves/
  );

  const lock = await lockEarlyPairingAction({
    eventId: event.id,
    playerAId: earlyA,
    playerBId: earlyB,
  });
  assert(lock.roundNumber === 2, "the lock lands in round 2");
  const r2Pending = await getPendingRound(event.id);
  assert(r2Pending?.roundNumber === 2, "locking created a pending round 2");
  let r2Matches = await getRoundMatches(r2Pending!.id);
  assert(
    r2Matches.length === 1 &&
      r2Matches[0].match.id === lock.matchId &&
      r2Matches[0].match.lockedAt !== null &&
      r2Matches[0].match.status === "in_progress" &&
      r2Matches[0].match.tableNumber === 1,
    "the pending round holds one in_progress locked table at T1"
  );
  const lockGames = await db.select().from(games).where(eq(games.matchId, lock.matchId));
  assert(
    lockGames.length === 1 && lockGames[0].playerALife === 20,
    "the locked table starts with a game-1 row at starting life"
  );
  assert(
    (await getActiveMatchForPlayer(event.id, earlyA))?.id === lock.matchId &&
      (await getActiveMatchForPlayer(event.id, earlyB))?.id === lock.matchId,
    "both phones resolve to the early round-2 match while round 1 is active"
  );
  assert(
    (await listRunningEventMatches(event.id)).some((r) => r.match.id === lock.matchId),
    "the early table counts as running"
  );
  await expectThrow(
    () => lockEarlyPairingAction({ eventId: event.id, playerAId: earlyA, playerBId: otherA }),
    "a player already locked can't be locked again",
    /finished with the current round/
  );

  // A second lock, then take it back: the round survives with the first.
  const lock2 = await lockEarlyPairingAction({
    eventId: event.id,
    playerAId: otherA,
    playerBId: otherB,
  });
  r2Matches = await getRoundMatches(r2Pending!.id);
  assert(
    r2Matches.length === 2 && r2Matches[1].match.tableNumber === 2,
    "a second lock takes T2 in the same pending round"
  );
  await unlockEarlyPairingAction({ matchId: lock2.matchId });
  r2Matches = await getRoundMatches(r2Pending!.id);
  assert(
    r2Matches.length === 1 && r2Matches[0].match.id === lock.matchId,
    "unpairing removes the untouched lock and keeps the round"
  );
  assert(
    (await getActiveMatchForPlayer(event.id, otherA))?.id === t1.match.id,
    "an unpaired player's phone falls back to their finished round-1 match"
  );

  // The early table reports before round 1 is even over.
  const earlyWinner = await finish(r2Matches[0]);
  const [lockedDone] = await db.select().from(matches).where(eq(matches.id, lock.matchId));
  assert(lockedDone.status === "complete" && lockedDone.winnerId === earlyWinner,
    "the early table's result is recorded");
  await expectThrow(
    () => unlockEarlyPairingAction({ matchId: lock.matchId }),
    "a finished early table can't be unpaired",
    /already has a result/
  );
  const standingsMidR1 = await getEventStandings(event.id);
  assert(
    standingsMidR1.every((s) => s.matchPoints === 0),
    "standings ignore the early result until its round closes"
  );
  const lockGamesDone = (await db.select().from(games).where(eq(games.matchId, lock.matchId))).length;

  // Round 1 finishes; drawing round 2 fills in around the lock.
  await finish(t3);
  const preview = await previewNextRoundAction(event.id);
  assert(
    preview.roundId === r2Pending!.id && preview.alreadyPending === false,
    "previewing fills the existing pending round instead of creating one"
  );
  const checkDraw = async (label: string) => {
    const ms = await getRoundMatches(r2Pending!.id);
    const locked = ms.filter((m) => m.match.lockedAt !== null);
    const fresh = ms.filter((m) => m.match.lockedAt === null);
    assert(
      ms.length === 3 && locked.length === 1 && locked[0].match.id === lock.matchId &&
        locked[0].match.status === "complete",
      `${label}: the locked table is untouched`
    );
    const seated = fresh.flatMap((m) =>
      m.match.playerBId ? [m.match.playerAId, m.match.playerBId] : [m.match.playerAId]
    );
    assert(
      seated.length === 4 &&
        new Set(seated).size === 4 &&
        [slowA, slowB, otherA, otherB].every((id) => seated.includes(id)),
      `${label}: the other four are seated once each`
    );
    assert(
      fresh.every((m) => m.match.status === "pending") &&
        fresh.map((m) => m.match.tableNumber).sort().join(",") === "2,3",
      `${label}: fresh tables are pending at T2 and T3`
    );
    return ms;
  };
  await checkDraw("draw");
  assert(
    (await previewNextRoundAction(event.id)).alreadyPending === true,
    "a drawn round reports alreadyPending"
  );
  await regeneratePendingPairingsAction(event.id);
  await checkDraw("re-roll");
  await cancelPendingRoundAction(event.id);
  const afterCancel = await getRoundMatches(r2Pending!.id);
  assert(
    afterCancel.length === 1 && afterCancel[0].match.id === lock.matchId &&
      (await getPendingRound(event.id))?.id === r2Pending!.id,
    "cancelling the preview keeps the locked table and its round"
  );
  await previewNextRoundAction(event.id);
  await checkDraw("redraw after cancel");

  await completeRoundAction(event.id);
  await confirmRoundAction(event.id);
  const r2 = (await getCurrentRound(event.id))!;
  assert(r2.id === r2Pending!.id && r2.roundNumber === 2, "round 2 confirmed");
  const r2Live = await getRoundMatches(r2.id);
  assert(
    r2Live.find((m) => m.match.id === lock.matchId)!.match.status === "complete" &&
      (await db.select().from(games).where(eq(games.matchId, lock.matchId))).length === lockGamesDone,
    "confirming leaves the finished early table and its games alone"
  );
  assert(
    r2Live.filter((m) => m.match.id !== lock.matchId).every((m) => m.match.status === "in_progress"),
    "confirming starts the freshly drawn tables"
  );
  for (const m of r2Live) if (m.match.status !== "complete") await finish(m);
  await completeRoundAction(event.id);
  const standingsAfterR2 = await getEventStandings(event.id);
  const earlyWinnerRow = standingsAfterR2.find((s) => s.playerId === earlyWinner)!;
  assert(
    earlyWinnerRow.wins === 2 || earlyWinnerRow.wins === 1,
    "the early result counts once round 2 closes"
  );
  assert(
    standingsAfterR2.reduce((n, s) => n + s.wins, 0) === 6,
    "two rounds of three tables yield six match wins"
  );

  // --- Between rounds: two locks for round 3, one finishes before the draw;
  // ending the event then has to refuse, and the draw seats the last pair.
  const roster = await getEventRoster(event.id);
  const ids = roster.map((r) => r.playerId);
  const l3a = await lockEarlyPairingAction({ eventId: event.id, playerAId: ids[0], playerBId: ids[3] });
  const l3b = await lockEarlyPairingAction({ eventId: event.id, playerAId: ids[1], playerBId: ids[4] });
  const r3Pending = (await getPendingRound(event.id))!;
  assert(r3Pending.roundNumber === 3 && l3a.roundNumber === 3 && l3b.roundNumber === 3,
    "two locks share pending round 3");
  const r3Locked = await getRoundMatches(r3Pending.id);
  await finish(r3Locked.find((m) => m.match.id === l3a.matchId)!);
  await expectThrow(
    () => endEventAction(event.id),
    "ending the event with a finished early table is refused",
    /finished early table/
  );
  await previewNextRoundAction(event.id);
  const r3Drawn = await getRoundMatches(r3Pending.id);
  const r3Fresh = r3Drawn.filter((m) => m.match.lockedAt === null);
  assert(
    r3Drawn.length === 3 &&
      r3Fresh.length === 1 &&
      r3Fresh[0].match.tableNumber === 3 &&
      [r3Fresh[0].match.playerAId, r3Fresh[0].match.playerBId].sort().join() ===
        [ids[2], ids[5]].sort().join(),
    "the round-3 draw seats the last two players at T3 after both locks"
  );
  await confirmRoundAction(event.id);
  const r3Live = await getRoundMatches(r3Pending.id);
  assert(
    r3Live.find((m) => m.match.id === l3a.matchId)!.match.status === "complete" &&
      r3Live.find((m) => m.match.id === l3b.matchId)!.match.status === "in_progress" &&
      r3Fresh.every((f) => r3Live.find((m) => m.match.id === f.match.id)!.match.status === "in_progress"),
    "confirming round 3 keeps the finished lock, keeps the running lock playing, starts the fresh table"
  );
  for (const m of r3Live) if (m.match.status !== "complete") await finish(m);
  await completeRoundAction(event.id);
  const [done] = await db.select().from(events).where(eq(events.id, event.id));
  assert(done.status === "complete", "event completes after round 3 with early tables in it");
  const finalStandings = await getEventStandings(event.id);
  assert(
    finalStandings.reduce((n, s) => n + s.wins, 0) === 9,
    "three rounds of three tables yield nine match wins, early tables included"
  );

  await cleanup();
  ok("post-clean early-pairing rows");
}

/**
 * Exercise `endEventAction`: drive only 2 of a 3-round event, then end early and
 * assert the winner is tabulated from the rounds actually played — finalStanding
 * is a 1..N permutation, rank 1 matches the top of standings, and the completed
 * event refuses further rounds.
 */
async function runEndEarlyPass() {
  console.log("\n--- end-event-early pass ---");
  await cleanup();

  const { event, players: tp } = await setupEvent(8);
  ok(`set up 8-player event ${event.id.slice(0, 8)} for end-early pass`);

  await driveRound1ViaPhones(event.id);
  await driveRound2WithOverridesAndDraw(event.id);
  ok("drove 2 of 3 scheduled rounds");

  const [mid] = await db.select().from(events).where(eq(events.id, event.id));
  assert(mid.status === "active", "event still active after 2 of 3 rounds");

  const standingsBefore = await getEventStandings(event.id);
  await endEventAction(event.id);

  const [ended] = await db.select().from(events).where(eq(events.id, event.id));
  assert(
    ended.status === "complete",
    "endEventAction marks the event complete after only 2 rounds"
  );

  const finals = await db
    .select({
      playerId: eventPlayers.playerId,
      finalStanding: eventPlayers.finalStanding,
    })
    .from(eventPlayers)
    .where(eq(eventPlayers.eventId, event.id));
  assert(
    finals.every((f) => f.finalStanding !== null),
    "every player got a finalStanding on early end"
  );
  const ranks = finals.map((f) => f.finalStanding!).sort((a, b) => a - b);
  assert(
    ranks.length === tp.length && ranks.every((r, i) => r === i + 1),
    "finalStanding values are a 1..N permutation"
  );
  const winner = finals.find((f) => f.finalStanding === 1)!;
  assert(
    winner.playerId === standingsBefore[0].playerId,
    "rank 1 matches the top of standings at end time"
  );

  let endThrew = false;
  try {
    await endEventAction(event.id);
  } catch {
    endThrew = true;
  }
  assert(endThrew, "endEventAction throws on an already-complete event");

  let previewThrew = false;
  try {
    await previewNextRoundAction(event.id);
  } catch {
    previewThrew = true;
  }
  assert(
    previewThrew,
    "previewNextRoundAction refuses a completed event (no sprouting a new round)"
  );

  // Reopen undoes the completion: status back to active, placements cleared.
  await reopenEventAction(event.id);
  const [reopened] = await db
    .select()
    .from(events)
    .where(eq(events.id, event.id));
  assert(reopened.status === "active", "reopenEventAction sets event back to active");
  const clearedFinals = await db
    .select({ finalStanding: eventPlayers.finalStanding })
    .from(eventPlayers)
    .where(eq(eventPlayers.eventId, event.id));
  assert(
    clearedFinals.every((f) => f.finalStanding === null),
    "reopenEventAction clears every finalStanding"
  );

  // Reopening a non-complete event throws.
  let reopenThrew = false;
  try {
    await reopenEventAction(event.id);
  } catch {
    reopenThrew = true;
  }
  assert(reopenThrew, "reopenEventAction throws on a non-complete event");

  // Previewing works again now that the event is active (still within the
  // 3-round cap — only 2 are played). Leave the pending round in place and
  // end early anyway: the unconfirmed preview must be torn down, not orphaned.
  await previewNextRoundAction(event.id);
  const rePending = await getPendingRound(event.id);
  assert(rePending !== null, "preview works again after reopen");
  await endEventAction(event.id);
  const [reEnded] = await db
    .select()
    .from(events)
    .where(eq(events.id, event.id));
  assert(reEnded.status === "complete", "re-ending after reopen re-completes");
  assert(
    (await getPendingRound(event.id)) === null,
    "ending early tears down an unconfirmed pending round (no orphan)"
  );

  // Add a round: raises the cap past the originally scheduled count and reopens.
  const beforeTotal = reEnded.totalRounds;
  await addRoundAction(event.id);
  const [extended] = await db
    .select()
    .from(events)
    .where(eq(events.id, event.id));
  assert(extended.status === "active", "addRoundAction reopens the event");
  assert(
    extended.totalRounds === beforeTotal + 1,
    "addRoundAction raises totalRounds by one"
  );
  const clearedByAdd = await db
    .select({ finalStanding: eventPlayers.finalStanding })
    .from(eventPlayers)
    .where(eq(eventPlayers.eventId, event.id));
  assert(
    clearedByAdd.every((f) => f.finalStanding === null),
    "addRoundAction clears placements on reopen"
  );

  // The extra round is now previewable even though the original schedule was full.
  await previewNextRoundAction(event.id);
  const extraPending = await getPendingRound(event.id);
  assert(extraPending !== null, "extra round previewable after addRoundAction");
  await cancelPendingRoundAction(event.id);

  // addRoundAction refuses an event that isn't complete.
  let addThrew = false;
  try {
    await addRoundAction(event.id);
  } catch {
    addThrew = true;
  }
  assert(addThrew, "addRoundAction throws on a non-complete event");

  await cleanup();
  ok("post-clean end-early rows");
}

async function runRosterAmendmentPass() {
  console.log("\n--- roster amendment pass ---");

  const [league] = await db
    .insert(leagues)
    .values({ slug: `${PREFIX}roster`, name: `${PREFIX}RosterLeague` })
    .returning();
  const inserted = await db
    .insert(players)
    .values(
      ["RA", "RB", "RC", "RD", "RE"].map((n) => ({
        leagueId: league.id,
        leagueToken: generateJoinToken(),
        displayName: `${PREFIX}${n}`,
      }))
    )
    .returning();
  const [pA, pB, pC, pD, pE] = inserted;
  const [event] = await db
    .insert(events)
    .values({ leagueId: league.id, name: `${PREFIX}roster-event`, totalRounds: 4 })
    .returning();
  // Roster A–D; E stays a league wizard for the mid-event add below.
  await db.insert(eventPlayers).values(
    [pA, pB, pC, pD].map((p, i) => ({
      eventId: event.id,
      playerId: p.id,
      seed: i + 1,
      startingElo: p.currentElo,
      joinToken: generateJoinToken(),
    }))
  );

  // Draft-phase removal deletes the seat outright; re-adding restores it.
  const draftRemove = await removePlayerFromEventRoster({
    eventId: event.id,
    playerId: pD.id,
  });
  assert(draftRemove.mode === "removed", "draft removal deletes the seat");
  assert(
    (await getEventRoster(event.id)).length === 3,
    "roster shrinks after draft removal"
  );
  await addPlayerToEventRoster({ eventId: event.id, playerId: pD.id });
  assert(
    (await getEventRoster(event.id)).length === 4,
    "re-adding during draft restores the seat"
  );

  // Round 1: A–D play; record both results and close the round.
  await startNextRoundAction(event.id);
  const round1 = await getCurrentRound(event.id);
  assert(round1, "roster pass round 1 active");
  const r1Matches = await getRoundMatches(round1!.id);
  for (const { match } of r1Matches) {
    await applyGameWinner({ matchId: match.id, winnerId: match.playerAId });
    await applyGameWinner({ matchId: match.id, winnerId: match.playerAId });
  }
  await completeRoundAction(event.id);

  // Round 2 pairings on the table, then D drops before the round starts:
  // their pending match becomes a pending bye that confirm auto-resolves.
  await previewNextRoundAction(event.id);
  const dropRes = await removePlayerFromEventRoster({
    eventId: event.id,
    playerId: pD.id,
  });
  assert(
    dropRes.mode === "dropped" && dropRes.byesGranted === 1,
    "mid-event drop converts the pending match to a bye"
  );
  const pending2 = await getPendingRound(event.id);
  assert(pending2, "round 2 still pending after the drop");
  const pending2Matches = await getRoundMatches(pending2!.id);
  assert(
    pending2Matches.every(
      ({ match }) =>
        match.playerAId !== pD.id && match.playerBId !== pD.id
    ),
    "dropped player is out of the pending pairings"
  );
  const pendingBye = pending2Matches.find(({ match }) => !match.playerBId);
  assert(pendingBye, "their opponent now holds a pending bye");
  await confirmRoundAction(event.id);
  const [resolvedBye] = await db
    .select()
    .from(matches)
    .where(eq(matches.id, pendingBye!.match.id));
  assert(
    resolvedBye.status === "complete" &&
      resolvedBye.winnerId === resolvedBye.playerAId,
    "round confirm auto-resolves the converted bye"
  );
  const byeElo = await db
    .select()
    .from(eloChanges)
    .where(eq(eloChanges.matchId, resolvedBye.id));
  assert(byeElo.length === 0, "the converted bye moves no ELO");

  // Close round 2's real match, then check the ledger held for everyone.
  const round2 = await getCurrentRound(event.id);
  const r2Real = (await getRoundMatches(round2!.id)).filter(
    ({ match }) => match.playerBId && match.status !== "complete"
  );
  for (const { match } of r2Real) {
    await applyGameWinner({ matchId: match.id, winnerId: match.playerAId });
    await applyGameWinner({ matchId: match.id, winnerId: match.playerAId });
  }
  await completeRoundAction(event.id);
  const standings = await getEventStandings(event.id);
  const dRow = standings.find((s) => s.playerId === pD.id);
  assert(
    dRow && dRow.droppedAt !== null,
    "dropped player still appears in standings, flagged"
  );
  assert(
    dRow!.wins + dRow!.losses + dRow!.draws === 1,
    "dropped player's completed round still counts"
  );
  const byeWinner = standings.find(
    (s) => s.playerId === resolvedBye.playerAId
  );
  // Swiss decides who D faces in round 2, so the bye can land on a round-1
  // winner or loser — expect exactly one match win on top of round 1.
  const byeWinnerWonR1 = r1Matches.some(
    ({ match }) => match.playerAId === resolvedBye.playerAId
  );
  assert(
    byeWinner!.matchPoints === (byeWinnerWonR1 ? 6 : 3),
    "bye counts as a match win in the standings"
  );
  const dElo = await db
    .select()
    .from(eloChanges)
    .where(eq(eloChanges.playerId, pD.id));
  assert(dElo.length === 1, "dropped player keeps round-1 ELO history");

  // Late arrival: the organizer adds E mid-event; next pairings include E
  // and exclude the dropped D.
  await addPlayerToEventRoster({
    eventId: event.id,
    playerId: pE.id,
    organizerOverride: true,
  });
  await previewNextRoundAction(event.id);
  const pending3 = await getPendingRound(event.id);
  const p3Ids = new Set(
    (await getRoundMatches(pending3!.id)).flatMap(({ match }) =>
      [match.playerAId, match.playerBId].filter(Boolean)
    )
  );
  assert(p3Ids.has(pE.id), "late-added player joins the next pairings");
  assert(!p3Ids.has(pD.id), "dropped player stays out of new pairings");

  // Reinstate D; a re-roll puts all five back in the pool.
  await addPlayerToEventRoster({ eventId: event.id, playerId: pD.id });
  const [dSeat] = await db
    .select()
    .from(eventPlayers)
    .where(
      and(
        eq(eventPlayers.eventId, event.id),
        eq(eventPlayers.playerId, pD.id)
      )
    );
  assert(dSeat.droppedAt === null, "re-adding a dropped player reinstates them");
  await regeneratePendingPairingsAction(event.id);
  const p3bIds = new Set(
    (await getRoundMatches((await getPendingRound(event.id))!.id)).flatMap(
      ({ match }) => [match.playerAId, match.playerBId].filter(Boolean)
    )
  );
  assert(p3bIds.has(pD.id), "reinstated player returns to the pairings");

  // Drop mid-ACTIVE-round: the live match is a forfeit — completed on the
  // spot as a 2-0 win for the opponent, so the round can still close.
  await confirmRoundAction(event.id);
  const round3 = await getCurrentRound(event.id);
  const r3Matches = await getRoundMatches(round3!.id);
  const liveMatch = r3Matches.find(
    ({ match }) => match.playerBId && match.status === "in_progress"
  );
  assert(liveMatch, "round 3 has a live two-player match");
  const victim = liveMatch!.match.playerAId;
  const survivor = liveMatch!.match.playerBId!;
  const liveDrop = await removePlayerFromEventRoster({
    eventId: event.id,
    playerId: victim,
  });
  assert(
    liveDrop.mode === "dropped" && liveDrop.forfeits === 1 && liveDrop.byesGranted === 0,
    "dropping mid-active-round records one forfeit, no bye"
  );
  const [flipped] = await db
    .select()
    .from(matches)
    .where(eq(matches.id, liveMatch!.match.id));
  assert(
    flipped.status === "complete" &&
      flipped.playerAId === victim &&
      flipped.playerBId === survivor &&
      flipped.winnerId === survivor &&
      !flipped.isDraw,
    "live match completes as a win for the opponent, both players kept"
  );
  const flippedGames = await db
    .select()
    .from(games)
    .where(eq(games.matchId, flipped.id));
  assert(
    flippedGames.length === 2 && flippedGames.every((g) => g.winnerId === survivor),
    "the forfeit is scored as a 2-0 sweep"
  );
  const forfeitElo = await db
    .select()
    .from(eloChanges)
    .where(eq(eloChanges.matchId, flipped.id));
  assert(forfeitElo.length === 0, "the forfeit moves no ELO");

  // The round can still close, and the event can still end with everyone
  // (dropped included) placed.
  for (const { match } of r3Matches) {
    if (match.id === flipped.id) continue;
    const [m] = await db.select().from(matches).where(eq(matches.id, match.id));
    if (m.status === "complete" || !m.playerBId) continue;
    await applyGameWinner({ matchId: m.id, winnerId: m.playerAId });
    await applyGameWinner({ matchId: m.id, winnerId: m.playerAId });
  }
  await completeRoundAction(event.id);
  const r3Standings = await getEventStandings(event.id);
  const survivorRow = r3Standings.find((s) => s.playerId === survivor)!;
  const victimRow = r3Standings.find((s) => s.playerId === victim)!;
  assert(
    survivorRow.opponentsFaced.includes(victim) && victimRow.losses >= 1,
    "the forfeit counts as a played win and loss, not a bye"
  );
  await endEventAction(event.id);
  const finalRoster = await getEventRoster(event.id);
  assert(
    finalRoster.length === 5 &&
      finalRoster.every((p) => p.finalStanding !== null),
    "event ends with every player placed, dropped included"
  );
}

/**
 * Team draft: two teams, cross-team round robin, team with more match wins
 * takes the event (game wins break a level score). Drives the format flip,
 * team assignment (auto + explicit), the preview guards, three rounds of
 * play, the team-first standings sort, and a 2v2 that lands on the
 * game-wins tiebreaker.
 */
async function runTeamDraftPass() {
  console.log("\n--- team draft pass ---");
  await cleanup();

  const { event, players: testPlayers } = await setupEvent(6);
  ok(`set up 6-player event ${event.id.slice(0, 8)} for team draft`);
  const byName = new Map(testPlayers.map((p) => [p.displayName, p.id]));
  const pid = (n: number) => byName.get(`${PREFIX}P${n}`)!;

  const teamsForm = (
    assignments: Record<number, "a" | "b" | "">
  ): FormData => {
    const entries: Record<string, string> = { eventId: event.id };
    for (const [n, side] of Object.entries(assignments)) {
      entries[`team:${pid(Number(n))}`] = side;
    }
    return makeFormData(entries);
  };
  const rosterSplit = async () => splitTeams(await getEventRoster(event.id));
  const teamOf = async () => {
    const roster = await getEventRoster(event.id);
    return new Map(roster.map((r) => [r.playerId, r.team]));
  };

  // === 1. flip the format ===
  await updateEventAction(
    makeFormData({
      eventId: event.id,
      name: `${PREFIX}event`,
      format: "team_draft",
      teamAName: "Goblins",
      teamBName: "Elves",
    })
  );
  const flipped = await getEvent(event.id);
  assert(flipped.format === "team_draft", "event format is team_draft");
  assert(
    flipped.teamAName === "Goblins" && flipped.teamBName === "Elves",
    "team names stored"
  );
  assert(flipped.totalRounds === 3, "totalRounds synced to team size (3)");
  let split = await rosterSplit();
  assert(
    split.a.length === 3 && split.b.length === 3 && split.unassigned.length === 0,
    "format flip seeded a balanced 3/3 split"
  );

  // === 2. auto split + explicit assignment ===
  await autoSplitTeamsAction(makeFormData({ eventId: event.id, mode: "random" }));
  split = await rosterSplit();
  assert(
    split.a.length === 3 && split.b.length === 3,
    "random auto-split keeps 3/3"
  );
  await setEventTeamsAction(teamsForm({ 1: "a", 2: "a", 3: "a", 4: "b", 5: "b", 6: "b" }));
  let teams = await teamOf();
  assert(
    [1, 2, 3].every((n) => teams.get(pid(n)) === "a") &&
      [4, 5, 6].every((n) => teams.get(pid(n)) === "b"),
    "explicit assignment: P1-P3 → a, P4-P6 → b"
  );

  // === 3. preview guards ===
  await setEventTeamsAction(teamsForm({ 5: "a" }));
  split = await rosterSplit();
  assert(split.a.length === 4 && split.b.length === 2, "teams lopsided 4/2");
  try {
    await previewNextRoundAction(event.id);
    fail("preview with 4/2 teams should throw");
  } catch (e) {
    assert(
      e instanceof Error && e.message.includes("same size"),
      "preview with unequal teams throws 'same size'"
    );
  }
  await setEventTeamsAction(teamsForm({ 5: "b" }));
  await setEventTeamsAction(teamsForm({ 6: "" }));
  split = await rosterSplit();
  assert(split.unassigned.length === 1, "one seat unassigned");
  try {
    await previewNextRoundAction(event.id);
    fail("preview with an unassigned seat should throw");
  } catch (e) {
    assert(
      e instanceof Error && e.message.includes("unassigned"),
      "preview with an unassigned seat throws 'unassigned'"
    );
  }
  await setEventTeamsAction(teamsForm({ 6: "b" }));
  split = await rosterSplit();
  assert(
    split.a.length === 3 && split.b.length === 3 && split.unassigned.length === 0,
    "teams restored to 3/3"
  );
  assert(
    (await getPendingRound(event.id)) === null,
    "failed previews left no pending round behind"
  );
  teams = await teamOf();

  // === 4. three rounds ===
  const seenPairs = new Set<string>();
  for (let r = 1; r <= 3; r++) {
    await startNextRoundAction(event.id);
    const round = await getCurrentRound(event.id);
    assert(round?.roundNumber === r, `R${r}: started`);
    const ms = await getRoundMatches(round!.id);
    assert(ms.length === 3, `R${r}: exactly 3 matches`);
    assert(ms.every((m) => m.playerB !== null), `R${r}: no byes`);
    assert(
      ms.every(
        ({ playerA, playerB }) =>
          teams.get(playerA.id) === "a" && teams.get(playerB!.id) === "b"
      ),
      `R${r}: every table is team a (side A) vs team b (side B)`
    );
    for (const m of ms) {
      const k = `${m.playerA.id}|${m.playerB!.id}`;
      assert(!seenPairs.has(k), `R${r}: ${m.playerA.displayName} vs ${m.playerB!.displayName} is not a rematch`);
      seenPairs.add(k);
    }
    // Tables 1-2: team a wins 2-0. Table 3: team b wins 2-1.
    const sorted = [...ms].sort((x, y) => x.match.tableNumber - y.match.tableNumber);
    if (r === 1) {
      // Extra-turn counter: a phone ticks it after time; clamped to 0..5 and
      // persisted on the match so the other phone and the TV agree.
      const onClock = sorted[2].match.id;
      assert((await applyTimeTurn({ matchId: onClock, turn: 3 })) === 3, "time turn set to 3");
      const [t3] = await db.select().from(matches).where(eq(matches.id, onClock));
      assert(t3.timeTurn === 3, "time turn persisted on the match");
      assert((await applyTimeTurn({ matchId: onClock, turn: 9 })) === 5, "time turn clamps at 5");
      assert((await applyTimeTurn({ matchId: onClock, turn: -2 })) === 0, "time turn floors at 0");
    }
    for (let i = 0; i < sorted.length; i++) {
      const { match, playerA, playerB } = sorted[i];
      if (i < 2) {
        await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
        await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
      } else {
        await applyGameWinner({ matchId: match.id, winnerId: playerA.id });
        await applyGameWinner({ matchId: match.id, winnerId: playerB!.id });
        await applyGameWinner({ matchId: match.id, winnerId: playerB!.id });
      }
    }
    await completeRoundAction(event.id);
    ok(`R${r}: played and closed`);
  }
  assert(seenPairs.size === 9, "9 distinct cross-team matches over 3 rounds");

  // === 5. final state ===
  const finalEvent = await getEvent(event.id);
  assert(finalEvent.status === "complete", "team draft auto-completed after round 3");
  const rounds1 = await getEventRounds(event.id);
  const r1Matches = await getRoundMatches(rounds1[0].id);
  await applyTimeTurn({ matchId: r1Matches[0].match.id, turn: 2 }).then(
    () => assert(false, "time turn rejected on a finished match"),
    () => ok("time turn rejected on a finished match")
  );
  const standings = await getEventStandings(event.id);
  const bIds = new Set([4, 5, 6].map(pid));
  for (const s of standings.filter((s) => s.team === "a")) {
    assert(
      s.opponentsFaced.length === 3 &&
        s.opponentsFaced.every((id) => bIds.has(id)) &&
        new Set(s.opponentsFaced).size === 3,
      `${s.displayName}: faced every team-b player exactly once`
    );
  }
  const ts = computeTeamStandings(standings);
  assert(ts.a.wins === 6 && ts.b.wins === 3, `team wins a=${ts.a.wins} b=${ts.b.wins}`);
  assert(
    ts.leader === "a" && ts.decidedBy === "match_wins",
    "team a leads on match wins"
  );
  assert(
    standings.slice(0, 3).every((s) => s.team === "a") &&
      standings.slice(3).every((s) => s.team === "b"),
    "standings list the winning team first"
  );
  const placed = await getEventRoster(event.id);
  assert(
    placed
      .filter((p) => p.finalStanding !== null && p.finalStanding <= 3)
      .every((p) => p.team === "a"),
    "final_standing 1..3 are all team a"
  );
  console.log(
    `    Goblins ${ts.a.wins}–${ts.b.wins} Elves  (games ${ts.a.gameWins}–${ts.b.gameWins})`
  );

  // === 6. 2v2 decided on game wins ===
  await cleanup();
  const mini = await setupEvent(4);
  const mByName = new Map(mini.players.map((p) => [p.displayName, p.id]));
  const mpid = (n: number) => mByName.get(`${PREFIX}P${n}`)!;
  await updateEventAction(
    makeFormData({
      eventId: mini.event.id,
      name: `${PREFIX}event`,
      format: "team_draft",
    })
  );
  await setEventTeamsAction(
    makeFormData({
      eventId: mini.event.id,
      [`team:${mpid(1)}`]: "a",
      [`team:${mpid(2)}`]: "a",
      [`team:${mpid(3)}`]: "b",
      [`team:${mpid(4)}`]: "b",
    })
  );
  assert((await getEvent(mini.event.id)).totalRounds === 2, "2v2 → 2 rounds");
  const a1 = mpid(1);
  const a2 = mpid(2);
  // A1 wins every match; A2 loses every match. R1: A1 2-0, A2 1-2.
  // R2: A1 2-1, A2 1-2. Match wins level at 2-2, games 6-5 to team a.
  for (let r = 1; r <= 2; r++) {
    await startNextRoundAction(mini.event.id);
    const round = await getCurrentRound(mini.event.id);
    const ms = await getRoundMatches(round!.id);
    assert(ms.length === 2, `2v2 R${r}: 2 matches`);
    for (const { match, playerA, playerB } of ms) {
      assert(playerA.id === a1 || playerA.id === a2, `2v2 R${r}: side A is team a`);
      const opp = playerB!.id;
      if (playerA.id === a1) {
        if (r === 2) await applyGameWinner({ matchId: match.id, winnerId: opp });
        await applyGameWinner({ matchId: match.id, winnerId: a1 });
        await applyGameWinner({ matchId: match.id, winnerId: a1 });
      } else {
        await applyGameWinner({ matchId: match.id, winnerId: a2 });
        await applyGameWinner({ matchId: match.id, winnerId: opp });
        await applyGameWinner({ matchId: match.id, winnerId: opp });
      }
    }
    await completeRoundAction(mini.event.id);
  }
  assert(
    (await getEvent(mini.event.id)).status === "complete",
    "2v2 auto-completed after round 2"
  );
  const miniStandings = await getEventStandings(mini.event.id);
  const mts = computeTeamStandings(miniStandings);
  assert(mts.a.wins === 2 && mts.b.wins === 2, "2v2: match wins level 2-2");
  assert(
    mts.a.gameWins === 6 && mts.b.gameWins === 5,
    `2v2: game wins a=${mts.a.gameWins} b=${mts.b.gameWins}`
  );
  assert(
    mts.leader === "a" && mts.decidedBy === "game_wins",
    "2v2: team a wins on the game-wins tiebreaker"
  );
  assert(
    miniStandings.slice(0, 2).every((s) => s.team === "a") &&
      miniStandings.slice(2).every((s) => s.team === "b"),
    "2v2: standings list team a first despite level match wins"
  );
  console.log(
    `    Team A ${mts.a.wins}–${mts.b.wins} Team B  (games ${mts.a.gameWins}–${mts.b.gameWins}, decided by game wins)`
  );
}

/**
 * Three-team draft: nine players as three teams of three, three rounds, every
 * table cross-team, one bye a round rotating across the teams, byes left off
 * the team totals, and a 1st/2nd/3rd ranking. Also flips the team count back
 * and forth on a draft event.
 */
async function runThreeTeamDraftPass() {
  console.log("\n--- three-team draft pass ---");
  await cleanup();

  const { event, players: testPlayers } = await setupEvent(9);
  ok(`set up 9-player event ${event.id.slice(0, 8)} for a three-team draft`);
  const byName = new Map(testPlayers.map((p) => [p.displayName, p.id]));
  const pid = (n: number) => byName.get(`${PREFIX}P${n}`)!;
  const rosterSplit = async () => splitTeams(await getEventRoster(event.id));
  const setFormat = (format: string) =>
    updateEventAction(
      makeFormData({
        eventId: event.id,
        name: `${PREFIX}event`,
        format,
        teamAName: "Goblins",
        teamBName: "Elves",
        teamCName: "Dragons",
      })
    );

  // === 1. format flips ===
  await setFormat("three_team_draft");
  let ev = await getEvent(event.id);
  assert(ev.format === "team_draft" && ev.teamCount === 3, "three-team draft stored as team_draft × 3");
  assert(ev.teamCName === "Dragons", "team C name stored");
  assert(ev.totalRounds === 3, "three teams → 3 rounds");
  let split = await rosterSplit();
  assert(
    split.a.length === 3 && split.b.length === 3 && split.c.length === 3,
    "format flip seeded a balanced 3/3/3 split"
  );
  await setFormat("team_draft");
  ev = await getEvent(event.id);
  split = await rosterSplit();
  assert(ev.teamCount === 2 && ev.teamCName === null, "back to two teams clears team C");
  assert(split.c.length === 0 && split.a.length + split.b.length === 9, "two-team flip re-deals onto A and B only");
  assert(ev.totalRounds === 5, "two teams of 5/4 → 5 rounds");
  await setFormat("three_team_draft");
  split = await rosterSplit();
  assert(
    split.a.length === 3 && split.b.length === 3 && split.c.length === 3,
    "three-team flip re-deals 3/3/3"
  );

  // === 2. explicit sides and the size guard ===
  const sideOf = (n: number) => (n <= 3 ? "a" : n <= 6 ? "b" : "c");
  const assign = (overrides: Record<number, string> = {}) => {
    const entries: Record<string, string> = { eventId: event.id };
    for (let n = 1; n <= 9; n++) entries[`team:${pid(n)}`] = overrides[n] ?? sideOf(n);
    return setEventTeamsAction(makeFormData(entries));
  };
  await assign({ 9: "a" });
  try {
    await previewNextRoundAction(event.id);
    fail("preview with 4/3/2 teams should throw");
  } catch (e) {
    assert(
      e instanceof Error && e.message.includes("same size"),
      "preview with uneven three teams throws 'same size'"
    );
  }
  await assign();
  split = await rosterSplit();
  assert(
    [1, 2, 3].every((n) => split.a.some((p) => p.playerId === pid(n))) &&
      [7, 8, 9].every((n) => split.c.some((p) => p.playerId === pid(n))),
    "explicit assignment: P1-P3 → a, P4-P6 → b, P7-P9 → c"
  );
  const teamOf = new Map(
    (await getEventRoster(event.id)).map((r) => [r.playerId, r.team])
  );

  // === 3. three rounds: Dragons win every match, Goblins beat Elves ===
  const seen = new Set<string>();
  const byeTeams: string[] = [];
  const pairCounts = new Map<string, number>();
  for (let r = 1; r <= 3; r++) {
    await startNextRoundAction(event.id);
    const round = await getCurrentRound(event.id);
    const ms = await getRoundMatches(round!.id);
    const real = ms.filter((m) => m.playerB !== null);
    const byes = ms.filter((m) => m.playerB === null);
    assert(real.length === 4 && byes.length === 1, `R${r}: 4 tables and 1 bye`);
    byeTeams.push(teamOf.get(byes[0].playerA.id)!);
    for (const { match, playerA, playerB } of real) {
      const ta = teamOf.get(playerA.id)!;
      const tb = teamOf.get(playerB!.id)!;
      assert(ta < tb, `R${r}: ${playerA.displayName} (${ta}) vs ${playerB!.displayName} (${tb}) is cross-team, earlier team on side A`);
      const k = [playerA.id, playerB!.id].sort().join("|");
      assert(!seen.has(k), `R${r}: ${playerA.displayName} vs ${playerB!.displayName} is not a rematch`);
      seen.add(k);
      pairCounts.set(`${ta}${tb}`, (pairCounts.get(`${ta}${tb}`) ?? 0) + 1);
      const winner = tb === "c" ? playerB!.id : playerA.id;
      await applyGameWinner({ matchId: match.id, winnerId: winner });
      await applyGameWinner({ matchId: match.id, winnerId: winner });
    }
    await completeRoundAction(event.id);
    ok(`R${r}: played and closed (bye: team ${byeTeams[r - 1]})`);
  }
  assert([...byeTeams].sort().join("") === "abc", `byes rotated across all three teams (${byeTeams.join(",")})`);
  assert(
    pairCounts.get("ab") === 4 && pairCounts.get("ac") === 4 && pairCounts.get("bc") === 4,
    `each pair of teams met 4 times (ab ${pairCounts.get("ab")}, ac ${pairCounts.get("ac")}, bc ${pairCounts.get("bc")})`
  );

  // === 4. final ranking ===
  ev = await getEvent(event.id);
  assert(ev.status === "complete", "three-team draft auto-completed after round 3");
  const standings = await getEventStandings(event.id);
  const ts = computeTeamStandings(standings, 3);
  assert(
    ts.a.wins === 4 && ts.b.wins === 0 && ts.c.wins === 8,
    `team wins leave byes out: a=${ts.a.wins} b=${ts.b.wins} c=${ts.c.wins}`
  );
  assert(
    standings.filter((s) => s.team === "b").reduce((n, s) => n + s.wins, 0) === 0,
    "the Elves' bye isn't a win on its player's own line either"
  );
  assert(
    standings.reduce((n, s) => n + s.byes, 0) === 3 &&
      standings.every((s) => s.wins + s.losses + s.draws + s.byes === 3),
    "every player's line is matches played plus byes sat, three rounds each"
  );
  assert(
    ts.order.join("") === "cab" && ts.places.c === 1 && ts.places.a === 2 && ts.places.b === 3,
    "Dragons 1st, Goblins 2nd, Elves 3rd"
  );
  assert(ts.leader === "c" && ts.decidedBy === "match_wins", "Dragons win on match wins");
  assert(
    standings.slice(0, 3).every((s) => s.team === "c") &&
      standings.slice(3, 6).every((s) => s.team === "a") &&
      standings.slice(6).every((s) => s.team === "b"),
    "standings list the teams in finishing order"
  );
  const finalRoster = await getEventRoster(event.id);
  assert(
    finalRoster
      .filter((p) => p.finalStanding !== null && p.finalStanding <= 3)
      .every((p) => p.team === "c"),
    "final_standing 1..3 are all Dragons"
  );
  console.log(
    `    Dragons ${ts.c.wins} · Goblins ${ts.a.wins} · Elves ${ts.b.wins}  (match wins, byes excluded)`
  );
}

async function runBonusGamePass() {
  console.log("\n--- bonus game pass ---");

  const [league] = await db
    .insert(leagues)
    .values({ slug: `${PREFIX}bonus`, name: `${PREFIX}BonusLeague` })
    .returning();
  const [pa, pb, pc] = await db
    .insert(players)
    .values(
      ["BonusA", "BonusB", "BonusC"].map((n) => ({
        leagueId: league.id,
        leagueToken: generateJoinToken(),
        displayName: `${PREFIX}${n}`,
      }))
    )
    .returning();
  const [event] = await db
    .insert(events)
    .values({ leagueId: league.id, name: `${PREFIX}bonus-event` })
    .returning();

  const match = await createBonusGame({
    leagueId: league.id,
    playerAId: pa.id,
    eventId: event.id,
    startingLife: 40,
  });
  assert(
    match.status === "pending" && match.roundId === null,
    "bonus game opens pending with no round"
  );

  const dup = await createBonusGame({ leagueId: league.id, playerAId: pa.id });
  assert(dup.id === match.id, "second create returns the existing open game");

  const open = await listOpenBonusGamesForEvent(event.id);
  assert(
    open.some((g) => g.matchId === match.id),
    "open bonus game shows in the event's join list"
  );

  let selfJoinBlocked = false;
  try {
    await joinBonusGame({ matchId: match.id, playerBId: pa.id });
  } catch {
    selfJoinBlocked = true;
  }
  assert(selfJoinBlocked, "creator can't take the opposing seat");

  const started = await joinBonusGame({ matchId: match.id, playerBId: pb.id });
  assert(
    started.status === "in_progress" && started.playerBId === pb.id,
    "join claims seat B and starts the game"
  );

  let doubleJoinBlocked = false;
  try {
    await joinBonusGame({ matchId: match.id, playerBId: pc.id });
  } catch {
    doubleJoinBlocked = true;
  }
  assert(doubleJoinBlocked, "third wizard can't take a filled seat");

  const [g1] = await db
    .select()
    .from(games)
    .where(eq(games.matchId, match.id));
  assert(
    g1 && g1.playerALife === 40 && g1.playerBLife === 40,
    "game 1 dealt at the chosen starting life"
  );

  const lifeRes = await applyLifeAdjust({
    matchId: match.id,
    side: "a",
    delta: -3,
    gameId: g1.id,
    expectedLife: 40,
  });
  assert(
    lifeRes.ok && lifeRes.life === 37,
    "life taps flow through the shared CAS path"
  );
  // A run of quick taps goes up as one summed delta against the last
  // confirmed total, tagged with the editing side.
  const batched = await applyLifeAdjust({
    matchId: match.id,
    side: "a",
    delta: -7,
    gameId: g1.id,
    expectedLife: 37,
    by: "b",
  });
  assert(
    batched.ok && batched.life === 30,
    "a batched life delta applies in one write"
  );

  // Two wins for A then one for B — a best-of-3 would have completed at
  // A's second win.
  await applyGameWinner({ matchId: match.id, winnerId: pa.id, gameId: g1.id });
  await applyGameWinner({ matchId: match.id, winnerId: pa.id });
  await applyGameWinner({ matchId: match.id, winnerId: pb.id });
  const [midMatch] = await db
    .select()
    .from(matches)
    .where(eq(matches.id, match.id));
  assert(
    midMatch.status === "in_progress",
    "bonus game keeps going past two wins"
  );
  const allGames = await db
    .select()
    .from(games)
    .where(eq(games.matchId, match.id))
    .orderBy(games.gameNumber);
  assert(allGames.length === 4, "every game win deals a fresh game");
  const openGame = allGames[allGames.length - 1];
  assert(
    openGame.winnerId === null &&
      openGame.playerALife === 40 &&
      openGame.playerBLife === 40,
    "fresh game resets both players to starting life"
  );

  // Undo the last game win: the freshly dealt game goes away and the one
  // before it reopens with its life totals.
  const lastWon = allGames[allGames.length - 2];
  let staleUndoBlocked = false;
  try {
    await undoLastGameWin({ matchId: match.id, gameId: lastWon.id });
  } catch {
    staleUndoBlocked = true;
  }
  assert(staleUndoBlocked, "undo refuses a game id that isn't the open game");
  await undoLastGameWin({ matchId: match.id, gameId: openGame.id });
  const afterUndo = await db
    .select()
    .from(games)
    .where(eq(games.matchId, match.id))
    .orderBy(games.gameNumber);
  assert(
    afterUndo.length === allGames.length - 1 &&
      afterUndo[afterUndo.length - 1].id === lastWon.id &&
      afterUndo[afterUndo.length - 1].winnerId === null &&
      afterUndo[afterUndo.length - 1].playerALife === lastWon.playerALife,
    "undo reopens the previous game with its life totals"
  );
  // Put the game win back so the rest of the pass sees the same state.
  await applyGameWinner({ matchId: match.id, winnerId: lastWon.winnerId! });

  let outsiderBlocked = false;
  try {
    await applyGameWinner({ matchId: match.id, winnerId: pc.id });
  } catch {
    outsiderBlocked = true;
  }
  assert(outsiderBlocked, "an outsider can't be reported as game winner");

  const eloRows = await db
    .select()
    .from(eloChanges)
    .where(eq(eloChanges.matchId, match.id));
  assert(eloRows.length === 0, "bonus games never write ELO changes");
  const [paAfter] = await db.select().from(players).where(eq(players.id, pa.id));
  assert(paAfter.currentElo === pa.currentElo, "player ELO untouched");

  const hist = await getEventMatchHistory(event.id);
  assert(
    Object.keys(hist).length === 0,
    "bonus games invisible to tournament match history"
  );

  await endBonusGame({ matchId: match.id });
  const [ended] = await db
    .select()
    .from(matches)
    .where(eq(matches.id, match.id));
  assert(
    ended.status === "complete" && ended.winnerId === null,
    "End Bonus Game completes with no winner"
  );
  await endBonusGame({ matchId: match.id });
  ok("ending twice is a no-op");

  const next = await startAnotherBonusGame({ matchId: match.id });
  assert(
    next.id !== match.id &&
      next.status === "in_progress" &&
      next.playerAId === pa.id &&
      next.playerBId === pb.id,
    "Bonus Game button deals a fresh match for the same pair"
  );
  const nextDup = await startAnotherBonusGame({ matchId: match.id });
  assert(
    nextDup.id === next.id,
    "double-tapped Bonus Game button reuses the fresh match"
  );
  await endBonusGame({ matchId: next.id });

  // Direct challenge — the initiator picks the opponent, no QR handshake.
  let selfPairBlocked = false;
  try {
    await createBonusGame({
      leagueId: league.id,
      playerAId: pa.id,
      playerBId: pa.id,
    });
  } catch {
    selfPairBlocked = true;
  }
  assert(selfPairBlocked, "can't challenge yourself to a bonus game");

  const paired = await createBonusGame({
    leagueId: league.id,
    playerAId: pa.id,
    playerBId: pc.id,
    eventId: event.id,
    startingLife: 20,
  });
  assert(
    paired.status === "in_progress" && paired.playerBId === pc.id,
    "direct challenge seats the opponent (not on the event roster) and starts immediately"
  );
  const [pairedG1] = await db
    .select()
    .from(games)
    .where(eq(games.matchId, paired.id));
  assert(
    pairedG1 && pairedG1.playerALife === 20 && pairedG1.playerBLife === 20,
    "direct challenge deals game 1 at the chosen starting life"
  );

  let busyOpponentBlocked = false;
  try {
    await createBonusGame({
      leagueId: league.id,
      playerAId: pb.id,
      playerBId: pc.id,
    });
  } catch {
    busyOpponentBlocked = true;
  }
  assert(
    busyOpponentBlocked,
    "can't challenge a wizard already in a bonus game"
  );

  const pairedDup = await createBonusGame({
    leagueId: league.id,
    playerAId: pa.id,
    playerBId: pb.id,
  });
  assert(
    pairedDup.id === paired.id,
    "challenger with an open game is returned to it"
  );

  const picksWhileBusy = await loadBonusOpponents({
    leagueId: league.id,
    me: pb.id,
    eventId: event.id,
  });
  assert(
    !picksWhileBusy.some((o) => o.playerId === pb.id) &&
      picksWhileBusy.every((o) => o.status === "bonus_game" && o.tier === 4),
    "opponent picker lists the other two as busy and off the top tiers while their game runs"
  );

  await endBonusGame({ matchId: paired.id });

  const picksAfter = await loadBonusOpponents({
    leagueId: league.id,
    me: pb.id,
    eventId: event.id,
  });
  assert(
    picksAfter.map((o) => [o.playerId, o.tier, o.status]).join() ===
      [
        [pa.id, 3, "free"],
        [pc.id, 3, "free"],
      ].join(),
    "opponent picker ranks recent bonus-game partners free and by name once the game ends"
  );

  const overnight = await createBonusGame({
    leagueId: league.id,
    playerAId: pa.id,
    playerBId: pc.id,
  });
  await db
    .update(games)
    .set({ playerALife: 9, playerBLife: 10 })
    .where(eq(games.matchId, overnight.id));
  await db
    .update(matches)
    .set({ createdAt: new Date(Date.now() - 13 * 60 * 60 * 1000) })
    .where(eq(matches.id, overnight.id));
  assert(
    (await findActiveBonusGameForPlayer(league.id, pc.id)) === null,
    "a bonus game left overnight stops counting as active"
  );
  const unfinishedForC = await listUnfinishedBonusGamesForPlayer(
    league.id,
    pc.id
  );
  assert(
    unfinishedForC.length === 1 &&
      unfinishedForC[0].matchId === overnight.id &&
      unfinishedForC[0].opponentName === pa.displayName &&
      unfinishedForC[0].gameNumber === 1 &&
      unfinishedForC[0].myLife === 10 &&
      unfinishedForC[0].theirLife === 9,
    "an overnight bonus game is offered back with life totals from the player's side"
  );
  await endBonusGame({ matchId: overnight.id });
  assert(
    (await listUnfinishedBonusGamesForPlayer(league.id, pa.id)).length === 0,
    "ending an unfinished bonus game takes it off the list"
  );
}

async function checkRoutes(
  eventId: string,
  authz: { leagueId: string; organizerToken: string; joinToken: string },
  sched?: { leagueSlug: string; pollId: string },
  nights?: { leagueSlug: string; nightId: string }
) {
  // Probe the server first; skip silently if it isn't running OR if something
  // unrelated is on the port. Look for "MTG Dash" in the response so a
  // foreign dev server on the same port doesn't produce false 404s.
  try {
    const res = await fetch(`http://localhost:${VERIFY_PORT}/`, {
      cache: "no-store",
    });
    if (!res.ok) {
      console.log(
        `  · http checks skipped (server returned ${res.status} on /)`
      );
      return;
    }
    const body = await res.text();
    if (!body.includes("MTG Dash")) {
      console.log(
        `  · http checks skipped (something else is on :${VERIFY_PORT}; not our app)`
      );
      return;
    }
  } catch {
    console.log(
      `  · http checks skipped (no server on :${VERIFY_PORT}; start one with npm run dev)`
    );
    return;
  }

  const leagueSlug = `${PREFIX}league`;
  // The organizer cookie the /leagues/[slug]/manage/[token] link would set —
  // sending it directly exercises the token branch of the authz layer over
  // real HTTP (the in-process action calls above bypass it by design).
  const orgCookie = `mtg_org_${authz.leagueId}=${authz.organizerToken}`;
  const checks: {
    path: string;
    mustInclude?: string[];
    mustExclude?: string[];
    cookie?: string;
  }[] = [
    { path: "/", mustInclude: ["MTG"] },
    {
      path: `/leagues/${leagueSlug}`,
      mustInclude: [`${PREFIX}League`, `${PREFIX}P1`],
    },
    {
      path: `/leagues/${leagueSlug}/claim`,
      mustInclude: ["Create wizard", `${PREFIX}P1`],
    },
    // Organizer surfaces: locked without credentials (and leaking no join
    // tokens), unlocked by the organizer-token cookie.
    {
      path: `/leagues/${leagueSlug}/events/new`,
      mustInclude: ["Organizer access required"],
      mustExclude: ["Event name"],
    },
    {
      path: `/leagues/${leagueSlug}/events/new`,
      cookie: orgCookie,
      mustInclude: ["Event name", "Players"],
    },
    {
      path: `/leagues/${leagueSlug}/settings`,
      mustInclude: ["Organizer access required"],
      mustExclude: [authz.organizerToken],
    },
    {
      path: `/leagues/${leagueSlug}/settings`,
      cookie: orgCookie,
      mustInclude: ["Organizer link", "Manager invite link"],
    },
    {
      path: `/events/${eventId}/manage`,
      mustInclude: ["Organizer access required"],
      mustExclude: [authz.joinToken, "Standings"],
    },
    {
      path: `/events/${eventId}/manage`,
      cookie: orgCookie,
      mustInclude: [`${PREFIX}P1`, "Standings"],
    },
    {
      path: `/events/${eventId}/broadcast`,
      mustInclude: [`${PREFIX}event`],
    },
    {
      path: `/events/${eventId}/claim`,
      mustInclude: [`${PREFIX}P1`, `${PREFIX}event`],
    },
    // Cookieless /play must land on the claim page, not a dead end.
    {
      path: `/events/${eventId}/play`,
      mustInclude: ["Tap your wizard to claim your seat"],
    },
    // A bad join token must redirect to the claim page with the notice.
    {
      path: `/events/${eventId}/join/bogus-token`,
      mustInclude: ["claim your seat below instead"],
    },
  ];

  if (sched) {
    checks.push(
      {
        path: `/leagues/${sched.leagueSlug}/schedule`,
        mustInclude: [`${PREFIX}poll`, "Propose dates"],
      },
      {
        path: `/leagues/${sched.leagueSlug}/schedule/new`,
        mustInclude: ["Propose draft nights"],
      },
      // The pass finalizes the poll, so the winner banner must render.
      {
        path: `/leagues/${sched.leagueSlug}/schedule/${sched.pollId}`,
        mustInclude: [`${PREFIX}poll`, "Draft night is set"],
      }
    );
  }

  if (nights) {
    checks.push(
      {
        path: `/leagues/${nights.leagueSlug}/schedule`,
        mustInclude: ["The calendar", "Date polls"],
      },
      {
        path: `/leagues/${nights.leagueSlug}/schedule/nights/new`,
        mustInclude: ["Open dates on the calendar"],
      },
      {
        path: `/leagues/${nights.leagueSlug}/schedule/nights/${nights.nightId}`,
        mustInclude: ["Tales of Middle-earth", `${PREFIX}N1`],
      },
      // No body match — a 200 means the ImageResponse actually rendered.
      // A throw in here is invisible until someone shares the link.
      { path: `/leagues/${nights.leagueSlug}/schedule/opengraph-image` },
      { path: `/leagues/${nights.leagueSlug}/schedule/twitter-image` }
    );
  }

  for (const c of checks) {
    const label = `GET ${c.path}${c.cookie ? " (organizer cookie)" : ""}`;
    try {
      const res = await fetch(`http://localhost:${VERIFY_PORT}${c.path}`, {
        cache: "no-store",
        headers: c.cookie ? { cookie: c.cookie } : undefined,
      });
      if (res.status !== 200) {
        fail(`${label} → ${res.status}`);
        continue;
      }
      if (c.mustInclude || c.mustExclude) {
        const body = await res.text();
        const missing = (c.mustInclude ?? []).filter((m) => !body.includes(m));
        if (missing.length > 0) {
          fail(`${label} missing: ${missing.join(", ")}`);
          continue;
        }
        const leaked = (c.mustExclude ?? []).filter((m) => body.includes(m));
        if (leaked.length > 0) {
          fail(`${label} leaked: ${leaked.join(", ")}`);
          continue;
        }
      }
      ok(`${label} → 200`);
    } catch (e) {
      fail(`${label} threw`, e);
    }
  }
}

/**
 * Walk-up self-join (addPlayerToEventRoster): a league player can grab a seat
 * in a draft event, re-joining is idempotent, and both the started-event and
 * wrong-league cases are rejected. Self-contained in its own `_verify_walkup`
 * league so it can't disturb the Swiss math of the main 8-player event.
 */
async function runWalkUpSelfJoinTest() {
  const [league] = await db
    .insert(leagues)
    .values({ slug: `${PREFIX}walkup`, name: `${PREFIX}WalkupLeague` })
    .returning();
  const [w1, w2, w3, w4] = await db
    .insert(players)
    .values(
      ["W1", "W2", "W3", "W4"].map((n) => ({
        leagueId: league.id,
        leagueToken: generateJoinToken(),
        displayName: `${PREFIX}${n}`,
      }))
    )
    .returning();
  const [event] = await db
    .insert(events)
    .values({
      leagueId: league.id,
      name: `${PREFIX}walkup_event`,
      totalRounds: 1,
      startingLife: 20,
    })
    .returning();
  await db.insert(eventPlayers).values(
    [w1, w2].map((p, i) => ({
      eventId: event.id,
      playerId: p.id,
      seed: i + 1,
      startingElo: p.currentElo,
      joinToken: generateJoinToken(),
    }))
  );

  const joined = await addPlayerToEventRoster({
    eventId: event.id,
    playerId: w3.id,
  });
  assert(!joined.alreadyJoined, "walk-up joins a draft event");
  const roster = await getEventRoster(event.id);
  assert(
    roster.length === 3 && roster.some((r) => r.playerId === w3.id),
    "roster includes the walk-up"
  );
  const [seat] = await db
    .select()
    .from(eventPlayers)
    .where(
      and(eq(eventPlayers.eventId, event.id), eq(eventPlayers.playerId, w3.id))
    );
  assert(seat.seed === 3, "walk-up gets the next seed");

  const rejoined = await addPlayerToEventRoster({
    eventId: event.id,
    playerId: w3.id,
  });
  assert(
    rejoined.alreadyJoined && rejoined.joinToken === joined.joinToken,
    "re-join is idempotent and returns the same seat"
  );

  await startNextRoundAction(event.id);
  let threwStarted = false;
  try {
    await addPlayerToEventRoster({ eventId: event.id, playerId: w4.id });
  } catch {
    threwStarted = true;
  }
  assert(threwStarted, "join rejected once the event has started");

  const [otherLeague] = await db
    .insert(leagues)
    .values({ slug: `${PREFIX}walkup2`, name: `${PREFIX}Walkup2` })
    .returning();
  const [stranger] = await db
    .insert(players)
    .values({
      leagueId: otherLeague.id,
      leagueToken: generateJoinToken(),
      displayName: `${PREFIX}Stranger`,
    })
    .returning();
  let threwLeague = false;
  try {
    await addPlayerToEventRoster({
      eventId: event.id,
      playerId: stranger.id,
    });
  } catch {
    threwLeague = true;
  }
  assert(threwLeague, "join rejected for a player from another league");
}

/**
 * Doodle-style date polls: create (with validation + date dedupe), vote,
 * re-vote (upsert), finalize, and the closed/foreign-player guards.
 * Self-contained in its own `_verify_sched` league. Returns the poll
 * coordinates so checkRoutes can probe the schedule pages.
 */
async function runSchedulingPollPass(): Promise<{
  leagueSlug: string;
  pollId: string;
}> {
  const [league] = await db
    .insert(leagues)
    .values({ slug: `${PREFIX}sched`, name: `${PREFIX}SchedLeague` })
    .returning();
  const [s1, s2, s3] = await db
    .insert(players)
    .values(
      ["S1", "S2", "S3"].map((n) => ({
        leagueId: league.id,
        leagueToken: generateJoinToken(),
        displayName: `${PREFIX}${n}`,
      }))
    )
    .returning();

  try {
    await createDatePollAction(
      makeFormData({
        leagueId: league.id,
        playerId: s1.id,
        title: `${PREFIX}poll`,
        optionDate: "2026-07-17T19:00",
      })
    );
    fail("poll with a single date should throw");
  } catch (e) {
    if (isNextRedirect(e)) fail("poll with a single date should throw");
    else ok("rejects a poll with fewer than 2 dates");
  }

  try {
    await createDatePollAction(
      makeFormData({
        leagueId: league.id,
        playerId: crypto.randomUUID(),
        title: `${PREFIX}poll`,
        optionDate: ["2026-07-17T19:00", "2026-07-18T19:00"],
      })
    );
    fail("poll from a non-league player should throw");
  } catch (e) {
    if (isNextRedirect(e)) fail("poll from a non-league player should throw");
    else ok("rejects a poll creator outside the league");
  }

  await registerVerifyDevice("poll-author", [s1.id]);
  await registerVerifyDevice("poll-voter", [s2.id], "android");

  try {
    await createDatePollAction(
      makeFormData({
        leagueId: league.id,
        playerId: s1.id,
        title: `${PREFIX}poll`,
        optionDate: [
          "2026-07-17T19:00",
          "2026-07-18T19:00",
          "2026-07-18T19:00", // duplicate — must collapse
          "2026-07-24T19:00",
        ],
      })
    );
    fail("createDatePollAction should redirect on success");
  } catch (e) {
    if (isNextRedirect(e)) ok("poll created (redirects to the poll page)");
    else throw e;
  }

  const [poll] = await db
    .select()
    .from(datePolls)
    .where(eq(datePolls.leagueId, league.id));
  assert(poll && poll.status === "open", "poll row exists and is open");

  const voterPushes = await pushLogFor(s2.id, "date_poll");
  assert(
    voterPushes.length === 1 && voterPushes[0].collapseId === `poll-${poll.id}`,
    "a new poll pushes to a league-mate's phone"
  );
  assert(
    (await pushLogFor(s1.id, "date_poll")).length === 0,
    "the poll's author is not pushed about their own poll"
  );
  let options = await getPollDetail(poll.id);
  assert(options.length === 3, "duplicate candidate date collapsed (3 options)");
  const [o1, o2, o3] = options;

  await castPollVotesAction(
    makeFormData({
      pollId: poll.id,
      playerId: s1.id,
      [`response_${o1.id}`]: "yes",
      [`response_${o2.id}`]: "if_need_be",
      [`response_${o3.id}`]: "no",
    })
  );
  await castPollVotesAction(
    makeFormData({
      pollId: poll.id,
      playerId: s2.id,
      [`response_${o1.id}`]: "yes",
    })
  );
  await castPollVotesAction(
    makeFormData({
      pollId: poll.id,
      playerId: s3.id,
      [`response_${o1.id}`]: "no",
      [`response_${o2.id}`]: "yes",
    })
  );

  options = await getPollDetail(poll.id);
  const votesFor = (id: string) =>
    options.find((o) => o.id === id)!.votes;
  assert(votesFor(o1.id).length === 3, "option 1 has 3 votes");
  assert(
    votesFor(o1.id).filter((v) => v.response === "yes").length === 2,
    "option 1 tallies 2 yes"
  );
  const leading = pickLeadingOptionId(
    options.map((o) => ({
      id: o.id,
      startsAt: o.startsAt,
      responses: o.votes.map((v) => v.response),
    }))
  );
  assert(leading === o1.id, "option 1 leads (2 yes > 1 yes + 1 if-need-be)");

  // Re-vote: s2 flips option 1 to "no" — upsert must overwrite, not duplicate.
  await castPollVotesAction(
    makeFormData({
      pollId: poll.id,
      playerId: s2.id,
      [`response_${o1.id}`]: "no",
    })
  );
  options = await getPollDetail(poll.id);
  assert(votesFor(o1.id).length === 3, "re-vote did not add a duplicate row");
  assert(
    votesFor(o1.id).find((v) => v.playerId === s2.id)?.response === "no",
    "re-vote overwrote the response"
  );
  const newLeading = pickLeadingOptionId(
    options.map((o) => ({
      id: o.id,
      startsAt: o.startsAt,
      responses: o.votes.map((v) => v.response),
    }))
  );
  assert(newLeading === o2.id, "lead moves to option 2 after the flip");

  try {
    await castPollVotesAction(
      makeFormData({ pollId: poll.id, playerId: s1.id })
    );
    fail("vote with no responses should throw");
  } catch {
    ok("rejects a vote with no responses");
  }

  try {
    await castPollVotesAction(
      makeFormData({
        pollId: poll.id,
        playerId: crypto.randomUUID(),
        [`response_${o1.id}`]: "yes",
      })
    );
    fail("vote from a non-league player should throw");
  } catch {
    ok("rejects a voter outside the league");
  }

  try {
    await finalizeDatePollAction(
      makeFormData({
        pollId: poll.id,
        playerId: s1.id,
        optionId: crypto.randomUUID(),
      })
    );
    fail("finalizing a foreign option should throw");
  } catch {
    ok("rejects finalizing an option not in the poll");
  }

  await finalizeDatePollAction(
    makeFormData({ pollId: poll.id, playerId: s1.id, optionId: o2.id })
  );
  const finalized = await getDatePoll(poll.id);
  assert(finalized?.status === "finalized", "poll marked finalized");
  assert(
    finalized?.finalizedOptionId === o2.id,
    "winning option recorded"
  );

  try {
    await castPollVotesAction(
      makeFormData({
        pollId: poll.id,
        playerId: s1.id,
        [`response_${o1.id}`]: "yes",
      })
    );
    fail("voting on a finalized poll should throw");
  } catch {
    ok("rejects votes once the poll is finalized");
  }

  // Promote the finalized poll into a real event. Winning option o2 has s1
  // (if-need-be) and s3 (yes); s2 never voted on it, so the roster is 2.
  try {
    await promoteDatePollAction(
      makeFormData({ pollId: poll.id, name: `${PREFIX}PromotedEvent` })
    );
    fail("promoteDatePollAction should redirect on success");
  } catch (e) {
    if (isNextRedirect(e)) ok("promote redirects to the new event");
    else throw e;
  }
  const promoted = await getEventBySourcePoll(poll.id);
  assert(promoted, "promoted event exists and links back to the poll");
  assert(
    promoted!.name === `${PREFIX}PromotedEvent`,
    "promoted event takes the provided name"
  );
  const winningOption = options.find((o) => o.id === o2.id)!;
  assert(
    promoted!.scheduledAt?.getTime() ===
      new Date(winningOption.startsAt).getTime(),
    "promoted event scheduledAt matches the winning date"
  );
  const promotedRoster = await getEventRoster(promoted!.id);
  const promotedIds = new Set(promotedRoster.map((r) => r.playerId));
  assert(
    promotedRoster.length === 2 &&
      promotedIds.has(s1.id) &&
      promotedIds.has(s3.id),
    "roster pre-seeded from yes/if-need-be voters on the winning date"
  );

  try {
    await promoteDatePollAction(makeFormData({ pollId: poll.id }));
    fail("re-promote should redirect to the existing event");
  } catch (e) {
    if (isNextRedirect(e)) ok("re-promoting redirects instead of duplicating");
    else throw e;
  }
  const eventsFromPoll = await db
    .select()
    .from(events)
    .where(eq(events.sourcePollId, poll.id));
  assert(eventsFromPoll.length === 1, "re-promote created no duplicate event");

  // Rename + metadata edit.
  await updateEventAction(
    makeFormData({
      eventId: promoted!.id,
      name: `${PREFIX}Thonglord of the Rings`,
      setName: "Tales of Middle-earth",
    })
  );
  const renamed = await getEvent(promoted!.id);
  assert(
    renamed?.name === `${PREFIX}Thonglord of the Rings`,
    "updateEventAction renames the event"
  );
  assert(
    renamed?.setName === "Tales of Middle-earth",
    "updateEventAction records the drafted set"
  );

  // Portrait catalog: apply a cataloged set without needing FLUX.
  const [catalogRow] = await db
    .insert(playerPortraits)
    .values({
      playerId: s1.id,
      archetype: "druid",
      avatarUrl: "https://blob.test/fresh.jpg",
      avatarWoundedUrl: "https://blob.test/wounded.jpg",
      avatarCriticalUrl: "https://blob.test/critical.jpg",
      avatarVictoryUrl: "https://blob.test/victory.jpg",
      avatarDefeatUrl: "https://blob.test/defeat.jpg",
      selfieUrl: "https://blob.test/selfie.jpg",
    })
    .returning();
  await applyPortraitToPlayer(s1.id, catalogRow.id);
  const [s1After] = await db
    .select()
    .from(players)
    .where(eq(players.id, s1.id));
  assert(
    s1After.avatarUrl === "https://blob.test/fresh.jpg" &&
      s1After.avatarDefeatUrl === "https://blob.test/defeat.jpg" &&
      s1After.wizardArchetype === "druid",
    "applyPortraitToPlayer re-applies all tiers + archetype"
  );
  try {
    await applyPortraitToPlayer(s2.id, catalogRow.id);
    fail("applying another player's portrait should throw");
  } catch {
    ok("rejects applying a portrait owned by another player");
  }

  // Wardrobe delete: the active set is protected, cross-player ids miss,
  // and a non-active row actually goes away. (catalogRow is s1's ACTIVE set
  // right now — applied just above.)
  try {
    await deletePortraitForPlayer(s1.id, catalogRow.id);
    fail("deleting the active portrait should throw");
  } catch {
    ok("refuses to delete the active portrait set");
  }
  const [spareRow] = await db
    .insert(playerPortraits)
    .values({
      playerId: s1.id,
      archetype: "illusionist",
      avatarUrl: "https://blob.test/spare-fresh.jpg",
    })
    .returning();
  try {
    await deletePortraitForPlayer(s2.id, spareRow.id);
    fail("deleting another player's portrait should throw");
  } catch {
    ok("rejects deleting a portrait owned by another player");
  }
  await deletePortraitForPlayer(s1.id, spareRow.id);
  const remaining = await db
    .select()
    .from(playerPortraits)
    .where(eq(playerPortraits.id, spareRow.id));
  assert(remaining.length === 0, "deletePortraitForPlayer removes the row");

  // Snapshot-before-regen: a current avatar set not yet in the catalog gets
  // preserved exactly once (dedupe by avatarUrl), so a regen can't be the
  // last time anyone sees the old wizard.
  await db
    .update(players)
    .set({
      avatarUrl: "https://blob.test/legacy-fresh.jpg",
      avatarWoundedUrl: "https://blob.test/legacy-wounded.jpg",
      wizardArchetype: "necromancer",
    })
    .where(eq(players.id, s1.id));
  const [s1Legacy] = await db
    .select()
    .from(players)
    .where(eq(players.id, s1.id));
  await snapshotCurrentPortrait(s1Legacy);
  await snapshotCurrentPortrait(s1Legacy);
  const snapshots = await db
    .select()
    .from(playerPortraits)
    .where(eq(playerPortraits.avatarUrl, "https://blob.test/legacy-fresh.jpg"));
  assert(
    snapshots.length === 1 &&
      snapshots[0].playerId === s1.id &&
      snapshots[0].archetype === "necromancer" &&
      snapshots[0].avatarWoundedUrl === "https://blob.test/legacy-wounded.jpg",
    "snapshotCurrentPortrait catalogs the outgoing set exactly once"
  );

  // Thin-poll fallback: promoting a winning date with <2 non-no voters seeds
  // the whole league instead of blocking the night.
  let thinPollId = "";
  try {
    await createDatePollAction(
      makeFormData({
        leagueId: league.id,
        playerId: s1.id,
        title: `${PREFIX}thin poll`,
        optionDate: ["2026-09-04T19:00", "2026-09-11T19:00"],
      })
    );
  } catch (e) {
    if (!isNextRedirect(e)) throw e;
  }
  const [thinPoll] = await db
    .select()
    .from(datePolls)
    .where(eq(datePolls.title, `${PREFIX}thin poll`));
  thinPollId = thinPoll.id;
  const thinOptions = await getPollDetail(thinPollId);
  try {
    await promoteDatePollAction(
      makeFormData({ pollId: thinPollId, optionId: thinOptions[0].id })
    );
    fail("thin-poll promote should redirect");
  } catch (e) {
    if (isNextRedirect(e)) ok("thin-poll promote redirects");
    else throw e;
  }
  const thinEvent = await getEventBySourcePoll(thinPollId);
  const thinPollAfter = await getDatePoll(thinPollId);
  assert(
    thinPollAfter?.status === "finalized" &&
      thinPollAfter?.finalizedOptionId === thinOptions[0].id,
    "promoting an open poll finalizes it on the chosen date"
  );
  const thinRoster = thinEvent ? await getEventRoster(thinEvent.id) : [];
  assert(
    thinRoster.length === 3,
    "zero-voter promote falls back to seeding the whole league"
  );

  // Date integrity: promoting a FINALIZED poll must ignore a client-supplied
  // optionId (stale "Pick & create event" button) and use the locked date.
  try {
    await createDatePollAction(
      makeFormData({
        leagueId: league.id,
        playerId: s1.id,
        title: `${PREFIX}locked poll`,
        optionDate: ["2026-10-02T19:00", "2026-10-09T19:00"],
      })
    );
  } catch (e) {
    if (!isNextRedirect(e)) throw e;
  }
  const [lockedPoll] = await db
    .select()
    .from(datePolls)
    .where(eq(datePolls.title, `${PREFIX}locked poll`));
  const lockedOptions = await getPollDetail(lockedPoll.id);
  await finalizeDatePollAction(
    makeFormData({
      pollId: lockedPoll.id,
      playerId: s1.id,
      optionId: lockedOptions[0].id,
    })
  );
  try {
    await promoteDatePollAction(
      makeFormData({ pollId: lockedPoll.id, optionId: lockedOptions[1].id })
    );
    fail("locked-poll promote should redirect");
  } catch (e) {
    if (!isNextRedirect(e)) throw e;
  }
  const lockedEvent = await getEventBySourcePoll(lockedPoll.id);
  assert(
    lockedEvent?.scheduledAt?.getTime() ===
      new Date(lockedOptions[0].startsAt).getTime(),
    "promote of a finalized poll ignores a stale client optionId"
  );

  // Sweeper self-healing: a stale wizardJobStartedAt must clear even when
  // avatarUrl is non-null (a wardrobe apply raced a doomed job).
  await db
    .update(players)
    .set({
      wizardJobStartedAt: new Date(Date.now() - 10 * 60_000),
      avatarUrl: "https://blob.test/raced.jpg",
    })
    .where(eq(players.id, s2.id));
  await sweepStaleWizardJobs();
  const [s2Swept] = await db
    .select()
    .from(players)
    .where(eq(players.id, s2.id));
  assert(
    s2Swept.wizardJobStartedAt === null,
    "stale job flag clears even with a non-null avatarUrl"
  );

  return { leagueSlug: league.slug, pollId: poll.id };
}

/**
 * The standing calendar: open a recurring run of dates, RSVP (and change your
 * mind), fill in the plan, then promote a night into a real event. Runs in
 * its own `_verify_nights` league.
 */
async function runGameNightPass(): Promise<{
  leagueSlug: string;
  nightId: string;
}> {
  const [league] = await db
    .insert(leagues)
    .values({ slug: `${PREFIX}nights`, name: `${PREFIX}NightsLeague` })
    .returning();
  const [n1p, n2p, n3p, n4p] = await db
    .insert(players)
    .values(
      ["N1", "N2", "N3", "N4"].map((n) => ({
        leagueId: league.id,
        leagueToken: generateJoinToken(),
        displayName: `${PREFIX}${n}`,
      }))
    )
    .returning();

  // Every other Monday from 2027-08-30, three nights.
  const series = generateDateSeries({
    start: "2027-08-30T19:00",
    intervalWeeks: 2,
    count: 3,
  });
  assert(
    series.length === 3 && series[2] === "2027-09-27T19:00",
    "recurrence expands to every-other-Monday dates"
  );

  try {
    await createGameNightsAction(
      makeFormData({ leagueId: league.id, nightDate: [] })
    );
    fail("opening zero dates should throw");
  } catch (e) {
    if (isNextRedirect(e)) fail("opening zero dates should throw");
    else ok("rejects opening a calendar with no dates");
  }

  try {
    await createGameNightsAction(
      makeFormData({ leagueId: league.id, nightDate: ["not-a-date"] })
    );
    fail("an unparseable date should throw");
  } catch (e) {
    if (isNextRedirect(e)) fail("an unparseable date should throw");
    else ok("rejects an unparseable date");
  }

  await registerVerifyDevice("nights", [n1p.id]);

  try {
    await createGameNightsAction(
      makeFormData({ leagueId: league.id, nightDate: series })
    );
    fail("createGameNightsAction should redirect on success");
  } catch (e) {
    if (isNextRedirect(e)) ok("calendar opened (redirects to the schedule)");
    else throw e;
  }

  // With real gateways in .env.local the first batch's send comes back as a
  // bad token and deletes the phone (push_log keeps the player id), so the
  // second batch needs a second phone to have anyone to notify.
  await registerVerifyDevice("nights-2", [n1p.id]);

  // Re-running an overlapping series must not duplicate existing dates.
  try {
    await createGameNightsAction(
      makeFormData({
        leagueId: league.id,
        nightDate: [series[2], "2027-10-11T19:00", "2027-10-11T19:00"],
      })
    );
  } catch (e) {
    if (!isNextRedirect(e)) throw e;
  }
  const allNights = await db
    .select()
    .from(gameNights)
    .where(eq(gameNights.leagueId, league.id))
    .orderBy(asc(gameNights.startsAt));
  assert(
    allNights.length === 4,
    "re-opening an overlapping run adds only the new date (4 nights)"
  );
  const nightPushes = await pushLogFor(n1p.id, "game_nights");
  assert(
    nightPushes.length === 2,
    "each batch with a genuinely new date pushes once (2 batches → 2 log rows)"
  );

  const night = allNights[0];
  const spare = allNights[3];

  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n1p.id, response: "yes" })
  );
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n2p.id, response: "yes" })
  );
  await rsvpGameNightAction(
    makeFormData({
      nightId: night.id,
      playerId: n3p.id,
      response: "if_need_be",
    })
  );
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n4p.id, response: "no" })
  );

  let detail = await getNightDetail(night.id);
  assert(detail!.rsvps.length === 4, "all four RSVPs recorded");
  assert(
    detail!.rsvps.filter((r) => r.response === "yes").length === 2,
    "two yes RSVPs tallied"
  );

  // Plans change: n2 flips to no. Upsert must overwrite, not duplicate.
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n2p.id, response: "no" })
  );
  detail = await getNightDetail(night.id);
  assert(detail!.rsvps.length === 4, "re-RSVP did not add a duplicate row");
  assert(
    detail!.rsvps.find((r) => r.playerId === n2p.id)?.response === "no",
    "re-RSVP overwrote the response"
  );

  // Taking an answer back entirely — the escape hatch for answering on the
  // wrong phone or as the wrong wizard.
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n2p.id, response: "clear" })
  );
  detail = await getNightDetail(night.id);
  assert(detail!.rsvps.length === 3, "clearing removes the RSVP row");
  assert(
    !detail!.rsvps.some((r) => r.playerId === n2p.id),
    "the cleared player is back on the un-answered list"
  );

  // Clearing twice is a no-op, not an error — a double-tap must not 500.
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n2p.id, response: "clear" })
  );
  ok("clearing an RSVP that isn't there is a no-op");

  // And you can answer again afterwards.
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n2p.id, response: "yes" })
  );
  detail = await getNightDetail(night.id);
  assert(
    detail!.rsvps.find((r) => r.playerId === n2p.id)?.response === "yes",
    "answering again after a clear works"
  );
  await rsvpGameNightAction(
    makeFormData({ nightId: night.id, playerId: n2p.id, response: "no" })
  );

  try {
    await rsvpGameNightAction(
      makeFormData({
        nightId: night.id,
        playerId: crypto.randomUUID(),
        response: "yes",
      })
    );
    fail("an RSVP from outside the league should throw");
  } catch {
    ok("rejects an RSVP from a player outside the league");
  }

  try {
    await rsvpGameNightAction(
      makeFormData({ nightId: night.id, playerId: n1p.id, response: "maybe" })
    );
    fail("an unknown RSVP value should throw");
  } catch {
    ok("rejects an unknown RSVP value");
  }

  // The plan: set, host, venue, and a reschedule by half an hour.
  await updateGameNightAction(
    makeFormData({
      nightId: night.id,
      setName: "Tales of Middle-earth",
      hostPlayerId: n1p.id,
      venue: "Andrew's basement",
      notes: "Bring sleeves",
      status: "confirmed",
      startsAt: "2027-08-30T19:30",
    })
  );
  detail = await getNightDetail(night.id);
  assert(
    detail!.setName === "Tales of Middle-earth" &&
      detail!.hostPlayerId === n1p.id &&
      detail!.hostName === `${PREFIX}N1` &&
      detail!.venue === "Andrew's basement" &&
      detail!.status === "confirmed",
    "the plan (set, host, venue, status) saves"
  );
  assert(
    detail!.startsAt.toISOString() ===
      parseDateTimeLocal("2027-08-30T19:30")!.toISOString(),
    "rescheduling moves the night to the new wall time"
  );

  try {
    await updateGameNightAction(
      makeFormData({ nightId: night.id, hostPlayerId: crypto.randomUUID() })
    );
    fail("a host from outside the league should throw");
  } catch {
    ok("rejects a host who isn't in the league");
  }

  const upcoming = await listUpcomingNights(league.id);
  assert(
    upcoming.length === 4 &&
      upcoming[0].id === night.id &&
      upcoming[0].startsAt <= upcoming[1].startsAt,
    "upcoming schedule lists every future night, soonest first"
  );
  assert(
    (await listPastNights(league.id)).length === 0,
    "no past nights on a fresh future calendar"
  );

  // Promote: roster comes from the yes / if-need-be RSVPs (n1 + n3).
  try {
    await promoteGameNightAction(
      makeFormData({ nightId: night.id, name: `${PREFIX}NightEvent` })
    );
    fail("promoteGameNightAction should redirect on success");
  } catch (e) {
    if (isNextRedirect(e)) ok("promoting a night redirects to the new event");
    else throw e;
  }
  const promoted = await getEventBySourceNight(night.id);
  assert(promoted, "promoted event links back to the night");
  assert(
    promoted!.scheduledAt?.getTime() === detail!.startsAt.getTime() &&
      promoted!.setName === "Tales of Middle-earth",
    "promoted event carries the night's date and set"
  );
  const nightRoster = await getEventRoster(promoted!.id);
  const rosterIds = new Set(nightRoster.map((r) => r.playerId));
  assert(
    nightRoster.length === 2 && rosterIds.has(n1p.id) && rosterIds.has(n3p.id),
    "roster pre-seeded from the yes / if-need-be RSVPs"
  );

  try {
    await promoteGameNightAction(makeFormData({ nightId: night.id }));
    fail("re-promote should redirect to the existing event");
  } catch (e) {
    if (isNextRedirect(e)) ok("re-promoting redirects instead of duplicating");
    else throw e;
  }
  const eventsFromNight = await db
    .select()
    .from(events)
    .where(eq(events.sourceNightId, night.id));
  assert(eventsFromNight.length === 1, "re-promote created no duplicate event");

  try {
    await deleteGameNightAction(makeFormData({ nightId: night.id }));
    fail("deleting a night with an event should throw");
  } catch (e) {
    if (isNextRedirect(e)) fail("deleting a night with an event should throw");
    else ok("refuses to delete a night that already has an event");
  }

  // A canceled night stops taking RSVPs, and an unpromoted date can be pulled.
  await updateGameNightAction(
    makeFormData({ nightId: allNights[1].id, status: "canceled" })
  );
  try {
    await rsvpGameNightAction(
      makeFormData({
        nightId: allNights[1].id,
        playerId: n1p.id,
        response: "yes",
      })
    );
    fail("RSVP on a canceled night should throw");
  } catch {
    ok("rejects an RSVP on a canceled night");
  }
  await rsvpGameNightAction(
    makeFormData({
      nightId: allNights[1].id,
      playerId: n1p.id,
      response: "clear",
    })
  );
  ok("withdrawing an answer still works on a canceled night");
  assert(
    (await listUpcomingNights(league.id)).length === 3,
    "a canceled night drops off the upcoming schedule"
  );

  // Nudge: only the players who have not answered, each phone's schedule
  // switch honored, once per cooldown. Fresh phones, because a real gateway
  // deletes the fake ones above mid-run.
  await rsvpGameNightAction(
    makeFormData({ nightId: spare.id, playerId: n3p.id, response: "yes" })
  );
  await registerVerifyDevice("nudge-on", [n1p.id]);
  const nudgeOff = await registerVerifyDevice("nudge-off", [n2p.id], "android");
  await updatePushDevicePrefs(nudgeOff, { notifySchedule: false });
  await registerVerifyDevice("nudge-answered", [n3p.id]);
  assert(
    (await countScheduleReach([n1p.id, n2p.id, n4p.id])) === 1,
    "nudge reach counts only players with a phone that has schedule on"
  );
  const nudge = () =>
    nudgeNightRsvpsAction(
      { status: "idle", error: null },
      makeFormData({ nightId: spare.id })
    );
  const nudged = await nudge();
  assert(
    nudged.status === "sent" && nudged.optedOut === 1,
    "nudge goes out and reports the phone with schedule switched off"
  );
  const nudgeHeard = await pushLogFor(n1p.id, "rsvp_nudge");
  assert(
    nudgeHeard.length === 1 && nudgeHeard[0].outcome !== "opted_out",
    "a silent player's phone is attempted (logged)"
  );
  assert(
    (await pushLogFor(n2p.id, "rsvp_nudge")).every((r) => r.outcome === "opted_out"),
    "a phone with schedule off is logged as opted_out, never sent"
  );
  assert(
    (await pushLogFor(n3p.id, "rsvp_nudge")).length === 0,
    "a player who already answered is not nudged"
  );
  assert(
    (await nudge()).status === "error",
    "a second nudge inside the cooldown is refused"
  );

  try {
    await deleteGameNightAction(makeFormData({ nightId: spare.id }));
    fail("deleteGameNightAction should redirect on success");
  } catch (e) {
    if (isNextRedirect(e)) ok("an unpromoted date can be taken off the calendar");
    else throw e;
  }
  const leftover = await db
    .select()
    .from(gameNights)
    .where(eq(gameNights.id, spare.id));
  assert(leftover.length === 0, "removed night is gone");
  const orphanRsvps = await db
    .select()
    .from(nightRsvps)
    .where(eq(nightRsvps.nightId, spare.id));
  assert(orphanRsvps.length === 0, "no orphaned RSVPs left behind");

  return { leagueSlug: league.slug, nightId: night.id };
}

async function main() {
  const start = Date.now();
  console.log("=== verify ===\n");

  await cleanup();
  ok("pre-clean leftover _verify_ rows");

  const { event, league, players: testPlayers } = await setupEvent(8);
  ok(`set up 8-player event ${event.id.slice(0, 8)} in league ${league.slug}`);

  // Two fake phones: P1 wants round pushes, P2 turned them off.
  await registerVerifyDevice("p1", [testPlayers[0].id]);
  const quietToken = await registerVerifyDevice("p2", [testPlayers[1].id], "android");
  await updatePushDevicePrefs(quietToken, { notifyRounds: false });

  await driveRound1ViaPhones(event.id);
  // The organizer actions above run gated by requireOrganizer* — reaching
  // here proves the no-request-scope allowance keeps the harness working.
  ok("round 1 — game-by-game flow + life adjust (organizer gate: script scope allowed)");

  const p1Pushes = await pushLogFor(testPlayers[0].id, "round_started");
  assert(
    p1Pushes.length > 0 && p1Pushes.every((r) => r.outcome !== "opted_out"),
    "round start attempted a push to P1's phone (logged)"
  );
  assert(
    p1Pushes[0].collapseId === `round-${event.id}-1`,
    "round push collapses per event and round"
  );
  const p2Pushes = await pushLogFor(testPlayers[1].id, "round_started");
  assert(
    p2Pushes.length > 0 && p2Pushes.every((r) => r.outcome === "opted_out"),
    "P2's phone with rounds switched off is logged as opted_out, never sent"
  );
  const p3Pushes = await pushLogFor(testPlayers[2].id, "round_started");
  assert(p3Pushes.length === 0, "a player with no phone registered gets no log row");

  await runPushDevicePass(testPlayers[2].id, testPlayers[3].id);
  ok("push devices — re-register links, switches, unregister cascade");

  await runLeagueMessagePass(league.id, event.id, testPlayers[4].id, testPlayers[5].id);
  ok("organizer note — sent, opted_out, repeat guard, foreign destination refused");

  await runWizardOwnershipPass(league.id, event.id, testPlayers[6].id, testPlayers[7].id);
  ok("wizard ownership — take once, one per league, release, claim policy");

  await driveRound2WithOverridesAndDraw(event.id);
  ok("round 2 — organizer overrides incl. a draw");

  await driveRound3WithPrematureEnd(event.id);
  ok("round 3 — premature complete throws, then succeeds");

  await runWalkUpSelfJoinTest();
  ok("walk-up self-join — draft joins, idempotency, started/league guards");

  const sched = await runSchedulingPollPass();
  ok("scheduling poll — create, vote, re-vote upsert, finalize, guards");

  const nights = await runGameNightPass();
  ok("calendar — recurring dates, RSVP upsert, the plan, promote to event");

  // === invariants ===
  const standings = await getEventStandings(event.id);
  assert(
    standings.length === testPlayers.length,
    `standings list contains all ${testPlayers.length} players`
  );

  const [final] = await db.select().from(events).where(eq(events.id, event.id));
  assert(final.status === "complete", "event auto-marked complete");

  // No rematches for any player.
  const rematches = standings.filter(
    (s) => s.opponentsFaced.length !== new Set(s.opponentsFaced).size
  );
  assert(rematches.length === 0, "no rematches across the event");

  // Each player faced 3 unique opponents (8p × 3 rounds, no byes).
  assert(
    standings.every((s) => s.opponentsFaced.length === 3),
    "each player faced 3 opponents"
  );

  // Decisive matches updated ELO; draws should leave it alone. Quick sanity:
  // draws don't write elo_changes, but at least one player should have ≠1200.
  const movedElo = standings.filter((s) => s.currentElo !== 1200).length;
  assert(movedElo > 0, "ELO ratings changed for at least one player");

  // Standings sorted by MTG tiebreakers: MP > OMW% > GW% > OGW% > ELO.
  for (let i = 1; i < standings.length; i++) {
    const prev = standings[i - 1];
    const cur = standings[i];
    const order =
      prev.matchPoints > cur.matchPoints
        ? true
        : prev.matchPoints < cur.matchPoints
          ? false
          : prev.opponentMatchWinPct > cur.opponentMatchWinPct
            ? true
            : prev.opponentMatchWinPct < cur.opponentMatchWinPct
              ? false
              : prev.gameWinPct > cur.gameWinPct
                ? true
                : prev.gameWinPct < cur.gameWinPct
                  ? false
                  : prev.opponentGameWinPct > cur.opponentGameWinPct
                    ? true
                    : prev.opponentGameWinPct < cur.opponentGameWinPct
                      ? false
                      : prev.currentElo >= cur.currentElo;
    assert(order, `standings ordering: row ${i - 1} ≥ row ${i} (MTG tiebreakers)`);
  }

  // Tiebreaker fields are populated and within [0, 1].
  for (const s of standings) {
    assert(
      s.opponentMatchWinPct >= 0 && s.opponentMatchWinPct <= 1,
      `${s.displayName}: OMW% in [0,1]`
    );
    assert(
      s.gameWinPct >= 0 && s.gameWinPct <= 1,
      `${s.displayName}: GW% in [0,1]`
    );
    assert(
      s.opponentGameWinPct >= 0 && s.opponentGameWinPct <= 1,
      `${s.displayName}: OGW% in [0,1]`
    );
    assert(
      s.gameWins > 0 || s.matchPoints === 0,
      `${s.displayName}: gameWins > 0 if any match was won`
    );
  }

  const [firstSeat] = await db
    .select()
    .from(eventPlayers)
    .where(eq(eventPlayers.eventId, event.id))
    .limit(1);
  await checkRoutes(
    event.id,
    {
      leagueId: league.id,
      organizerToken: league.organizerToken!,
      joinToken: firstSeat.joinToken,
    },
    sched,
    nights
  );

  // FLUX-backed wizardize: ~90s when the image-gen server is up. Run it on
  // the first test player so the avatar columns also get exercised.
  await runWizardizeIntegrationTest(testPlayers[0].id);

  await runSixPlayerSwissPass();
  await runReviewFlowPass();
  await runEarlyPairingPass();
  await runEndEarlyPass();
  await runBonusGamePass();
  await runRosterAmendmentPass();
  await runTeamDraftPass();
  await runThreeTeamDraftPass();

  await cleanup();
  ok("post-clean test rows");

  // Verify cleanup didn't miss anything.
  const stragglerLeagues = await db
    .select()
    .from(leagues)
    .where(like(leagues.slug, `${PREFIX}%`));
  const stragglerEvents = await db
    .select()
    .from(events)
    .where(like(events.name, `${PREFIX}%`));
  const stragglerPlayers = await db
    .select()
    .from(players)
    .where(like(players.displayName, `${PREFIX}%`));
  assert(stragglerLeagues.length === 0, "no leftover verify leagues");
  assert(stragglerEvents.length === 0, "no leftover verify events");
  assert(stragglerPlayers.length === 0, "no leftover verify players");

  const ms = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n  ${okCount} ok, ${failCount} fail   (${ms}s)`);
  process.exit(failCount > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("\n💥 verify aborted:");
  console.error(err);
  // best-effort cleanup before exiting
  cleanup()
    .catch(() => undefined)
    .finally(() => process.exit(1));
});
