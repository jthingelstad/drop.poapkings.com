import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAdminServer, type ScriptRunner } from "../src/server.js";

let close: (() => Promise<void>) | undefined;

beforeEach(() => vi.clearAllMocks());
afterEach(async () => close?.());

async function fixture(
  runner: ScriptRunner,
  bypass = true,
  accountRunner: ScriptRunner = vi.fn(async () => ({
    status: "ok",
    accounts: [],
    account: {},
    changes: [],
  })),
  updatesRunner: ScriptRunner = vi.fn(async () => ({ entries: [] })),
  allowedHosts?: string[],
) {
  const staticRoot = await mkdtemp(join(tmpdir(), "drop-admin-"));
  await writeFile(join(staticRoot, "index.html"), "<h1>Control Room</h1>");
  const server = createAdminServer({
    repoRoot: "/repo",
    staticRoot,
    allowedLogin: "jamie@example.com",
    ...(allowedHosts ? { allowedHosts } : {}),
    devBypassIdentity: bypass,
    runner,
    accountRunner,
    updatesRunner,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${address.port}`;
}

// fetch always sends the address it connected to as Host. These requests
// connect to the same loopback port and name a different host.
function requestAs(
  base: string,
  host: string,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      new URL(path, base),
      {
        method: init.method ?? "GET",
        headers: { ...init.headers, Host: host },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(init.body);
  });
}

it("requires the trusted Tailscale identity header outside local development", async () => {
  const base = await fixture(vi.fn(), false);
  const rejected = await fetch(`${base}/api/overview`);
  expect(rejected.status).toBe(401);
  const accepted = await fetch(`${base}/`, {
    headers: { "Tailscale-User-Login": "jamie@example.com" },
  });
  expect(accepted.status).toBe(200);
  expect(await accepted.text()).toContain("Control Room");
});

it("composes the overview from sanitized referee scripts", async () => {
  const runner = vi.fn(async () => ({
    status: "ok",
    totals: { players: 3 },
    players: [],
  }));
  const base = await fixture(runner);
  const response = await fetch(`${base}/api/overview`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    status: "ok",
    operator: "local-development",
    totals: { players: 3 },
  });
  expect(runner).toHaveBeenCalledTimes(1);
  expect(typeof body.csrfToken).toBe("string");
});

it("joins least-privilege account context into the player directory", async () => {
  const runner = vi.fn(async () => ({
    status: "ok",
    totals: { players: 1 },
    players: [{ playerId: "player-1", playerReference: "#PONE" }],
  }));
  const accountRunner = vi.fn(async () => ({
    status: "ok",
    accounts: [
      {
        playerId: "player-1",
        email: "player@example.com",
        clashName: "King Thing",
        clanName: "POAP KINGS",
      },
    ],
  }));
  const base = await fixture(runner, true, accountRunner);
  const response = await fetch(`${base}/api/overview`);
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    players: [
      {
        playerId: "player-1",
        playerReference: "#PONE",
        email: "player@example.com",
        clanName: "POAP KINGS",
      },
    ],
  });
  expect(accountRunner).toHaveBeenCalledWith("control-players.mjs");
});

it("maps a verified exclusion to the sanctioned referee command", async () => {
  let csrf = "";
  const runner = vi.fn(async (script: string) =>
    script === "referee-players.mjs"
      ? { status: "ok" }
      : { status: "ok", runReference: "#DONE", run: { runId: "run-1" } },
  );
  const base = await fixture(runner);
  csrf = String(
    (
      (await (await fetch(`${base}/api/overview`)).json()) as {
        csrfToken: string;
      }
    ).csrfToken,
  );
  const response = await fetch(`${base}/api/runs/run-1/decision`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Drop-Admin-CSRF": csrf,
    },
    body: JSON.stringify({
      action: "exclude",
      reason: "Multiple independent timing signals.",
      playerReason: "combined_evidence",
    }),
  });
  expect(response.status).toBe(200);
  expect(runner).toHaveBeenCalledWith("referee-decide.mjs", [
    "run-1",
    "--disposition",
    "review",
    "--visibility",
    "hidden",
    "--reason",
    "Multiple independent timing signals.",
    "--player-reason",
    "combined_evidence",
  ]);
});

it("applies a bounded bulk decision through one audited command per run", async () => {
  const runner = vi.fn(async (script: string, args: string[] = []) => {
    if (script === "referee-players.mjs") return { status: "ok" };
    if (args[0] === "run-2") throw new Error("Retained evidence expired");
    return { status: "ok", runReference: "#DONE" };
  });
  const base = await fixture(runner);
  const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
    csrfToken: string;
  };
  const response = await fetch(`${base}/api/runs/decisions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Drop-Admin-CSRF": overview.csrfToken,
    },
    body: JSON.stringify({
      runIds: ["run-1", "run-2", "run-1"],
      action: "clear",
      reason: "Evidence supports normal human play.",
    }),
  });
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    status: "partial",
    requested: 2,
    succeeded: [{ runId: "run-1", runReference: "#DONE" }],
    failed: [{ runId: "run-2", detail: "Retained evidence expired" }],
  });
  expect(runner).toHaveBeenCalledWith("referee-decide.mjs", [
    "run-1",
    "--disposition",
    "clear",
    "--visibility",
    "visible",
    "--reason",
    "Evidence supports normal human play.",
  ]);
});

it("applies a bulk decision one run at a time, as the production lock requires", async () => {
  let inFlight = 0;
  let most = 0;
  const runner = vi.fn(async (script: string) => {
    if (script !== "referee-decide.mjs")
      return { status: "ok", totals: {}, players: [] };
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight -= 1;
    return { status: "ok", runReference: "#DONE" };
  });
  const base = await fixture(runner);
  const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
    csrfToken: string;
  };
  const response = await fetch(`${base}/api/runs/decisions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Drop-Admin-CSRF": overview.csrfToken,
    },
    body: JSON.stringify({
      runIds: ["run-1", "run-2", "run-3", "run-4", "run-5"],
      action: "clear",
      reason: "Evidence supports normal human play.",
    }),
  });
  expect(response.status).toBe(200);
  expect(
    ((await response.json()) as { succeeded: unknown[] }).succeeded,
  ).toHaveLength(5);
  expect(most).toBe(1);
});

it("rejects an oversized bulk decision before any referee write", async () => {
  const runner = vi.fn(async () => ({ status: "ok" }));
  const base = await fixture(runner);
  const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
    csrfToken: string;
  };
  runner.mockClear();
  const response = await fetch(`${base}/api/runs/decisions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Drop-Admin-CSRF": overview.csrfToken,
    },
    body: JSON.stringify({
      runIds: Array.from({ length: 201 }, (_, index) => `run-${index}`),
      action: "clear",
      reason: "Evidence supports normal human play.",
    }),
  });
  expect(response.status).toBe(400);
  expect(runner).not.toHaveBeenCalled();
});

it("rejects writes without same-origin CSRF proof", async () => {
  const runner = vi.fn(async () => ({ status: "ok" }));
  const base = await fixture(runner);
  const response = await fetch(`${base}/api/runs/run-1/decision`, {
    method: "POST",
    body: "{}",
  });
  expect(response.status).toBe(403);
  expect(runner).not.toHaveBeenCalled();
});

it("lists and immediately publishes Updates through the dedicated CLI", async () => {
  const runner = vi.fn(async () => ({ status: "ok", players: [] }));
  const updatesRunner = vi.fn<ScriptRunner>(async (_script, args = []) =>
    args[0] === "list"
      ? { entries: [] }
      : {
          created: true,
          entry: {
            id: "season-137-higher-lower",
            kind: "season",
            publishedAt: "2026-10-05T10:00:00Z",
            title: "Season 137 opens",
            body: "Higher / Lower leads the season.",
          },
        },
  );
  const base = await fixture(runner, true, undefined, updatesRunner);

  const listing = await fetch(`${base}/api/updates`);
  expect(listing.status).toBe(200);
  await expect(listing.json()).resolves.toEqual({ entries: [] });
  expect(updatesRunner).toHaveBeenCalledWith("player-updates.mjs", [
    "list",
    "--limit",
    "100",
    "--json",
  ]);

  const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
    csrfToken: string;
  };
  const response = await fetch(`${base}/api/updates`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Drop-Admin-CSRF": overview.csrfToken,
    },
    body: JSON.stringify({
      kind: "season",
      title: "Season 137 opens",
      body: "Higher / Lower leads the season.",
    }),
  });
  expect(response.status).toBe(200);
  expect(updatesRunner).toHaveBeenLastCalledWith("player-updates.mjs", [
    "publish",
    "--kind",
    "season",
    "--title",
    "Season 137 opens",
    "--body",
    "Higher / Lower leads the season.",
  ]);
});

it("has no profile correction: the player's identity comes from Elixir", async () => {
  const runner = vi.fn(async (script: string) =>
    script === "referee-players.mjs"
      ? { status: "ok", players: [] }
      : { status: "ok", playerId: "player-1", player: {} },
  );
  const accountRunner = vi.fn<ScriptRunner>(
    async (script: string, _args?: string[]) =>
      script === "control-players.mjs"
        ? { status: "ok", accounts: [] }
        : {
            status: "ok",
            account: { email: "player@example.com" },
            changes: [],
          },
  );
  const base = await fixture(runner, true, accountRunner);
  const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
    csrfToken: string;
  };
  const response = await fetch(`${base}/api/players/player-1/profile`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Drop-Admin-CSRF": overview.csrfToken,
    },
    body: JSON.stringify({
      playerTag: "#2PYQ0",
      reason: "Correcting the linked player profile.",
    }),
  });
  expect(response.status).toBe(404);
  expect(
    accountRunner.mock.calls.filter(
      ([script]) => script !== "control-players.mjs",
    ),
  ).toEqual([]);
});

it("gives launchd the executable path required by the AWS credential process", async () => {
  // The installer is an ESM operator script rather than part of the TS bundle.
  // @ts-expect-error -- the JavaScript module carries its own runtime contract.
  const installerModule = await import("../scripts/install-launchd.mjs");
  const { renderPlist, stableNodeExecutable } = installerModule as {
    renderPlist: (node: string) => string;
    stableNodeExecutable: (executable: string, version: string) => string;
  };
  const stableNode = stableNodeExecutable(
    "/opt/homebrew/Cellar/node/26.8.1/bin/node",
    "26.8.1",
  );
  expect(stableNode).toBe("/opt/homebrew/opt/node@24/bin/node");
  expect(
    stableNodeExecutable(
      "/opt/homebrew/Cellar/node@24/24.20.0/bin/node",
      "24.20.0",
    ),
  ).toBe("/opt/homebrew/opt/node@24/bin/node");
  expect(() => stableNodeExecutable("/usr/local/bin/node", "26.8.1")).toThrow(
    "requires Node 24",
  );

  const installer = await readFile(
    new URL("../scripts/install-launchd.mjs", import.meta.url),
    "utf8",
  );
  const plist = renderPlist(stableNode);
  expect(plist).toContain(
    "<string>/opt/homebrew/opt/node@24/bin/node</string>",
  );
  expect(plist).not.toContain("/Cellar/");
  expect(installer).toContain("<key>PATH</key>");
  expect(installer).toContain("${dirname(node)}:/opt/homebrew/bin");
  expect(installer).toContain("DROP_ADMIN_ACCOUNT_PROFILE");
  expect(installer).not.toContain("DROP_ADMIN_UPDATES_PROFILE");
});

it("refuses a request addressed to a host it does not serve, whatever else the request carries", async () => {
  const runner = vi.fn(async () => ({ status: "ok", players: [] }));
  const base = await fixture(runner, false);
  const identity = { "Tailscale-User-Login": "jamie@example.com" };
  const overview = await fetch(`${base}/api/overview`, { headers: identity });
  expect(overview.status).toBe(200);
  const { csrfToken } = (await overview.json()) as { csrfToken: string };
  runner.mockClear();

  for (const host of [
    "control.example.com",
    "control.example.com:8780",
    "ts.net",
    "host.ts.net.example.com",
    "192.168.1.20:8780",
    "100.64.0.5",
  ]) {
    for (const path of ["/", "/api/overview", "/healthz", "/assets/app.js"]) {
      const got = await requestAs(base, host, path, { headers: identity });
      expect(got.status, `${host} GET ${path}`).toBe(421);
      expect(JSON.parse(got.body)).toEqual({ error: "host_not_allowed" });
    }
    const posted = await requestAs(base, host, "/api/runs/run-1/decision", {
      method: "POST",
      headers: {
        ...identity,
        "Content-Type": "application/json",
        Origin: `http://${host}`,
        "X-Drop-Admin-CSRF": csrfToken,
      },
      body: JSON.stringify({
        action: "clear",
        reason: "Evidence supports normal human play.",
      }),
    });
    expect(posted.status, `${host} POST`).toBe(421);
  }
  expect(runner).not.toHaveBeenCalled();
});

it("serves the loopback names and, by default, any name Tailscale Serve presents", async () => {
  const runner = vi.fn(async () => ({ status: "ok", players: [] }));
  const base = await fixture(runner, false);
  const identity = { "Tailscale-User-Login": "jamie@example.com" };
  const port = new URL(base).port;
  for (const host of [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    "localhost:8781",
    "fixed-host.example-tailnet.ts.net",
    "fixed-host.example-tailnet.ts.net:10443",
    "Fixed-Host.Example-Tailnet.TS.net",
  ]) {
    const page = await requestAs(base, host, "/", { headers: identity });
    expect(page.status, host).toBe(200);
    expect(page.body).toContain("Control Room");
    const overview = await requestAs(base, host, "/api/overview", {
      headers: identity,
    });
    expect(overview.status, host).toBe(200);
  }
  // The allow-list comes first and replaces nothing: identity is still required.
  const anonymous = await requestAs(
    base,
    "fixed-host.example-tailnet.ts.net",
    "/api/overview",
  );
  expect(anonymous.status).toBe(401);
  const health = await fetch(`${base}/healthz`);
  expect(health.status).toBe(200);
  await expect(health.json()).resolves.toEqual({ status: "ok" });
});

it("narrows the served names to the configured list, keeping loopback", async () => {
  const base = await fixture(vi.fn(), true, undefined, undefined, [
    "fixed-host.example-tailnet.ts.net",
    "Other-Host.example-tailnet.ts.net:8443",
  ]);
  const statusFor = async (host: string) =>
    (await requestAs(base, host, "/")).status;
  expect(await statusFor("fixed-host.example-tailnet.ts.net")).toBe(200);
  expect(await statusFor("fixed-host.example-tailnet.ts.net:10443")).toBe(200);
  expect(await statusFor("other-host.example-tailnet.ts.net:8443")).toBe(200);
  expect(await statusFor("other-host.example-tailnet.ts.net")).toBe(421);
  expect(await statusFor("other-host.example-tailnet.ts.net:443")).toBe(421);
  expect(await statusFor("someone-else.other-tailnet.ts.net")).toBe(421);
  expect((await fetch(`${base}/`)).status).toBe(200);
  expect(() =>
    createAdminServer({
      repoRoot: "/repo",
      staticRoot: "/nowhere",
      allowedLogin: "jamie@example.com",
      allowedHosts: ["https://fixed-host.example-tailnet.ts.net/"],
    }),
  ).toThrow("Invalid allowed host");
});

it("refuses an identifier or free text that a script could read as a flag", async () => {
  const runner = vi.fn(async () => ({ status: "ok", players: [] }));
  const updatesRunner = vi.fn(async () => ({ entries: [] }));
  const base = await fixture(runner, true, undefined, updatesRunner);
  const { csrfToken } = (await (
    await fetch(`${base}/api/overview`)
  ).json()) as {
    csrfToken: string;
  };
  runner.mockClear();
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        "X-Drop-Admin-CSRF": csrfToken,
      },
      body: JSON.stringify(body),
    });
  const decision = {
    action: "clear",
    reason: "Evidence supports normal human play.",
  };

  for (const response of [
    await fetch(`${base}/api/players/--limit`),
    await fetch(`${base}/api/players/-p1`),
    await fetch(`${base}/api/runs/--json`),
    await post("/api/runs/--visibility/decision", decision),
    await post("/api/runs/decisions", {
      ...decision,
      runIds: ["run-1", "-x1"],
    }),
    await post("/api/players/--restore/ranked-access", {
      status: "restricted",
      reason: "Repeated automated input.",
    }),
  ]) {
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "invalid_request",
      detail: "Invalid identifier",
    });
  }

  const flagText = await post("/api/runs/run-1/decision", {
    action: "clear",
    reason: "--visibility hidden for this run",
  });
  expect(flagText.status).toBe(400);
  await expect(flagText.json()).resolves.toEqual({
    error: "invalid_request",
    detail: "reason must not start with a hyphen",
  });
  const access = await post("/api/players/player-1/ranked-access", {
    status: "restricted",
    reason: "  -restore this player",
  });
  expect(access.status).toBe(400);
  for (const update of [
    { kind: "message", title: "--impact major", body: "A plain body." },
    { kind: "message", title: "A plain title", body: "--kind season" },
    { kind: "message", title: "A title", body: "A body.", impact: "--body" },
  ]) {
    const published = await post("/api/updates", update);
    expect(published.status).toBe(400);
    expect(((await published.json()) as { detail: string }).detail).toMatch(
      /must not start with a hyphen$/,
    );
  }
  expect(runner).not.toHaveBeenCalled();
  expect(updatesRunner).not.toHaveBeenCalled();

  // Identifiers that already worked still do, a reference with # included.
  expect((await fetch(`${base}/api/players/%23PONE`)).status).toBe(200);
  expect((await fetch(`${base}/api/runs/run-1`)).status).toBe(200);
  expect(runner).toHaveBeenCalledWith("referee-player.mjs", ["#PONE"]);
  expect(runner).toHaveBeenCalledWith("referee-run.mjs", ["run-1"]);
});
