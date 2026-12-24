import {
  arenaForXp,
  BADGE_LIST,
  COLLECTOR_BADGE_LIST,
  STANDARD_BADGE_LIST,
  badgeRungXp,
} from "@elixir-drop/contracts";
import { describe, expect, it } from "vitest";
import {
  advanceBadges,
  badgeStates,
  emptyCounters,
  hiddenSignals,
  localStamp,
  migrateBadgeCounters,
  reconcileBadgeCounters,
  recomputeCounters,
  recordPodiumFinish,
  rungIndexFor,
  type BadgeCounters,
  type RunFacts,
} from "../src/badges.js";

function facts(overrides: Partial<RunFacts> = {}): RunFacts {
  return {
    mode: "surge",
    score: 20_000,
    completedAt: "2026-08-02T15:00:00.000Z",
    localDay: "2026-08-02",
    localHour: 10,
    answered: 15,
    correctCards: [],
    totalGames: 1,
    arena: 1,
    ...overrides,
  };
}

function stateOf(counters: BadgeCounters, slug: string) {
  const state = badgeStates(counters).find((badge) => badge.slug === slug);
  if (!state) throw new Error(`No badge state for ${slug}`);
  return state;
}

function play(runs: Array<Partial<RunFacts>>): BadgeCounters {
  let counters = emptyCounters();
  for (const run of runs)
    counters = advanceBadges(counters, facts(run)).counters;
  return counters;
}

describe("the badge table", () => {
  it("holds 32 standard badges plus one earned-only limited badge", () => {
    expect(BADGE_LIST).toHaveLength(33);
    expect(STANDARD_BADGE_LIST).toHaveLength(32);
    expect(STANDARD_BADGE_LIST.filter((badge) => !badge.hidden)).toHaveLength(
      25,
    );
    expect(BADGE_LIST.filter((badge) => badge.hidden)).toHaveLength(7);
    expect(
      BADGE_LIST.reduce((total, badge) => total + badge.rungs.length, 0),
    ).toBe(212);
  });

  it("orders count/best rungs upward and time rungs downward", () => {
    for (const badge of BADGE_LIST) {
      const rungs = [...badge.rungs];
      const sorted =
        badge.kind === "time"
          ? [...rungs].sort((a, b) => b - a)
          : [...rungs].sort((a, b) => a - b);
      expect(rungs, `${badge.slug} rungs must be monotonic`).toEqual(sorted);
      expect(new Set(rungs).size, `${badge.slug} has duplicate rungs`).toBe(
        rungs.length,
      );
    }
  });

  it("pays Herald and Recruiter with the normal visible tier schedule", () => {
    for (const slug of ["herald", "recruiter"]) {
      const badge = BADGE_LIST.find((candidate) => candidate.slug === slug)!;
      expect(badgeRungXp(badge, 0), slug).toBe(5);
      expect(badgeRungXp(badge, badge.rungs.length - 1), slug).toBe(50);
    }
  });

  it("awards First Drop no XP", () => {
    const badge = BADGE_LIST.find(
      (candidate) => candidate.slug === "first-drop",
    )!;
    expect(badgeRungXp(badge, 0)).toBe(0);
  });

  it("awards each of Recruiter's five whole-account milestones", () => {
    const badge = BADGE_LIST.find(
      (candidate) => candidate.slug === "recruiter",
    )!;
    expect(badge.rungs).toEqual([1, 2, 3, 4, 5]);
    expect(badge.rungs.map((_, index) => badgeRungXp(badge, index))).toEqual([
      5, 10, 10, 25, 50,
    ]);
    for (let accounts = 0; accounts <= 6; accounts += 1)
      expect(rungIndexFor(badge, accounts)).toBe(Math.min(accounts, 5) - 1);
  });

  it.each([
    ["big-spender", 3_000],
    ["trade-reader", 100],
    ["herald", 10],
    ["recruiter", 5],
    ["bridge-read", 4_000],
  ] as const)(
    "makes %s prismatic at %i, but not one count earlier",
    (slug, maximum) => {
      const badge = BADGE_LIST.find((candidate) => candidate.slug === slug)!;
      expect(badge.rungs.at(-1)).toBe(maximum);
      expect(rungIndexFor(badge, maximum - 1)).toBe(badge.rungs.length - 2);
      expect(rungIndexFor(badge, maximum)).toBe(badge.rungs.length - 1);
      expect(rungIndexFor(badge, maximum + 1)).toBe(badge.rungs.length - 1);
    },
  );
});

describe("rung derivation", () => {
  it("clears a count ladder upward and a time ladder downward", () => {
    const surgeRunner = BADGE_LIST.find((b) => b.slug === "surge-runner")!;
    expect(rungIndexFor(surgeRunner, undefined)).toBe(-1);
    expect(rungIndexFor(surgeRunner, 4)).toBe(-1);
    expect(rungIndexFor(surgeRunner, 5)).toBe(0);
    expect(rungIndexFor(surgeRunner, 450)).toBe(surgeRunner.rungs.length - 1);

    // Clockbreaker: 60·50·42·35·30·26·22·19·17·15·13·12, lower is better.
    const clockbreaker = BADGE_LIST.find((b) => b.slug === "clockbreaker")!;
    expect(rungIndexFor(clockbreaker, 61)).toBe(-1);
    expect(rungIndexFor(clockbreaker, 60)).toBe(0);
    expect(rungIndexFor(clockbreaker, 35)).toBe(3);
    expect(rungIndexFor(clockbreaker, 12)).toBe(11);
  });

  it("puts the live Surge record at rung 11 of 12 — still one to chase", () => {
    const clockbreaker = BADGE_LIST.find((b) => b.slug === "clockbreaker")!;
    // 12.861s was the all-time best when these rungs were calibrated.
    expect(rungIndexFor(clockbreaker, 12.861)).toBe(10);
    expect(clockbreaker.rungs.length - 1).toBe(11);
  });

  it("gives both observed Trade players a next milestone", () => {
    const sharpTrade = BADGE_LIST.find((b) => b.slug === "sharp-trade")!;
    // The 266.570s learner opens at 300s with 240s next.
    expect(rungIndexFor(sharpTrade, 266.57)).toBe(0);
    // Tyler's current-board best clears 72s with 65s next.
    expect(rungIndexFor(sharpTrade, 67.126)).toBe(10);
    expect(sharpTrade.rungs.at(-1)).toBe(40);
  });

  it("puts the live Higher/Lower best one rung below prismatic", () => {
    const coinFlip = BADGE_LIST.find((b) => b.slug === "coin-flip-killer")!;
    expect(coinFlip.rungs).toEqual([
      5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 70,
    ]);
    expect(rungIndexFor(coinFlip, 68)).toBe(10);
    expect(coinFlip.rungs[rungIndexFor(coinFlip, 68) + 1]).toBe(70);
    expect(coinFlip.rungs.at(-1)).toBe(70);
  });

  it("puts the live Rain best one rung below prismatic", () => {
    const downpour = BADGE_LIST.find((b) => b.slug === "downpour")!;
    expect(downpour.rungs).toEqual([25, 40, 55, 70, 90, 120, 135, 150]);
    expect(rungIndexFor(downpour, 145)).toBe(6);
    expect(downpour.rungs[rungIndexFor(downpour, 145) + 1]).toBe(150);
  });

  it("uses the approved mastery and card-knowledge ladders", () => {
    expect(BADGE_LIST.find((b) => b.slug === "big-spender")?.rungs).toEqual([
      50, 125, 300, 600, 1_000, 2_000, 3_000,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "herald")?.rungs).toEqual([
      1, 2, 3, 4, 5, 6, 8, 10,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "bridge-read")?.rungs).toEqual([
      50, 125, 300, 600, 1_000, 1_600, 2_400, 3_200, 4_000,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "trade-reader")?.rungs).toEqual([
      3, 5, 10, 15, 20, 30, 40, 50, 65, 80, 100,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "surge-runner")?.rungs).toEqual([
      5, 10, 25, 50, 75, 100, 125, 150, 200, 250, 300, 450,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "stormchaser")?.rungs).toEqual([
      75, 200, 500, 1_000, 2_000, 3_500, 5_500, 8_500, 10_000,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "reps")?.rungs).toEqual([
      100, 250, 500, 1_000, 2_000, 4_000, 6_000, 8_000, 10_000,
    ]);
    expect(BADGE_LIST.find((b) => b.slug === "spellcaster")?.rungs).toEqual([
      50, 125, 300, 600, 1_200, 2_500, 3_000,
    ]);
  });

  it("ends Unbroken at Survival's reachable 120-card clear", () => {
    const unbroken = BADGE_LIST.find((b) => b.slug === "unbroken")!;
    expect(unbroken.rungs).toEqual([10, 15, 25, 40, 60, 80, 100, 110, 120]);
    // The current 117-card best has one real milestone left: clear the deck.
    expect(rungIndexFor(unbroken, 117)).toBe(7);
    expect(unbroken.rungs.at(rungIndexFor(unbroken, 117) + 1)).toBe(120);
  });
});

describe("advanceBadges", () => {
  it("has an executable writer for every catalog badge", () => {
    let counters = emptyCounters();
    const runs: Array<Partial<RunFacts>> = [
      {
        mode: "surge",
        score: 11_000,
        correctCards: [26000009, 27000000, 28000000],
        totalGames: 10_000,
        arena: 28,
        playerTag: "#2PYQ0",
        firstDrop: true,
        localHour: 2,
        photoFinish: true,
        fullCup: true,
        coldOpen: true,
      },
      { mode: "trade", boardEpoch: "r2", score: 39_000 },
      { mode: "higher-lower", boardEpoch: "r3", score: 10_000 },
      { mode: "survival", score: 10_000, zeroHesitation: true },
      { mode: "rain", boardEpoch: "r4", score: 10_000, comeback: true },
      {
        mode: "practice",
        answered: 21_000,
        practiceClean: true,
      },
    ];
    for (const run of runs)
      counters = advanceBadges(counters, facts(run)).counters;
    counters = recordPodiumFinish(
      counters,
      "2026-08-03T10:12:48.768Z",
    ).counters;

    const missingWriters = BADGE_LIST.filter(
      (badge) =>
        badge.slug !== "collector" && counters.values[badge.slug] === undefined,
    ).map((badge) => badge.slug);
    expect(missingWriters).toEqual([]);

    // Collector is a derived writer: once every game badge has rung one, a
    // normal settle pass activates it too. Community badges remain absent.
    const forged = emptyCounters();
    for (const badge of COLLECTOR_BADGE_LIST)
      forged.earned[badge.slug] = ["2026-08-03T10:12:48.768Z"];
    expect(advanceBadges(forged, facts()).counters.values.collector).toBe(1);
    for (const badge of BADGE_LIST.filter(
      (candidate) => candidate.group === "community",
    ))
      expect(forged.earned[badge.slug]).toBeUndefined();
  });

  it("counts a Surge run toward volume and speed at once", () => {
    const counters = play([{ mode: "surge", score: 19_000 }]);
    expect(stateOf(counters, "surge-runner").value).toBe(1);
    expect(stateOf(counters, "clockbreaker").value).toBe(19);
  });

  it("accumulates Reps across Practice sessions", () => {
    const counters = play([
      { mode: "practice", answered: 40 },
      { mode: "practice", answered: 75 },
    ]);
    const reps = stateOf(counters, "reps");
    expect(reps.value).toBe(115);
    expect(reps.rungIndex).toBe(0);
  });

  it("keeps the best time, not the latest", () => {
    const counters = play([
      { mode: "surge", score: 19_000 },
      { mode: "surge", score: 44_000 },
    ]);
    expect(stateOf(counters, "clockbreaker").value).toBe(19);
  });

  it("counts every Trade run for mastery but only r2 for Sharp Trade", () => {
    const counters = play([
      { mode: "trade", boardEpoch: "r1", score: 55_639 },
      { mode: "trade", boardEpoch: "r2", score: 67_126 },
    ]);
    expect(stateOf(counters, "trade-reader").value).toBe(2);
    expect(stateOf(counters, "sharp-trade")).toMatchObject({
      value: 67.126,
      rungIndex: 10,
    });
  });

  it("keeps retired board scores out of every format-comparable skill badge", () => {
    const counters = play([
      { mode: "higher-lower", boardEpoch: "r2", score: 87 },
      { mode: "higher-lower", boardEpoch: "r3", score: 35 },
      { mode: "survival", boardEpoch: "r1", score: 167 },
      { mode: "survival", boardEpoch: "r2", score: 117 },
      { mode: "rain", boardEpoch: "r2", score: 110 },
      { mode: "rain", boardEpoch: "r3", score: 102 },
      { mode: "rain", boardEpoch: "r4", score: 97 },
    ]);

    // Mastery still credits real historical activity across formats.
    expect(stateOf(counters, "bridge-read").value).toBe(122);
    expect(stateOf(counters, "last-stand").value).toBe(2);
    expect(stateOf(counters, "stormchaser").value).toBe(309);
    // Skill proof is comparable only inside the current board definition.
    expect(stateOf(counters, "coin-flip-killer")).toMatchObject({
      value: 35,
      rungIndex: 6,
    });
    expect(stateOf(counters, "unbroken")).toMatchObject({
      value: 117,
      rungIndex: 7,
    });
    expect(stateOf(counters, "downpour").value).toBe(97);
  });

  it("counts every run at or under each time rung, not just the best", () => {
    const counters = play([
      { mode: "surge", score: 34_000 },
      { mode: "surge", score: 34_500 },
      { mode: "surge", score: 19_000 },
    ]);
    const runs = stateOf(counters, "clockbreaker").runsAtRung ?? [];
    // rungs: 60 50 42 35 30 26 22 19 17 15 13 12
    expect(runs[0]).toBe(3); // all three are under 60s
    expect(runs[3]).toBe(3); // all three are under 35s
    expect(runs[4]).toBe(1); // only the 19s run is under 30s
    expect(runs[7]).toBe(1); // and it exactly meets the 19s rung
    expect(runs[8]).toBe(0); // nothing under 17s
  });

  it("reports each newly cleared rung exactly once", () => {
    let counters = emptyCounters();
    const first = advanceBadges(
      counters,
      facts({ mode: "rain", boardEpoch: "r4", score: 30 }),
    );
    counters = first.counters;
    // Rain 30 clears Downpour rung one (25) and Stormchaser has none yet (100).
    expect(first.newlyEarned.map((rung) => rung.slug)).toContain("downpour");

    const again = advanceBadges(
      counters,
      facts({ mode: "rain", boardEpoch: "r4", score: 30 }),
    );
    // The same rung must not be celebrated twice.
    expect(again.newlyEarned.map((rung) => rung.slug)).not.toContain(
      "downpour",
    );
  });

  it("never revokes an earned rung when a counter cannot improve", () => {
    const counters = play([
      { mode: "survival", score: 60 },
      { mode: "survival", score: 1 },
    ]);
    const unbroken = stateOf(counters, "unbroken");
    expect(unbroken.value).toBe(60);
    expect(unbroken.rungIndex).toBe(4); // 10·15·25·40·60 -> index 4
    expect(unbroken.earnedAt).toHaveLength(5);
  });

  it("counts distinct played days without requiring a streak", () => {
    const counters = play([
      { localDay: "2026-08-01" },
      { localDay: "2026-08-01" },
      { localDay: "2026-08-07" },
      { localDay: "2026-08-21" },
      // A late retry from an already-counted day remains the same distinct day.
      { localDay: "2026-08-01" },
    ]);
    expect(stateOf(counters, "daily-drop").value).toBe(3);
    expect(counters.aux.playedDays).toEqual([
      "2026-08-01",
      "2026-08-07",
      "2026-08-21",
    ]);
  });

  it("counts games per day for Marathon", () => {
    const counters = play([
      { localDay: "2026-08-01" },
      { localDay: "2026-08-01" },
      { localDay: "2026-08-01" },
      { localDay: "2026-08-01" },
      { localDay: "2026-08-01" },
      { localDay: "2026-08-02" },
    ]);
    expect(stateOf(counters, "marathon").value).toBe(5);
  });

  it("sorts correct cards into the card-knowledge ladders by id family and cost", () => {
    // 28000000 is a spell, 27000000 a building, 26000000 a 3-cost troop.
    const counters = play([
      { mode: "practice", correctCards: [28000000, 27000000, 26000000] },
    ]);
    expect(stateOf(counters, "spellcaster").value).toBe(1);
    expect(stateOf(counters, "tower-watch").value).toBe(1);
    expect(stateOf(counters, "catalog").value).toBe(3);
  });

  it("counts a unique card once for Catalog but every read for the cost ladders", () => {
    const counters = play([
      { mode: "practice", correctCards: [28000000] },
      { mode: "practice", correctCards: [28000000] },
    ]);
    expect(stateOf(counters, "catalog").value).toBe(1);
    expect(stateOf(counters, "spellcaster").value).toBe(2);
  });

  it("fires Night Shift only between midnight and 5am local", () => {
    expect(stateOf(play([{ localHour: 2 }]), "night-shift").rungIndex).toBe(0);
    expect(stateOf(play([{ localHour: 5 }]), "night-shift").rungIndex).toBe(-1);
    expect(stateOf(play([{ localHour: 13 }]), "night-shift").rungIndex).toBe(
      -1,
    );
  });

  it("awards Collector from every game badge and excludes community badges", () => {
    const counters = play([{ mode: "surge", score: 19_000 }]);
    expect(stateOf(counters, "collector").rungIndex).toBe(-1);

    // Community achievements are deliberately absent from the forged bag.
    const forged = emptyCounters();
    for (const badge of COLLECTOR_BADGE_LIST) {
      forged.earned[badge.slug] = ["2026-08-02T00:00:00.000Z"];
    }
    const settled = advanceBadges(forged, facts()).counters;
    expect(stateOf(settled, "collector").rungIndex).toBe(0);

    const incomplete = emptyCounters();
    for (const badge of COLLECTOR_BADGE_LIST.slice(1))
      incomplete.earned[badge.slug] = ["2026-08-02T00:00:00.000Z"];
    expect(
      stateOf(advanceBadges(incomplete, facts()).counters, "collector")
        .rungIndex,
    ).toBe(-1);
  });
});

describe("localStamp", () => {
  it("resolves the player's own day, not the UTC day", () => {
    // 02:00 UTC on the 3rd is still 21:00 on the 2nd in UTC-5 (offset +300).
    const stamp = localStamp("2026-08-03T02:00:00.000Z", 300);
    expect(stamp.localDay).toBe("2026-08-02");
    expect(stamp.localHour).toBe(21);
  });

  it("falls back to UTC for a missing or absurd offset", () => {
    expect(localStamp("2026-08-02T15:00:00.000Z", undefined).localHour).toBe(
      15,
    );
    expect(localStamp("2026-08-02T15:00:00.000Z", 99_999).localHour).toBe(1);
  });
});

describe("hidden badge signals", () => {
  it("derives Full Cup from a complete Surge transcript with one guess per expensive card", () => {
    expect(
      hiddenSignals("surge", {
        answers: Array.from({ length: 15 }, () => ({
          cardId: 26000009,
          guesses: [8],
        })),
      }),
    ).toEqual({ fullCup: true });
  });

  it("derives Zero Hesitation only when every Survival answer is under one second", () => {
    expect(
      hiddenSignals("survival", {
        answers: [{ elapsedMs: 999 }, { elapsedMs: 500 }],
      }),
    ).toEqual({ zeroHesitation: true });
    expect(
      hiddenSignals("survival", {
        answers: [{ elapsedMs: 1_000 }],
      }),
    ).toEqual({});
  });

  it("derives Comeback after twenty Rain clears on the last life", () => {
    expect(
      hiddenSignals("rain", {
        answers: [
          { cardId: 26000000, guess: null },
          { cardId: 26000000, guess: null },
          ...Array.from({ length: 20 }, () => ({
            cardId: 26000000,
            guess: 3,
          })),
        ],
      }),
    ).toEqual({ comeback: true });
  });
});

describe("recomputeCounters", () => {
  const history = [
    {
      mode: "surge" as const,
      score: 19_000,
      completedAt: "2026-07-01T12:00:00.000Z",
    },
    {
      mode: "surge" as const,
      score: 26_000,
      completedAt: "2026-07-02T12:00:00.000Z",
    },
    {
      mode: "rain" as const,
      boardEpoch: "r4",
      score: 40,
      completedAt: "2026-07-03T12:00:00.000Z",
    },
  ];

  it("rebuilds volume, speed and streak counters from run history alone", () => {
    const counters = recomputeCounters(
      history,
      {},
      { totalGames: 3, xp: 500 },
      arenaForXp,
      "2026-08-02T00:00:00.000Z",
    );
    expect(stateOf(counters, "surge-runner").value).toBe(2);
    expect(stateOf(counters, "clockbreaker").value).toBe(19);
    expect(stateOf(counters, "downpour").value).toBe(40);
    expect(stateOf(counters, "all-six").value).toBe(2);
    expect(stateOf(counters, "daily-drop").value).toBe(3);
    // 500 XP lands in arena 5 (thresholds 0/40/100/200/350/550).
    expect(stateOf(counters, "arena-climber").value).toBe(5);
  });

  it("retroactively rebuilds the profile-backed community badges", () => {
    const counters = recomputeCounters(
      [],
      {},
      {
        totalGames: 0,
        xp: 0,
        playerTag: "#2PYQ0",
        heraldOpens: 26,
        recruiterCount: 4,
        firstDrop: true,
      },
      arenaForXp,
      "2026-08-21T12:00:00.000Z",
    );

    expect(stateOf(counters, "battle-tag")).toMatchObject({
      value: 1,
      rungIndex: 0,
    });
    expect(stateOf(counters, "herald")).toMatchObject({
      value: 26,
      rungIndex: 7,
    });
    expect(stateOf(counters, "recruiter")).toMatchObject({
      value: 4,
      rungIndex: 3,
    });
    expect(stateOf(counters, "first-drop")).toMatchObject({
      value: 100,
      rungIndex: 0,
    });
  });

  it("rebuilds card knowledge from the stored learning stats", () => {
    const counters = recomputeCounters(
      history,
      { "28000000": { correct: 12 }, "27000000": { correct: 4 } },
      { totalGames: 3, xp: 0 },
      arenaForXp,
      "2026-08-02T00:00:00.000Z",
    );
    expect(stateOf(counters, "spellcaster").value).toBe(12);
    expect(stateOf(counters, "tower-watch").value).toBe(4);
    expect(stateOf(counters, "catalog").value).toBe(2);
  });

  it("rebuilds Reps from Practice history with validated answer counts", () => {
    const counters = recomputeCounters(
      [
        {
          mode: "practice",
          score: 90,
          completedAt: "2026-08-03T12:00:00.000Z",
          answerCount: 40,
        },
        {
          mode: "practice",
          score: 80,
          completedAt: "2026-08-04T12:00:00.000Z",
          answerCount: 75,
        },
        // Legacy rows have no answer count and cannot safely be guessed from
        // their accuracy score.
        {
          mode: "practice",
          score: 100,
          completedAt: "2026-08-05T12:00:00.000Z",
        },
      ],
      {},
      { totalGames: 3, xp: 0 },
      arenaForXp,
      "2026-08-06T00:00:00.000Z",
    );
    expect(stateOf(counters, "reps").value).toBe(115);
  });

  it("keeps retired Trade runs in mastery without using them for Sharp Trade", () => {
    const counters = recomputeCounters(
      [
        {
          mode: "trade",
          boardEpoch: "r1",
          score: 55_639,
          completedAt: "2026-07-23T02:10:32.373Z",
        },
        // Legacy history has no epoch. The verified deploy boundary keeps an
        // old row out and recognizes a current row written before epoch stamps.
        {
          mode: "trade",
          score: 56_621,
          completedAt: "2026-07-24T18:36:56.415Z",
        },
        {
          mode: "trade",
          boardEpoch: "r2",
          score: 73_795,
          completedAt: "2026-07-25T15:55:27.273Z",
        },
        {
          mode: "trade",
          score: 67_126,
          completedAt: "2026-07-25T16:02:56.616Z",
        },
        // An explicit retired epoch wins over timestamp fallback.
        {
          mode: "trade",
          boardEpoch: "r1",
          score: 40_000,
          completedAt: "2026-08-01T00:00:00.000Z",
        },
      ],
      {},
      { totalGames: 5, xp: 0 },
      arenaForXp,
      "2026-08-06T00:00:00.000Z",
    );
    expect(stateOf(counters, "trade-reader").value).toBe(5);
    expect(stateOf(counters, "sharp-trade")).toMatchObject({
      value: 67.126,
      rungIndex: 10,
      runsAtRung: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 0, 0, 0, 0, 0],
    });
  });

  it("migrates every versioned skill badge and preserves forward-only state", () => {
    const stored = emptyCounters();
    stored.version = 3;
    stored.values["sharp-trade"] = 55.639;
    stored.values["coin-flip-killer"] = 75;
    stored.values.unbroken = 167;
    stored.values.downpour = 110;
    stored.runsAtRung["sharp-trade"] = [6, 6, 3, 1, 1, 1, 1, 0, 0];
    stored.earned["sharp-trade"] = Array(10).fill("2026-08-02T17:25:31.817Z");
    stored.earned["coin-flip-killer"] = Array(8).fill(
      "2026-08-02T17:25:31.817Z",
    );
    stored.earned.unbroken = Array(7).fill("2026-08-02T17:25:31.817Z");
    stored.earned.downpour = Array(5).fill("2026-08-02T17:25:31.817Z");
    stored.values.podium = 5;
    stored.earned.podium = Array(4).fill("2026-08-03T10:12:48.768Z");

    const migrated = migrateBadgeCounters(
      stored,
      [
        {
          mode: "trade",
          score: 55_639,
          completedAt: "2026-07-23T02:10:32.373Z",
        },
        {
          mode: "trade",
          score: 67_126,
          completedAt: "2026-07-25T16:02:56.616Z",
        },
        {
          mode: "higher-lower",
          boardEpoch: "r2",
          score: 87,
          completedAt: "2026-08-07T15:28:12.066Z",
        },
        {
          mode: "higher-lower",
          boardEpoch: "r3",
          score: 35,
          completedAt: "2026-08-08T09:10:00.000Z",
        },
        {
          mode: "survival",
          boardEpoch: "r1",
          score: 167,
          completedAt: "2026-07-19T17:00:35.000Z",
        },
        {
          mode: "survival",
          boardEpoch: "r2",
          score: 117,
          completedAt: "2026-08-02T12:00:00.000Z",
        },
        {
          mode: "rain",
          boardEpoch: "r2",
          score: 110,
          completedAt: "2026-07-25T14:00:00.000Z",
        },
        {
          mode: "rain",
          boardEpoch: "r4",
          score: 102,
          completedAt: "2026-08-02T12:00:00.000Z",
        },
      ],
      "2026-08-06T12:00:00.000Z",
    );

    expect(migrated.version).toBe(10);
    expect(stateOf(migrated, "sharp-trade")).toMatchObject({
      value: 67.126,
      rungIndex: 10,
      runsAtRung: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0],
    });
    expect(stateOf(migrated, "coin-flip-killer")).toMatchObject({
      value: 35,
      rungIndex: 6,
    });
    expect(stateOf(migrated, "unbroken")).toMatchObject({
      value: 117,
      rungIndex: 7,
    });
    expect(stateOf(migrated, "downpour").value).toBe(102);
    expect(migrated.values.podium).toBe(5);
    expect(migrated.earned.podium).toEqual(stored.earned.podium);
  });

  it("migrates version 5 played days and settles the extended skill ladders", () => {
    const stored = emptyCounters();
    stored.version = 5;
    // Version 5 stored only lastDay/dayStreak/dayRuns, not the distinct-day set.
    delete (stored.aux as { playedDays?: string[] }).playedDays;
    stored.values["daily-drop"] = 7;
    stored.earned["daily-drop"] = ["2026-08-10T00:00:00.000Z"];
    stored.values["coin-flip-killer"] = 68;
    stored.earned["coin-flip-killer"] = Array(10).fill(
      "2026-08-10T00:00:00.000Z",
    );
    stored.values.downpour = 145;
    stored.earned.downpour = Array(6).fill("2026-08-10T00:00:00.000Z");

    const migrated = migrateBadgeCounters(
      stored,
      [
        {
          mode: "surge",
          score: 20_000,
          completedAt: "2026-08-01T12:00:00.000Z",
        },
        {
          mode: "trade",
          score: 60_000,
          completedAt: "2026-08-01T13:00:00.000Z",
        },
        {
          mode: "rain",
          score: 145,
          completedAt: "2026-08-07T12:00:00.000Z",
        },
        {
          mode: "higher-lower",
          score: 68,
          completedAt: "2026-08-21T12:00:00.000Z",
        },
      ],
      "2026-08-22T00:00:00.000Z",
    );

    expect(migrated).toMatchObject({
      version: 10,
      aux: {
        playedDays: ["2026-08-01", "2026-08-07", "2026-08-21"],
        dayRuns: 1,
        lastDay: "2026-08-21",
      },
    });
    expect(stateOf(migrated, "daily-drop")).toMatchObject({
      value: 3,
      rungIndex: 0,
    });
    expect(stateOf(migrated, "coin-flip-killer")).toMatchObject({
      value: 68,
      rungIndex: 10,
    });
    expect(migrated.earned["coin-flip-killer"]?.slice(0, 10)).toEqual(
      stored.earned["coin-flip-killer"],
    );
    expect(stateOf(migrated, "downpour")).toMatchObject({
      value: 145,
      rungIndex: 6,
    });
  });

  it("migrates version 6 into the revised prismatic targets", () => {
    const stored = emptyCounters();
    stored.version = 6;
    stored.values["bridge-read"] = 5_000;
    stored.values.stormchaser = 10_000;
    stored.values.reps = 10_000;
    stored.values.spellcaster = 3_000;
    stored.values["sharp-trade"] = 38.847;
    stored.earned["bridge-read"] = Array(7).fill("2026-08-18T00:52:09.863Z");
    stored.earned.stormchaser = Array(8).fill("2026-08-18T00:52:09.863Z");
    stored.earned.reps = Array(7).fill("2026-08-18T00:52:09.863Z");
    stored.earned.spellcaster = Array(6).fill("2026-08-18T00:52:09.863Z");
    stored.earned["sharp-trade"] = Array(16).fill("2026-08-18T00:52:09.863Z");
    stored.runsAtRung["sharp-trade"] = Array(16).fill(2);

    const migrated = migrateBadgeCounters(
      stored,
      [
        {
          mode: "trade",
          boardEpoch: "r2",
          score: 38_847,
          completedAt: "2026-08-18T00:52:09.863Z",
        },
        {
          mode: "trade",
          boardEpoch: "r2",
          score: 44_000,
          completedAt: "2026-08-18T01:00:00.000Z",
        },
      ],
      "2026-08-20T03:30:00.000Z",
    );

    expect(migrated.version).toBe(10);
    for (const slug of [
      "bridge-read",
      "stormchaser",
      "reps",
      "spellcaster",
      "sharp-trade",
    ]) {
      expect(stateOf(migrated, slug).rungIndex, slug).toBe(
        BADGE_LIST.find((badge) => badge.slug === slug)!.rungs.length - 1,
      );
    }
    expect(migrated.runsAtRung["sharp-trade"]).toEqual([
      2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1,
    ]);
    expect(migrated.earned["sharp-trade"]).toEqual(
      stored.earned["sharp-trade"],
    );
  });

  it("migrates version 9 progress into all five easier ladders without replaying earned rungs", () => {
    const oldAt = "2026-09-01T12:00:00.000Z";
    const at = "2026-09-06T22:51:18.000Z";
    const stored = emptyCounters();
    stored.version = 9;
    stored.values = {
      "big-spender": 3_000,
      "trade-reader": 100,
      herald: 10,
      recruiter: 5,
      "bridge-read": 4_000,
      reps: 400,
    };
    for (const [slug, count] of Object.entries({
      "big-spender": 6,
      "trade-reader": 9,
      herald: 3,
      recruiter: 3,
      "bridge-read": 8,
      reps: 2,
    }))
      stored.earned[slug] = Array<string>(count).fill(oldAt);

    const migrated = migrateBadgeCounters(stored, [], at);
    expect(migrated.version).toBe(10);
    expect(stored.version).toBe(9);
    expect(migrated.values).toMatchObject(stored.values);
    for (const slug of [
      "big-spender",
      "trade-reader",
      "herald",
      "recruiter",
      "bridge-read",
    ]) {
      const badge = BADGE_LIST.find((candidate) => candidate.slug === slug)!;
      const original = stored.earned[slug]!;
      expect(stateOf(migrated, slug).rungIndex).toBe(badge.rungs.length - 1);
      expect(migrated.earned[slug]).toEqual([
        ...original,
        ...Array<string>(badge.rungs.length - original.length).fill(at),
      ]);
    }
    expect(migrated.earned.reps).toEqual(stored.earned.reps);
    expect(
      advanceBadges(migrated, facts({ completedAt: at })).newlyEarned.filter(
        (rung) =>
          [
            "big-spender",
            "trade-reader",
            "herald",
            "recruiter",
            "bridge-read",
          ].includes(rung.slug),
      ),
    ).toEqual([]);
  });

  it("retires Recruiter's sixth stamp while preserving a veteran's counter and active award dates", () => {
    const stored = emptyCounters();
    stored.version = 9;
    stored.values.recruiter = 50;
    stored.earned.recruiter = Array.from(
      { length: 6 },
      (_, index) => `2026-08-${20 + index}T12:00:00.000Z`,
    );
    const at = "2026-09-06T22:51:18.000Z";
    const migrated = migrateBadgeCounters(stored, [], at);
    const reconciled = reconcileBadgeCounters(
      stored,
      [],
      {},
      { totalGames: 0, xp: 0, recruiterCount: 50 },
      [],
      arenaForXp,
      at,
    );
    for (const counters of [migrated, reconciled]) {
      expect(stateOf(counters, "recruiter")).toMatchObject({
        value: 50,
        rungIndex: 4,
        earnedAt: stored.earned.recruiter.slice(0, 5),
      });
    }
    expect(stored.earned.recruiter).toHaveLength(6);
  });

  it("migrates version 8 into the community-independent Collector rules", () => {
    const stored = emptyCounters();
    stored.version = 8;
    for (const badge of COLLECTOR_BADGE_LIST)
      stored.earned[badge.slug] = ["2026-08-24T12:00:00.000Z"];

    const migrated = migrateBadgeCounters(
      stored,
      [],
      "2026-08-25T12:00:00.000Z",
    );

    expect(migrated.version).toBe(10);
    expect(stateOf(migrated, "collector").rungIndex).toBe(0);
    for (const badge of BADGE_LIST.filter(
      (candidate) => candidate.group === "community",
    ))
      expect(migrated.earned[badge.slug]).toBeUndefined();
  });

  it("a rebuild keeps local-time badges a live run earned", () => {
    // 1:10am and then 8:10pm Central on Aug 1: one local day, two UTC days.
    const night = "2026-08-01T06:10:00.000Z";
    const evening = "2026-08-02T01:10:00.000Z";
    const base = {
      mode: "surge" as const,
      score: 30_000,
      answered: 15,
      correctCards: [],
      arena: 1,
      localDay: "2026-08-01",
    };
    const first = advanceBadges(emptyCounters(), {
      ...base,
      completedAt: night,
      totalGames: 1,
      localHour: 1,
    }).counters;
    const live = advanceBadges(first, {
      ...base,
      completedAt: evening,
      totalGames: 2,
      localHour: 20,
    }).counters;
    const runs = [night, evening].map((completedAt, index) => ({
      runId: `run-${index}`,
      mode: "surge" as const,
      score: 30_000,
      completedAt,
      answerCount: 15,
    }));
    const rebuild = (stored: typeof live, heraldOpens: number) =>
      reconcileBadgeCounters(
        stored,
        runs,
        {},
        { totalGames: 2, xp: 30, heraldOpens },
        [],
        arenaForXp,
        "2026-08-03T12:00:00.000Z",
        0,
      );
    // The first profile read of a new account, then one a shared run caused.
    const firstRead = rebuild(live, 0);
    for (const counters of [firstRead, rebuild(firstRead, 1)]) {
      expect(counters.earned["night-shift"]).toEqual([night]);
      expect(stateOf(counters, "night-shift").value).toBe(1);
      expect(stateOf(counters, "daily-drop").value).toBe(1);
      expect(stateOf(counters, "marathon").value).toBe(2);
      expect(counters.aux.playedDays).toEqual(["2026-08-01"]);
    }
  });

  it("a rebuild repairs a bag whose badge writes failed", () => {
    // One live day stored; two later completions never reached the bag.
    const days = ["2026-08-01", "2026-08-02", "2026-08-03"];
    const stored = advanceBadges(emptyCounters(), {
      mode: "surge",
      score: 30_000,
      answered: 15,
      correctCards: [],
      arena: 1,
      completedAt: "2026-08-01T18:00:00.000Z",
      localDay: "2026-08-01",
      localHour: 13,
      totalGames: 1,
    }).counters;
    stored.refereeReconciled = true;
    stored.refereeDecisionRevision = 0;
    const rebuilt = reconcileBadgeCounters(
      stored,
      days.map((day) => ({
        mode: "surge" as const,
        score: 30_000,
        completedAt: `${day}T18:00:00.000Z`,
      })),
      {},
      { totalGames: 3, xp: 45, heraldOpens: 1 },
      [],
      arenaForXp,
      "2026-08-04T12:00:00.000Z",
      0,
    );
    expect(stateOf(rebuilt, "daily-drop").value).toBe(3);
    expect(rebuilt.aux.playedDays).toEqual(days);
  });

  it("a rebuild never lowers Daily Drop to its UTC day count", () => {
    const stored = emptyCounters();
    stored.refereeReconciled = true;
    stored.refereeDecisionRevision = 0;
    stored.values["daily-drop"] = 3;
    stored.values["surge-runner"] = 3;
    stored.earned["daily-drop"] = ["2026-08-03T18:00:00.000Z"];
    stored.aux.playedDays = ["2026-08-01", "2026-08-02", "2026-08-03"];
    // Aug 1 8pm Central and Aug 2 6pm Central share a UTC day.
    const runs = [
      "2026-08-02T01:00:00.000Z",
      "2026-08-02T23:00:00.000Z",
      "2026-08-03T18:00:00.000Z",
    ].map((completedAt) => ({
      mode: "surge" as const,
      score: 30_000,
      completedAt,
    }));
    for (const revision of [0, 1]) {
      const rebuilt = reconcileBadgeCounters(
        stored,
        runs,
        {},
        { totalGames: 3, xp: 45 },
        [],
        arenaForXp,
        "2026-08-04T12:00:00.000Z",
        revision,
      );
      expect(stateOf(rebuilt, "daily-drop").value).toBe(3);
      expect(rebuilt.earned["daily-drop"]).toEqual(stored.earned["daily-drop"]);
    }
  });

  it("leaves the transcript-derived badges at zero — they are forward-only", () => {
    const counters = recomputeCounters(
      history,
      {},
      { totalGames: 3, xp: 0 },
      arenaForXp,
      "2026-08-02T00:00:00.000Z",
    );
    for (const slug of [
      "reps",
      "clean-sweep",
      "podium",
      "night-shift",
      "photo-finish",
      "full-cup",
      "zero-hesitation",
      "comeback",
      "cold-open",
    ]) {
      expect(
        stateOf(counters, slug).rungIndex,
        `${slug} must not backfill`,
      ).toBe(-1);
    }
  });

  it("keeps Battle Tag after a player later clears their profile tag", () => {
    const earned = recomputeCounters(
      [],
      {},
      { totalGames: 0, xp: 0, playerTag: "#2PYQ0" },
      arenaForXp,
      "2026-08-21T12:00:00.000Z",
    );
    const reconciled = reconcileBadgeCounters(
      earned,
      [],
      {},
      { totalGames: 0, xp: 0 },
      [],
      arenaForXp,
      "2026-08-22T12:00:00.000Z",
    );

    expect(stateOf(reconciled, "battle-tag")).toMatchObject({
      value: 1,
      rungIndex: 0,
    });
    expect(reconciled.earned["battle-tag"]).toEqual(
      earned.earned["battle-tag"],
    );
  });

  it("does not revoke Collector when the catalog gains new badges", () => {
    const stored = emptyCounters();
    stored.version = 7;
    stored.values.collector = 1;
    stored.earned.collector = ["2026-08-20T12:00:00.000Z"];

    const reconciled = reconcileBadgeCounters(
      stored,
      [],
      {},
      { totalGames: 0, xp: 0 },
      [],
      arenaForXp,
      "2026-08-21T12:00:00.000Z",
    );

    expect(stateOf(reconciled, "collector")).toMatchObject({
      value: 1,
      rungIndex: 0,
    });
    expect(reconciled.earned.collector).toEqual(stored.earned.collector);
  });

  it("is order-independent: shuffled history yields identical counters", () => {
    const forward = recomputeCounters(
      history,
      {},
      { totalGames: 3, xp: 500 },
      arenaForXp,
      "2026-08-02T00:00:00.000Z",
    );
    const reversed = recomputeCounters(
      [...history].reverse(),
      {},
      { totalGames: 3, xp: 500 },
      arenaForXp,
      "2026-08-02T00:00:00.000Z",
    );
    expect(reversed.values).toEqual(forward.values);
  });

  it("removes excluded run contributions and restores them reversibly", () => {
    const excludedAt = "2026-08-12T18:00:00.000Z";
    const visibleAt = "2026-08-11T18:00:00.000Z";
    const stored = play([
      {
        mode: "surge",
        score: 20_000,
        completedAt: visibleAt,
        correctCards: [27000000],
        totalGames: 1,
        arena: 5,
      },
      {
        mode: "surge",
        score: 7_000,
        completedAt: excludedAt,
        correctCards: [27000000],
        totalGames: 2,
        arena: 6,
        fullCup: true,
      },
    ]);
    stored.values["tower-watch"] = 25;
    stored.earned["tower-watch"] = [excludedAt];

    const runs = [
      {
        runId: "visible-run",
        mode: "surge" as const,
        score: 20_000,
        completedAt: visibleAt,
        answerCount: 15,
      },
      {
        runId: "excluded-run",
        mode: "surge" as const,
        score: 7_000,
        completedAt: excludedAt,
        answerCount: 15,
      },
    ];
    const reconciled = reconcileBadgeCounters(
      stored,
      runs,
      { "27000000": { correct: 25 } },
      { totalGames: 2, xp: 500 },
      [
        {
          runId: "excluded-run",
          completedAt: excludedAt,
          correctCards: [27000000],
        },
      ],
      arenaForXp,
      "2026-08-13T15:00:00.000Z",
      1,
    );

    expect(stateOf(reconciled, "clockbreaker")).toMatchObject({
      value: 20,
      rungIndex: 6,
      runsAtRung: [1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0],
    });
    expect(stateOf(reconciled, "surge-runner").value).toBe(1);
    // XP stays after an exclusion, so the badge matches the arena shown.
    expect(stateOf(reconciled, "arena-climber").value).toBe(arenaForXp(500));
    expect(stateOf(reconciled, "drop-regular").value).toBe(1);
    expect(stateOf(reconciled, "tower-watch").rungIndex).toBe(-1);
    expect(stateOf(reconciled, "full-cup").rungIndex).toBe(-1);
    expect(reconciled.refereeExcludedForward?.["excluded-run"]?.earned).toEqual(
      { "full-cup": [excludedAt] },
    );
    expect(reconciled).toMatchObject({
      version: 10,
      refereeReconciled: true,
      refereeDecisionRevision: 1,
    });

    const restored = reconcileBadgeCounters(
      reconciled,
      runs,
      { "27000000": { correct: 25 } },
      { totalGames: 2, xp: 30 },
      [],
      arenaForXp,
      "2026-08-13T16:00:00.000Z",
      2,
    );
    expect(stateOf(restored, "clockbreaker").value).toBe(7);
    expect(stateOf(restored, "tower-watch").rungIndex).toBe(0);
    expect(stateOf(restored, "full-cup").rungIndex).toBe(0);
    expect(restored.refereeExcludedForward).toBeUndefined();
  });
});
