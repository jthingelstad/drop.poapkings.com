# Drop Control Room

The Control Room is the private, desktop-first operations surface for Elixir
Drop. It runs only on the fixed host, binds to `127.0.0.1`, and is published to
Jamie through Tailscale Serve. It is not part of the public web build and has no
public route.

The center column is a searchable player directory. The wide workspace on the
right holds filterable run history, full retained submission/evidence JSON,
profile and Clash context, badges, referee decisions, and ranked-access state.
Run rows support individual or select-filtered bulk review. The bulk tray uses
the same decision and player-reason vocabulary as the single-run inspector,
requires a second confirmation, caps one request at 200 unique runs, and invokes
`referee-decide.mjs` separately for every run. Successful and failed items are
reported independently; failed items remain selected for correction or retry.
Practice rows are intentionally not selectable because no referee evidence is
retained for them.

Three deliberately separate capabilities feed it:

- Referee evidence, run decisions, and ranked access always invoke the
  sanctioned `scripts/referee-*.mjs` under `referee-read`, preserving their
  pseudonymous output, validation, immutable decision history, and reversible
  overlays.
- Account details invoke only `services/admin/scripts/control-*.mjs` under
  `drop-control`, and only to read: email/profile/CR snapshot fields and the
  `CONTROL#` audit events of corrections made before 2026-11-14. Nothing about
  who a player is can be edited here. The name, the picture and the Clash
  Royale player tag all come from the player's Elixir account at each sign-in,
  so a correction belongs on Elixir. Email is visible but cannot be edited.
  The `elixir-drop-control` role holds no write grant: the
  `TransactWriteItems` grant the retired profile correction used is gone.
- Player Updates invoke `scripts/player-updates.mjs`. The CLI reads a
  dedicated bearer token from the repository's mode-0600 `.env` and calls the
  API directly, so the Control Room needs no AWS session for this action. It
  lists published copy and provides one immediate-publication form for bounded
  inline Markdown; it has no draft or approval workflow.

## Local development

Use Node 24 and two terminals:

```sh
DROP_ADMIN_DEV_BYPASS_IDENTITY=1 AWS_PROFILE=referee-read DROP_ADMIN_ACCOUNT_PROFILE=drop-control AWS_REGION=us-east-1 npm run start:admin
npm run dev:admin
```

Build both pieces with `npm run build:admin`. Install or refresh the fixed-host
launch agent with `npm run install:admin` under Node 24. On Homebrew hosts the
installer records the stable `opt/node@24` executable instead of a versioned
`Cellar` path, so a patch upgrade cannot strand the next launch. It fails closed
if that stable executable is missing or is not Node 24. The service defaults to
port `8780`; the Vite dev server on `8781` proxies `/api` to it.

The managed host's AWS config keeps its remaining AWS capabilities visibly
separate:

```ini
[profile drop-control]
role_arn = arn:aws:iam::<account>:role/elixir-drop-control
source_profile = elixir-drop-source
role_session_name = elixir-drop-control-room
region = us-east-1

```

Updates publishing does not use this AWS configuration. The Updates CLI and
Control Room share `ELIXIR_DROP_UPDATES_PUBLISH_TOKEN` from the repository's
mode-0600 `.env` and send it only to the HTTPS API publish route.

## Security boundary

- The service refuses non-loopback binds.
- Production requires the exact `Tailscale-User-Login` configured in
  `DROP_ADMIN_ALLOWED_LOGIN` (default `jthingelstad@github`).
- Every request, static files and `/healthz` included, must name an allowed
  host in its `Host` header or it is refused with HTTP 421 before identity is
  read. The loopback names (`127.0.0.1`, `localhost`, `[::1]`, any port) are
  always allowed. By default, with nothing configured, so is any name under
  `.ts.net`, which is what Tailscale Serve presents. To narrow that to the
  host's own name, set `DROP_ADMIN_ALLOWED_HOSTS` to a comma-separated list of
  hostnames, each with an optional port (`host.example.ts.net` or
  `host.example.ts.net:8443`); a name with no port matches at any port. The
  installer does not write this variable: Tailscale Serve is configured
  outside the repository, so the installer cannot know the name. A bare
  tailnet IP or a short machine name is not allowed unless listed.
- Identifiers and free text from a request reach the referee and Updates
  scripts as arguments, so neither may start with a hyphen.
- State-changing requests require a process-random CSRF token and same-origin
  `Origin`/`Referer` proof.
- CSP denies third-party connections, embedding, and remote assets.
- The launch agent uses `AWS_PROFILE=referee-read` for referee actions and sets
  `DROP_ADMIN_ACCOUNT_PROFILE=drop-control` only for the account-support child
  scripts. The referee response still contains no email or raw subject.
- The Updates token authorizes only `POST /admin/updates`; the CLI never logs it,
  and validation plus the DynamoDB write stay inside the API Lambda.
- The account role is projection- and attribute-bounded. It cannot read sign-in
  links, Elixir identity pointers, poll sessions, referee evidence, runs, or secrets; cannot change email,
  XP, scores, or history; and has no delete action.
- Run evidence includes the exact retained transcript. Signed run tokens,
  authorization, raw account subjects, IP addresses, raw user agents, and the
  telemetry pepper never enter the browser response.
- Its explicit `PATH` includes the stable installed Node 24 directory so the AWS
  profile's credential process works in launchd's otherwise minimal environment.
- Private rationales remain in referee partitions and never become public
  player copy. Player-visible exclusion language continues to come from the
  approved categorical reason codes in the public API.

Tailscale Serve is deliberately configured outside the repository because its
state belongs to the fixed host. Verify `tailscale serve status --json` after
installation and ensure the selected HTTPS listener is absent from
`AllowFunnel` before calling the Control Room private.
