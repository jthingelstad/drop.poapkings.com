import { signal } from '@preact/signals'
import type { Player } from '@elixir-drop/contracts'
import type { BadgeState } from './badges'
import { ApiError, deleteMe, getMe, patchMe, redeemLogin, refreshLogin, startElixirLogin, type RecentRun } from './api'
import { clearRecruiter, recruiterAttribution } from './referral'

interface StoredSession {
  token: string
  expiresAt: string
}

const SESSION_KEY = 'elixirdrop:session:v1'
// The longest a recorded game lives (Practice, 24 hours): a session that
// cannot outlast one is ended at load rather than in the middle of a game.
const SESSION_END_MARGIN_MS = 24 * 60 * 60 * 1000

export const player = signal<Player | null>(null)
export const recentRuns = signal<RecentRun[]>([])
// Server-owned badge ladders, refreshed with the rest of /me. Empty for a
// signed-out player: badges are per-account and there is nothing to show.
export const badges = signal<BadgeState[]>([])
// True on the one response that rebuilt a player's ladders from history, so the
// UI can show a single "here's what you've already earned" summary instead of
// queueing forty celebrations.
export const badgesBackfilled = signal(false)
export type AccountStatus = 'loading' | 'anonymous' | 'authenticated' | 'unavailable'
export const accountStatus = signal<AccountStatus>('loading')
export const accountError = signal('')
let session: StoredSession | undefined
let initialization: Promise<void> | undefined

function loadSession(): StoredSession | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null') as StoredSession | null
    if (!value?.token || new Date(value.expiresAt).getTime() <= Date.now()) return undefined
    return value
  } catch {
    return undefined
  }
}

function saveSession(value: StoredSession | undefined): void {
  session = value
  try {
    if (value) localStorage.setItem(SESSION_KEY, JSON.stringify(value))
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    // Keep the in-memory session usable when browser storage is unavailable.
  }
}

export function sessionToken(): string | undefined {
  // Shared-run routes render before the account refresh gate so anyone can
  // open them. Honor a still-valid stored session during that first render;
  // otherwise the sharer's own direct-link load could be counted as reach.
  return session?.token ?? loadSession()?.token
}

export function requiredSessionToken(): string {
  if (!session?.token) throw new ApiError(401, 'authentication_required', 'Sign in to play.')
  return session.token
}

export function initializeAccount(): Promise<void> {
  initialization ??= initializeAccountOnce().finally(() => {
    initialization = undefined
  })
  return initialization
}

async function initializeAccountOnce(): Promise<void> {
  accountError.value = ''
  accountStatus.value = 'loading'
  const storedSession = loadSession()
  if (storedSession) session = storedSession
  else if (!session || new Date(session.expiresAt).getTime() <= Date.now()) session = undefined
  if (!session) {
    player.value = null
    recentRuns.value = []
    badges.value = []
    accountStatus.value = 'anonymous'
    return
  }
  try {
    const refreshed = await refreshLogin(session.token)
    // The server slides a session only once the profile's identity has been
    // read from Elixir; otherwise it hands the same session back. One that
    // could end inside a game started now (Practice lives a day) ends here
    // instead, at load, as an ordinary sign-out: no game breaks mid-run, and
    // the next Sign in with Elixir brings the real name and picture.
    if (new Date(refreshed.session.expiresAt).getTime() - Date.now() <= SESSION_END_MARGIN_MS) {
      signOut()
      return
    }
    saveSession(refreshed.session)
    const response = await getMe(refreshed.session.token)
    player.value = response.player
    recentRuns.value = response.recentRuns
    applyBadgeSummary(response.badges)
    accountStatus.value = 'authenticated'
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      saveSession(undefined)
      player.value = null
      recentRuns.value = []
      badges.value = []
      accountStatus.value = 'anonymous'
      return
    }
    accountError.value = error instanceof Error ? error.message : 'Drop could not reconnect to player services.'
    accountStatus.value = 'unavailable'
  }
}

async function hydrateSession(newSession: StoredSession): Promise<Player> {
  saveSession(newSession)
  // Signed in: the server has settled any Recruiter credit (new accounts
  // only), so the attribution has done its work either way.
  clearRecruiter()
  const me = await getMe(newSession.token)
  player.value = me.player
  recentRuns.value = me.recentRuns
  applyBadgeSummary(me.badges)
  accountError.value = ''
  accountStatus.value = 'authenticated'
  return me.player
}

export async function redeemAccount(token: string): Promise<Player> {
  const response = await redeemLogin(token, loginBrowserKey())
  return hydrateSession(response.session)
}

// Adopt a session handed back by the login poll (see lib/api.pollLogin): the
// Elixir sign-in finished in another tab of this browser and the server
// relayed the session to this waiting one.
export async function applyPolledSession(newSession: StoredSession): Promise<Player> {
  return hydrateSession(newSession)
}

// The name, picture and player tag are not updatable here: they come from
// Elixir at sign-in (2026-11-14), and PATCH /me refuses them.
export async function updateAccount(updates: { lastOpenedUpdates?: string }): Promise<void> {
  if (!session) throw new Error('Sign in to update your player profile.')
  const response = await patchMe(session.token, updates)
  player.value = response.player
  if (response.badges) applyBadgeSummary(response.badges)
}

// Stamp the Updates view as read. The server owns the clock (the value sent is
// only the trigger), and the refreshed player carries the new lastOpenedUpdates
// so the unread dot clears everywhere at once. Best-effort: a failed write just
// leaves the dot for next time.
// Sign in with Elixir, or (signed in) connect this account to Elixir. The
// pending flow is remembered per tab so the return can pick up its poll id.
export const ELIXIR_LOGIN_KEY = 'elixirdrop:elixirLogin:v1'

// This browser's own sign-in key: a random value made once and kept in local
// storage, so every tab of the browser holds it and no other browser does.
// The API keeps only its hash with a sign-in this browser starts, and hands
// the finished sign-in to a waiting tab only when the browser that finishes
// presents the same key. Without storage there is no key and no handoff; the
// tab that finishes the sign-in is still signed in.
export const LOGIN_BROWSER_KEY = 'elixirdrop:loginBrowser:v1'

export function loginBrowserKey(): string | undefined {
  try {
    const kept = localStorage.getItem(LOGIN_BROWSER_KEY)
    if (kept && kept.length >= 32 && kept.length <= 128) return kept
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const made = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    localStorage.setItem(LOGIN_BROWSER_KEY, made)
    return made
  } catch {
    return undefined
  }
}

export async function beginElixirLogin(returnTo: string | undefined): Promise<void> {
  // The attribution rides with every signed-out start and is forgotten only
  // once a sign-in completes (hydrateSession): a cancelled or failed trip to
  // Elixir must not lose it for the retry.
  const response = await startElixirLogin(
    returnTo,
    session?.token,
    session ? undefined : recruiterAttribution(),
    loginBrowserKey()
  )
  try {
    sessionStorage.setItem(
      ELIXIR_LOGIN_KEY,
      JSON.stringify({ pollId: response.pollId, returnTo: returnTo ?? '', mode: response.mode, startedAt: Date.now() })
    )
  } catch {
    // Without storage the redemption route still signs this tab in.
  }
  window.location.assign(response.url)
}

export function pendingElixirLogin():
  { pollId: string; returnTo: string; mode: 'sign-in' | 'link'; startedAt: number } | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(ELIXIR_LOGIN_KEY) || 'null') as {
      pollId: string
      returnTo: string
      mode: 'sign-in' | 'link'
      startedAt: number
    } | null
    if (!value?.pollId || Date.now() - value.startedAt > 15 * 60_000) return undefined
    return value
  } catch {
    return undefined
  }
}

export function clearPendingElixirLogin(): void {
  try {
    sessionStorage.removeItem(ELIXIR_LOGIN_KEY)
  } catch {
    // nothing to clear
  }
}

export async function markUpdatesOpened(): Promise<void> {
  if (!session || !player.value) return
  try {
    await updateAccount({ lastOpenedUpdates: new Date().toISOString() })
  } catch {
    // The dot simply stays until the next successful open.
  }
}

export async function refreshAccount(): Promise<void> {
  if (!session) return
  try {
    const response = await getMe(session.token)
    player.value = response.player
    recentRuns.value = response.recentRuns
    applyBadgeSummary(response.badges)
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) signOut()
    throw error
  }
}

export async function deleteAccount(confirmation: string): Promise<void> {
  if (!session) throw new Error('Sign in to delete your player account.')
  await deleteMe(session.token, confirmation)
  signOut()
}

export function applyRunProgress(progress: {
  totalGames?: number
  xp?: number
  level?: number
  levelStartGames?: number
  nextLevelGames?: number
}): void {
  if (!player.value || progress.totalGames === undefined) return
  player.value = {
    ...player.value,
    totalGames: progress.totalGames,
    xp: progress.xp ?? player.value.xp,
    level: progress.level ?? player.value.level,
    levelStartGames: progress.levelStartGames ?? player.value.levelStartGames,
    nextLevelGames: progress.nextLevelGames ?? player.value.nextLevelGames
  }
}

export function recordRecentRun(run: RecentRun): void {
  recentRuns.value = [run, ...recentRuns.value.filter((recent) => recent.runId !== run.runId)].slice(0, 20)
}

export function signOut(): void {
  saveSession(undefined)
  player.value = null
  recentRuns.value = []
  badges.value = []
  accountError.value = ''
  accountStatus.value = 'anonymous'
}

export function applyBadgeSummary(summary: { badges: BadgeState[]; backfilled?: boolean } | undefined): void {
  badges.value = summary?.badges ?? []
  // Latches on: the flag only rides the one response that did the rebuild, and
  // the UI needs it to survive until it has been shown.
  if (summary?.backfilled) badgesBackfilled.value = true
}
