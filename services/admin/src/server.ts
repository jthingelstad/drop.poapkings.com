import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const JSON_LIMIT = 16_384;
const BULK_DECISION_LIMIT = 200;
// An identifier is passed to a script as a positional argument, so it must
// never open with a hyphen: the script would read it as a flag.
const IDENTIFIER = /^[#A-Za-z0-9][#A-Za-z0-9-]{2,127}$/;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const DEFAULT_ALLOWED_HOST_SUFFIX = ".ts.net";
const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

export type ScriptRunner = (
  script: string,
  args?: string[],
) => Promise<Record<string, unknown>>;

export type AdminServerOptions = {
  repoRoot: string;
  staticRoot: string;
  allowedLogin: string;
  // Hostnames, each with an optional port, that a request may name in its
  // Host header besides the loopback names. Left out or empty, any name
  // under .ts.net is accepted (what Tailscale Serve presents).
  allowedHosts?: string[];
  devBypassIdentity?: boolean;
  runner?: ScriptRunner;
  accountRunner?: ScriptRunner;
  updatesRunner?: ScriptRunner;
};

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

type HostName = { hostname: string; port?: string };

function parseHost(value: string | undefined): HostName | undefined {
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(
    (value ?? "").trim().toLowerCase(),
  );
  if (!match?.[1]) return undefined;
  const hostname = match[1].replace(/\.$/, "");
  if (!hostname) return undefined;
  return { hostname, ...(match[2] ? { port: match[2] } : {}) };
}

// The service trusts an identity header and answers on loopback, so the name
// a request was addressed to is part of the boundary: it serves only the
// loopback names and the names Tailscale Serve presents, and nothing sent to
// any other name.
function hostGuard(allowedHosts: string[] = []) {
  const configured = allowedHosts.map((entry) => {
    const parsed = parseHost(entry);
    if (!parsed) throw new Error(`Invalid allowed host: ${entry}`);
    return parsed;
  });
  return (request: IncomingMessage): boolean => {
    const host = parseHost(request.headers.host);
    if (!host) return false;
    if (LOOPBACK_HOSTNAMES.has(host.hostname)) return true;
    if (!configured.length)
      return host.hostname.endsWith(DEFAULT_ALLOWED_HOST_SUFFIX);
    return configured.some(
      (allowed) =>
        allowed.hostname === host.hostname &&
        (allowed.port === undefined || allowed.port === host.port),
    );
  };
}

function operatorFor(
  request: IncomingMessage,
  options: AdminServerOptions,
): string | undefined {
  if (options.devBypassIdentity) return "local-development";
  const login = request.headers["tailscale-user-login"];
  const normalized = Array.isArray(login) ? login[0] : login;
  return normalized && safeEqual(normalized, options.allowedLogin)
    ? normalized
    : undefined;
}

async function body(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > JSON_LIMIT) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("JSON object required");
  return value as Record<string, unknown>;
}

function sameOrigin(request: IncomingMessage): boolean {
  const source = request.headers.origin ?? request.headers.referer;
  if (!source || !request.headers.host) return false;
  try {
    return new URL(source).host === request.headers.host;
  } catch {
    return false;
  }
}

function identifier(value: string): string {
  if (!IDENTIFIER.test(value)) throw new Error("Invalid identifier");
  return value;
}

function stringField(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
): string {
  if (
    typeof value !== "string" ||
    value.trim().length < minimum ||
    value.trim().length > maximum
  )
    throw new Error(`${name} must contain ${minimum}..${maximum} characters`);
  // Every such field is handed to a script as the value of a flag. Text that
  // opens with a hyphen could be read as a flag of its own, so it is refused
  // here instead of being passed on.
  if (value.trim().startsWith("-"))
    throw new Error(`${name} must not start with a hyphen`);
  return value.trim();
}

export function defaultScriptRunner(repoRoot: string): ScriptRunner {
  return async (script, args = []) => {
    const path = join(repoRoot, "scripts", script);
    try {
      const result = await execFileAsync(process.execPath, [path, ...args], {
        cwd: repoRoot,
        env: process.env,
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(result.stdout) as Record<string, unknown>;
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      if (failure.stdout) {
        try {
          const envelope = JSON.parse(failure.stdout) as {
            detail?: string;
            reason?: string;
          };
          throw new Error(
            envelope.detail ?? envelope.reason ?? "Referee command failed",
          );
        } catch (parseError) {
          if (parseError instanceof SyntaxError)
            throw new Error("Referee command returned invalid output");
          throw parseError;
        }
      }
      throw new Error(
        failure.stderr?.trim() || failure.message || "Referee command failed",
      );
    }
  };
}

export function defaultAccountScriptRunner(repoRoot: string): ScriptRunner {
  return async (script, args = []) => {
    const path = join(repoRoot, "services", "admin", "scripts", script);
    try {
      const result = await execFileAsync(process.execPath, [path, ...args], {
        cwd: repoRoot,
        env: {
          ...process.env,
          AWS_PROFILE: process.env.DROP_ADMIN_ACCOUNT_PROFILE ?? "drop-control",
        },
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(result.stdout) as Record<string, unknown>;
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      if (failure.stdout) {
        try {
          const envelope = JSON.parse(failure.stdout) as {
            detail?: string;
            reason?: string;
          };
          throw new Error(
            envelope.detail ?? envelope.reason ?? "Account command failed",
          );
        } catch (parseError) {
          if (parseError instanceof SyntaxError)
            throw new Error("Account command returned invalid output");
          throw parseError;
        }
      }
      throw new Error(
        failure.stderr?.trim() || failure.message || "Account command failed",
      );
    }
  };
}

export function defaultUpdatesScriptRunner(repoRoot: string): ScriptRunner {
  return async (script, args = []) => {
    const path = join(repoRoot, "scripts", script);
    try {
      const result = await execFileAsync(process.execPath, [path, ...args], {
        cwd: repoRoot,
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(result.stdout) as Record<string, unknown>;
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      if (failure.stdout) {
        try {
          const envelope = JSON.parse(failure.stdout) as {
            detail?: string;
          };
          throw new Error(envelope.detail ?? "Updates command failed");
        } catch (parseError) {
          if (parseError instanceof SyntaxError)
            throw new Error("Updates command returned invalid output");
          throw parseError;
        }
      }
      throw new Error(
        failure.stderr?.trim() || failure.message || "Updates command failed",
      );
    }
  };
}

function mergeOverviewAccounts(
  directory: Record<string, unknown>,
  accountDirectory: Record<string, unknown>,
): Record<string, unknown> {
  const accounts = Array.isArray(accountDirectory.accounts)
    ? (accountDirectory.accounts as Array<Record<string, unknown>>)
    : [];
  const byPlayerId = new Map(
    accounts
      .filter((account) => typeof account.playerId === "string")
      .map((account) => [String(account.playerId), account]),
  );
  const players = Array.isArray(directory.players)
    ? (directory.players as Array<Record<string, unknown>>).map((player) => ({
        ...player,
        ...(typeof player.playerId === "string"
          ? (byPlayerId.get(player.playerId) ?? {})
          : {}),
      }))
    : [];
  return { ...directory, players };
}

function mergePlayerAccount(
  player: Record<string, unknown>,
  account: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...player,
    account: account.account ?? {},
    clashRoyale: account.clashRoyale,
    changes: account.changes ?? [],
  };
}

function decisionArguments(
  runId: string,
  input: Record<string, unknown>,
): string[] {
  const action = input.action;
  const reason = stringField(input.reason, "reason", 8, 1_000);
  if (action === "exclude") {
    const playerReason = stringField(input.playerReason, "playerReason", 3, 64);
    const allowed = new Set([
      "automated_input",
      "response_timing",
      "altered_play_record",
      "ranked_rules",
      "combined_evidence",
    ]);
    if (!allowed.has(playerReason)) throw new Error("Invalid player reason");
    return [
      runId,
      "--disposition",
      "review",
      "--visibility",
      "hidden",
      "--reason",
      reason,
      "--player-reason",
      playerReason,
    ];
  }
  if (action === "clear" || action === "watch")
    return [
      runId,
      "--disposition",
      action,
      "--visibility",
      "visible",
      "--reason",
      reason,
    ];
  if (action === "insufficient") {
    const visibility =
      input.visibility === "not_ranked" ? "not_ranked" : "visible";
    return [
      runId,
      "--disposition",
      "insufficient_evidence",
      "--visibility",
      visibility,
      "--reason",
      reason,
    ];
  }
  throw new Error("Invalid decision action");
}

function bulkIdentifiers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1)
    throw new Error("runIds must contain at least one identifier");
  if (value.length > BULK_DECISION_LIMIT)
    throw new Error(
      `runIds must contain no more than ${BULK_DECISION_LIMIT} identifiers`,
    );
  return [...new Set(value.map((runId) => identifier(String(runId))))];
}

async function mapSequential<T, U>(
  values: T[],
  worker: (value: T) => Promise<U>,
): Promise<U[]> {
  const results: U[] = [];
  for (const value of values) results.push(await worker(value));
  return results;
}

function accessArguments(
  playerId: string,
  input: Record<string, unknown>,
): string[] {
  const status = input.status;
  if (status !== "allowed" && status !== "restricted")
    throw new Error("Invalid ranked access status");
  const reason = stringField(input.reason, "reason", 12, 1_000);
  return [
    playerId,
    status === "restricted" ? "--restrict" : "--restore",
    "--approved-by",
    "jamie",
    "--reason",
    reason,
  ];
}

export function createAdminServer(options: AdminServerOptions): Server {
  const csrfToken = randomBytes(32).toString("base64url");
  const hostAllowed = hostGuard(options.allowedHosts);
  const run = options.runner ?? defaultScriptRunner(options.repoRoot);
  const runAccount =
    options.accountRunner ?? defaultAccountScriptRunner(options.repoRoot);
  const runUpdates =
    options.updatesRunner ?? defaultUpdatesScriptRunner(options.repoRoot);

  return createServer(async (request, response) => {
    try {
      // Before the health check, identity and every route, static files
      // included.
      if (!hostAllowed(request))
        return json(response, 421, { error: "host_not_allowed" });
      const url = new URL(request.url ?? "/", "http://control-room.invalid");
      if (url.pathname === "/healthz")
        return json(response, 200, { status: "ok" });
      const operator = operatorFor(request, options);
      if (!operator)
        return json(response, 401, { error: "tailnet_identity_required" });

      if (request.method === "POST") {
        const token = request.headers["x-drop-admin-csrf"];
        const supplied = Array.isArray(token) ? token[0] : token;
        if (
          !supplied ||
          !safeEqual(supplied, csrfToken) ||
          !sameOrigin(request)
        )
          return json(response, 403, { error: "request_verification_failed" });
      }

      if (request.method === "GET" && url.pathname === "/api/overview") {
        const [directory, accountDirectory] = await Promise.all([
          run("referee-players.mjs", ["--limit", "1000"]),
          runAccount("control-players.mjs"),
        ]);
        return json(response, 200, {
          ...mergeOverviewAccounts(directory, accountDirectory),
          operator,
          csrfToken,
        });
      }

      if (request.method === "GET" && url.pathname === "/api/updates") {
        return json(
          response,
          200,
          await runUpdates("player-updates.mjs", [
            "list",
            "--limit",
            "100",
            "--json",
          ]),
        );
      }

      if (request.method === "POST" && url.pathname === "/api/updates") {
        const input = await body(request);
        const kind = stringField(input.kind, "kind", 3, 16);
        if (!new Set(["feature", "season", "message"]).has(kind))
          throw new Error("Invalid update kind");
        const args = [
          "publish",
          "--kind",
          kind,
          "--title",
          stringField(input.title, "title", 1, 55),
          "--body",
          stringField(input.body, "body", 1, 2_000),
        ];
        if (Object.hasOwn(input, "impact"))
          args.push("--impact", stringField(input.impact, "impact", 3, 32));
        return json(
          response,
          200,
          await runUpdates("player-updates.mjs", args),
        );
      }

      const playerMatch = url.pathname.match(/^\/api\/players\/([^/]+)$/);
      if (request.method === "GET" && playerMatch?.[1]) {
        const playerId = identifier(decodeURIComponent(playerMatch[1]));
        const [player, account] = await Promise.all([
          run("referee-player.mjs", [playerId]),
          runAccount("control-player.mjs", [playerId]),
        ]);
        return json(response, 200, mergePlayerAccount(player, account));
      }

      const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (request.method === "GET" && runMatch?.[1])
        return json(
          response,
          200,
          await run("referee-run.mjs", [
            identifier(decodeURIComponent(runMatch[1])),
          ]),
        );

      const decisionMatch = url.pathname.match(
        /^\/api\/runs\/([^/]+)\/decision$/,
      );
      if (request.method === "POST" && url.pathname === "/api/runs/decisions") {
        const input = await body(request);
        const runIds = bulkIdentifiers(input.runIds);
        // Validate the shared decision before the first write. Each run still
        // goes through the sanctioned, independently audited referee command.
        decisionArguments(runIds[0]!, input);
        // One run at a time: each referee-decide takes Drop's production
        // lock for its write and refuses at once when it is held, so runs
        // in parallel would fail each other (docs/OPERATIONS.md).
        const outcomes = await mapSequential(runIds, async (runId) => {
          try {
            const result = await run(
              "referee-decide.mjs",
              decisionArguments(runId, input),
            );
            return {
              ok: true as const,
              runId,
              ...(typeof result.runReference === "string"
                ? { runReference: result.runReference }
                : {}),
            };
          } catch (error) {
            return {
              ok: false as const,
              runId,
              detail:
                error instanceof Error ? error.message : "Decision failed",
            };
          }
        });
        const succeeded = outcomes
          .filter((outcome) => outcome.ok)
          .map(({ ok: _ok, ...outcome }) => outcome);
        const failed = outcomes
          .filter((outcome) => !outcome.ok)
          .map(({ ok: _ok, ...outcome }) => outcome);
        return json(response, 200, {
          status: failed.length ? "partial" : "ok",
          requested: runIds.length,
          succeeded,
          failed,
        });
      }
      if (request.method === "POST" && decisionMatch?.[1]) {
        const runId = identifier(decodeURIComponent(decisionMatch[1]));
        await run(
          "referee-decide.mjs",
          decisionArguments(runId, await body(request)),
        );
        return json(response, 200, await run("referee-run.mjs", [runId]));
      }

      const accessMatch = url.pathname.match(
        /^\/api\/players\/([^/]+)\/ranked-access$/,
      );
      if (request.method === "POST" && accessMatch?.[1]) {
        const playerId = identifier(decodeURIComponent(accessMatch[1]));
        await run(
          "referee-ranked-access.mjs",
          accessArguments(playerId, await body(request)),
        );
        const [player, account] = await Promise.all([
          run("referee-player.mjs", [playerId]),
          runAccount("control-player.mjs", [playerId]),
        ]);
        return json(response, 200, mergePlayerAccount(player, account));
      }

      if (request.method === "GET" || request.method === "HEAD") {
        const requested =
          url.pathname === "/"
            ? "index.html"
            : normalize(decodeURIComponent(url.pathname)).replace(/^\/+/, "");
        let path = resolve(options.staticRoot, requested);
        if (
          !path.startsWith(`${resolve(options.staticRoot)}/`) &&
          path !== resolve(options.staticRoot, "index.html")
        )
          return json(response, 404, { error: "not_found" });
        if (!existsSync(path) || !statSync(path).isFile())
          path = resolve(options.staticRoot, "index.html");
        if (!existsSync(path))
          return json(response, 503, { error: "admin_app_not_built" });
        response.writeHead(200, {
          "Cache-Control": path.endsWith("index.html")
            ? "no-store"
            : "public, max-age=3600",
          "Content-Type": MIME[extname(path)] ?? "application/octet-stream",
          "Content-Security-Policy":
            "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        if (request.method === "HEAD") return response.end();
        return createReadStream(path).pipe(response);
      }

      return json(response, 404, { error: "not_found" });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error";
      const status =
        /Invalid|must|required|JSON|too large|No profile|not in the current catalog/.test(
          detail,
        )
          ? 400
          : 502;
      return json(response, status, {
        error: status === 400 ? "invalid_request" : "referee_unavailable",
        detail,
      });
    }
  });
}
