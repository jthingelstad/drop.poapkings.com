import { describe, expect, it } from "vitest";
import type { HttpRequest } from "../src/http.js";
import { clientIp, clientIpHash, sha256 } from "../src/routes/context.js";

describe("resolved client IP", () => {
  it("uses only the server-resolved address, never public forwarding headers", () => {
    const request: HttpRequest = {
      method: "GET",
      path: "/health",
      requestId: "test",
      sourceIp: "203.0.113.7",
      headers: {
        "x-forwarded-for": "198.51.100.20",
        "x-elixir-drop-viewer-ip": "198.51.100.20",
      },
    };
    expect(clientIp(request)).toBe("203.0.113.7");
    expect(clientIpHash(request)).toBe(sha256("203.0.113.7"));
  });

  it("counts one IPv6 /64 as one caller, however its addresses are written", () => {
    const hash = (sourceIp: string) =>
      clientIpHash({
        method: "GET",
        path: "/health",
        requestId: "test",
        sourceIp,
        headers: {},
      });
    const home = hash("2001:db8:1:2:aaaa::1");
    expect(hash("2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee")).toBe(home);
    expect(hash("2001:db8:1:3:aaaa::1")).not.toBe(home);
    // "::" inside the network half: the host's own groups are not the network.
    expect(hash("2001:db8::1")).toBe(hash("2001:db8::2"));
    expect(hash("2001:db8::1")).toBe(hash("2001:db8:0:0:9::1"));
    expect(hash("::ffff:203.0.113.7")).toBe(hash("203.0.113.7"));
    expect(hash("203.0.113.7")).not.toBe(hash("203.0.113.8"));
  });
});
