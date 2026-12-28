import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeleteCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

const send = vi.hoisted(() => vi.fn());

vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/lib-dynamodb")>();
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: () => ({ send, middlewareStack: { add: vi.fn() } }),
    },
  };
});

import {
  Repository,
  type PublishedBadgeShareItem,
  type PublishedProfileShareItem,
  type PublishedRunShareItem,
  type RunItem,
} from "../src/repository.js";

function awsError(name: string, extra: Record<string, unknown> = {}): Error {
  const error = new Error(name);
  error.name = name;
  return Object.assign(error, extra);
}

const conditionFailed = () => awsError("ConditionalCheckFailedException");
const transactionCanceled = () => awsError("TransactionCanceledException");
const transactionCanceledWith = (CancellationReasons: { Code: string }[]) =>
  awsError("TransactionCanceledException", { CancellationReasons });

const startedRun: RunItem = {
  pk: "RUN#run-1",
  sk: "RUN",
  runId: "run-1",
  owner: "player-sub",
  mode: "surge",
  challenge: { mode: "surge", cardIds: [26000000] },
  state: "started",
  startedAt: "2026-07-18T12:00:00.000Z",
  expiresAt: 1_800_000_000,
};

// Every conditional write in the repository is load-bearing: it is what makes a
// replayed run a no-op, a spent sign-in credential unusable, and a concurrent write
// safe. These cover the failure side of each condition, where the wrong mapping
// is expensive — a retryable contention answered as "already recorded" loses a
// player's game, and the reverse invites a double-record.
describe("repository conditional writes", () => {
  beforeEach(() => {
    send.mockReset();
  });

  it("commits the eligible game's immutable outbox alongside its history, and replays a solved hand without republishing", async () => {
    const player = {
      accountId: "00000000-0000-4000-8000-000000000001",
      playerTag: "#PYY",
    };
    const game = {
      gameId: startedRun.runId,
      mode: startedRun.mode,
      startedAt: startedRun.startedAt,
      score: 1300,
      answers: 1,
      cards: [],
    };
    const repo = new Repository("test-table");
    send
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Item: { totalGames: 1 } });
    const result = await repo.completeRun(
      { ...startedRun, gameResult: game, timelinePlayer: player },
      game.score,
      134,
      1,
    );
    const tx = send.mock.calls[0]![0].input.TransactItems;
    expect(tx).toContainEqual({
      Put: {
        TableName: "test-table",
        Item: expect.objectContaining({
          pk: "PLAYER#player-sub",
          GSI1PK: "GAMEOUT",
          event: {
            version: 1,
            type: "drop.game.completed",
            ...player,
            ...game,
            completedAt: result.completedAt,
          },
        }),
      },
    });
    send
      .mockReset()
      .mockRejectedValueOnce(transactionCanceled())
      .mockResolvedValueOnce({ Item: { completedAt: result.completedAt } });
    expect(
      await repo.recordExactTen("player-sub", player, {
        ...game,
        mode: "exact-ten",
      }),
    ).toEqual(result.completedAt);
    expect(send.mock.calls[1]![0].input.ConsistentRead).toBe(true);
  });

  it("maps a failed run condition to a 409, not a retry", async () => {
    send.mockRejectedValueOnce(
      awsError("TransactionCanceledException", {
        CancellationReasons: [
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
      }),
    );

    await expect(
      new Repository("test-table").completeRun(startedRun, 12.3, 134, 45),
    ).rejects.toMatchObject({ statusCode: 409, code: "run_conflict" });
  });

  it("maps transaction contention to a retryable 503", async () => {
    // Two players finishing in the same instant collide on the shared
    // GLOBAL#STATS item. That is contention, not a spent run.
    send.mockRejectedValueOnce(
      awsError("TransactionCanceledException", {
        CancellationReasons: [{ Code: "TransactionConflict" }],
      }),
    );

    await expect(
      new Repository("test-table").completeRun(startedRun, 12.3, 134, 45),
    ).rejects.toMatchObject({ statusCode: 503, code: "run_record_busy" });
  });

  it("rethrows an unrecognized transaction failure untranslated", async () => {
    send.mockRejectedValueOnce(awsError("ProvisionedThroughputExceeded"));

    await expect(
      new Repository("test-table").completeRun(startedRun, 12.3, 134, 45),
    ).rejects.toMatchObject({ name: "ProvisionedThroughputExceeded" });
  });

  it("fails loudly when the profile vanishes under a recorded run", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});

    await expect(
      new Repository("test-table").completeRun(startedRun, 12.3, 134, 45),
    ).rejects.toThrow("Completed run profile could not be loaded");
  });

  it("rejects a spent or expired magic link with 401, never 500", async () => {
    send.mockRejectedValueOnce(conditionFailed());

    await expect(
      new Repository("test-table").consumeMagicLink("token-hash", 1_800_000),
    ).rejects.toMatchObject({
      statusCode: 401,
      code: "invalid_magic_link",
    });
  });

  it("stores an Elixir-proven sign-in for the account it resolved to", async () => {
    send.mockResolvedValueOnce({});

    await new Repository("test-table").saveProvenMagicLink("token-hash", {
      sub: "drop-sub",
      email: "player@example.com",
      expiresAt: 1_900_000,
      pollId: "poll-id",
      recruiterSub: "recruiter-sub",
    });

    const command = send.mock.calls[0]?.[0];
    expect(command.input.Item).toEqual({
      pk: "MAGIC#token-hash",
      sk: "MAGIC",
      email: "player@example.com",
      sub: "drop-sub",
      expiresAt: 1_900_000,
      source: "elixir",
      pollId: "poll-id",
      recruiterSub: "recruiter-sub",
    });
  });

  it("binds an Elixir account: the pointer and the profile's identity in one transaction", async () => {
    send.mockResolvedValueOnce({});

    await expect(
      new Repository("test-table").bindElixirAccount("drop-sub", "acct-1"),
    ).resolves.toBe("bound");

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    const [pointer, profile] = command.input.TransactItems;
    expect(pointer.Update).toMatchObject({
      Key: { pk: "ELIXIR#acct-1", sk: "DROP" },
      ConditionExpression: "attribute_not_exists(pk) OR dropSub = :sub",
      ExpressionAttributeValues: { ":sub": "drop-sub" },
    });
    // Re-binding the same pair keeps the first linkedAt.
    expect(pointer.Update.UpdateExpression).toContain("if_not_exists(linkedAt");
    expect(profile.Update).toMatchObject({
      Key: { pk: "PLAYER#drop-sub", sk: "PROFILE" },
      ExpressionAttributeValues: { ":account": "acct-1" },
    });
    expect(profile.Update.ConditionExpression).toBe(
      "attribute_exists(pk) AND (attribute_not_exists(#account) OR #account = :account)",
    );
    // No connection was supplied, so none is written.
    expect(profile.Update.UpdateExpression).not.toContain("#elixir");
  });

  it("writes the connection with the binding when a sign-in supplies one", async () => {
    send.mockResolvedValueOnce({});
    const link = {
      accountId: "acct-1",
      linkedAt: "2026-10-12T00:00:00.000Z",
      checkedAt: "2026-10-12T00:00:00.000Z",
      playerTag: "#20JJJ2CCRU",
      verified: true,
      candidates: [],
    };

    await new Repository("test-table").bindElixirAccount(
      "drop-sub",
      "acct-1",
      link,
    );

    const profile = send.mock.calls[0]?.[0].input.TransactItems[1].Update;
    expect(profile.UpdateExpression).toContain("#elixir = :elixir");
    expect(profile.ExpressionAttributeValues).toMatchObject({
      ":elixir": link,
      ":verified": true,
    });
  });

  it("refuses, never overwrites, a pointer or profile bound elsewhere", async () => {
    const repository = new Repository("test-table");
    send.mockRejectedValueOnce(
      transactionCanceledWith([
        { Code: "ConditionalCheckFailed" },
        { Code: "None" },
      ]),
    );
    await expect(
      repository.bindElixirAccount("drop-sub", "acct-1"),
    ).resolves.toBe("elixir_account_in_use");

    send
      .mockRejectedValueOnce(
        transactionCanceledWith([
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]),
      )
      .mockResolvedValueOnce({
        Item: { sub: "drop-sub", elixirAccountId: "acct-2" },
      });
    await expect(
      repository.bindElixirAccount("drop-sub", "acct-1"),
    ).resolves.toBe("elixir_account_mismatch");

    send
      .mockRejectedValueOnce(
        transactionCanceledWith([
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]),
      )
      .mockResolvedValueOnce({});
    await expect(
      repository.bindElixirAccount("drop-sub", "acct-1"),
    ).resolves.toBe("missing_profile");

    send.mockRejectedValueOnce(
      transactionCanceledWith([
        { Code: "TransactionConflict" },
        { Code: "None" },
      ]),
    );
    await expect(
      repository.bindElixirAccount("drop-sub", "acct-1"),
    ).rejects.toMatchObject({ name: "TransactionCanceledException" });
  });

  it("releases a pointer only while it still names the account", async () => {
    const repository = new Repository("test-table");
    send.mockResolvedValueOnce({});
    await repository.releaseElixirIdentity("acct-1", "drop-sub");
    expect(send.mock.calls[0]?.[0].input).toMatchObject({
      Key: { pk: "ELIXIR#acct-1", sk: "DROP" },
      ConditionExpression: "dropSub = :sub",
      ExpressionAttributeValues: { ":sub": "drop-sub" },
    });

    send.mockRejectedValueOnce(conditionFailed());
    await expect(
      repository.releaseElixirIdentity("acct-1", "drop-sub"),
    ).resolves.toBeUndefined();
  });

  it("removes only the pending Elixir link a redemption read, never a newer callback's", async () => {
    const repository = new Repository("test-table");
    const link = {
      accountId: "acct-1",
      linkedAt: "2026-10-12T00:00:00.000Z",
      checkedAt: "2026-10-12T00:00:00.000Z",
      verified: false,
      candidates: [],
    };
    send.mockResolvedValueOnce({});
    await repository.savePendingElixirLink("drop-sub", link, 2_000);
    const written = send.mock.calls[0]?.[0].input.Item;
    expect(written).toMatchObject({ pk: "ELIXIR_PENDING#drop-sub", link });
    expect(typeof written.pendingId).toBe("string");

    send.mockResolvedValueOnce({ Item: written });
    await expect(
      repository.peekPendingElixirLink("drop-sub", 1_000),
    ).resolves.toEqual({ link, pendingId: written.pendingId });
    send.mockResolvedValueOnce({ Item: written });
    await expect(
      repository.peekPendingElixirLink("drop-sub", 3_000),
    ).resolves.toBeUndefined();

    send.mockResolvedValueOnce({});
    await repository.clearPendingElixirLink("drop-sub", written.pendingId);
    expect(send.mock.calls[3]?.[0].input).toMatchObject({
      Key: { pk: "ELIXIR_PENDING#drop-sub", sk: "ELIXIR_PENDING" },
      ConditionExpression: "pendingId = :pendingId",
      ExpressionAttributeValues: { ":pendingId": written.pendingId },
    });
    // Replaced by a later callback: the delete is refused, quietly.
    send.mockRejectedValueOnce(conditionFailed());
    await expect(
      repository.clearPendingElixirLink("drop-sub", written.pendingId),
    ).resolves.toBeUndefined();
    // An item written before ids existed is removed only while it has none.
    send.mockResolvedValueOnce({});
    await repository.clearPendingElixirLink("drop-sub");
    expect(send.mock.calls[5]?.[0].input.ConditionExpression).toBe(
      "attribute_not_exists(pendingId)",
    );
    send.mockRejectedValueOnce(
      awsError("ProvisionedThroughputExceededException"),
    );
    await expect(
      repository.clearPendingElixirLink("drop-sub", written.pendingId),
    ).rejects.toThrow("ProvisionedThroughputExceededException");
  });

  it("refuses to redeem a link that was already used", async () => {
    send.mockResolvedValueOnce({
      Item: {
        pk: "MAGIC#hash",
        sk: "MAGIC",
        email: "player@example.com",
        expiresAt: 1_900_000,
        usedAt: "2026-07-18T12:00:00.000Z",
      },
    });

    await expect(
      new Repository("test-table").peekMagicLink("hash", 1_800_000),
    ).rejects.toMatchObject({ statusCode: 401, code: "invalid_magic_link" });
  });

  it("refuses to redeem a link that has expired", async () => {
    send.mockResolvedValueOnce({
      Item: {
        pk: "MAGIC#hash",
        sk: "MAGIC",
        email: "player@example.com",
        expiresAt: 1_700_000,
      },
    });

    await expect(
      new Repository("test-table").peekMagicLink("hash", 1_800_000),
    ).rejects.toMatchObject({ statusCode: 401, code: "invalid_magic_link" });
  });

  it("returns a valid link's account, email, poll id, recruiter attribution and source", async () => {
    send.mockResolvedValueOnce({
      Item: {
        pk: "MAGIC#hash",
        sk: "MAGIC",
        email: "player@example.com",
        expiresAt: 1_900_000,
        sub: "drop-sub",
        pollId: "poll-id",
        recruiterSub: "recruiter-sub",
        source: "elixir",
      },
    });

    await expect(
      new Repository("test-table").peekMagicLink("hash", 1_800_000),
    ).resolves.toEqual({
      email: "player@example.com",
      sub: "drop-sub",
      pollId: "poll-id",
      recruiterSub: "recruiter-sub",
      source: "elixir",
    });
  });

  it("attaches the first recruiter without allowing self-attribution", async () => {
    const repository = new Repository("test-table");
    send.mockResolvedValueOnce({});

    await expect(
      repository.attachRecruiter("recruited-sub", "recruiter-sub"),
    ).resolves.toBe(true);
    await expect(
      repository.attachRecruiter("same-sub", "same-sub"),
    ).resolves.toBe(false);

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(UpdateCommand);
    if (!(command instanceof UpdateCommand))
      throw new Error("Expected recruiter attribution update");
    expect(command.input).toMatchObject({
      Key: { pk: "PLAYER#recruited-sub", sk: "PROFILE" },
      ConditionExpression:
        "attribute_exists(pk) AND attribute_not_exists(recruitedBy)",
      ExpressionAttributeValues: { ":recruiter": "recruiter-sub" },
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("credits a recruit once with the marker and counter in one transaction", async () => {
    send
      .mockResolvedValueOnce({
        Item: { sub: "recruited-sub", recruitedBy: "recruiter-sub" },
      })
      .mockResolvedValueOnce({});

    await expect(
      new Repository("test-table").creditRecruiter(
        "recruited-sub",
        "2026-08-21T12:00:00.000Z",
      ),
    ).resolves.toBe(true);

    const command = send.mock.calls[1]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Expected recruiter credit transaction");
    expect(command.input.TransactItems).toEqual([
      expect.objectContaining({
        Update: expect.objectContaining({
          Key: { pk: "PLAYER#recruited-sub", sk: "PROFILE" },
          ConditionExpression:
            "recruitedBy = :recruiter AND attribute_not_exists(recruiterCreditedAt)",
        }),
      }),
      expect.objectContaining({
        Update: expect.objectContaining({
          Key: { pk: "PLAYER#recruiter-sub", sk: "PROFILE" },
          UpdateExpression:
            "SET updatedAt = :creditedAt ADD recruiterCount :one",
        }),
      }),
    ]);
  });

  it("indexes an invitation for account deletion without inventing a run", async () => {
    send.mockResolvedValueOnce({});

    await new Repository("test-table").putShare({
      pk: "SHARE#AB2CD3",
      sk: "SHARE",
      token: "AB2CD3",
      kind: "invite",
      owner: "player-sub",
      destination: "home",
      mintedAt: "2026-08-22T12:00:00.000Z",
    });

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Expected share pointer transaction");
    expect(command.input.TransactItems?.[1]).toEqual({
      Put: expect.objectContaining({
        Item: {
          pk: "PLAYER#player-sub",
          sk: "SHARE#AB2CD3",
          shareToken: "AB2CD3",
          mintedAt: "2026-08-22T12:00:00.000Z",
        },
      }),
    });
  });

  it("publishes canonical IDs, public tags, and the deletion pointer atomically", async () => {
    send.mockResolvedValueOnce({});
    const share: PublishedRunShareItem = {
      pk: "SHARE#RUN#11111111-1111-4111-8111-111111111111#22222222-2222-4222-8222-222222222222",
      sk: "SHARE",
      kind: "published-run",
      owner: "player-sub",
      playerId: "11111111-1111-4111-8111-111111111111",
      runId: "22222222-2222-4222-8222-222222222222",
      mode: "surge",
      score: 17_412,
      seasonId: 135,
      completedAt: "2026-08-23T12:00:00.000Z",
      publishedAt: "2026-08-23T12:01:00.000Z",
      player: {
        id: "11111111-1111-4111-8111-111111111111",
        publicName: "Drop King",
        xp: 900,
        totalGames: 40,
      },
    };

    await expect(
      new Repository("test-table").putPublishedRunShare(share),
    ).resolves.toBe(true);

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Expected published-share transaction");
    const items = command.input.TransactItems ?? [];
    expect(items).toHaveLength(3);
    const canonical = items[0]?.Put?.Item as Record<string, unknown>;
    const alias = items[1]?.Put?.Item as Record<string, unknown>;
    expect(canonical.pk).toBe(share.pk);
    expect(canonical.playerTag).toMatch(/^P[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(canonical.runTag).toMatch(/^D[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(alias.pk).toBe(
      `SHARE#TAG#${canonical.playerTag as string}#${canonical.runTag as string}`,
    );
    expect(items[2]?.Put?.Item).toMatchObject({
      pk: "PLAYER#player-sub",
      sharePlayerId: share.playerId,
      shareRunId: share.runId,
      sharePlayerTag: canonical.playerTag,
      shareRunTag: canonical.runTag,
    });
  });

  it("backfills a public-tag alias and deletion metadata for an older share", async () => {
    send.mockResolvedValueOnce({});
    const share: PublishedRunShareItem = {
      pk: "SHARE#RUN#11111111-1111-4111-8111-111111111111#22222222-2222-4222-8222-222222222222",
      sk: "SHARE",
      kind: "published-run",
      owner: "player-sub",
      playerId: "11111111-1111-4111-8111-111111111111",
      runId: "22222222-2222-4222-8222-222222222222",
      mode: "surge",
      score: 17_412,
      seasonId: 135,
      completedAt: "2026-08-23T12:00:00.000Z",
      publishedAt: "2026-08-23T12:01:00.000Z",
      player: {
        id: "11111111-1111-4111-8111-111111111111",
        publicName: "Drop King",
        xp: 900,
        totalGames: 40,
      },
    };

    await new Repository("test-table").putPublishedRunShareAlias(share);

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Expected published-share alias transaction");
    expect(command.input.TransactItems).toHaveLength(2);
    expect(command.input.TransactItems?.[0]?.Put?.Item?.pk).toMatch(
      /^SHARE#TAG#P[0-9A-HJKMNP-TV-Z]{10}#D[0-9A-HJKMNP-TV-Z]{10}$/,
    );
    expect(command.input.TransactItems?.[1]?.Update).toMatchObject({
      Key: {
        pk: "PLAYER#player-sub",
        sk: `SHARE#RUN#${share.playerId}#${share.runId}`,
      },
      UpdateExpression:
        "SET sharePlayerTag = :playerTag, shareRunTag = :runTag",
      ConditionExpression: "attribute_exists(pk)",
    });
  });

  it("publishes a badge rung, its public tag alias, and deletion pointer atomically", async () => {
    send.mockResolvedValueOnce({});
    const share: PublishedBadgeShareItem = {
      pk: "SHARE#BADGE#11111111-1111-4111-8111-111111111111#clockbreaker#3",
      sk: "SHARE",
      kind: "published-badge",
      owner: "player-sub",
      playerId: "11111111-1111-4111-8111-111111111111",
      slug: "clockbreaker",
      rungIndex: 3,
      publishedAt: "2026-08-23T12:01:00.000Z",
      player: {
        id: "11111111-1111-4111-8111-111111111111",
        publicName: "Drop King",
        xp: 900,
        totalGames: 40,
      },
      badge: {
        name: "Clockbreaker",
        tier: "copper",
        chip: "35s",
        milestone: 35,
        rungCount: 12,
        earnedAt: "2026-08-23T12:00:00.000Z",
        requirement: "Fastest Surge run",
      },
    };

    await expect(
      new Repository("test-table").putPublishedBadgeShare(share),
    ).resolves.toBe(true);

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Expected published-badge transaction");
    const items = command.input.TransactItems ?? [];
    expect(items).toHaveLength(3);
    const canonical = items[0]?.Put?.Item as Record<string, unknown>;
    expect(canonical.playerTag).toMatch(/^P[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(items[1]?.Put?.Item?.pk).toBe(
      `SHARE#TAG#${canonical.playerTag as string}#BADGE#clockbreaker#4`,
    );
    expect(items[2]?.Put?.Item).toMatchObject({
      pk: "PLAYER#player-sub",
      sk: `SHARE#BADGE#${share.playerId}#clockbreaker#3`,
      sharePlayerId: share.playerId,
      sharePlayerTag: canonical.playerTag,
      shareBadgeSlug: "clockbreaker",
      shareBadgeRungIndex: 3,
    });
  });

  it("refreshes a profile, its public tag alias, and deletion pointer atomically", async () => {
    send.mockResolvedValueOnce({});
    const share: PublishedProfileShareItem = {
      pk: "SHARE#PROFILE#11111111-1111-4111-8111-111111111111",
      sk: "SHARE",
      kind: "published-profile",
      owner: "player-sub",
      playerId: "11111111-1111-4111-8111-111111111111",
      publishedAt: "2026-08-23T12:01:00.000Z",
      player: {
        id: "11111111-1111-4111-8111-111111111111",
        publicName: "Drop King",
        xp: 900,
        totalGames: 40,
      },
      arena: 8,
      badgeCount: 1,
      badges: [
        {
          slug: "clockbreaker",
          name: "Clockbreaker",
          tier: "copper",
          chip: "35s",
        },
      ],
    };

    await new Repository("test-table").putPublishedProfileShare(share);

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Expected published-profile transaction");
    const items = command.input.TransactItems ?? [];
    expect(items).toHaveLength(3);
    const canonical = items[0]?.Put?.Item as Record<string, unknown>;
    expect(canonical.playerTag).toMatch(/^P[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(items[1]?.Put?.Item?.pk).toBe(
      `SHARE#TAG#${canonical.playerTag as string}`,
    );
    expect(items[2]?.Put?.Item).toMatchObject({
      pk: "PLAYER#player-sub",
      sk: `SHARE#PROFILE#${share.playerId}`,
      sharePlayerId: share.playerId,
      sharePlayerTag: canonical.playerTag,
      shareProfile: true,
    });
  });

  it("does not credit a recruit whose exact-once marker already exists", async () => {
    send.mockResolvedValueOnce({
      Item: {
        sub: "recruited-sub",
        recruitedBy: "recruiter-sub",
        recruiterCreditedAt: "2026-08-21T12:00:00.000Z",
      },
    });

    await expect(
      new Repository("test-table").creditRecruiter(
        "recruited-sub",
        "2026-08-22T12:00:00.000Z",
      ),
    ).resolves.toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it("atomically allocates First Drop when creating an eligible profile", async () => {
    send.mockResolvedValueOnce({});

    const login = await new Repository("test-table").ensureProfile(
      "player-sub",
      "player@example.com",
    );

    expect(login).toMatchObject({
      created: true,
      profile: { firstDrop: true },
    });
    const transaction = send.mock.calls[0]?.[0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    if (!(transaction instanceof TransactWriteCommand))
      throw new Error("Expected the First Drop allocation transaction");
    expect(transaction.input.TransactItems).toHaveLength(2);
    expect(transaction.input.TransactItems?.[0]?.Update).toMatchObject({
      Key: { pk: "SYSTEM#FIRST_DROP", sk: "COUNTER" },
      ConditionExpression: "attribute_not_exists(claimed) OR claimed < :limit",
      ExpressionAttributeValues: expect.objectContaining({
        ":baseline": 25,
        ":limit": 100,
      }),
    });
    expect(transaction.input.TransactItems?.[1]?.Put?.Item).toMatchObject({
      pk: "PLAYER#player-sub",
      sk: "PROFILE",
      firstDrop: true,
    });
  });

  it("treats a lost create race as a returning legacy player", async () => {
    send
      .mockRejectedValueOnce(transactionCanceled())
      .mockResolvedValueOnce({
        Item: {
          sub: "player-sub",
          playerId: "existing-player",
          email: "player@example.com",
          totalGames: 12,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-07-01T00:00:00.000Z",
        },
      })
      .mockResolvedValueOnce({
        Attributes: {
          sub: "player-sub",
          playerId: "existing-player",
          email: "player@example.com",
          totalGames: 12,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-07-01T00:00:00.000Z",
          lastLoginAt: "2026-08-13T00:00:00.000Z",
        },
      });

    const login = await new Repository("test-table").ensureProfile(
      "player-sub",
      "player@example.com",
    );

    expect(login.created).toBe(false);
    expect(login.profile.playerId).toBe("existing-player");
    const loginUpdate = send.mock.calls[2]?.[0];
    expect(loginUpdate).toBeInstanceOf(UpdateCommand);
    if (!(loginUpdate instanceof UpdateCommand))
      throw new Error("Expected the returning-player login timestamp update");
    expect(loginUpdate.input.UpdateExpression).toBe(
      "SET lastLoginAt = :lastLoginAt",
    );
  });

  it("retries a contended First Drop allocation while slots remain", async () => {
    send
      .mockRejectedValueOnce(transactionCanceled())
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Item: { claimed: 99 } })
      .mockResolvedValueOnce({});

    await expect(
      new Repository("test-table").ensureProfile(
        "player-sub",
        "player@example.com",
      ),
    ).resolves.toMatchObject({ created: true, profile: { firstDrop: true } });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("creates a normal profile without consuming a slot after the first 100", async () => {
    send
      .mockRejectedValueOnce(transactionCanceled())
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Item: { claimed: 100 } })
      .mockResolvedValueOnce({});

    const login = await new Repository("test-table").ensureProfile(
      "player-sub",
      "player@example.com",
    );

    expect(login.created).toBe(true);
    expect(login.profile.firstDrop).toBeUndefined();
    expect(send.mock.calls[3]?.[0]?.constructor.name).toBe("PutCommand");
  });

  it("allocates a rollout-gap account exactly once on its next login", async () => {
    const existing = {
      sub: "player-sub",
      playerId: "existing-player",
      email: "player@example.com",
      totalGames: 0,
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
    };
    send
      .mockRejectedValueOnce(transactionCanceled())
      .mockResolvedValueOnce({ Item: existing })
      .mockResolvedValueOnce({ Item: { claimed: 25 } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Attributes: { ...existing, firstDrop: true } });

    const login = await new Repository("test-table").ensureProfile(
      "player-sub",
      "player@example.com",
    );

    expect(login).toMatchObject({
      created: false,
      profile: { firstDrop: true },
    });
    expect(send.mock.calls[3]?.[0]).toBeInstanceOf(TransactWriteCommand);
  });

  it("hands an expired poll session back as nothing", async () => {
    send.mockResolvedValueOnce({
      Attributes: {
        starterHash: "starter",
        session: { token: "session-token", expiresAt: "2026-07-18" },
        expiresAt: 1_700_000,
      },
    });

    await expect(
      new Repository("test-table").takePollSession(
        "poll-id",
        "starter",
        1_800_000,
      ),
    ).resolves.toBeUndefined();
  });

  it("takes a poll session by deleting it, for its starting browser only", async () => {
    const session = { token: "session-token", expiresAt: "2026-07-18" };
    send.mockResolvedValueOnce({
      Attributes: { starterHash: "starter", session, expiresAt: 1_900_000 },
    });

    await expect(
      new Repository("test-table").takePollSession(
        "poll-id",
        "starter",
        1_800_000,
      ),
    ).resolves.toEqual({ session });
    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(DeleteCommand);
    expect(command.input).toMatchObject({
      Key: { pk: "POLL#poll-id", sk: "POLL" },
      ConditionExpression: "starterHash = :starter",
      ExpressionAttributeValues: { ":starter": "starter" },
      ReturnValues: "ALL_OLD",
    });
  });

  it("hands nothing to a browser the poll session does not belong to, or once it is taken", async () => {
    send.mockRejectedValueOnce(
      Object.assign(new Error("no"), {
        name: "ConditionalCheckFailedException",
      }),
    );

    await expect(
      new Repository("test-table").takePollSession(
        "poll-id",
        "someone-else",
        1_800_000,
      ),
    ).resolves.toBeUndefined();
  });

  it("stops a request that has burned its rate-limit budget", async () => {
    send.mockResolvedValueOnce({ Attributes: { requestCount: 6 } });

    await expect(
      new Repository("test-table").useRateLimit("magic-email", "sub", 5, 3_600),
    ).rejects.toMatchObject({ statusCode: 429, code: "rate_limited" });
  });

  it("lets a request inside its budget through", async () => {
    send.mockResolvedValueOnce({ Attributes: { requestCount: 5 } });

    await expect(
      new Repository("test-table").useRateLimit("magic-email", "sub", 5, 3_600),
    ).resolves.toBeUndefined();
  });

  it("keys the referee tag cluster by playerId and never by sub", async () => {
    send
      .mockResolvedValueOnce({ Item: { playerId: "public-player-id" } })
      .mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });

    await new Repository("test-table").updateProfile("player-sub", {
      playerTag: "#ABC123",
    });

    const update = send.mock.calls[1]?.[0].input;
    expect(update.ExpressionAttributeValues[":gsi2sk"]).toBe(
      "#ABC123#public-player-id",
    );
    // GSI2 projects the sort key; it may never carry the subject key.
    expect(JSON.stringify(update.ExpressionAttributeValues)).not.toContain(
      "player-sub",
    );
  });

  it("drops the tag and its cluster membership together", async () => {
    send.mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });

    await new Repository("test-table").updateProfile("player-sub", {
      clearPlayerTag: true,
    });

    const update = send.mock.calls[0]?.[0].input;
    expect(update.UpdateExpression).toContain(
      "REMOVE #playerTag, #gsi2pk, #gsi2sk",
    );
  });

  it("writes Elixir's name and picture, keeping the made-up identity once and never over a kept one", async () => {
    send.mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });
    await new Repository("test-table").applyElixirIdentity(
      "player-sub",
      { primaryName: "Sample Primary", avatarCardId: 28000000 },
      { publicName: "Pancake Patrol", favoriteCardId: 26000018 },
    );
    const first = send.mock.calls[0]?.[0].input;
    expect(first.UpdateExpression).toContain(
      "#legacy = if_not_exists(#legacy, :legacy)",
    );
    expect(first.ExpressionAttributeValues[":legacy"]).toEqual({
      publicName: "Pancake Patrol",
      favoriteCardId: 26000018,
    });
    expect(first.ExpressionAttributeValues[":publicName"]).toBe(
      "Sample Primary",
    );
    expect(first.ExpressionAttributeValues[":card"]).toBe(28000000);
    expect(first.ConditionExpression).toBe("attribute_exists(pk)");

    // Already from Elixir: nothing is kept again. No verified primary removes
    // the name; a picture Elixir does not mention is left as it is.
    send.mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });
    await new Repository("test-table").applyElixirIdentity(
      "player-sub",
      {},
      {
        publicName: "Sample Primary",
        identityFromElixirAt: "2026-11-14T00:00:00.000Z",
      },
    );
    const second = send.mock.calls[1]?.[0].input;
    expect(second.UpdateExpression).not.toContain("#legacy");
    expect(second.UpdateExpression).toContain("REMOVE #publicName");
    expect(second.ExpressionAttributeNames["#card"]).toBeUndefined();

    send.mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });
    await new Repository("test-table").applyElixirIdentity("player-sub", {
      primaryName: "Sample Primary",
      avatarCardId: null,
    });
    const third = send.mock.calls[2]?.[0].input;
    expect(third.UpdateExpression).toContain("REMOVE #card");
  });

  it("writes the migration's identity: no name, no picture, the typed tag gone, all kept once", async () => {
    send.mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });
    await new Repository("test-table").applyElixirIdentity(
      "player-sub",
      { avatarCardId: null },
      {
        publicName: "Pancake Patrol",
        favoriteCardId: 26000018,
        playerTag: "#2PYQ0C",
      },
      { firstTimeOnly: true, clearPlayerTag: true },
    );
    const update = send.mock.calls[0]?.[0].input;
    expect(update.ConditionExpression).toBe(
      "attribute_exists(pk) AND attribute_not_exists(#from)",
    );
    expect(update.ExpressionAttributeValues[":legacy"]).toEqual({
      publicName: "Pancake Patrol",
      favoriteCardId: 26000018,
      playerTag: "#2PYQ0C",
    });
    expect(update.UpdateExpression).toContain(
      "REMOVE #publicName, #playerTag, #gsi2pk, #gsi2sk, #elixirVerified, #card",
    );

    // A tag the migration keeps is neither removed nor copied.
    send.mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });
    await new Repository("test-table").applyElixirIdentity(
      "player-sub",
      { primaryName: "Sample Primary", avatarCardId: null },
      { publicName: "Pancake Patrol", playerTag: "#20JJJ2CCRU" },
      { firstTimeOnly: true, clearPlayerTag: false },
    );
    const kept = send.mock.calls[1]?.[0].input;
    expect(kept.UpdateExpression).not.toContain("#playerTag");
    expect(kept.ExpressionAttributeValues[":legacy"]).toEqual({
      publicName: "Pancake Patrol",
    });
    expect(kept.ExpressionAttributeValues[":publicName"]).toBe(
      "Sample Primary",
    );
  });

  it("skips the cluster keys when the profile has no playerId yet", async () => {
    send
      .mockResolvedValueOnce({ Item: {} })
      .mockResolvedValueOnce({ Attributes: { sub: "player-sub" } });

    await new Repository("test-table").updateProfile("player-sub", {
      playerTag: "#ABC123",
    });

    const update = send.mock.calls[1]?.[0].input;
    expect(update.ExpressionAttributeValues[":gsi2sk"]).toBeUndefined();
    expect(update.UpdateExpression).toContain("#playerTag = :playerTag");
  });

  it("ignores an older sign-in read instead of overwriting a newer one", async () => {
    send.mockRejectedValueOnce(conditionFailed());

    await expect(
      new Repository("test-table").saveCrProfileFromElixir({
        tag: "#ABC123",
        status: "ready",
        name: "Player",
        fetchedAt: "2026-07-18T12:00:00.000Z",
        updatedAt: "2026-07-18T12:00:00.000Z",
      }),
    ).resolves.toBe(false);
    const put = send.mock.calls[0]?.[0].input;
    expect(put.ConditionExpression).toBe(
      "attribute_not_exists(fetchedAt) OR fetchedAt <= :fetchedAt",
    );
  });

  it("rejects a war clock save that raced another observation", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          crSeasonId: 135,
          observedAt: "2026-07-18T12:00:00.000Z",
          seasonStartsAt: "2026-07-01T10:00:00.000Z",
        },
      })
      .mockRejectedValueOnce(conditionFailed());

    await expect(
      new Repository("test-table").saveCrWarClock({
        crSeasonId: 135,
        sectionIndex: 2,
        periodIndex: 10,
        periodType: "warDay",
        seasonStartsAt: "2026-07-01T10:00:00.000Z",
        observedAt: "2026-07-18T13:00:00.000Z",
        sourceClanTag: "#J2RGCRVG",
      }),
    ).resolves.toBe(false);
  });

  it("ignores a public player row that is not a real profile", async () => {
    send.mockResolvedValueOnce({
      Items: [{ pk: "PLAYER#sub", sk: "RUN#2026", playerId: "p-1" }],
    });

    await expect(
      new Repository("test-table").getPublicPlayer("p-1"),
    ).resolves.toBeUndefined();
  });

  it("returns nothing when the pseudonymous id matches no one", async () => {
    send.mockResolvedValueOnce({ Items: [] });

    await expect(
      new Repository("test-table").getPublicPlayer("missing"),
    ).resolves.toBeUndefined();
  });

  it("retries the deletion sweep's unprocessed items", async () => {
    send
      .mockResolvedValueOnce({ Item: { totalGames: 3, playerTag: undefined } })
      .mockResolvedValueOnce({
        Items: [{ pk: "PLAYER#sub", sk: "GAME#recall" }],
      })
      .mockResolvedValueOnce({
        UnprocessedItems: {
          "test-table": [
            { DeleteRequest: { Key: { pk: "PLAYER#sub", sk: "GAME#recall" } } },
          ],
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const result = await new Repository("test-table").deleteAccount("sub");

    expect(result).toEqual({ deletedGames: 3 });
    // The unprocessed batch was written again before the profile delete.
    expect(send).toHaveBeenCalledTimes(5);
    for (const [command] of send.mock.calls)
      expect(JSON.stringify(command.input)).not.toContain("SYSTEM#FIRST_DROP");
  });

  it("refuses to report a half-finished deletion as done", async () => {
    send
      .mockResolvedValueOnce({ Item: { totalGames: 3 } })
      .mockResolvedValueOnce({
        Items: [{ pk: "PLAYER#sub", sk: "GAME#recall" }],
      })
      .mockResolvedValue({
        UnprocessedItems: {
          "test-table": [
            { DeleteRequest: { Key: { pk: "PLAYER#sub", sk: "GAME#recall" } } },
          ],
        },
      });

    await expect(
      new Repository("test-table").deleteAccount("sub"),
    ).rejects.toThrow("Player data deletion did not finish");
  });
});
