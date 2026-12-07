import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  boolean,
  bigserial,
  pgEnum,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { user } from "./auth-schema";

export * from "./auth-schema";

export const eventStatus = pgEnum("event_status", [
  "draft",
  "active",
  "complete",
]);

export const roundStatus = pgEnum("round_status", [
  "pending",
  "active",
  "complete",
]);

export const matchStatus = pgEnum("match_status", [
  "pending",
  "in_progress",
  "complete",
]);

export const tournamentFormat = pgEnum("tournament_format", [
  "swiss",
  "round_robin",
  "single_elim",
  "commander_pod",
  "team_draft",
]);

// Which side of a team draft a seat is on. Null on every other format.
export const teamSide = pgEnum("team_side", ["a", "b", "c"]);

export const pollStatus = pgEnum("poll_status", [
  "open",
  "finalized",
  "canceled",
]);

export const pollResponse = pgEnum("poll_response", [
  "yes",
  "if_need_be",
  "no",
]);

export const nightStatus = pgEnum("night_status", [
  "planned",
  "confirmed",
  "canceled",
]);

export const leagueMemberRole = pgEnum("league_member_role", [
  "owner",
  "organizer",
]);

export const pushPlatform = pgEnum("push_platform", ["ios", "android"]);

export const leagues = pgTable(
  "leagues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    // No-login admin access: knowing this token (via the
    // /leagues/[slug]/manage/[token] link) grants organizer rights through a
    // cookie. Nullable — leagues inserted by seed/verify scripts don't mint
    // one, and a null token never matches any cookie.
    organizerToken: text("organizer_token"),
    // Shareable co-manager invite: signing in and visiting
    // /leagues/[slug]/invite/[token] creates a league_members row. Rotating
    // either token invalidates all outstanding links (and cookies) at once.
    managerInviteToken: text("manager_invite_token"),
    ownerUserId: text("owner_user_id").references(() => user.id),
    // Who may take a wizard that no account owns yet: "anyone" (the original
    // no-login tap), "members" (signed in; the tap makes it theirs for good)
    // or "organizer" (nobody: unowned wizards are guests the organizer runs).
    // Values and rules live in src/lib/wizard-ownership.ts.
    claimPolicy: text("claim_policy").notNull().default("anyone"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    slugIdx: uniqueIndex("leagues_slug_idx").on(t.slug),
    organizerTokenIdx: uniqueIndex("leagues_organizer_token_idx").on(
      t.organizerToken
    ),
    managerInviteTokenIdx: uniqueIndex("leagues_manager_invite_token_idx").on(
      t.managerInviteToken
    ),
  })
);

export const leagueMembers = pgTable(
  "league_members",
  {
    leagueId: uuid("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: leagueMemberRole("role").notNull().default("organizer"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    pk: uniqueIndex("league_members_pk").on(t.leagueId, t.userId),
  })
);

export const players = pgTable(
  "players",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leagueId: uuid("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    leagueToken: text("league_token").notNull(),
    // The account this wizard belongs to. Null is a guest wizard (or one
    // from before accounts): nobody is signed in as it. Once set, only that
    // account's session may act as the wizard, whatever cookie a phone holds.
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    displayName: text("display_name").notNull(),
    avatarUrl: text("avatar_url"),
    avatarWoundedUrl: text("avatar_wounded_url"),
    avatarCriticalUrl: text("avatar_critical_url"),
    avatarVictoryUrl: text("avatar_victory_url"),
    avatarDefeatUrl: text("avatar_defeat_url"),
    selfieUrl: text("selfie_url"),
    wizardArchetype: text("wizard_archetype"),
    // Set when wizardize starts; cleared when the background job finishes
    // (success or failure). The player page polls while this is non-null.
    wizardJobStartedAt: timestamp("wizard_job_started_at", {
      withTimezone: true,
    }),
    // Populated when the background wizardize job throws. Cleared on the
    // next successful regen. Surfaced in the WizardForm so failures (Mac
    // asleep, blob token missing, FLUX OOM) stop being silent.
    wizardJobError: text("wizard_job_error"),
    currentElo: integer("current_elo").notNull().default(1200),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    leagueIdx: index("players_league_idx").on(t.leagueId),
    tokenIdx: uniqueIndex("players_league_token_idx").on(t.leagueToken),
    // One wizard per account per league. Null owners never collide.
    ownerIdx: uniqueIndex("players_league_user_idx").on(t.leagueId, t.userId),
  })
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leagueId: uuid("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    format: tournamentFormat("format").notNull().default("swiss"),
    status: eventStatus("status").notNull().default("draft"),
    totalRounds: integer("total_rounds").notNull().default(3),
    startingLife: integer("starting_life").notNull().default(20),
    roundDurationSec: integer("round_duration_sec").notNull().default(3000),
    // When the night actually happens — set by promoting a date poll, or
    // left null for events created directly.
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    // The MTG set being drafted, e.g. "The Lord of the Rings: Tales of
    // Middle-earth". Display-only metadata.
    setName: text("set_name"),
    // Free-text portrait theme for this draft. When set, wizardize runs that
    // opt into it swap the archetype costume clause for this description —
    // e.g. LOTR characters instead of generic wizards.
    portraitTheme: text("portrait_theme"),
    // Team-draft only. Null falls back to "Team A" / "Team B" / "Team C".
    teamAName: text("team_a_name"),
    teamBName: text("team_b_name"),
    teamCName: text("team_c_name"),
    // Team-draft only: 2 or 3 sides. Swiss events keep the default.
    teamCount: integer("team_count").notNull().default(2),
    sourcePollId: uuid("source_poll_id").references(() => datePolls.id, {
      onDelete: "set null",
    }),
    sourceNightId: uuid("source_night_id").references(() => gameNights.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    leagueIdx: index("events_league_idx").on(t.leagueId),
    // One event per poll: closes the check-then-insert race in
    // promoteDatePollAction (Postgres treats NULLs as distinct, so direct
    // event creation is unaffected).
    sourcePollIdx: uniqueIndex("events_source_poll_idx").on(t.sourcePollId),
    // Same one-event-per-source guard for calendar nights.
    sourceNightIdx: uniqueIndex("events_source_night_idx").on(t.sourceNightId),
  })
);

export const eventPlayers = pgTable(
  "event_players",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    seed: integer("seed").notNull(),
    startingElo: integer("starting_elo").notNull(),
    finalStanding: integer("final_standing"),
    joinToken: text("join_token").notNull(),
    // Mid-event drop: the player keeps every completed result (standings,
    // ELO) but is excluded from future pairings; their unfinished matches
    // convert to byes for the opponent. Null = active on the roster.
    droppedAt: timestamp("dropped_at", { withTimezone: true }),
    // Team-draft side. Null on Swiss events and on seats the organizer
    // hasn't assigned yet (round 1 can't be previewed until every active
    // seat has one).
    team: teamSide("team"),
  },
  (t) => ({
    pk: uniqueIndex("event_players_pk").on(t.eventId, t.playerId),
    tokenIdx: uniqueIndex("event_players_token_idx").on(t.joinToken),
  })
);

export const rounds = pgTable(
  "rounds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    roundNumber: integer("round_number").notNull(),
    status: roundStatus("status").notNull().default("pending"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => ({
    uniq: uniqueIndex("rounds_event_number_idx").on(t.eventId, t.roundNumber),
  })
);

export const matches = pgTable(
  "matches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Null roundId = a "bonus game": a casual head-to-head outside any
    // tournament round. Bonus games carry leagueId (their owning scope) and
    // never touch ELO, standings, or Swiss pairing — every tournament query
    // joins through rounds, so they're invisible by construction.
    roundId: uuid("round_id").references(() => rounds.id, {
      onDelete: "cascade",
    }),
    leagueId: uuid("league_id").references(() => leagues.id, {
      onDelete: "cascade",
    }),
    // Set when a bonus game was started from inside an event (the waiting
    // room). Powers the "looking for a bonus game" list; display-only.
    eventId: uuid("event_id").references(() => events.id, {
      onDelete: "set null",
    }),
    // Bonus games only — tournament matches take the event's startingLife.
    startingLife: integer("starting_life"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    tableNumber: integer("table_number").notNull(),
    playerAId: uuid("player_a_id")
      .notNull()
      .references(() => players.id),
    playerBId: uuid("player_b_id").references(() => players.id), // null = bye
    status: matchStatus("status").notNull().default("pending"),
    winnerId: uuid("winner_id").references(() => players.id),
    isDraw: boolean("is_draw").notNull().default(false),
    // Extra-turn counter once the round clock runs out: 0 = the turn in
    // progress when time was called, 1-5 the additional turns. Null until a
    // player starts counting. Shared so both phones show the same turn.
    timeTurn: integer("time_turn"),
    // Set when the organizer locked this pairing in early: two players who
    // had finished the running round, seated for the next one before it was
    // drawn. The next round exists as `pending` around it, the match is
    // already in_progress, and the Swiss generator and every redo-pairings
    // path leave locked matches alone.
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => ({
    roundIdx: index("matches_round_idx").on(t.roundId),
    leagueIdx: index("matches_league_idx").on(t.leagueId),
    eventIdx: index("matches_event_idx").on(t.eventId),
  })
);

export const games = pgTable(
  "games",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    gameNumber: integer("game_number").notNull(),
    playerALife: integer("player_a_life").notNull().default(20),
    playerBLife: integer("player_b_life").notNull().default(20),
    winnerId: uuid("winner_id").references(() => players.id),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => ({
    uniq: uniqueIndex("games_match_number_idx").on(t.matchId, t.gameNumber),
  })
);

export const datePolls = pgTable(
  "date_polls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leagueId: uuid("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    createdByPlayerId: uuid("created_by_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    status: pollStatus("status").notNull().default("open"),
    finalizedOptionId: uuid("finalized_option_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    leagueIdx: index("date_polls_league_idx").on(t.leagueId),
  })
);

export const pollOptions = pgTable(
  "poll_options",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pollId: uuid("poll_id")
      .notNull()
      .references(() => datePolls.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    pollIdx: index("poll_options_poll_idx").on(t.pollId),
  })
);

export const pollVotes = pgTable(
  "poll_votes",
  {
    optionId: uuid("option_id")
      .notNull()
      .references(() => pollOptions.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    response: pollResponse("response").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    pk: uniqueIndex("poll_votes_pk").on(t.optionId, t.playerId),
  })
);

// The standing calendar: dates the league has opened up for play, either
// generated from a recurrence ("every other Monday from Aug 31") or added
// one at a time. Distinct from date_polls, which pick ONE night out of
// several candidates — a game night is already on the calendar and collects
// RSVPs plus the plan (set, host, venue) for that specific date.
export const gameNights = pgTable(
  "game_nights",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leagueId: uuid("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    status: nightStatus("status").notNull().default("planned"),
    // Whoever is hosting, and where. Both optional — a date goes on the
    // calendar long before anyone volunteers a table.
    hostPlayerId: uuid("host_player_id").references(() => players.id, {
      onDelete: "set null",
    }),
    venue: text("venue"),
    setName: text("set_name"),
    // Unused. Shipped as a tournament-style picker, removed when it turned
    // out "format" here means the SET being drafted (that's `setName`).
    // Kept in the schema only so db:generate doesn't emit a DROP COLUMN —
    // migrations in this repo are additive-only.
    format: tournamentFormat("format"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    leagueIdx: index("game_nights_league_idx").on(t.leagueId),
    // Makes re-running a recurrence generator idempotent: a date already on
    // the calendar is skipped rather than duplicated.
    startsAtIdx: uniqueIndex("game_nights_league_starts_at_idx").on(
      t.leagueId,
      t.startsAt
    ),
  })
);

export const nightRsvps = pgTable(
  "night_rsvps",
  {
    nightId: uuid("night_id")
      .notNull()
      .references(() => gameNights.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    response: pollResponse("response").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    pk: uniqueIndex("night_rsvps_pk").on(t.nightId, t.playerId),
    nightIdx: index("night_rsvps_night_idx").on(t.nightId),
  })
);

// Catalog of every wizard set a player has generated. `players.avatar*Url`
// stays the "active" set; these rows let a player re-apply an older look.
// Blob keys are versioned per row (avatars/<playerId>/<portraitId>/<tier>.jpg)
// so regenerating never overwrites a cataloged image.
export const playerPortraits = pgTable(
  "player_portraits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    archetype: text("archetype"),
    // Short human label for the chooser, e.g. a draft's set name when the
    // portrait was generated under an event theme.
    themeLabel: text("theme_label"),
    selfieUrl: text("selfie_url"),
    avatarUrl: text("avatar_url").notNull(),
    avatarWoundedUrl: text("avatar_wounded_url"),
    avatarCriticalUrl: text("avatar_critical_url"),
    avatarVictoryUrl: text("avatar_victory_url"),
    avatarDefeatUrl: text("avatar_defeat_url"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    playerIdx: index("player_portraits_player_idx").on(t.playerId),
  })
);

export const eloChanges = pgTable("elo_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id, { onDelete: "cascade" }),
  playerId: uuid("player_id")
    .notNull()
    .references(() => players.id),
  before: integer("before").notNull(),
  after: integer("after").notNull(),
  delta: integer("delta").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .default(sql`now()`),
});

// One row per phone that allowed notifications in the native shell: the APNs
// token (iOS) or the FCM token (Android). The token is the row's identity —
// the shell re-registers on every launch, and tokens rotate, so `last_seen_at`
// is what tells a live device from an uninstalled one. The two switches are
// per device, not per player, because this app has no login: the phone is the
// unit a person turns notifications on or off for.
export const pushDevices = pgTable(
  "push_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    token: text("token").notNull(),
    platform: pushPlatform("platform").notNull(),
    appBuild: text("app_build"),
    notifyRounds: boolean("notify_rounds").notNull().default(true),
    notifySchedule: boolean("notify_schedule").notNull().default(true),
    notifyMessages: boolean("notify_messages").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    // Set when a store answered "this token is gone"; the row is kept briefly
    // so the same token re-registering on the next launch simply revives it.
    failedAt: timestamp("failed_at", { withTimezone: true }),
  },
  (t) => ({
    tokenIdx: uniqueIndex("push_devices_token_idx").on(t.token),
  })
);

// Which league identities a device speaks for. Identity is league-scoped, so
// one phone that plays in two leagues links to two `players` rows; the sender
// resolves recipients player → device and dedupes by device.
export const pushDevicePlayers = pgTable(
  "push_device_players",
  {
    deviceId: uuid("device_id")
      .notNull()
      .references(() => pushDevices.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    pk: uniqueIndex("push_device_players_pk").on(t.deviceId, t.playerId),
    playerIdx: index("push_device_players_player_idx").on(t.playerId),
  })
);

// One row per recipient device per send (or per skip) with the outcome and
// never the text, so "why didn't I get it" is answerable from the database.
export const pushLog = pgTable(
  "push_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    deviceId: uuid("device_id").references(() => pushDevices.id, {
      onDelete: "set null",
    }),
    playerId: uuid("player_id").references(() => players.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull(),
    collapseId: text("collapse_id"),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    sentAt: timestamp("sent_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    sentIdx: index("push_log_sent_idx").on(t.sentAt),
  })
);

// A one-off note an organizer pushed to the whole league ("please RSVP",
// "results are up"). The text lives here rather than in push_log so the
// organizer can see what went out, and the repeat guard has a timestamp.
export const leagueMessages = pgTable(
  "league_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leagueId: uuid("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    url: text("url").notNull(),
    sentCount: integer("sent_count").notNull().default(0),
    optedOutCount: integer("opted_out_count").notNull().default(0),
    sentAt: timestamp("sent_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => ({
    leagueIdx: index("league_messages_league_idx").on(t.leagueId, t.sentAt),
  })
);

export type League = typeof leagues.$inferSelect;
export type LeagueMember = typeof leagueMembers.$inferSelect;
export type NewLeague = typeof leagues.$inferInsert;
export type Player = typeof players.$inferSelect;
export type NewPlayer = typeof players.$inferInsert;
export type Event = typeof events.$inferSelect;
export type EventPlayer = typeof eventPlayers.$inferSelect;
export type Round = typeof rounds.$inferSelect;
export type Match = typeof matches.$inferSelect;
export type Game = typeof games.$inferSelect;
export type EloChange = typeof eloChanges.$inferSelect;
export type PlayerPortrait = typeof playerPortraits.$inferSelect;
export type DatePoll = typeof datePolls.$inferSelect;
export type PollOption = typeof pollOptions.$inferSelect;
export type PollVote = typeof pollVotes.$inferSelect;
export type GameNight = typeof gameNights.$inferSelect;
export type NightRsvp = typeof nightRsvps.$inferSelect;
export type PushDevice = typeof pushDevices.$inferSelect;
export type PushLogRow = typeof pushLog.$inferSelect;
export type LeagueMessage = typeof leagueMessages.$inferSelect;
