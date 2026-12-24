const enqueueRefresh = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../src/refresh-jobs.js", () => ({ enqueueRefresh }));
import type { HttpRequest, HttpResponse } from "../src/http.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signToken } from "../src/signing.js";
import { emailSubject } from "../src/validation.js";
import { sha256 } from "../src/routes/context.js";
const repository = vi.hoisted(() => ({
  attachRecruiter: vi.fn(),
  bindElixirAccount: vi.fn(),
  applyElixirIdentity: vi.fn(),
  creditRecruiter: vi.fn(),
  completeRun: vi.fn(),
  consumeMagicLink: vi.fn(),
  ensureProfile: vi.fn(),
  getCardStats: vi.fn(async () => ({})),
  getCrProfile: vi.fn(),
  getCrWarClock: vi.fn(),
  getProfile: vi.fn(),
  getPublishedBadgeShare: vi.fn(),
  getPublishedProfileShare: vi.fn(),
  getPublishedRunShare: vi.fn(),
  getRecruiterInvite: vi.fn(),
  getRun: vi.fn(),
  getShare: vi.fn(),
  listRecentRuns: vi.fn(),
  peekMagicLink: vi.fn(),
  savePollSession: vi.fn(),
  peekPendingElixirLink: vi.fn(),
  clearPendingElixirLink: vi.fn(),
  putRecruiterInviteAlias: vi.fn(),
  updateProfile: vi.fn(),
  useRateLimit: vi.fn(),
  wouldLeadAllTime: vi.fn(async () => false),
  wouldLeadSeason: vi.fn(async () => false),
  rankedAccess: vi.fn(async () => "allowed" as const),
  refereeDecisions: vi.fn(async () => new Map()),
}));
vi.mock("../src/repository.js", () => ({
  Repository: class {
    attachRecruiter = repository.attachRecruiter;
    bindElixirAccount = repository.bindElixirAccount;
    applyElixirIdentity = repository.applyElixirIdentity;
    creditRecruiter = repository.creditRecruiter;
    completeRun = repository.completeRun;
    consumeMagicLink = repository.consumeMagicLink;
    ensureProfile = repository.ensureProfile;
    getCardStats = repository.getCardStats;
    getCrProfile = repository.getCrProfile;
    getCrWarClock = repository.getCrWarClock;
    getProfile = repository.getProfile;
    getPublishedBadgeShare = repository.getPublishedBadgeShare;
    getPublishedProfileShare = repository.getPublishedProfileShare;
    getPublishedRunShare = repository.getPublishedRunShare;
    getRecruiterInvite = repository.getRecruiterInvite;
    getRun = repository.getRun;
    getShare = repository.getShare;
    listRecentRuns = repository.listRecentRuns;
    peekMagicLink = repository.peekMagicLink;
    savePollSession = repository.savePollSession;
    peekPendingElixirLink = repository.peekPendingElixirLink;
    clearPendingElixirLink = repository.clearPendingElixirLink;
    putRecruiterInviteAlias = repository.putRecruiterInviteAlias;
    updateProfile = repository.updateProfile;
    useRateLimit = repository.useRateLimit;
    wouldLeadAllTime = repository.wouldLeadAllTime;
    wouldLeadSeason = repository.wouldLeadSeason;
    rankedAccess = repository.rankedAccess;
    refereeDecisions = repository.refereeDecisions;
  },
}));
import { dispatch } from "../src/app.js";
const secret = "test-session-secret";
const nowSeconds = Math.floor(Date.now() / 1000);
const profile = {
  sub: "player-sub",
  playerId: "11111111-1111-4111-8111-111111111111",
  email: "player@example.com",
  publicName: "Knight Main",
  favoriteCardId: 26000000,
  playerTag: "#2PYQ0",
  totalGames: 4,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-18T12:00:00.000Z",
};
const snapshot = {
  tag: "#2PYQ0",
  status: "ready" as const,
  name: "Player One",
  clan: { tag: "#J2RGCRVG", name: "POAP KINGS", badgeId: 16000000 },
  cards: [],
  fetchedAt: "2026-07-18T12:00:00.000Z",
};
function event(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: Record<string, unknown>,
  authenticated = false,
): HttpRequest {
  const session = signToken(
    {
      type: "session",
      sub: profile.sub,
      iat: nowSeconds - 60,
      exp: nowSeconds + 3600,
    },
    secret,
  );
  return {
    path,
    headers: {
      "content-type": "application/json",
      ...(authenticated ? { authorization: `Bearer ${session}` } : {}),
    },
    method,
    sourceIp: "127.0.0.1",
    requestId: "request-1",
    body: body ? JSON.stringify(body) : undefined,
  };
}
async function invoke(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: Record<string, unknown>,
  authenticated = false,
): Promise<HttpResponse> {
  return (await dispatch(
    event(method, path, body, authenticated),
  )) as HttpResponse;
}
describe("Clash Royale refresh scheduling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TABLE_NAME = "test-table";
    process.env.SESSION_SECRET = secret;
    process.env.TELEMETRY_PEPPER = "test-telemetry-pepper";
    process.env.APP_URL = "https://drop.example";
    process.env.CR_REQUEST_QUEUE_URL = "https://sqs.example/requests";
    repository.getCrProfile.mockResolvedValue(snapshot);
    repository.getCrWarClock.mockResolvedValue(undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });
  it("reads no player profile after a sign-in (retired 2026-11-13)", async () => {
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      source: "elixir",
    });
    repository.consumeMagicLink.mockResolvedValue(profile.email);
    repository.ensureProfile.mockResolvedValue({ profile, created: false });
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(200);
    expect(enqueueRefresh).not.toHaveBeenCalled();
  });
  it("queues nothing when a session slides forward", async () => {
    repository.getProfile.mockResolvedValue({
      ...profile,
      identityFromElixirAt: "2026-11-14T00:00:00.000Z",
    });
    const response = await invoke("POST", "/auth/refresh", undefined, true);
    expect(response.statusCode).toBe(200);
    expect(enqueueRefresh).not.toHaveBeenCalled();
  });
  it("slides a session forward once the profile's identity has been read from Elixir", async () => {
    repository.getProfile.mockResolvedValue({
      ...profile,
      identityFromElixirAt: "2026-11-14T00:00:00.000Z",
    });
    const request = event("POST", "/auth/refresh", undefined, true);
    const response = (await dispatch(request)) as HttpResponse;
    expect(response.statusCode).toBe(200);
    const { session } = JSON.parse(String(response.body)) as {
      session: { token: string; expiresAt: string };
    };
    expect(session.token).not.toBe(
      request.headers.authorization?.replace("Bearer ", ""),
    );
    // A fresh 28-day session.
    expect(Date.parse(session.expiresAt)).toBeGreaterThan(
      Date.now() + 27 * 24 * 60 * 60 * 1000,
    );
  });
  it("hands back the same session, unrenewed, for a profile Elixir has not named yet", async () => {
    // Signed in before identity came from Elixir: its made-up name, picture
    // and tag last only as long as the session it already holds.
    repository.getProfile.mockResolvedValue(profile);
    const request = event("POST", "/auth/refresh", undefined, true);
    const response = (await dispatch(request)) as HttpResponse;
    expect(response.statusCode).toBe(200);
    const { session } = JSON.parse(String(response.body)) as {
      session: { token: string; expiresAt: string };
    };
    expect(session.token).toBe(
      request.headers.authorization?.replace("Bearer ", ""),
    );
    expect(session.expiresAt).toBe(
      new Date((nowSeconds + 3600) * 1000).toISOString(),
    );
  });
  it("the retired email sign-in route answers 404 and mails nothing", async () => {
    const response = await invoke("POST", "/auth/request", {
      email: profile.email,
    });
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body ?? "{}").error.code).toBe("not_found");
    expect(repository.useRateLimit).not.toHaveBeenCalled();
    expect(repository.getProfile).not.toHaveBeenCalled();
  });
  it("refuses an email code at redemption before any credential lookup", async () => {
    const response = await invoke("POST", "/auth/redeem", {
      email: profile.email,
      code: "042761",
    });
    expect(response.statusCode).toBe(400);
    expect(repository.peekMagicLink).not.toHaveBeenCalled();
    expect(repository.ensureProfile).not.toHaveBeenCalled();
  });
  it("refuses a mailed link minted before email sign-in was removed", async () => {
    repository.peekMagicLink.mockResolvedValue({ email: profile.email });
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body ?? "{}").error.code).toBe(
      "invalid_magic_link",
    );
    expect(repository.ensureProfile).not.toHaveBeenCalled();
    expect(repository.consumeMagicLink).not.toHaveBeenCalled();
  });
  it("signs in to the account the Elixir sign-in resolved to, not the address's", async () => {
    const resolved = { ...profile, sub: "resolved-sub" };
    repository.peekMagicLink.mockResolvedValue({
      email: "other-address@example.com",
      sub: "resolved-sub",
      source: "elixir",
    });
    repository.consumeMagicLink.mockResolvedValue("other-address@example.com");
    repository.ensureProfile.mockResolvedValue({
      profile: resolved,
      created: false,
    });
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(200);
    expect(repository.ensureProfile).toHaveBeenCalledWith(
      "resolved-sub",
      "other-address@example.com",
    );
    expect(repository.bindElixirAccount).not.toHaveBeenCalled();
  });
  it("binds a brand-new account to its Elixir account once the profile exists", async () => {
    const link = {
      accountId: "acct-new",
      linkedAt: "2026-10-12T00:00:00.000Z",
      checkedAt: "2026-10-12T00:00:00.000Z",
      playerTag: "#2PYQ0",
      verified: true,
      candidates: [],
    };
    const created = { ...profile, playerTag: undefined };
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      sub: profile.sub,
      source: "elixir",
    });
    repository.consumeMagicLink.mockResolvedValue(profile.email);
    repository.ensureProfile.mockResolvedValue({
      profile: created,
      created: true,
    });
    repository.peekPendingElixirLink.mockResolvedValueOnce({
      link,
      identity: { primaryName: "Sample Primary", avatarCardId: 26000000 },
      pendingId: "pending-1",
    });
    repository.bindElixirAccount.mockResolvedValueOnce("bound");
    repository.updateProfile.mockResolvedValue(profile);
    repository.applyElixirIdentity.mockResolvedValue(profile);
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(200);
    expect(repository.bindElixirAccount).toHaveBeenCalledWith(
      profile.sub,
      "acct-new",
      link,
    );
    expect(repository.ensureProfile.mock.invocationCallOrder[0]).toBeLessThan(
      repository.bindElixirAccount.mock.invocationCallOrder[0]!,
    );
    // Removed only once the binding is decided.
    // Only the item it read, never a newer callback's replacement.
    expect(repository.clearPendingElixirLink).toHaveBeenCalledWith(
      profile.sub,
      "pending-1",
    );
    expect(
      repository.bindElixirAccount.mock.invocationCallOrder[0],
    ).toBeLessThan(
      repository.clearPendingElixirLink.mock.invocationCallOrder[0]!,
    );
    expect(repository.updateProfile).toHaveBeenCalledWith(profile.sub, {
      playerTag: "#2PYQ0",
    });
    // The name and picture the callback read from Elixir (2026-11-14).
    expect(repository.applyElixirIdentity).toHaveBeenCalledWith(
      profile.sub,
      { primaryName: "Sample Primary", avatarCardId: 26000000 },
      profile,
      { clearPlayerTag: false },
    );
  });
  it("redemption with no primary player clears a tag in the identity write, so it is kept once", async () => {
    const link = {
      accountId: "acct-new",
      linkedAt: "2026-10-12T00:00:00.000Z",
      checkedAt: "2026-10-12T00:00:00.000Z",
      verified: false,
      candidates: [],
    };
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      sub: profile.sub,
      source: "elixir",
    });
    repository.consumeMagicLink.mockResolvedValue(profile.email);
    const pendingItem = { link, identity: {}, pendingId: "pending-1" };
    repository.peekPendingElixirLink
      .mockResolvedValueOnce(pendingItem)
      .mockResolvedValueOnce(pendingItem);
    repository.bindElixirAccount
      .mockResolvedValueOnce("bound")
      .mockResolvedValueOnce("bound");
    repository.applyElixirIdentity.mockResolvedValue(profile);
    // A brand-new profile has no tag: nothing to clear or keep.
    const created = { ...profile, playerTag: undefined };
    repository.ensureProfile.mockResolvedValueOnce({
      profile: created,
      created: true,
    });
    expect(
      (await invoke("POST", "/auth/redeem", { token: "a".repeat(32) }))
        .statusCode,
    ).toBe(200);
    expect(repository.applyElixirIdentity).toHaveBeenLastCalledWith(
      profile.sub,
      {},
      created,
      { clearPlayerTag: false },
    );
    // A profile that appeared with a tag since the callback: the tag goes in
    // the same write that keeps it.
    repository.ensureProfile.mockResolvedValueOnce({
      profile,
      created: false,
    });
    expect(
      (await invoke("POST", "/auth/redeem", { token: "a".repeat(32) }))
        .statusCode,
    ).toBe(200);
    expect(repository.applyElixirIdentity).toHaveBeenLastCalledWith(
      profile.sub,
      {},
      profile,
      { clearPlayerTag: true },
    );
    expect(repository.updateProfile).not.toHaveBeenCalled();
  });
  it("a failed binding fails the redemption and keeps the credential and pending link for the retry", async () => {
    const link = {
      accountId: "acct-new",
      linkedAt: "2026-10-12T00:00:00.000Z",
      checkedAt: "2026-10-12T00:00:00.000Z",
      verified: false,
      candidates: [],
    };
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      sub: profile.sub,
      source: "elixir",
    });
    repository.ensureProfile.mockResolvedValue({ profile, created: true });
    repository.peekPendingElixirLink.mockResolvedValueOnce({
      link,
      pendingId: "pending-1",
    });
    repository.bindElixirAccount.mockRejectedValueOnce(
      Object.assign(new Error("throttled"), {
        name: "ProvisionedThroughputExceededException",
      }),
    );
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect(repository.clearPendingElixirLink).not.toHaveBeenCalled();
    expect(repository.consumeMagicLink).not.toHaveBeenCalled();
  });
  it("credits Recruiter when the attributed account is created", async () => {
    repository.peekMagicLink.mockResolvedValue({
      email: "new-player@example.com",
      recruiterSub: "recruiter-sub",
      source: "elixir",
    });
    repository.ensureProfile.mockResolvedValue({
      profile: { ...profile, email: "new-player@example.com" },
      created: true,
    });
    repository.attachRecruiter.mockResolvedValue(true);
    repository.creditRecruiter.mockResolvedValue(true);
    repository.consumeMagicLink.mockResolvedValue("new-player@example.com");
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(200);
    expect(repository.attachRecruiter).toHaveBeenCalledWith(
      emailSubject("new-player@example.com"),
      "recruiter-sub",
    );
    expect(repository.creditRecruiter).toHaveBeenCalledWith(
      emailSubject("new-player@example.com"),
      expect.any(String),
    );
    expect(repository.attachRecruiter.mock.invocationCallOrder[0]).toBeLessThan(
      repository.creditRecruiter.mock.invocationCallOrder[0]!,
    );
    expect(repository.creditRecruiter.mock.invocationCallOrder[0]).toBeLessThan(
      repository.consumeMagicLink.mock.invocationCallOrder[0]!,
    );
  });
  it("does not strand account creation when Recruiter credit needs reconciliation", async () => {
    repository.peekMagicLink.mockResolvedValue({
      email: "new-player@example.com",
      recruiterSub: "recruiter-sub",
      source: "elixir",
    });
    repository.ensureProfile.mockResolvedValue({
      profile: { ...profile, email: "new-player@example.com" },
      created: true,
    });
    repository.attachRecruiter.mockResolvedValue(true);
    repository.creditRecruiter.mockRejectedValueOnce(
      new Error("temporary DynamoDB failure"),
    );
    repository.consumeMagicLink.mockResolvedValue("new-player@example.com");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(200);
    expect(repository.consumeMagicLink).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Recruiter account-creation credit failed",
      expect.objectContaining({ error: "Error" }),
    );
    warn.mockRestore();
  });
  it("hands the new session to the poll id of the browser that started the sign-in", async () => {
    const browser = "k".repeat(64);
    const starterHash = sha256(browser);
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      pollId: "poll-abc",
      starterHash,
      source: "elixir",
    });
    repository.consumeMagicLink.mockResolvedValue(profile.email);
    repository.ensureProfile.mockResolvedValue({ profile, created: false });
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
      browser,
    });
    expect(response.statusCode).toBe(200);
    const session = JSON.parse(response.body ?? "{}").session;
    expect(repository.savePollSession).toHaveBeenCalledWith(
      "poll-abc",
      { starterHash, session },
      expect.any(Number),
    );
  });
  it("does not write a poll session when the link carries no poll id", async () => {
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      source: "elixir",
    });
    repository.consumeMagicLink.mockResolvedValue(profile.email);
    repository.ensureProfile.mockResolvedValue({ profile, created: false });
    await invoke("POST", "/auth/redeem", { token: "a".repeat(32) });
    expect(repository.savePollSession).not.toHaveBeenCalled();
  });
  it("does not burn the magic link when the durable login work fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    repository.peekMagicLink.mockResolvedValue({
      email: profile.email,
      source: "elixir",
    });
    repository.ensureProfile.mockRejectedValue(new Error("dynamo down"));
    const response = await invoke("POST", "/auth/redeem", {
      token: "a".repeat(32),
    });
    expect(response.statusCode).toBe(500);
    // The single-use link must stay redeemable for the retry click.
    expect(repository.consumeMagicLink).not.toHaveBeenCalled();
  });
  it("serves cached CR data without refreshing on a profile read", async () => {
    repository.getProfile.mockResolvedValue(profile);
    repository.listRecentRuns.mockResolvedValue([]);
    const response = await invoke("GET", "/me", undefined, true);
    expect(response.statusCode).toBe(200);
    expect(repository.getCrProfile).toHaveBeenCalledWith(profile.playerTag);
  });
  it("refuses any player tag, typed or emptied: the player comes from the Elixir account", async () => {
    repository.getProfile.mockResolvedValue(profile);
    for (const playerTag of ["#2PP", "", null, profile.playerTag]) {
      const response = await invoke("PATCH", "/me", { playerTag }, true);
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(String(response.body)).error.code).toBe(
        "player_from_elixir",
      );
    }
    expect(repository.updateProfile).not.toHaveBeenCalled();
    expect(enqueueRefresh).not.toHaveBeenCalled();
  });
  it("records a new-season game without reading or refreshing CR identity", async () => {
    // Drop's own newsletter was the one consumer of the cached snapshot on
    // completion; it retired on 2026-10-12.
    repository.getCrWarClock.mockResolvedValue({
      crSeasonId: 134,
      sectionIndex: 1,
      periodIndex: 12,
      periodType: "warDay",
      seasonStartsAt: "2026-07-06T10:00:00.000Z",
      observedAt: new Date().toISOString(),
      sourceClanTag: "#J2RGCRVG",
      updatedAt: new Date().toISOString(),
    });
    const runToken = signToken(
      {
        type: "run",
        runId: "run-1",
        owner: profile.sub,
        mode: "practice",
        iat: nowSeconds - 60,
        exp: nowSeconds + 1800,
      },
      secret,
    );
    repository.getRun.mockResolvedValue({
      pk: "RUN#run-1",
      sk: "RUN",
      runId: "run-1",
      owner: profile.sub,
      mode: "practice",
      challenge: { mode: "practice", cardIds: [26000000] },
      state: "started",
      startedAt: new Date(nowSeconds * 1000 - 60000).toISOString(),
      expiresAt: nowSeconds + 1800,
    });
    repository.completeRun.mockResolvedValue({
      totalGames: 5,
      completedAt: "2026-07-18T12:01:00.000Z",
      profile: { ...profile, totalGames: 5 },
    });
    const response = await invoke(
      "POST",
      "/runs/complete",
      {
        runToken,
        transcript: {
          answers: [{ cardId: 26000000, guess: 3 }],
        },
      },
      true,
    );
    expect(response.statusCode).toBe(201);
    expect(repository.completeRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      134,
      { practiceCards: 1 },
      undefined, // no Survival time tiebreak for a Practice run
    );
    expect(JSON.parse(response.body || "{}").season).toMatchObject({
      source: "clash-royale",
      id: 134,
      currentWeek: 2,
    });
    expect(repository.getCrProfile).not.toHaveBeenCalled();
  });
});
