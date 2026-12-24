# Contributing to Elixir Drop

Elixir Drop is a small web game for learning Clash Royale elixir costs, run by
the POAP KINGS clan. Contributions are welcome — bug fixes, new game modes,
accessibility improvements, and polish especially.

By contributing you agree that your contributions are licensed under the
project's [MIT License](./LICENSE). Note the license's third-party-assets
carve-out: Clash Royale art and data are Supercell's under the Fan Content
Policy and are not yours (or ours) to relicense.

## Prerequisites

- **Node 24** (the authoritative version) and npm.
- For end-to-end tests: `npx playwright install` (Chromium, Firefox, WebKit).
  Playwright owns its server and refuses to reuse another process. Set
  `PLAYWRIGHT_PORT=5183` when the default 5173 is already occupied.

## Quick start

```bash
git clone https://github.com/jthingelstad/drop.poapkings.com.git
cd drop.poapkings.com
npm install
npm run dev            # Vite dev server at http://localhost:5173
npm run dev:qa         # same server, without production-version update notices
```

The repo ships a committed `packages/game-data/cards.json` snapshot and mirrored
card art, so the **UI runs locally with no API key and no secrets** — you can
browse Home, open every game's ready screen, view leaderboards, and trigger the
screensaver without signing in.

### How the local app talks to the backend

The HTTP server can run locally after `npm run build --workspace=@elixir-drop/api`
and `npm run start --workspace=@elixir-drop/api`; it requires explicit isolated
DynamoDB/configuration and never silently creates a local database. The page's
Content-Security-Policy allows a loopback API only under `npm run dev` (Vite adds
those sources while serving; the built page names none). By default, `apps/web/public/api-config.json`
points the dev server at the **deployed production API**. That means:

- Browsing and most UI work need no sign-in and touch nothing.
- **Signing in (with Elixir) and recording games hit the live backend and create
  real data.** Automated QA uses the existing mocked API/Playwright fixtures
  or verified offline paths. Do not create throwaway accounts or production
  games merely for acceptance. A production test write needs explicit
  authorization and a bounded isolated test path; deleting a test account
  afterward does not make its earlier production activity harmless.
- Recorded gameplay always requires a signed server challenge. When the browser
  is offline, every mode can deal locally, but that run is never submitted,
  queued, ranked, or applied to account progress.

The HTTP server starts without an event adapter. A complete local database
emulation remains separate work. Until then, the real inner loop for game logic, scoring, and
storage is the **test suite**, which mocks the API end to end.

For visual QA against that deployed API, use `npm run dev:qa`. It sets
`VITE_DISABLE_UPDATE_NOTICE=1` for that local Vite process so a deliberate
local/production build mismatch does not cover or reflow the screen under test.
The normal dev command, production builds, and the stale-installed-app tests
leave update notices enabled.

## The quality gate

**This section is the canonical description of the gate.** Other docs point here
rather than repeating the list — if you change what `verify` runs, change it here.

**Match the local gate to what you changed.** Re-running the complete remote
matrix locally on every change spent minutes without improving the deployment
decision. The push gate remains authoritative; local work should prove the
changed surface and finish with the smallest final gate below.

| What the commit touches                                                                            | Run                                                                    |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Routine web/gameplay/layout work                                                                   | `npm run verify:quick`                                                 |
| API, infrastructure, bridge, or Control Room only                                                  | `npm run verify:non-browser`                                           |
| E2E test only                                                                                      | the changed Playwright spec/project, then `npm run verify:non-browser` |
| Root `scripts/`, `.claude/`, `.codex/`, `docs/`, root `*.md`                                       | `npm run verify:non-browser`                                           |
| Offline/service-worker behavior, browser test infrastructure, cross-engine fixes, broad release QA | `npm run verify`                                                       |
| Unsure                                                                                             | `npm run verify`                                                       |

`npm run verify:quick` is the routine web pre-push gate: full non-browser
verification, the complete Chromium suite, and the tagged deployment smoke in
Firefox, WebKit, and iPhone 14. `npm run verify` is the exhaustive version; it
runs every test in all four projects and is intentionally reserved for the
high-risk cases in the table. `npm run test:e2e:deploy` reproduces just the
browser portion of the main deployment gate.

It runs, across every implemented workspace: Prettier format check, oxlint
(warnings fail), the operator-tooling and production-lock tests
(`test:tooling`), the CI-scope contract tests, Stylelint,
TypeScript typecheck, Knip (unused code/deps), Vitest unit tests with coverage
thresholds, Playwright e2e, and a production build.

CI divides validation from mutation so obsolete checks can be cancelled without
interrupting a CloudFormation or CloudFront deployment:

- **`validate-main.yml`** on a push to `main` — non-browser verification always
  runs. Player-reachable changes add two full Chromium shards plus the tagged
  `@deploy` smoke in Firefox, desktop WebKit, and iPhone WebKit. A newer push
  cancels an obsolete validation and reclassifies the cumulative change since
  the last successful production run.
- **`deploy.yml`** starts only after `Validate Main` succeeds. It downloads that
  exact scope, requires the validated SHA still to be `main`, serializes
  production mutation, and deploys only the affected surface.
- **`verify.yml`** checks every pull request with the same gate as
  `validate-main.yml` (non-browser verification, two Chromium shards, and the
  `@deploy` smoke in Firefox, WebKit and iPhone 14), about four minutes. Its
  aggregate job `validate` is the check the `main` ruleset requires. Once daily
  and on a manual dispatch it runs the exhaustive four-project suite instead,
  one project per runner: the regression backstop for combinations
  intentionally left out of the per-change gate. It is fork-safe.
- **`dependabot-automerge.yml`** arms auto-merge on Dependabot's minor and
  patch pull requests ("Dependency updates" below).
- **`main-catch-up.yml`** dispatches `Validate Main`, then `Build and Deploy`,
  on an hourly cron (GitHub often starts it hours late) for a `main` head no
  push validated or promoted (a Dependabot auto-merge; "Dependency updates").

The classifier is tested code in `scripts/classify-ci-scope.mjs`. API and
infrastructure changes deploy and smoke the Lambda without rebuilding or
publishing the website. A web change updates the API first because `WEB_VERSION`
is a referee-evidence boundary, then builds and publishes to private S3 behind
CloudFront from the endpoint the stack emitted. Test-only, fixed-host, tooling,
and prose changes validate but do
not republish unrelated public surfaces. Unknown paths take the full fail-safe
path; manual `workflow_dispatch` also deploys both surfaces.

Tests tagged `@deploy` should cover a critical player journey, a known
engine-specific regression, or a production boundary such as offline fallback
or run recording. Do not tag broad visual inventories or long exhaustive loops
only to increase the count: full Chromium and the daily matrix already own
those. A deployment-tag change must be exercised locally with
`npm run test:e2e:deploy`.

Both validation workflows also run `npm run audit` ahead of the gate:
`npm audit` at high severity, less the dated exceptions in
`scripts/audit.mjs` (only for an advisory with no fixed release; an expired one
fails again). That audit is not part of `npm run verify` itself
(`npm run check:beta` bundles the two locally). Root `npm run verify` remains the complete sequential
pre-push command; `verify:quick` is the normal web command, and
`verify:non-browser` is the complete gate for changes with no browser runtime.

Handy sub-commands while iterating:

```bash
npm run format             # auto-fix formatting
npm run lint               # oxlint only
npm run typecheck          # types only
npm run test:unit          # unit tests only (fast)
npm run test:e2e           # Playwright e2e
npm run verify:non-browser # complete gate except Playwright
```

## Repository layout & boundaries

- `apps/web` — the Preact + Vite browser game (CloudFront, private S3, hash routing).
- `apps/admin` — the desktop-first private Control Room (managed host + tailnet).
- `services/api` — the TypeScript HTTP backend (DynamoDB, Lambda Web Functions).
- `services/admin` — the loopback-only adapter over sanctioned referee scripts.
- `services/api/src/elixir-oauth.ts` — Sign in with Elixir, Drop's only Elixir client.
- `packages/contracts` — shared request/response types.
- `packages/game-data` — the committed `cards.json` snapshot.
- `infra` — CloudFormation.

These boundaries are enforced by the project's **golden rules** — the full text
lives in [`AGENTS.md`](./AGENTS.md) and is the one place they are stated. The two
that bite contributors most: do not import service implementation files across
workspaces, and **runtime CR context comes through the Elixir Integration API**. Only the
manual host card refresher calls Supercell directly.

## Conventions

- **Match the surrounding code** — its naming, idioms, and comment density.
- **Glyphs** come from lucide-static via `apps/web/src/components/Icon.tsx`; don't
  hand-type arrows or symbols.
- **Card UI** uses `apps/web/src/components/CardChrome.tsx` and
  `lib/card-rendering.ts`; don't hand-roll card art/name/cost.
- **Honor reduced motion** (both the OS setting and the in-app toggle) for any
  animation.
- **Add or update tests** when you change shared logic, scoring, storage, or
  mobile gameplay controls.
- **Update the docs** when you make a product or architecture decision:
  `GAMES.md` for mechanics, `SPEC.md` for architecture, `AGENTS.md` for the
  working guide. [`AGENTS.md`](./AGENTS.md) holds the canonical doc map.
- **No curated deck data.** New modes work from `cards.json` facts only — no
  `decks.json`, archetype lists, or "real deck" dependencies. The rationale is in
  [`GAMES.md`](./GAMES.md) → "Current product constraint".

## How changes land

Since 2026-09-26 `main` takes only pull requests, rebase-merged once the
`validate` check (`verify.yml`) is green; no approval is required and nobody
bypasses it. Maintainers and scheduled runs branch, push and
auto-merge (`AGENTS.md` → "Landing changes"). After the merge, `Validate Main`
must succeed before the exact merged head can enter the serialized deployment
workflow.

### Dependency updates

Dependabot (`.github/dependabot.yml`) opens weekly npm and monthly GitHub
Actions pull requests. For a minor or patch update,
`.github/workflows/dependabot-automerge.yml` arms
`gh pr merge --auto --rebase --delete-branch` (Jamie, 2026-11-02). The same
`validate` check and ruleset decide the merge. The workflow reads the update
type with `dependabot/fetch-metadata`, which reports a group's highest semver
change, so one major in the `minor-and-patch` or `vitest` group keeps the whole
pull request out. A major, or a type it cannot read, is left for a person. The
workflow runs on `pull_request` with `contents` and `pull-requests` write
raised for its one job. It never uses `pull_request_target`, never checks out
the pull request, and runs only for Dependabot's own pushes;
`scripts/test-workflows.sh` enforces all three.

Two consequences:

- **Behind `main`, auto-merge waits.** The ruleset requires the branch to be up
  to date, so an armed pull request stops at "behind" whenever `main` moves.
  Dependabot rebases its own branch only on a conflict, on its next scheduled
  run, or on a `@dependabot rebase` comment. Use the comment. Do not use
  `gh pr update-branch`: Dependabot stops maintaining a branch that someone
  else has pushed to, and the workflow ignores pushes that are not
  Dependabot's.
- **The merge does not start a deploy, so a catch-up does.** GitHub attributes
  an auto-merge armed with the workflow's `GITHUB_TOKEN` to that token, and
  events from that token start no workflows: no push event starts
  `Validate Main` for a Dependabot merge commit, and a validation that token
  dispatched raises no `workflow_run` event, so `Build and Deploy` does not
  follow it either (seen on b4b7811, 2026-11-02). `workflow_dispatch` is the
  one event that token can still start, so on an hourly cron
  `.github/workflows/main-catch-up.yml` takes the step the head of `main` is
  missing: with no `Validate Main` run ten minutes after landing, it
  dispatches one; ten minutes after that validation passes, when the head
  has no `production-head-<sha>` marker (only a finished promotion uploads
  one) and no deploy run for it is waiting, running or failed, it dispatches
  `Build and Deploy`, which still refuses a SHA `Validate Main` has not
  passed. A deploy run that ended green as superseded does not count as a
  deploy of the head. A failed validation or deploy waits for a person.
  GitHub starts scheduled workflows late, here often by hours, so a
  dependency update reaches production two catch-up runs after it merges:
  usually the same day, sooner if another merge lands. A GitHub App token stored as a Dependabot
  secret would restore the push trigger itself; that is a credential change
  for Jamie.

If you do not have push access, the fork-and-pull-request path is the way in:

- Fork, branch in your fork, keep the change focused, and describe what and why.
- `.github/workflows/verify.yml` runs the same gate on your PR, with no secrets.
- Run the local gate from the table above; CI supplies the authoritative remote
  matrix.
- Screenshots or a short clip help for any visual change.

## Reporting bugs & ideas

Open a GitHub issue, or bring it to the
[Elixir Drop Discord](https://discord.gg/SdvKfJW5kA). Include steps to
reproduce, what you expected, and what happened (browser/device helps).

Thanks for helping people learn their elixir costs a little faster. ⚡
