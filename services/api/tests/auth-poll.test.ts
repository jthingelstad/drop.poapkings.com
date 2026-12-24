import { describe, expect, it } from "vitest";
import type { HttpRequest, HttpResponse } from "../src/http.js";
import { HttpError } from "../src/errors.js";
import { pollSession, redeemMagicLink } from "../src/routes/auth.js";
import type { RouteContext } from "../src/routes/context.js";
import { sha256 } from "../src/routes/context.js";

// POST /auth/poll and the slot POST /auth/redeem leaves for it. The session a
// finished sign-in hands to a waiting tab goes once, and only to the browser
// that started the sign-in.

const config = {
  tableName: "t",
  sessionSecret: "secret",
  telemetryPepper: "pepper",
  appUrl: "https://drop.test",
} as RouteContext["config"];

const STARTER = "a".repeat(64);
const OTHER = "b".repeat(64);
const POLL_ID = "poll-123456789012345678";
const TOKEN = "t".repeat(40);

function post(path: string, body: unknown): HttpRequest {
  return {
    path,
    method: "POST",
    headers: { "content-type": "application/json" },
    sourceIp: "1.2.3.4",
    requestId: "r",
    body: JSON.stringify(body),
  };
}

// The repository's handoff rules, in memory: a slot is taken once, and only
// by the browser it belongs to.
function fakeRepository(link: { pollId?: string; starterHash?: string }) {
  const slots = new Map<
    string,
    { starterHash: string; session?: unknown; expiresAt: number }
  >();
  const profile = { sub: "sub-1", email: "player@example.com", playerId: "P1" };
  return {
    slots,
    async useRateLimit() {},
    async peekMagicLink() {
      return {
        email: profile.email,
        sub: profile.sub,
        source: "elixir",
        ...link,
      };
    },
    async ensureProfile() {
      return { profile, created: false };
    },
    async peekPendingElixirLink() {
      return undefined;
    },
    async consumeMagicLink() {
      return profile.email;
    },
    async putRecruiterInviteAlias() {},
    async savePollSession(
      pollId: string,
      slot: { starterHash: string; session?: unknown },
      expiresAt: number,
    ) {
      slots.set(pollId, { ...slot, expiresAt });
    },
    async takePollSession(pollId: string, starterHash: string, now: number) {
      const slot = slots.get(pollId);
      if (!slot || slot.starterHash !== starterHash) return undefined;
      slots.delete(pollId);
      if (slot.expiresAt < now) return undefined;
      return slot.session ? { session: slot.session } : {};
    },
  };
}

type Fake = ReturnType<typeof fakeRepository>;

async function redeem(repo: Fake, browser?: string) {
  const res = (await redeemMagicLink({
    request: post("/auth/redeem", {
      token: TOKEN,
      ...(browser ? { browser } : {}),
    }),
    config,
    repository: repo as never,
  })) as HttpResponse;
  return JSON.parse(String(res.body)) as { session: { token: string } };
}

async function poll(repo: Fake, body: Record<string, unknown>) {
  const res = (await pollSession({
    request: post("/auth/poll", body),
    config,
    repository: repo as never,
  })) as HttpResponse;
  return JSON.parse(String(res.body)) as {
    ready: boolean;
    elsewhere?: boolean;
    session?: { token: string };
  };
}

const started = () =>
  fakeRepository({ pollId: POLL_ID, starterHash: sha256(STARTER) });

describe("POST /auth/poll", () => {
  it("hands the session to a waiting tab of the browser that started and finished the sign-in", async () => {
    const repo = started();
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: false,
    });
    const { session } = await redeem(repo, STARTER);
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: true,
      session,
    });
  });

  it("refuses a second collect of the same poll session", async () => {
    const repo = started();
    await redeem(repo, STARTER);
    expect(
      (await poll(repo, { pollId: POLL_ID, browser: STARTER })).ready,
    ).toBe(true);
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: false,
    });
    expect(repo.slots.size).toBe(0);
  });

  it("refuses a collect from a browser that did not start the sign-in, and leaves the session for the one that did", async () => {
    const repo = started();
    const { session } = await redeem(repo, STARTER);
    expect(await poll(repo, { pollId: POLL_ID, browser: OTHER })).toEqual({
      ready: false,
    });
    expect(await poll(repo, { pollId: POLL_ID })).toEqual({ ready: false });
    expect(await poll(repo, { pollId: POLL_ID, browser: "short" })).toEqual({
      ready: false,
    });
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: true,
      session,
    });
  });

  it("hands nothing over when the sign-in finished in a browser that did not start it", async () => {
    const repo = started();
    // The finishing browser is signed in itself.
    const { session } = await redeem(repo, OTHER);
    expect(session.token.length).toBeGreaterThan(20);
    expect(repo.slots.get(POLL_ID)?.session).toBeUndefined();
    // It cannot collect, and the starter is told to stop waiting, with no
    // session.
    expect(await poll(repo, { pollId: POLL_ID, browser: OTHER })).toEqual({
      ready: false,
    });
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: false,
      elsewhere: true,
    });
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: false,
    });
  });

  it("hands nothing over when the finishing browser presents no key", async () => {
    const repo = started();
    await redeem(repo);
    expect(repo.slots.get(POLL_ID)?.session).toBeUndefined();
  });

  it("writes no slot for a sign-in whose start named no browser", async () => {
    const repo = fakeRepository({ pollId: POLL_ID });
    await redeem(repo, STARTER);
    expect(repo.slots.size).toBe(0);
    expect(await poll(repo, { pollId: POLL_ID, browser: STARTER })).toEqual({
      ready: false,
    });
  });

  it("requires a poll id", async () => {
    await expect(poll(started(), { browser: STARTER })).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(
      poll(started(), { pollId: "short", browser: STARTER }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
