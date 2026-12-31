# Pretty Please Print

[![CI](https://github.com/danileau/prettypleaseprint/actions/workflows/ci.yml/badge.svg)](https://github.com/danileau/prettypleaseprint/actions/workflows/ci.yml)
[![Licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-blue.svg)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/self--hosted-docker%20compose-2496ed)](docs/deployment.md)
[![Stars](https://img.shields.io/github/stars/danileau/prettypleaseprint?style=flat)](https://github.com/danileau/prettypleaseprint/stargazers)
[![Forks](https://img.shields.io/github/forks/danileau/prettypleaseprint?style=flat)](https://github.com/danileau/prettypleaseprint/network/members)

**Invite-only 3D print requests for a small office.** One person owns the
printer. Everyone else uploads a model, says what they are hoping for, and
follows it through the print stages on a board — instead of asking in a
corridor and then wondering.

Self-hosted, Docker Compose, no accounts anywhere but your own machine. Five
people and one printer is the size it is built for, and it is honest about
that: there is no multi-tenancy, no billing, and no queue theory.

## What it looks like

| The rail — every request as a ticket, scoped to who may see it |
| :-- |
| ![The backlog board](docs/screenshots/board.png) |

| A ticket, with the actual uploaded geometry | The printer owner's queue |
| :-- | :-- |
| ![Story detail with the 3D viewer](docs/screenshots/story.png) | ![The admin queue](docs/screenshots/queue.png) |

## What it does

- **Invite-only.** There is no public sign-up. A `User` row cannot come into
  existence without a pending invitation, enforced in a single hook that every
  authentication method goes through.
- **Or sign in with what you already have** — optionally, through an OpenID
  Connect provider (Authentik, Keycloak, VoidAuth, Authelia…), instead of or
  beside the password. Still invite-only by default: the provider replaces the
  password, not the guest list. See
  [Single sign-on](docs/authentication.md#single-sign-on).
- **Upload a model** — `.stl` or `.3mf`, validated against its actual bytes
  rather than its filename, measured for its bounding box, stored on disk
  and never in the web root.
- **Or paste a link instead** — where the printer owner has switched it on, a
  request can start from a [Printables](https://www.printables.com) link: the
  app lists the model's `.stl` and `.3mf` files, you pick one, and the server
  fetches it. It is then held to exactly what an upload is, and the ticket
  links back to the model's page. Off by default, because it makes the server
  call somebody else's — see
  [Importing from a link](docs/deployment.md#importing-from-a-link).
- **Follow it on a board** — Requested → Accepted → Printing → Delivery, one
  step at a time, forwards only. Or Declined, with a reason. Marking it **Done**
  takes it off the board while keeping it in *My orders*, so the rail carries
  only what is still moving.
- **Withdraw your own request** any time before it reaches the bed — while it
  is Requested, Accepted or Declined, but not once it is Printing. The ticket,
  the conversation and the uploaded file go with it. Plans change; unwanted
  prints waste filament.
- **Print an old request again, differently if you like** — re-queue any past
  ticket of yours (a test print that worked, a declined one you have fixed) as
  a fresh request, without hunting down and re-uploading the file. It opens the
  request form filled in with what you asked for last time, so the material,
  colour, quantity and print settings can change before it is sent. The model
  is copied server-side, so the two tickets own independent files.
- **See what each person has sent** — the printer owner picks one person or
  several at `/admin/prints` and gets everything they have uploaded, in any
  state. Each member on the guest list links straight to theirs.
- **Say how much it matters** — a request carries a priority (low, medium,
  high). The printer owner's queue lists the urgent ones first, and the
  requester or the owner can change it on the ticket while it is still on the
  rail. It orders the queue; it does not book the printer.
- **Note print settings** — an optional free-text field on a request for the
  slicer specifics that come with some files (layer height, infill, supports,
  temperatures). The printer owner sees them on the ticket, so they do not
  become a back-and-forth, and a re-print keeps them.
- **Browse your history** — a dedicated `/history` view of the prints that have
  left the rail (delivered, done, declined), filterable by status, material and
  when, with **Print again** on every row. It is where you go to re-run an old
  job.
- **Hear about it by email, if you like** — where the host has set up mail,
  whatever lands in your Activity panel is also sent to your inbox: a new
  request, a ticket moving, a comment. Each person can switch it off on their
  profile. The printer owner has a **Mail** page that sends a test message and
  shows every email the app sends, as it is sent.
- **Talk on the ticket** — a conversation thread per request, so "can you do it
  in teal" lives with the model rather than in a chat app.
- **Owner-managed benefits** — the "what's in it for you" tips are the printer
  owner's to define at `/admin/benefits`, and the ones they mark *preferred* are
  starred on the upload form so people know what the owner actually wants. Editing
  or retiring a benefit never rewrites a past request's tip.
- **Owner-managed materials and colours** — the printer owner decides what is
  currently on the shelf at `/admin/catalog`, including display order, solid
  or gradient swatches, and a rainbow “whatever” option. Turning off, renaming,
  or removing an entry changes future requests without rewriting old tickets.
  See **[Materials and colours](docs/material-catalog.md)**.
- **Revoke access when someone leaves** — suspends the account, signs them out
  everywhere and refuses new sign-ins, while keeping their tickets, comments
  and history. Reversible, and audited.
- **See the actual geometry** — the uploaded mesh rendered in the browser,
  auto-framed, drag to rotate.
- **An audit trail** of everything that changes who can get in or what happens
  to someone's model, readable at `/admin/audit`, never edited or deleted.
- **Ask for features, triaged like the backlog** — a parallel "frr" board at
  `/frr` where anyone files a feature request (title, priority, category) and
  the owner moves it through the same stages, conversation, notifications and
  audit trail a print goes through. Its own tables; the print flow is untouched.
  See **[Feature requests](docs/feature-requests.md)**.
- **Drive it over HTTP** — every ticket, transition, comment and notification
  is a JSON endpoint, described by an OpenAPI 3.1 document and callable from a
  Swagger console at `/docs`. Same session, same scope, same audit trail as the
  UI; the rules live in one place, so the API cannot enforce less than the
  board does. See **[the API](docs/api.md)**.
- **Open a model straight in the slicer** — one click on a ticket hands the
  model to a slicer running on your own machine: PrusaSlicer by default, or
  OrcaSlicer, ElegooSlicer, Bambu Studio or Cura. A small helper the printer
  owner installs once does the fetch, because PrusaSlicer's own deep link
  refuses any host but Printables; it has an installer for Linux and one for
  Windows. The link carries its own short-lived credential, so nothing secret
  sits in the helper's config.
  See **[Open in PrusaSlicer](docs/prusaslicer.md)**.
- **Or just take the file** — a plain download on every ticket, for a machine
  without the helper, a phone, or a slicer the helper does not know. Same
  permissions as the ticket, and recorded when the bytes go to somebody other
  than the person who uploaded them.

## Requirements

| | |
| --- | --- |
| Host | anything that runs Docker Compose on **`linux/amd64`** — a NAS, an x86 VPS, a spare laptop. **Not arm64.** The published `ppp-app` and `ppp-migrate` images are built for amd64 only, and a second architecture would have to be verified rather than merely built — the suites are this project's contract, and running them twice is not a commitment it makes. An arm64 host (a Pi 5, an Ampere VPS, an Apple Silicon Mac) fails at `docker compose pull` with `no matching manifest for linux/arm64`. |
| Memory | ~1 GB for the whole stack (app, Postgres) |
| Disk | small — the database is megabytes; uploads are capped at 250 MB each |
| TLS | **required.** The app refuses to start on plain `http://` in production, and passkeys need a secure context |
| Mail | **optional.** Nothing needs it — see [Mail is optional](docs/authentication.md#mail-is-optional--genuinely) |

## Quick start

```bash
git clone https://github.com/danileau/prettypleaseprint.git && cd prettypleaseprint
cp .env.docker.example .env.docker
```

Edit `.env.docker` — generate the two secrets and say who the admin is:

```bash
BETTER_AUTH_SECRET="$(openssl rand -base64 32)"
DB_PASSWORD="$(openssl rand -hex 24)"
ADMIN_EMAIL="you@example.org"
ADMIN_NAME="Your Name"
```

**Leave `APP_URL` and `PASSKEY_RP_ID` at the example's localhost values for
now.** They are what Better Auth derives cookie scope and the WebAuthn relying
party from, so setting them to a public hostname and then running on
`http://localhost:3000` gives you a stack you cannot sign into: the browser
sends an origin the app does not trust, and receives a `__Secure-` cookie it
discards over plain HTTP. Set them when you deploy — see
**[docs/deployment.md](docs/deployment.md)**.

Then bring it up. This build-from-source variant publishes ports and catches
mail locally, which is what you want for a first look:

```bash
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.build.yml \
  -f docker-compose.test.yml --profile mailcatcher up -d --build
```

The migrator prints a **one-use link** for the admin to choose a username and
a password. Read it, and open it within thirty minutes:

```bash
docker compose --env-file .env.docker -f docker-compose.prod.yml logs migrate
```

Then invite the office from `/admin/invites`. For a real deployment behind a
reverse proxy, see **[docs/deployment.md](docs/deployment.md)**.

> There is deliberately no `ADMIN_PASSWORD`. A password in an env file is also
> in `docker inspect`, in the shell history that wrote it, and in every backup
> of the host — still valid months later. A link that expires in half an hour
> is a smaller thing to leak.

## Configuration

Everything is environment variables, read from `.env.docker`. The full file
with commentary is [`.env.docker.example`](.env.docker.example).

| Variable | Required | What it does |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | **yes** | Signs session cookies. `openssl rand -base64 32`. Losing it invalidates every session. |
| `DB_PASSWORD` | **yes** | Postgres password. Baked into the data directory on first start — see [Restore](#restore). |
| `APP_URL` | **yes** | The origin the browser sees, including scheme. Cookies, invitation links and the WebAuthn relying party derive from it. Must be `https://` in production. |
| `PASSKEY_RP_ID` | **yes** | Registrable domain, no scheme or port. **Permanent** — changing it kills every enrolled passkey. |
| `PASSKEY_RP_NAME` | | Shown in the browser's passkey prompt. The owner changes it under **Settings**; set here, it is pinned and locked there. |
| `ADMIN_EMAIL` / `ADMIN_NAME` | **yes** | The first admin, the printer owner, created on first start. More are made on the guest list, where the owner can also hand the printer over. |
| `DATA_ROOT` | | Where the database and uploads live on disk. Default `./data`. |
| `SMTP_URL` | | SMTP transport, e.g. `smtps://user:pass@host:465`. **Leave unset and the app still works** — links are shown to the admin to hand over and notifications stay in the app. Test it from the owner's **Mail** page. |
| `RESEND_API_KEY` | | Alternative to `SMTP_URL`; takes precedence. |
| `MAIL_FROM` | | The address mail is sent as. Must be one your mail account may use. The name beside it is the owner's to change under **Settings** (none until they do), unless this is written `Name <address>`. See [Setting up mail](docs/deployment.md#setting-up-mail). |
| `TRUST_PROXY_HEADERS` | | Which header carries the client address: `false` (trust nothing, the default), `true` (left-most `X-Forwarded-For`), or `cloudflare` (`CF-Connecting-IP`). See [the reasoning](docs/deployment.md#why-trust_proxy_headers-is-a-separate-switch). |
| `HIBP_DISABLED` | | `true` disables the breach check. Only for a host with no outbound internet — it fails closed, so without it nobody could register. |
| `AUTH_METHODS` | | How people sign in: `local` (username/password and passkeys — the default), `oidc`, or `local,oidc`. See [Single sign-on](docs/deployment.md#single-sign-on) before changing it. |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | with `oidc` | The provider, and this app's client there. The redirect URI to register is `<APP_URL>/api/auth/callback/oidc`. |
| `OIDC_NAME` | | What the button calls it: "Sign in with *the office login*". |
| `OIDC_SIGNUP` | | `invite` (default — an invitation is still required) or `open` (anyone the provider signs in gets an account). |
| `OIDC_PROMPT` | | `login` makes the provider ask for credentials every time. For shared machines. |
| `IMPORT_SOURCES` | | `printables` lets a request start from a Printables link instead of an upload. **Off when unset**, unless the owner switches it on under **Settings**; set here — even to `""`, which pins it off — it is locked there. Needs outbound HTTPS, and a misspelt value stops the app. See [Importing from a link](docs/deployment.md#importing-from-a-link). |
| `SOURCE_URL` | | Where this instance's source lives, shown in the footer and on `/about`. **Change it if you modify the code** — see [Licence](#licence). Defaults to the upstream repository. |
| `PPP_REGISTRY` / `PPP_TAG` | | Which published image to run. Pin `PPP_TAG` to a release (`v0.5.0`) or a commit SHA; either is also how you roll back. |
| `CF_TUNNEL_TOKEN` | | Connector token for `docker-compose.tunnel.yml`, from Cloudflare Zero Trust. A credential: anything holding it can serve the hostnames routed to that tunnel. See [Deploying behind a Cloudflare Tunnel](docs/deployment.md#deploying-behind-a-cloudflare-tunnel). |

## Deploying

The short version: pull a published image, put a reverse proxy in front, point
`DATA_ROOT` at real storage.

```bash
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.proxy.yml up -d
```

On a connection whose public address is not yours to keep — a dynamic one, or
none at all — `docker-compose.tunnel.yml` replaces the reverse proxy with a
Cloudflare Tunnel connector that dials *outward*, so there is no port to
forward and no `A` record to keep current. See
[Deploying behind a Cloudflare Tunnel](docs/deployment.md#deploying-behind-a-cloudflare-tunnel).

`docker-compose.prod.yml` **consumes** images rather than building them, so a
deployment needs no source tree and no toolchain, and what runs there is
byte-for-byte what CI tested and signed. It publishes **no host ports at all** —
each overlay adds only what its context needs.

Every merge to `main` publishes images tagged with the commit SHA and `latest`;
every `v*` tag publishes that same commit under its version. Pin `PPP_TAG` to a
release if you want to move deliberately, or to a SHA if you want to follow
`main` closely.

The images are named `ppp-app` and `ppp-migrate` — after the project's old
short name, kept deliberately because they are a deployment interface. Renaming
them would break every pinned `PPP_TAG` in exchange for nothing.

The images are **public**, so a deployment needs no registry credential at all.
`scripts/deploy-wizard.sh` reflects that: run it without a token and it lists
releases, which is the right menu for most deployments; give it a
`read:packages` token and it lists every published image including SHA builds.
That token is optional, is never stored, and is only needed because GitHub
gates the package *listing* API even for public packages.

`scripts/deploy-wizard.sh` is the way to move between versions: it lists what is
published, shows the upgrade notes of every release you are about to cross and
asks whether you have read them, cosign-verifies before swapping, health-checks
after, and rolls back on its own if the new image does not come good. It is a
single file you copy onto the host — copy it again when you upgrade, since it
does not update itself. See **[docs/deployment.md](docs/deployment.md)**.

Releases themselves are cut with `scripts/release-wizard.sh`, from a checkout:
changelog, version, full local test, pull request, tag, images, GitHub release,
with a question before each step that cannot be undone. See
**[Cutting a release](docs/development.md#cutting-a-release)**.

## Backup and restore

### Back up

Everything that matters is under `DATA_ROOT` plus one file:

| | |
| --- | --- |
| `$DATA_ROOT/db/` | Postgres — accounts, tickets, comments, the audit trail |
| `$DATA_ROOT/uploads/` | the uploaded `.stl` / `.3mf` files, as plain files |
| `$DATA_ROOT/models/` | **only if you have not migrated yet** — the old object store's data directory. Plain `tar` cannot read it usefully; see [Deployment](docs/deployment.md). |
| `.env.docker` | the secrets. **Not** under `DATA_ROOT`, and not in the repo. |

On ZFS, one recursive snapshot of the parent dataset captures all three:

```bash
zfs snapshot -r storage/applications/ppp@$(date +%F)
```

That snapshot is *crash-consistent*, not clean — Postgres replays its WAL on
start and recovers, which is fine and is what it is designed for.

**Without ZFS, do the file copy from inside a container.** The Postgres data
directory is mode `700` owned by uid `70`, so a `tar` or `cp -a` as your own
user cannot even read it, and one run with `sudo` that loses ownership produces
an archive Postgres will refuse to start from:

```bash
docker compose --env-file .env.docker -f docker-compose.prod.yml down
docker run --rm -v "$DATA_ROOT:/data:ro" -v "$PWD:/backup" alpine \
  tar czf /backup/ppp-$(date +%F).tgz -C /data .
```

Either way, take a logical dump alongside it — it restores into *any* Postgres,
not only back onto this data directory, and it needs no root:

```bash
docker exec ppp-db pg_dump -U ppp -Fc ppp > ppp-$(date +%F).dump
```

### Restore

```bash
# 1. stop the stack — never restore under a running Postgres
docker compose --env-file .env.docker -f docker-compose.prod.yml down

# 2. put the data back (ZFS rollback, or extract the archive)
zfs rollback storage/applications/ppp/data/db@2026-08-23
zfs rollback storage/applications/ppp/data/models@2026-08-23
#   without ZFS, from the container-made archive:
#   docker run --rm -v "$DATA_ROOT:/data" -v "$PWD:/backup:ro" alpine \
#     sh -c 'rm -rf /data/db /data/models && tar xzf /backup/ppp-2026-08-23.tgz -C /data'

# 3. bring it up; the migrator applies any pending migrations
docker compose --env-file .env.docker -f docker-compose.prod.yml up -d
docker compose --env-file .env.docker -f docker-compose.prod.yml ps
```

Restoring from a logical dump instead, onto a running stack:

```bash
docker exec -i ppp-db pg_restore -U ppp -d ppp --clean --if-exists < ppp-2026-08-23.dump
```

### When it goes wrong

Both of these were confirmed by actually doing it, not by reasoning about it.

**`DB_PASSWORD` must be the one the restored data was created with.** Postgres
stores the password inside the data directory and ignores `POSTGRES_PASSWORD`
once that directory exists. Get it wrong and the symptoms point everywhere
except the cause:

| what you see | |
| --- | --- |
| `ppp-db` | **healthy** — this is the misleading part |
| `ppp-app` | never starts, so it logs nothing at all |
| `ppp-migrate` | `Error: P1000: Authentication failed against database server` |

So look in the **migrator's** logs, which is the one place nobody thinks to
check because it is the container that is supposed to exit:

```bash
docker compose --env-file .env.docker -f docker-compose.prod.yml logs migrate
```

Nothing is damaged by getting this wrong — the wrong password is refused, not
destructive. Put the right one back and everything returns. This is the main
reason `.env.docker` belongs in the backup.

**`BETTER_AUTH_SECRET` is not recoverable, and costs one sign-in.** Restore
without it and every existing session cookie stops validating — a held cookie
goes from `200` to a `307` back to the sign-in page. Nobody is locked out:
passwords and passkeys are untouched, and everyone simply signs in again.

## Troubleshooting

**502 from the reverse proxy, nothing in the app's logs.**
The proxy cannot reach the container. If you route by container name over a
shared Docker network, check both are still on it — updating a proxy that is
itself a managed app recreates its container and silently drops the
attachment:

```bash
docker network inspect npm-proxy --format '{{range .Containers}}{{.Name}} {{end}}'
docker run --rm --network npm-proxy curlimages/curl -sS -m 5 http://ppp-app:3000/api/health
```

**`unauthorized` when pulling the images.**
The published images are public, so this should not happen — check the tag
exists before assuming it is an auth problem:

```bash
docker manifest inspect ghcr.io/danileau/ppp-app:v0.5.0
```

On a **fork** with private packages you do need a credential, and it must be a
*classic* token with **`read:packages`** and nothing else — that scope is
nested under `write:packages` in the checkbox list, which is easy to scroll
past. Fine-grained tokens do not work with ghcr.io at all. Check what yours
carries:

```bash
curl -sSI -H "Authorization: Bearer $TOKEN" https://api.github.com/user | grep -i x-oauth-scopes
```

**The certificate will not issue.**
ACME HTTP-01 validation goes to whatever the public DNS record points at. If
that is still your web host rather than your proxy, the challenge is answered
by the wrong machine and nothing you change locally will help. Check where the
name actually resolves, and what answers there:

```bash
dig +short your.host.example
curl -sS -D - "http://your.host.example/.well-known/acme-challenge/probe" | head -5
```

Behind Cloudflare's proxy, visitors see Cloudflare's certificate regardless, so
an **Origin Certificate** plus SSL mode *Full (strict)* removes ACME from the
picture entirely.

**Every page loads and nothing works — sign-in included.**
Cloudflare's **Rocket Loader** rewrites every `<script>` to load through its own
deferred loader, and the rewritten tags do not carry the per-request CSP nonce
this app's `script-src` requires. Hydration never happens, so no client-side code
runs: the pages render from server HTML and look perfectly normal, but the
sign-in form, the upload progress bar, the 3D viewer and the Activity menu all do
nothing. The console shows CSP violations; the app's own logs show nothing at
all, because the requests never reach it. Turn Rocket Loader off, globally or
with a Configuration Rule scoped to the hostname — see
[deployment](docs/deployment.md). Auto Minify and Brotli are fine.

**Audit rows have no IP address.**
`TRUST_PROXY_HEADERS` is unset or `false`, so nothing is trusted. Behind
Cloudflare set it to `cloudflare` — not `true`, because Cloudflare *appends* to
`X-Forwarded-For` and the left-most entry there is whatever the client sent.
Behind a proxy that replaces the header, `true`. Set either only if the app
cannot be reached without going through that proxy.

**The bootstrap link expired.**
Re-run the migrator; it prints a fresh one, and keeps doing so until a password
is actually set. It never resets an existing password.

```bash
docker compose --env-file .env.docker -f docker-compose.prod.yml up -d migrate
docker compose --env-file .env.docker -f docker-compose.prod.yml logs migrate
```

**Nobody can register, and the error mentions a breach check.**
The password check calls `api.pwnedpasswords.com` and fails closed. If the host
has no outbound internet, set `HIBP_DISABLED=true` — and only then.

## Documentation

| | |
| --- | --- |
| **[Authentication](docs/authentication.md)** | invite-only registration, passwords, passkeys, resets, and why each decision went the way it did |
| **[Architecture](docs/architecture.md)** | the viewer, upload validation, decisions taken against the design handoff, and the file layout |
| **[Deployment](docs/deployment.md)** | containers, reverse proxies, the deploy wizard, TLS, first run |
| **[Materials and colours](docs/material-catalog.md)** | the owner-managed catalogue behind the request form |
| **[Feature requests](docs/feature-requests.md)** | the `/frr` track — file a request, triage it exactly like the print backlog |
| **[The API](docs/api.md)** | the JSON surface, bearer tokens, the OpenAPI document and the console at `/docs` |
| **[Open in PrusaSlicer](docs/prusaslicer.md)** | the one-click "send to the slicer" bridge, the helper on Linux and Windows, other slicers, and why the deep link cannot be used |
| **[Development](docs/development.md)** | stack, local setup, the verification suites, the full local run, CI, crediting contributors, cutting a release |
| **[Translation](docs/i18n.md)** | how the catalogue works, adding a key, what the browser is sent, and adding a language |
| **[Security audit](docs/security-audit.md)** | the OWASP Top 10 assessment, findings, and residual risk accepted |
| **[Security policy](SECURITY.md)** | how to report a vulnerability |
| **[Contributing](CONTRIBUTING.md)** | the thirteen suites are the contract; what a good change looks like |
| **[Changelog](CHANGELOG.md)** | what changed in each release |

## Security

Invite-only enforced in one hook across every authentication method. Passwords
are ≥10 characters and refused if they appear in a known breach corpus.
Authorisation answers **404, not 403**, for a resource you may not see — a 403
confirms it exists. CSP carries a per-request nonce. Every access and content
change is audited.

Session cookies are `HttpOnly`, `SameSite=Lax` and `__Secure-` prefixed, with
cookie caching deliberately off so sign-out is immediate. A session is worth
**twenty idle minutes**, not a month: the window used to renew itself on every
visit, which meant a captured cookie on a shared desk was good more or less
indefinitely. Twenty minutes is only humane because passkeys are here, and
signing back in is a touch.

Shortening it limits how long a stolen cookie is useful but not whether it is
useful *now*, so the four actions that outlive a session — inviting somebody,
re-sending an invitation, minting a password-reset link, revoking or restoring
access — ask for the passkey or the password again if the current sign-in is
more than five minutes old. That is the one control on the list a copied cookie
cannot satisfy.

The full assessment, including what was found and fixed and what is knowingly
accepted, is in [docs/security-audit.md](docs/security-audit.md). To report
something, see [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. The thirteen verification suites in
`scripts/` are the contract — `verify:models`, `verify:auth`, `verify:sso`, `verify:upload`,
`verify:import`, `verify:queue`, `verify:frr`, `verify:benefits`, `verify:catalog`, `verify:settings`, `verify:api`,
`verify:passkey` and `probe:security`. All but `verify:models` run in CI against the built
container image rather than a dev server. If a change makes one fail, that is the
change talking.

See [docs/development.md](docs/development.md) to get set up.

## Licence

[AGPL-3.0-or-later](LICENSE). Self-host it, fork it, change it, run it for your
office — all of that is yes, and free.

The app carries a **Source · AGPL-3.0** link in its footer. That is section 13
made real: if you modify the code, point `SOURCE_URL` at your own repository.
Leaving it aimed at upstream is worse than removing it, because it looks like
compliance while offering source that is not what is running.

The one condition is the point of the licence: **if you modify it and let people
use your version over a network, you have to offer them your source.** Not a
courtesy, a term. It covers the case a plain GPL misses — running a modified
version as a service without ever distributing a copy — which is exactly how
web software gets taken private.

What that does and does not mean:

- **Running it unmodified obliges you to nothing.** Deploy it for your office,
  never touch the code, and there is nothing to publish and nobody to tell.
- **Modify it and let others use it, and those users can ask for your source.**
  Note *others* includes your own colleagues — §13 counts anyone interacting
  over a network, not just paying customers. In practice that is easy: point
  them at your fork.
- **Selling it is allowed.** No open source licence forbids commercial use, and
  this one does not either. Sell support, sell hosting, sell it outright — your
  users just get the source too.
- **Modification nobody else touches is unconstrained.** Hack on it locally, on
  your own, forever, and the clause never bites.

The asymmetry is deliberate: the licence asks for reciprocity from those who
benefit publicly, and nothing from those who merely use it.

If your organisation's policy forbids AGPL software — some do, blanket-style —
you are welcome to ask about other terms.

Built from the design handoff in `Pretty Please Print/`, which is why story refs
read `PPP-104` and the copy sounds like a diner.
