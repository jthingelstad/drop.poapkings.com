// The shipped page's Content-Security-Policy names no loopback address: the
// player's browser has no business calling a port on the player's own machine.
// A developer running the API's HTTP server beside the dev server (see
// CONTRIBUTING.md, "How the local app talks to the backend") does need the
// page to reach another local port, so `vite serve` alone adds these back.
export const DEV_LOOPBACK_SOURCES = ['http://localhost:*', 'http://127.0.0.1:*', 'ws://localhost:*', 'ws://127.0.0.1:*']

export function withDevLoopbackSources(html: string): string {
  let found = false
  const result = html.replace(/connect-src ([^;"]*)/, (_match, sources: string) => {
    found = true
    return `connect-src ${sources.trimEnd()} ${DEV_LOOPBACK_SOURCES.join(' ')}`
  })
  if (!found) throw new Error('index.html has no connect-src directive to extend for local development')
  return result
}
