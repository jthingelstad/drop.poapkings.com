import type { HttpRequest } from "../src/http.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
const repository = vi.hoisted(() => ({
  getCrProfile: vi.fn(),
  getProfile: vi.fn(),
  getPublicPlayer: vi.fn(),
  getBadges: vi.fn(),
  getCardStats: vi.fn(),
  badgeDecisionRevision: vi.fn(),
  listAllRuns: vi.fn(),
  listRecentRuns: vi.fn(),
  refereeEvidenceForRuns: vi.fn(),
  saveBadges: vi.fn(),
  useRateLimit: vi.fn(),
  refereeDecisions: vi.fn(async (_runIds?: string[]) => new Map()),
}));
vi.mock("../src/repository.js", () => ({
  Repository: class {
    getCrProfile = repository.getCrProfile;
    getProfile = repository.getProfile;
    getPublicPlayer = repository.getPublicPlayer;
    getBadges = repository.getBadges;
    getCardStats = repository.getCardStats;
    badgeDecisionRevision = repository.badgeDecisionRevision;
    listAllRuns = repository.listAllRuns;
    listRecentRuns = repository.listRecentRuns;
    refereeEvidenceForRuns = repository.refereeEvidenceForRuns;
    saveBadges = repository.saveBadges;
    useRateLimit = repository.useRateLimit;
    refereeDecisions = repository.refereeDecisions;
  },
}));
import { dispatch } from "../src/app.js";
function playerEvent(id: string): HttpRequest {
  const path = `/players/${encodeURIComponent(id)}`;
  return {
    path,
    headers: {},
    method: "GET",
    sourceIp: "127.0.0.1",
    requestId: "request-player",
  } as HttpRequest;
}
describe("GET /players/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TABLE_NAME = "test-table";
    process.env.SESSION_SECRET = "test-session-secret";
    process.env.TELEMETRY_PEPPER = "test-telemetry-pepper";
    process.env.APP_URL = "https://drop.example";
    process.env.CR_REQUEST_QUEUE_URL = "https://sqs.example/requests";
    repository.useRateLimit.mockResolvedValue(undefined);
    repository.getCrProfile.mockResolvedValue(undefined);
    repository.getProfile.mockResolvedValue(undefined);
    repository.getCardStats.mockResolvedValue({});
    repository.badgeDecisionRevision.mockResolvedValue(undefined);
    repository.listAllRuns.mockResolvedValue([]);
    repository.refereeEvidenceForRuns.mockResolvedValue([]);
    repository.saveBadges.mockResolvedValue(true);
    repository.getBadges.mockResolvedValue({
      version: 10,
      refereeReconciled: true,
      values: { clockbreaker: 49 },
      runsAtRung: { clockbreaker: [2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      aux: { modes: [], cards: [], playedDays: [], dayRuns: 0 },
      earned: {
        clockbreaker: ["2026-07-21T17:00:00.000Z", "2026-07-22T17:00:00.000Z"],
      },
    });
    repository.listRecentRuns.mockResolvedValue([
      {
        runId: "run-1",
        mode: "surge",
        score: 52000,
        seasonId: 134,
        completedAt: "2026-07-22T17:00:00.000Z",
        pk: "PLAYER#private-sub",
        sk: "RUN#private",
      },
      {
        runId: "retired-1",
        mode: "identify",
        score: 9,
        seasonId: "2025-10",
        completedAt: "2025-10-01T00:00:00.000Z",
      },
      {
        runId: "practice-1",
        mode: "practice",
        score: 0,
        seasonId: 134,
        completedAt: "2026-07-22T16:00:00.000Z",
      },
    ]);
    repository.getPublicPlayer.mockResolvedValue({
      sub: "private-sub",
      player: {
        id: "player-2",
        publicName: "Royal Ghosted",
        favoriteCardId: 26000050,
        totalGames: 42,
        xp: 900,
        level: 4,
        levelStartGames: 25,
        nextLevelGames: 50,
      },
    });
  });
  it("returns only public identity and sanitized recent runs", async () => {
    const result = await dispatch(playerEvent("player-2"));
    if (!result || typeof result === "string") throw new Error("no result");
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body ?? "{}");
    expect(repository.getPublicPlayer).toHaveBeenCalledWith("player-2");
    expect(repository.listRecentRuns).toHaveBeenCalledWith("private-sub", 10);
    expect(body.player).toMatchObject({
      id: "player-2",
      publicName: "Royal Ghosted",
      totalGames: 42,
    });
    expect(body.player).not.toHaveProperty("email");
    expect(body.player).not.toHaveProperty("sub");
    expect(body).not.toHaveProperty("shareUrl");
    expect(body.badges.badges).toContainEqual(
      expect.objectContaining({ slug: "clockbreaker", rungIndex: 1 }),
    );
    expect(body.recentRuns).toEqual([
      {
        runId: "run-1",
        mode: "surge",
        score: 52000,
        seasonId: 134,
        completedAt: "2026-07-22T17:00:00.000Z",
      },
    ]);
  });
  it("returns Clash player and clan identity without owner-only snapshot data", async () => {
    repository.getPublicPlayer.mockResolvedValue({
      sub: "private-sub",
      player: {
        id: "player-2",
        publicName: "Royal Ghosted",
        playerTag: "#UL2V9QRGO",
        totalGames: 42,
        xp: 900,
        level: 4,
        levelStartGames: 25,
        nextLevelGames: 50,
      },
    });
    repository.getCrProfile.mockResolvedValue({
      tag: "#UL2V9QRGO",
      status: "ready",
      name: "King Thing",
      clan: {
        tag: "#J2RGCRVG",
        name: "POAP KINGS",
        badgeId: 16000000,
        role: "leader",
      },
      accountAge: { days: 2000, years: 5 },
      cards: [{ id: 26000000, name: "Knight" }],
      fetchedAt: "2026-08-07T12:00:00.000Z",
      updatedAt: "2026-08-07T12:00:00.000Z",
    });
    const result = await dispatch(playerEvent("player-2"));
    if (!result || typeof result === "string") throw new Error("no result");
    expect(repository.getCrProfile).toHaveBeenCalledWith("#UL2V9QRGO");
    const body = JSON.parse(result.body ?? "{}");
    expect(body.player.clashRoyale).toEqual({
      tag: "#UL2V9QRGO",
      status: "ready",
      name: "King Thing",
      clan: {
        tag: "#J2RGCRVG",
        name: "POAP KINGS",
        badgeId: 16000000,
        role: "leader",
      },
    });
    expect(body.player.clashRoyale).not.toHaveProperty("accountAge");
    expect(body.player.clashRoyale).not.toHaveProperty("cards");
    expect(body.badges.badges).toContainEqual(
      expect.objectContaining({ slug: "battle-tag", rungIndex: 0 }),
    );
  });
  it("does not expose another player's pending or excluded runs", async () => {
    repository.refereeDecisions.mockResolvedValueOnce(
      new Map([
        [
          "run-1",
          {
            runId: "run-1",
            decidedBy: "integrity-gate",
            visibility: "hidden",
            reason: "private review evidence",
          },
        ],
      ]),
    );
    const result = await dispatch(playerEvent("player-2"));
    if (!result || typeof result === "string") throw new Error("no result");
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body ?? "{}");
    expect(body.recentRuns).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("private review evidence");
  });
  it("returns 404 when the public player id is unknown", async () => {
    repository.getPublicPlayer.mockResolvedValue(undefined);
    const result = await dispatch(playerEvent("missing"));
    if (!result || typeof result === "string") throw new Error("no result");
    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body ?? "{}")).toMatchObject({
      error: { code: "player_not_found" },
    });
    expect(repository.listRecentRuns).not.toHaveBeenCalled();
  });
  it("migrates retired Trade times without losing unrelated badges", async () => {
    repository.getBadges.mockResolvedValue({
      version: 1,
      values: { "sharp-trade": 55.639, podium: 5 },
      runsAtRung: { "sharp-trade": [6, 6, 3, 1, 1, 1, 1, 0, 0] },
      aux: {
        modes: ["trade"],
        cards: [],
        playedDays: ["2026-08-02"],
        dayRuns: 1,
      },
      earned: {
        "sharp-trade": Array(10).fill("2026-08-02T17:25:31.817Z"),
        podium: Array(4).fill("2026-08-03T10:12:48.768Z"),
      },
      updatedAt: "2026-08-05T21:35:48.609Z",
    });
    repository.listAllRuns.mockResolvedValue([
      {
        runId: "old-trade",
        mode: "trade",
        score: 55639,
        completedAt: "2026-07-23T02:10:32.373Z",
      },
      {
        runId: "current-trade",
        mode: "trade",
        score: 67126,
        completedAt: "2026-07-25T16:02:56.616Z",
      },
    ]);
    const result = await dispatch(playerEvent("player-2"));
    if (!result || typeof result === "string") throw new Error("no result");
    const body = JSON.parse(result.body ?? "{}");
    expect(body.badges.backfilled).toBe(true);
    expect(body.badges.badges).toContainEqual(
      expect.objectContaining({
        slug: "sharp-trade",
        value: 67.126,
        rungIndex: 10,
      }),
    );
    expect(body.badges.badges).toContainEqual(
      expect.objectContaining({ slug: "podium", value: 5, rungIndex: 3 }),
    );
    expect(repository.saveBadges).toHaveBeenCalledWith(
      "private-sub",
      expect.objectContaining({ version: 10, refereeReconciled: true }),
      expect.any(String),
      {
        version: 1,
        updatedAt: "2026-08-05T21:35:48.609Z",
      },
    );
  });
  it("reconciles badge counters when a referee excludes an earning run", async () => {
    const excludedAt = "2026-08-12T18:00:00.000Z";
    repository.badgeDecisionRevision.mockResolvedValue(2);
    repository.getBadges.mockResolvedValue({
      version: 5,
      refereeReconciled: true,
      refereeDecisionRevision: 1,
      values: { clockbreaker: 7, "tower-watch": 25 },
      runsAtRung: { clockbreaker: Array(12).fill(1) },
      aux: {
        modes: ["surge"],
        cards: [27000000],
        playedDays: ["2026-08-11", "2026-08-12"],
        dayRuns: 1,
      },
      earned: {
        clockbreaker: Array(12).fill(excludedAt),
        "tower-watch": [excludedAt],
      },
      updatedAt: excludedAt,
    });
    repository.getCardStats.mockResolvedValue({
      "27000000": {
        seen: 25,
        correct: 25,
        missStreak: 0,
        lastSeenAt: excludedAt,
      },
    });
    repository.listAllRuns.mockResolvedValue([
      {
        runId: "visible-run",
        mode: "surge",
        score: 20000,
        completedAt: "2026-08-11T18:00:00.000Z",
        answerCount: 15,
      },
      {
        runId: "excluded-run",
        mode: "surge",
        score: 7000,
        completedAt: excludedAt,
        answerCount: 15,
      },
    ]);
    repository.refereeDecisions.mockImplementation(
      async (runIds?: string[]) =>
        new Map(
          runIds?.includes("excluded-run")
            ? [
                [
                  "excluded-run",
                  {
                    runId: "excluded-run",
                    decidedBy: "fair-play-referee",
                    disposition: "review",
                    visibility: "hidden",
                    decidedAt: "2026-08-13T15:00:00.000Z",
                  },
                ],
              ]
            : [],
        ),
    );
    repository.refereeEvidenceForRuns.mockResolvedValue([
      {
        runId: "excluded-run",
        challenge: { mode: "surge" },
        transcript: {
          answers: [{ cardId: 27000000, guesses: [4] }],
        },
      },
    ]);
    const result = await dispatch(playerEvent("player-2"));
    if (!result || typeof result === "string") throw new Error("no result");
    const body = JSON.parse(result.body ?? "{}");
    expect(body.badges.backfilled).toBe(true);
    expect(body.badges.badges).toContainEqual(
      expect.objectContaining({
        slug: "clockbreaker",
        value: 20,
        rungIndex: 6,
      }),
    );
    expect(body.badges.badges).toContainEqual(
      expect.objectContaining({ slug: "tower-watch", rungIndex: -1 }),
    );
    expect(repository.refereeEvidenceForRuns).toHaveBeenCalledWith(
      "private-sub",
      ["excluded-run"],
    );
    expect(repository.saveBadges).toHaveBeenCalledWith(
      "private-sub",
      expect.objectContaining({
        version: 10,
        refereeReconciled: true,
        refereeDecisionRevision: 2,
      }),
      expect.any(String),
      {
        version: 5,
        updatedAt: excludedAt,
      },
    );
  });
  // Evidence is swept 180 days after the run. The wall used to come back empty
  // from then on for anyone with an excluded run.
  it.each([
    ["swept at its retention", 181, true],
    ["missing inside its retention", 10, false],
  ])(
    "excluded-run evidence %s (%i days old) rebuilds the wall: %s",
    async (_name, daysAgo, rebuilds) => {
      const day = 24 * 60 * 60 * 1000;
      const excludedAt = new Date(Date.now() - daysAgo * day).toISOString();
      repository.badgeDecisionRevision.mockResolvedValue(2);
      repository.getBadges.mockResolvedValue(undefined);
      repository.getCardStats.mockResolvedValue({});
      repository.listAllRuns.mockResolvedValue([
        {
          runId: "visible-run",
          mode: "surge",
          score: 20000,
          completedAt: new Date(Date.now() - 5 * day).toISOString(),
          answerCount: 15,
        },
        {
          runId: "excluded-run",
          mode: "surge",
          score: 7000,
          completedAt: excludedAt,
          answerCount: 15,
        },
      ]);
      repository.refereeDecisions.mockImplementation(
        async (runIds?: string[]) =>
          new Map(
            runIds?.includes("excluded-run")
              ? [
                  [
                    "excluded-run",
                    {
                      runId: "excluded-run",
                      decidedBy: "fair-play-referee",
                      disposition: "review",
                      visibility: "hidden",
                      decidedAt: excludedAt,
                    },
                  ],
                ]
              : [],
          ),
      );
      repository.refereeEvidenceForRuns.mockResolvedValue([]);
      const result = await dispatch(playerEvent("player-2"));
      if (!result || typeof result === "string") throw new Error("no result");
      const { badges } = JSON.parse(result.body ?? "{}").badges;
      if (!rebuilds) {
        expect(badges).toEqual([]);
        return;
      }
      expect(badges).toContainEqual(
        expect.objectContaining({ slug: "clockbreaker", value: 20 }),
      );
    },
  );
});
