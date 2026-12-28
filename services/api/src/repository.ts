import {
  BatchWriteCommand,
  type BatchWriteCommandInput,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  playerReference,
  practiceXpForCards,
  runReference,
  seasonNumber,
  XP_RULES_VERSION,
  type BadgeTier,
  type XpAward,
} from "@elixir-drop/contracts";
import { createHash, randomUUID } from "node:crypto";
import type { BadgeCounters } from "./badges.js";
import type { ElixirIdentity } from "./elixir-identity.js";
import {
  gameOutboxItem,
  type GamePlayer,
  type GameResult,
  type DropGame,
} from "./drop-game.js";
import { client, profileKey } from "./dynamo.js";
import { HttpError } from "./errors.js";
import {
  MAX_UPDATE_ENTRIES,
  validateUpdateEntry,
  type UpdateEntry,
} from "./player-updates.js";
import {
  SEASON_POST_KINDS,
  type SeasonPostKind,
  type SeasonPostLeader,
  type SeasonPostsRecord,
} from "./season-posts.js";
import {
  FIRST_DROP_LEGACY_COUNT,
  FIRST_DROP_LIMIT,
  hasFirstDropBadge,
} from "./first-drop.js";
import {
  boardEpochFor,
  isGameMode,
  isCurrentBoardRun,
  isStrictlyBetterPerformance,
  isLeaderboardEligibleScore,
  leaderboardPartition,
  leaderboardSortKey,
  MODE_RULES,
  tiebreakAttributes,
  tiebreakValues,
} from "./games.js";
import {
  allTimeLeaderboardLeader,
  allTimeLeaderboard,
  clanAllTimeLeaderboard,
  refereeDecisions as loadRefereeDecisions,
  seasonLeaderboard,
  seasonFinalists,
  seasonLeaderboardLeader,
} from "./leaderboards.js";
import type { SeasonFinalist } from "./leaderboards.js";
import type { CardStatsMap } from "./learning.js";
import {
  hydratePublicProfiles,
  placeholderPublicProfile,
  publicProfile,
} from "./public-profile.js";
import { isExcludedFromBoards } from "./referee-status.js";
import { TROPHY_ROAD_STARTING_GAMES } from "./trophy-road.js";
import type {
  Correlation,
  ElixirLink,
  EvidenceItem,
  GameMode,
  CrProfileSnapshot,
  PlayerProfile,
  PublicProfile,
  RankedAccessDecision,
  RankedAccessStatus,
  RunChallenge,
  RunRecord,
  RunShareVisual,
  RefereeDecision,
  RunTiebreaks,
  StoredCrWarClock,
  XpAwardMarker,
} from "./types.js";
import { runXpAward } from "./xp.js";

type DocumentWriteRequest = NonNullable<
  BatchWriteCommandInput["RequestItems"]
>[string][number];

// Recent-run feed rows are ephemeral — they expire two days after the run.
const FEED_TTL_SECONDS = 2 * 24 * 60 * 60;
export const ACTIVITY_WINDOW_HOURS = 24;
const ACTIVITY_WINDOW_MS = ACTIVITY_WINDOW_HOURS * 60 * 60 * 1_000;
const ACTIVITY_QUERY_PAGE_SIZE = 100;
const ACTIVITY_SCAN_LIMIT = 500;
const MAX_ACTIVITY_GROUPS_PER_PLAYER = 2;

interface ActivityGroup {
  playerSub: string;
  mode: GameMode;
  score: number;
  achievedAt: string;
  runCount: number;
  timeMs?: number;
}

// A single-use sign-in credential. Since 2026-10-12 Drop signs in only with
// Elixir: the callback mints one of these after Elixir proved who the person
// is, and the browser redeems it at /auth/redeem. Drop mails nothing.
interface MagicItem {
  pk: string;
  sk: "MAGIC";
  email: string;
  // The Drop account the sign-in resolved to (by the Elixir pointer, else by
  // email). Absent on links minted before 2026-10-12: those resolve by email.
  sub?: string;
  expiresAt: number;
  usedAt?: string;
  // The secret poll id (known only to the starting client) so a PWA whose
  // storage is isolated from the browser that finished the sign-in can
  // still pick up its session.
  pollId?: string;
  // The hash of the key the starting browser holds. The session is handed
  // to the poll id only when the browser that finishes presents that key.
  starterHash?: string;
  // Owner of the last valid attributed share a brand-new account arrived
  // through. Internal subjects never leave the API boundary.
  recruiterSub?: string;
  // How the person was proven. Only "elixir" is redeemable: a record without
  // it is a retired mailed link (Drop's own email codes, removed 2026-10-12).
  source?: "elixir";
}

// Elixir account id -> Drop account (2026-10-12). Written whenever a profile
// is linked to an Elixir account, so a sign-in resolves by Elixir identity
// first and a person whose Elixir address differs from their Drop one still
// lands on their own profile. Never a re-key: the profile keeps its sub.
interface ElixirIdentityItem {
  pk: string;
  sk: "DROP";
  dropSub: string;
  linkedAt: string;
}

export type ElixirBindOutcome =
  | "bound"
  // The pointer names a different Drop account.
  | "elixir_account_in_use"
  // The profile already belongs to a different Elixir account.
  | "elixir_account_mismatch"
  | "missing_profile";

export function elixirIdentityKey(accountId: string): {
  pk: string;
  sk: "DROP";
} {
  return { pk: `ELIXIR#${accountId}`, sk: "DROP" };
}

// A sign-in with Elixir in flight: the PKCE verifier and where to land,
// keyed by the OAuth state. Single use, ten minutes.
interface ElixirLoginItem {
  pk: string;
  sk: "ELIXIR_LOGIN";
  verifier: string;
  returnTo?: string;
  pollId?: string;
  starterHash?: string;
  // Set when the browser that started the flow already held a Drop session:
  // the outcome is a LINK to that account, whatever email Elixir names.
  linkSub?: string;
  // The owner of the attributed share the browser arrived through, resolved
  // when the flow started; credited only if the sign-in creates an account.
  recruiterSub?: string;
  expiresAt: number;
}

interface SessionEnvelope {
  token: string;
  expiresAt: string;
}

interface PracticeXpState {
  version: number;
  cards: number;
  carriedCards: number;
}

interface PracticeXpWrite extends PracticeXpState {
  expectedVersion?: number;
}

export interface XpRunContext {
  runId: string;
  completedAt: string;
}

export interface BadgeXpGrant {
  key: string;
  slug: string;
  rungIndex: number;
  amount: number;
}

class PracticeXpConflict extends Error {
  constructor() {
    super("Practice XP carry changed concurrently");
    this.name = "PracticeXpConflict";
  }
}

export interface RunItem {
  timelinePlayer?: GamePlayer;
  gameResult?: GameResult;
  pk: string;
  sk: "RUN";
  runId: string;
  owner: string;
  mode: GameMode;
  challenge: RunChallenge;
  state: "started" | "completed";
  startedAt: string;
  expiresAt: number;
  // Retained for historical runs created by the former personalized-practice
  // path. New runs are always ranked. Absent on older runs means ranked.
  ranked?: boolean;
  // A guest run (no session, owner "guest"): scored on completion but never
  // recorded. Absent/false on ordinary signed-in runs.
  guest?: boolean;
  // Validated answers folded into this completion. It is added to the in-memory
  // run at completion time and copied to history; the started RUN# item never
  // trusts or stores a client-reported aggregate.
  answerCount?: number;
  completedAt?: string;
  score?: number;
  seasonId?: number;
  // The mode definition that dealt this challenge. Stored at start rather than
  // inferred at completion so an in-flight run cannot cross a deploy boundary.
  boardEpoch?: string;
  // Correlation hashes derived from the request at /runs/start. Stored on the
  // ephemeral RUN# row so the completion evidence can compare start vs complete
  // (a mismatch is itself a signal). No raw IP/user-agent is ever kept.
  startCorrelation?: Correlation;
}

export interface PracticeCheckpointAnswer {
  cardId: number;
  guess: number;
  responseMs: number;
  assisted: boolean;
  correct: boolean;
  reviewStage?: "retry" | "confirm";
}

export interface PracticeCheckpointReview {
  cardId: number;
  dueAtAnswered: number;
  stage: "retry" | "confirm";
}

export interface PracticeCheckpointMeta {
  pk: string;
  sk: "PRACTICE#ACTIVE";
  runId: string;
  answerCount: number;
  chunkCount: number;
  reviewQueue: PracticeCheckpointReview[];
  recovered: number;
  updatedAt: string;
  expiresAt: number;
}

interface PracticeCheckpointChunk {
  pk: string;
  sk: string;
  runId: string;
  startIndex: number;
  answers: PracticeCheckpointAnswer[];
  digest: string;
  expiresAt: number;
}

export interface RunReportInput {
  runId: string;
  runReference: string;
  mode: GameMode;
  failureCode: string;
  failureStatus: number;
  clientBuildId: string;
  clientOnline: boolean;
  clientVisibility: "hidden" | "visible" | "prerender";
  clientDisplayMode: "browser" | "standalone";
  runFound: boolean;
  runState: RunItem["state"] | "missing";
  guest: boolean;
  runAgeSeconds: number;
  context?: string;
  reportedAt: string;
  expiresAt: number;
}

export interface RunReportItem extends Omit<RunReportInput, "reportedAt"> {
  pk: "RUN_REPORTS";
  sk: `REPORT#${string}`;
  reportId: string;
  // Retired 2026-11-02 with run-report triage: reports are counted, not
  // worked. New reports carry no status; older ones keep the one they had.
  status?: "new" | "investigating" | "resolved" | "dismissed";
  firstReportedAt: string;
  lastReportedAt: string;
  reportCount: number;
}

export interface RunRecoveryOptions {
  completedAt: string;
  recoveredAt: string;
  evidenceSk: string;
  reason: string;
  createRun?: boolean;
  practiceEvidence?: PracticeRecoveryEvidence;
}

export interface PracticeRecoveryEvidence {
  playerId: string;
  method?: "browser_delta" | "attested_lower_bound";
  localSeen?: number;
  localCorrect?: number;
  serverSeen?: number;
  serverCorrect?: number;
  estimatedAccuracy?: number;
  answerCount: number;
  correctCount: number;
}

export interface RunRecoveryMarker {
  pk: string;
  sk: "RECOVERY";
  runId: string;
  mode: GameMode;
  score: number;
  seasonId: number;
  evidenceSk: string;
  reason: string;
  recoveredAt: string;
  practiceEvidence?: PracticeRecoveryEvidence;
  badgesAppliedAt?: string;
  recoveryCompletedAt?: string;
}

interface ProfileItem extends PlayerProfile {
  pk: string;
  sk: "PROFILE";
}

interface FirstDropCounterItem {
  pk: "SYSTEM#FIRST_DROP";
  sk: "COUNTER";
  claimed: number;
  limit: number;
  updatedAt: string;
}

const FIRST_DROP_COUNTER_KEY = {
  pk: "SYSTEM#FIRST_DROP" as const,
  sk: "COUNTER" as const,
};
const FIRST_DROP_WRITE_ATTEMPTS = 5;

interface RecruiterInviteItem {
  pk: `RECRUITER#${string}`;
  sk: "INVITE";
  playerId: string;
}

interface CrProfileItem extends CrProfileSnapshot {
  pk: string;
  sk: "PROFILE";
}

interface CrWarClockItem extends StoredCrWarClock {
  pk: "CR_WAR_CLOCK";
  sk: "CURRENT";
}

export interface StoredBadgeCounters extends BadgeCounters {
  updatedAt?: string;
}

function numericSeasonItem<T extends Record<string, unknown>>(
  item: T | undefined,
): T | undefined {
  if (!item || !("seasonId" in item)) return item;
  const seasonId = seasonNumber(item.seasonId);
  return seasonId === undefined ? undefined : { ...item, seasonId };
}

function crProfileKey(tag: string) {
  return { pk: `CR_PLAYER#${tag}`, sk: "PROFILE" as const };
}

function crWarClockKey() {
  return { pk: "CR_WAR_CLOCK" as const, sk: "CURRENT" as const };
}

// Every attributed share has an owner so it can carry Recruiter credit. Run
// shares additionally hold a durable public result snapshot: the RUN# row is
// ephemeral, while a link a player already sent has to keep working.
interface ShareItemBase {
  pk: string; // SHARE#{token}
  sk: "SHARE";
  token: string;
  owner: string;
  mintedAt: string;
}

export interface RunShareItem extends ShareItemBase {
  // Rows minted before invitation links shipped have no kind; they are run
  // shares by definition and remain readable without a migration.
  kind?: "run";
  runId: string;
  playerId: string;
  mode: GameMode;
  score: number;
  seasonId: number;
  completedAt: string;
  // Credited distinct opens, capped. Absent until the first one.
  opens?: number;
  // The player's own run shape, for the card. Display only.
  series?: number[];
}

// Deterministic published run shares. Unlike legacy token shares, one run has
// one permanent public address and one frozen public snapshot.
export interface PublishedRunShareItem {
  pk: string; // canonical SHARE#RUN#{playerId}#{runId}, or its SHARE#TAG alias
  sk: "SHARE";
  kind: "published-run";
  owner: string;
  playerId: string;
  runId: string;
  playerTag?: string;
  runTag?: string;
  mode: Exclude<GameMode, "practice">;
  score: number;
  seasonId: number;
  completedAt: string;
  publishedAt: string;
  player: Pick<
    PublicProfile,
    "id" | "publicName" | "favoriteCardId" | "xp" | "totalGames"
  >;
  visual?: RunShareVisual;
  opens?: number;
}

// One permanent public snapshot for one earned badge rung. The canonical item
// remains UUID-keyed for ownership/deletion; its alias is the player-tag URL.
export interface PublishedBadgeShareItem {
  pk: string; // SHARE#BADGE#{playerId}#{slug}#{rungIndex}, or SHARE#TAG alias
  sk: "SHARE";
  kind: "published-badge";
  owner: string;
  playerId: string;
  playerTag?: string;
  slug: string;
  rungIndex: number;
  publishedAt: string;
  player: Pick<
    PublicProfile,
    "id" | "publicName" | "favoriteCardId" | "xp" | "totalGames"
  >;
  badge: {
    name: string;
    tier: BadgeTier;
    chip: string;
    milestone: number;
    rungCount: number;
    earnedAt: string;
    hidden?: boolean;
    requirement?: string;
  };
}

// One permanent public profile address. Unlike run and badge snapshots, the
// owner deliberately refreshes this snapshot when they share again so the
// card can show their current arena, XP, and badge wall without changing URL.
export interface PublishedProfileShareItem {
  pk: string; // canonical SHARE#PROFILE#{playerId}, or its SHARE#TAG alias
  sk: "SHARE";
  kind: "published-profile";
  owner: string;
  playerId: string;
  playerTag?: string;
  publishedAt: string;
  player: Pick<
    PublicProfile,
    "id" | "publicName" | "favoriteCardId" | "xp" | "totalGames"
  >;
  arena: number;
  badgeCount: number;
  badges: Array<{
    slug: string;
    name: string;
    tier: BadgeTier;
    chip: string;
  }>;
}

export interface InviteShareItem extends ShareItemBase {
  kind: "invite";
  destination: "home" | "player";
  destinationPlayerId?: string;
}

export type ShareItem = RunShareItem | InviteShareItem;

export interface PublicPlayerLookup {
  // The subject key is retained inside the repository boundary only so callers
  // can load the player's run history. It is never part of a public response.
  sub: string;
  player: PublicProfile;
}

export class Repository {
  constructor(private readonly tableName: string) {}

  async recordExactTen(
    owner: string,
    player: GamePlayer | undefined,
    game: GameResult,
  ) {
    const pk = `PLAYER#${owner}`;
    const sk = `EXACTTEN#${game.gameId}`;
    const completedAt = new Date().toISOString();
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: this.tableName,
                Key: profileKey(owner),
                ConditionExpression: "attribute_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: { pk, sk, ...game, completedAt },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            ...(player
              ? [
                  {
                    Put: {
                      TableName: this.tableName,
                      Item: gameOutboxItem(owner, player, game, completedAt),
                    },
                  },
                ]
              : []),
          ],
        }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      // A retry after a lost success response reads the original durable solve.
      const prior = await client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { pk, sk },
          ConsistentRead: true,
        }),
      );
      if (!prior.Item) throw error;
      return String(prior.Item.completedAt);
    }
    return completedAt;
  }

  async pendingDropGames() {
    const result = await client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :pending",
        ExpressionAttributeValues: { ":pending": "GAMEOUT" },
        Limit: 50,
      }),
    );
    return (result.Items ?? []) as {
      pk: string;
      sk: string;
      event: DropGame;
    }[];
  }

  async acknowledgeDropGame(pk: string, sk: string) {
    await client.send(
      new DeleteCommand({ TableName: this.tableName, Key: { pk, sk } }),
    );
  }

  async updates(limit = 100): Promise<UpdateEntry[]> {
    const entries: UpdateEntry[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :entry)",
          ExpressionAttributeValues: {
            ":pk": "UPDATES",
            ":entry": "ENTRY#",
          },
          ProjectionExpression: "id, #kind, impact, publishedAt, title, #body",
          ExpressionAttributeNames: { "#kind": "kind", "#body": "body" },
          ExclusiveStartKey: lastKey,
        }),
      );
      entries.push(
        ...(result.Items ?? []).map((item) => validateUpdateEntry(item)),
      );
      lastKey = result.LastEvaluatedKey;
    } while (lastKey && entries.length < MAX_UPDATE_ENTRIES);

    return entries
      .sort(
        (left, right) =>
          Date.parse(right.publishedAt) - Date.parse(left.publishedAt) ||
          left.id.localeCompare(right.id),
      )
      .slice(0, Math.min(limit, MAX_UPDATE_ENTRIES));
  }

  async publishUpdate(
    entry: UpdateEntry,
    publishedBy: string,
  ): Promise<{ entry: UpdateEntry; created: boolean }> {
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: "UPDATES",
            sk: `ENTRY#${entry.id}`,
            ...entry,
            publishedBy,
            schemaVersion: 1,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return { entry, created: true };
    } catch (error) {
      if (
        (error as { name?: string }).name !== "ConditionalCheckFailedException"
      )
        throw error;
    }

    const existing = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: "UPDATES", sk: `ENTRY#${entry.id}` },
        ConsistentRead: true,
      }),
    );
    const stored = validateUpdateEntry(existing.Item);
    const sameContent =
      stored.kind === entry.kind &&
      stored.impact === entry.impact &&
      stored.publishedAt === entry.publishedAt &&
      stored.title === entry.title &&
      stored.body === entry.body;
    if (!sameContent)
      throw new HttpError(
        409,
        "That update id already belongs to different copy.",
        "update_conflict",
      );
    return { entry: stored, created: false };
  }

  // The season-posts outbox (season-posts.ts): one record per closed season,
  // created once by finalization and never overwritten, so the frozen closing
  // boards survive any retry.
  async createSeasonPosts(record: SeasonPostsRecord): Promise<boolean> {
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: "SEASON_POSTS",
            sk: `SEASON#${record.closedSeasonId}`,
            ...record,
            schemaVersion: 1,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (
        (error as { name?: string }).name !== "ConditionalCheckFailedException"
      )
        throw error;
      return false;
    }
  }

  // One small partition (a record a season), so a full read stays trivial.
  async pendingSeasonPosts(): Promise<SeasonPostsRecord[]> {
    const records: SeasonPostsRecord[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :season)",
          ExpressionAttributeValues: {
            ":pk": "SEASON_POSTS",
            ":season": "SEASON#",
          },
          ConsistentRead: true,
          ExclusiveStartKey: lastKey,
        }),
      );
      for (const item of result.Items ?? []) {
        const posted = (item.posted ?? {}) as SeasonPostsRecord["posted"];
        if (SEASON_POST_KINDS.every((kind) => posted[kind])) continue;
        records.push({
          closedSeasonId: Number(item.closedSeasonId),
          openingSeasonId: Number(item.openingSeasonId),
          closedAt: String(item.closedAt),
          ...(typeof item.openingSeasonEndsAt === "string"
            ? { openingSeasonEndsAt: item.openingSeasonEndsAt }
            : {}),
          leaders: (item.leaders ?? []) as SeasonPostLeader[],
          posted,
        });
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);
    return records.sort((a, b) => a.closedSeasonId - b.closedSeasonId);
  }

  async markSeasonPostPublished(
    closedSeasonId: number,
    kind: SeasonPostKind,
    at: string,
  ): Promise<void> {
    await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: "SEASON_POSTS", sk: `SEASON#${closedSeasonId}` },
        UpdateExpression: "SET posted.#kind = if_not_exists(posted.#kind, :at)",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#kind": kind },
        ExpressionAttributeValues: { ":at": at },
      }),
    );
  }

  async useRateLimit(
    scope: string,
    identity: string,
    limit: number,
    windowSeconds: number,
  ): Promise<void> {
    const bucket = Math.floor(Date.now() / (windowSeconds * 1_000));
    const result = await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: `RATE#${scope}#${identity}`, sk: String(bucket) },
        UpdateExpression: "SET expiresAt = :expiresAt ADD requestCount :one",
        ExpressionAttributeValues: {
          ":one": 1,
          ":expiresAt": Math.floor(Date.now() / 1_000) + windowSeconds * 2,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    if (Number(result.Attributes?.requestCount ?? 0) > limit) {
      throw new HttpError(
        429,
        "Too many requests. Try again later.",
        "rate_limited",
      );
    }
  }

  // Login handoff between tabs of one browser. A sign-in can finish in a
  // different tab or window than the one that started it; the redeem writes
  // the new session here, keyed by the flow's secret poll id, and the waiting
  // tab polls for it. The slot belongs to the browser that started the flow
  // (`starterHash`, the hash of a key only that browser holds) and is taken
  // once. A sign-in that finished in some other browser leaves a slot with
  // no session, so the waiting tab can stop waiting. TTL'd like the
  // credential itself.
  async savePollSession(
    pollId: string,
    slot: { starterHash: string; session?: SessionEnvelope },
    expiresAt: number,
  ): Promise<void> {
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { pk: `POLL#${pollId}`, sk: "POLL", ...slot, expiresAt },
      }),
    );
  }

  // Read-and-delete, and only for the browser the slot belongs to: one
  // collector gets the session, and every other ask finds nothing.
  async takePollSession(
    pollId: string,
    starterHash: string,
    nowSeconds: number,
  ): Promise<{ session?: SessionEnvelope } | undefined> {
    let item: { session?: SessionEnvelope; expiresAt?: number } | undefined;
    try {
      const result = await client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk: `POLL#${pollId}`, sk: "POLL" },
          ConditionExpression: "starterHash = :starter",
          ExpressionAttributeValues: { ":starter": starterHash },
          ReturnValues: "ALL_OLD",
        }),
      );
      item = result.Attributes as typeof item;
    } catch (error) {
      if (
        (error as { name?: string }).name !== "ConditionalCheckFailedException"
      )
        throw error;
      return undefined;
    }
    if (!item || (item.expiresAt ?? 0) < nowSeconds) return undefined;
    return item.session ? { session: item.session } : {};
  }

  // Sign in with Elixir: the pending flow, keyed by OAuth state.
  async saveElixirLogin(
    state: string,
    login: {
      verifier: string;
      returnTo?: string;
      pollId?: string;
      starterHash?: string;
      linkSub?: string;
      recruiterSub?: string;
      expiresAt: number;
    },
  ): Promise<void> {
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `ELIXIR_LOGIN#${state}`,
          sk: "ELIXIR_LOGIN",
          ...login,
        } satisfies ElixirLoginItem,
      }),
    );
  }

  // Read-and-delete: a state is redeemable once.
  async takeElixirLogin(
    state: string,
    nowSeconds: number,
  ): Promise<Omit<ElixirLoginItem, "pk" | "sk"> | undefined> {
    const result = await client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { pk: `ELIXIR_LOGIN#${state}`, sk: "ELIXIR_LOGIN" },
        ReturnValues: "ALL_OLD",
      }),
    );
    const item = result.Attributes as ElixirLoginItem | undefined;
    if (!item || item.expiresAt < nowSeconds) return undefined;
    return {
      verifier: item.verifier,
      returnTo: item.returnTo,
      pollId: item.pollId,
      starterHash: item.starterHash,
      linkSub: item.linkSub,
      recruiterSub: item.recruiterSub,
      expiresAt: item.expiresAt,
    };
  }

  // A sign-in Elixir already proved, for the Drop account it resolved to.
  // Nothing is mailed: only the token handed to the browser can burn it.
  async saveProvenMagicLink(
    tokenHash: string,
    link: {
      sub: string;
      email: string;
      expiresAt: number;
      pollId?: string;
      starterHash?: string;
      recruiterSub?: string;
    },
  ): Promise<void> {
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `MAGIC#${tokenHash}`,
          sk: "MAGIC",
          email: link.email,
          sub: link.sub,
          expiresAt: link.expiresAt,
          source: "elixir",
          ...(link.pollId ? { pollId: link.pollId } : {}),
          ...(link.starterHash ? { starterHash: link.starterHash } : {}),
          ...(link.recruiterSub ? { recruiterSub: link.recruiterSub } : {}),
        } satisfies MagicItem,
      }),
    );
  }

  // The Drop account an Elixir account signs in to, if one is recorded.
  async getElixirIdentity(accountId: string): Promise<string | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: elixirIdentityKey(accountId),
        ConsistentRead: true,
      }),
    );
    const item = result.Item as ElixirIdentityItem | undefined;
    return typeof item?.dropSub === "string" ? item.dropSub : undefined;
  }

  // Bind a profile to its Elixir account: the pointer and the profile's own
  // `elixirAccountId` in one transaction, plus (at a sign-in) the fresh
  // connection Elixir described. One Elixir account names one Drop account
  // and a profile belongs to one Elixir account; a write that would break
  // either is refused, never overwritten. Re-binding the same pair is a
  // no-op that keeps the first linkedAt.
  async bindElixirAccount(
    sub: string,
    accountId: string,
    link?: ElixirLink,
  ): Promise<ElixirBindOutcome> {
    const now = new Date().toISOString();
    const linkSet = link
      ? ", #elixir = :elixir, #elixirVerified = :verified"
      : "";
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: elixirIdentityKey(accountId),
                UpdateExpression:
                  "SET dropSub = :sub, linkedAt = if_not_exists(linkedAt, :now)",
                ConditionExpression:
                  "attribute_not_exists(pk) OR dropSub = :sub",
                ExpressionAttributeValues: { ":sub": sub, ":now": now },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: profileKey(sub),
                UpdateExpression: `SET #account = :account, #updatedAt = :now${linkSet}`,
                ConditionExpression:
                  "attribute_exists(pk) AND (attribute_not_exists(#account) OR #account = :account)",
                ExpressionAttributeNames: {
                  "#account": "elixirAccountId",
                  "#updatedAt": "updatedAt",
                  ...(link
                    ? {
                        "#elixir": "elixir",
                        "#elixirVerified": "elixirVerified",
                      }
                    : {}),
                },
                ExpressionAttributeValues: {
                  ":account": accountId,
                  ":now": now,
                  ...(link
                    ? {
                        ":elixir": link,
                        ":verified": Boolean(link.verified && link.playerTag),
                      }
                    : {}),
                },
              },
            },
          ],
        }),
      );
      return "bound";
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      const reasons =
        (error as { CancellationReasons?: { Code?: string }[] })
          .CancellationReasons ?? [];
      if (reasons[0]?.Code === "ConditionalCheckFailed")
        return "elixir_account_in_use";
      if (reasons[1]?.Code === "ConditionalCheckFailed") {
        const profile = await this.getProfile(sub);
        return profile ? "elixir_account_mismatch" : "missing_profile";
      }
      throw error;
    }
  }

  // Drop a pointer, but only while it still names this Drop account: a stale
  // pointer (its profile is gone) and account deletion both use this, and
  // neither may remove a pointer someone else's sign-in just wrote.
  async releaseElixirIdentity(accountId: string, sub: string): Promise<void> {
    try {
      await client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: elixirIdentityKey(accountId),
          ConditionExpression: "dropSub = :sub",
          ExpressionAttributeValues: { ":sub": sub },
        }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "ConditionalCheckFailedException"
      )
        throw error;
    }
  }

  // A connection for an account that does not exist yet: written by the
  // Elixir callback, applied by the redemption that creates the profile.
  async savePendingElixirLink(
    sub: string,
    link: ElixirLink,
    expiresAt: number,
    identity?: ElixirIdentity,
  ): Promise<void> {
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `ELIXIR_PENDING#${sub}`,
          sk: "ELIXIR_PENDING",
          link,
          ...(identity ? { identity } : {}),
          expiresAt,
          // Names this write, so a redemption removes only the item it read.
          pendingId: randomUUID(),
        },
      }),
    );
  }

  // Read, not taken: the redemption removes it only once the binding it
  // carries has been decided, so a transient failure leaves it for the retry.
  async peekPendingElixirLink(
    sub: string,
    nowSeconds: number,
  ): Promise<
    | { link: ElixirLink; identity?: ElixirIdentity; pendingId?: string }
    | undefined
  > {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `ELIXIR_PENDING#${sub}`, sk: "ELIXIR_PENDING" },
        ConsistentRead: true,
      }),
    );
    const item = result.Item as
      | {
          link?: ElixirLink;
          identity?: ElixirIdentity;
          expiresAt?: number;
          pendingId?: string;
        }
      | undefined;
    if (!item?.link || (item.expiresAt ?? 0) < nowSeconds) return undefined;
    return {
      link: item.link,
      ...(item.identity ? { identity: item.identity } : {}),
      ...(item.pendingId ? { pendingId: item.pendingId } : {}),
    };
  }

  // Removes the item the redemption read and nothing newer: a later callback
  // for the same account may have replaced it, and its own redemption needs it.
  async clearPendingElixirLink(sub: string, pendingId?: string): Promise<void> {
    try {
      await client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk: `ELIXIR_PENDING#${sub}`, sk: "ELIXIR_PENDING" },
          ...(pendingId
            ? {
                ConditionExpression: "pendingId = :pendingId",
                ExpressionAttributeValues: { ":pendingId": pendingId },
              }
            : { ConditionExpression: "attribute_not_exists(pendingId)" }),
        }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "ConditionalCheckFailedException"
      )
        throw error;
    }
  }

  // What Drop shows for a signed-in person, from their Elixir account
  // (elixir-identity.ts): the primary player's name, or none, and the
  // profile image's card when Elixir says. The first time, the made-up name
  // and Player Card the profile had (and a tag the migration clears) are kept
  // in `legacyIdentity`, never overwritten, so the change can be undone.
  async applyElixirIdentity(
    sub: string,
    identity: ElixirIdentity,
    before?: Pick<
      PlayerProfile,
      "publicName" | "favoriteCardId" | "identityFromElixirAt" | "playerTag"
    >,
    // The one-time migration writes only a profile no sign-in has reached
    // since its scan: a newer sign-in's identity is never overwritten. It
    // also clears a tag that is not the stored primary player's, in the
    // same conditional write.
    options: { firstTimeOnly?: boolean; clearPlayerTag?: boolean } = {},
  ): Promise<PlayerProfile> {
    const now = new Date().toISOString();
    const names: Record<string, string> = {
      "#updatedAt": "updatedAt",
      "#from": "identityFromElixirAt",
      "#publicName": "publicName",
    };
    const values: Record<string, unknown> = { ":now": now };
    const sets = ["#updatedAt = :now", "#from = :now"];
    const removes: string[] = [];
    const legacy =
      before && !before.identityFromElixirAt
        ? {
            ...(before.publicName ? { publicName: before.publicName } : {}),
            ...(before.favoriteCardId !== undefined
              ? { favoriteCardId: before.favoriteCardId }
              : {}),
            ...(options.clearPlayerTag && before.playerTag
              ? { playerTag: before.playerTag }
              : {}),
          }
        : undefined;
    if (legacy && Object.keys(legacy).length) {
      names["#legacy"] = "legacyIdentity";
      values[":legacy"] = legacy;
      sets.push("#legacy = if_not_exists(#legacy, :legacy)");
    }
    if (identity.primaryName) {
      values[":publicName"] = identity.primaryName;
      sets.push("#publicName = :publicName");
    } else removes.push("#publicName");
    if (options.clearPlayerTag) {
      // The tag, its tag-cluster keys and the verified mark (a mark is
      // about a tag) go together, as in updateProfile.
      names["#playerTag"] = "playerTag";
      names["#gsi2pk"] = "GSI2PK";
      names["#gsi2sk"] = "GSI2SK";
      names["#elixirVerified"] = "elixirVerified";
      removes.push("#playerTag", "#gsi2pk", "#gsi2sk", "#elixirVerified");
    }
    if (identity.avatarCardId !== undefined) {
      names["#card"] = "favoriteCardId";
      if (identity.avatarCardId === null) removes.push("#card");
      else {
        values[":card"] = identity.avatarCardId;
        sets.push("#card = :card");
      }
    }
    const result = await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        UpdateExpression: `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`,
        ConditionExpression: options.firstTimeOnly
          ? "attribute_exists(pk) AND attribute_not_exists(#from)"
          : "attribute_exists(pk)",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      }),
    );
    return result.Attributes as ProfileItem;
  }

  // The Elixir connection on a profile. `elixirVerified` is denormalized so
  // the boards' sparse projection can carry the mark without the block.
  async setElixirLink(sub: string, link: ElixirLink): Promise<PlayerProfile> {
    const result = await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        UpdateExpression:
          "SET #elixir = :elixir, #elixirVerified = :verified, #updatedAt = :updatedAt",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: {
          "#elixir": "elixir",
          "#elixirVerified": "elixirVerified",
          "#updatedAt": "updatedAt",
        },
        ExpressionAttributeValues: {
          ":elixir": link,
          ":verified": Boolean(link.verified && link.playerTag),
          ":updatedAt": new Date().toISOString(),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return result.Attributes as ProfileItem;
  }

  // Read-only validity check so redemption can do its durable work (profile
  // creation) before burning the single-use link; a transient failure then
  // leaves the link redeemable instead of eaten by a 500.
  async peekMagicLink(
    tokenHash: string,
    nowSeconds: number,
  ): Promise<{
    email: string;
    sub?: string;
    pollId?: string;
    starterHash?: string;
    recruiterSub?: string;
    source?: "elixir";
  }> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `MAGIC#${tokenHash}`, sk: "MAGIC" },
        ConsistentRead: true,
      }),
    );
    const item = result.Item as MagicItem | undefined;
    if (!item?.email || item.usedAt || item.expiresAt < nowSeconds) {
      throw new HttpError(
        401,
        "This login link is invalid, expired, or already used.",
        "invalid_magic_link",
      );
    }
    return {
      email: item.email,
      ...(item.sub ? { sub: item.sub } : {}),
      pollId: item.pollId,
      starterHash: item.starterHash,
      recruiterSub: item.recruiterSub,
      ...(item.source ? { source: item.source } : {}),
    };
  }

  async consumeMagicLink(
    tokenHash: string,
    nowSeconds: number,
  ): Promise<string> {
    try {
      const result = await client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: `MAGIC#${tokenHash}`, sk: "MAGIC" },
          UpdateExpression: "SET usedAt = :usedAt",
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(usedAt) AND expiresAt >= :now",
          ExpressionAttributeValues: {
            ":usedAt": new Date().toISOString(),
            ":now": nowSeconds,
          },
          ReturnValues: "ALL_NEW",
        }),
      );
      const item = result.Attributes as MagicItem | undefined;
      if (!item?.email) throw new Error("Magic link record is incomplete");
      return item.email;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      ) {
        throw new HttpError(
          401,
          "This login link is invalid, expired, or already used.",
          "invalid_magic_link",
        );
      }
      throw error;
    }
  }

  async ensureProfile(
    sub: string,
    email: string,
  ): Promise<{ profile: PlayerProfile; created: boolean }> {
    const now = new Date().toISOString();
    const profile: PlayerProfile = {
      sub,
      playerId: randomUUID(),
      email,
      totalGames: 0,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
    };
    for (let attempt = 0; attempt < FIRST_DROP_WRITE_ATTEMPTS; attempt += 1) {
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: FIRST_DROP_COUNTER_KEY,
                  UpdateExpression:
                    "SET claimed = if_not_exists(claimed, :baseline) + :one, #limit = if_not_exists(#limit, :limit), updatedAt = :updatedAt",
                  ConditionExpression:
                    "attribute_not_exists(claimed) OR claimed < :limit",
                  ExpressionAttributeNames: { "#limit": "limit" },
                  ExpressionAttributeValues: {
                    ":baseline": FIRST_DROP_LEGACY_COUNT,
                    ":one": 1,
                    ":limit": FIRST_DROP_LIMIT,
                    ":updatedAt": now,
                  },
                },
              },
              {
                Put: {
                  TableName: this.tableName,
                  Item: {
                    ...profileKey(sub),
                    ...profile,
                    firstDrop: true,
                  } satisfies ProfileItem,
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
            ],
          }),
        );
        return { profile: { ...profile, firstDrop: true }, created: true };
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.name === "TransactionCanceledException"
        ))
          throw error;
      }

      const existing = await this.getProfile(sub);
      if (existing) {
        const claimed = hasFirstDropBadge(existing)
          ? existing
          : await this.claimFirstDropForExisting(existing, now);
        const result = await client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: profileKey(sub),
            UpdateExpression: "SET lastLoginAt = :lastLoginAt",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeValues: { ":lastLoginAt": now },
            ReturnValues: "ALL_NEW",
          }),
        );
        return {
          profile: (result.Attributes as ProfileItem | undefined) ?? {
            ...claimed,
            lastLoginAt: now,
          },
          created: false,
        };
      }

      if ((await this.firstDropClaimCount()) < FIRST_DROP_LIMIT) continue;
      try {
        await client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: { ...profileKey(sub), ...profile } satisfies ProfileItem,
            ConditionExpression: "attribute_not_exists(pk)",
          }),
        );
        return { profile, created: true };
      } catch (error) {
        if (
          error instanceof Error &&
          error.name === "ConditionalCheckFailedException"
        )
          continue;
        throw error;
      }
    }
    throw new Error("Player profile creation remained busy after retries");
  }

  private async firstDropClaimCount(): Promise<number> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: FIRST_DROP_COUNTER_KEY,
        ConsistentRead: true,
      }),
    );
    const claimed = Number(
      (result.Item as FirstDropCounterItem | undefined)?.claimed ??
        FIRST_DROP_LEGACY_COUNT,
    );
    return Number.isFinite(claimed) ? claimed : FIRST_DROP_LEGACY_COUNT;
  }

  private async claimFirstDropForExisting(
    profile: PlayerProfile,
    at: string,
  ): Promise<PlayerProfile> {
    if ((await this.firstDropClaimCount()) >= FIRST_DROP_LIMIT) return profile;
    for (let attempt = 0; attempt < FIRST_DROP_WRITE_ATTEMPTS; attempt += 1) {
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: FIRST_DROP_COUNTER_KEY,
                  UpdateExpression:
                    "SET claimed = if_not_exists(claimed, :baseline) + :one, #limit = if_not_exists(#limit, :limit), updatedAt = :updatedAt",
                  ConditionExpression:
                    "attribute_not_exists(claimed) OR claimed < :limit",
                  ExpressionAttributeNames: { "#limit": "limit" },
                  ExpressionAttributeValues: {
                    ":baseline": FIRST_DROP_LEGACY_COUNT,
                    ":one": 1,
                    ":limit": FIRST_DROP_LIMIT,
                    ":updatedAt": at,
                  },
                },
              },
              {
                Update: {
                  TableName: this.tableName,
                  Key: profileKey(profile.sub),
                  UpdateExpression: "SET firstDrop = :true",
                  ConditionExpression:
                    "attribute_exists(pk) AND attribute_not_exists(firstDrop)",
                  ExpressionAttributeValues: { ":true": true },
                },
              },
            ],
          }),
        );
        return { ...profile, firstDrop: true };
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.name === "TransactionCanceledException"
        ))
          throw error;
      }
      const current = await this.getProfile(profile.sub);
      if (!current) throw new Error("Player profile disappeared during login");
      if (current.firstDrop === true) return current;
      if ((await this.firstDropClaimCount()) >= FIRST_DROP_LIMIT)
        return current;
    }
    throw new Error("First Drop allocation remained busy after retries");
  }

  async getProfile(sub: string): Promise<PlayerProfile | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        ConsistentRead: true,
      }),
    );
    return result.Item as ProfileItem | undefined;
  }

  // Bind a newly requested account to the attributed share owner who brought it in.
  // First valid attribution wins; retries by the same magic link are a no-op.
  async attachRecruiter(
    recruitedSub: string,
    recruiterSub: string,
  ): Promise<boolean> {
    if (recruitedSub === recruiterSub) return false;
    try {
      await client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: profileKey(recruitedSub),
          UpdateExpression: "SET recruitedBy = :recruiter",
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(recruitedBy)",
          ExpressionAttributeValues: { ":recruiter": recruiterSub },
        }),
      );
      return true;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "ConditionalCheckFailedException"
      )
        throw error;
      const profile = await this.getProfile(recruitedSub);
      if (profile?.recruitedBy === recruiterSub) return false;
      return false;
    }
  }

  // A recruit becomes real when the new profile is created, not when an email
  // is merely entered. The recruited profile is the exact-once marker; the
  // recruiter counter increments in the same transaction.
  async creditRecruiter(
    recruitedSub: string,
    creditedAt: string,
  ): Promise<boolean> {
    const recruited = await this.getProfile(recruitedSub);
    const recruiterSub = recruited?.recruitedBy;
    if (!recruiterSub || recruited.recruiterCreditedAt) return false;
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: profileKey(recruitedSub),
                UpdateExpression:
                  "SET recruiterCreditedAt = :creditedAt, updatedAt = :creditedAt",
                ConditionExpression:
                  "recruitedBy = :recruiter AND attribute_not_exists(recruiterCreditedAt)",
                ExpressionAttributeValues: {
                  ":creditedAt": creditedAt,
                  ":recruiter": recruiterSub,
                },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: profileKey(recruiterSub),
                UpdateExpression:
                  "SET updatedAt = :creditedAt ADD recruiterCount :one",
                ConditionExpression: "attribute_exists(pk)",
                ExpressionAttributeValues: {
                  ":creditedAt": creditedAt,
                  ":one": 1,
                },
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      const current = await this.getProfile(recruitedSub);
      if (current?.recruiterCreditedAt) return false;
      if (!current?.recruitedBy) return false;
      throw error;
    }
  }

  async getPublicPlayer(
    playerId: string,
  ): Promise<PublicPlayerLookup | undefined> {
    // GSI3's hash key is shared by the profile and audited CONTROL# correction
    // rows. DynamoDB filters after reading a page, so an empty Items array can
    // still carry a cursor that must be followed to reach the PROFILE row.
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: "GSI3",
          KeyConditionExpression: "playerId = :playerId",
          FilterExpression: "#sk = :profile",
          ExpressionAttributeNames: { "#sk": "sk" },
          ExpressionAttributeValues: {
            ":playerId": playerId,
            ":profile": "PROFILE",
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      const item = result.Items?.find(
        (candidate) =>
          candidate.sk === "PROFILE" &&
          typeof candidate.pk === "string" &&
          candidate.pk.startsWith("PLAYER#") &&
          candidate.playerId === playerId &&
          typeof candidate.totalGames === "number",
      ) as Partial<ProfileItem> | undefined;
      if (item) {
        const sub = item.pk?.slice("PLAYER#".length);
        if (!sub) return undefined;
        // The verified mark is not projected on GSI3 (changing a projection
        // rebuilds the index); one base read fetches the flag alone.
        let elixirVerified = false;
        try {
          const base = await client.send(
            new GetCommand({
              TableName: this.tableName,
              Key: profileKey(sub),
              ProjectionExpression: "elixirVerified",
            }),
          );
          elixirVerified = base.Item?.elixirVerified === true;
        } catch {
          elixirVerified = false;
        }
        return {
          sub,
          player: publicProfile({
            playerId: item.playerId as string,
            publicName: item.publicName,
            favoriteCardId: item.favoriteCardId,
            playerTag: item.playerTag,
            totalGames: item.totalGames as number,
            xp: item.xp,
            elixirVerified,
          }),
        };
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return undefined;
  }

  async putRecruiterInviteAlias(
    profile: Pick<PlayerProfile, "playerId">,
  ): Promise<void> {
    const playerTag = playerReference(profile.playerId).slice(1);
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `RECRUITER#${playerTag}`,
          sk: "INVITE",
          playerId: profile.playerId,
        } satisfies RecruiterInviteItem,
        ConditionExpression: "attribute_not_exists(pk) OR playerId = :playerId",
        ExpressionAttributeValues: {
          ":playerId": profile.playerId,
        },
      }),
    );
  }

  async getRecruiterInvite(
    dropPlayerTag: string,
  ): Promise<PublicPlayerLookup | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `RECRUITER#${dropPlayerTag}`, sk: "INVITE" },
        ConsistentRead: true,
      }),
    );
    const invite = result.Item as RecruiterInviteItem | undefined;
    if (!invite?.playerId) return undefined;
    const player = await this.getPublicPlayer(invite.playerId);
    if (!player || playerReference(player.player.id).slice(1) !== dropPlayerTag)
      return undefined;
    return player;
  }

  // The pseudonymous profile UUID for a subject, used to key the tag cluster
  // index without exposing sub. Projects only playerId.
  private async playerIdFor(sub: string): Promise<string | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        ProjectionExpression: "playerId",
        ConsistentRead: true,
      }),
    );
    return result.Item?.playerId as string | undefined;
  }

  async updateProfile(
    sub: string,
    updates: {
      playerTag?: string;
      clearPlayerTag?: boolean;
      lastOpenedUpdates?: string;
    },
  ): Promise<PlayerProfile> {
    const names: Record<string, string> = { "#updatedAt": "updatedAt" };
    const values: Record<string, unknown> = {
      ":updatedAt": new Date().toISOString(),
    };
    const sets = ["#updatedAt = :updatedAt"];
    const removes: string[] = [];

    if (updates.lastOpenedUpdates !== undefined) {
      names["#lastOpenedUpdates"] = "lastOpenedUpdates";
      values[":lastOpenedUpdates"] = updates.lastOpenedUpdates;
      sets.push("#lastOpenedUpdates = :lastOpenedUpdates");
    }
    if (updates.playerTag !== undefined) {
      names["#playerTag"] = "playerTag";
      values[":playerTag"] = updates.playerTag;
      sets.push("#playerTag = :playerTag");
      // Sparse GSI2 tag cluster (single "TAGGED" partition, one row per tagged
      // account). GSI2SK embeds the pseudonymous playerId — NEVER sub — so an
      // index reader never sees an internal subject key. Only PROFILE items
      // carry these keys, and only while a tag is present.
      const playerId = await this.playerIdFor(sub);
      if (playerId) {
        names["#gsi2pk"] = "GSI2PK";
        names["#gsi2sk"] = "GSI2SK";
        values[":gsi2pk"] = "TAGGED";
        values[":gsi2sk"] = `${updates.playerTag}#${playerId}`;
        sets.push("#gsi2pk = :gsi2pk", "#gsi2sk = :gsi2sk");
      }
    } else if (updates.clearPlayerTag) {
      names["#playerTag"] = "playerTag";
      names["#gsi2pk"] = "GSI2PK";
      names["#gsi2sk"] = "GSI2SK";
      // Clearing the tag removes the tag AND its cluster membership, and
      // with them the verified mark (a mark is about a tag).
      names["#elixirVerified"] = "elixirVerified";
      removes.push("#playerTag", "#gsi2pk", "#gsi2sk", "#elixirVerified");
    }

    const result = await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        UpdateExpression: `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`,
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      }),
    );
    return result.Attributes as ProfileItem;
  }

  async deleteAccount(sub: string): Promise<{ deletedGames: number }> {
    const existing = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        ConsistentRead: true,
      }),
    );
    const profile = existing.Item as ProfileItem | undefined;
    const keys = new Map<string, { pk: string; sk: string }>();
    const runIds = new Set<string>();
    const shareTokens = new Set<string>();
    const runSharePartitions = new Set<string>();
    let lastKey: Record<string, unknown> | undefined;
    if (profile?.playerId) {
      const playerTag = playerReference(profile.playerId).slice(1);
      const inviteKey = { pk: `RECRUITER#${playerTag}`, sk: "INVITE" };
      const invite = await client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: inviteKey,
          ConsistentRead: true,
        }),
      );
      if (invite.Item?.playerId === profile.playerId)
        keys.set(`${inviteKey.pk}\0${inviteKey.sk}`, inviteKey);
    }
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": `PLAYER#${sub}` },
          ExclusiveStartKey: lastKey,
        }),
      );
      for (const item of result.Items ?? []) {
        const key = { pk: String(item.pk), sk: String(item.sk) };
        // The profile shares this partition and is deleted last, below.
        if (key.sk !== profileKey(sub).sk)
          keys.set(`${key.pk}\0${key.sk}`, key);
        if (typeof item.runId === "string") {
          runIds.add(item.runId);
          const runKey = { pk: `RUN#${item.runId}`, sk: "RUN" };
          keys.set(`${runKey.pk}\0${runKey.sk}`, runKey);
        }
        if (typeof item.shareToken === "string")
          shareTokens.add(item.shareToken);
        if (
          typeof item.sharePlayerId === "string" &&
          typeof item.shareRunId === "string"
        ) {
          runSharePartitions.add(
            `SHARE#RUN#${item.sharePlayerId}#${item.shareRunId}`,
          );
          if (
            typeof item.sharePlayerTag === "string" &&
            typeof item.shareRunTag === "string"
          ) {
            const aliasKey = {
              pk: `SHARE#TAG#${item.sharePlayerTag}#${item.shareRunTag}`,
              sk: "SHARE",
            };
            keys.set(`${aliasKey.pk}\0${aliasKey.sk}`, aliasKey);
          }
        }
        if (
          typeof item.sharePlayerId === "string" &&
          typeof item.shareBadgeSlug === "string" &&
          typeof item.shareBadgeRungIndex === "number"
        ) {
          const canonicalKey = {
            pk: `SHARE#BADGE#${item.sharePlayerId}#${item.shareBadgeSlug}#${item.shareBadgeRungIndex}`,
            sk: "SHARE",
          };
          keys.set(`${canonicalKey.pk}\0${canonicalKey.sk}`, canonicalKey);
          if (typeof item.sharePlayerTag === "string") {
            const aliasKey = {
              pk: `SHARE#TAG#${item.sharePlayerTag}#BADGE#${item.shareBadgeSlug}#${item.shareBadgeRungIndex + 1}`,
              sk: "SHARE",
            };
            keys.set(`${aliasKey.pk}\0${aliasKey.sk}`, aliasKey);
          }
        }
        if (
          typeof item.sharePlayerId === "string" &&
          item.shareProfile === true
        ) {
          const canonicalKey = {
            pk: `SHARE#PROFILE#${item.sharePlayerId}`,
            sk: "SHARE",
          };
          keys.set(`${canonicalKey.pk}\0${canonicalKey.sk}`, canonicalKey);
          if (typeof item.sharePlayerTag === "string") {
            const aliasKey = {
              pk: `SHARE#TAG#${item.sharePlayerTag}`,
              sk: "SHARE",
            };
            keys.set(`${aliasKey.pk}\0${aliasKey.sk}`, aliasKey);
          }
        }
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);

    // Minted share links live outside PLAYER# so a stranger can resolve one by
    // token alone. Deletion takes the share AND its per-visitor open markers:
    // a link that outlived the account would keep naming a player who left.
    for (const token of shareTokens) {
      let shareLastKey: Record<string, unknown> | undefined;
      do {
        const result = await client.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: "pk = :pk",
            ProjectionExpression: "pk, sk",
            ExpressionAttributeValues: { ":pk": `SHARE#${token}` },
            ExclusiveStartKey: shareLastKey,
          }),
        );
        for (const item of result.Items ?? []) {
          const key = { pk: String(item.pk), sk: String(item.sk) };
          keys.set(`${key.pk}\0${key.sk}`, key);
        }
        shareLastKey = result.LastEvaluatedKey;
      } while (shareLastKey);
    }

    for (const partition of runSharePartitions) {
      let shareLastKey: Record<string, unknown> | undefined;
      do {
        const result = await client.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: "pk = :pk",
            ProjectionExpression: "pk, sk",
            ExpressionAttributeValues: { ":pk": partition },
            ExclusiveStartKey: shareLastKey,
          }),
        );
        for (const item of result.Items ?? []) {
          const key = { pk: String(item.pk), sk: String(item.sk) };
          keys.set(`${key.pk}\0${key.sk}`, key);
        }
        shareLastKey = result.LastEvaluatedKey;
      } while (shareLastKey);
    }

    // Referee decisions deliberately live outside PLAYER# so the referee can
    // write them without authority over player data. Account deletion still
    // promises a complete sweep, so remove current + audit history for every
    // run discovered in the player's partition.
    for (const runId of runIds) {
      let decisionLastKey: Record<string, unknown> | undefined;
      do {
        const result = await client.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": `REFEREE#${runId}` },
            ExclusiveStartKey: decisionLastKey,
          }),
        );
        for (const item of result.Items ?? []) {
          const key = { pk: String(item.pk), sk: String(item.sk) };
          keys.set(`${key.pk}\0${key.sk}`, key);
        }
        decisionLastKey = result.LastEvaluatedKey;
      } while (decisionLastKey);
    }

    const pending: DocumentWriteRequest[] = [...keys.values()].map((Key) => ({
      DeleteRequest: { Key },
    }));
    let unprocessedAttempts = 0;
    while (pending.length) {
      const batch = pending.splice(0, 25);
      const result = await client.send(
        new BatchWriteCommand({
          RequestItems: { [this.tableName]: batch },
        }),
      );
      const unprocessed = result.UnprocessedItems?.[this.tableName] ?? [];
      if (unprocessed.length) {
        unprocessedAttempts += 1;
        if (unprocessedAttempts > 5)
          throw new Error("Player data deletion did not finish");
        pending.unshift(...unprocessed);
        await new Promise((resolve) =>
          setTimeout(resolve, 25 * 2 ** unprocessedAttempts),
        );
      } else {
        unprocessedAttempts = 0;
      }
    }

    // The cached Clash Royale snapshot for the player's tag goes too: the
    // privacy page promises deletion removes CR-derived data, and any other
    // player sharing the tag simply queues a fresh fetch.
    if (profile?.playerTag) {
      await client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: crProfileKey(profile.playerTag),
        }),
      );
    }

    // The Elixir pointer goes too, so a later sign-in with that Elixir account
    // starts a new Drop account instead of naming a deleted one. Only a
    // pointer that still names this account is removed.
    const elixirAccounts = new Set(
      [profile?.elixirAccountId, profile?.elixir?.accountId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    );
    for (const accountId of elixirAccounts)
      await this.releaseElixirIdentity(accountId, sub);

    // The profile is deleted last so a mid-sweep failure leaves the account
    // intact and the DELETE retryable, rather than orphaning leaderboard rows
    // behind a 500 with no profile left to authenticate the retry.
    await client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
      }),
    );

    return { deletedGames: profile?.totalGames ?? 0 };
  }

  async getCrProfile(tag: string): Promise<CrProfileSnapshot | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: crProfileKey(tag),
        ConsistentRead: true,
      }),
    );
    return result.Item as CrProfileItem | undefined;
  }

  /** The player's name and clan from Elixir's sign-in read, replacing
   * whatever Drop held for the tag. A slower request carrying an older read
   * never overwrites a newer one. */
  async saveCrProfileFromElixir(snapshot: CrProfileSnapshot): Promise<boolean> {
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...crProfileKey(snapshot.tag),
            ...snapshot,
          } satisfies CrProfileItem,
          ConditionExpression:
            "attribute_not_exists(fetchedAt) OR fetchedAt <= :fetchedAt",
          ExpressionAttributeValues: { ":fetchedAt": snapshot.fetchedAt },
        }),
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
  }

  async getCrWarClock(): Promise<StoredCrWarClock | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: crWarClockKey(),
        ConsistentRead: true,
      }),
    );
    return result.Item as CrWarClockItem | undefined;
  }

  async saveCrWarClock(
    clock: Omit<StoredCrWarClock, "updatedAt">,
  ): Promise<boolean> {
    const existing = await this.getCrWarClock();
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...crWarClockKey(),
            ...clock,
            updatedAt: clock.observedAt,
          } satisfies CrWarClockItem,
          // Guard the read-modify-write id derivation: a concurrent save that
          // changed the CR season since our read fails the condition instead
          // of overwriting its id with one derived from stale state.
          ...(existing
            ? {
                ConditionExpression:
                  "observedAt <= :observedAt AND crSeasonId = :readCrSeasonId",
                ExpressionAttributeValues: {
                  ":observedAt": clock.observedAt,
                  ":readCrSeasonId": existing.crSeasonId,
                },
              }
            : {
                ConditionExpression: "attribute_not_exists(observedAt)",
              }),
        }),
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
  }

  async createRun(
    owner: string,
    mode: GameMode,
    challenge: RunChallenge,
    expiresAt: number,
    ranked = true,
    guest = false,
    startCorrelation?: Correlation,
    timelinePlayer?: GamePlayer,
  ): Promise<RunItem> {
    const runId = randomUUID();
    const boardEpoch = boardEpochFor(mode);
    const item: RunItem = {
      pk: `RUN#${runId}`,
      sk: "RUN",
      runId,
      owner,
      mode,
      challenge,
      state: "started",
      startedAt: new Date().toISOString(),
      expiresAt,
      ranked,
      guest,
      ...(boardEpoch ? { boardEpoch } : {}),
      ...(startCorrelation ? { startCorrelation } : {}),
      ...(timelinePlayer ? { timelinePlayer } : {}),
    };
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return item;
  }

  // Server-owned learning telemetry lives in the player partition (so account
  // deletion sweeps it) and is written best-effort after completions.
  // ── Share tokens ─────────────────────────────────────────────────────────

  // Written with a pointer in the player's own partition. The share item has to
  // live outside PLAYER# (a stranger resolves it by token alone, with no
  // subject to key on), and account deletion promises a complete sweep — so the
  // pointer is what lets the sweep find it. Both or neither.
  async putShare(item: ShareItem): Promise<void> {
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: item,
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: {
                pk: `PLAYER#${item.owner}`,
                sk: `SHARE#${item.token}`,
                shareToken: item.token,
                ...(item.kind === "invite" ? {} : { runId: item.runId }),
                mintedAt: item.mintedAt,
              },
            },
          },
        ],
      }),
    );
  }

  async getShare(token: string): Promise<ShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `SHARE#${token}`, sk: "SHARE" },
      }),
    );
    const item = result.Item as Record<string, unknown> | undefined;
    if (!item || item.kind === "invite") return item as ShareItem | undefined;
    return numericSeasonItem(item) as RunShareItem | undefined;
  }

  async getPublishedRunShare(
    playerId: string,
    runId: string,
  ): Promise<PublishedRunShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          pk: `SHARE#RUN#${playerId}#${runId}`,
          sk: "SHARE",
        },
        ConsistentRead: true,
      }),
    );
    return numericSeasonItem(result.Item) as PublishedRunShareItem | undefined;
  }

  async getPublishedRunShareByTags(
    playerTag: string,
    runTag: string,
  ): Promise<PublishedRunShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          pk: `SHARE#TAG#${playerTag}#${runTag}`,
          sk: "SHARE",
        },
        ConsistentRead: true,
      }),
    );
    return numericSeasonItem(result.Item) as PublishedRunShareItem | undefined;
  }

  async putPublishedRunShareAlias(item: PublishedRunShareItem): Promise<void> {
    const playerTag = item.playerTag ?? playerReference(item.playerId).slice(1);
    const runTag = item.runTag ?? runReference(item.runId).slice(1);
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                ...item,
                pk: `SHARE#TAG#${playerTag}#${runTag}`,
                playerTag,
                runTag,
              },
              ConditionExpression:
                "attribute_not_exists(pk) OR (playerId = :playerId AND runId = :runId)",
              ExpressionAttributeValues: {
                ":playerId": item.playerId,
                ":runId": item.runId,
              },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: {
                pk: `PLAYER#${item.owner}`,
                sk: `SHARE#RUN#${item.playerId}#${item.runId}`,
              },
              UpdateExpression:
                "SET sharePlayerTag = :playerTag, shareRunTag = :runTag",
              ConditionExpression: "attribute_exists(pk)",
              ExpressionAttributeValues: {
                ":playerTag": playerTag,
                ":runTag": runTag,
              },
            },
          },
        ],
      }),
    );
  }

  async putPublishedRunShare(item: PublishedRunShareItem): Promise<boolean> {
    const playerTag = item.playerTag ?? playerReference(item.playerId).slice(1);
    const runTag = item.runTag ?? runReference(item.runId).slice(1);
    const taggedItem = { ...item, playerTag, runTag };
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: taggedItem,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...taggedItem,
                  pk: `SHARE#TAG#${playerTag}#${runTag}`,
                },
                ConditionExpression:
                  "attribute_not_exists(pk) OR (playerId = :playerId AND runId = :runId)",
                ExpressionAttributeValues: {
                  ":playerId": item.playerId,
                  ":runId": item.runId,
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: `PLAYER#${item.owner}`,
                  sk: `SHARE#RUN#${item.playerId}#${item.runId}`,
                  sharePlayerId: item.playerId,
                  shareRunId: item.runId,
                  sharePlayerTag: playerTag,
                  shareRunTag: runTag,
                  runId: item.runId,
                  publishedAt: item.publishedAt,
                },
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      )
        return false;
      throw error;
    }
  }

  async getPublishedBadgeShare(
    playerId: string,
    slug: string,
    rungIndex: number,
  ): Promise<PublishedBadgeShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          pk: `SHARE#BADGE#${playerId}#${slug}#${rungIndex}`,
          sk: "SHARE",
        },
        ConsistentRead: true,
      }),
    );
    return result.Item as PublishedBadgeShareItem | undefined;
  }

  async getPublishedBadgeShareByTag(
    playerTag: string,
    slug: string,
    rungNumber: number,
  ): Promise<PublishedBadgeShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          pk: `SHARE#TAG#${playerTag}#BADGE#${slug}#${rungNumber}`,
          sk: "SHARE",
        },
        ConsistentRead: true,
      }),
    );
    return result.Item as PublishedBadgeShareItem | undefined;
  }

  async putPublishedBadgeShare(
    item: PublishedBadgeShareItem,
  ): Promise<boolean> {
    const playerTag = item.playerTag ?? playerReference(item.playerId).slice(1);
    const taggedItem = { ...item, playerTag };
    const rungNumber = item.rungIndex + 1;
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: taggedItem,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...taggedItem,
                  pk: `SHARE#TAG#${playerTag}#BADGE#${item.slug}#${rungNumber}`,
                },
                ConditionExpression:
                  "attribute_not_exists(pk) OR (playerId = :playerId AND slug = :slug AND rungIndex = :rungIndex)",
                ExpressionAttributeValues: {
                  ":playerId": item.playerId,
                  ":slug": item.slug,
                  ":rungIndex": item.rungIndex,
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: `PLAYER#${item.owner}`,
                  sk: `SHARE#BADGE#${item.playerId}#${item.slug}#${item.rungIndex}`,
                  sharePlayerId: item.playerId,
                  sharePlayerTag: playerTag,
                  shareBadgeSlug: item.slug,
                  shareBadgeRungIndex: item.rungIndex,
                  publishedAt: item.publishedAt,
                },
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      )
        return false;
      throw error;
    }
  }

  async getPublishedProfileShare(
    playerId: string,
  ): Promise<PublishedProfileShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `SHARE#PROFILE#${playerId}`, sk: "SHARE" },
        ConsistentRead: true,
      }),
    );
    return result.Item as PublishedProfileShareItem | undefined;
  }

  async getPublishedProfileShareByTag(
    playerTag: string,
  ): Promise<PublishedProfileShareItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `SHARE#TAG#${playerTag}`, sk: "SHARE" },
        ConsistentRead: true,
      }),
    );
    return result.Item as PublishedProfileShareItem | undefined;
  }

  async putPublishedProfileShare(
    item: PublishedProfileShareItem,
  ): Promise<void> {
    const playerTag = item.playerTag ?? playerReference(item.playerId).slice(1);
    const taggedItem = { ...item, playerTag };
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: taggedItem,
              ConditionExpression:
                "attribute_not_exists(pk) OR (playerId = :playerId AND #owner = :owner)",
              ExpressionAttributeNames: { "#owner": "owner" },
              ExpressionAttributeValues: {
                ":playerId": item.playerId,
                ":owner": item.owner,
              },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: { ...taggedItem, pk: `SHARE#TAG#${playerTag}` },
              ConditionExpression:
                "attribute_not_exists(pk) OR (playerId = :playerId AND #owner = :owner)",
              ExpressionAttributeNames: { "#owner": "owner" },
              ExpressionAttributeValues: {
                ":playerId": item.playerId,
                ":owner": item.owner,
              },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: {
                pk: `PLAYER#${item.owner}`,
                sk: `SHARE#PROFILE#${item.playerId}`,
                sharePlayerId: item.playerId,
                sharePlayerTag: playerTag,
                shareProfile: true,
                publishedAt: item.publishedAt,
              },
            },
          },
        ],
      }),
    );
  }

  async creditPublishedRunOpen(
    playerId: string,
    runId: string,
    visitorHash: string,
    cap: number,
  ): Promise<boolean> {
    const key = `SHARE#RUN#${playerId}#${runId}`;
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: key,
            sk: `OPEN#${visitorHash}`,
            openedAt: new Date().toISOString(),
          },
          ConditionExpression: "attribute_not_exists(sk)",
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
    try {
      await client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: key, sk: "SHARE" },
          UpdateExpression: "ADD opens :one",
          ConditionExpression:
            "attribute_exists(pk) AND (attribute_not_exists(opens) OR opens < :cap)",
          ExpressionAttributeValues: { ":one": 1, ":cap": cap },
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
    return true;
  }

  // Credit one distinct open. The conditional put IS the dedupe: a visitor that
  // has already opened this token writes nothing and earns nothing, so a
  // refresh, a preview fetch, and a second tap are all one open. Returns whether
  // credit was granted, so the caller can leave the player's counter alone.
  //
  // The visitor key is a peppered hash of the request, never a raw IP or
  // user-agent — the same rule the referee evidence works under.
  async creditShareOpen(
    token: string,
    visitorHash: string,
    cap: number,
  ): Promise<boolean> {
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: `SHARE#${token}`,
            sk: `OPEN#${visitorHash}`,
            openedAt: new Date().toISOString(),
          },
          ConditionExpression: "attribute_not_exists(sk)",
        }),
      );
    } catch (error) {
      if (
        (error as { name?: string }).name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
    try {
      await client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: `SHARE#${token}`, sk: "SHARE" },
          UpdateExpression: "ADD opens :one",
          ConditionExpression:
            "attribute_exists(pk) AND (attribute_not_exists(opens) OR opens < :cap)",
          ExpressionAttributeValues: { ":one": 1, ":cap": cap },
        }),
      );
    } catch (error) {
      // At the cap the link still opens; it simply stops paying. That is the
      // whole point of the cap, so it is not an error.
      if (
        (error as { name?: string }).name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
    return true;
  }

  // Herald's counter: distinct opens of this player's shared run results.
  // Written best-effort outside any transaction, exactly like learning stats —
  // a counter failure must never break the link a stranger just opened.
  async addHeraldOpens(sub: string, count: number): Promise<void> {
    await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: profileKey(sub),
        UpdateExpression: "ADD heraldOpens :count",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":count": count },
      }),
    );
  }

  async getCardStats(sub: string): Promise<CardStatsMap> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `PLAYER#${sub}`, sk: "CARDSTATS" },
        ConsistentRead: true,
      }),
    );
    return (result.Item?.stats ?? {}) as CardStatsMap;
  }

  async saveCardStats(
    sub: string,
    stats: CardStatsMap,
    updatedAt: string,
  ): Promise<void> {
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `PLAYER#${sub}`,
          sk: "CARDSTATS",
          stats,
          updatedAt,
        },
      }),
    );
  }

  // Badge counters live beside the learning stats in the player partition, so
  // account deletion sweeps them with everything else, and are written
  // best-effort after completions. One item per player: the whole ladder set is
  // derived from these counters, so there is nothing per-badge to store.
  async getBadges(sub: string): Promise<StoredBadgeCounters | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `PLAYER#${sub}`, sk: "BADGES" },
        ConsistentRead: true,
      }),
    );
    const item = result.Item;
    if (!item || typeof item.version !== "number") return undefined;
    return {
      version: item.version,
      values: (item.values ?? {}) as Record<string, number>,
      runsAtRung: (item.runsAtRung ?? {}) as Record<string, number[]>,
      aux: (item.aux ?? {
        modes: [],
        cards: [],
        playedDays: [],
        dayRuns: 0,
      }) as BadgeCounters["aux"],
      earned: (item.earned ?? {}) as Record<string, string[]>,
      ...(item.refereeReconciled === true ? { refereeReconciled: true } : {}),
      ...(typeof item.refereeDecisionRevision === "number"
        ? { refereeDecisionRevision: item.refereeDecisionRevision }
        : {}),
      ...(item.refereeExcludedForward &&
      typeof item.refereeExcludedForward === "object"
        ? {
            refereeExcludedForward:
              item.refereeExcludedForward as BadgeCounters["refereeExcludedForward"],
          }
        : {}),
      ...(typeof item.updatedAt === "string"
        ? { updatedAt: item.updatedAt }
        : {}),
    };
  }

  async saveBadges(
    sub: string,
    counters: BadgeCounters,
    updatedAt: string,
    expected?: { version: number; updatedAt?: string },
  ): Promise<boolean> {
    try {
      await client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: `PLAYER#${sub}`,
            sk: "BADGES",
            version: counters.version,
            values: counters.values,
            runsAtRung: counters.runsAtRung,
            aux: counters.aux,
            earned: counters.earned,
            ...(counters.refereeReconciled ? { refereeReconciled: true } : {}),
            ...(counters.refereeDecisionRevision !== undefined
              ? {
                  refereeDecisionRevision: counters.refereeDecisionRevision,
                }
              : {}),
            ...(counters.refereeExcludedForward
              ? { refereeExcludedForward: counters.refereeExcludedForward }
              : {}),
            updatedAt,
          },
          ConditionExpression: expected
            ? expected.updatedAt
              ? "#version = :expectedVersion AND updatedAt = :expectedUpdatedAt"
              : "#version = :expectedVersion AND attribute_not_exists(updatedAt)"
            : "attribute_not_exists(pk)",
          ...(expected
            ? {
                ExpressionAttributeNames: { "#version": "version" },
                ExpressionAttributeValues: {
                  ":expectedVersion": expected.version,
                  ...(expected.updatedAt
                    ? { ":expectedUpdatedAt": expected.updatedAt }
                    : {}),
                },
              }
            : {}),
        }),
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return false;
      throw error;
    }
  }

  private xpHistoryUpdate(
    sub: string,
    run: XpRunContext,
    award: XpAward,
  ): NonNullable<TransactWriteCommandInput["TransactItems"]>[number] {
    return {
      Update: {
        TableName: this.tableName,
        Key: {
          pk: `PLAYER#${sub}`,
          sk: `RUN#${run.completedAt}#${run.runId}`,
        },
        UpdateExpression:
          "SET xp = if_not_exists(xp, :zero) + :amount, xpAwards = list_append(if_not_exists(xpAwards, :empty), :awards)",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: {
          ":zero": 0,
          ":amount": award.amount,
          ":empty": [],
          ":awards": [award],
        },
      },
    };
  }

  private async xpMarker(
    sub: string,
    sk: string,
  ): Promise<Record<string, unknown> | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `PLAYER#${sub}`, sk },
        ConsistentRead: true,
      }),
    );
    return result.Item as Record<string, unknown> | undefined;
  }

  // Every non-run XP event gets an immutable marker in the player's own
  // partition and the profile increment in the same transaction. A retry sees
  // the marker and returns false, so Lambda/SQS retries can never double-pay.
  async grantXpOnce(
    sub: string,
    key: string,
    award: XpAward,
    awardedAt: string,
    run?: XpRunContext,
    metadata: Record<string, unknown> = {},
  ): Promise<boolean> {
    if (!Number.isInteger(award.amount) || award.amount <= 0) return false;
    const sk = `XP#${key}`;
    const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      {
        Put: {
          TableName: this.tableName,
          Item: {
            ...metadata,
            pk: `PLAYER#${sub}`,
            sk,
            award,
            awardedAt,
            xpRulesVersion: XP_RULES_VERSION,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: profileKey(sub),
          UpdateExpression: "SET updatedAt = :updatedAt ADD xp :amount",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: {
            ":updatedAt": awardedAt,
            ":amount": award.amount,
          },
        },
      },
    ];
    if (run) items.push(this.xpHistoryUpdate(sub, run, award));
    try {
      await client.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException" &&
        (await this.xpMarker(sub, sk))
      )
        return false;
      throw error;
    }
  }

  // A personal-best marker is per run, while the small UTC-day state enforces
  // the three-award cap atomically across tabs and retries.
  async grantDailyPersonalBestXp(
    sub: string,
    day: string,
    run: XpRunContext,
    award: XpAward,
    awardedAt: string,
    dailyLimit: number,
  ): Promise<boolean> {
    const markerSk = `XP#PERSONAL-BEST#${run.runId}`;
    const daySk = `XP-DAY#${day}`;
    const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      {
        Put: {
          TableName: this.tableName,
          Item: {
            pk: `PLAYER#${sub}`,
            sk: markerSk,
            award,
            day,
            runId: run.runId,
            awardedAt,
            xpRulesVersion: XP_RULES_VERSION,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: { pk: `PLAYER#${sub}`, sk: daySk },
          UpdateExpression:
            "SET updatedAt = :updatedAt ADD personalBestAwards :one",
          ConditionExpression:
            "attribute_not_exists(personalBestAwards) OR personalBestAwards < :limit",
          ExpressionAttributeValues: {
            ":updatedAt": awardedAt,
            ":one": 1,
            ":limit": dailyLimit,
          },
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: profileKey(sub),
          UpdateExpression: "SET updatedAt = :updatedAt ADD xp :amount",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: {
            ":updatedAt": awardedAt,
            ":amount": award.amount,
          },
        },
      },
      this.xpHistoryUpdate(sub, run, award),
    ];
    try {
      await client.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      if (await this.xpMarker(sub, markerSk)) return false;
      const dayState = await this.xpMarker(sub, daySk);
      if (
        typeof dayState?.personalBestAwards === "number" &&
        dayState.personalBestAwards >= dailyLimit
      )
        return false;
      throw error;
    }
  }

  async badgeXpKeys(sub: string): Promise<Set<string>> {
    const keys = new Set<string>();
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `PLAYER#${sub}`,
            ":prefix": "XP#BADGE#",
          },
          ProjectionExpression: "sk",
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of result.Items ?? [])
        if (typeof item.sk === "string") keys.add(item.sk.slice(3));
      startKey = result.LastEvaluatedKey;
    } while (startKey);
    return keys;
  }

  // Retroactive badge XP can contain many already-earned rungs. Batch their
  // markers with one profile update (99 markers + 1 update is DynamoDB's
  // transaction ceiling); a concurrent overlap returns false and the caller
  // reloads markers before retrying the remaining set.
  async grantBadgeXpBatch(
    sub: string,
    grants: BadgeXpGrant[],
    awardedAt: string,
    run?: XpRunContext,
  ): Promise<boolean> {
    if (!grants.length) return false;
    if (grants.length > 99) throw new Error("Badge XP batch exceeds 99 rungs");
    const amount = grants.reduce((total, grant) => total + grant.amount, 0);
    const award: XpAward = {
      source: "badge",
      label: grants.length === 1 ? "Badge milestone" : "Badge milestones",
      amount,
    };
    const items: NonNullable<TransactWriteCommandInput["TransactItems"]> =
      grants.map((grant) => ({
        Put: {
          TableName: this.tableName,
          Item: {
            pk: `PLAYER#${sub}`,
            sk: `XP#${grant.key}`,
            award: {
              source: "badge",
              label: "Badge milestone",
              amount: grant.amount,
            } satisfies XpAward,
            badgeSlug: grant.slug,
            rungIndex: grant.rungIndex,
            awardedAt,
            xpRulesVersion: XP_RULES_VERSION,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        },
      }));
    items.push({
      Update: {
        TableName: this.tableName,
        Key: profileKey(sub),
        UpdateExpression: "SET updatedAt = :updatedAt ADD xp :amount",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: {
          ":updatedAt": awardedAt,
          ":amount": amount,
        },
      },
    });
    // A history update consumes one more transaction slot, so run-triggered
    // reconciliation uses at most 98 markers in its caller.
    if (run) items.push(this.xpHistoryUpdate(sub, run, award));
    try {
      await client.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      )
        return false;
      throw error;
    }
  }

  // Atomically records one mode's podium finish and replaces the player's
  // badge bag. The marker makes SQS redelivery and partial season retries a
  // no-op; the badge condition prevents a concurrent run completion from being
  // overwritten by the season job.
  async savePodiumAward(
    sub: string,
    seasonId: number,
    mode: GameMode,
    counters: BadgeCounters,
    awardedAt: string,
    updatedAt: string,
    expected?: { version: number; updatedAt?: string },
  ): Promise<boolean> {
    const badgeCondition = expected
      ? expected.updatedAt
        ? "#version = :expectedVersion AND updatedAt = :expectedUpdatedAt"
        : "#version = :expectedVersion AND attribute_not_exists(updatedAt)"
      : "attribute_not_exists(pk)";
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: `PLAYER#${sub}`,
                  sk: `PODIUM#${seasonId}#${mode}`,
                  seasonId,
                  mode,
                  awardedAt,
                  processedAt: updatedAt,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: `PLAYER#${sub}`,
                  sk: "BADGES",
                  version: counters.version,
                  values: counters.values,
                  runsAtRung: counters.runsAtRung,
                  aux: counters.aux,
                  earned: counters.earned,
                  ...(counters.refereeReconciled
                    ? { refereeReconciled: true }
                    : {}),
                  ...(counters.refereeDecisionRevision !== undefined
                    ? {
                        refereeDecisionRevision:
                          counters.refereeDecisionRevision,
                      }
                    : {}),
                  ...(counters.refereeExcludedForward
                    ? {
                        refereeExcludedForward: counters.refereeExcludedForward,
                      }
                    : {}),
                  updatedAt,
                },
                ConditionExpression: badgeCondition,
                ...(expected
                  ? {
                      ExpressionAttributeNames: { "#version": "version" },
                      ExpressionAttributeValues: {
                        ":expectedVersion": expected.version,
                        ...(expected.updatedAt
                          ? { ":expectedUpdatedAt": expected.updatedAt }
                          : {}),
                      },
                    }
                  : {}),
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (!(
        error instanceof Error && error.name === "TransactionCanceledException"
      ))
        throw error;
      const marker = await client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: {
            pk: `PLAYER#${sub}`,
            sk: `PODIUM#${seasonId}#${mode}`,
          },
          ConsistentRead: true,
        }),
      );
      if (marker.Item) return false;
      throw error;
    }
  }

  // Every recorded run for one player, newest first. This is the authoritative
  // history behind the profile's season drill-down; unlike listRecentRuns it
  // walks every page, so a busy player's season never flattens to the feed's
  // 20-row cap.
  async listRunHistory(sub: string): Promise<
    Array<{
      runId: string;
      mode: string;
      score: number;
      seasonId: number;
      completedAt: string;
      answerCount?: number;
      boardEpoch?: string;
      xp?: number;
      xpAwards?: XpAward[];
      rungs?: string[];
      shareVisual?: RunShareVisual;
    }>
  > {
    const runs: Array<{
      runId: string;
      mode: string;
      score: number;
      seasonId: number;
      completedAt: string;
      answerCount?: number;
      boardEpoch?: string;
      xp?: number;
      xpAwards?: XpAward[];
      rungs?: string[];
      shareVisual?: RunShareVisual;
    }> = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
          ExpressionAttributeValues: {
            ":pk": `PLAYER#${sub}`,
            ":sk": "RUN#",
          },
          ProjectionExpression:
            "runId, #mode, score, seasonId, completedAt, answerCount, boardEpoch, xp, xpAwards, rungs, shareVisual",
          ExpressionAttributeNames: { "#mode": "mode" },
          ScanIndexForward: false,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const seasonId = seasonNumber(item.seasonId);
        if (
          typeof item.runId === "string" &&
          typeof item.mode === "string" &&
          typeof item.score === "number" &&
          seasonId !== undefined &&
          typeof item.completedAt === "string"
        ) {
          runs.push({
            runId: item.runId,
            mode: item.mode,
            score: item.score,
            seasonId,
            completedAt: item.completedAt,
            ...(typeof item.answerCount === "number"
              ? { answerCount: item.answerCount }
              : {}),
            ...(typeof item.xp === "number" ? { xp: item.xp } : {}),
            ...(Array.isArray(item.xpAwards)
              ? { xpAwards: item.xpAwards as XpAward[] }
              : {}),
            ...(Array.isArray(item.rungs) ? { rungs: item.rungs } : {}),
            ...(item.shareVisual && typeof item.shareVisual === "object"
              ? { shareVisual: item.shareVisual as RunShareVisual }
              : {}),
            ...(typeof item.boardEpoch === "string"
              ? { boardEpoch: item.boardEpoch }
              : {}),
          });
        }
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return runs;
  }

  // Every immutable non-run XP award for one player. The mutable
  // XP#PRACTICE carry row has neither award nor awardedAt, so it is ignored.
  // Callers combine these markers with the base awards retained on RUN# rows;
  // run-linked bonuses appear in both places and must not be counted twice.
  async listXpAwardMarkers(sub: string): Promise<XpAwardMarker[]> {
    const markers: XpAwardMarker[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
          ExpressionAttributeValues: {
            ":pk": `PLAYER#${sub}`,
            ":sk": "XP#",
          },
          ProjectionExpression: "award, awardedAt",
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const award = item.award as Partial<XpAward> | undefined;
        if (
          typeof item.awardedAt === "string" &&
          typeof award?.source === "string" &&
          typeof award.label === "string" &&
          Number.isInteger(award.amount) &&
          (award.amount ?? 0) > 0
        )
          markers.push({ award: award as XpAward, awardedAt: item.awardedAt });
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return markers;
  }

  // Every recorded run for one player — the input to a badge backfill.
  // listRecentRuns caps at 20 for the profile feed; this deliberately walks
  // the whole RUN# range instead, because a partial history would compute
  // wrong counters and then store them as if they were complete.
  async listAllRuns(sub: string): Promise<
    Array<{
      mode: string;
      score: number;
      completedAt: string;
      answerCount?: number;
      runId: string;
      boardEpoch?: string;
      xp?: number;
    }>
  > {
    return (await this.listRunHistory(sub)).map(
      ({ runId, mode, score, completedAt, answerCount, boardEpoch, xp }) => ({
        runId,
        mode,
        score,
        completedAt,
        ...(answerCount !== undefined ? { answerCount } : {}),
        ...(boardEpoch !== undefined ? { boardEpoch } : {}),
        ...(xp !== undefined ? { xp } : {}),
      }),
    );
  }

  async getRun(runId: string): Promise<RunItem | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `RUN#${runId}`, sk: "RUN" },
        ConsistentRead: true,
      }),
    );
    const item = result.Item as Record<string, unknown> | undefined;
    if (!item || item.seasonId === undefined)
      return item as RunItem | undefined;
    return numericSeasonItem(item) as RunItem | undefined;
  }

  async getPracticeCheckpoint(
    sub: string,
  ): Promise<PracticeCheckpointMeta | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `PLAYER#${sub}`, sk: "PRACTICE#ACTIVE" },
        ConsistentRead: true,
      }),
    );
    return result.Item as PracticeCheckpointMeta | undefined;
  }

  async savePracticeCheckpoint(input: {
    sub: string;
    runId: string;
    startIndex: number;
    answers: PracticeCheckpointAnswer[];
    reviewQueue: PracticeCheckpointReview[];
    recovered: number;
    updatedAt: string;
    expiresAt: number;
    nowSeconds: number;
  }): Promise<PracticeCheckpointMeta> {
    const pk = `PLAYER#${input.sub}`;
    const chunkIndex = input.startIndex / 20;
    const chunkKey = `${pk}\0PRACTICE#${input.runId}#CHUNK#${String(chunkIndex).padStart(6, "0")}`;
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          startIndex: input.startIndex,
          answers: input.answers,
        }),
      )
      .digest("base64url");
    const chunk: PracticeCheckpointChunk = {
      pk,
      sk: chunkKey.slice(pk.length + 1),
      runId: input.runId,
      startIndex: input.startIndex,
      answers: input.answers,
      digest,
      expiresAt: input.expiresAt,
    };
    const meta: PracticeCheckpointMeta = {
      pk,
      sk: "PRACTICE#ACTIVE",
      runId: input.runId,
      answerCount: input.startIndex + input.answers.length,
      chunkCount: chunkIndex + 1,
      reviewQueue: input.reviewQueue,
      recovered: input.recovered,
      updatedAt: input.updatedAt,
      expiresAt: input.expiresAt,
    };

    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: this.tableName,
                Key: { pk: `RUN#${input.runId}`, sk: "RUN" },
                ConditionExpression:
                  "#state = :started AND #owner = :owner AND expiresAt > :now",
                ExpressionAttributeNames: {
                  "#state": "state",
                  "#owner": "owner",
                },
                ExpressionAttributeValues: {
                  ":started": "started",
                  ":owner": input.sub,
                  ":now": input.nowSeconds,
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: chunk,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: meta,
                ConditionExpression:
                  "attribute_not_exists(pk) OR (runId = :runId AND answerCount = :startIndex) OR expiresAt < :now",
                ExpressionAttributeValues: {
                  ":runId": input.runId,
                  ":startIndex": input.startIndex,
                  ":now": input.nowSeconds,
                },
              },
            },
          ],
        }),
      );
      return meta;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      // A lost response or the same chunk arriving from a second open tab is
      // an ordinary idempotent retry. Accept it only when both the immutable
      // chunk and the active cursor match what this request would have written.
      const [storedMeta, storedChunk] = await Promise.all([
        this.getPracticeCheckpoint(input.sub),
        client.send(
          new GetCommand({
            TableName: this.tableName,
            Key: { pk: chunk.pk, sk: chunk.sk },
            ConsistentRead: true,
          }),
        ),
      ]);
      const existing = storedChunk.Item as PracticeCheckpointChunk | undefined;
      if (
        existing?.digest === digest &&
        storedMeta?.runId === input.runId &&
        storedMeta.answerCount >= meta.answerCount
      )
        return { ...storedMeta, answerCount: meta.answerCount };
      throw new HttpError(
        409,
        "Practice recovery is already ahead of this checkpoint.",
        "practice_checkpoint_conflict",
      );
    }
  }

  async listPracticeCheckpointAnswers(
    sub: string,
    runId: string,
  ): Promise<PracticeCheckpointAnswer[]> {
    const answers: PracticeCheckpointAnswer[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `PLAYER#${sub}`,
            ":prefix": `PRACTICE#${runId}#CHUNK#`,
          },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      const chunks = (page.Items ?? []) as PracticeCheckpointChunk[];
      for (const chunk of chunks) {
        if (
          chunk.startIndex !== answers.length ||
          !Array.isArray(chunk.answers)
        )
          throw new Error("Practice checkpoint chunks are not contiguous");
        answers.push(...chunk.answers);
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return answers;
  }

  async clearPracticeCheckpoint(sub: string, runId: string): Promise<void> {
    try {
      await client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk: `PLAYER#${sub}`, sk: "PRACTICE#ACTIVE" },
          ConditionExpression: "runId = :runId",
          ExpressionAttributeValues: { ":runId": runId },
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return;
      throw error;
    }
  }

  async setRunShareVisual(
    sub: string,
    runId: string,
    completedAt: string,
    visual: RunShareVisual,
  ): Promise<void> {
    await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: `PLAYER#${sub}`, sk: `RUN#${completedAt}#${runId}` },
        UpdateExpression:
          "SET shareVisual = if_not_exists(shareVisual, :visual)",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":visual": visual },
      }),
    );
  }

  async upsertRunReport(input: RunReportInput): Promise<RunReportItem> {
    const contextUpdate = input.context ? ", context = :context" : "";
    const result = await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: "RUN_REPORTS", sk: `REPORT#${input.runId}` },
        UpdateExpression: `SET reportId = if_not_exists(reportId, :reportId), runId = :runId, runReference = :runReference, #mode = :mode, firstReportedAt = if_not_exists(firstReportedAt, :reportedAt), lastReportedAt = :reportedAt, failureCode = :failureCode, failureStatus = :failureStatus, clientBuildId = :clientBuildId, clientOnline = :clientOnline, clientVisibility = :clientVisibility, clientDisplayMode = :clientDisplayMode, runFound = :runFound, runState = :runState, guest = :guest, runAgeSeconds = :runAgeSeconds, expiresAt = :expiresAt${contextUpdate} ADD reportCount :one`,
        ExpressionAttributeNames: {
          "#mode": "mode",
        },
        ExpressionAttributeValues: {
          ":reportId": randomUUID(),
          ":runId": input.runId,
          ":runReference": input.runReference,
          ":mode": input.mode,
          ":reportedAt": input.reportedAt,
          ":failureCode": input.failureCode,
          ":failureStatus": input.failureStatus,
          ":clientBuildId": input.clientBuildId,
          ":clientOnline": input.clientOnline,
          ":clientVisibility": input.clientVisibility,
          ":clientDisplayMode": input.clientDisplayMode,
          ":runFound": input.runFound,
          ":runState": input.runState,
          ":guest": input.guest,
          ":runAgeSeconds": input.runAgeSeconds,
          ":expiresAt": input.expiresAt,
          ":one": 1,
          ...(input.context ? { ":context": input.context } : {}),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return result.Attributes as RunReportItem;
  }

  async rankedAccess(playerId: string): Promise<RankedAccessStatus> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `REFEREE#PLAYER#${playerId}`, sk: "CURRENT" },
        ConsistentRead: true,
      }),
    );
    const decision = result.Item as RankedAccessDecision | undefined;
    return decision?.status === "restricted" ? "restricted" : "allowed";
  }

  async badgeDecisionRevision(playerId: string): Promise<number | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `REFEREE#PLAYER#${playerId}`, sk: "BADGES" },
        ProjectionExpression: "decisionRevision",
        ConsistentRead: true,
      }),
    );
    const revision = result.Item?.decisionRevision;
    return typeof revision === "number" ? revision : undefined;
  }

  async refereeEvidenceForRuns(
    sub: string,
    runIds: string[],
  ): Promise<EvidenceItem[]> {
    const wanted = new Set(runIds);
    if (!wanted.size) return [];
    const evidence: EvidenceItem[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `PLAYER#${sub}`,
            ":prefix": "EVIDENCE#",
          },
          ExclusiveStartKey: startKey,
          ConsistentRead: true,
        }),
      );
      for (const item of result.Items ?? []) {
        if (typeof item.runId === "string" && wanted.has(item.runId))
          evidence.push(item as EvidenceItem);
      }
      if (evidence.length === wanted.size) break;
      startKey = result.LastEvaluatedKey;
    } while (startKey);
    return evidence;
  }

  // Referee-grade evidence, written best-effort by the caller after a recorded
  // ranked completion (accepted or quarantined) or an unscored signed-in
  // attempt. A plain put (no condition): the evidence sk embeds
  // completedAt+runId, so it is unique, and a failed write must never affect the
  // recorded run. Lives under PLAYER#{sub} so account deletion sweeps it.
  async putRefereeEvidence(item: EvidenceItem): Promise<void> {
    await client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
      }),
    );
  }

  async completeRun(
    run: RunItem,
    score: number,
    seasonId: number,
    xp: number | { practiceCards: number },
    tiebreaks?: RunTiebreaks,
    recovery?: RunRecoveryOptions,
  ): Promise<{
    totalGames: number;
    completedAt: string;
    profile: PlayerProfile;
    xpAward: number;
  }> {
    if (typeof xp === "number")
      return this.completeRunAward(
        run,
        score,
        seasonId,
        xp,
        tiebreaks,
        recovery,
      );

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const stored = await this.getPracticeXpState(run.owner);
      const calculated = practiceXpForCards(
        xp.practiceCards,
        stored?.carriedCards ?? 0,
      );
      try {
        return await this.completeRunAward(
          run,
          score,
          seasonId,
          calculated.xp,
          tiebreaks,
          recovery,
          {
            expectedVersion: stored?.version,
            version: (stored?.version ?? 0) + 1,
            cards: (stored?.cards ?? 0) + Math.max(0, xp.practiceCards),
            carriedCards: calculated.carriedCards,
          },
        );
      } catch (error) {
        if (!(error instanceof PracticeXpConflict)) throw error;
      }
    }
    throw new HttpError(
      503,
      "Practice progression is briefly busy. Try again.",
      "practice_xp_busy",
    );
  }

  private async getPracticeXpState(
    sub: string,
  ): Promise<PracticeXpState | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `PLAYER#${sub}`, sk: "XP#PRACTICE" },
        ConsistentRead: true,
      }),
    );
    if (!result.Item) return undefined;
    return {
      version: Number(result.Item.version) || 0,
      cards: Number(result.Item.cards) || 0,
      carriedCards: Number(result.Item.carriedCards) || 0,
    };
  }

  private async completeRunAward(
    run: RunItem,
    score: number,
    seasonId: number,
    xp: number,
    tiebreaks?: RunTiebreaks,
    recovery?: RunRecoveryOptions,
    practiceXp?: PracticeXpWrite,
  ): Promise<{
    totalGames: number;
    completedAt: string;
    profile: PlayerProfile;
    xpAward: number;
  }> {
    const completedAt = recovery?.completedAt ?? new Date().toISOString();
    const writeAt = recovery?.recoveredAt ?? completedAt;
    const ranked = run.ranked !== false;
    const leaderboardEligible = ranked && isLeaderboardEligibleScore(score);
    // The mode's tiebreak values (Survival's cumulative time; Higher/Lower's
    // lives lost then time) ride along on the row for display and for the
    // GSI1SK fallback — the key below is built from the very attributes stored,
    // so the two can never disagree.
    const tiebreakItem = tiebreakAttributes(run.mode, tiebreaks);
    const historyItem = {
      pk: `PLAYER#${run.owner}`,
      sk: `RUN#${completedAt}#${run.runId}`,
      runId: run.runId,
      mode: run.mode,
      score,
      seasonId,
      completedAt,
      playerSub: run.owner,
      ...(run.boardEpoch ? { boardEpoch: run.boardEpoch } : {}),
      ...(run.answerCount !== undefined
        ? { answerCount: run.answerCount }
        : {}),
      // Per-run XP and its source breakdown. Zero-score performance runs omit
      // both; later exact-once bonuses append to this same row.
      ...(xp ? { xp, xpAwards: [runXpAward(run.mode, xp)] } : {}),
      ...tiebreakItem,
      // Historical unranked runs skip the sparse leaderboard index but still
      // count for history, totals, and Trophy Road.
      ...(leaderboardEligible
        ? {
            // Keep a run on the board definition that dealt it. This matters
            // during an epoch deploy: an already-open retired run may finish
            // after the new board becomes current, but it must stay orphaned.
            GSI1PK: leaderboardPartition(seasonId, run.mode, run.boardEpoch),
            GSI1SK: leaderboardSortKey(
              run.mode,
              score,
              completedAt,
              run.owner,
              tiebreakValues(run.mode, tiebreakItem),
            ),
          }
        : {}),
    };
    const runWrite: NonNullable<
      TransactWriteCommandInput["TransactItems"]
    >[number] = recovery?.createRun
      ? {
          Put: {
            TableName: this.tableName,
            Item: {
              ...run,
              state: "completed",
              completedAt,
              score,
              seasonId,
            },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        }
      : {
          Update: {
            TableName: this.tableName,
            Key: { pk: run.pk, sk: run.sk },
            UpdateExpression:
              "SET #state = :completed, completedAt = :completedAt, score = :score, seasonId = :seasonId",
            ConditionExpression: "#state = :started AND #owner = :owner",
            ExpressionAttributeNames: {
              "#state": "state",
              "#owner": "owner",
            },
            ExpressionAttributeValues: {
              ":completed": "completed",
              ":started": "started",
              ":owner": run.owner,
              ":completedAt": completedAt,
              ":score": score,
              ":seasonId": seasonId,
            },
          },
        };
    const transactionItems: NonNullable<
      TransactWriteCommandInput["TransactItems"]
    > = [
      runWrite,
      {
        Update: {
          TableName: this.tableName,
          Key: { pk: "GLOBAL", sk: "STATS" },
          UpdateExpression:
            "SET updatedAt = :updatedAt, trophyRoadGames = if_not_exists(trophyRoadGames, :trophyRoadStart) + :one ADD totalGames :one",
          ExpressionAttributeValues: {
            ":one": 1,
            ":trophyRoadStart": TROPHY_ROAD_STARTING_GAMES,
            ":updatedAt": writeAt,
          },
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: historyItem,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: profileKey(run.owner),
          UpdateExpression:
            "SET updatedAt = :updatedAt ADD totalGames :one, xp :xp",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: {
            ":one": 1,
            ":xp": xp,
            ":updatedAt": writeAt,
          },
        },
      },
    ];

    if (!recovery && run.timelinePlayer && run.gameResult) {
      transactionItems.push({
        Put: {
          TableName: this.tableName,
          Item: gameOutboxItem(
            run.owner,
            run.timelinePlayer,
            run.gameResult,
            completedAt,
          ),
        },
      });
    }
    const practiceXpIndex = practiceXp ? transactionItems.length : -1;
    if (practiceXp) {
      transactionItems.push({
        Put: {
          TableName: this.tableName,
          Item: {
            pk: `PLAYER#${run.owner}`,
            sk: "XP#PRACTICE",
            version: practiceXp.version,
            cards: practiceXp.cards,
            carriedCards: practiceXp.carriedCards,
            updatedAt: writeAt,
          },
          ConditionExpression:
            practiceXp.expectedVersion === undefined
              ? "attribute_not_exists(pk)"
              : "#version = :expectedVersion",
          ...(practiceXp.expectedVersion === undefined
            ? {}
            : {
                ExpressionAttributeNames: { "#version": "version" },
                ExpressionAttributeValues: {
                  ":expectedVersion": practiceXp.expectedVersion,
                },
              }),
        },
      });
    }

    // Recent-activity feed: one ephemeral (TTL'd) row per recorded
    // ranked run, keyed newest-first in the main table (pk = FEED#{season}, sk =
    // ISO ts). The read path applies the same exclusion rule as public boards.
    // The history Put's idempotency condition makes the whole transaction —
    // feed row included — safe to replay. Name/card resolve on read.
    if (ranked && !recovery) {
      transactionItems.push({
        Put: {
          TableName: this.tableName,
          Item: {
            pk: `FEED#${seasonId}`,
            sk: `${completedAt}#${run.runId}`,
            runId: run.runId,
            playerSub: run.owner,
            mode: run.mode,
            score,
            completedAt,
            ...tiebreakItem,
            expiresAt: Math.floor(Date.now() / 1_000) + FEED_TTL_SECONDS,
          },
        },
      });
    }

    // A repair is deliberately absent from the public activity feed and gets
    // a non-identifying audit marker in the same transaction as the canonical
    // run record. The marker makes every follow-up resumable without ever
    // counting the game twice.
    if (recovery) {
      transactionItems.push({
        Put: {
          TableName: this.tableName,
          Item: {
            pk: `RECOVERY#${run.runId}`,
            sk: "RECOVERY",
            runId: run.runId,
            mode: run.mode,
            score,
            seasonId,
            evidenceSk: recovery.evidenceSk,
            reason: recovery.reason,
            recoveredAt: recovery.recoveredAt,
            ...(recovery.practiceEvidence
              ? { practiceEvidence: recovery.practiceEvidence }
              : {}),
          } satisfies RunRecoveryMarker,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      });
    }

    try {
      await client.send(
        new TransactWriteCommand({ TransactItems: transactionItems }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        // Only a failed condition means the run truly cannot be recorded.
        // TransactionConflict/throttling is two players completing at the
        // same instant on the shared stats item — retryable, not "already
        // recorded".
        const reasons =
          (error as { CancellationReasons?: Array<{ Code?: string }> })
            .CancellationReasons ?? [];
        if (
          practiceXpIndex >= 0 &&
          reasons[practiceXpIndex]?.Code === "ConditionalCheckFailed"
        )
          throw new PracticeXpConflict();
        const conditionFailed = reasons.some(
          (reason) => reason?.Code === "ConditionalCheckFailed",
        );
        if (conditionFailed)
          throw new HttpError(
            409,
            "This run was already recorded or is no longer valid.",
            "run_conflict",
          );
        throw new HttpError(
          503,
          "Recording is briefly busy. Try again.",
          "run_record_busy",
        );
      }
      throw error;
    }

    const profile = await this.getProfile(run.owner);
    if (!profile) throw new Error("Completed run profile could not be loaded");
    return {
      totalGames: profile.totalGames,
      completedAt,
      profile,
      xpAward: xp,
    };
  }

  async getRunRecovery(runId: string): Promise<RunRecoveryMarker | undefined> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `RECOVERY#${runId}`, sk: "RECOVERY" },
        ConsistentRead: true,
      }),
    );
    return result.Item as RunRecoveryMarker | undefined;
  }

  // Badge counters are the only non-idempotent post-completion effect for a
  // recovered run. Pair their optimistic write with the recovery marker so a
  // rerun after interruption can prove whether this exact game was folded in.
  async saveRecoveredBadges(
    sub: string,
    runId: string,
    counters: BadgeCounters,
    updatedAt: string,
    expected?: { version: number; updatedAt?: string },
  ): Promise<boolean> {
    const badgeCondition = expected
      ? expected.updatedAt
        ? "#version = :expectedVersion AND updatedAt = :expectedUpdatedAt"
        : "#version = :expectedVersion AND attribute_not_exists(updatedAt)"
      : "attribute_not_exists(pk)";
    try {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: `PLAYER#${sub}`,
                  sk: "BADGES",
                  version: counters.version,
                  values: counters.values,
                  runsAtRung: counters.runsAtRung,
                  aux: counters.aux,
                  earned: counters.earned,
                  ...(counters.refereeReconciled
                    ? { refereeReconciled: true }
                    : {}),
                  ...(counters.refereeDecisionRevision !== undefined
                    ? {
                        refereeDecisionRevision:
                          counters.refereeDecisionRevision,
                      }
                    : {}),
                  ...(counters.refereeExcludedForward
                    ? {
                        refereeExcludedForward: counters.refereeExcludedForward,
                      }
                    : {}),
                  updatedAt,
                },
                ConditionExpression: badgeCondition,
                ...(expected
                  ? {
                      ExpressionAttributeNames: { "#version": "version" },
                      ExpressionAttributeValues: {
                        ":expectedVersion": expected.version,
                        ...(expected.updatedAt
                          ? { ":expectedUpdatedAt": expected.updatedAt }
                          : {}),
                      },
                    }
                  : {}),
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: { pk: `RECOVERY#${runId}`, sk: "RECOVERY" },
                UpdateExpression: "SET badgesAppliedAt = :updatedAt",
                ConditionExpression:
                  "attribute_exists(pk) AND attribute_not_exists(badgesAppliedAt)",
                ExpressionAttributeValues: { ":updatedAt": updatedAt },
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (!(
        error instanceof Error && error.name === "TransactionCanceledException"
      ))
        throw error;
      const marker = await this.getRunRecovery(runId);
      if (marker?.badgesAppliedAt) return true;
      return false;
    }
  }

  async finishRunRecovery(runId: string, recoveredAt: string): Promise<void> {
    await client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: `RECOVERY#${runId}`, sk: "RECOVERY" },
        UpdateExpression:
          "SET recoveryCompletedAt = if_not_exists(recoveryCompletedAt, :recoveredAt)",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_exists(badgesAppliedAt)",
        ExpressionAttributeValues: { ":recoveredAt": recoveredAt },
      }),
    );
  }

  async listRecentRuns(sub: string, limit = 20): Promise<RunRecord[]> {
    const result = await client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `PLAYER#${sub}`,
          ":prefix": "RUN#",
        },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (result.Items ?? []).flatMap((item) => {
      const normalized = numericSeasonItem(item);
      return normalized ? [normalized as unknown as RunRecord] : [];
    });
  }

  // Recent runs — collapse the last 24 hours by player + mode before applying
  // the visible limit. This keeps one enthusiastic player from filling the rail
  // while still letting distinct games tell separate stories. Raw feed rows
  // remain immutable and TTL'd; this is a read-only display projection.
  async recentActivity(
    seasonId: number,
    limit = 8,
  ): Promise<Array<Record<string, unknown>>> {
    const visibleLimit = Math.max(1, Math.min(limit, 25));
    const since = new Date(Date.now() - ACTIVITY_WINDOW_MS).toISOString();
    const items: Array<Record<string, unknown>> = [];
    let cursor: Record<string, unknown> | undefined;

    do {
      const result = await client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND sk >= :since",
          ExpressionAttributeValues: {
            ":pk": `FEED#${seasonId}`,
            ":since": since,
          },
          ScanIndexForward: false,
          Limit: Math.min(
            ACTIVITY_QUERY_PAGE_SIZE,
            ACTIVITY_SCAN_LIMIT - items.length,
          ),
          ...(cursor ? { ExclusiveStartKey: cursor } : {}),
        }),
      );
      const remaining = ACTIVITY_SCAN_LIMIT - items.length;
      items.push(
        ...((result.Items ?? []) as Array<Record<string, unknown>>).slice(
          0,
          remaining,
        ),
      );
      cursor = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor && items.length < ACTIVITY_SCAN_LIMIT);

    const runIds = items.flatMap((item) => {
      if (typeof item.runId === "string" && item.runId) return [item.runId];
      if (typeof item.sk !== "string") return [];
      const separator = item.sk.lastIndexOf("#");
      return separator >= 0 && separator < item.sk.length - 1
        ? [item.sk.slice(separator + 1)]
        : [];
    });
    const decisions = await loadRefereeDecisions(this.tableName, runIds);

    const grouped = new Map<string, ActivityGroup>();
    for (const item of items) {
      const runId =
        typeof item.runId === "string" && item.runId
          ? item.runId
          : typeof item.sk === "string"
            ? item.sk.slice(item.sk.lastIndexOf("#") + 1)
            : "";
      if (
        !runId ||
        isExcludedFromBoards(decisions.get(runId)) ||
        typeof item.playerSub !== "string" ||
        !isGameMode(item.mode) ||
        typeof item.completedAt !== "string" ||
        typeof item.score !== "number" ||
        !Number.isFinite(item.score)
      )
        continue;

      const key = `${item.playerSub}\u0000${item.mode}`;
      const existing = grouped.get(key);
      const candidateTimeMs =
        typeof item.timeMs === "number" && Number.isFinite(item.timeMs)
          ? item.timeMs
          : undefined;
      if (!existing) {
        grouped.set(key, {
          playerSub: item.playerSub,
          mode: item.mode,
          score: item.score,
          achievedAt: item.completedAt,
          runCount: 1,
          ...(candidateTimeMs !== undefined ? { timeMs: candidateTimeMs } : {}),
        });
        continue;
      }

      existing.runCount += 1;
      if (item.completedAt > existing.achievedAt)
        existing.achievedAt = item.completedAt;
      const isBetter =
        MODE_RULES[item.mode].direction === "lower"
          ? item.score < existing.score
          : item.score > existing.score;
      if (isBetter) {
        existing.score = item.score;
        if (candidateTimeMs === undefined) delete existing.timeMs;
        else existing.timeMs = candidateTimeMs;
      }
    }

    const perPlayer = new Map<string, number>();
    const groups = [...grouped.values()]
      .sort((left, right) => right.achievedAt.localeCompare(left.achievedAt))
      .filter((group) => {
        const count = perPlayer.get(group.playerSub) ?? 0;
        if (count >= MAX_ACTIVITY_GROUPS_PER_PLAYER) return false;
        perPlayer.set(group.playerSub, count + 1);
        return true;
      })
      .slice(0, visibleLimit);

    const profiles = await hydratePublicProfiles(this.tableName, [
      ...new Set(groups.map((group) => group.playerSub)),
    ]);
    return groups.map((group, index) => ({
      mode: group.mode,
      score: group.score,
      achievedAt: group.achievedAt,
      runCount: group.runCount,
      ...(group.timeMs !== undefined ? { timeMs: group.timeMs } : {}),
      player: profiles.get(group.playerSub) ?? placeholderPublicProfile(index),
    }));
  }

  // Record one best-ever item per player per ranked mode. Called best-effort
  // AFTER completeRun succeeds (never inside its transaction): a run that is not
  // a new all-time best fails the condition, and that no-op must not roll back
  // the recorded run. Keyed PLAYER#/ALLTIME#mode so there is exactly one row per
  // player per mode (no dedup on read), indexed into the shared leaderboard GSI
  // under the literal "ALLTIME" season id.
  //
  // Returns whether this run became the new best and what it displaced, because
  // two hidden badges (Photo Finish, Cold Open) turn on exactly that — and this
  // conditional write is the only place that already knows it.
  // The badge rungs a recorded run cleared, written onto its history row after
  // completion (best-effort, outside the completeRun transaction) so the run
  // sheet can show what moved. A missing row (an unrecorded run) simply no-ops
  // through the attribute_exists guard.
  async setRunRungs(
    sub: string,
    runId: string,
    completedAt: string,
    slugs: string[],
  ): Promise<void> {
    if (!slugs.length) return;
    try {
      await client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: `PLAYER#${sub}`, sk: `RUN#${completedAt}#${runId}` },
          UpdateExpression: "SET rungs = :rungs",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":rungs": slugs },
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return;
      throw error;
    }
  }

  async updateAllTimeBest(
    run: RunItem,
    score: number,
    tiebreaks: RunTiebreaks | undefined,
    completedAt: string,
  ): Promise<{ improved: boolean; previousScore?: number }> {
    if (
      !isLeaderboardEligibleScore(score) ||
      !isCurrentBoardRun({
        mode: run.mode,
        boardEpoch: run.boardEpoch,
        completedAt,
      })
    )
      return { improved: false };
    const tiebreakItem = tiebreakAttributes(run.mode, tiebreaks);
    const currentPartition = leaderboardPartition("ALLTIME", run.mode);
    const newSk = leaderboardSortKey(
      run.mode,
      score,
      completedAt,
      run.owner,
      tiebreakValues(run.mode, tiebreakItem),
    );
    const sets = [
      "GSI1PK = :gsi1pk",
      "GSI1SK = :newSk",
      "#mode = :mode",
      "score = :score",
      "completedAt = :completedAt",
      "playerSub = :playerSub",
      // The earning run id, so an all-time board entry resolves to the exact run
      // that produced it (season history rows already carry runId).
      "runId = :runId",
    ];
    const values: Record<string, unknown> = {
      ":gsi1pk": currentPartition,
      ":newSk": newSk,
      ":mode": run.mode,
      ":score": score,
      ":completedAt": completedAt,
      ":playerSub": run.owner,
      ":runId": run.runId,
    };
    const boardEpoch = boardEpochFor(run.mode);
    if (boardEpoch) {
      sets.push("boardEpoch = :boardEpoch");
      values[":boardEpoch"] = boardEpoch;
    }
    // The mode's tiebreak values ride along for display and are already folded
    // into the sort key above.
    for (const [field, value] of Object.entries(tiebreakItem)) {
      sets.push(`${field} = :${field}`);
      values[`:${field}`] = value;
    }
    try {
      const result = await client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: `PLAYER#${run.owner}`, sk: `ALLTIME#${run.mode}` },
          UpdateExpression: `SET ${sets.join(", ")}`,
          // A retired board's projection may contain a numerically "better"
          // but incomparable score. Crossing partitions resets the comparison;
          // within the current partition only a genuinely better key wins.
          ConditionExpression:
            "attribute_not_exists(GSI1SK) OR GSI1PK <> :gsi1pk OR :newSk < GSI1SK",
          ExpressionAttributeNames: { "#mode": "mode" },
          ExpressionAttributeValues: values,
          // The displaced row, so the caller can measure the improvement.
          ReturnValues: "ALL_OLD",
        }),
      );
      const previous =
        result.Attributes?.GSI1PK === currentPartition
          ? result.Attributes.score
          : undefined;
      return {
        improved: true,
        ...(typeof previous === "number" ? { previousScore: previous } : {}),
      };
    } catch (error) {
      // Not a new best is the normal case, not an error — swallow it.
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      )
        return { improved: false };
      throw error;
    }
  }

  async wouldLeadAllTime(
    mode: GameMode,
    score: number,
    tiebreaks: RunTiebreaks | undefined,
  ): Promise<boolean> {
    if (!isLeaderboardEligibleScore(score)) return false;
    const leader = await allTimeLeaderboardLeader(this.tableName, mode);
    return (
      !leader || isStrictlyBetterPerformance(mode, score, tiebreaks, leader)
    );
  }

  async wouldLeadSeason(
    mode: GameMode,
    seasonId: number,
    score: number,
    tiebreaks: RunTiebreaks | undefined,
  ): Promise<boolean> {
    if (!isLeaderboardEligibleScore(score)) return false;
    const leader = await seasonLeaderboardLeader(
      this.tableName,
      mode,
      seasonId,
    );
    return (
      !leader || isStrictlyBetterPerformance(mode, score, tiebreaks, leader)
    );
  }

  async refereeDecisions(
    runIds: string[],
  ): Promise<Map<string, RefereeDecision>> {
    return loadRefereeDecisions(this.tableName, runIds);
  }

  // The board read path (season + all-time reconciliation, referee
  // visibility, profile hydration) lives in leaderboards.ts; these stay here
  // so callers keep one repository surface.
  async leaderboard(
    mode: GameMode,
    seasonId: number,
    limit = 50,
  ): Promise<Array<Record<string, unknown>>> {
    return seasonLeaderboard(this.tableName, mode, seasonId, limit);
  }

  async podiumFinishers(mode: GameMode, seasonId: number): Promise<string[]> {
    return (await seasonFinalists(this.tableName, mode, seasonId, 3)).map(
      ({ sub }) => sub,
    );
  }

  async seasonFinalists(
    mode: GameMode,
    seasonId: number,
    limit = 20,
  ): Promise<SeasonFinalist[]> {
    return seasonFinalists(this.tableName, mode, seasonId, limit);
  }

  async allTimeLeaderboard(
    mode: GameMode,
    limit = 50,
  ): Promise<Array<Record<string, unknown>>> {
    return allTimeLeaderboard(this.tableName, mode, limit);
  }

  async clanAllTimeLeaderboard(
    mode: GameMode,
    clanTag: string,
    limit = 50,
  ): Promise<Array<Record<string, unknown>>> {
    return clanAllTimeLeaderboard(this.tableName, mode, clanTag, limit);
  }

  async globalStats(): Promise<{
    trophyRoadGames: number;
  }> {
    const result = await client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: "GLOBAL", sk: "STATS" },
      }),
    );
    return {
      trophyRoadGames: Number(
        result.Item?.trophyRoadGames ?? TROPHY_ROAD_STARTING_GAMES,
      ),
    };
  }
}
