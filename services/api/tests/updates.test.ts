import type { HttpRequest } from "../src/http.js";
import { describe, expect, it, vi } from "vitest";
import {
  renderUpdateMarkdownHtml,
  updateId,
  validateUpdateEntry,
  type UpdateEntry,
} from "../src/player-updates.js";
import {
  getUpdates,
  getUpdatesFeed,
  getUpdatesPage,
  publishUpdate,
  renderUpdatesFeed,
  renderUpdatesPage,
} from "../src/routes/updates.js";
import type { RouteContext } from "../src/routes/context.js";
const entry: UpdateEntry = {
  id: "season-137-opening-bell",
  kind: "season",
  publishedAt: "2026-10-05T10:00:00Z",
  title: "Season 137 opens on Higher / Lower",
  body: "The new season is live in **Higher / Lower**. [Play now](/#/higher-lower).",
};
function event(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): HttpRequest {
  return {
    path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    method,
    sourceIp: "127.0.0.1",
    requestId: "request-updates",
    body: body ? JSON.stringify(body) : undefined,
  } as HttpRequest;
}
function context(
  apiEvent: HttpRequest,
  repository: Record<string, ReturnType<typeof vi.fn>>,
): RouteContext {
  return {
    request: apiEvent,
    config: {
      tableName: "test-table",
      sessionSecret: "session",
      telemetryPepper: "pepper",
      updatesPublishToken: "test-publish-token",
      appUrl: "https://drop.example",
      elixirMcpBaseUrl: "https://elixir.example",
      elixirOAuthClientId: "",
      elixirOAuthClientSecret: "",
    },
    repository: repository as never,
  };
}
describe("player Update validation", () => {
  it("accepts the bounded inline Markdown vocabulary", () => {
    expect(validateUpdateEntry(entry)).toEqual(entry);
    expect(renderUpdateMarkdownHtml(entry.body)).toContain(
      "<strong>Higher / Lower</strong>",
    );
    expect(renderUpdateMarkdownHtml(entry.body)).toContain(
      '<a href="/#/higher-lower">Play now</a>',
    );
  });
  it("rejects unsupported Markdown, unsafe links, and invalid impact use", () => {
    expect(() =>
      validateUpdateEntry({ ...entry, body: "One.\n\nTwo." }),
    ).toThrow("one paragraph");
    expect(() =>
      validateUpdateEntry({
        ...entry,
        body: "[Bad](javascript:alert(1))",
      }),
    ).toThrow("unsupported destination");
    expect(() => validateUpdateEntry({ ...entry, impact: "gameplay" })).toThrow(
      "Only feature updates",
    );
  });
  it("creates stable date-and-title ids", () => {
    expect(
      updateId("Season 137: Higher / Lower!", new Date("2026-10-05T10:00:00Z")),
    ).toBe("2026-10-05-season-137-higher-lower");
  });
});
describe("player Update routes", () => {
  it("lists newest-first API records through the public read budget", async () => {
    const repository = {
      useRateLimit: vi.fn().mockResolvedValue(undefined),
      updates: vi.fn().mockResolvedValue([entry]),
    };
    const response = await getUpdates(
      context(event("GET", "/updates"), repository),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ entries: [entry] });
    expect(repository.updates).toHaveBeenCalledWith(100);
    expect(repository.useRateLimit).toHaveBeenCalledWith(
      "reads",
      expect.any(String),
      1200,
      3600,
    );
  });
  it("requires the publisher bearer token before writing", async () => {
    const repository = { publishUpdate: vi.fn() };
    await expect(
      publishUpdate(
        context(event("POST", "/admin/updates", entry), repository),
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "publisher_required" });
    await expect(
      publishUpdate(
        context(
          event("POST", "/admin/updates", entry, "nope-publish-token"),
          repository,
        ),
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "publisher_required" });
    expect(repository.publishUpdate).not.toHaveBeenCalled();
  });
  it("publishes immediately with the bearer token", async () => {
    const repository = {
      publishUpdate: vi.fn().mockResolvedValue({ entry, created: true }),
    };
    const response = await publishUpdate(
      context(
        event("POST", "/admin/updates", entry, "test-publish-token"),
        repository,
      ),
    );
    expect(response.statusCode).toBe(201);
    expect(repository.publishUpdate).toHaveBeenCalledWith(
      entry,
      "updates-bearer",
    );
  });
  it("serves the archive page with a policy that fits what it loads, and refuses framing", async () => {
    const repository = {
      useRateLimit: vi.fn().mockResolvedValue(undefined),
      updates: vi.fn().mockResolvedValue([entry]),
    };
    const response = await getUpdatesPage(
      context(event("GET", "/updates/"), repository),
      false,
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=60",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; img-src 'self'; font-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "DENY",
    });
    // The policy holds only while the page stays this plain: a same-origin
    // stylesheet and images, with no script, inline style or form.
    const html = response.body ?? "";
    expect(html).toContain('<link rel="stylesheet" href="/static-pages.css">');
    expect(html).not.toMatch(/<script|<style|\sstyle=|<form|<iframe/i);
    expect(
      [
        ...html.matchAll(
          /<(?:img|link rel="(?:icon|stylesheet)")[^>]*?(?:src|href)="([^"]+)"/g,
        ),
      ].map((match) => match[1]),
    ).toEqual([
      "/assets/icon/drop-icon-192.png",
      "/static-pages.css",
      "/assets/icon/drop-icon-192.png",
    ]);
    const head = await getUpdatesPage(
      context(event("HEAD", "/updates/"), repository),
      true,
    );
    expect(head.body).toBe("");
    expect(head.headers).toEqual(response.headers);
  });
  it("leaves the feed's headers as they were", async () => {
    const repository = {
      useRateLimit: vi.fn().mockResolvedValue(undefined),
      updates: vi.fn().mockResolvedValue([entry]),
    };
    const response = await getUpdatesFeed(
      context(event("GET", "/feed.xml"), repository),
      false,
    );
    expect(response.headers).toEqual({
      "content-type": "application/rss+xml; charset=utf-8",
      "cache-control": "public, max-age=60",
      "x-content-type-options": "nosniff",
    });
    expect(response.body).toContain("<title>Elixir Drop Updates</title>");
  });
  it("renders the archive and RSS from the same records", () => {
    const html = renderUpdatesPage([entry]);
    const xml = renderUpdatesFeed([entry]);
    expect(html).toContain('id="season-137-opening-bell"');
    expect(html).toContain("Season 137 opens on Higher / Lower");
    expect(html).toContain("<strong>Higher / Lower</strong>");
    expect(xml).toContain("<title>Elixir Drop Updates</title>");
    expect(xml).toContain(
      "https://drop.poapkings.com/updates/#season-137-opening-bell",
    );
  });
});
