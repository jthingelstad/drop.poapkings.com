# Elixir Drop - Current Implementation Spec

**A Clash Royale elixir-cost learning game, run by POAP KINGS.**

`SPEC.md` is the current implementation reference: product boundaries,
architecture, data flow, storage, analytics, deployment, and maintenance rules.
It records the monorepo boundaries and the implemented player API. `GAMES.md`
remains the canonical source for shipped modes and game ideas.

---

## 1. Product Boundary

- **Name:** Elixir Drop
- **URL:** `drop.poapkings.com`
- **Owner:** POAP KINGS (clan tag `#J2RGCRVG`)
- **Primary goal:** build fast, accurate intuition for Clash Royale card elixir
  costs and elixir trades.
- **Secondary goal:** be a quiet, persistent front door to POAP KINGS — a footer
  credit and a Discord link, not a triggered pitch.
- **Host / mascot:** none. The Elixir mascot emote set was removed from the app;
  the remaining brand marks are the Drop app icon (`assets/icon/`) and the
  text-composited social card (`assets/og-image.png`, rebuilt by `npm run og`
  over the text-safe `assets/share/og-default.png` backdrop).

The public website remains a static app, served by CloudFront from private S3,
and uses a separate Lambda API for accounts (a Drop account is an Elixir account), profiles, signed
runs, progression, global game totals, and seasonal leaderboards. The site and
leaderboards remain public. Anyone can play every mode **without an account as a
guest**: a guest run is dealt the same server-signed challenge and scored the
same way, but nothing is recorded (no leaderboard, no all-time, no XP, no
history, no Discord) — the summary nudges the visitor to sign in before the next
game so future scores can be recorded. A player session, opened only by Sign
in with Elixir, unlocks recording and ranking. Drop talks to Elixir only to
sign people in (2026-11-13): the primary player's name and clan come from the
same sign-in read that lists the person's players, and the season clock is
Drop's own calendar (`season-clock.ts`).

The only outbound ties are ordinary links:

- POAP KINGS site: `https://poapkings.com`
- Discord: `https://discord.gg/SdvKfJW5kA`
- General contact, privacy requests, and Fair Play disputes:
  `drop@poapkings.com`
- Elixir, which signs players in: `https://elixir.poapkings.com`
- Supercell / fan-policy attribution links

Hard product constraints:

- Do not call the Clash Royale API from the browser, CI, or Lambda.
- Runtime Clash Royale context is only what Sign in with Elixir's
  `GET /api/v1/me` says about the person's own players. Drop calls no other
  Elixir endpoint. The managed-host card refresher is the sole direct
  Supercell exception.
- Do not put the CR API token in client code, Lambda, CI, or committed files.
- Do not add curated deck definitions, archetype lists, or game modes that depend
  on authentic deck construction; new game modes work from the committed facts in
  `packages/game-data/cards.json`. (`GAMES.md` holds the rationale.)

---

## 2. Repository And Runtime Stack

The repository uses npm workspaces:

| Workspace / directory | Responsibility                               | Status      |
| --------------------- | -------------------------------------------- | ----------- |
| `apps/web`            | Public Preact game                           | Implemented |
| `apps/admin`          | Private tailnet-only Control Room UI         | Implemented |
| `services/api`        | TypeScript Lambda player and game API        | Implemented |
| `services/admin`      | Loopback Control Room and referee adapter    | Implemented |
| `packages/contracts`  | Shared browser/server TypeScript contracts   | Implemented |
| `packages/game-data`  | Canonical card facts                         | Implemented |
| `infra`               | CloudFormation and SDK deployment automation | Implemented |

The API uses a native Node 24 HTTP server on Lambda Web Functions behind
CloudFront OAC, DynamoDB, SQS,
Sign in with Elixir, and CloudFormation. A dedicated encrypted FIFO
queue carries season-clock work to a separate Lambda;
the public request path continues serving cached values while it runs.

Current public website stack:

| Layer       | Current choice                                                               |
| ----------- | ---------------------------------------------------------------------------- |
| UI          | Preact                                                                       |
| State       | `@preact/signals`                                                            |
| Build       | Vite + TypeScript                                                            |
| Routing     | Hash routing through `apps/web/src/lib/router.ts`                            |
| Styling     | Vendored tokens and components in `apps/web/src/styles.css`                  |
| Persistence | `localStorage`; learning progress through `apps/web/src/lib/storage.ts` (§6) |
| Analytics   | Tinylytics, Elixir Drop's own property                                       |
| Hosting     | CloudFront + private S3, custom domain `drop.poapkings.com`                  |
| Deployment  | Cancelable `Validate Main` → serialized, path-aware AWS promotion            |

The app builds to static files in `apps/web/dist/`. CloudFront serves the custom
domain from root, so Vite `base` stays `/`. Hash routing remains the stable
browser contract for app navigation, authentication, invitation links, and
legacy run shares. New personalized run links use server-routed `/share/...`
addresses so crawlers can receive per-run metadata.

---

### API refresh latency boundary

Returning-session renewal (which slides only a profile whose identity has
been read from Elixir; "Sign in with Elixir" above) and public season-clock
reads do not await external refreshes. They enqueue deduplicated FIFO work; `refresh-worker.ts` reads current
account state and refreshes the hub cache.
The worker serializes season-clock changes and completes prior-season awards
before saving an incoming clock. Enqueue failures preserve the cached response;
accepted jobs have bounded retries, a DLQ and a queue-age alarm (the stale-clock
and DLQ alarms were removed 2026-11-03). No season/scoring rules
change. (Until 2026-10-12 the worker also synchronized Drop's newsletter
metadata and kept a digest in `PLAYER#{sub}/REFRESH#METADATA`; leftover digests
are inert and go with account deletion.) Fixed-label
`api.timings` logs expose elapsed operation time without request/player payloads.

## 3. Card Data

All card facts originate from the official Clash Royale API `/cards` endpoint,
but the running app reads only the committed snapshot:

```text
packages/game-data/cards.json
```

Current snapshot:

- `version`: `2026-12-14`
- `count`: `122`

The API is refreshed out-of-band because:

1. Browser calls fail CORS.
2. CR developer tokens are IP-allowlisted, so CI runners cannot safely fetch the
   data.

Refresh model:

- A checkout on a managed host has an allowlisted IP.
- The token lives only on the fixed-IP managed host; `.env` is gitignored.
- `apps/web/scripts/refresh-cards.mjs` fetches `/cards`, normalizes the response,
  diffs it against `packages/game-data/cards.json`, and commits only when the
  snapshot changes.
- A push from that host triggers the normal GitHub Actions AWS deployment.
- Card art is **mirrored and committed** under `apps/web/public/cards/`
  (`cards.json` icons point at local `/cards/{id}.png` paths). The refresh
  host keeps `MIRROR_IMAGES=true` in the root `.env` — a bare refresh would
  revert icons to CDN URLs, which the page CSP's `connect-src` blocks for
  WebGL texture loads (the screensaver) and which reintroduces a CDN
  dependency for gameplay art.

The static refresher is the only implemented direct Clash Royale API consumer.
Lambda and browsers never call Supercell directly, and the refresh worker
calls nothing outside AWS.

The season clock is Drop's own (`services/api/src/season-clock.ts`, since
2026-11-13; it was Elixir's `GET /api/v1/game/clock`, which computed the same
calendar). It supplies the positive integer season ID plus fixed season/day
boundaries at 10:00 UTC: a season runs from the first Monday of a month to the
first Monday of the next, each week is three training days then four war days,
the last week is Colosseum, and the season number counts months from Season
134 (2026-07-06), the river-race `seasonId` (cr-agent-api-docs `clans.md` and
`locations.md`). The refresh worker finalizes the prior season
before advancing the stored clock, and idempotent markers protect retries. An
hourly scheduled clock job (:05 UTC) means the finalize never waits for a visitor. The UI
shows the season, current week, phase, and days left in the week. Cached values stay
useful if the worker stalls; `seasons.ts` answers from the same calendar when
no fresh stored clock remains.

Normalization rules:

- Use standard `items` with `elixirCost`.
- Exclude `supportItems` because Tower Troops have no elixir cost.
- Emit `{ id, name, elixir, rarity, type, evo, hero, icon }`.
- Derive `type` from ID range: `26` troop, `27` building, `28` spell.
- Read art from `iconUrls.medium` (plus `evolutionMedium` / `heroMedium`), then —
  because the refresh always runs with `MIRROR_IMAGES=true` — download it and
  rewrite `icon` to the same-origin `/cards/{id}.png` path. A CDN URL only
  survives in the snapshot if someone runs the refresh without that flag, which
  is exactly the mistake the refresh model above guards against.

The standalone Clash Royale API reference,
[cr-agent-api-docs](https://github.com/jthingelstad/cr-agent-api-docs) (its
[`cards.md`](https://github.com/jthingelstad/cr-agent-api-docs/blob/main/cards.md)
in particular), is the source material for these assumptions. Drop keeps no
copy of it.

---

## 4. Shipped Modes

`GAMES.md` is authoritative for mode mechanics, backlog, and retired ideas. The
app has six playable modes, routed from `apps/web/src/lib/game-routes.ts`:

| Mode           | Route            | Score / record                              |
| -------------- | ---------------- | ------------------------------------------- |
| Surge          | `#/surge`        | `surgeBest`, lowest 15-card sprint time     |
| Practice       | `#/practice`     | section hub; drills are unranked/unscored   |
| Higher / Lower | `#/higher-lower` | `higherLowerContinuousBest`, total correct  |
| Trade          | `#/trade`        | `tradeLadderBest`, lowest 10-exchange time  |
| Survival       | `#/survival`     | `survivalBest`, longest sudden-death streak |
| Rain           | `#/rain`         | `rainBest`, most cards cleared              |

Survival, Rain, Higher / Lower, and Trade each carry a **board epoch**
(`BOARD_EPOCH` in `services/api/src/games.ts`): a material rules change restarts the
board rather than deleting data, and old rows are orphaned. Rain is on `r4`
(fresh competition for the accepted kill-line, slowdown, and late-difficulty
structure), Higher / Lower is on `r3` (its clock now tightens continuously
instead of flattening at 2s), and Survival and Trade are on `r2`. A mode whose
scoring shape or attainable distribution changes usually renames its local
record key in the same move (`longestStreak`
→ `higherLowerBest` → `higherLowerContinuousBest`, `tradeBest` →
`tradeLadderBest`), so an on-device best from retired rules orphans the same way
the board did instead of standing as an unbeatable target.

Trade's run length is the length of `TRADE_LADDER` in `packages/contracts`
(`TRADE_ROUNDS`), the fixed board ladder the server deals and the browser plays;
neither side carries its own exchange count.

Equal scores are separated by **ordered ascending tiebreaks**
(`MODE_TIEBREAKS`), each emitted as a 9-digit segment of the sort key in ranking
order: Survival ranks by cumulative time; Higher / Lower ranks by fewest lives
lost, then cumulative time; Rain ranks by fewest wrong guesses, then lowest
average clear latency. The values ride along on the run row under their own
attribute names (`livesLost`, `timeMs`, `wrongGuesses`, `avgLatencyMs`) so the
GSI1SK fallback can rebuild the
exact key. **Every row in one partition must emit the same number of segments** —
mixing shapes compares a 9-digit number against an ISO timestamp at the same
offset — which is why a mode gaining a second tiebreak also takes a new epoch.
A tiebreak value is always **derived from the validated transcript**, never
reported by the client: Rain's average clear latency, for instance, is each
clear's `atMs` minus the earliest moment that tile could have spawned, so the
number that has to clear the integrity floor is the same number that ranks the
tie and there is nothing extra to forge.

Practice runs are created `ranked: false` server-side: they record to history
but never write a leaderboard entry, award one Player XP per two validated
cards using the durable odd-card carry, and Practice has no
leaderboard tab and no record key in `RECORD_KEYS` (its `GameMode` is excluded
from the type, so a Practice best is unrepresentable rather than merely
discouraged). Its transcript validates answer-card set membership because the
client adaptively reorders the signed pool. That relaxation is safe only because
nothing about Practice is competitive. `GAMES.md` owns the mechanics.

Signed-in online Practice writes recovery-only chunks every 20 validated-shape
first reads through `POST /practice/checkpoint`. The API binds each request to
the session, signed run token, owner, active 24-hour run, and original card pool;
the repository atomically appends an immutable
`PLAYER#{sub}/PRACTICE#{runId}#CHUNK#{index}` item and advances the single
`PLAYER#{sub}/PRACTICE#ACTIVE` cursor. Both carry the run TTL. `GET
/practice/resume?summary=1` gives Home only the cursor; the full read reassembles
contiguous chunks and reissues the still-active run token. Checkpoints are not
completions and cannot mutate XP, badges, learning stats, history, Trophy Road,
or any board. Completion removes the active cursor; chunks expire naturally,
and account deletion sweeps them with the player partition. Guest and offline
Practice never use either endpoint.

Each ranked mode has three boards, selected by the `scope` query param on
`GET /leaderboards` (`season`, the default, `all-time`, or `clan`):

- **Season** is the existing per-season board: every positive-scoring completed
  ranked run writes a history row into GSI1 under
  `LEADERBOARD#{seasonId}#{mode}`, and a read dedups to each player's best run in
  that season.
- **All-time** ranks a player's best-ever score per mode across all seasons. It
  stores exactly one best item per player per ranked mode at
  `pk = PLAYER#{sub}`, `sk = ALLTIME#{mode}`, indexed into the same GSI1 under
  `LEADERBOARD#ALLTIME#{mode}` with the identical sort-key encoding (better
  score/tiebreak → smaller key). A completion updates it best-effort after
  `completeRun`. Versioned modes reject runs from retired board epochs; the
  conditional write resets when the stored GSI partition belongs to a retired
  epoch, otherwise only a better current-board sort key wins. A run that is not
  a new best is silently skipped, so the recorded run never rolls back. Because
  there is one item per player, the read needs no dedup. The Ladder's Boards
  scope offers current-season, prior-season, and All-time periods; the all-time
  view shows no season-reset line. Browser deep links name the Clash season
  number (`season=135`), which the API resolves to the internal leaderboard
  partition. Clan is a separate Ladder scope.
- **Clan** is an authenticated view of that same all-time partition, filtered
  by each Drop player's latest stored Clash Royale clan snapshot and reranked
  within the signed-in player's current clan. The bounded read may page beyond
  the global top results so a clanmate is not omitted merely for ranking lower
  globally. Lambda never refreshes CR data on this route; the background Elixir
  integration refresh owns recorded Clash Royale ingress.

Leaderboard eligibility is stricter than run acceptance: a ranked completion
must score **above zero** to receive a seasonal or all-time index projection.
Zero-score attempts remain immutable history and still earn activity XP, but
they have not demonstrated leaderboard skill. Reads reject legacy zero-score
projections defensively.

Product decisions currently in force:

- Surge and Trade are golf-time modes: lower is better.
- Wrong timed answers add `+2.0s` and leave the prompt live until solved.
- Practice defaults to the pip keypad and also offers 4-button choices. The
  keypad has one key per cost the catalog actually has (currently 1–9), always
  dealt as two full-width rows — 1–5 over 6–9 — for roughly double the tap-target
  width, everywhere the pip keypad renders (Surge, Practice, Survival, Rain) —
  never Trade, which uses the RED/BLUE exchange board. (The old single row and
  the opt-in Speedrun keyboard setting were removed in the 2026 refresh: two
  rows is the only keypad.)
- Active Practice is a learning loop, not a finite round: no progress bar and no
  share action. It times the first response invisibly, separates requested assistance
  from recall, offers voluntary help after seven idle seconds, gives keypad
  recall one anchored higher/lower retry, then reveals the exact answer. Missed
  cards return through the short-term spaced-review queue documented in
  `GAMES.md`; only an unassisted retrieval advances or clears a review stage.
  The summary reports recall and assisted recognition separately and derives
  its recovered/still-due counts and review action from that live queue.
- In You → Settings, **Evolution and Hero forms** mixes base and available alternate
  illustrations with equal odds. This per-device preference defaults off. Every
  form uses its card’s base ID and elixir cost.
- Daily Ladder is not shipped and should not be built without a fresh approval.

---

Exact Ten at `#/exact-ten` deals five cards with a guaranteed solution. Online signed-in hands carry a server signature. The API verifies the selected cards and their base costs before recording the solve. Guest and offline hands use the same deal locally. The deliberate next-hand action
emits `puzzle.dealt_again` with value `exact-ten`. Each solve is one untimed game. The puzzle has no leaderboard or XP. Shared scores pass a numeric target in the game route;
ranked challenges and server scoring use the ordinary mode contract. Targeted
Practice merges the selected missed cards into the draft's spaced-review queue.

## 5. Shared Game Systems

Important shared modules:

- `apps/web/src/lib/storage.ts` - the learning-progress storage boundary (§6).
- `apps/web/src/lib/game-challenge-content.ts` - resolves signed server
  challenges into playable card content (card selection is server-owned).
- `apps/web/src/lib/choices.ts` - adjacent elixir distractors on a randomly
  offset window (Practice's 4-choice input only).
- `apps/web/src/lib/practice-deal.ts` - Practice's weakness-weighted card draw.
- `apps/web/src/lib/practice-review.ts` - Practice's guaranteed short-term
  retry and confirmation queue.
- `apps/web/src/lib/preload.ts` - image preloading for timed runs.
- `apps/web/src/lib/run-loop.ts` - countdown, timeout clearing, and elapsed-time helpers.
- `apps/web/src/lib/card-rendering.ts` - shared card rarity labels, modifier classes, and
  Clash-style name tone mapping.
- `apps/web/src/lib/insights.ts` - Practice and Surge coaching insights.
- `apps/web/src/lib/mode-insights.ts` - mode-specific Trade summary lines.
- `apps/web/src/lib/signatures.ts` - the summary chart builders. The five ranked
  modes share one grammar (seconds bars, a per-bar seconds reference tick, a red
  bar whose cost the mode names); Practice is exempt. See `GAMES.md` →
  "The summary signature chart".
- `apps/web/src/components/summary/SignaturePanel.tsx` - the ranked chart, which
  owns the mandatory unit / reference / scale / finding and the 30-bar bucketing.
- `apps/web/src/components/summary/DrillPanel.tsx` - the drills' plain bar
  series, deliberately outside that grammar.
- `apps/web/src/components/shell/DesktopNav.tsx` and `MobileShell.tsx` - the
  fixed 936 × 720 desktop navigation / 440px center / activity grid and the
  unchanged mobile bottom-pill shell. The initial 1024px decision persists for
  the page lifetime; later browser resizing clips rather than reflows the
  desktop shell. Home preserves the exact mobile game order on both shells.
  Desktop game routes shed the rails but use the same mode components and
  existing leaderboard partitions in a fixed 480 × 720 stage.
- `apps/web/src/components/shell/DesktopWallpaper.tsx` - persistent Falling
  Cards scenery on every desktop route using the same advanced three-layer Pixi
  renderer as the mobile screensaver. It keeps 30 textures resident and swaps
  six every 20 seconds, gradually rotating through the catalog. The desktop
  scene defaults off; its control cycles off -> subtle -> background -> full
  screen -> off. Subtle runs the same live canvas at lower opacity. Full screen
  hides the panels over that persistent canvas instead of creating a second
  scene; its dismissing input restores the panels and shuts the cards off.
  Reduced motion freezes the composition while retaining off, subtle, and
  background.
- `apps/web/src/lib/game-keys.ts` and `components/KeyboardHelp.tsx` - the shared
  desktop input contract: `ASDFG` = costs 1–5, `JKL;` = 6–9, digits are aliases,
  Space is the safe default/replay action, `?` opens help, and Escape uses a
  two-step abandon flow during a run.
- `services/api/src/routes/published-shares.ts`, `routes/published-badges.ts`, `routes/published-profiles.ts`, `share-visual.ts`,
  `share-assets.ts`, and `apps/web/src/lib/share-card.ts` - deterministic
  recorded-run publication, evidence-derived chart projections, 1200 × 630 PNG
  composition with the real Clash font and existing art, private S3 storage,
  clean landing HTML, and browser-open credit.
- `services/api/src/shares.ts`, `routes/shares.ts`, and
  `apps/web/src/screens/SharedRun.tsx` - invitation tokens plus compatibility
  reads for already-issued `#/r/<token>` run links.
- `apps/web/src/lib/analytics.ts` - Tinylytics custom event bridge.

Player XP and the per-player arena:

- **The shared XP v2 contract is canonical.** Exact values and pure boundary
  functions live in `packages/contracts/src/index.ts`; the API imports them and
  `apps/web/scripts/static-pages.ts` generates the public `/xp/` tables from the
  same constants. Do not copy an XP table into an API or UI module.
- **Recorded game base awards:** Surge 15; Trade 100; Practice one per two
  validated cards, with a `PLAYER#{sub}/XP#PRACTICE` odd-card carry and no
  payout cap; Higher / Lower, Survival, and Rain use score bands from 0–125.
  Scores 0–4 pay the exact score, so a zero-score performance completion has no
  profitable floor. Practice remains unranked and unscored; signed deck
  membership plus a server wall-clock completion-rate floor protect its
  progression value. Guest/offline runs never award XP.
- **Run bonuses:** an official current-board personal best pays 10 (the first
  eligible result counts; normal mode tiebreaks decide; no more than three paid
  PBs per player per UTC day). The first qualifying completion of the Home
  featured mode pays 5 per UTC day regardless of entry route; count modes
  require a positive score. These bonuses stack with the base and each other.
- **Badge rung XP is retroactive and exact once:** copper 5, silver 10, gold 25,
  prismatic 50, hidden single-rung 25, Battle Tag 100, Collector 100. First Drop
  is an explicit no-XP recognition. Profile reads reconcile
  markers for every currently earned slug+rung and settle the finite Arena
  Climber cascade. Later badge/referee changes never subtract XP.
- **Season-final XP (Season 135 onward):** the private result-queue finalizer reads the
  positive, current-board standings players saw (only runs a person removed are
  left out) and pays each
  mode's occupied top 20: #1 500, #2 350, #3 250, #4–5 150, #6–10 100,
  #11–20 50. A player with a final eligible positive score in all five ranked
  modes also gets 100 Seasonal Circuit XP. Practice is excluded. Placement,
  Circuit, and Podium badge rung XP all stack and are retry-safe.
- **Persistence and compatibility:** game base XP is in the `completeRun`
  transaction. Every other source uses an immutable `PLAYER#{sub}/XP#...`
  marker and the profile increment in one transaction; PB day state atomically
  enforces its cap. Run-linked bonuses append to the history row's `xp` and
  `xpAwards`, and `/runs/complete` returns both total `xpEarned` and its source
  list. Existing lifetime XP is the opening balance: no historical game,
  Practice, PB, featured, placement, or Circuit recalculation occurs; only
  earned badge rungs backfill.
- **Owner history:** authenticated `GET /me/xp` walks the complete run range and
  immutable `XP#...` marker range, counts run base awards and marker awards
  exactly once, and returns compact UTC day buckets with per-source XP and event
  counts. The pre-v2 retained total is returned separately as `openingBalance`.
  The Ladder's fourth **XP** scope owns arena progress and this daily history;
  Boards and Clan retain the season clock, while Badges and XP are permanent
  player views. The endpoint never exposes DynamoDB marker keys or another
  player's ledger.
- The 28 arena tiers in `apps/web/src/data/starRanks.ts` are thresholded on
  lifetime XP (Goblin Stadium at 0 through Summit of Heroes at 68,000). Play
  shows the lifetime XP beside the signed-in avatar; the profile shows the full
  arena progression. The arena only climbs; thresholds remain fixed through the
  first two fully completed XP seasons before review.
  The former games-derived "Level" is retired.

Global games counter (site social proof):

- `GET /stats` returns `trophyRoadGames`: a one-time launch seed of 592 that
  advances once per server-accepted completed run, incremented in the same
  transaction as the player count, run history, and any eligible leaderboard
  entry. Failed, rejected, and duplicate submissions do not advance it. It is
  surfaced on Home as "games played across Drop" and is unrelated to
  per-player XP.
- Tinylytics page views and events are analytics only. Clan Wars seasons reset
  leaderboards, not lifetime XP or the global games counter.

Timing rules:

- Use `performance.now()` for elapsed-time math.
- Ranked clients attach one coarse input observation per scored tap or key
  action: round/value, prompt-enabled time, input time, broad input kind, and
  the browser's `isTrusted` bit. They never attach coordinates, pressure,
  pointer identity, or key codes. The API verifies that this sidecar matches the
  scored transcript before summarizing it into referee evidence.
- Competitive active time is prompt-enabled to answer, so forced correct/wrong
  reveal beats and card-transition waits do not count as player response time.
  Legacy transcripts retain an inferred active-time summary for context, but
  only current observed timing can trigger the new timing holds.
- Clear all scheduled timers when a timed mode unmounts.
- Preload timed-run card art before the countdown begins.

Active-play layout:

- Timed run states use `.game-run`.
- During active play, the header is compact and the footer/star counter are
  hidden so the play surface stays clean on mobile.
- E2E coverage should keep checking active controls are visible and there is no
  horizontal overflow.

---

## 6. Current Browser Storage

**This section is the canonical inventory of every browser-storage key.** Every
key uses the `elixirdrop:` prefix. `apps/web/src/lib/storage.ts` is the boundary
for **learning progress** — game code must never touch those keys directly — but
it is not the only owner: other narrow modules own their own state, and
that is deliberate, not drift.

Learning progress, owned by `lib/storage.ts` (`localStorage`):

```text
elixirdrop:profile       -> { createdAt, nickname?, totalSessions }
elixirdrop:cardStats     -> { [id]: { seen, correct, missStreak, lastSeen,
                                      recallSeen?, recallCorrect?, assistedSeen?,
                                      assistedCorrect?, avgMs?, latencySamples? } }
elixirdrop:records       -> { surgeBest, surgeBestPace, higherLowerContinuousBest,
                              survivalBest, tradeLadderBest, rainBest }
                            (no Practice key — Practice keeps no record)
elixirdrop:seasonRecords -> { seasonId, records } (numeric CR season ID and
                             season-scoped bests; a new ID resets the slate)
elixirdrop:settings      -> { inputStyle, sound, reducedMotion?, enhancedEffects?, includeCardForms? }
```

Session, active-run recovery, install, and player-nudge state, owned by their
own modules:

```text
elixirdrop:session:v1               -> lib/account.ts     localStorage   { token, expiresAt }
elixirdrop:practiceDraft:v2         -> lib/practice-draft.ts localStorage active Practice run,
                                       sub-20-answer tail, review queue, server
                                       checkpoint cursor, and owning public
                                       player id; removed after completion settles
elixirdrop:practiceDraft:v2:guest   -> lib/practice-draft.ts localStorage the same, for a run with
                                       no player (signed out, or the account unreadable offline).
                                       Kept beside the player's draft and never over it; removed
                                       when that run ends, is replaced, or expires with its signature
elixirdrop:practiceDraft:v2:chunk:* -> lib/practice-draft.ts localStorage immutable 20-answer
                                       chunks for the active run
elixirdrop:practiceDraft:v1         -> lib/practice-draft.ts migration-only reader for an
                                       in-flight pre-chunk journal; removed only
                                       after v2 is written
elixirdrop:installDismissed         -> lib/pwa-install.ts localStorage   Home banner dismissed
elixirdrop:installSessionCount      -> lib/pwa-install.ts localStorage   distinct browser
                                       sessions (install is suggested on the third)
elixirdrop:installSessionCounted    -> lib/pwa-install.ts sessionStorage per-session marker so
                                       one session counts once
elixirdrop:recruiter:v1             -> lib/referral.ts    localStorage   last valid invitation token,
                                       published share reference, or public Drop player tag
                                       + capture time; expires
                                       after 30 days and is consumed by a successful
                                       login-email request
elixirdrop:updates:v1               -> lib/updates.ts     localStorage   last validated API Update
                                       list for a read-only reconnect fallback
elixirdrop:elixirLogin:v1           -> lib/account.ts     sessionStorage a sign-in with Elixir in
                                       flight: { pollId, returnTo, mode, startedAt };
                                       15-minute life; cleared by redemption
elixirdrop:loginBrowser:v1          -> lib/account.ts     localStorage   this browser's own sign-in
                                       key: a random value made once; the API keeps only
                                       its hash with a sign-in this browser starts
```

(The `elixirdrop:playerTagNudge` key was retired with the PlayerTagNudge modal in
the 2026 refresh: the missing-tag prompt is now a card at the top of the Updates
scope, derived from account state, so it needs no per-device timestamp.)

The one-time release-notice overlay (and its `elixirdrop:releaseSeen` key) was retired
in the 2026 refresh. The **Updates** scope on the You page reads one API-owned stream
of immutable feature, season, and message records. Every record is one timestamped
subject and one limited-Markdown paragraph. The API projects the same history as the
indexable archive at `/updates/` and RSS 2.0 at `/feed.xml`; feed items link to stable
anchored entries in the archive. The browser retains the last validated list only as a
reconnect fallback. Feature records also carry one validated material-impact category. The
editorial notification bar lives in `AGENTS.md`: player-visible alone is not enough,
and one card represents one material player outcome rather than a commit or polish
detail.
Season posts are automatic, two a season: when the war-clock job finalizes a
season it freezes each ranked game's public #1 into a `SEASON_POSTS/SEASON#{n}`
record, then publishes the closed season's final results and the new season's
opening bell in-process, from fixed templates, under deterministic ids
(`season-{n}-final-results`, `season-{n}-opening-bell`), retrying hourly until
each lands (`docs/OPERATIONS.md`, "Seasons"). There is no weekly standings post.
Awarding any prize or broad communication remains a manual Jamie decision.
The Updates CLI and Control Room send a dedicated bearer token from the fixed host's
mode-0600 `.env` directly to the API, so routine publication requires no AWS
profile or interactive login.
Unread state is a single server-owned `lastOpenedUpdates` timestamp on the account—
account-level and deliberately not per-device, so it never needs a browser key.
Before that timestamp exists, only the newest three cards receive unread styling and
open automatically; the remaining history starts collapsed.

The `records` shape is `Records` in `apps/web/src/types.ts`; the settings shape is
`Settings` there.

Authoritative learning telemetry is server-side: accepted completions in the
card-recall modes fold per-card outcomes (derived from the validated
transcript) into a per-player CARDSTATS item. Practice transcripts additionally
carry bounded first-response milliseconds and whether recognition help was
used; the aggregate keeps assisted recognition separate and averages only
unassisted recall latency. Legacy rows fall back to their lifetime counters.
GET `/me` retains the learning summary and account deletion sweeps its
player-partition item. Learning telemetry does not affect official challenge
generation; Practice's device-local deals may use their local copy. Immutable
run history also retains the validated `answerCount` (not the raw transcript),
so Practice volume can be rebuilt without storing a second copy of a player's
guesses.

Badge ladders are server-owned on the same contract. One `PLAYER#{sub}/BADGES`
item holds the monotonic counters, per-rung `time` run counts, the distinct-mode
and distinct-card sets, distinct played-day and same-day run bookkeeping, and an ISO stamp per cleared
rung. It is written best-effort _after_ `completeRun` succeeds — never inside its
transaction — so a badge failure leaves the run recorded, and account deletion
sweeps it with the rest of the player partition. `GET /me` returns a `badges`
summary (`{ badges: BadgeState[], backfilled?: true }`), rebuilding the counters
from run history plus CARDSTATS the first time a player is read; new history
rows retain the board epoch that dealt them so a mode-skill badge cannot mix
retired, incomparable formats. Daily Drop advances once on each recorded local
calendar day in any mode, including Practice; days need not be consecutive and
multiple runs on one day count once. Guest and offline play remain outside every
badge. Legacy history has no timezone, so a rebuild uses its UTC completion date
for those rows and local days for live completions. A bag built live keeps its
local days through a rebuild (Daily Drop, Marathon), and Night Shift is never
judged from a UTC time. Counter version 6 rebuilds
that distinct-day count from history, settles the 2026-08-16 play-test ladders,
and preserves forward-only state such as Podium, Reps, Clean Sweep, and hidden
badges. Counter version 7 re-settles the August 20 prismatic targets and rebuilds
Sharp Trade's per-rung counts for its new 40-second ceiling. `backfilled`
tells the browser to show one summary instead of queueing celebrations.
Counter version 8 adds the profile-backed community set: Battle Tag backfills
from an existing optional player tag, Herald from the existing distinct-open
counter, and Recruiter advances from new post-launch attribution.
Counter version 9 adds First Drop and narrows Collector to the first rung of
every non-community game badge. Existing Collector awards remain permanent.
Counter version 10 re-settles the September 6 thresholds for Big Spender,
Trade Reader, Herald, Recruiter, and Bridge Read. Recruiter now has five active
rungs; the retired sixth stamp is omitted from the active projection. Existing
XP and its exact-once markers remain unchanged, and published badge shares keep
their frozen milestone snapshots. Newly earned rungs receive their normal XP
once when the account is next reconciled.
First Drop is a limited, earned-only community badge: it appears on owner and
public profiles for eligible players, is absent from non-earners and the public
badge guide, is excluded from the standard collection denominator, and awards
no XP.
Badge XP uses sibling `PLAYER#{sub}/XP#BADGE#{slug}#{rung}` markers; Practice's
carry is `XP#PRACTICE`; PB day caps use `XP-DAY#{yyyy-mm-dd}`; featured,
season-placement, Circuit, and per-run PB markers use their event identities.
All stay in the player partition so account deletion removes progression state
with the profile. Marker + profile increment transactions are the exact-once
boundary; no control-room or Elixir integration surface writes XP directly.
`GET /players/{playerId}` returns the same badge summary for the read-only public
profile, where only earned medallions are shown. Its identity projection also
includes the unverified Clash player tag plus CR name and clan when the shared
snapshot has them (as of that player's last Sign in with Elixir).
Public identity responses may also include `accountTags`, an allowlisted set of
server-owned labels keyed by permanent public player ID. The initial
`developer` tag renders as `DEV` beside Jamie and Tyler on owner profiles,
public profiles, and every leaderboard scope. Account tags are not badges, do
not award XP, do not affect ranking, and must never be used for authorization.
Missing or stale counters take
the same history-backed rebuild path, so another player never sees an empty wall
merely because the owner has not opened Profile since badges shipped.
`/runs/complete` returns `earnedBadges`, the rungs that run cleared, plus the
current badge summary so the in-memory Profile updates without another request.
Awarding is a pure function of the counters
(`services/api/src/badges.ts`), every XP-bearing earned rung awards exact-once XP, and no valid achievement is
ever revoked; a versioned correction may remove a retired-board result that
never met the badge's stated requirement, and a final referee exclusion removes
that ineligible run from the derived award projection. Every ranked-run referee
decision appends a player-scoped badge invalidation marker and increments an
atomic revision under `REFEREE#`. The next owner or public profile read rebuilds history-backed counters without final
excluded runs, subtracts their exact retained card outcomes, removes
run-timestamped forward-only achievements, and preserves canonical runs, XP,
learning history, and evidence. Arena Climber follows the player's real XP, so
an excluded run's XP still counts toward it. A later audited restoration invalidates the bag
again and restores the run's contributions, including archived forward-only
badge facts. The ladder table and the 28 arena XP thresholds both live in
`packages/contracts` because the browser and the Lambda cannot import each other.

Profile history has three deliberately different reads. `GET /me` keeps the
20-row recent feed used across the app; `GET /me/seasons` walks the player's
complete `RUN#` range and filters retired modes, but its **response is bounded**:
`index` lists every season the player has runs in with a game count (one row
each), while `seasons` carries the runs for a single season. `season=<id>` picks
one, `season=all` is an explicit opt-in to the whole career, and omitting it
returns the most recent season. Each index row carries `crSeasonId` — the Clash
Royale season number players recognise. Nothing stores a past season's number
(only the live war clock holds both ids, and it is overwritten each rollover),
so it is derived: Clan Wars seasons are monthly and sequential, so a season's
number is the current one offset by the months between them, and an id carrying
an explicit `-NN` suffix states its own. `crSeasonIdFor` returns undefined
rather than a guess when no clock can anchor it, and the UI omits the unresolved
internal id rather than exposing it. `placements=1` additionally returns each run's board rank, but only for
the run that actually holds the player's position for its mode — one leaderboard
read per ranked mode played, so it is opt-in and never spans `season=all`. `mode` and `status` narrow further; `status`
takes only `excluded`, the one status a run can carry (a run a person removed
from the boards). A recent-feed cap must
never be used as a season total. `GET /me/xp` is the progression read described
above: it returns daily aggregates rather than raw runs and markers.

The bound is the point: players are into the hundreds of games, and the old
read shipped every one of them to render a single month. The You page's single
**Your games** panel (which replaced the split recent-games list, Seasons
section, and season modal) loads the current season, then fetches one older
season per press of its paging control. Its three status count tiles double as
the status filter, so counts are computed in the browser over the loaded,
status-unfiltered rows; season and mode scope them.

The private profile also records `lastLoginAt` when a sign-in is successfully
redeemed. It is separate from `updatedAt` (profile/game mutation) and from run
activity, so Drop Control never presents a guess as a login time. Profiles that
predate the field show no recorded login until their next redemption.

That same successful redemption defines account registration for First Drop.
The 25 production profiles present at rollout are recognized through the
measured legacy timestamp boundary; later registrations atomically increment a
`SYSTEM#FIRST_DROP/COUNTER` item and create the profile with an internal marker
in one DynamoDB transaction. Allocation stops at 100 and never decrements on
account deletion, so a vacated place is not reissued. The marker and legacy
timestamp remain internal; only the earned badge is public.

Sign-in return destinations are an exact shared allowlist, never an arbitrary
internal or external URL. The browser and API accept each shipped game route,
`/profile?edit=player-tag`, canonical non-default You scopes, and canonical
account-owned Ladder scopes. The old tag route stays accepted so links
already sent still work; it opens Account. App routes match exact pathnames; resource
identity stays in path segments, while canonical `scope`, `mode`, `season`, and
`period` query parameters own view selection. Defaults are omitted, unknown routes
return Home, and unknown, appended, or conflicting parameters are discarded.
Protocol-relative and absolute URLs are never accepted. A player whose identity
setup is incomplete still finishes that setup before reaching the tag step.

### Sharing and recruitment

One recorded run has one permanent address:
`/share/{playerTag}/{runTag}`. The URL uses the existing deterministic `P…`
player tag and `D…` run tag, without their display-only `#`; canonical UUIDs stay
inside the API and storage layer. `POST /runs/{runId}/share` looks up the caller's
immutable history row (not the expiring active `RUN#` item), rejects Practice or
a Fair Play exclusion, and idempotently writes a frozen public snapshot. The
same URL comes back on every later action. Summary offers it immediately; the
run sheet in You → Log can publish any eligible historical run after the fact.

Each earned badge rung likewise has one permanent address:
`/share/{playerTag}/badge/{badgeSlug}/{rung}`. `rung` is one-based in the public
URL while the internal snapshot retains its zero-based index. `POST
/badges/{badgeSlug}/share` is owner-only, verifies the requested milestone
against server-owned badge counters and timestamps, and freezes the public
player/badge facts. This action appears only on the signed-in player's own
earned-badge modal, including badges revisited after the original celebration.

The signed-in player's profile has one permanent address:
`/share/{playerTag}`. Owner-only `POST /me/share` refreshes its public snapshot
with the current arena, Player XP, earned-badge count, and up to three badge
highlights. The Share action appears in the owner's You identity header and the
signed-in Home promotion only. Other players' public profiles deliberately have
no Share action or share URL; the resulting personalized landing is still
public and can be shared anywhere after its owner publishes it.

The Clan Ladder's Invite action is a copy-only detail modal with the shared
violet scope tabs. Clan Chat copy is personalized from the selected mode and
the player's current clan placement, but uses the URL-free text
`DROP . POAPKINGS . COM` because Clash Royale chat rejects URLs. Discord copy
uses Markdown plus the same permanent owner profile URL above, prepared through
`POST /me/share`, so its landing can retain 30-day Recruiter attribution. A
profile-publish failure never falls back to an unattributed generic URL. The
selected board drives the message.

Drop's retired Buttondown newsletter (to 2026-10-12) used the separate generic
`/share/{playerTag}/invite` address, and those links remain readable. `{playerTag}` is the same immutable public
`P…` Drop player tag (without its display-only `#`), never a raw UUID. The page
contains no player or clan identity and does not publish a profile; its only
personalization is the internal tag-to-owner attribution. A small alias record
containing only the pseudonymous internal player UUID lets the API resolve that
tag without scanning profiles; it stores neither email nor account subject. The landing stores the
public tag for 30-day Recruiter attribution, and a genuinely new account still
advances Recruiter exactly once at sign-in redemption.

**What gets shared.** `components/ShareLine.tsx`, `lib/share-badge.ts`, and
`lib/share-profile.ts` render their frozen preview data with the unified
`lib/share-card.ts` compositor, then upload through authenticated `PUT
/runs/{runId}/share`, `PUT /badges/{badgeSlug}/share`, or `PUT /me/share` before
calling `navigator.share({ url })`. If no native share sheet is available it
copies only that URL; when neither API exists it exposes a labeled, selectable
URL. The generated image is never attached to the share payload; no custom
picker or save-image panel remains.

**The unfurl.** CloudFront routes the clean address to Lambda. The response is a
small standalone landing page with canonical Open Graph and Twitter metadata,
the score card, a score-first challenge CTA, public profile link, and fan-content
disclaimer. `/share-assets/{playerTag}/{runTag}` and
`/share-assets/{playerTag}/badge/{badgeSlug}/{rung}` plus the profile-level
`/share-assets/{playerTag}` serve their 1200 × 630 PNGs from a dedicated private,
retained S3 bucket. `share-visual.ts` derives at most 30 chart
bars from the server-validated transcript. The browser receives only that frozen
public-safe projection. Run and badge previews use the same frame, real Clash
font, and local PNG art; both uploads are size/signature/dimension bounded. The
run projection
is retained on the durable history row at completion and backfilled from referee
evidence when an older run is first shared. The published snapshot and derived
image do not expire.

**A not-recorded run has no share control at all.** Offline, guest, and Practice
runs have no server record, so no permalink can exist. `Summary` renders nothing
(absent, not disabled — a disabled button invites a tap and then has to explain
itself) and the mint endpoint refuses independently rather than trusting the
button. Practice is excluded for a second reason too: session length and accuracy
in an endless drill are not comparable results.

**Counting opens.** Metadata and image GET/HEAD requests never count. The landing
script makes a separate `POST /share/{playerTag}/{runTag}/open` from a real browser.
A peppered HMAC scoped to that run dedupes the request without storing the raw IP
or full user-agent; the owner's session is excluded and credit stops at 25 per
run. Counter failure never blocks the page. The same landing stores the public
player/run pair as 30-day last-touch Recruiter attribution. Badge and profile
landings store their public player attribution for Recruiter but have no open
callback and never advance Herald. The generic `/share/{playerTag}/invite`
landing likewise has no Herald callback and stores only the public Drop player
tag. Signed-in Home uses the owner's permanent
profile link. Already-issued `#/s/<token>` and badge invitations remain
compatible.

**Compatibility and deletion.** Already-issued `#/r/<token>` links and their
`GET /shares/{token}` resolver remain readable, and close with a 404 when a later
Fair Play exclusion removes the run, as its page does. New run links store a
`PLAYER#{sub}` pointer to the `SHARE#RUN#{playerId}#{runId}` partition. Account
deletion follows those pointers, removes every visitor marker and snapshot, and
deletes `run-images/{playerId}/` from S3. Badge snapshots use parallel canonical,
tag-alias, and player-deletion pointers; deletion also removes
`badge-images/{playerId}/`. Profile snapshots use one canonical item plus a
public-tag alias and deletion pointer; deletion also removes
`profile-images/{playerId}.v1.png`. The generic Recruiter tag alias is also
removed with the account. A later Fair Play exclusion makes the
page and image fail closed; the next request also deletes the stored PNG.

Local card-learning signals and personal browser records remain local. Every
mode also obtains a short-lived, single-use signed run from the API. The server
owns the challenge, validates the submitted transcript, and recomputes the
score. Authenticated completions become immutable run history and leaderboard
input.

Guest play is the signed-out path. `/runs/start` and `/runs/complete` both make
the session **optional**: with no bearer token, `/runs/start` deals the same
server-signed challenge under the reserved `guest` owner sentinel (which cannot
collide with a real base64url-SHA-256 sub), marks the run `guest: true`, always
unranked, and signs the run token `guest: true`. On completion a guest run is
still scored (validate + recompute) but the integrity gate and every recording
step are skipped — no `completeRun`, XP, leaderboard, all-time best, Discord, or
learning stats — and the run row is left to TTL-expire. The guest completion
returns a distinct minimal shape `{ accepted: true, guest: true, mode, score,
season }`. A `/runs/complete` carrying a non-guest run token still requires a
session that owns the run.

Offline play is a separate, explicitly unrecorded path. When
`navigator.onLine === false` or the API boundary has classified a network error,
timeout, or 5xx response as unavailable, the browser does not make another
`/runs/start` call: it creates a tokenless `offline:{mode}:…` run from the same
pure challenge generator used by the API. `/runs/complete` is never called, no
transcript or score is queued, and reconnecting cannot promote the run. A failed
start request may establish that offline state and immediately fall back to a
local run. The summary keeps the local result visible
but does not write personal or season records, recent history, XP, badges,
leaderboard entries, learning telemetry, or the global game count. Device-local
card stats may still update as an adaptive learning cache. An official run that
started online is never downgraded: if its completion loses the API, the signed
completion remains retryable. `/runs/complete` is the one idempotent browser
POST: a lost, transient, or invalid fresh response is replayed automatically,
and the API returns the stored result after the first write wins. Once that
durable acknowledgement parses, optional browser progress/badge application can
never move the run back to the "not recorded" state; a manual retry is reserved
for failures that remain after the bounded automatic recovery.

Every completion failure that survives bounded automatic recovery submits an
identity-free report to `POST /run-reports`. The API authenticates the signed
run or its signed-in owner, derives the same player-visible `#D…` reference,
and idempotently stores one report under `RUN_REPORTS/REPORT#{runId}` for 180
days. It records mode, API failure code/status (including client transport
status `0`), web build, online/visibility and browser-versus-installed state,
run age/existence/state, and optional player context. It never stores account
identity, email, either token, raw IP, raw user-agent, or transcript.

Reports are data, not a queue (2026-11-02). Each accepted report also writes
one `run-report.received` line to `/elixir-drop/api`, carrying only
`kind` (the failure code), `httpStatus`, `build`, `mode` and `first` (whether
this is the run's first report rather than a repeat or a context update). It
never carries a run id or `#D…` reference, account, tag, name or the player's
context. The Drop dashboard counts those lines; nobody triages the stored
reports, and they carry no status. Reports from before the change keep the
status they had.

A terminal rejection (`400`, `403`, `404`, `409`, `410`, or an invalid run
token) leaves the local result visible; its blocking notice shows automatic
delivery state and offers a 1,000-character context field with explicit
guidance not to include personal information. Retryable network/5xx failures
stay on the existing completion-retry path and report silently. If their first
report cannot cross the same outage, the Retry recording action replays it
alongside completion so the diagnostic can arrive when connectivity returns.
Report delivery never hides the original result or changes completion behavior.

The service worker atomically caches the document and every lazy game chunk by
build ID, while card art lives in a catalog-versioned cache. Document navigation
is bounded network-first: a responsive connection gets the current document,
while a three-second stall falls back to the last atomically complete shell.
Every production visit fills the base-art pack in small serialized batches. Enabling
Evolution and Hero forms also warms the available alternate images. A missing
form falls back to the base illustration.
App Info shows its progress and the current device/server Practice recovery
cursor. For developer-tagged accounts it also shows a
read-only Practice Recovery diagnostic: device learning totals, saved learning
totals, their difference, and a copyable owner-bound code. The tag controls
discovery only; it grants no recovery authority, and the separately secured
operator tool still validates the retained run and owner before any repair.
Live API configuration, account data, and
leaderboards are never cached. While disconnected, the primary navigation is
unchanged — Play ·
Ladder · You never rename themselves. The player stays on the real page they
asked for, which names the cause with a header chip and renders absent server
data quietly (personal bests and ranks as `—`, the arena bar greyed, the Boards
scope reading "Boards need a connection") instead of a takeover. Reconnecting
refills the live data. The bundle-native Offline destination and the offline
nav-swap were retired in the 2026 refresh.
The API-outage state uses the same navigation and persistence rules without an
error/retry banner. A low-frequency health probe runs when the app regains focus,
becomes visible, restores browser transport, or reaches a 30-second interval;
the first successful response restores connected navigation and account hydration.

Anti-cheat treats automatic checks as triage, not truth. Signed challenge and
transcript consistency produce a deterministic candidate score; timing limits,
terminal-state expectations, score floors, completion-rate ceilings, and other
product assumptions produce machine-readable review signals. Current clients
also provide verified display-to-input observations, allowing the gate to
detect sustained subhuman response patterns without counting forced reveal or
card-transition time. A strict new season or all-time number one is recorded
as a review signal (`new_season_leader_pending_review`,
`new_all_time_leader_pending_review`) even when no anomaly fired; an exact
performance tie is not a new leader. A signal derived
from a mode's own **difficulty curve** — Rain's minimum-time floor, the sum of
the spawn gaps a score of N cannot have skipped — is review-only on _both_ paths
and never rejects, not even the strict guest one: a difficulty model is the
assumption most likely to be wrong about an exceptional player.

Every run ranks on finishing and wears no seal (Jamie, 2026-11-02: "Drop
retires the Awaiting hold and the Cleared seal; every run ranks on finishing
with no seal, and only a hand investigation can remove a run from the
boards"). Completion records every signal in the evidence (`integrityOutcome`,
`reviewSignals`), writes no referee decision, and returns no review flag. A
person may investigate a run with the referee scripts and, if it is really
wrong, remove it with an audited `review`/`hidden` decision; a later `visible`
decision restores it at its correct rank. Only a removed run leaves the board,
and only its owner sees that it was removed and the explanation; the decision
category and private rationale stay private. No board row carries a review
status, and nothing withholds a run, `seasonPodiumFinishers` included.
`isExcludedFromBoards` in `services/api/src/referee-status.ts` is the one
classifier the owner's history, the public boards, badges, shares and season
awards read, and its hidden branch fails closed. Older records stay in the
table and are ignored: an automatic integrity-gate hold
(`decidedBy: "integrity-gate"`) and a reopened queue hold
(`queueState: "pending"`) were never a person's final call.
The public Fair Play page defines prohibited
automation, allowed settings/accessibility tools, review, and re-review through
`drop@poapkings.com`. A dispute should include the player-visible `#D…` run tag.
Only incomplete or contradictory input from which no comparable score
can be derived returns `400`; that attempt is still retained as referee evidence
under the canonical server-issued run UUID and is not labeled fake. The client
shows only its deterministic `#D…` Drop run tag. A scored run uses that tag to
join its owner history to the UUID-keyed evidence and any referee decision. The referee tools accept either form and fail closed if a short
tag is ever ambiguous. An unscored attempt has no
history row or review-status badge because no ranked result exists. Practice is
unranked and unscored; its validated online run feeds learning stats and Player
XP without entering referee or leaderboard surfaces. Guest runs use
strict scoring but skip the integrity/referee path because they are never
recorded. Completion and the public read endpoints are also IP rate-limited
(guests included, since the per-IP
`run-start`/`run-complete` limits run before any auth branch; `/runs/complete`
at 300/hour; the shared
`reads` scope over `/leaderboards`, `/stats`, and `/seasons` at 1200/hour;
`share-mint` at 60/hour and `share-open` at 600/hour).

Authenticated public identity comes from the person's Elixir account
(2026-11-14). Drop's own Player Card, its generated names (`POST
/me/name-options`, the name token, the model call) and the player picker are
gone:

- The name is the Clash Royale game name of the account's **primary** player,
  never an alt's, whether or not Elixir has verified that player; only a
  verified player carries the mark. The picture
  is the profile image the person set in Elixir: a card id, drawn from Drop's
  own committed art with Drop's CSS crop, never altered. Both are read from
  `GET /api/v1/me` at each Sign in with Elixir and stored on the profile
  (`publicName`, `favoriteCardId`, `identityFromElixirAt`); the first such
  sign-in keeps the made-up name and card once in `legacyIdentity`.
  `services/api/src/elixir-identity.ts` is the one place that knows `/me`'s
  shape.
- An account with no primary player, or whose player's name tidies to
  nothing, shows "Elixir Player"; one
  with no picture shows the Drop app icon. Neither blocks play: `/runs/start`
  needs only a profile.
- `PATCH /me` refuses `publicName`, `favoriteCardId` and `nameToken` (400
  `identity_from_elixir`) and `playerTag` (400 `player_from_elixir`); it
  takes only `lastOpenedUpdates`. The You header's "Edit on Elixir" opens
  `https://elixir.poapkings.com/settings/profile`. Names are
  tidied when stored (control and direction characters out, whitespace
  collapsed, 32 characters) and escaped at every output.
- A published share keeps the name and picture it was frozen with; a profile
  share refreshed later takes the current ones.
- A session slides forward (`POST /auth/refresh`, a fresh 28 days at each
  app load) only for a profile with `identityFromElixirAt`. A profile last
  signed in before identity came from Elixir gets its own session back,
  same token and same expiry, so the made-up name, picture and typed tag it
  still shows last no longer than that session. The web app ends a session
  that has 24 hours or less left (the life of a Practice run) at load, as an
  ordinary sign-out, so no game is cut off mid-run; the player is a guest
  with local play intact and signs in with Elixir again from the GUEST chip,
  You or a game's sign-in prompt, which brings the real identity.
- A signed-in player's Clash Royale player is the primary player on their
  Elixir account, or none (2026-11-14). Only a tag Elixir verified carries
  the mark. A signed-in player with no primary player has no tag and is
  pointed to `https://elixir.poapkings.com/settings/players` to add one; an
  unverified one is pointed to the same page to verify it. Account's
  "Refresh from Elixir" starts Sign in with Elixir from the signed-in state
  (link mode, the same account) and returns to Account with what Elixir has
  now. The
  primary player's CR name and clan come from the same sign-in read (`GET
/api/v1/me`) and are stored by tag when the person signs in; the next Sign in with Elixir brings them
  up to date, and Drop reads them at no other time (2026-11-13). A tag with no
  stored name says "sign in with Elixir again to show its name and clan"; the
  clan board asks the same, and nothing polls. Years Played, experience,
  arena, trophies, wins, card levels and the card collection are not shown.
  Drop's own arena (per-player, from Player XP) is native and
  unrelated to CR arenas.
- A signed-in player without a player tag is prompted at most once every seven
  days on that device. The reminder never appears during active play, does not
  stack over a release notice, and opens the Account scope's Elixir block.
- Every game uses the complete canonical card catalog; ranked runs place on the
  seasonal leaderboard while Practice is unranked. The attached collection
  remains loaded and stored, but is not used for challenge generation and is not
  rendered. Historical unranked runs remain readable for compatibility.

---

## 7. Analytics

Tinylytics property:

- Site ID: `JjqvUeyEnrPM1f_iXrbU`
- Integer ID: `3445`

Analytics are best-effort and must never block gameplay.

The Tinylytics embed owns the initial document hit and browser interaction
events. Because Drop retains hash routing and Tinylytics' SPA observer does not
see those transitions, `apps/web/src/lib/analytics-loader.ts` sends a
browser collector hit for each distinct credential-free virtual route. Query
parameters are stripped, public player IDs collapse to `/players/profile`, and
the one-time-token `#/auth` route is never loaded or reported.

Every event is sent by the browser (`apps/web/src/lib/analytics.ts`). The API
holds no Tinylytics credential and publishes nothing; it only returns what the
browser cannot know itself. Each logical occurrence is reported once:

- `game.started`, `game.replayed`, `game.shared`, `badge.shared`,
  `profile.shared`, `home.shared`, every `install.*` event, and deliberate
  `easter_egg.screensaver_opened`.
- `game.completed` once the API has scored a guest run or acknowledged a
  signed-in run as recorded. A completion that fails and is retried reports
  only the attempt that succeeds.
- `game.personal_best` for a guest run when it beats this device's local best,
  and for a signed-in run when the completion response carries
  `personalBest: true` (the conditional all-time projection improved).

Names are `category.action`, with at most one low-cardinality value (game mode
or browser/install family). Player ids, emails, public names, tags, scores, run
ids, seasons, transcripts, session tokens, and referee data never cross this
boundary.

Tinylytics is the only analytics sink; there is no local mirror of these events.
A `community.*` category and an `elixirdrop:funnel` counter set existed for an
early in-app recruitment CTA. That concept was retired and removed in full — do
not reintroduce either without the surface that justifies them.

---

## 8. Design And Assets

Elixir Drop vendors its own visual layer:

- `apps/web/src/styles.css` contains the local tokens and components.
- `apps/web/public/assets/` contains only shipped visual assets: the four app
  icon sizes used by HTML/the web manifest (`icon/`), 192/384px badge art
  (`badges/`), 192/384px mode emblems (`modes/`), the public game's two active
  512px empty states plus Control Room's 256px empty-runs art (`empty/`), share
  furniture (`share/`), the wired Regular display font, OG art, and the elixir
  pip. `tests/unit/public-assets.test.ts` keeps the source-driven badge/mode
  inventories and the static asset directories aligned.
- Card art is mirrored same-origin under `apps/web/public/cards/` (refresh
  always runs with `MIRROR_IMAGES=true`). The "Elixir Rain" screensaver
  Easter egg (see GAMES.md) draws this art as WebGL textures via pixi.js;
  activation lives in `apps/web/src/lib/screensaver.ts`, the overlay in
  `apps/web/src/components/Screensaver.tsx`.
- Player avatars use the canonical card art through a circular CSS crop. Default
  focal coordinates and rare per-card adjustments live in
  `apps/web/src/data/avatar-crops.ts`; no derivative avatar images are shipped.
- In development, `#/avatar-audit` renders all canonical cards at the real
  header, leaderboard, and profile sizes for crop review. The route is excluded
  from production builds.
- `docs/clash-royale-screenshots/` contains local visual references for card
  frames, elixir badges, and rarity-colored text treatment.
- `docs/card-rendering.md` documents the current card-rendering findings and the
  shared helper surface: `apps/web/src/components/CardChrome.tsx`,
  `apps/web/src/lib/card-rendering.ts`, and the `cr-*` CSS classes.

Card rendering rules:

- Do not render fake card levels. Elixir Drop has card facts, not player-owned
  level data.
- Use rarity color where Clash Royale uses level/color treatment: common blue,
  rare orange, epic purple/pink, legendary teal/mint, champion gold.
- Prefer the shared `CardArt`, `CardName`, and `ElixirCostBadge` helpers for new
  or changed card surfaces.

Keep the footer Supercell disclaimer. This is an unofficial, non-commercial fan
project and is not endorsed by Supercell.

---

## 9. QA And Deployment

**`CONTRIBUTING.md` → "The quality gate" is the canonical description** of what
each change-specific local command runs and where CI runs it. In short:
`validate-main.yml` provides the cancelable per-push gate,
`deploy.yml` promotes only a successful exact head, and `verify.yml` supplies
the pull-request gate and the exhaustive manual/daily matrix. The static build is uploaded
from `apps/web/dist/` to private S3 only after its required gate and API boundary
pass, then CloudFront is invalidated and smoked.

Playwright browser/device projects are declared in
`apps/web/playwright.config.ts` — `chromium`, `firefox`, `webkit`, and `iphone-14`,
exactly the four the `verify` gate runs. Do not add a project the gate does not
run; an unexercised project is a false sense of coverage.

The main deployment gate runs all Chromium tests in two shards. Tests tagged
`@deploy` also run in Firefox, desktop WebKit, and iPhone WebKit; those tags are
reserved for critical journeys, engine regressions, offline behavior, and
recording/deployment boundaries. The daily `Verify` workflow runs every test in
all four projects.

The e2e suite is split by concern under `apps/web/tests/e2e/`, with shared API
stubs and helpers in `fixtures.ts`:

| Spec                                                                                                                | Covers                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a11y.spec.ts`                                                                                                      | Axe checks on every public hash route (including every game and a shared run) and every standalone page                                                                                                               |
| `app-shell.spec.ts`                                                                                                 | Stale-build reload, API-outage offline transition and automatic recovery                                                                                                                                              |
| `auth.spec.ts`                                                                                                      | Guest play and the save nudge, sign-in return path, favorite-card/name onboarding, saved-login retention during an outage                                                                                             |
| `offline.spec.ts`                                                                                                   | Transport-offline and API-only outage behavior, all-mode local play, unsaved persistence boundaries, cached game chunks                                                                                               |
| `run-lifecycle.spec.ts`                                                                                             | Signed-run fallback, malformed-challenge rejection, official completion retry, permanent rejection                                                                                                                    |
| `gameplay-surge.spec.ts` · `gameplay-practice.spec.ts` · `gameplay-higher-lower.spec.ts` · `gameplay-modes.spec.ts` | Per-mode mechanics, card-art fallback, Rain's every-10 flash, Trade hints, low-chrome active play, the one-frame summary and its chart, the share function and what a shared link opens                               |
| `home.spec.ts`                                                                                                      | The hero carousel, fixed-height desktop shell, fixed mobile-width center and shared game order, full-strength persistent wallpaper behind the shell, install suggestion timing, the Tinylytics hash-page/event bridge |
| `leaderboards.spec.ts` · `profile.spec.ts`                                                                          | Board scoping including clans, public player pages, XP, settings persistence, CR tag states, and the API-backed Markdown Updates feed                                                                                 |
| `meta-pages.spec.ts` · `screensaver.spec.ts` · `viewport-fit.spec.ts`                                               | Static pages, the screensaver doors, keypad/control fit with no horizontal overflow, mouse/keyboard ranked access and home-row input                                                                                  |

---

## 10. Operations And Architecture

This Mac owns the allowlisted CR API token for the manual card refresher:

- Keep the root `.env` local and mode `0600`; it holds the host-only CR token and
  deployment/runtime secrets. Bootstrap strips retired bridge credentials and
  queue names when it regenerates the file.
- Run `apps/web/scripts/refresh-cards.mjs` manually after known Supercell updates
  or on a conservative cron.
- Runtime profile and clock refresh retries end in the refresh dead-letter queue.
  The separately retained result queue exists only for manual season repair.
- Failure reports are queried only through the assumed
  `elixir-drop-run-reports` role, whose DynamoDB access is confined to the
  identity-free `RUN_REPORTS` partition. It can only `Query`; run-report
  triage and its status writes were retired on 2026-11-02.
- `drop@poapkings.com` is Jamie's ordinary mail, with no scheduled triage; a
  session reads it through the read-only JMAP intake script only when Jamie
  hands it a message. The script excludes historical
  delivery-canary messages and cannot send, move, delete, or mark mail read.
- CloudFront request health is read through `scripts/web-activity.mjs` under
  the read-only `cloud-auditor` role. The 24-month (731-day) JSON log excludes IP, forwarded
  address, user-agent, referrer, cookie, query string, raw path, and request ID; its
  viewer-request field is one bounded operational class. The script returns aggregate
  volume, statuses, bytes, cache outcomes, timing, and grouped edge errors only. It is
  not visitor, player, acquisition, or retention evidence.

The implemented API, refresh worker, and deployment model are documented in their
workspace READMEs.

---

## 11. Referee Evidence And Retention

Drop durably persists **referee-grade evidence** so the daily run analysis can
check runs statistically and a person can investigate a flagged run by hand
(`docs/FAIR-PLAY.md`, `docs/OPERATIONS.md`) against exact server-side facts and
make a reversible run-visibility decision. The person owns the judgment; Drop
stores the audited decision overlay and reconciles it into public leaderboards.

**What is captured.** On `/runs/complete`, best-effort (never failing or rolling
back a recorded run), one evidence item is written for:

- a **recorded ranked** run, with or without automatic review signals, and
- an **unscored signed-in** attempt for which the current scorer could not
  derive a comparable candidate score.

Practice (`ranked:false`) and guest runs write **no** evidence.

**Where it lives.** `PLAYER#{sub}/EVIDENCE#{completedAt}#{runId}` in the main
table, co-located with the player's partition so account deletion
(`DELETE /me`) sweeps it for free. Each item carries: `runId`, `mode`,
`seasonId`, `runType` (`ranked`/`unscored`; legacy `rejected` remains readable), `integrityOutcome` (`accepted`, an
automatic-review reason, or an unscored reason), optional machine-readable
`reviewSignals`, server-recomputed candidate `score` (+ the mode's ordered
`tiebreaks`; evidence written before 2026-07-25 carries a flat `tiebreakMs`),
the coarse timing summary (`inferred-v1`, `observed-v2`, or an invalid-sidecar
marker), the full
signed `challenge`, the full raw `transcript`, `startedAt`/`completedAt`/
`wallElapsedMs`, a `scoringVersion` (`{ web: build sha, rules: SCORING_RULES_VERSION }`),
the normalized unverified `playerTag`, a `schemaVersion`, and an `expiresAt` TTL
(default **180 days** — active season plus the human review window). It contains
**no email**; the pseudonymous `playerId` is what the read scripts emit.

**Retention.** Evidence past its TTL returns `insufficient_evidence` for old
all-time entries (the referee rubric handles this); lengthen the TTL
(`EVIDENCE_TTL_SECONDS`) for deeper all-time review.

**Daily run analysis.** The `elixir-drop-prod-run-analysis` Lambda
(`services/api/src/run-analysis-job.ts`, rules in the pure `run-analysis.ts`)
runs once a day at 11:15 UTC from EventBridge Scheduler. Its role may only Scan
the base table, projected to an IAM attribute allowlist (`pk`, `sk`, `runId`,
`mode`, `seasonId`, `runType`, `reviewSignals`, `timing`, `score`,
`completedAt`, `boardEpoch`, `correlation`, `transcript`). That allowlist leaves
out email, names, CR tags and the owning `sub`. The Lambda holds no secret,
queue or hub credential. It joins `EVIDENCE#` items to their `RUN#` history rows
for the board epoch. It logs per-mode, per-epoch distributions and the
current-board runs far outside them to `/elixir-drop/run-analysis`, by `#D…`
tag only. It writes nothing. Rules and line shapes: `docs/FAIR-PLAY.md`, "Run
analysis".

**What a player sees.** Every run ranks on finishing and no run wears a seal.
The one status is `excluded`: a run a person removed from the boards after a
hand investigation, shown only to its owner in their run log, with a concise
explanation and the dispute link. `referee-status.ts` is the single classifier
the public board and the owner's run log both read, so the two cannot disagree
about one run, and its hidden branch fails closed. The superseded seal design is
in `docs/referee-visibility.md`.

### Connection correlation without storing IPs

The referee must be able to show that _"games from different players share one
source"_ **without Drop storing the actual IP or user-agent**.

- On start **and** complete, Drop reads `sourceIp` / `user-agent`, immediately
  derives peppered HMAC hashes, and **discards the raw values** — they are never
  written anywhere. Capturing both start and complete lets the referee treat a
  start/complete mismatch as its own signal.
- `correlation` holds: `ipHash` (`HMAC-SHA256(TELEMETRY_PEPPER, normalizedIp)`,
  same-address correlation), `ipSubnetHash` (HMAC of the /24 IPv4 or /64 IPv6
  prefix, same-network correlation), `uaHash` (exact-client), and a coarse
  `uaFamily` (e.g. `Chrome/macOS`). Same source ⇒ same hash; the hash is **not
  reversible** to an IP without the pepper.
- **`TELEMETRY_PEPPER`** is a required server secret, guarded like
  `SESSION_SECRET`: the functions only (the `elixir-drop-runtime` secret,
  `infra/README.md` "Runtime secret"), **never** in the read scripts, the
  referee role, CI, or the browser. A stable pepper enables long-window
  correlation (default); rotating it strengthens privacy but shortens the
  correlation window. Anyone holding the pepper _and_ table read could brute the
  ~2³² IPv4 space, which is exactly why the pepper is Lambda-only and the
  referee only ever sees opaque tokens.

### Referee surface

A hand investigation reads a flagged run with `scripts/referee-run.mjs` and the
player's pseudonymous history with `referee-player.mjs`, and records a removal
or restore with `referee-decide.mjs`; `referee-ranked-access.mjs` is the
separate Jamie-approved player overlay, and `referee-players.mjs` feeds the
Control Room directory. These, over `_referee-lib.mjs`, are the only sanctioned
referee read and decision path (`scripts/README.md`). None of them reads a
leaderboard. They run under the bounded
`RefereeReadRole` (physical name retained for compatibility). Its keyed reads
reach only the game table's `PLAYER#` and `REFEREE#` items, its `Scan` only the
base table, and it has no index access; it writes only `REFEREE#` decision
partitions; it cannot edit runs,
scores, evidence, players, XP, or leaderboard rows and has no secret access. A sparse
`GSI2` (`GSI2PK="TAGGED"`, `GSI2SK="{normalizedPlayerTag}#{playerId}"` on tagged
PROFILE items) indexes tags saved through the current API; since `referee-tags`
retired on 2026-11-02 the referee role is not granted it, and since the
routine-review reads retired on 2026-11-03 it is not granted the GSI1 leaderboard
index either. `runId` on the all-time item
resolves an all-time board entry to its earning run. The scripts sanitize on the
way out (pseudonymous `playerId`, opaque hashes, normalized tag — never `sub`,
email, a raw IP, or the pepper) and **fail closed** on missing or incomplete
evidence. Each current decision records disposition, `visible`/`hidden`, a
private reason, evidence digest, and timestamp, with immutable decision history.
Season and all-time reads omit only excluded runs; if an excluded run was a
player's best, the board uses that player's next-best rankable run. Approval
restores an excluded run at its correct rank. A referee hide is owner-visible as
excluded and appears on no board; a referee-visible decision changes nothing a
player sees. No public endpoint returns an excluded run or any private
rationale.

The private **Drop Control Room** is a separate Preact app in `apps/admin`,
served by the loopback-only `services/admin` process on the managed host and
published only through Tailscale Serve. Its middle column is a persistent
searchable player directory (including email, Drop/Clash tags, and clan); the
wide player workspace exposes filterable run history, profile/CR details,
badges, ranked access, and deep run evidence. Run filters cover mode, review
state, completion date, native result, active time, season/tag/UUID, and sort
order. Operators can select individual ranked runs or all ranked runs in the
current filter and apply one reviewed, excluded, or insufficient-evidence
decision to the selection. There is no review queue: the Review Queue cohort
and the reopen action were retired with the Awaiting hold on 2026-11-02. A second explicit confirmation is
required; the service then invokes the sanctioned decision command once per run
so every result keeps its own immutable audit event. Batches are bounded to 200,
and a partial failure returns the failed run IDs for selection and retry rather
than claiming the whole batch succeeded. Practice is not selectable because it
does not retain referee evidence. A run drill-down renders the exact retained
transcript as client submission JSON plus the complete sanitized evidence
envelope. The verified run token, authorization, raw IP, and raw user-agent are
intentionally never retained.

Referee reads and decisions remain adapters over the sanctioned
`scripts/referee-*.mjs` and the pseudonymous `RefereeReadRole`. Account support is
a distinct child-process path in `services/admin/scripts/control-*.mjs`, run
under `DropControlRole`: it can project only account/profile and CR snapshot
fields, and edits no identity: the name, picture and `playerTag` come from
Elixir since 2026-11-14, so a correction is made on Elixir, and the role holds
no write grant. Its earlier
corrections stay readable as immutable
`CONTROL#PLAYER#{playerId}/CHANGE#...` audit items. Email is visible but is the
authentication key and therefore read-only; the role cannot read sign-in links, Elixir identity
pointers, poll sessions, run/evidence bodies, or secrets, and cannot edit email, runs,
scores, evidence, XP, or delete data. Production requires the exact
`Tailscale-User-Login`; every write additionally requires same-origin and CSRF
proof. The public web deployment contains none of this admin bundle.

Both subjects have deterministic read-aloud lookup aids: run UUIDs render as
`#D` plus ten Crockford Base32 characters and player UUIDs as `#P` plus ten.
These tags are identifiers, not authenticators; canonical UUID lookup fails
closed if a short tag is ever ambiguous. Player history displays the run tag
for every recorded game, regardless of review state.

A separately approved player-level item at
`REFEREE#PLAYER#{playerId}/CURRENT` can set ranked access to `restricted` or
`allowed`. `/runs/start` checks it for signed-in ranked modes; Practice remains
available. `referee-ranked-access.mjs` requires explicit Jamie approval and
writes immutable decision history under the same partition. This overlay never
edits or deletes the profile, history, scores, or evidence and is not implied by
any run-level decision.

---

_Unofficial fan project. Card data, names, and artwork © Supercell, used under
Supercell's Fan Content Policy. Not endorsed by Supercell._

## Elixir integration API

Drop is a Sign in with Elixir client and nothing more (Jamie, 2026-11-13:
"The only thing that I have a strong opinion on is that Elixir Drop uses
Elixir authentication"). It reaches `/oauth/authorize`, `/oauth/token`,
`/oauth/userinfo` (scope `account:email`: the account id and address) and
`GET /api/v1/me` (scope `cr:read`: the person's own players, with each one's
name and clan). The recorded-profile read `GET /api/v1/players/{tag}` and the
game policy clock `GET /api/v1/game/clock` were retired on 2026-11-13; Drop
holds no integration key. **Completed games reach Elixir through SQS** (2026-11-18). The HTTP connection is for sign-in: profile
refresh requests and adding a player to an Elixir account were removed, and
the only non-GET Drop sends Elixir is the OAuth token request
(`services/api/tests/no-elixir-writes.test.ts`). Automatic collection enrollment was retired on 2026-10-02;
saved tags do not start an ongoing Elixir recording. The canonical contract and setup
are in `../elixir-mcp/apps/site/src/docs/integrations.md` and
`../elixir-mcp/packages/contracts/integration-api.openapi.json`. Do not copy them.

`ELIXIR_MCP_BASE_URL` stays the issuer; `ELIXIR_OAUTH_CLIENT_SECRET` is the
runtime secret's only Elixir name. No refresh job reads a profile: a
`player-profile` job left on the queue from before 2026-11-13 is acknowledged
and dropped. The collection sync script and collection configuration are
retired.

A player tag is the Elixir account's primary player, and is verified only
**when Elixir has proven it** (below). One event per completed, linked game carries the stable game ID, verified tag, Elixir account ID, start and finish, mode, score, answer count and up to five card highlights. Drop stores the event in the same transaction as the game. The minute worker sends it to `elixir-drop-games` and removes the pending item after SQS acknowledges it. Elixir verifies ownership and deduplicates by game ID. Guests, offline hands and historical repairs produce no events.

### Sign in with Elixir (2026-09-12; the only sign-in since 2026-10-12)

A Drop account is an Elixir account (Jamie, 2026-10-12): Sign in with Elixir
is the only way into one, and guests still play every game without one. The
email-code route (`POST /auth/request`) and the code branch of
`/auth/redeem` were removed; `/auth/request` now answers 404, and
`/auth/redeem` accepts only a link the Elixir callback minted
(`source: "elixir"`). Sessions issued before stay valid. Drop's scores, XP,
badges and rules stay Drop's; only identity moved. Drop sends no mail and
keeps no mailing list: Elixir's one list is the channel out to players, a
player joins or leaves it in their Elixir account, and deleting a Drop account
touches no list (Drop's Buttondown newsletter and SES sender retired the same
day). Drop is an OAuth client at Elixir's door (`ELIXIR_OAUTH_CLIENT_ID`,
registered by `infra/scripts/register-elixir-client.mjs`; empty disables the
button). `ELIXIR_OAUTH_CLIENT_SECRET` (in the `elixir-drop-runtime` secret) is
sent as `client_secret` on the
token request. The grant is `cr:read account:email` (narrowed from
`cr:read recordings:write account:email` on 2026-11-12) for Elixir's
JSON API (`resource` `/api/v1`, 2026-09-25: Drop is a program, not an agent,
so it reads the JSON API, never MCP). `account:email` is offered only to the
Elixir family's own apps (every redirect on a family origin), and `GET
/oauth/userinfo` answers the email Elixir already proved with its code, with
the account id as `sub`.

Which Drop account an Elixir account opens: the item `ELIXIR#{accountId}` /
`DROP` (`dropSub`, `linkedAt`) names it, mirrored by the profile's internal
`elixirAccountId`. Resolution is that pointer first; else the profile at
`sub = sha256(email)` of the proven email, and the pointer is written; else a
new profile at that `sub`, whose pointer is written at redemption, once the
profile exists. Pointer and `elixirAccountId` are written together in one
conditional transaction (`bindElixirAccount`): the pointer only if absent or
already naming this account, the profile only if it exists and is unbound or
bound to the same Elixir account. A profile is never re-keyed or merged, and
one Elixir account opens one Drop account. A pointer whose profile is gone is
conditionally deleted and never followed, so it cannot revive or hijack an
account. A profile bound to another Elixir account still opens to its own
proven address, but that sign-in does not touch its connection. Account
deletion removes the pointer. The pointers for the 25 accounts that predate
this were written by `npm run backfill:elixir-identity -w @elixir-drop/api`
(`services/api/README.md`).

Flow: `POST /auth/elixir/start` (optional session bearer) stores
`ELIXIR_LOGIN#{state}` (PKCE verifier, return path, poll id, `linkSub`; ten
minutes, single use) and answers the Elixir URL; the browser leaves for consent
(a two-step form, the code typed on the page). `GET /auth/elixir/callback`
exchanges the code, reads `GET /api/v1/me` (which must name a **person**
principal, and lists the account's players), reads userinfo, writes the
connection and pointer (a Drop-saved tag that is not on the Elixir account
stays as it is, unverified; it is never added to Elixir, 2026-11-12), mints a **proven sign-in link** (`MAGIC#` with
`source: "elixir"` and the resolved `sub`) and 303s to `/#/auth?token=…&via=elixir`,
which redeems on arrival. The `/auth/poll` handoff covers a sign-in that
finished in another tab of the browser that started it: the start records the
hash of that browser's own key, the redemption hands the session to the poll id
only when the finishing browser presents the same key, and the poll gives it
out once, to that browser. A sign-in that finishes in a different browser signs
that browser in and hands nothing over; the waiting tab is told to start again
(2026-12-24). A browser that started
the flow while signed in is **linking**: the outcome attaches to that account
whatever email Elixir names, and the proven link is minted for that account.
Linking refuses an Elixir account already bound to another Drop account
(`elixir_account_in_use`) and a Drop account already bound to another Elixir
account (`elixir_account_mismatch`). A signed-out start carries the browser's
Recruiter attribution in `ELIXIR_LOGIN#`; it rides on the proven link only
when the sign-in creates the account, and the browser forgets it only once a
sign-in completes, so a cancelled trip to Elixir keeps it for the retry. A
brand-new account's connection waits in `ELIXIR_PENDING#{sub}`, for as long as
the proven link that will apply it, until redemption creates the profile.
Redemption binds it before spending the link and removes it only once the
binding is decided, and only the item it read (each write carries a
`pendingId`, so a newer callback's replacement survives for its own
redemption); a failed write fails the redemption, and the retry finds both the
link and the pending connection. No Elixir token is stored; the pair
is dropped when the callback ends.

Profile: `elixir: { accountId, linkedAt, checkedAt, playerTag?, playerName?,
verified, verifiedAt?, candidates[] }` plus a denormalized
`elixirVerified` for the boards' sparse projection. Candidates are the
account's primary and alts only (never friends or watched players). The
primary player becomes `playerTag` at each sign-in, whatever was stored
before; with no primary the tag is cleared, and an alt never becomes the tag.
The clear rides in the same identity write as the name and picture
(`applyElixirIdentity`'s `clearPlayerTag`, at the callback and at a new
account's redemption), so the first one keeps the cleared value in
`legacyIdentity` beside them. There is no picker
(2026-11-14; `POST /me/elixir/select` answers 404). `PATCH /me` refuses any
`playerTag` (400 `player_from_elixir`). There is no disconnect: `DELETE
/me/elixir` was removed on 2026-11-14 and answers 404. The Control Room
edits no tag.

The mark is the `verified` account tag (`accountTagsFor`), rendered as Elixir's
green check on the owner profile, public profile, and every leaderboard scope,
and like every account tag it authorizes nothing. Verification is Elixir's
fact, re-read only at an Elixir sign-in ("Refresh from Elixir"); the profile
shows `checkedAt`. Elixir's one-verified-claim-per-tag rule is what keeps the
mark meaningful across Drop accounts. The clock is policy-based, with
season/day boundaries at 10:00 UTC computed by Drop; it is not a clan observation. Finalization
still precedes caching a new season, and existing run assignments do not change.
Manual host-only card refresh continues to use Supercell directly.
