import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { signal } from '@preact/signals'
import { useShrinkingWindow } from '../../src/lib/use-round-clock'

// --- Collaborator mocks (nothing hits the network) ---------------------------
vi.mock('../../src/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('../../src/lib/api')>()
  return {
    ...actual,
    startRun: vi.fn(),
    completeRun: vi.fn(),
    reportRunFailure: vi.fn()
  }
})

vi.mock('../../src/lib/account', async (importActual) => {
  const actual = await importActual<typeof import('../../src/lib/account')>()
  return {
    ...actual,
    sessionToken: vi.fn(() => 'session-token'),
    signOut: vi.fn(),
    applyBadgeSummary: vi.fn(),
    applyRunProgress: vi.fn(),
    recordRecentRun: vi.fn()
  }
})

vi.mock('../../src/lib/preload', () => ({
  preloadImages: vi.fn((cards: unknown[], done: (n: number) => void) => {
    done(Array.isArray(cards) ? cards.length : 0)
  })
}))

vi.mock('../../src/lib/analytics', () => ({
  track: vi.fn()
}))

import { ApiError, startRun, completeRun, reportRunFailure } from '../../src/lib/api'
import { signOut, applyBadgeSummary, applyRunProgress, recordRecentRun } from '../../src/lib/account'
import { preloadImages } from '../../src/lib/preload'
import { track } from '../../src/lib/analytics'
import { useGameRuntime } from '../../src/lib/use-game-runtime'
import { GAME_MODES, runReference, type GameMode } from '@elixir-drop/contracts'
import Summary from '../../src/components/Summary'
import {
  offlineRunMode,
  recordedRunId,
  useGameRun,
  recordingNotice,
  type GameRunOptions
} from '../../src/lib/use-game-run'
import { apiAvailability, reportApiUnavailable, transportOffline } from '../../src/lib/api-availability'
import { useGameSession } from '../../src/lib/use-game-session'
import { useRunUnloadGuard } from '../../src/lib/use-run-unload-guard'
import { getRecords, saveRecords } from '../../src/lib/storage'
import { schedule, clearTimers, startCountdown, elapsedWithPenalty } from '../../src/lib/run-loop'
import { transitionGameRuntimeStage, createGameRuntimeCue } from '../../src/lib/game-runtime'

// --- Tiny render harness ------------------------------------------------------
const hosts: HTMLElement[] = []

function makeHost(): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  return host
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

afterEach(() => {
  for (const host of hosts.splice(0)) {
    void act(() => render(null, host))
    host.remove()
  }
  vi.useRealTimers()
})

beforeEach(() => {
  recordingNotice.value = { state: 'idle' }
})

// =============================================================================
// run-loop.ts (pure-ish helpers)
// =============================================================================
describe('run-loop helpers', () => {
  it('schedule + clearTimers queue and cancel timeouts', () => {
    vi.useFakeTimers()
    const timers: number[] = []
    const fn = vi.fn()
    schedule(timers, fn, 100)
    expect(timers).toHaveLength(1)
    clearTimers(timers)
    expect(timers).toHaveLength(0)
    vi.advanceTimersByTime(200)
    expect(fn).not.toHaveBeenCalled()
  })

  it('schedule fires the callback after its delay', () => {
    vi.useFakeTimers()
    const timers: number[] = []
    const fn = vi.fn()
    schedule(timers, fn, 50)
    vi.advanceTimersByTime(50)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('startCountdown steps 3 -> 2 -> 1 -> GO then begins', () => {
    vi.useFakeTimers()
    const timers: number[] = []
    const count = { value: 0 }
    const begin = vi.fn()
    startCountdown(count, begin, timers, 100, 40)
    expect(count.value).toBe(3)
    vi.advanceTimersByTime(100)
    expect(count.value).toBe(2)
    vi.advanceTimersByTime(100)
    expect(count.value).toBe(1)
    expect(begin).not.toHaveBeenCalled()
    // GO is a frame of its own (count 0), not a hand-off: the run begins under
    // it, so the first card lands on the beat.
    vi.advanceTimersByTime(100)
    expect(count.value).toBe(0)
    expect(begin).not.toHaveBeenCalled()
    vi.advanceTimersByTime(40)
    expect(begin).toHaveBeenCalledTimes(1)
  })

  it('startCountdown collapses to a single GO frame under reduced motion', () => {
    vi.useFakeTimers()
    document.documentElement.classList.add('reduce-motion')
    const timers: number[] = []
    const count = { value: 9 }
    const begin = vi.fn()
    startCountdown(count, begin, timers, 100, 40)
    // No 3-2-1 at all: straight to GO, held briefly.
    expect(count.value).toBe(0)
    vi.advanceTimersByTime(399)
    expect(begin).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(begin).toHaveBeenCalledTimes(1)
    document.documentElement.classList.remove('reduce-motion')
  })

  it('elapsedWithPenalty measures monotonic time plus penalty', () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_500)
    expect(elapsedWithPenalty(1_000)).toBe(500)
    expect(elapsedWithPenalty(1_000, 250)).toBe(750)
  })
})

// =============================================================================
// game-runtime.ts (stage machine + cue factory)
// =============================================================================
describe('game-runtime pure helpers', () => {
  it('allows valid transitions and is a no-op for same stage', () => {
    expect(transitionGameRuntimeStage('ready', 'countdown')).toBe('countdown')
    expect(transitionGameRuntimeStage('countdown', 'running')).toBe('running')
    expect(transitionGameRuntimeStage('running', 'summary')).toBe('summary')
    expect(transitionGameRuntimeStage('running', 'running')).toBe('running')
  })

  it('throws on an illegal transition', () => {
    expect(() => transitionGameRuntimeStage('ready', 'summary')).toThrow(/Invalid game runtime transition/)
    expect(() => transitionGameRuntimeStage('summary', 'over')).toThrow()
  })

  it('creates cues, omitting an undefined detail', () => {
    const bare = createGameRuntimeCue(1, 'run-start', 10)
    expect(bare).toEqual({ id: 1, type: 'run-start', atMs: 10 })
    expect('detail' in bare).toBe(false)
    const withDetail = createGameRuntimeCue(2, 'penalty', 20, { ms: 2_000 })
    expect(withDetail).toEqual({ id: 2, type: 'penalty', atMs: 20, detail: { ms: 2_000 } })
  })
})

// =============================================================================
// use-run-unload-guard.ts
// =============================================================================
describe('useRunUnloadGuard', () => {
  it('does not register a listener while inactive', () => {
    const add = vi.spyOn(window, 'addEventListener')
    const active = false
    function Probe() {
      useRunUnloadGuard(active)
      return null
    }
    const host = makeHost()
    void act(() => render(<Probe />, host))
    expect(add.mock.calls.filter(([type]) => type === 'beforeunload')).toHaveLength(0)
  })

  it('adds a beforeunload listener when active and removes it when it deactivates', () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    let active = true
    function Probe() {
      useRunUnloadGuard(active)
      return null
    }
    const host = makeHost()
    void act(() => render(<Probe />, host))
    const added = add.mock.calls.filter(([type]) => type === 'beforeunload')
    expect(added).toHaveLength(1)
    const guard = added[0]![1]

    active = false
    void act(() => render(<Probe />, host))
    const removed = remove.mock.calls.filter(([type]) => type === 'beforeunload')
    expect(removed).toHaveLength(1)
    // The exact listener registered is the one torn down.
    expect(removed[0]![1]).toBe(guard)
  })

  it('the guard calls preventDefault on the unload event', () => {
    const add = vi.spyOn(window, 'addEventListener')
    function Probe() {
      useRunUnloadGuard(true)
      return null
    }
    const host = makeHost()
    void act(() => render(<Probe />, host))
    const guard = add.mock.calls.find(([type]) => type === 'beforeunload')![1] as (e: Event) => void
    const preventDefault = vi.fn()
    const event = { preventDefault } as unknown as BeforeUnloadEvent
    guard(event)
    expect(preventDefault).toHaveBeenCalled()
  })
})

// =============================================================================
// use-game-runtime.ts
// =============================================================================
type RuntimeApi = ReturnType<typeof useGameRuntime>

function mountRuntime(opts: Parameters<typeof useGameRuntime>[0] = {}): { api: () => RuntimeApi } {
  let current: RuntimeApi
  function Probe() {
    current = useGameRuntime(opts)
    return null
  }
  const host = makeHost()
  void act(() => render(<Probe />, host))
  return { api: () => current }
}

describe('useGameRuntime', () => {
  it('initializes stage/count/elapsed and mounts without throwing', () => {
    const { api } = mountRuntime({ durationMs: 5_000, guardActiveRun: false, trackElapsed: false })
    expect(api().stage.value).toBe('ready')
    expect(api().count.value).toBe(3)
    expect(api().elapsedMs.value).toBe(5_000)
    expect(api().cue.value).toBeNull()
  })

  it('start() with no countdown begins immediately', () => {
    const onBegin = vi.fn()
    const { api } = mountRuntime({ guardActiveRun: false, trackElapsed: false })
    void act(() => api().start(onBegin))
    expect(api().stage.value).toBe('running')
    expect(onBegin).toHaveBeenCalledTimes(1)
    expect(api().cue.value?.type).toBe('run-start')
  })

  it('start() runs a 3-2-1 countdown then transitions ready -> countdown -> running', () => {
    vi.useFakeTimers()
    const onBegin = vi.fn()
    const { api } = mountRuntime({ countdownStepMs: 100, guardActiveRun: false, trackElapsed: false })

    void act(() => api().start(onBegin))
    expect(api().stage.value).toBe('countdown')
    expect(api().cue.value?.type).toBe('run-countdown')
    expect(api().count.value).toBe(3)

    void act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(api().count.value).toBe(2)
    void act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(api().count.value).toBe(1)
    expect(api().stage.value).toBe('countdown')

    // 1 -> GO. Still counting down; the run starts under the GO frame.
    void act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(api().count.value).toBe(0)
    expect(api().stage.value).toBe('countdown')

    void act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(api().stage.value).toBe('running')
    expect(onBegin).toHaveBeenCalledTimes(1)
    expect(api().cue.value?.type).toBe('run-start')
  })

  it('finish() moves to summary and reset() returns to ready with a restart cue', () => {
    const { api } = mountRuntime({ guardActiveRun: false, trackElapsed: false })
    void act(() => api().startNow())
    expect(api().stage.value).toBe('running')

    void act(() => api().finish())
    expect(api().stage.value).toBe('summary')
    expect(api().cue.value?.type).toBe('run-complete')
    const finishDetail = api().cue.value?.detail as { stage: string } | undefined
    expect(finishDetail?.stage).toBe('summary')

    void act(() => api().reset())
    expect(api().stage.value).toBe('ready')
    expect(api().count.value).toBe(3)
    expect(api().cue.value?.type).toBe('restart')
  })

  it('finish("over") is allowed straight from running', () => {
    const { api } = mountRuntime({ guardActiveRun: false, trackElapsed: false })
    void act(() => api().startNow())
    void act(() => api().finish('over'))
    expect(api().stage.value).toBe('over')
  })

  it('addPenalty pulses, accrues penalty time, and emits a penalty cue', () => {
    let clock = 1_000
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    const { api } = mountRuntime({ guardActiveRun: false, trackElapsed: false })
    void act(() => api().startNow())
    clock = 1_400 // 400ms of wall time elapsed since start

    void act(() => api().addPenalty(2_000))
    expect(api().penaltyPulse.value).toBe(1)
    expect(api().penaltyMs.current).toBe(2_000)
    expect(api().cue.value?.type).toBe('penalty')
    // currentElapsed = (now - startTime) + penalty = 400 + 2000
    expect(api().currentElapsed()).toBe(2_400)
  })

  it('emitCue increments cue ids monotonically', () => {
    const { api } = mountRuntime({ guardActiveRun: false, trackElapsed: false })
    let first!: number
    let second!: number
    void act(() => {
      first = api().emitCue('answer-correct').id
      second = api().emitCue('answer-wrong').id
    })
    expect(second).toBe(first + 1)
    expect(api().cue.value?.type).toBe('answer-wrong')
  })

  it('later() schedules work on the internal timer list', () => {
    vi.useFakeTimers()
    const { api } = mountRuntime({ guardActiveRun: false, trackElapsed: false })
    const fn = vi.fn()
    void act(() => api().later(fn, 500))
    void act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('tracks countdown-to-zero elapsed and fires onDurationEnd', () => {
    let clock = 1_000
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    let rafCb: (() => void) | null = null
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafCb = cb
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})

    const onDurationEnd = vi.fn()
    const { api } = mountRuntime({ durationMs: 5_000, onDurationEnd, guardActiveRun: false })
    void act(() => api().startNow())
    expect(api().stage.value).toBe('running')
    expect(typeof rafCb).toBe('function')

    // Partway through the run: time remaining shrinks.
    clock = 1_200
    void act(() => rafCb!())
    expect(api().elapsedMs.value).toBe(4_800)

    // Past the duration: elapsed clamps to zero and the end callback fires.
    clock = 7_000
    void act(() => rafCb!())
    expect(api().elapsedMs.value).toBe(0)
    expect(onDurationEnd).toHaveBeenCalledTimes(1)

    vi.unstubAllGlobals()
  })
})

// =============================================================================
// use-game-run.ts (mocked api + account + storage-backed localStorage)
// =============================================================================
const freshExpiry = () => new Date(Date.now() + 60 * 60_000).toISOString()

function startedRun(overrides: Record<string, unknown> = {}) {
  return {
    runId: 'run-1',
    runToken: 'token-1',
    mode: 'surge',
    challenge: { mode: 'surge', cardIds: [1, 2, 3] },
    expiresAt: freshExpiry(),
    ...overrides
  }
}

type RunApi = ReturnType<typeof useGameRun>

function mountRun(mode: GameMode = 'surge', options?: GameRunOptions): { api: () => RunApi } {
  let current: RunApi
  function Probe() {
    current = useGameRun(mode, options)
    return null
  }
  const host = makeHost()
  void act(() => render(<Probe />, host))
  return { api: () => current }
}

function acceptedResult(mode: 'surge' | 'rain', score: number) {
  return {
    accepted: true,
    runId: 'run-1',
    mode,
    score,
    season: { id: 134, startsAt: '', endsAt: '', durationWeeks: 1 },
    completedAt: '2026-07-24T00:00:00.000Z',
    totalGames: 5,
    xp: 12,
    level: 2,
    levelStartGames: 0,
    nextLevelGames: 10
  }
}

describe('useGameRun', () => {
  beforeEach(() => {
    vi.mocked(startRun).mockReset()
    vi.mocked(completeRun).mockReset()
    vi.mocked(reportRunFailure)
      .mockReset()
      .mockResolvedValue({
        accepted: true,
        reportId: 'report-1',
        runReference: runReference('run-1'),
        contextSaved: false
      })
    vi.mocked(signOut).mockClear()
    vi.mocked(applyBadgeSummary).mockClear()
    vi.mocked(applyRunProgress).mockClear()
    vi.mocked(recordRecentRun).mockClear()
    vi.mocked(track).mockClear()
    apiAvailability.value = 'available'
    transportOffline.value = false
    offlineRunMode.value = null
    localStorage.removeItem('elixirdrop:records')
    localStorage.removeItem('elixirdrop:seasonRecords')
  })

  it('prepares a signed run on mount', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    const { api } = mountRun()
    await flush()
    expect(startRun).toHaveBeenCalledWith('surge', 'session-token')
    expect(api().preparing.value).toBe(false)
    expect(api().startError.value).toBe('')
    expect(api().challenge.value).toEqual({ mode: 'surge', cardIds: [1, 2, 3] })
    expect(track).toHaveBeenCalledWith('game.started', 'surge')
  })

  it('resumes a fresh journaled run without dealing a replacement', async () => {
    const resumed = startedRun({ mode: 'practice', challenge: { mode: 'practice', cardIds: [1, 2, 3] } })
    const { api } = mountRun('practice', { initialRun: resumed as never })
    await flush()

    expect(startRun).not.toHaveBeenCalled()
    expect(api().challenge.value).toEqual({ mode: 'practice', cardIds: [1, 2, 3] })
    expect(track).not.toHaveBeenCalledWith('game.started', 'practice')
  })

  it('a 401 on prepare signs the player out and clears the challenge', async () => {
    vi.mocked(startRun).mockRejectedValue(new ApiError(401, 'unauthorized', 'nope'))
    const { api } = mountRun()
    await flush()
    expect(signOut).toHaveBeenCalledTimes(1)
    expect(api().challenge.value).toBeNull()
    expect(api().preparing.value).toBe(false)
  })

  it('a non-auth failure surfaces a start error message', async () => {
    vi.mocked(startRun).mockRejectedValue(new Error('boom'))
    const { api } = mountRun()
    await flush()
    expect(api().startError.value).toBe('boom')
    expect(signOut).not.toHaveBeenCalled()
  })

  it('ensureFreshRun returns true for a run comfortably before expiry', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    const { api } = mountRun()
    await flush()
    let fresh: boolean | undefined
    await act(async () => {
      fresh = await api().ensureFreshRun()
    })
    expect(fresh).toBe(true)
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it('ensureFreshRun re-prepares (returns false) when the run is near expiry', async () => {
    vi.mocked(startRun).mockResolvedValue(
      startedRun({ expiresAt: new Date(Date.now() + 1_000).toISOString() }) as never
    )
    const { api } = mountRun()
    await flush()
    let fresh: boolean | undefined
    await act(async () => {
      fresh = await api().ensureFreshRun()
    })
    expect(fresh).toBe(false)
    expect(startRun).toHaveBeenCalledTimes(2)
  })

  // Space deals the next game from the summary. The recording notice covers the
  // page but not the keyboard, so a replay used to drop the unrecorded game.
  it('Space on the summary waits while the finished game is saving or needs a retry', () => {
    const onReplay = vi.fn()
    const host = makeHost()
    void act(() =>
      render(
        <Summary
          eyebrow="Surge"
          headline="1.0s"
          insights={{ accuracyPct: 100, weakest: [], hasTiming: false } as never}
          share={{ mode: 'surge', score: '1.0s' } as never}
          onReplay={onReplay}
          onHome={() => {}}
        />,
        host
      )
    )
    const space = () =>
      void act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }))
      })
    recordingNotice.value = { state: 'saving', message: 'Recording your game…' }
    space()
    recordingNotice.value = {
      state: 'error',
      message: 'Not recorded yet',
      detail: '',
      actionLabel: 'Retry recording',
      action: () => {}
    }
    space()
    expect(onReplay).not.toHaveBeenCalled()
    recordingNotice.value = { state: 'saved', message: 'Game recorded' }
    space()
    expect(onReplay).toHaveBeenCalledTimes(1)
  })

  it('a late answer for one game leaves the next game its own run', async () => {
    vi.mocked(startRun)
      .mockResolvedValueOnce(startedRun({ runId: 'run-1', runToken: 'token-1' }) as never)
      .mockResolvedValueOnce(startedRun({ runId: 'run-2', runToken: 'token-2' }) as never)
    let answer: (value: never) => void = () => {}
    vi.mocked(completeRun)
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)) as never)
      .mockResolvedValueOnce({ ...acceptedResult('surge', 3_000), runId: 'run-2' } as never)
    const { api } = mountRun()
    await flush()
    let first: Promise<void> | undefined
    await act(async () => {
      first = api().complete({ answers: [1] })
      await api().prepare()
    })
    await act(async () => {
      answer(acceptedResult('surge', 4_000) as never)
      await first
    })
    await act(async () => {
      await api().complete({ answers: [2] })
    })
    expect(vi.mocked(completeRun).mock.calls.map((call) => call[0])).toEqual(['token-1', 'token-2'])
  })

  it('complete() on a guest run reports saved and never applies account progress', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockResolvedValue({
      accepted: true,
      guest: true,
      mode: 'surge',
      score: 4_200,
      season: { id: 134, startsAt: '', endsAt: '', durationWeeks: 1 }
    } as never)
    const { api } = mountRun()
    await flush()
    const onRecorded = vi.fn()
    await act(async () => {
      await api().complete({ answers: [] }, onRecorded)
    })
    expect(onRecorded).toHaveBeenCalledTimes(1)
    expect(applyRunProgress).not.toHaveBeenCalled()
    expect(recordingNotice.value.state).toBe('saved')
    expect(track).toHaveBeenCalledWith('game.completed', 'surge')
    expect(track).toHaveBeenCalledWith('game.personal_best', 'surge')
  })

  it('complete() on a recorded run applies progress and records a recent run', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockResolvedValue({
      accepted: true,
      runId: 'run-1',
      mode: 'surge',
      score: 3_100,
      season: { id: 134, startsAt: '', endsAt: '', durationWeeks: 1 },
      completedAt: '2026-07-21T00:00:00.000Z',
      totalGames: 5,
      xp: 12,
      level: 2,
      levelStartGames: 0,
      nextLevelGames: 10,
      badges: {
        badges: [{ slug: 'reps', value: 115, rungIndex: 0, earnedAt: ['2026-07-21T00:00:00.000Z'] }]
      }
    } as never)
    const { api } = mountRun()
    await flush()
    const onRecorded = vi.fn()
    await act(async () => {
      await api().complete({ answers: [1] }, onRecorded)
    })
    expect(applyRunProgress).toHaveBeenCalledTimes(1)
    expect(applyBadgeSummary).toHaveBeenCalledWith({
      badges: [{ slug: 'reps', value: 115, rungIndex: 0, earnedAt: ['2026-07-21T00:00:00.000Z'] }]
    })
    expect(recordRecentRun).toHaveBeenCalledTimes(1)
    expect(onRecorded).toHaveBeenCalledTimes(1)
    expect(recordingNotice.value.state).toBe('saved')
    // The browser owns usage analytics: a signed-in game counts once it is
    // recorded, and a personal best comes only from the server's verdict.
    expect(track).toHaveBeenCalledWith('game.completed', 'surge')
    expect(track).not.toHaveBeenCalledWith('game.personal_best', 'surge')
  })

  it('complete() reports a signed-in personal best only when the server confirms it', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockResolvedValue({ ...acceptedResult('surge', 3_100), personalBest: true } as never)
    const { api } = mountRun()
    await flush()
    await act(async () => {
      await api().complete({ answers: [1] })
    })
    expect(track).toHaveBeenCalledWith('game.completed', 'surge')
    expect(track).toHaveBeenCalledWith('game.personal_best', 'surge')
  })

  it('keeps a server-accepted run saved when applying local progress fails', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockResolvedValue(acceptedResult('surge', 3_100) as never)
    vi.mocked(applyRunProgress).mockImplementationOnce(() => {
      throw new Error('local projection failed')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { api } = mountRun()
    await flush()
    const onRecorded = vi.fn()

    await act(async () => {
      await api().complete({ answers: [] }, onRecorded)
    })

    expect(recordingNotice.value).toMatchObject({ state: 'saved', message: 'Game recorded' })
    expect(recordingNotice.value).not.toHaveProperty('actionLabel')
    expect(recordedRunId.value).toBe('run-1')
    expect(onRecorded).toHaveBeenCalledTimes(1)
  })

  it('falls back to a local Practice deal and records nothing', async () => {
    vi.mocked(startRun).mockImplementation(async () => {
      reportApiUnavailable()
      throw new ApiError(0, 'network_unavailable', 'Drop could not reach player services.')
    })
    const { api } = mountRun('practice')
    await flush()

    // Practice needs no server, so an unreachable start deals locally instead
    // of blocking the drill.
    expect(offlineRunMode.value).toBe('practice')

    await act(async () => {
      await api().complete({ answers: [{ cardId: 26000000, guess: 3 }] })
    })

    // Nothing is sent, nothing is recorded: no history row, no learning stats,
    // no badges, no XP.
    expect(completeRun).not.toHaveBeenCalled()
    expect(recordRecentRun).not.toHaveBeenCalled()
    expect(recordingNotice.value).toMatchObject({ state: 'saved', message: 'Offline run complete — not saved' })
  })

  it('deals a ranked mode locally when its start request establishes an API outage', async () => {
    vi.mocked(startRun).mockImplementation(async () => {
      reportApiUnavailable()
      throw new ApiError(0, 'network_unavailable', 'Drop could not reach player services.')
    })
    const { api } = mountRun('surge')
    await flush()

    expect(transportOffline.value).toBe(false)
    expect(offlineRunMode.value).toBe('surge')
    expect(api().challenge.value?.mode).toBe('surge')
    expect(api().startError.value).toBe('')
  })

  it.each(GAME_MODES)('deals and settles %s locally when the browser is offline', async (mode) => {
    transportOffline.value = true
    const { api } = mountRun(mode)
    await flush()
    expect(startRun).not.toHaveBeenCalled()
    expect(api().challenge.value?.mode).toBe(mode)
    expect(api().offline).toBe(true)

    const onRecorded = vi.fn()
    const onUnrecorded = vi.fn()
    await act(async () => {
      await api().complete({ answers: [] }, onRecorded, onUnrecorded)
    })

    expect(completeRun).not.toHaveBeenCalled()
    expect(applyRunProgress).not.toHaveBeenCalled()
    expect(applyBadgeSummary).not.toHaveBeenCalled()
    expect(recordRecentRun).not.toHaveBeenCalled()
    expect(onRecorded).not.toHaveBeenCalled()
    expect(onUnrecorded).toHaveBeenCalledTimes(1)
    expect(recordingNotice.value).toMatchObject({ state: 'saved', message: 'Offline run complete — not saved' })
  })

  it('records every run the same way, with no hold and no review status', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    // A stale API field from before the hold was retired changes nothing.
    vi.mocked(completeRun).mockResolvedValue({
      ...acceptedResult('surge', 3_100),
      runId: 'signal-run-uuid',
      underReview: true
    } as never)
    const { api } = mountRun()
    await flush()

    await act(async () => {
      await api().complete({ answers: [1] })
    })

    const recorded = vi.mocked(recordRecentRun).mock.calls.at(-1)?.[0]
    expect(recorded).toMatchObject({ runId: 'signal-run-uuid' })
    expect(recorded).not.toHaveProperty('reviewStatus')
    expect(recordingNotice.value).toEqual({ state: 'saved', message: 'Game recorded' })
  })

  it('an expired (410) completion settles unrecorded and calls onUnrecorded', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockRejectedValue(new ApiError(410, 'run_expired', 'too late'))
    const { api } = mountRun()
    await flush()
    const onRecorded = vi.fn()
    const onUnrecorded = vi.fn()
    await act(async () => {
      await api().complete({ answers: [] }, onRecorded, onUnrecorded)
    })
    await flush()
    expect(onUnrecorded).toHaveBeenCalledTimes(1)
    expect(onRecorded).not.toHaveBeenCalled()
    expect(recordingNotice.value.state).toBe('error')
    expect((recordingNotice.value as { message: string }).message).toMatch(/signed time window/)
    expect(reportRunFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        runToken: 'token-1',
        failure: { code: 'run_expired', status: 410 },
        client: expect.objectContaining({ buildId: expect.any(String), online: true })
      }),
      'session-token'
    )
    expect(recordingNotice.value).toMatchObject({ report: { state: 'ready' } })
    expect(track).not.toHaveBeenCalledWith('game.completed', 'surge')
  })

  it('adds optional player context to the automatic report without creating a second report identity', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockRejectedValue(new ApiError(409, 'run_conflict', 'gone'))
    const { api } = mountRun()
    await flush()

    await act(async () => {
      await api().complete({ answers: [] })
    })
    await flush()
    const notice = recordingNotice.value
    expect(notice).toMatchObject({ state: 'error', report: { state: 'ready' } })
    if (notice.state !== 'error' || !notice.report) throw new Error('Expected report controls')

    await act(async () => {
      await notice.report?.submitContext('The last answer stayed disabled.')
    })

    expect(reportRunFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        context: 'The last answer stayed disabled.'
      }),
      'session-token'
    )
    expect(recordingNotice.value).toMatchObject({ report: { state: 'context-saved' } })
  })

  it('keeps the original result visible when the best-effort error report cannot be sent', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockRejectedValue(new ApiError(410, 'run_expired', 'too late'))
    vi.mocked(reportRunFailure).mockRejectedValue(new Error('report endpoint unavailable'))
    const { api } = mountRun()
    await flush()

    await act(async () => {
      await api().complete({ answers: [] })
    })
    await flush()

    expect(recordingNotice.value).toMatchObject({
      state: 'error',
      message: expect.stringMatching(/signed time window/),
      report: { state: 'failed' }
    })
  })

  it('a transient failure reports itself, leaves a retry notice, and does not settle the run', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun).mockRejectedValue(
      new ApiError(0, 'network_unavailable', 'Drop could not reach player services.')
    )
    const { api } = mountRun()
    await flush()
    const onUnrecorded = vi.fn()
    await act(async () => {
      await api().complete({ answers: [] }, undefined, onUnrecorded)
    })
    expect(onUnrecorded).not.toHaveBeenCalled()
    expect(recordingNotice.value.state).toBe('error')
    expect((recordingNotice.value as { actionLabel: string }).actionLabel).toBe('Retry recording')
    expect(reportRunFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        runToken: 'token-1',
        failure: { code: 'network_unavailable', status: 0 },
        client: expect.objectContaining({ buildId: expect.any(String), online: true })
      }),
      'session-token'
    )
    expect(recordingNotice.value).not.toHaveProperty('report')
  })

  it('retries an unsent transient report alongside the player recording retry', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    vi.mocked(completeRun)
      .mockRejectedValueOnce(new ApiError(0, 'request_timeout', 'Player services took too long to respond.'))
      .mockResolvedValueOnce(acceptedResult('surge', 3_100) as never)
    vi.mocked(reportRunFailure)
      .mockRejectedValueOnce(new Error('report network down'))
      .mockResolvedValueOnce({
        accepted: true,
        reportId: 'report-1',
        runReference: runReference('run-1'),
        contextSaved: false
      })
    const { api } = mountRun()
    await flush()

    await act(async () => {
      await api().complete({ answers: [] })
    })
    await flush()
    const notice = recordingNotice.value
    expect(notice).toMatchObject({ state: 'error', actionLabel: 'Retry recording' })
    if (notice.state !== 'error') throw new Error('Expected retry notice')

    await act(async () => {
      notice.action()
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()

    expect(reportRunFailure).toHaveBeenCalledTimes(2)
    expect(completeRun).toHaveBeenCalledTimes(2)
    expect(recordingNotice.value).toMatchObject({ state: 'saved', message: 'Game recorded' })
  })

  // The all-time local best mirrors the leaderboard: it is written HERE, on the
  // server's verdict, and nowhere else. Every mode used to write its own best
  // eagerly in finish(), which left a rejected run showing as a personal best on
  // that player's device (Rain was the last one still doing it).
  it('writes the local all-time best without duplicating the API-owned event', async () => {
    vi.mocked(startRun).mockResolvedValue(
      startedRun({ mode: 'rain', challenge: { mode: 'rain', cardIds: [1, 2, 3] } }) as never
    )
    vi.mocked(completeRun).mockResolvedValue(acceptedResult('rain', 12) as never)
    const { api } = mountRun('rain')
    await flush()
    await act(async () => {
      await api().complete({ answers: [] })
    })
    expect(getRecords().rainBest).toBe(12)
    expect(track).not.toHaveBeenCalledWith('game.personal_best', 'rain')
  })

  it('leaves the local all-time best untouched when the run is rejected', async () => {
    vi.mocked(startRun).mockResolvedValue(
      startedRun({ mode: 'rain', challenge: { mode: 'rain', cardIds: [1, 2, 3] } }) as never
    )
    vi.mocked(completeRun).mockRejectedValue(new ApiError(410, 'run_expired', 'too late'))
    const { api } = mountRun('rain')
    await flush()
    const onUnrecorded = vi.fn()
    await act(async () => {
      await api().complete({ answers: [] }, undefined, onUnrecorded)
    })
    expect(onUnrecorded).toHaveBeenCalledTimes(1)
    expect(getRecords().rainBest).toBeUndefined()
    expect(track).not.toHaveBeenCalledWith('game.personal_best', 'rain')
  })

  it('does not demote a standing best when a weaker run is accepted', async () => {
    saveRecords({ rainBest: 40 })
    vi.mocked(startRun).mockResolvedValue(
      startedRun({ mode: 'rain', challenge: { mode: 'rain', cardIds: [1, 2, 3] } }) as never
    )
    vi.mocked(completeRun).mockResolvedValue(acceptedResult('rain', 12) as never)
    const { api } = mountRun('rain')
    await flush()
    await act(async () => {
      await api().complete({ answers: [] })
    })
    expect(getRecords().rainBest).toBe(40)
  })

  it('complete() without an active run reports the missing-signed-run error', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    // Guest completion nulls run.current; the second complete() has no run.
    vi.mocked(completeRun).mockResolvedValue({
      accepted: true,
      guest: true,
      mode: 'surge',
      score: 1,
      season: { id: 134, startsAt: '', endsAt: '', durationWeeks: 1 }
    } as never)
    const { api } = mountRun()
    await flush()
    await act(async () => {
      await api().complete({ answers: [] })
    })
    await act(async () => {
      await api().complete({ answers: [] })
    })
    expect(recordingNotice.value.state).toBe('error')
    expect((recordingNotice.value as { message: string }).message).toMatch(/did not receive a signed run/)
  })
})

// =============================================================================
// use-game-session.ts (composes run + challenge content)
// =============================================================================
type SessionApi = ReturnType<typeof useGameSession<'surge', number[]>>

function mountSession(
  resolve: (challenge: { mode: 'surge'; cardIds: number[] }) => { content: number[]; assets: unknown[] },
  options?: { requireArt?: boolean }
): { api: () => SessionApi } {
  let current: SessionApi
  function Probe() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    current = useGameSession('surge', resolve as any, options)
    return null
  }
  const host = makeHost()
  void act(() => render(<Probe />, host))
  return { api: () => current }
}

describe('useGameSession', () => {
  beforeEach(() => {
    vi.mocked(startRun).mockReset()
    vi.mocked(completeRun).mockReset()
    vi.mocked(preloadImages).mockClear()
  })

  it('resolves challenge content and marks assets ready after preload', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    const resolve = vi.fn((c: { cardIds: number[] }) => ({ content: c.cardIds, assets: [] }))
    const { api } = mountSession(resolve)
    await flush()
    expect(resolve).toHaveBeenCalled()
    expect(api().content).toEqual([1, 2, 3])
    expect(api().assetsReady).toBe(true)
    expect(api().error).toBe('')
  })

  it('surfaces a resolver error as the session error', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    const resolve = () => {
      throw new Error('bad challenge shape')
    }
    const { api } = mountSession(resolve)
    await flush()
    expect(api().content).toBeNull()
    expect(api().error).toBe('bad challenge shape')
  })

  it('reports an art-load failure when required art cannot be preloaded', async () => {
    vi.mocked(startRun).mockResolvedValue(startedRun() as never)
    // Art required, assets present, but the preloader reports 0 loaded.
    vi.mocked(preloadImages).mockImplementation((_cards, done) => done(0))
    const resolve = (c: { cardIds: number[] }) => ({ content: c.cardIds, assets: [{ id: 1 }] })
    const { api } = mountSession(resolve, { requireArt: true })
    await flush()
    expect(api().content).toBeNull()
    expect(api().error).toMatch(/Card art could not be loaded/)
  })
})

// The disarm guard the round-advance fix depends on. A round is "not dealt yet"
// while its start stamp is 0, and the clock must stay silent through that gap.
//
// Higher/Lower shipped a phantom timeout because next() unfroze the clock by
// clearing `revealed` while roundStart still pointed at the PREVIOUS round: one
// frame measured the new round against an old stamp, found it long expired, and
// took a life nobody spent. The mode now zeroes the stamp before unfreezing, so
// this guard is what makes that safe — remove it and the bug returns.
let nowMs = 1_000
let frameCb: FrameRequestCallback | null = null
function flushFrame(): void {
  const cb = frameCb
  frameCb = null
  if (cb) cb(nowMs)
}

describe('useShrinkingWindow disarm', () => {
  beforeEach(() => {
    nowMs = 1_000
    frameCb = null
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      frameCb = cb
      return 1
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {
      frameCb = null
    })
  })

  function probe(startedAt: { current: number }, onExpire: () => void) {
    function Probe() {
      useShrinkingWindow({
        running: true,
        ticking: () => true,
        startedAt,
        windowMs: () => 2_000,
        remaining: signal(1),
        onExpire
      })
      return null
    }
    const host = makeHost()
    void act(() => render(<Probe />, host))
  }

  it('never expires a round whose start stamp is still zero', () => {
    const onExpire = vi.fn()
    const startedAt = { current: nowMs }
    probe(startedAt, onExpire)

    // Round 1 genuinely runs out. This is what arms the trap: the loop now
    // remembers a non-zero stamp as "already expired".
    nowMs += 2_500
    void act(() => flushFrame())
    expect(onExpire).toHaveBeenCalledTimes(1)

    // The mode advances: the stamp is zeroed BEFORE the clock is unfrozen, and
    // wall time keeps moving while the next round is dealt. Without the
    // not-dealt-yet guard this frame measures the new round against zero, finds
    // it expired by the entire uptime of the page, and steals a life.
    startedAt.current = 0
    nowMs += 900
    void act(() => flushFrame())
    void act(() => flushFrame())
    expect(onExpire).toHaveBeenCalledTimes(1)

    // Stamped for the round that is actually live — the clock arms again.
    startedAt.current = nowMs
    nowMs += 2_500
    void act(() => flushFrame())
    expect(onExpire).toHaveBeenCalledTimes(2)
  })
})
