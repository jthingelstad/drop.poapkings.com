import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// --- Shared fixtures -------------------------------------------------------

const API_BASE = 'https://api.example'
const ISO = '2026-07-10T00:00:00.000Z'
const FUTURE = () => new Date(Date.now() + 1_000_000).toISOString()
// A session the server slid forward: 28 days out.
const RENEWED = () => new Date(Date.now() + 28 * 24 * 60 * 60 * 1000).toISOString()

const season = {
  id: 134,
  startsAt: '2026-07-06T10:00:00.000Z',
  endsAt: '2026-08-03T10:00:00.000Z',
  durationWeeks: 4
}

const playerFixture = {
  id: 'p1',
  email: 'ace@example.com',
  publicName: 'Ace',
  totalGames: 10,
  xp: 5,
  level: 2,
  levelStartGames: 0,
  nextLevelGames: 20,
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: ISO
}

const publicPlayer = {
  id: 'p1',
  publicName: 'Ace',
  totalGames: 10,
  xp: 5,
  level: 2
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

// ===========================================================================
// api.ts — fetch is mocked; the real module is exercised.
// ===========================================================================

describe('api.ts request helpers', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  // Build a fetch mock whose first call answers /api-config.json and whose
  // second answers the endpoint under test.
  function stubFetch(endpointResponse: Response, baseUrl = API_BASE) {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ apiBaseUrl: baseUrl }))
      .mockResolvedValueOnce(endpointResponse)
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  // The request that is not the /api-config.json bootstrap.
  function endpointCall(fetchMock: ReturnType<typeof vi.fn>) {
    const call = fetchMock.mock.calls.find(([url]) => !String(url).endsWith('/api-config.json'))
    if (!call) throw new Error('endpoint fetch was never issued')
    const [url, init] = call as [string, RequestInit & { headers: Headers }]
    return { url, init, headers: init.headers }
  }

  it('startElixirLogin passes an attributed-share recruiter token', async () => {
    const fetchMock = stubFetch(json({ url: 'https://elixir.test/oauth/authorize', pollId: 'poll-1', mode: 'sign-in' }))
    const { startElixirLogin } = await import('../../src/lib/api')

    await startElixirLogin(undefined, undefined, { token: 'AB2CD3' })

    const { url, init } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/auth/elixir/start`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ recruiterToken: 'AB2CD3' })
  })

  it('startElixirLogin passes a deterministic badge-share recruiter', async () => {
    const fetchMock = stubFetch(json({ url: 'https://elixir.test/oauth/authorize', pollId: 'poll-1', mode: 'sign-in' }))
    const { startElixirLogin } = await import('../../src/lib/api')
    const playerId = '11111111-1111-4111-8111-111111111111'

    await startElixirLogin('/surge', undefined, { playerId, badgeSlug: 'clockbreaker', rungIndex: 3 })

    const { init } = endpointCall(fetchMock)
    expect(JSON.parse(init.body as string)).toEqual({
      returnTo: '/surge',
      recruiterShare: { playerId, badgeSlug: 'clockbreaker', rungIndex: 3 }
    })
  })

  it('publishes an earned badge rung with the current session', async () => {
    const playerId = '11111111-1111-4111-8111-111111111111'
    const response = {
      playerId,
      slug: 'clockbreaker',
      rungIndex: 3,
      url: 'https://drop.example/share/P1111111111/badge/clockbreaker/4',
      preview: {
        playerName: 'Ace',
        slug: 'clockbreaker',
        name: 'Clockbreaker',
        tier: 'copper',
        chip: '35s',
        rungIndex: 3,
        rungCount: 12,
        requirement: 'Fastest Surge run'
      }
    }
    const fetchMock = stubFetch(json(response, 201))
    const { publishBadgeShare } = await import('../../src/lib/api')

    await expect(publishBadgeShare('clockbreaker', 3, 'session-token')).resolves.toEqual(response)

    const { url, init, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/badges/clockbreaker/share`)
    expect(init.method).toBe('POST')
    expect(headers.get('authorization')).toBe('Bearer session-token')
    expect(JSON.parse(init.body as string)).toEqual({ rungIndex: 3 })
  })

  it('uploads a rendered badge preview to the earned rung', async () => {
    const fetchMock = stubFetch(json({ ok: true }))
    const { uploadBadgeShareImage } = await import('../../src/lib/api')

    await expect(
      uploadBadgeShareImage('clockbreaker', 3, new Blob(['png'], { type: 'image/png' }), 'session-token')
    ).resolves.toEqual({ ok: true })

    const { url, init } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/badges/clockbreaker/share`)
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ rungIndex: 3, image: 'cG5n' })
  })

  it('publishes the signed-in player profile at its permanent link', async () => {
    const payload = {
      playerId: 'player-one',
      url: 'https://drop.poapkings.com/share/P1111111111',
      preview: {
        playerName: 'Drop King',
        xp: 900,
        arena: 8,
        badgeCount: 1,
        badges: [{ slug: 'clockbreaker', name: 'Clockbreaker', tier: 'gold', chip: '25s' }]
      }
    }
    const fetchMock = stubFetch(json(payload))
    const { publishProfileShare } = await import('../../src/lib/api')

    await expect(publishProfileShare('session-token')).resolves.toEqual(payload)

    const { url, init, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/me/share`)
    expect(init.method).toBe('POST')
    expect(headers.get('authorization')).toBe('Bearer session-token')
  })

  it('uploads the rendered profile preview', async () => {
    const fetchMock = stubFetch(json({ ok: true }))
    const { uploadProfileShareImage } = await import('../../src/lib/api')

    await expect(uploadProfileShareImage(new Blob(['png'], { type: 'image/png' }), 'session-token')).resolves.toEqual({
      ok: true
    })

    const { url, init } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/me/share`)
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ image: 'cG5n' })
  })

  it('sets accept and content-type headers on a body request', async () => {
    const fetchMock = stubFetch(json({ session: { token: 's1', expiresAt: FUTURE() } }))
    const { redeemLogin } = await import('../../src/lib/api')

    await redeemLogin('magic-token')
    const { headers } = endpointCall(fetchMock)
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('content-type')).toBe('application/json')
  })

  it('redeemLogin POSTs the token to /auth/redeem', async () => {
    const fetchMock = stubFetch(json({ session: { token: 's1', expiresAt: FUTURE() } }))
    const { redeemLogin } = await import('../../src/lib/api')

    const result = await redeemLogin('magic-token')
    expect(result.session.token).toBe('s1')
    const { url, init } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/auth/redeem`)
    expect(JSON.parse(init.body as string)).toEqual({ token: 'magic-token' })
  })

  it('pollLogin names this browser and returns the not-ready, elsewhere and ready shapes', async () => {
    const fetchMock = stubFetch(json({ ready: false }))
    const { pollLogin } = await import('../../src/lib/api')
    await expect(pollLogin('poll-1', 'browser-key')).resolves.toEqual({ ready: false })
    expect(JSON.parse(endpointCall(fetchMock).init.body as string)).toEqual({
      pollId: 'poll-1',
      browser: 'browser-key'
    })

    vi.resetModules()
    stubFetch(json({ ready: false, elsewhere: true }))
    const { pollLogin: pollElsewhere } = await import('../../src/lib/api')
    await expect(pollElsewhere('poll-1', 'browser-key')).resolves.toEqual({ ready: false, elsewhere: true })

    vi.resetModules()
    const session = { token: 's2', expiresAt: FUTURE() }
    stubFetch(json({ ready: true, session }))
    const { pollLogin: pollAgain } = await import('../../src/lib/api')
    await expect(pollAgain('poll-1', 'browser-key')).resolves.toEqual({ ready: true, session })
  })

  it('refreshLogin sends the bearer token to /auth/refresh', async () => {
    const fetchMock = stubFetch(json({ session: { token: 's3', expiresAt: FUTURE() } }))
    const { refreshLogin } = await import('../../src/lib/api')

    await refreshLogin('session-token')
    const { url, init, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/auth/refresh`)
    expect(init.method).toBe('POST')
    expect(headers.get('authorization')).toBe('Bearer session-token')
  })

  it('getMe GETs /me with the bearer token and returns player + runs', async () => {
    const fetchMock = stubFetch(json({ player: playerFixture, recentRuns: [] }))
    const { getMe } = await import('../../src/lib/api')

    const result = await getMe('tok')
    expect(result.player.id).toBe('p1')
    expect(result.recentRuns).toEqual([])
    const { url, init, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/me`)
    expect(init.method ?? 'GET').toBe('GET')
    expect(headers.get('authorization')).toBe('Bearer tok')
  })

  it('getSeasonHistory validates the full season drill-down response', async () => {
    const run = {
      runId: 'run-1',
      mode: 'surge',
      score: 21_000,
      seasonId: 134,
      completedAt: ISO
    }
    const fetchMock = stubFetch(json({ seasons: [{ id: 134, games: 1, runs: [run] }] }))
    const { getSeasonHistory } = await import('../../src/lib/api')

    await expect(getSeasonHistory('tok')).resolves.toEqual({ seasons: [{ id: 134, games: 1, runs: [run] }] })
    const { url, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/me/seasons`)
    expect(headers.get('authorization')).toBe('Bearer tok')
  })

  it('patchMe PATCHes /me and returns the updated player', async () => {
    const stamped = '2026-11-14T12:00:00.000Z'
    const fetchMock = stubFetch(json({ player: { ...playerFixture, lastOpenedUpdates: stamped } }))
    const { patchMe } = await import('../../src/lib/api')

    const result = await patchMe('tok', { lastOpenedUpdates: stamped })
    expect(result.player.lastOpenedUpdates).toBe(stamped)
    const { url, init } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/me`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ lastOpenedUpdates: stamped })
  })

  it('deleteMe DELETEs /me with the confirmation', async () => {
    const fetchMock = stubFetch(json({ ok: true }))
    const { deleteMe } = await import('../../src/lib/api')

    const result = await deleteMe('tok', 'DELETE')
    expect(result).toEqual({ ok: true })
    const { url, init } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/me`)
    expect(init.method).toBe('DELETE')
    expect(JSON.parse(init.body as string)).toEqual({ confirmation: 'DELETE' })
  })

  it('startRun POSTs the mode and validates the signed challenge', async () => {
    const started = {
      runId: 'r1',
      runToken: 'rt1',
      mode: 'surge',
      challenge: { mode: 'surge', cardIds: [26000000, 26000001] },
      guest: true,
      expiresAt: FUTURE()
    }
    const fetchMock = stubFetch(json(started))
    const { startRun } = await import('../../src/lib/api')

    const result = await startRun('surge')
    expect(result.runToken).toBe('rt1')
    expect(result.guest).toBe(true)
    const { url, init, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/runs/start`)
    expect(init.method).toBe('POST')
    // Guest run: no session token was supplied, so no authorization header.
    expect(headers.get('authorization')).toBeNull()
    expect(JSON.parse(init.body as string)).toEqual({ mode: 'surge' })
  })

  it('completeRun POSTs the run token + transcript and parses a guest completion', async () => {
    const completion = { accepted: true, guest: true, mode: 'surge', score: 12.5, season }
    const fetchMock = stubFetch(json(completion))
    const { completeRun } = await import('../../src/lib/api')

    const result = await completeRun('rt1', { taps: 3 }, 'tok')
    expect(result).toMatchObject({ accepted: true, guest: true, score: 12.5 })
    const { url, init, headers } = endpointCall(fetchMock)
    expect(url).toBe(`${API_BASE}/runs/complete`)
    expect(headers.get('authorization')).toBe('Bearer tok')
    expect(JSON.parse(init.body as string)).toEqual({ runToken: 'rt1', transcript: { taps: 3 } })
  })

  it('automatically retries a transient completion failure because the endpoint is idempotent', async () => {
    const completion = {
      accepted: true,
      runId: 'run-1',
      mode: 'surge',
      score: 12_500,
      season,
      completedAt: ISO,
      totalGames: 11,
      xp: 20,
      level: 2,
      levelStartGames: 0,
      nextLevelGames: 20
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ apiBaseUrl: API_BASE }))
      .mockResolvedValueOnce(json({ error: { code: 'temporarily_unavailable', message: 'Try again.' } }, 503))
      .mockResolvedValueOnce(json(completion, 200))
    vi.stubGlobal('fetch', fetchMock)
    const { completeRun } = await import('../../src/lib/api')

    await expect(completeRun('rt1', { taps: 3 }, 'tok')).resolves.toMatchObject({ runId: 'run-1' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('requests the stored acknowledgement when the richer fresh completion response is invalid', async () => {
    const completion = {
      accepted: true,
      runId: 'run-1',
      mode: 'practice',
      score: 100,
      season,
      ranked: false,
      completedAt: ISO,
      totalGames: 11,
      xp: 20,
      level: 2,
      levelStartGames: 0,
      nextLevelGames: 20
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ apiBaseUrl: API_BASE }))
      .mockResolvedValueOnce(json({ ...completion, badges: { badges: [{ slug: 'reps', value: null }] } }, 201))
      .mockResolvedValueOnce(json(completion, 200))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { completeRun } = await import('../../src/lib/api')

    await expect(completeRun('rt1', { answers: [] }, 'tok')).resolves.toMatchObject({ runId: 'run-1' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('getStats GETs /stats and returns the parsed stats', async () => {
    const fetchMock = stubFetch(json({ trophyRoadGames: 601, currentSeason: season }))
    const { getStats } = await import('../../src/lib/api')

    const result = await getStats()
    expect(result.trophyRoadGames).toBe(601)
    expect(endpointCall(fetchMock).url).toBe(`${API_BASE}/stats`)
  })

  it('getLeaderboard builds the season query by default', async () => {
    const fetchMock = stubFetch(
      json({
        mode: 'surge',
        currentSeason: season,
        entries: [{ rank: 1, score: 9, achievedAt: ISO, player: publicPlayer }]
      })
    )
    const { getLeaderboard } = await import('../../src/lib/api')

    const result = await getLeaderboard('surge')
    expect(result.entries[0]?.rank).toBe(1)
    expect(endpointCall(fetchMock).url).toBe(`${API_BASE}/leaderboards?mode=surge`)
  })

  it('getLeaderboard appends the all-time scope', async () => {
    const fetchMock = stubFetch(json({ mode: 'surge', scope: 'all-time', currentSeason: season, entries: [] }))
    const { getLeaderboard } = await import('../../src/lib/api')

    await getLeaderboard('surge', 'all-time')
    expect(endpointCall(fetchMock).url).toBe(`${API_BASE}/leaderboards?mode=surge&scope=all-time`)
  })

  it('getLeaderboard sends a Clash season number for a historical board', async () => {
    const fetchMock = stubFetch(json({ mode: 'rain', scope: 'season', currentSeason: season, entries: [] }))
    const { getLeaderboard } = await import('../../src/lib/api')

    await getLeaderboard('rain', 'season', undefined, undefined, '135')
    expect(endpointCall(fetchMock).url).toBe(`${API_BASE}/leaderboards?mode=rain&season=135`)
    expect(endpointCall(fetchMock).url).not.toContain('2026-')
  })

  it('bounds leaderboard fan-out to two requests while all boards still resolve', async () => {
    const releases: Array<() => void> = []
    let active = 0
    let maxActive = 0
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = requestUrl(input)
      if (url.endsWith('/api-config.json')) return Promise.resolve(json({ apiBaseUrl: API_BASE }))
      const mode = new URL(url).searchParams.get('mode')
      active += 1
      maxActive = Math.max(maxActive, active)
      return new Promise<Response>((resolve) => {
        releases.push(() => {
          active -= 1
          resolve(json({ mode, currentSeason: season, entries: [] }))
        })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { getLeaderboard } = await import('../../src/lib/api')

    const requests = ['surge', 'higher-lower', 'trade', 'survival', 'rain'].map((mode) =>
      getLeaderboard(mode as 'surge' | 'higher-lower' | 'trade' | 'survival' | 'rain')
    )
    const endpointCalls = () =>
      fetchMock.mock.calls.filter(([url]) => !requestUrl(url).endsWith('/api-config.json')).length

    await vi.waitFor(() => expect(endpointCalls()).toBe(2))
    releases.shift()?.()
    await vi.waitFor(() => expect(endpointCalls()).toBe(3))
    releases.shift()?.()
    await vi.waitFor(() => expect(endpointCalls()).toBe(4))
    releases.shift()?.()
    await vi.waitFor(() => expect(endpointCalls()).toBe(5))
    for (const release of releases.splice(0)) release()

    await expect(Promise.all(requests)).resolves.toHaveLength(5)
    expect(maxActive).toBe(2)
  })

  it('getActivity requests the given limit', async () => {
    const fetchMock = stubFetch(
      json({ seasonId: 134, entries: [{ mode: 'surge', score: 9, achievedAt: ISO, player: publicPlayer }] })
    )
    const { getActivity } = await import('../../src/lib/api')

    const result = await getActivity(5)
    expect(result.seasonId).toBe(134)
    expect(result.windowHours).toBe(24)
    expect(result.entries[0]?.runCount).toBe(1)
    expect(endpointCall(fetchMock).url).toBe(`${API_BASE}/activity?limit=5`)
  })

  it('getPublicPlayer encodes the selected id and validates its public profile', async () => {
    const fetchMock = stubFetch(
      json({
        player: {
          ...publicPlayer,
          playerTag: '#UL2V9QRGO',
          clashRoyale: {
            tag: '#UL2V9QRGO',
            status: 'ready',
            name: 'King Thing',
            clan: { tag: '#J2RGCRVG', name: 'POAP KINGS', badgeId: 16000000 }
          },
          levelStartGames: 0,
          nextLevelGames: 20
        },
        recentRuns: []
      })
    )
    const { getPublicPlayer } = await import('../../src/lib/api')

    const result = await getPublicPlayer('player/id')
    expect(result.player.publicName).toBe('Ace')
    expect(result.player.clashRoyale?.name).toBe('King Thing')
    expect(result.player.clashRoyale?.clan?.name).toBe('POAP KINGS')
    expect(endpointCall(fetchMock).url).toBe(`${API_BASE}/players/player%2Fid`)
  })

  it('throws ApiError with the server status + code on a non-2xx response', async () => {
    stubFetch(json({ error: { code: 'authentication_required', message: 'Sign in to play.' } }, 401))
    const { getMe, ApiError } = await import('../../src/lib/api')

    const error = await getMe('tok').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 401, code: 'authentication_required', message: 'Sign in to play.' })
  })

  it('falls back to request_failed when the error body has no code', async () => {
    stubFetch(json({}, 403))
    const { patchMe } = await import('../../src/lib/api')

    await expect(patchMe('tok', {})).rejects.toMatchObject({ status: 403, code: 'request_failed' })
  })

  it('throws a 502 invalid_response ApiError when the payload fails the contract', async () => {
    stubFetch(json({ player: { id: 'p1' } })) // missing required player fields
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { getMe } = await import('../../src/lib/api')

    await expect(getMe('tok')).rejects.toMatchObject({ status: 502, code: 'invalid_response' })
  })

  it('throws 503 api_unavailable when the resolved base URL is empty', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ apiBaseUrl: '' }))
    vi.stubGlobal('fetch', fetchMock)
    const { getStats } = await import('../../src/lib/api')

    await expect(getStats()).rejects.toMatchObject({ status: 503, code: 'api_unavailable' })
    // Only the config bootstrap was fetched; the endpoint call was skipped.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api-config.json')
  })

  it('resolves the base URL once and reuses it across calls', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ apiBaseUrl: API_BASE }))
      .mockResolvedValueOnce(json({ trophyRoadGames: 1, currentSeason: season }))
      .mockResolvedValueOnce(json({ trophyRoadGames: 2, currentSeason: season }))
    vi.stubGlobal('fetch', fetchMock)
    const { getStats } = await import('../../src/lib/api')

    await getStats()
    await getStats()
    // config bootstrap fetched exactly once (memoized), plus two endpoint calls.
    const configCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api-config.json'))
    expect(configCalls).toHaveLength(1)
  })
})

// ===========================================================================
// account.ts — the api module is mocked at the boundary.
// ===========================================================================

describe('account.ts state machine', () => {
  function apiFactory() {
    class ApiError extends Error {
      constructor(
        readonly status: number,
        readonly code: string,
        message: string
      ) {
        super(message)
        this.name = 'ApiError'
      }
    }
    return {
      ApiError,
      deleteMe: vi.fn(),
      getMe: vi.fn(),
      patchMe: vi.fn(),
      redeemLogin: vi.fn(),
      refreshLogin: vi.fn()
    }
  }

  beforeEach(() => {
    vi.resetModules()
    vi.doMock('../../src/lib/api', apiFactory)
  })

  afterEach(() => {
    vi.doUnmock('../../src/lib/api')
  })

  const SESSION_KEY = 'elixirdrop:session:v1'
  const meResponse = {
    player: playerFixture,
    recentRuns: [{ runId: 'run1', mode: 'surge' as const, score: 5, seasonId: 134, completedAt: ISO }]
  }

  async function load() {
    const account = await import('../../src/lib/account')
    const api = await import('../../src/lib/api')
    return { account, api }
  }

  it('initializeAccount with no stored session becomes anonymous', async () => {
    const { account, api } = await load()

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('anonymous')
    expect(account.player.value).toBeNull()
    expect(account.recentRuns.value).toEqual([])
    expect(vi.mocked(api.refreshLogin)).not.toHaveBeenCalled()
  })

  it('initializeAccount with a valid stored session authenticates and persists the refreshed session', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt: FUTURE() }))
    const { account, api } = await load()
    const refreshed = { session: { token: 't2', expiresAt: RENEWED() } }
    vi.mocked(api.refreshLogin).mockResolvedValue(refreshed)
    vi.mocked(api.getMe).mockResolvedValue(meResponse)

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('authenticated')
    expect(account.player.value?.id).toBe('p1')
    expect(account.recentRuns.value).toHaveLength(1)
    expect(vi.mocked(api.getMe)).toHaveBeenCalledWith('t2')
    const stored = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null')
    expect(stored.token).toBe('t2')
    expect(account.sessionToken()).toBe('t2')
  })

  it('keeps a session the server handed back unchanged while it can outlast a game', async () => {
    // A profile whose identity has not been read from Elixir yet: the server
    // returns the same token and expiry rather than sliding it.
    const expiresAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt }))
    const { account, api } = await load()
    vi.mocked(api.refreshLogin).mockResolvedValue({ session: { token: 't1', expiresAt } })
    vi.mocked(api.getMe).mockResolvedValue(meResponse)

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('authenticated')
    expect(JSON.parse(localStorage.getItem(SESSION_KEY) || 'null')).toEqual({ token: 't1', expiresAt })
  })

  it('ends a session at load, as an ordinary sign-out, once it could end inside a game', async () => {
    const expiresAt = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString()
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt }))
    localStorage.setItem('elixirdrop:records', '{"surge":1}')
    const { account, api } = await load()
    vi.mocked(api.refreshLogin).mockResolvedValue({ session: { token: 't1', expiresAt } })

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('anonymous')
    expect(account.accountError.value).toBe('')
    expect(account.player.value).toBeNull()
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(account.sessionToken()).toBeUndefined()
    expect(vi.mocked(api.getMe)).not.toHaveBeenCalled()
    // Local play on this device is untouched.
    expect(localStorage.getItem('elixirdrop:records')).toBe('{"surge":1}')
  })

  it('exposes a valid stored session before account refresh finishes', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 'stored', expiresAt: FUTURE() }))
    const { account } = await load()

    expect(account.sessionToken()).toBe('stored')
  })

  it('initializeAccount clears the session and goes anonymous on a 401', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt: FUTURE() }))
    const { account, api } = await load()
    vi.mocked(api.refreshLogin).mockRejectedValue(new api.ApiError(401, 'authentication_required', 'Sign in.'))

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('anonymous')
    expect(account.player.value).toBeNull()
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(account.sessionToken()).toBeUndefined()
  })

  it('initializeAccount reports unavailable on a non-401 error and keeps the message', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt: FUTURE() }))
    const { account, api } = await load()
    vi.mocked(api.refreshLogin).mockRejectedValue(new api.ApiError(503, 'service_unavailable', 'Services are down.'))

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('unavailable')
    expect(account.accountError.value).toBe('Services are down.')
  })

  it('initializeAccount treats an expired stored session as anonymous without refreshing', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt: '2000-01-01T00:00:00.000Z' }))
    const { account, api } = await load()

    await account.initializeAccount()

    expect(account.accountStatus.value).toBe('anonymous')
    expect(vi.mocked(api.refreshLogin)).not.toHaveBeenCalled()
  })

  it('initializeAccount de-duplicates concurrent callers', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: 't1', expiresAt: FUTURE() }))
    const { account, api } = await load()
    vi.mocked(api.refreshLogin).mockResolvedValue({ session: { token: 't2', expiresAt: RENEWED() } })
    vi.mocked(api.getMe).mockResolvedValue(meResponse)

    await Promise.all([account.initializeAccount(), account.initializeAccount()])

    expect(vi.mocked(api.refreshLogin)).toHaveBeenCalledTimes(1)
  })

  it('redeemAccount hydrates the session and authenticates', async () => {
    const { account, api } = await load()
    vi.mocked(api.redeemLogin).mockResolvedValue({ session: { token: 'redeemed', expiresAt: FUTURE() } })
    vi.mocked(api.getMe).mockResolvedValue(meResponse)

    const referral = await import('../../src/lib/referral')
    referral.rememberRecruiter('AB2CD3')

    const player = await account.redeemAccount('magic')

    expect(player.id).toBe('p1')
    // A completed sign-in is what forgets the Recruiter attribution.
    expect(referral.recruiterAttribution()).toBeUndefined()
    expect(account.accountStatus.value).toBe('authenticated')
    expect(account.sessionToken()).toBe('redeemed')
    expect(JSON.parse(localStorage.getItem(SESSION_KEY) || 'null').token).toBe('redeemed')
  })

  it('applyPolledSession hydrates a handed-off session', async () => {
    const { account, api } = await load()
    vi.mocked(api.getMe).mockResolvedValue(meResponse)

    await account.applyPolledSession({ token: 'polled', expiresAt: FUTURE() })

    expect(account.accountStatus.value).toBe('authenticated')
    expect(account.sessionToken()).toBe('polled')
  })

  it('requiredSessionToken throws a 401 ApiError without a session and returns the token with one', async () => {
    const { account, api } = await load()
    expect(() => account.requiredSessionToken()).toThrowError(api.ApiError)

    vi.mocked(api.getMe).mockResolvedValue(meResponse)
    await account.applyPolledSession({ token: 'live', expiresAt: FUTURE() })
    expect(account.requiredSessionToken()).toBe('live')
  })

  it('updateAccount rejects without a session and patches the player with one', async () => {
    const { account, api } = await load()
    const stamp = '2026-11-14T12:00:00.000Z'
    await expect(account.updateAccount({ lastOpenedUpdates: stamp })).rejects.toThrow('Sign in')

    vi.mocked(api.getMe).mockResolvedValue(meResponse)
    await account.applyPolledSession({ token: 'live', expiresAt: FUTURE() })
    vi.mocked(api.patchMe).mockResolvedValue({ player: { ...playerFixture, lastOpenedUpdates: stamp } })

    await account.updateAccount({ lastOpenedUpdates: stamp })
    expect(account.player.value?.lastOpenedUpdates).toBe(stamp)
    expect(vi.mocked(api.patchMe)).toHaveBeenCalledWith('live', { lastOpenedUpdates: stamp })
  })

  it('refreshAccount signs out and rethrows on a 401', async () => {
    const { account, api } = await load()
    vi.mocked(api.getMe).mockResolvedValueOnce(meResponse)
    await account.applyPolledSession({ token: 'live', expiresAt: FUTURE() })

    vi.mocked(api.getMe).mockRejectedValueOnce(new api.ApiError(401, 'authentication_required', 'Expired.'))
    await expect(account.refreshAccount()).rejects.toMatchObject({ status: 401 })
    expect(account.accountStatus.value).toBe('anonymous')
    expect(account.sessionToken()).toBeUndefined()
  })

  it('deleteAccount deletes then signs out', async () => {
    const { account, api } = await load()
    vi.mocked(api.getMe).mockResolvedValue(meResponse)
    await account.applyPolledSession({ token: 'live', expiresAt: FUTURE() })
    vi.mocked(api.deleteMe).mockResolvedValue({ ok: true })

    await account.deleteAccount('DELETE')

    expect(vi.mocked(api.deleteMe)).toHaveBeenCalledWith('live', 'DELETE')
    expect(account.accountStatus.value).toBe('anonymous')
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
  })

  it('signOut clears every signal and storage', async () => {
    const { account, api } = await load()
    vi.mocked(api.getMe).mockResolvedValue(meResponse)
    await account.applyPolledSession({ token: 'live', expiresAt: FUTURE() })

    account.signOut()

    expect(account.player.value).toBeNull()
    expect(account.recentRuns.value).toEqual([])
    expect(account.accountStatus.value).toBe('anonymous')
    expect(account.sessionToken()).toBeUndefined()
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
  })

  it('applyRunProgress merges progress only when a player and totalGames exist', async () => {
    const { account } = await load()

    // No player yet: no-op.
    account.applyRunProgress({ totalGames: 99 })
    expect(account.player.value).toBeNull()

    account.player.value = { ...playerFixture }
    // Missing totalGames: no-op.
    account.applyRunProgress({ xp: 500 })
    expect(account.player.value.xp).toBe(playerFixture.xp)

    account.applyRunProgress({ totalGames: 11, xp: 9, level: 3 })
    expect(account.player.value.totalGames).toBe(11)
    expect(account.player.value.xp).toBe(9)
    expect(account.player.value.level).toBe(3)
    // Unspecified fields fall back to the prior value.
    expect(account.player.value.nextLevelGames).toBe(playerFixture.nextLevelGames)
  })

  it('recordRecentRun prepends, de-duplicates by runId, and caps at 20', async () => {
    const { account } = await load()
    const run = (id: string) => ({ runId: id, mode: 'surge' as const, score: 1, seasonId: 134, completedAt: ISO })

    account.recentRuns.value = Array.from({ length: 20 }, (_, i) => run(`old-${i}`))
    account.recordRecentRun(run('new'))
    expect(account.recentRuns.value).toHaveLength(20)
    expect(account.recentRuns.value[0]?.runId).toBe('new')

    account.recordRecentRun(run('new'))
    expect(account.recentRuns.value.filter((r) => r.runId === 'new')).toHaveLength(1)
  })
})

// ===========================================================================
// Sign in with Elixir — the account helpers remember the pending flow per tab
// and leave for Elixir; the API helpers hit the three new routes.
// ===========================================================================

describe('sign in with Elixir helpers', () => {
  beforeEach(() => {
    vi.resetModules()
    sessionStorage.clear()
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('beginElixirLogin asks the API, remembers the poll id, and navigates to Elixir', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        calls.push({ url, init })
        if (url.endsWith('/api-config.json')) return json({ apiBaseUrl: API_BASE })
        if (url.endsWith('/auth/elixir/start'))
          return json({
            url: 'https://elixir.test/oauth/authorize?state=s1',
            pollId: 'poll-123456789012345678',
            mode: 'sign-in'
          })
        return json({}, 404)
      })
    )
    const assign = vi.fn()
    vi.stubGlobal('location', { href: 'https://drop.test/#/login', assign })
    const account = await import('../../src/lib/account')
    await account.beginElixirLogin('/surge')
    expect(assign).toHaveBeenCalledWith('https://elixir.test/oauth/authorize?state=s1')
    const start = calls.find((c) => c.url.endsWith('/auth/elixir/start'))!
    // The start names this browser by a key it makes once and keeps.
    const browser = localStorage.getItem(account.LOGIN_BROWSER_KEY)
    expect(browser).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(start.init?.body as string)).toEqual({ returnTo: '/surge', browser })
    expect(account.loginBrowserKey()).toBe(browser)
    const pending = account.pendingElixirLogin()
    expect(pending).toMatchObject({ pollId: 'poll-123456789012345678', returnTo: '/surge', mode: 'sign-in' })
    account.clearPendingElixirLogin()
    expect(account.pendingElixirLogin()).toBeUndefined()
  })

  it('a signed-out start carries Recruiter attribution, and a retry carries it again', async () => {
    const bodies: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        if (url.endsWith('/api-config.json')) return json({ apiBaseUrl: API_BASE })
        bodies.push(JSON.parse(init?.body as string))
        return json({ url: 'https://elixir.test/oauth/authorize?state=s1', pollId: 'poll-1', mode: 'sign-in' })
      })
    )
    vi.stubGlobal('location', { href: 'https://drop.test/#/login', assign: vi.fn() })
    const referral = await import('../../src/lib/referral')
    referral.rememberRecruiter('AB2CD3')
    const account = await import('../../src/lib/account')
    await account.beginElixirLogin(undefined)
    expect(bodies[0]).toMatchObject({ recruiterToken: 'AB2CD3' })
    // Cancelled at Elixir, or a callback error: the attribution survives.
    expect(referral.recruiterAttribution()).toEqual({ token: 'AB2CD3' })
    await account.beginElixirLogin(undefined)
    expect(bodies[1]).toMatchObject({ recruiterToken: 'AB2CD3' })
  })

  it('a stale pending flow is ignored', async () => {
    const account = await import('../../src/lib/account')
    sessionStorage.setItem(
      account.ELIXIR_LOGIN_KEY,
      JSON.stringify({ pollId: 'p', returnTo: '', mode: 'sign-in', startedAt: Date.now() - 20 * 60_000 })
    )
    expect(account.pendingElixirLogin()).toBeUndefined()
  })
})
