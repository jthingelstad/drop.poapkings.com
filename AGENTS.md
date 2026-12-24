# AGENTS.md — Elixir Drop

Canonical entry point for any agent working this repository, and the working guide
itself: golden rules, architecture, and product decisions. Read this, then the doc
it points you to for your task. Operating the live game (health, cards, seasons,
Fair Play, player Updates, player reports) is `docs/OPERATIONS.md`.

Maintainer sessions on Jamie's machine follow `../AGENTS.md` for sessions
and worktrees.

`CLAUDE.md` is a symlink to this file — Claude Code and Codex read the same
instructions. Do not fork them.

## What Drop is

Elixir Drop is a public web **game** for learning Clash Royale elixir costs, run by
the POAP KINGS. A Preact SPA deploys through **CloudFront** from private S3 at
`drop.poapkings.com`; a **TypeScript Lambda Web Function** + one **DynamoDB** table back the
player API. Card data is the committed snapshot, refreshed by one host-only
script; **Elixir** signs people in and receives verified players' finished
games, and nothing else (the fixed-IP CR API bridge was retired 2026-09-06 —
see golden rules 2 and 3).

## Doc map — the canonical one (read for your task)

Every other doc points back here instead of keeping its own copy of this list.

| Doc                                                           | What it owns                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **`SPEC.md`**                                                 | Current implementation spec: workspaces, data flow, storage inventory, analytics, deployment, referee evidence.           |
| **`GAMES.md`**                                                | Canonical games catalog (shipped / retired / backlog modes) and mechanic-level decisions.                                 |
| **`CONTRIBUTING.md`**                                         | Local development, **the `npm run verify` quality gate** (canonical), and repo conventions.                               |
| **`README.md`**                                               | Public overview + local-development entry point.                                                                          |
| **`docs/card-rendering.md`**                                  | Clash-style card rendering reference.                                                                                     |
| **`docs/beta-readiness.md`**                                  | Pre-invite rollout checklist: automated gate vs. real-user checks.                                                        |
| **`docs/referee-visibility.md`**                              | Superseded design note: the reasoning behind the referee seal, retired 2026-11-02. Read `SPEC.md` §11 for what holds now. |
| **`docs/desktop-keyboard.md`**                                | Implemented desktop keyboard, pointer, layout, and ranked-play policy.                                                    |
| **`infra/README.md`**                                         | CloudFormation stack, bootstrap, and continuous deployment (canonical for CD mechanics).                                  |
| **`services/api/README.md`** · **`services/admin/README.md`** | Backend and private Control Room service references.                                                                      |
| **`docs/OPERATIONS.md`**                                      | Operating Drop: health, cards, seasons, Fair Play, player Updates, player reports, and the production lock.               |
| **`docs/FAIR-PLAY.md`**                                       | Fair Play evidence and its sanitizing, the run analysis, hand investigation, and the decision rubric.                     |
| **`scripts/README.md`**                                       | The operator scripts: referee tools, Updates CLI, run reports, mail intake, production lock.                              |

---

## Golden rules (do not violate)

1. **Keep workspace boundaries explicit.** `apps/web` owns the public browser product,
   `apps/admin` owns the private Control Room UI, `services/admin` owns its
   loopback referee adapter, `services/api` owns the TypeScript Lambda backend,
   and `infra` owns cloud definitions. Do
   not import service implementation files directly across those boundaries.
2. **Drop never calls the Clash Royale API.** Not the browser, not Lambda, not
   any deployed script (the one host-only card refresh is rule 3), and **talks to Elixir only to sign people in** (Jamie,
   2026-11-13: "The only thing that I have a strong opinion on is that Elixir
   Drop uses Elixir authentication"; the point is that Drop never slows Elixir
   down). The per-game SQS handoff is asynchronous (Jamie, 2026-11-18). Sign in with Elixir (`services/api/src/elixir-oauth.ts`) is
   authorize, token, `GET /oauth/userinfo` and `GET /api/v1/me`, and that is
   every Elixir URL Drop reaches. The `/me` answer that proves which players
   are the person's also gives the primary player's name and clan, and the
   profile picture set in Elixir, stored then
   (`cr-profile.ts`); Drop never reads a profile at any other time. The season
   clock is Drop's own (`season-clock.ts`): first Monday to first Monday,
   10:00 UTC boundaries, the same calendar Elixir's policy clock computed,
   never one clan's observed race and no request to anyone. Drop hands verified players’ finished games to Elixir’s SQS queue. Its only
   non-GET to Elixir is the OAuth token request. Drop holds no Elixir
   integration key. `services/api/tests/no-elixir-writes.test.ts` pins the
   allowed URLs, the one POST and the retired endpoints. The hub never pushes
   into Drop. The FIFO refresh worker carries game publication ticks and the season clock;
   clock jobs finalize the old season before advancing the cache, so keep
   those retries durable. The website still reads the committed
   `packages/game-data/cards.json` snapshot.
   The fixed-IP `cr-api-bridge`, both of its SQS queues, its IAM user and its
   Mac host were **retired 2026-09-06**. Do not reintroduce a direct Supercell
   call: if the hub cannot answer something, the fix is to record it in the hub.
3. **Drop holds no Clash Royale token at runtime.** The only remaining CR
   credential is for `apps/web/scripts/refresh-cards.mjs`, a host-only script
   that regenerates the committed card snapshot (otto-ops' `refresh-drop-cards`
   runs it weekly and lands a change as a pull request). It is gitignored: never
   commit it, expose it to the browser, place it in CI, or put it in Lambda
   configuration. Drop's only Elixir credential is its OAuth client secret
   (`ELIXIR_OAUTH_CLIENT_SECRET`, runtime secret, API function only); the
   integration key was retired on 2026-11-13.
4. **The public website remains private S3 + CloudFront with hash routing.**
   Vite uses `base: '/'`; CloudFront routes `/api/*`, `/share/*`, `/share-assets/*`, `/updates/*`,
   and `/feed.xml` to a Node 24 Lambda Web Function through OAC; other requests
   go to the private bucket. The deploy build needs no secrets.
5. **Vendor the look; don't link it.** Copy POAP KINGS design tokens, fonts, and
   reused component CSS into `apps/web/src/styles.css` and its assets. No runtime
   asset link to the clan site. (The Elixir mascot emote set that this rule used
   to bundle was removed; the app icon in `assets/icon/` is the brand mark now.)
6. **Fan-content & copyright.** Card art is used under Supercell's Fan Content
   Policy: non-commercial, attributed, keep the footer disclaimer. Don't reproduce
   other copyrighted text.
7. **Referee evidence is sanitized; decisions are a bounded overlay.** Fair Play
   evidence lives under `PLAYER#{sub}/EVIDENCE#` (written best-effort at
   `/runs/complete` for recorded ranked (accepted or carrying signals) +
   unscored signed-in attempts; automatic scorer/integrity labels are review
   signals, never holds or referee verdicts; never practice
   or guest) and holds the challenge, transcript, timing, versions, and
   **peppered** correlation hashes — **never a raw IP or user-agent**.
   `TELEMETRY_PEPPER` is Lambda-only: never put it in the referee scripts,
   the referee role, CI, or the browser. A hand investigation reads a flagged
   run with `scripts/referee-run.mjs` and its player with `referee-player.mjs`,
   and records a removal or restore with `referee-decide.mjs`;
   `referee-ranked-access.mjs` is the Jamie-approved overlay below and
   `referee-players.mjs` the Control Room directory. These, over
   `_referee-lib.mjs`, are the **only** sanctioned referee read and decision
   path (the three routine-review reads still in `scripts/` serve only an Otto
   Ops job until it retires, `scripts/README.md`); they emit the
   pseudonymous `playerId`, never `sub` or email, and fail closed. The role may
   write only `REFEREE#` decision partitions. Every run ranks on finishing;
   only a person's `hidden` decision after a hand investigation removes one,
   and leaderboards honor that reversible `hidden`/`visible` decision without
   changing canonical runs or scores.
   Player-level ranked-access enforcement is a separate `REFEREE#PLAYER#`
   overlay: it requires explicit Jamie approval, blocks only future ranked
   starts, remains reversible, and never deletes the account or evidence.
   Drop Control's account-support data is a separate capability again: the
   tailnet-only `services/admin/scripts/control-*.mjs` run as
   `elixir-drop-control`, and may project email/profile/CR snapshot fields.
   They edit no identity: the name, picture and player tag are Elixir's, so a
   correction is made on Elixir and reaches Drop at the player's next sign-in
   (2026-11-14). They are never an input to the referee scripts, cannot edit
   email, runs, scores, evidence, XP, sessions, sign-in links, or Elixir
   identity pointers, and do not weaken
   the pseudonymous referee role.

---

## Stack & commands

- npm workspaces at the repository root; Node 24 is authoritative.
- `apps/web`: **Preact** + **@preact/signals**, **Vite**, **TypeScript**.
- `apps/admin`: **Preact** + Vite, served only through `services/admin` and
  Tailscale on the managed host; never include it in the public web artifact.
- `npm run dev` · `npm run build` · `npm run preview` run from the repo root.
- Before pushing, run the gate that matches what you changed. Routine web work
  uses `npm run verify:quick`; backend-only and non-player-runtime work uses
  `npm run verify:non-browser`; exhaustive `npm run verify` is reserved for the
  cross-engine/high-risk cases. **What each gate contains is documented once, in
  `CONTRIBUTING.md` → "The quality gate"** — don't restate it here.
- Push validation is cancelable and cumulative; exact-head deployment is
  serialized and path-aware. The tested classifier lives in
  `scripts/classify-ci-scope.mjs`; `workflow_dispatch` takes the full path.
- Deployment mechanics and surface boundaries are stated once, above in
  "Deploy model (canonical)".
- **A Drop account is an Elixir account** (Jamie, 2026-10-12). Drop signs in
  only with Elixir (SPEC.md "Sign in with Elixir"); guests still play every
  game. **Drop sends no mail and keeps no mailing list** (2026-10-12): the
  email-code sign-in, its SES sender and configuration set, and Drop's own
  Buttondown newsletter are retired. There is ONE list, Elixir's, the channel
  out to players about improvements across the Elixir ecosystem (Drop
  included); a player joins or leaves it in their Elixir account, and Drop
  never writes to it. Deleting a Drop account unsubscribes nobody. A future
  send from the API would need Jamie, and the one-click headers elixir-mcp's
  relay enforces for its kinds (`docs/ENGINEERING.md` there).
  `drop@poapkings.com` is the administrative and general-contact address for
  alarms, the delivery-canary recipient, privacy questions, and Fair Play
  disputes. Jamie reads it himself as ordinary mail and nothing triages it on
  a schedule; a session reads it (never sends) over Fastmail JMAP with the
  read-only `scripts/mail-bug-reports.mjs` only when Jamie hands it a message
  (`docs/OPERATIONS.md`, "Player reports").
- `node apps/web/scripts/refresh-cards.mjs` — static card refresh; **runs only on
  the managed host**, weekly from otto-ops' `refresh-drop-cards` or by hand. For local development, use the committed snapshot.

The player API, background refresh worker, and infrastructure are implemented and
documented in their workspace READMEs. Keep the request/result contracts in
`packages/contracts`; do not bypass the queues or widen the CR snapshot with
rank-oriented fields as part of unrelated work.

---

## Deploy model (canonical)

**Validation is replaceable; deployment is serialized.** Pushing to `main` runs
`.github/workflows/validate-main.yml`. A newer push cancels an obsolete validation,
and the replacement validates the cumulative change since the last successful
production run. A successful exact-head validation triggers
`.github/workflows/deploy.yml`.

- API/infra changes deploy and smoke the Lambda without rebuilding the website.
- Web/shared changes update the API's referee `WEB_VERSION`, smoke it, rebuild the
  web bundle against the emitted endpoint, and only then publish it to private S3
  behind CloudFront.
- Tests, fixed-host services, tooling, and prose validate without republishing an
  unrelated public surface. Unknown paths and manual deploys take the full path.
- Content-addressed Lambda bundles make unchanged code a CloudFormation no-op.

- There is **no manual handoff for an ordinary backend change** — the merge that
  lands it deploys it.
- CI holds no AWS key: the promotion job runs in the `production` environment
  (main only) and assumes `elixir-drop-github-deploy` through GitHub OIDC.
- `npm run deploy:api` stays the out-of-band tool: first stack creation and
  re-running a deploy that CI could not complete. Rotating a credential is a
  console edit of `elixir-drop-runtime`, effective at the next cold start
  (`infra/README.md`, "Runtime secret"). It is run from
  the fixed host as `AWS_PROFILE=cloud-engineer`, only on a checkout equal to
  `origin/main` whose tree passed `validate` (`--break-glass` skips that check,
  for an outage only), under the production lock (`docs/OPERATIONS.md`,
  "Health"); the mode-0600 root `.env` supplies settings, never its AWS key.
- A pipeline that did not run or finish is a health finding, not a routine manual
  handoff. See `infra/README.md` for the CD mechanics.

---

## Architecture

- **`apps/web/src/lib/storage.ts` is the local learning-data boundary.**
  All _progress_ reads/writes go through it (`getProfile`, `getRecords`,
  `getCardStats`, `saveResult`, …) — never read or write a progress key directly.
  It is not the only browser-storage owner: the session token, install-prompt
  state, install notice, and player-tag nudge are deliberately owned by their
  narrow modules. Authenticated identity and
  signed runs use `apps/web/src/lib/account.ts`, `api.ts`, and `use-game-run.ts`.
- **Every browser-storage key uses the `elixirdrop:` prefix.** `SPEC.md` §6 holds
  the canonical inventory of every browser-storage key and which module owns each; add new
  keys there.
- **Player updates are small API records, not releases.** The API owns one
  immutable stream of feature, season, and message records; the app reads them
  newest-first for the **Updates** scope, and the API projects the same records at
  `/updates/` and `/feed.xml`. Maintainers list or immediately publish them
  with `scripts/player-updates.mjs` (`docs/OPERATIONS.md`); the private Control Room is the
  human editing surface. There is no unauthenticated write route, draft, or
  approval flow. Routine publication is unattended: the fixed host keeps one
  dedicated bearer token in the repository's mode-0600 `.env`, and the CLI sends
  it directly to the API over HTTPS. Publishing needs no AWS profile or login.
  `apps/web/src/lib/update-data.ts` validates the browser copy before displaying it.
  Each entry is one subject plus one Markdown paragraph. Markdown is rendered
  through a deliberately small, safe vocabulary: emphasis, code, and approved
  links; raw HTML, images, lists, and unsafe protocols fail validation. Feature
  entries also declare one allowed player-impact category, and copy is bounded to
  55 title characters and 60 body words.

  **An Update is a notification, not a changelog.** Player-visible is not
  sufficient. Publish a feature entry only when a returning
  player needs to know about a material, durable change to playable modes,
  learning, rules or scoring, competition, progression or rewards, access,
  sharing, identity, or account/privacy behavior. The card must be worth an unread
  dot. Never announce maintenance, bug-fix mechanics that preserve the existing
  player contract, refactors, tests, dependencies, deploys, telemetry, private
  tools, copy or naming changes, navigation or discovery tweaks, reordered content,
  diagnostics, feed mechanics, developer identity, layout, artwork, animation,
  visual restyles, or follow-up polish. A correctness fix qualifies only when it
  changes fairness, saved progress, eligibility, player data, or a fact the game
  teaches. One card represents one player outcome, not one commit; related details
  fold into the strongest qualifying card instead of producing sequels. Silence is
  the default. Season posts are automatic, two a season: the API publishes an
  opening bell and a final-results post naming each game's #1 at the close,
  from fixed templates, when it finalizes the season (`docs/OPERATIONS.md`,
  "Seasons"). There is no weekly standings post. Awarding a prize, other
  player messages, and broad communication retain the normal Jamie authority.
  Elixir's mailing list may occasionally summarize them for people who do not
  log in, but it is not the source of truth.
  Unread state remains the server-owned `lastOpenedUpdates` timestamp—account-level
  and deliberately not per-device, so it needs no browser key. On a first open only
  the newest three cards receive the unread/expanded treatment; the full history
  remains collapsed below them. The player feed is also separate from
  `UpdateBanner`, which only says the open app build is stale.

- **Public learning content is generated, not duplicated in the app shell.**
  `apps/web/scripts/static-pages.ts` emits the indexable `/games/`,
  `/learn-elixir-costs/`, `/elixir-costs/`, `/badges/`, `/discord/`, Game Setup,
  Fair Play, About, FAQ, and Privacy pages, plus reconnect fallbacks for Updates
  and RSS. Production routes `/updates/` and `/feed.xml` to the API, which renders
  the live archive and RSS 2.0 feed with stable anchored links. The card reference reads
  `packages/game-data/cards.json`; the badge guide reads `BADGE_LIST` and must
  never publish hidden badge identities or requirements. The build writes
  `/sitemap.xml` (`apps/web/scripts/sitemap.ts`): canonical content URLs only,
  hash routes are gameplay links, not sitemap entries. Each `<lastmod>` comes
  from `apps/web/sitemap-dates.json`, which records every page's content hash
  and when it last changed; a unit test fails when a page's content moves
  without its date, and `npm run sitemap:dates` (in `apps/web`) re-dates exactly
  the changed pages, and `/updates/` from the live feed. `refresh-cards.mjs`
  re-dates the card reference itself. Never stamp the build time.
- **Authenticated identity comes from Elixir** (Jamie, 2026-11-14). The name
  a signed-in player shows is the Clash Royale game name of their Elixir
  account's primary player, verified or not and never an alt's, and the
  picture is the
  profile image they set in Elixir: a card id that must resolve in the
  canonical snapshot, drawn from Drop's committed art with Drop's CSS crop.
  Both are read from `GET /api/v1/me` at each Sign in with Elixir;
  `services/api/src/elixir-identity.ts` is the one adapter that knows that
  shape. Drop has no Player Card picker, no generated names and no model call;
  `PATCH /me` refuses the name, picture and tag. No primary player, or a name
  that tidies to nothing, means "Elixir Player"; no
  picture the Drop icon; neither blocks play. Names are display text from a
  game that allows almost anything: tidy on the way in, escape at every
  output (pages, canvas, Control Room). Published shares keep the name they
  were frozen with. **Sign in with Elixir**
  (`services/api/src/routes/elixir-auth.ts`, SPEC.md "Sign in with Elixir")
  makes the primary player the Drop tag and carries Elixir's verification as
  the `verified` account tag, the checkmark shown beside the name on You,
  public profiles, boards and the live feed. An unverified name shows with no
  mark. The tag is the primary player's or nothing: `PATCH /me` refuses any
  tag (`player_from_elixir`), a sign-in that finds no primary clears the tag
  (the old value kept in `legacyIdentity`), and a signed-in player with no
  primary player is sent to Elixir's `/settings/players` to add one. Account's
  "Refresh from Elixir" runs the same sign-in from the signed-in state and
  returns to Account; Elixir is read at no other time. A session slides
  forward only once the profile's identity has been read from Elixir: one
  last signed in before that keeps its session to its expiry and no longer
  (the web app ends it at load in its last 24 hours, as an ordinary
  sign-out), so the next sign-in brings the real identity. Neither the API nor
  the Control Room offers a way to edit any of it. Sign-in asks only for
  `cr:read account:email`.
  It is the only sign-in. An `ELIXIR#<accountId>` pointer names the Drop
  account an Elixir account opens; without one, the proven email finds the
  account (`sub = sha256(email)`) and the pointer is written. A Drop account
  is never re-keyed and never merged, and one Elixir account opens one Drop
  account.
- **Every new run uses the full canonical catalog and ranks.** Linked Clash
  Royale collection data remains on the player profile for future features but
  never changes challenge selection. The optional `ranked` field remains only
  so historical unranked runs can be read safely.
- **Learning stats are server-owned** (`services/api/src/learning.ts`): derived
  from validated transcripts at completion, stored per player, and returned in
  the GET /me learning summary for possible future coaching. Practice may send
  bounded first-response time and an assistance flag with each validated answer;
  the browser never uploads aggregate stats. They do not affect official
  challenge selection. Device-local stats drive Practice's adaptive deal and
  preserve the same coaching behavior offline.
- **Practice checkpoints are recovery, not progress.** Signed-in online Practice
  may append authenticated 20-answer chunks under the player's partition so a
  lost device journal can resume. The chunks expire with the 24-hour run and
  never award learning, XP, badges, Trophy Road, a game count, or any board
  result; `/runs/complete` remains the only settlement path. Guest and offline
  Practice never upload checkpoints or become recorded after reconnecting.
- **Glyphs come from lucide-static** through `apps/web/src/components/Icon.tsx`
  (build-time inlined, currentColor). Don't hand-type arrows or symbols.
- **A recorded run, earned badge rung, or the signed-in player's profile publishes one permanent, personalized link.**
  `POST /runs/{runId}/share` resolves the caller's immutable history row and
  idempotently publishes `/share/{playerTag}/{runTag}` using Drop's existing
  `P…` and `D…` public tags; UUIDs remain internal. Summary and You → Log use the
  same action, so an old run can be shared later. The browser renders the
  server-supplied frozen snapshot through the same canvas, Clash font, and PNG
  art pipeline as badge cards, then uploads the validated 1200 × 630 PNG before
  giving the native share sheet only `{ url }`. Without a native sheet it copies
  that same URL; there is no attached file or save-image fallback. CloudFront
  sends the clean route to Lambda, which serves crawlable Open Graph HTML and
  the preview from a dedicated retained private S3 bucket. The API derives the
  bounded chart from validated referee evidence and retains the public-safe
  projection with history. The standard client renders that frozen projection;
  the API-owned title, description, alt text, and run facts remain authoritative.
  An earned badge uses the parallel
  `/share/{playerTag}/badge/{badgeSlug}/{rung}` address, where `rung` is the
  one-based earned milestone. The owner can publish it from their badge modal;
  the API independently verifies the earned rung, freezes its public badge and
  player facts, and accepts the same exact 1200 × 630 canvas PNG. Badge and run
  previews intentionally share one visual frame, real Clash font, local PNG
  art, landing shell, URL-only native-share behavior, and retained S3 bucket.
  A profile uses `/share/{playerTag}` and is refreshed through owner-only `POST
/me/share`; the browser publishes its current arena, Player XP, and prominent
  badge highlights through the same compositor and PNG upload path. Profile
  sharing is available from the signed-in player's You header and Home hero,
  never from another player's public profile. The permanent landing remains
  public and carries Recruiter attribution without advancing Herald.
  A frozen public snapshot keeps a published link stable. Practice,
  guest, offline, missing, and Fair Play-excluded runs fail closed; account
  deletion removes the snapshot, open markers, and S3 prefix. Existing
  `#/r/<token>` links remain readable as a compatibility route.
- **Herald is result reach; Recruiter is account creation.** A crawler fetching
  the landing HTML or preview image earns nothing. Only the landing page's
  browser callback can record a distinct, non-owner open; a peppered one-way
  hash dedupes it and credit stops at 25 per published run. The clean run link
  also supplies 30-day last-touch Recruiter attribution. Badge links supply the
  same Recruiter attribution but never advance Herald; signed-in Home shares the
  player's permanent profile link. Already-issued six-character `#/s/<token>`
  invitation and badge invitation links remain readable, and so do the generic
  `/share/{playerTag}/invite` links Drop's retired newsletter carried: its
  immutable public `P…` Drop tag replaces the raw UUID, the page exposes no
  player or clan identity, and its 30-day attribution never advances Herald. Starting a sign-in does not
  count, while a Sign in with Elixir that creates a genuinely new profile
  advances Recruiter exactly once at redemption. Anonymous players are asked to sign
  in before sharing because no account exists to receive either badge.
- **Desktop is a viewport shell over the same routes and data.** On initial load
  at or above 1024px, `MobileShell` composes a fixed 936 × 720 navigation / stage
  / activity grid (`lib/use-layout.ts`); the document itself does not scroll.
  Later browser resizes never swap or reflow that shell: a smaller viewport
  clips it. Its center is
  a fixed 440px track and Home is ONE component on both shells (`screens/Home.tsx`,
  no `layout.value` branch) in the exact mobile sequence: featured game, the
  remaining ranked games, then Practice. The featured mode is never duplicated;
  standings stay in the persistent Ladder navigation. Both rails stretch to the
  column's height, and they split by kind: the LEFT rail is everything _about_
  the app — nav, then the Falling Cards control and the meta links at its foot —
  and the right aside is the one thing _happening_, which is why the live feed
  gets the height and the controls do not. Active games
  drop both rails, use a bounded 480px stage, and remain playable with mouse or
  keyboard on the existing boards. **Falling Cards is optional desktop
  scenery** (`components/shell/DesktopWallpaper.tsx`): the full three-layer
  Pixi scene starts off and can run behind Home, reading pages, and games. It
  keeps a bounded 30-card texture cast and swaps six cards every 20 seconds so
  the catalog rotates through without living in memory all at once; reduced
  motion freezes the same composition. `DesktopAside` keeps only the live
  `Recent runs` feed; the Falling Cards control sits in `DesktopNav`'s foot.
  That control cycles off ->
  subtle -> background -> full screen: Subtle runs the same live scene at lower
  opacity; full screen hides the game panels over the same canvas, its
  dismissing input restores the panels with cards off, and the next press deals
  the Subtle scene back in. The home-row mapping (`ASDFG` = 1–5, `JKL;` = 6–9)
  binds `event.code`, never `event.key` — AZERTY's home row is _qsdfg_ — and is
  stated in exactly one place in the running app: **the letter on each keycap
  mid-run**, gated on `(hover: hover) and (pointer: fine)` rather than viewport
  width. No hero hint and no rail key block: both teach a mapping where it
  cannot be used. Where `navigator.keyboard.getLayoutMap()` resolves, the caps
  print the player's own legend; a wrong letter is worse than a generic one, so
  nothing is substituted otherwise. The number row remains an alias, Space
  repeats/defaults, `?` opens the help sheet, and Escape requires two presses to
  abandon a run. **A keyboard run and a thumb run go on the same board** — no
  split board, filter, input badge, or asterisk in a referee verdict.
- **"Elixir Rain" screensaver**: activation state in
  `apps/web/src/lib/screensaver.ts` (three doors: the nav launcher — a visible
  feature, source `'nav'`; 5 logo taps; 2-min Home idle; full no-op under
  reduced motion), overlay in `components/Screensaver.tsx`, Pixi scene in
  `components/ScreensaverScene.ts` (lazy chunk via `lib/load-pixi.ts`; rotates
  a bounded cast through the whole card catalog). The desktop scene is allowed
  behind gameplay; automatic screensaver activation must never trigger there.
- **Game feedback is composited, never in layout flow.** Transient feedback
  (penalties, hints, streaks) uses the shared `components/FloatingCue.tsx`
  (motion-lib rise-and-fade) inside a `.game-cues` overlay — every mode uses it,
  so feedback can never reflow the board mid-tap. Card enter/shake/celebrate go
  through `components/GameMotion.tsx`; particle bursts through
  `components/GameFxLayer.tsx`, keyed on `runtime.cue`. The **Enhance effects**
  setting (default on; `isEnhancedEffectsEnabled()` in `lib/motion.ts`) layers
  richer bursts — including on misses — on top; **reduced motion always wins**
  (no FX). Don't hand-roll in-flow feedback text or ad-hoc CSS keyframes.
- **Every game runs offline; offline runs never record.** The service worker
  keeps two caches on two clocks: card art keyed to the CATALOG version
  (immutable, survives a release) and the app shell keyed to the BUILD id (must
  not, or a player strands on an old app). Navigation is bounded network-first:
  a responsive connection gets the current document, while a connection that
  stalls for three seconds falls back to the last complete shell.
  `/api-config.json` is never cached. Every
  production visit warms all six lazy game chunks before atomically committing
  the shell, then fills the complete base-art pack in small serialized batches.
  When `navigator.onLine === false` **or the shared API boundary classifies a
  network error, timeout, or 5xx response as unavailable**, `lib/offline-run.ts`
  deals a tokenless run locally from the shared challenge generator. It is never
  submitted or queued: no personal/season record, history, server learning
  stats, badges, XP, daily activity, global game count, or leaderboard entry.
  Device-local card stats may still sharpen future drills. Reconnecting never
  promotes that run; a signed online run that disconnects retains the normal
  completion retry instead.
  A ranked mode whose start request establishes the outage also falls back to a
  local run; an already-started signed run still retains its retryable official
  completion and is never downgraded after the fact. Offline is surfaced up
  front through a header cause chip (`components/CauseChip.tsx`, "OFFLINE" /
  "GUEST"), game chrome, and the result summary. A
  persistent state gets a persistent mark, never a standing banner. `offline` in
  `lib/api-availability.ts` combines the browser transport verdict with the
  shared API availability signal, because `navigator.onLine` being true never
  promises the API is reachable. There is no outage error or manual retry panel;
  a quiet health probe on focus, visibility, restored transport, or a 30-second
  interval restores connected mode after a successful response. **The redesign
  names the cause, not the consequence: offline, the player stays on the real
  Ladder and You page they asked for — the page shows a cause chip, renders
  absent server data quietly (bests/ranks as `—`, the arena bar greyed "Last
  known"), and the Boards scope shows "Boards need a connection" — rather than a
  route takeover. The nav never renames itself; the bundled Offline page and the
  offline nav-tab swap are retired.** The account, profile-setup, and
  ranked-access gates must let every effectively offline game through because no
  official run exists to protect or record.
- **Official card selection is server-owned; deal rules are shared.**
  `packages/contracts/src/challenge-generation.ts` is the pure challenge factory
  used by the API for signed official runs and by the browser for tokenless
  offline runs. `apps/web/src/lib/game-challenge-content.ts` resolves either
  source into playable content. The server remains the only issuer and scorer of
  an official run; the old client-side `sampling.ts` remains gone.
- **`apps/web/src/lib/choices.ts`** — `makeChoices(elixir)` returns four
  **adjacent** costs that contain the answer, with the window's offset chosen at
  random (a 4-cost → {1,2,3,4}, {2,3,4,5}, {3,4,5,6}, or {4,5,6,7}). The
  near-miss window is pedagogical; the random offset is what stops the option set
  from naming the answer. Used only by Practice's 4-choice input.
- **`apps/web/src/lib/card-rendering.ts`** — shared rarity labels, modifier classes, and
  Clash-style card-name tone mapping. Pair it with `apps/web/src/components/CardChrome.tsx`
  instead of hand-rolling card art/name/cost UI in a mode.
- **Player avatars are CSS crops, not derivative assets.** Shared defaults and
  exceptional per-card focal adjustments live in
  `apps/web/src/data/avatar-crops.ts`. Review the complete catalog at the
  development-only `#/avatar-audit` route before adding an override.
- **`apps/web/src/lib/run-loop.ts`** — shared countdown, timeout clearing, and elapsed-time
  helpers for timed modes.
- **`apps/web/src/lib/insights.ts`** — Practice and Surge coaching insights.
- **`apps/web/src/lib/practice-deal.ts`** — Practice's weakness-weighted draw over
  the signed deck, from local `cardStats`; inaccurate and slow recall outweigh
  assisted recognition, and a player with no stats gets a uniform deal.
- **`apps/web/src/lib/practice-review.ts`** — Practice's guaranteed short-gap
  retry and longer confirmation queue. Keep this distinct from the long-term
  weakness weighting.
- **`apps/web/src/lib/mode-insights.ts`** — mode-specific summary lines (Trade).
- **Modes** in `apps/web/src/modes/`. The seven shipped, routed modes are `surge`,
  `practice`, `higher-lower`, `trade`, `survival`, `rain`, and `exact-ten`
  (an untimed puzzle beside Practice, `GAMES.md`). Practice is an
  endless, unranked drill that touches no competitive performance surface
  (`ranked: false` at /runs/start; completeRun skips the leaderboard GSI and
  personal-best record). Signed-in online Practice still awards one Player XP
  per two resolved cards with a durable odd-card carry. See `GAMES.md` for
  mechanics, backlog, and retired modes.
- **Play opens on a full-bleed hero panel** (`9a`). The panel runs to the top of
  the screen and carries the `ELIXIR DROP` wordmark plus the player's XP and
  avatar across its top — the one place identity appears on Play, and a shortcut
  to You rather than a second profile surface. Signed out, a `GUEST` shortcut
  occupies the avatar's right-side slot and opens that same You surface. Inside
  it: the
  season pill (`Season 135 · 6d 04h`, lavender — distinct from the PLAY
  actions), 72px mode art, the name, one **full-width play-icon + PLAY** CTA
  that never repeats the mode name, and `Your best … │ Rank …` beneath it as a
  footnote to the button. Dots only, no chevrons. Game rows are a flat list with
  hairline separators, not a stack of cards; each remaining ranked row repeats
  the gold play-icon + PLAY pill while Practice uses the one purple variant.
  The full row remains the tap target. **On desktop the hero topbar is hidden**:
  `12a` keeps the wordmark and the player in the left rail, and the 34px it
  returns is what keeps the arena on one screen.
- **Home lists every game and features one a day.** `home-games.ts` holds all
  five ranked games in a fixed order that never changes — a player looking for
  Survival finds it in the same place every day. The first hero slide promotes
  one ranked game chosen by UTC day; the second, hard-coded slide promotes
  sharing Drop. Changing the promotion requires a code release. The carousel
  must never be the only route to a mode. Each All
  Games card highlights the player's own all-time best, not the current board
  leader. Rankings stay on the dedicated Ranks surface rather than trailing
  the mobile Games page. No mode carries a permanent "NEW" badge.
- **No curated deck definitions.** Do not add `decks.json`, archetype lists, or
  games that require authentic deck coherence. New modes should work from the
  committed `cards.json` facts only. (Rationale and the set-aside ideas live in
  `GAMES.md` → "Current product constraint".)
- **CR profile snapshots are practice context, not rank context.** Store CR name
  and clan, as the person's Sign in with Elixir read gave them; nothing else
  (Years Played went with the profile read on 2026-11-13). Do not add
  experience, arenas, trophies, wins, or card levels. A snapshot that is not
  `ready` reads as "not read yet: sign in with Elixir again", never as
  loading, and nothing polls for it. Drop's own arena (below) is a native construct
  from Player XP — unrelated to CR arenas.
- **Badges are ladders, and awarding is a pure function of counters.** A badge is
  ONE monotonic counter plus an ordered rung list (`BADGES` in
  `packages/contracts`) — not three tiers. Three counter kinds: `count` and
  `best` clear on `value >= rung`, `time` clears on `value <= rung` and also
  keeps a per-rung run count. `services/api/src/badges.ts` is the whole engine
  and is pure — no I/O — so counters can be recomputed from history, which is
  what makes a badge added later retroactive. Two invariants: counters only move
  favourably, and **no valid achievement is ever revoked** (a versioned
  migration may remove a retired-board
  result that never met the badge requirement, and a final referee exclusion
  removes that ineligible run from the derived badge bag). Referee decisions
  append an invalidation marker; the next owner or public profile read rebuilds
  against eligible history, and a later audited restoration restores the run's
  contributions. Mode mastery credits legitimate
  historical activity, but format-comparable skill badges accept only the
  current board epoch. Storage is one
  `PLAYER#{sub}/BADGES` item, written
  best-effort _outside_ the `completeRun` transaction exactly like learning
  stats — a badge failure must never roll back a recorded run. Every earned
  rung awards exact-once Player XP from the shared contract (copper 5, silver
  10, gold 25, prismatic 50, hidden single-rung 25, Battle Tag 100, Collector
  100). First Drop is an explicit no-XP limited recognition. The profile
  read path retroactively reconciles every existing rung, and then settles the
  finite badge XP → Arena Climber → badge XP cascade; markers prevent replay and
  awarded XP is never clawed back. Rungs were calibrated against the live boards on 2026-08-02, with
  Sharp Trade rechecked against its expanded 10-exchange cohort on 2026-08-06,
  the five Tyler-tested volume/skill ladders plus Daily Drop reworked on
  2026-08-16, and five prismatic ceilings revised in the 2026-08-20 product
  review. The 2026-09-06 play-test review lowered Big Spender, Trade Reader,
  Herald, Recruiter, and Bridge Read; their ladders are recorded in `GAMES.md`.
  Daily Drop counts distinct played days, never a streak. The rungs
  are not copied from the design draft; ladders with no live data behind them
  are marked "scaled" in the table and want a re-check.
  Battle Tag is a visible one-time badge for having a player tag, which is
  the primary player on the Elixir account. Herald reads the existing distinct shared-run open counter;
  Recruiter credits the sharer when a newly attributed account is created.
  First Drop recognizes the first 100 registered players, appears on any
  eligible player's public profile, stays absent for non-earners, and never
  gates Collector. Collector requires all non-community game badges.
- **Player XP is permanent progression; the leaderboard is performance.**
  `packages/contracts/src/index.ts` is the one XP v2 rulebook used by the API,
  browser, and generated `/xp/` page. Recorded Surge pays 15 and Trade 100;
  Higher / Lower, Survival, and Rain pay nuanced score bands (0–4 equals the
  score, then 10–125); Practice pays one per two validated cards with a durable
  odd-card carry and no payout cap. Exact-once marker transactions add +10 for
  an official current-board personal best (first counts, max three per UTC day),
  +5 for the first qualifying UTC featured completion, badge rung XP, top-20
  season placement XP from Season 135 onward
  (500/350/250/150/100/50), and +100 Seasonal Circuit for
  a positive final score in all five ranked modes. Current XP is the immutable
  opening balance; only badge rungs backfill. Offline and guest runs award
  nothing. XP drives the 28-tier arena in
  `apps/web/src/data/starRanks.ts` (thresholds scaled to XP), shown in the nav
  player block and profile. Leaderboards stay ranked purely on speed. The old
  games-derived "Level" is retired.
- **Account tags are identity, never progression or authority.** The API maps
  permanent public player IDs to a shared allowlist of public account tags and
  projects them onto owner, public-profile, and leaderboard responses. `DEV`
  marks Drop's developers beside their names; it is not a badge, earns no XP,
  changes no rank, and grants no API or referee capability. The browser owns the
  compact Drop-styled label while the server owns who receives it.
- **The global `GET /stats.trophyRoadGames` counter is site social proof only.**
  Stable launch seed of 592, increments atomically with every server-accepted
  run; surfaced on Home as "games played across Drop". It is NOT the arena/XP
  progression (that is per-player). Tinylytics is analytics only.
- **Competitive timing** uses `performance.now()` (monotonic), not `Date.now()`.
  Ranked clients attach privacy-minimized prompt-enabled/input stamps, coarse
  input kind, and `isTrusted`; never collect coordinates, pressure, pointer
  identity, or key codes. Active response time excludes forced reveal and
  card-transition waits. Preload timed card art before the clock starts.
- **Every run ranks on finishing, with no seal.** Jamie, 2026-11-02: "Drop
  retires the Awaiting hold and the Cleared seal; every run ranks on finishing
  with no seal, and only a hand investigation can remove a run from the
  boards". Completion records the automatic timing and scoring signals and the
  leader checks in the evidence (`integrityOutcome`, `reviewSignals`) and
  writes no decision. No read withholds a run, `seasonPodiumFinishers`
  included. A person removes a run with `scripts/referee-decide.mjs`
  (`review`/`hidden`), and a later `visible` decision restores it.
- **The only run status is `excluded`, and only its owner sees it.**
  `isExcludedFromBoards` in `services/api/src/referee-status.ts` is the single
  classifier the boards, owner history, badges, shares and season awards read,
  so no two surfaces disagree about a run. Its hidden branch fails closed.
  Older integrity-gate holds and `queueState: "pending"` records stay in the
  table and are ignored. Do not bring back an Awaiting hold, a Cleared mark, a
  seal, or a review queue.
- **`GET /me/seasons` is bounded.** It returns a one-row-per-season `index` plus
  a single season's runs (`season=all` is an explicit opt-in). Never reintroduce
  a read that ships a player's whole career to render one month.
- **A season ID is the positive Clash Royale season number everywhere.**
  Season 135 is stored and returned as numeric `135`; calendar-shaped values
  such as `2026-08` are retired migration inputs, never application keys. Every
  label and deep link uses the same number (`season=135`). The stored clock,
  which Drop computes itself (`season-clock.ts`), is authoritative; the
  calendar fallback in `seasons.ts` covers only a missing or stale stored
  clock, from the same verified Season 134 anchor.

---

## Card data shape (`packages/game-data/cards.json`)

```json
{
  "version": "YYYY-MM-DD",
  "count": 120,
  "cards": [
    {
      "id": 26000000,
      "name": "Knight",
      "elixir": 3,
      "rarity": "common",
      "type": "troop",
      "evo": false,
      "hero": false,
      "icon": "https://api-assets.clashroyale.com/cards/300/....png"
    }
  ]
}
```

The committed snapshot is authoritative for the running app. From `/cards`, use
the `items` array (standard cards with `elixirCost`);
**exclude `supportItems`** (4 Tower Troops — no cost). `type` from id range
(26→troop, 27→building, 28→spell). `evo`/`hero` from `maxEvolutionLevel`
(1→evo, 2→hero, 3→both). `icon` = local `/cards/{id}.png` (art is mirrored —
refresh always sets `MIRROR_IMAGES=true`; CDN URLs would break WebGL textures under CSP), historically `iconUrls.medium` if
`MIRROR_IMAGES=true`.

---

## Current product decisions

- **Surge scoring:** golf time (elapsed + penalties; lower wins). Sprint of 15;
  +2.0s per wrong answer; the card stays until correct. Every timed-game display
  uses three decimal places, matching the millisecond precision used to order
  leaderboards.
- **Practice input:** offer both 4-button multiple choice and the pip keypad;
  remember the choice in settings. Default to the keypad. The keypad has one key
  per cost that exists in the catalog (currently 1–9) — a dead "10" key was
  penalty bait and stole tap-target width.
- **Practice learning:** keep the mode endless, unscored, and without a progress
  bar or share action. Time first responses invisibly; separate requested help
  from recall; offer a voluntary scaffold after seven idle seconds; give keypad
  recall one anchored higher/lower retry before revealing the exact value; and
  return misses through the spaced-review queue. The solved cost must hold over
  the card for at least 300ms and leave attached to that card. Journal the active
  signed run, first-read transcript, and review queue on-device until completion
  succeeds so a route loss or reload can resume the same session.
- **Two-row keypad:** the pip keypad is always dealt as two full-width rows (1–5
  over 6–9), roughly doubling key width because mistaps happen sideways. Asked for
  by Drop's fastest Surge players, and now the ONLY layout — the old single row of
  nine and the opt-in "Speedrun keyboard" setting were removed in the 2026 refresh
  (`SPEEDRUN_TOP_ROW = 5` stays: a future 10-cost card lands on the bottom row,
  not shoving 1–5 out from under a learned thumb). It renders everywhere the pip
  keypad does (Surge, Practice, Survival, Rain); Trade uses the shared
  `components/game/ExchangeBoard.tsx` (RED/BLUE team rows + EVEN) instead. The two
  rows **must not** keep a single row's `aspect-ratio`, or they blow through the
  viewport-fit gates — see `.pip-keypad` in `styles.css`.
- **Evolutions:** quiz on **base elixir only**; show Evo/Hero as flavor, not as
  part of the answer.
- **Elixir voice:** dry, a little cocky, never mean. Short lines.
- **Daily Ladder:** deferred. Do not build it unless the user explicitly
  re-approves that mode.

---

## Key values

- Tinylytics site ID: `JjqvUeyEnrPM1f_iXrbU` (integer `3445`). The safe loader injects
  `<script defer src="https://tinylytics.app/js/script.js" data-site="JjqvUeyEnrPM1f_iXrbU">`
  (no query parameters; events and beacon are the site's Tinylytics settings) and
  explicitly bridges credential-free hash routes into virtual page paths because
  Drop retains hash routing and the script ignores hash-only changes.
  The browser sends every event, including signed-in game completions and personal bests
  (from the completion response's `personalBest` flag). The API holds no Tinylytics token
  and publishes nothing.
  (kudos removed — the like button was only on game summaries and is gone)
- Clan Ladder invitations are copy-only. Clan Chat gets personalized plain text
  with `DROP . POAPKINGS . COM` because its chat rejects URLs; Discord gets
  Markdown with the owner's permanent profile share link so Recruiter
  attribution survives. Both use the currently selected Clan board and the
  player's standing.
- Discord: `https://discord.gg/SdvKfJW5kA` — the clan is often full; lead with
  Discord when it is (mirror the site's JOIN/WAIT pattern).
- Drop contact: `drop@poapkings.com` for administration, general questions,
  privacy requests, and Fair Play re-review. Drop sends no sign-in mail since
  2026-10-12; sign-in is Elixir's.
- Clan presence is **chrome, not moments**: a quiet, always-present "Run by POAP
  KINGS" footer link and the Discord link. The triggered Recruit CTA (fire on a
  new PB / strong session) was an early Elixir concept and was **removed in
  full** — its `community.*` analytics events, the `elixirdrop:funnel` counters,
  and the `elixir-lines.ts` host voice table are all gone. Don't rebuild any of
  them without the surface that justifies them, and never a load-time modal.

---

## Working workflow

Before changing a game, read `GAMES.md` and keep it updated with any product
decision. Before changing shared architecture, read `SPEC.md` and keep that
current too.

For UI/gameplay changes:

- Preserve the active-play `game-run` behavior for timed modes: compact header,
  hidden footer/star counter, visible controls, no horizontal overflow.
- Honor `prefers-reduced-motion` and the in-app reduced-motion setting for
  celebratory effects.
- Add or update focused unit/e2e coverage when changing shared logic, scoring,
  storage, or mobile gameplay controls.
- Run the change-specific final gate in `CONTRIBUTING.md` before pushing.

When a decision is genuinely ambiguous and not covered above, in `SPEC.md`, or in
`GAMES.md`, stop and ask rather than guessing.

---

## Work tracking

GitHub Issues are the durable exception ledger for multi-run work, external blockers,
and Jamie decisions. Clear gaps are fixed directly and land as pull requests
(below).

A player update is exceptional, not automatic. Only a material player outcome that
passes the notification bar in `CLAUDE.md` publishes through the Updates API with
an impact category, one concise subject, and one Markdown paragraph.
Player-visible is not sufficient, and related commits produce one card rather than a
changelog sequence. Feature, season, and message kinds remain distinct in the one
API stream. Season posts are automatic, two a season (an opening bell and
final results, from templates, at finalization); nobody posts season
standings by hand, and there is no weekly standings post. Awarding any prize
or sending broad communication still requires Jamie's authority.
Silence is the default. There are no named releases.

## Landing changes

Since 2026-09-26, `main` takes only pull requests, merged on a green
`validate` check (`.github/workflows/verify.yml`: non-browser verification, the
workflow lint, two Chromium shards and the cross-browser deploy smoke; the
exhaustive four-engine matrix runs daily). There is no bypass,
Jamie's account included; the agents push as it.

- Work on a branch, in a worktree of your own where you can
  (`scripts/worktree-setup.sh` prepares one and refuses the main checkout).
  Commit, `git push -u origin HEAD`, `gh pr create --fill`,
  `gh pr merge --auto --rebase --delete-branch`,
  `gh pr checks --watch --fail-fast`. If `main` moves under an open PR:
  `gh pr update-branch --rebase`.
- A rebase merge gives the commit a new SHA on `main`. `Validate Main` and
  `Build and Deploy` run for the merge SHA from `gh pr view <n> --json
mergeCommit`, never the branch's SHA.
- A check that fails and then passes on a re-run is a flake, and a flake is a
  defect: fix it in the PR or record it the same day.
- Unfinished work stays an open PR, and the worktree is removed once its
  work is on one. Outside
  contributors fork, then open a PR; the same check applies.

## Elixir integration API

Drop uses HTTP for Sign in with Elixir and SQS for completed games. It
reaches `/oauth/authorize`, `/oauth/token` (its one POST), `/oauth/userinfo`
(the account id and address, scope `account:email`) and `GET /api/v1/me` (the
person's own players, scope `cr:read`). Retired: the recorded-profile read
`GET /api/v1/players/{tag}` and the game policy clock `GET /api/v1/game/clock`
(both 2026-11-13), profile refresh requests and `POST /me/players`
(2026-11-12), and collection enrollment (2026-10-02). The canonical contract
is `../elixir-mcp/packages/contracts/integration-api.openapi.json` and
`../elixir-mcp/apps/site/src/docs/integrations.md`. Do not copy them.

`ELIXIR_MCP_BASE_URL` stays the issuer. The runtime secret's only Elixir name
is `ELIXIR_OAUTH_CLIENT_SECRET`; names it still holds that no function lists
are ignored. The primary player's name and clan, and the picture, are written
at the sign-in callback from that sign-in's `/me` read; a later sign-in brings
them up to date. There is no player picker (`POST /me/elixir/select` was
removed 2026-11-14). A `player-profile` job left on
the refresh queue from before the change is acknowledged and dropped.

A player tag is the Elixir account's primary player, and is verified only when
Elixir verified it. The games outbox carries completed results and card highlights. Elixir checks the account and verified tag before admitting a game. See SPEC.md. The clock is policy-based, with season/day boundaries at
10:00 UTC computed by Drop; it is not a clan observation. Finalization
still precedes caching a new season, and existing run assignments do not change.
Manual host-only card refresh continues to use Supercell directly.
