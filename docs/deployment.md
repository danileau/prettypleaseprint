# Running and deploying

[← back to the README](../README.md)

## Running it in containers

The dev stack (`docker-compose.yml`) runs Postgres and Mailpit while the app runs
on the host under `npm run dev`. That is the loop for building. Model files go to
`./data/uploads`; there is no storage service to run.

`docker-compose.prod.yml` runs **everything**, including the app, and is also
the basis for deployment:

```bash
cp .env.docker.example .env.docker      # then fill in the secrets
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.build.yml \
  -f docker-compose.test.yml --profile mailcatcher up -d --build
```

App on :3000, Mailpit on :8025 — every invitation and sign-in link lands there,
so the whole flow is clickable without a mail server.

Six compose files, each with one job:

| File | Job |
| --- | --- |
| `docker-compose.yml` | dev infrastructure only — the app runs on the host under `npm run dev` |
| `docker-compose.prod.yml` | the full stack, **consuming published images**. Publishes no host ports. |
| `docker-compose.build.yml` | puts the build context back, for local work and CI |
| `docker-compose.test.yml` | publishes the ports a local run and the host-side suites need |
| `docker-compose.proxy.yml` | the proxy network, for any deployment behind a reverse proxy |
| `docker-compose.tunnel.yml` | a Cloudflare Tunnel connector, for a deployment with no inbound path at all |

`prod` consumes rather than builds on purpose: a deployment then needs no
source tree and no toolchain, and what runs there is byte-for-byte what CI
tested. It also publishes **no host ports at all** — each context adds only
what it needs, so nothing is exposed by default.

`--env-file` is not optional — compose reads `.env` for `${...}` interpolation,
and `.env` here belongs to the host-side dev workflow.

Three images come out of one `Dockerfile`. The **migrator** runs
`prisma migrate deploy` and the seed, then exits; the app waits on
`service_completed_successfully`, so a deploy can never serve against an
unmigrated schema. The **runner** is the slim runtime — standalone Next output,
non-root, with a healthcheck.

To run the verification suites against the containerised app, add
`-f docker-compose.test.yml`, which publishes Postgres and Mailpit's SMTP port so
the host-side scripts can reach them. **Never apply that overlay on a deployed
host** — those are internal services.

## Deploying to TrueNAS SCALE, behind Nginx Proxy Manager

Bind mounts under a dataset rather than named volumes, following the pattern
already used by `manyfold-truenas`, so snapshots and replication see ordinary
files.

**One-time**, so the proxy and the app can see each other:

```bash
docker network create npm-proxy
docker network connect npm-proxy <your-nginx-proxy-manager-container>
```

**No registry credential is needed.** The images are public, so the host pulls
them anonymously — nothing to create, store or rotate. Forks that keep their
packages private need a one-off login instead:

```bash
docker login ghcr.io -u <your-github-user> -p <classic PAT with read:packages>
```

**In `.env.docker`:**

```bash
DATA_ROOT=/mnt/tank/ppp
APP_URL=https://print.example.org
PASSKEY_RP_ID=print.example.org        # permanent — see below
TRUST_PROXY_HEADERS=true
SMTP_URL=smtp://user:pass@mail.example.org:587

PPP_REGISTRY=ghcr.io/danileau
PPP_TAG=a1b2c3d                        # a commit SHA, not `latest`
```

Pin `PPP_TAG` to a SHA rather than `latest`. It is what makes a deploy
reproducible, and **it is also how you roll back** — set the previous SHA and
bring the stack up again.

**Bring it up** — without `--profile mailcatcher`, which exists to catch mail
in development and has no business on a deployed host:

```bash
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.proxy.yml pull
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.proxy.yml up -d
```

Deploying is a human action by design. Nothing in CI reaches into the NAS.


### Verifying signatures (and where cosign has to live)

CI signs every image with cosign keyless, which is what protects the
registry-to-host link against a substituted image. The wizard checks that
before it swaps anything — but only if it can find `cosign`, and it says so
loudly when it cannot rather than skipping quietly.

**Do not install it into the OS.** TrueNAS and similar appliances replace the
system filesystem on update, taking `/usr/local/bin` with it — the check would
silently stop happening at the next upgrade, which is worse than never having
had it. Put the binary on the same dataset as the deployment, where the wizard
also looks:

```bash
cd /mnt/<pool>/applications/ppp/app
mkdir -p bin
curl -fsSL -o bin/cosign \
  https://github.com/sigstore/cosign/releases/latest/download/cosign-linux-amd64
chmod +x bin/cosign
./bin/cosign version
```

It is a single statically linked binary with no runtime dependencies, so there
is nothing else to install.

Verify by hand if you want to see it work:

```bash
./bin/cosign verify \
  --certificate-identity-regexp '^https://github\.com/danileau/(prettypleaseprint|ppp)/\.github/workflows/release-images\.yml@refs/(heads/main|tags/v[0-9][0-9A-Za-z.\-]*)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/danileau/ppp-app:v0.5.0
```

Two things that alternation is carrying, both found by verifying a real
signature rather than by reading the workflow:

- **A tag build signs with `refs/tags/<tag>`, not `refs/heads/main`.** Release
  images — the thing a deployment is meant to pin — therefore fail a pattern
  written only for branch builds.
- **Keyless signing embeds the repository path**, so images built before the
  repository was renamed carry the old one and stay verifiable.

### The deploy wizard

`scripts/deploy-wizard.sh` is the single entry point for a deploy. Copy it next
to `docker-compose.prod.yml` on the NAS and run it there — it needs `docker`,
`curl` and `python3`, and deliberately not `git`, `gh` or a checkout, because
the NAS is a consumer of images and should stay one.

```bash
./deploy-wizard.sh            # interactive
./deploy-wizard.sh --status   # read-only: what is live, and what is newer
```

The wizard is not part of any image and does not update itself. The copy on
the host is whatever you put there, so take the new one when you upgrade:
`https://raw.githubusercontent.com/danileau/prettypleaseprint/<tag>/scripts/deploy-wizard.sh`.
A copy from before v0.3.0 still deploys, but shows no upgrade notes.

It answers what a bare `sed PPP_TAG && docker compose up -d` does not:

1. **Which image?** It lists what can be deployed, newest first, with dates and
   the live one marked, so you pick from a menu instead of copying a tag out of
   a CI log. Without a token the list is the GitHub releases, which is the
   right list for most deployments. With one it is every published image:
   releases by their version, builds of `main` by their 7-character SHA. The
   cosign `.sig` and SBOM `.att` tags live in the same package and are left
   out, because they are not runnable images; the order is by `created_at`,
   because re-pointing `latest` touches the *previous* version's `updated_at`
   and would otherwise reshuffle history. A version that is a GitHub release is
   marked `release` with its title, and a version tag nobody has published a
   release for says `tagged, not released`.
2. **Is it published yet?** Pushing a version tag is what starts the image
   build, so for a few minutes a version is on offer that the registry does not
   have. A version is refused until every image in `PPP_IMAGES` exists at that
   tag, with a link to the build to wait for, and nothing is changed. If the
   registry will not say (a private package before the login, a network
   error) the wizard says it could not check and lets the pull decide.
3. **What does upgrading need?** Before swapping, it shows the "Upgrading"
   notes of every release between what is running and what you chose, and asks
   whether you have read them. Going from v0.1.0 to v0.4.0 shows the notes of
   v0.2.0, v0.3.0 and v0.4.0; going back shows the same ones, because they say
   whether there is a way back. They come from the GitHub releases, since the
   NAS has no checkout to read a changelog from. A SHA build is placed among
   the releases by git ancestry (which releases that commit contains, asked of
   GitHub's compare API), not by date. When the wizard cannot tell what lies
   in between — `PPP_TAG` is `latest`, the version has no published release,
   GitHub does not answer, the commit is on a branch that left the line the
   releases are on, the notes mention upgrading in a form it cannot parse —
   it says so, says the notes were *not* shown, and still asks. When releases
   are crossed and none of them has upgrade notes, it prints one line saying
   so and does not ask. A deploy from one SHA build to the next with no
   release in between shows nothing and asks nothing extra.
4. **Is it intact?** It `cosign verify`s both images against the identity of
   this repo's `release-images` workflow before anything is swapped. If cosign
   is missing it says so and asks, rather than skipping quietly.
5. **Did it work?** It polls the public health URL after the swap and **rolls
   back to the previous tag automatically** if health does not stabilise —
   then tells you whether the rollback is healthy, which distinguishes "bad
   image" from "the proxy or the database is down".

For the wizard to find them, a release's notes must keep a heading that starts
with "Upgrading" (any level, as in `## Upgrading from v0.1.0`); everything up
to the next heading of the same or a higher level is shown, cut at 200 lines
with a pointer to the release. Only the newest hundred releases are read. A
version older than those is treated as having no published release, so the
wizard says it cannot tell and asks; a SHA build older than all of them is
shown the notes of the hundred it can see and not of the ones before.

Answers can be piped in. A "no" stops the wizard with exit 0; stdin ending
before a question is answered stops it with `aborted (no input).` and exit 1,
so a script cannot mistake one for the other. The token prompt is the
exception: no input there means "no token", not an abort, so
`./deploy-wizard.sh --status </dev/null` still prints the release list.

The registry token is borrowed and returned: read from a hidden prompt, used
for the pull, then `docker logout` on exit including on failure. Nothing
long-lived is left on the NAS, which costs nothing — the images are local
afterwards, and `restart: unless-stopped` brings them back after a reboot with
no registry access at all.

Rollback is the same menu: pick the older tag.

**In Nginx Proxy Manager**, add a Proxy Host:

| | |
| --- | --- |
| Domain Names | `print.example.org` |
| Scheme | `http` |
| Forward Hostname | `ppp-app` — the container name, not an IP |
| Forward Port | `3000` |
| Block Common Exploits | on |
| Websockets Support | off — this app opens none |
| SSL | request a Let's Encrypt certificate, **Force SSL** on, HTTP/2 on |
| HSTS | off — the app sends its own |

The app publishes no host port, so `ppp-app:3000` over the shared network is
the only way in. Nothing on the LAN can reach it in cleartext and bypass TLS.

### Your proxy has to allow the upload size too

The app accepts models up to **250 MB**, and a reverse proxy in front of it has
its own opinion about request bodies. Nginx Proxy Manager's default
`client_max_body_size` is small, and when it bites, the upload fails at the
proxy — so the app logs nothing at all and the browser shows a generic error.

In NPM: the proxy host → *Advanced* → add

```nginx
client_max_body_size 300m;
```

300, not 250: a multipart body is the file plus its boundaries and the form
fields, so a maximum-sized model arrives as a slightly larger request. The app
uses the same allowance internally (`MAX_REQUEST_BYTES`).

Worth knowing that this was never exercised before: the framework itself capped
bodies at 10 MB until that was raised, so no upload large enough to reach the
proxy's limit had ever been sent. If uploads used to work and large ones now
fail with nothing in the app log, this is the first place to look.

### Why `TRUST_PROXY_HEADERS` is a separate switch

The audit trail records the client address, and that address comes from
`X-Forwarded-For` — a header set by whoever spoke to us last. Behind a proxy
that is the proxy, and the value is real. Reachable directly, it is whatever
the caller typed, and believing it would let someone put chosen strings in the
audit log and pin their own refused attempts on another address.

So it is off by default, and the trail records *no* address rather than a
fictional one.

It is a **named source rather than a boolean**, because which header to
believe depends on what is actually in front of the app — and getting that
wrong does not fail loudly, it quietly fills the trail with addresses the
client picked:

| value | header read | when |
| --- | --- | --- |
| unset / `false` | none | default; correct whenever the app is reachable without the proxy |
| `true` | left-most `X-Forwarded-For` | a proxy that **replaces** the header — Nginx Proxy Manager alone |
| `cloudflare` | `CF-Connecting-IP` | behind Cloudflare |

**Cloudflare needs its own mode** because it *appends* to `X-Forwarded-For`
instead of replacing it, and a proxy behind it appends again — so the
left-most entry is whatever the client sent, with the real address buried
after it. `CF-Connecting-IP` is written at Cloudflare's edge and cannot be
spoofed through it.

The two modes never fall back to one another. Under `cloudflare`, a request
arriving with no `CF-Connecting-IP` did not come through Cloudflare, and
reading `X-Forwarded-For` instead would reopen exactly the hole the mode
exists to close — so it records nothing.

`docker-compose.proxy.yml` is what makes any of these honest, by keeping the
app off every host port so the proxy really is the only way in. It sets no
value itself, deliberately: a service-level `environment:` beats `env_file:`,
so an overlay that hard-codes one silently overrules your configuration. That
is not hypothetical — an earlier version of this file forced `true`, and a
Cloudflare-fronted deployment editing `.env.docker` found it had no effect
while its audit trail filled with client-chosen addresses.

**Publish a host port and the guarantee goes.** If your proxy cannot reach
containers by name and needs `<host-ip>:<port>` instead, add a small overlay of
your own:

```yaml
# docker-compose.published-port.yml
services:
  app:
    ports:
      - "30222:3000"
```

and understand what it costs: anyone on the LAN can then reach the app
directly and send whatever header `TRUST_PROXY_HEADERS` is set to believe.
Binding to the Docker bridge (`172.17.0.1:30222:3000`) keeps containers able to
reach it while the LAN cannot.

### HTTPS is not optional, and here is why

Two independent reasons:

1. **WebAuthn requires a secure context.** Browsers refuse to create or use a
   passkey over plain HTTP, with the single exception of `localhost`. On
   `http://nas.local:3000`, passkeys simply do not work — everyone falls back
   to a username and a password, which still function.
2. **The app refuses to start.** `src/lib/auth.ts` throws in production when
   `BETTER_AUTH_URL` is not `https://`, unless it is loopback. Session cookies
   carry `Secure`, and a cookie the browser discards is an app nobody can sign
   in to — failing at boot is better than failing mysteriously at sign-in.

Put it behind whatever already terminates TLS for you, and make sure the proxy
forwards the original `Host` and sets `X-Forwarded-For` — the audit trail
records that address.

### `PASSKEY_RP_ID` is permanent

It is the registrable domain with no scheme and no port
(`print.example.org`, not `https://print.example.org:443`). Passkeys are bound
to it cryptographically. **Change it later and every passkey already
registered stops working**, with no migration path — everyone signs in with
their password and re-enrols. Pick the hostname you intend to keep.

### First run

`migrate` seeds the first admin, the printer owner, from `ADMIN_EMAIL` /
`ADMIN_NAME` and prints
a one-use link for setting a username and a password:

```bash
docker compose --env-file .env.docker -f docker-compose.prod.yml logs migrate
```

Open it within thirty minutes, then invite the office from `/admin/invites`.
The seed is an upsert, so it is safe on every start and keeps the admin's name
in step with the environment — but it never creates a *second* admin, and it
never resets a password that already exists. If `ADMIN_EMAIL` names nobody on
an instance that already has admins, it stops rather than make a stranger one.

### More than one admin

Anybody who helps run the printer can be made an admin on the guest list
(`/admin/invites`, **Make an admin?** on their row), and made a member again
the same way. It asks for a fresh sign-in, signs the person out so their next
sign-in has the new role, and goes on the audit trail. Every admin runs the
pass and is told about every request; the printer owner is still the one the
app names. Nobody can change their own role, and no other admin can make the
owner a member. The rules are in
[Authentication](authentication.md#admins-one-to-begin-with-more-by-promotion).

**When the printer changes hands,** the owner makes the next one an admin, then
uses **Hand the printer over?** on their row. `ADMIN_EMAIL` only names the
first owner: a deploy never takes the printer back, it says in the `migrate`
log that the owner is somebody else now. Set `ADMIN_EMAIL` and `ADMIN_NAME` to
the new owner's to stop that message.

If the owner is gone and cannot hand it over, whoever runs the server can, for
somebody who is an admin already:

```bash
docker compose --env-file .env.docker -f docker-compose.prod.yml \
  exec -T db psql -U ppp -d ppp -1 -v ON_ERROR_STOP=1 <<'SQL'
UPDATE "user" SET "isOwner" = false WHERE "isOwner";
UPDATE "user" SET "isOwner" = true WHERE "email" = 'new.owner@example.com';
SQL
```

**Before rolling back to v0.5.0 or earlier, make the other admins members
again.** Those versions expect exactly one admin. With several they still
start, but notifications go to whichever admin the database returns first,
and their seed stops a deploy if that is not `ADMIN_EMAIL`. If the printer has
changed hands, set `ADMIN_EMAIL` to the owner's address too.

### There is no object store

Model files are files, in `$DATA_ROOT/uploads`. The compose files define no
storage service, nothing holds an S3 credential, and there is no image to keep
current.

Getting here took a while and the route is worth knowing, because it is the
reason this section exists at all rather than a paragraph about buckets. MinIO
withdrew its community distribution mid-2026: the Docker Hub repository began
answering 404, quay.io stopped serving anonymous pulls, and dl.min.io answered
410 for the server binary *and* for `mc` on every architecture — which also
killed upstream's own release Dockerfile, since it is a downloader. This project
mirrored the last release, then compiled its own from the AGPL source for two
architectures, and that image still carried 63 HIGH/CRITICAL advisories which no
upgrade fixed, because the newest upstream release shipped byte-identical
vulnerable dependencies.

At which point the honest question was not which registry to chase but why a
five-person office needed an S3 API to put a few hundred megabytes of STL on a
disk the app already had mounted. It did not. The app made six calls — head and
create a bucket, put, get, delete, copy — and every byte was already proxied
through the app because the deployment never published a port for storage.

If you are upgrading from a release that had one, the next section is the step
that matters.

### Moving the models onto the filesystem

The object store is being removed — see the reasoning above. The first step is
to copy every model out of MinIO and prove the copy is complete. **It changes
nothing about how the app runs.** The app keeps reading from MinIO afterwards,
and rolling this back is deleting what it wrote.

**Stop the stack first.** This is the one step in the migration that can lose
data, and it is not obvious: the overlay brings its own MinIO, and a deployment
that has not been upgraded yet is still running the previous release's one
against the same `$DATA_ROOT/models`. The container names differ, so Compose
starts the second quite happily — two MinIO processes on one data directory,
which is not supported and is exactly the data you are trying to rescue. The
ordinary path walks straight into it: pull the release, run the migration, then
deploy. The old container survives the `git pull`.

```bash
# 1. snapshot, if you are on ZFS
zfs snapshot -r storage/applications/ppp@pre-storage-migration

# 2. stop everything
docker compose --env-file .env.docker -f docker-compose.prod.yml down

# 3. migrate, and read the verification before going further
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.storage-migration.yml \
  run --rm migrate-storage

# 4. only once it says every model is accounted for
docker compose --env-file .env.docker -f docker-compose.prod.yml up -d
```

It runs as a one-shot container named `ppp-storage-migration`, built from the
Dockerfile's `builder` stage and hidden behind a `migration` profile so no `up`
can start it by accident. Add whatever overlay your deployment normally uses
(`docker-compose.tunnel.yml`, `docker-compose.proxy.yml`) to steps 2 and 4 —
step 3 needs only these two.

It gets its own overlay and its own service because neither existing image can
run it: the runner carries only the Next standalone bundle, and the migrator
deliberately installs three packages and copies only `prisma/`. That overlay
builds from source, runs inside the compose network (production publishes no
port for MinIO, so the host cannot reach it), and hands the files it writes to
uid 1001 — the app's user — so the app can read them afterwards.

Take a snapshot first if you are on ZFS. One recursive snapshot makes the whole
exercise reversible, and it costs nothing:

```bash
zfs snapshot -r storage/applications/ppp@pre-storage-migration
```

**Do not copy the directory instead.** MinIO does not store objects as files.
Each one is a directory named after the key, and anything under its inline
threshold lives *inside* `xl.meta` rather than beside it — on the dataset this
was written against, 160 of 179 objects. A `cp -r` recovers the handful that
have a separate part file and silently loses the rest: the tree is there, the
filenames are there, every ticket page renders, and the only symptom is that
opening a model fails. The bytes come out through the S3 API or not at all.
The script refuses to run at all if you point it at MinIO's own directory.

What it reports, and what to do about it:

| | |
| --- | --- |
| `verified N / N` and exit 0 | every row in the database has a readable file of the right size. Done. |
| exit 1, with `MISSING` / `SIZE` / `CONTENT` rows | some models did not arrive. Nothing has been removed and the app is unaffected — fix the cause and run it again. |
| exit 2 | you pointed `MODELS_ROOT` at MinIO's data directory. It refused rather than mixing plain files into the object store's layout. |

It verifies against **the database**, not against MinIO: every `Story` row must
have a file, of the size the row records, whose first bytes are still the model
they claim to be. Asking MinIO whether it exported everything is asking the
wrong witness.

Re-running is safe and cheap — it skips whatever is already correct — so run it
once now and again immediately before the app is switched over, to pick up
anything uploaded in between.

### Removing the old object store's directory

Once the app is on the filesystem and you are satisfied, `$DATA_ROOT/models`
is the object store's leftovers and can go. It will not delete as yourself:
MinIO ran as root, so the tree is root-owned, and the same is true in reverse
of `uploads/`, which belongs to the app's uid 1001.

```bash
docker run --rm -v "$DATA_ROOT:/data" alpine rm -rf /data/models
```

From inside a container, for exactly the reason the backup instructions are:
your own account does not own these files. Reading them does work — `uploads/`
is mode 644 with 755 directories on purpose, so a `tar` or a snapshot needs no
root. It is only removal that does.

Take the snapshot first, and do this last. Nothing else in the migration is
irreversible; this is.

### Setting up mail

Optional — see [Mail is optional](authentication.md#mail-is-optional--genuinely)
for what the app does without it. With it, invitations and password resets are
emailed rather than handed over, and people get their notifications in their
inbox as well as in the app unless they switch that off.

Put the SMTP account in `.env.docker`:

```sh
MAIL_FROM="print@yourdomain.example"
SMTP_URL="smtps://user:pass@smtp.yourprovider.example:465"
```

- **`smtps://…:465`** connects over TLS from the first byte. **`smtp://…:587`**
  connects in the clear and upgrades with STARTTLS when the server offers it,
  which every real submission server does. Use whichever your provider names.
- **URL-encode the username and the password.** They sit inside a URL, so an
  `@` in a username is `%40`, and `#`, `/`, `:`, `?` and `%` in a password
  must be encoded too. An unencoded `@` is the usual reason a correct password
  is "rejected" — the host name is being read out of the middle of it.
- **`MAIL_FROM` has to be an address that account may send as.** Most providers
  refuse or rewrite anything else, and a domain you do not control will fail
  SPF at the recipient and land in spam.
- **The name beside the address is the owner's**, changed under **Settings**
  in the app. Until the owner names one, a bare `MAIL_FROM` goes out exactly
  as written — the address alone, no name. Write
  `MAIL_FROM="Name <address>"` instead to pin a name from here; the field is
  then shown locked. See [The owner's settings](#the-owners-settings).
- **Gmail, Microsoft 365 and similar need an app password**, not the account
  password, and usually two-step verification to create one.
- Remove the `mailpit` address the example file ships with; it only exists
  inside the local test stack.

Restart the app, sign in as the owner, open **Mail**, and press **Send me a
test message**. It goes to the owner's own address and nowhere else, and the
page reports what the server said — `Invalid login`, a refused connection, a
timeout — rather than leaving you to find it in the logs. It never shows the
connection string. If the page says it was sent and nothing arrives, look in
spam before looking at the settings: that is a reputation problem
(`MAIL_FROM`, SPF, DKIM), not a connection one.

The same page shows each message the app sends, with stand-in data, so you can
read what goes out under your name before anybody receives it. With
`AUTH_METHODS` leaving `local` out there are no passwords, so no reset is sent
and none is shown.

Each person's mail is written in the language they chose on their profile;
an invitation, and mail to anybody who has not chosen, in the instance's
default — [set under Settings, or by `DEFAULT_LOCALE`](#language), else English
([Translation](i18n.md#e-mail-is-written-in-the-recipients-language)).

Two things that are not failures:

- **Somebody is not getting notification emails.** They may have switched them
  off on their profile, or their access may have been revoked — a suspended
  account is sent nothing.
- **A notification email failed and nothing looked wrong.** By design: it is a
  copy of something already in the Activity panel, so a failed send is logged
  (`[mail] a notification could not be emailed`) and the action carries on.

### Single sign-on

Off by default. Switched on, people sign in through an OpenID Connect provider
you already run or trust — Authelia, Authentik, Keycloak, VoidAuth, or any
other that speaks the standard — instead of, or beside, the username and
password. [How authentication works](authentication.md#single-sign-on) has what
it changes and why; this is how to turn it on and what has to be true first.

Nothing in the code is provider-specific. The app reads the provider's
discovery document and speaks the authorization-code flow with PKCE, through
Better Auth's `generic-oauth` plugin. There is no migration and no extra image.

**Read [what has to be true at the provider](#what-has-to-be-true-at-the-provider)
and [going `oidc`-only](#going-oidc-only) before the recipe.** Most ways this goes
wrong are a provider that says an address is verified when nobody checked it,
or a printer owner who took passwords away before connecting the provider.

#### What to register at the provider

One **confidential client** — a client with a secret:

| | |
| --- | --- |
| Redirect URI | `<APP_URL>/api/auth/callback/oidc`, exactly — for example `https://print.example/api/auth/callback/oidc`. It is the only one. The app builds it from `BETTER_AUTH_URL`, which `docker-compose.prod.yml` sets from `APP_URL`, so it has to be the address the browser uses, scheme and port included. |
| Grant | authorization code, with PKCE (`S256`). No implicit flow; no refresh tokens are used, because none are kept. |
| Client authentication at the token endpoint | `client_secret_post` — the client id and secret go in the body of the token request. A provider that accepts only `client_secret_basic` refuses the exchange, and the sign-in ends on "That sign-in attempt did not go through." |
| Scopes | `openid email profile`. Fixed; the app asks for nothing more and has no setting to. |
| ID token signing | a key the provider publishes at its `jwks_uri` (RS256, ES256 and the like). An ID token signed with the client secret cannot be checked against published keys, and every sign-in then fails as unverifiable. |

The provider has to be reachable **from the app container** — discovery, token,
keys and userinfo are server-to-server calls — and from people's browsers,
which are sent to its authorization endpoint.

#### What the app needs from the ID token

| Claim | What the app does with it | When it is missing or wrong |
| --- | --- | --- |
| signature, `aud`, `exp`, `nonce` | Better Auth checks them against the published keys, this client id, the clock, and the nonce of the request that started the flow. | Nobody is signed in: "Your sign-on provider's answer could not be verified". |
| `iss` | must be `OIDC_ISSUER` — checked by Better Auth against the discovery document's `issuer`, and by this app against the setting itself. | Same. |
| `sub` | with the issuer, *is* the identity: links are filed under `<issuer>\|<sub>`. | Same. |
| `email` | read on **every** sign-in, from the ID token — or, only when the ID token carries no address at all, from userinfo, whose `sub` must then be the token's. | "Your sign-on provider did not share an email address". With userinfo answering for another subject: "could not be verified". |
| `email_verified` | must be the boolean `true` to open a new account, to link an existing member, and to connect the printer owner. Not asked again once an identity is linked. | "Your sign-on provider has not confirmed your email address". The string `"true"` counts as missing. If the ID token carries `email`, it must carry `email_verified` too: userinfo is asked only when the token has no address. |
| `auth_time` and `iat` | date the session: it counts as having started `iat − auth_time` before now. Required for confirming it is you and for connecting the owner, where `auth_time` must be no more than **120 seconds** before `iat`. `iat` itself must be within **ten minutes** of this server's clock. | Signing in still works, but the session never counts as recent, so every action behind "confirm it is you" asks again — and confirming through the provider, and connecting the owner, are refused. |
| `name`, else `preferred_username` | names a **new** account. | The name on the invitation, else the part of the address before `@`. |
| `picture`, `role`, `groups`, anything else | ignored. | — |

**`prompt` and `max_age`.** An ordinary sign-in sends `prompt` only if
`OIDC_PROMPT` is set, and then exactly that, and no `max_age`: extra
authorization parameters in the request — a hand-made `prompt=none`, say — are
dropped by the server, so `OIDC_PROMPT=login` cannot be talked out of. Confirming it is you on `/reauth`, and
the owner connecting the provider on `/me`, always send `prompt=login` and
`max_age=0` — set by the server, whatever `OIDC_PROMPT` says and whatever the
page asked for — and the answer counts only with an `auth_time` from just now.
**So the provider has to honour a request to log somebody in again, and report
when it did.** A provider that answers from the session it already holds
reports an old `auth_time` and is refused; one that sends no `auth_time` cannot
confirm anything. The owner's *Connect* button is the quickest test of both.

#### What has to be true at the provider

These are the provider's half of the security of this app. The app checks
everything it can check; it cannot check these.

- **An address it calls verified really is.** `email_verified: true` stands in
  for the invitation link: it is what lets an invited person in with nothing
  to follow, and what lets a member's provider identity into the account they
  already have. If people can change their own address in a self-service
  profile and the provider still reports it verified — or reports every
  address verified, as some do out of the box — then anyone with an account
  there can claim an invited address, or a member's, and be let in as them.
  Check two things for your provider: whether users can edit their own
  address, and what `email_verified` says for an address nobody confirmed.
- **Each address belongs to one person there.** Two identities with the same
  verified address both open the account that has it.
- **Subjects are stable.** `sub` is the identity. A provider that re-issues
  them makes everyone a stranger.
- **Its clock is right.** NTP is enough; ten minutes out and nothing it says
  about when somebody signed in is believed.
- **It honours `prompt=login` / `max_age=0` and reports `auth_time`** — above.
- **You trust it as much as the app.** Once the printer owner connects it,
  whoever controls the owner's identity there can sign in as the owner.

#### Notes for common providers

Limited to what this app needs. Menus move between versions, so these name the
requirement rather than the click path; your provider's documentation has the
latter.

- **Authelia.** A client entry under `identity_providers.oidc.clients`, with
  the redirect URI in `redirect_uris`, `scopes` of `openid`, `email` and
  `profile`, and `token_endpoint_auth_method: client_secret_post` — Authelia's
  default for a confidential client is `client_secret_basic`, which this app
  does not send. Addresses come from the users file or the directory behind
  it; confirm that is not something users edit themselves. The issuer is
  Authelia's own URL.
- **Authentik.** An OAuth2/OpenID provider and an application that uses it,
  confidential, with the redirect URI registered and the `openid`, `email` and
  `profile` scope mappings selected. Choose a signing key: without one the ID
  token is signed with the client secret, which cannot be checked against
  published keys. Check what the `email` scope mapping returns for
  `email_verified`, and whether your user-settings flow lets people change
  their own address — if it does, report as verified only what you have
  verified. The issuer is the provider's own URL, the one whose
  `/.well-known/openid-configuration` serves this application.
- **Keycloak.** A client in your realm with client authentication on and the
  standard flow enabled, the redirect URI as its only valid redirect URI. The
  issuer is `https://<host>/realms/<realm>`. Keycloak keeps a per-user "email
  verified" flag and reports it as `email_verified`; make sure a user who
  changes their own address cannot keep it set, and that it is set only for
  addresses you trust.
- **VoidAuth, or any other.** Everything in the three subsections above, in
  that provider's terms: a confidential client with `client_secret_post`, the
  one redirect URI, the three scopes, ID tokens signed with a published key and
  carrying `sub`, `email`, a boolean `email_verified`, `iat` and `auth_time`,
  and `prompt=login` honoured.

#### Turning it on

1. Register the client at the provider, as above.
2. Add to `.env.docker`, keeping `local` for now:

   ```sh
   AUTH_METHODS="local,oidc"
   OIDC_ISSUER="https://id.example/realms/office" # where /.well-known/openid-configuration lives
   OIDC_CLIENT_ID="ppp"
   OIDC_CLIENT_SECRET="…"
   OIDC_NAME="the office login"                   # the button reads "Sign in with the office login"
   ```

3. Restart the app. The sign-in page gains the button, above the passkey and
   the password form.
4. **Connect the printer owner.** Signed in with your password, open your own
   page (`/me`) and press *Connect …*. You are asked to confirm it is you, then
   sent to the provider, which has to ask you to sign in again — as
   `ADMIN_EMAIL`, with that address verified. Back on `/me` it says
   *Connected*. If this works, the provider honours `prompt=login`, reports
   `auth_time` and verifies your address; if it does not, see
   [troubleshooting](#when-a-sign-in-through-the-provider-fails) before going
   further.
5. Sign out and sign back in with the button, to see the owner's account open.
6. Invite people as before. An invited person signs in through the provider
   with the invited address and has an account, with no link to follow and
   nothing to choose; the invitation link still works too, while `local` is
   on. Somebody who already has an account here is linked to their provider
   identity at their first sign-in through it, if the provider has verified
   the same address. Both are on the audit trail.

#### Settings

| Variable | Default | |
| --- | --- | --- |
| `AUTH_METHODS` | `local` | Which ways in are on: `local` (username and password, and passkeys), `oidc`, or both as `local,oidc` — comma-separated, any order, any case. Unset, empty (`AUTH_METHODS=`) or blank means `local`, for the app and the seed alike. A name that is not a method, or a list with none in it, is an error naming the variable. |
| `OIDC_ISSUER` | — | Required with `oidc`. The provider's issuer URL; the discovery document is read from `<OIDC_ISSUER>/.well-known/openid-configuration`, trailing slashes dropped. Must be `https://` — plain `http://` is allowed only for `localhost`, `127.0.0.1` and `[::1]`, or with `OIDC_ALLOW_INSECURE_ISSUER`. Must be the `issuer` the document names. Part of every identity's key: see [changing it](#changing-oidc_issuer). |
| `OIDC_CLIENT_ID` | — | Required with `oidc`. Also the audience every ID token must name. |
| `OIDC_CLIENT_SECRET` | — | Required with `oidc`. |
| `OIDC_NAME` | unset | What the screens call the provider: "Sign in with *the office login*", and *Continue with*, *Confirm with*, *Connect* on the invitation page, `/reauth` and `/me`. Unset, they say "single sign-on". It goes into those sentences as written, in every language the app speaks, so a proper name (*Authentik*, *Google*) reads better than a phrase in one language. |
| `OIDC_SIGNUP` | `invite` | `invite`: a new account still needs a pending invitation for the verified address. `open`: anyone the provider signs in with a verified address gets a `client` account, invited or not — the invite-only rule is off for this door. |
| `OIDC_PROMPT` | unset | `login`, `select_account` or `consent`, sent as `prompt` on an ordinary sign-in. `login` makes the provider ask for credentials every time, which is what a shared machine wants. Every ordinary sign-in sends exactly this — a request cannot replace it or add to it. Whether the provider then really asks is up to the provider; what decides whether a sign-in counts as recent is `auth_time`. Re-authentication and connecting always send `login` with `max_age=0`, whatever this says. |
| `OIDC_ALLOW_INSECURE_ISSUER` | unset | `true` lets the issuer be plain `http://`. It exists for the test stand-in, which has no certificate. **Never set it on a deployed host.** |

Every `OIDC_*` variable is ignored unless `AUTH_METHODS` includes `oidc`.

**A wrong value does not stop the container.** A missing client secret, an
issuer over plain HTTP, `OIDC_SIGNUP="opne"`: the app refuses its
authentication setup, so sign-in and every signed-in page answer 500 with a
log line naming the variable. `/api/health` only checks the database and keeps
answering 200, so the deploy wizard will not roll this back for you — sign in
once after changing any of these.

#### Going `oidc`-only

`AUTH_METHODS="oidc"` takes passwords and passkeys away from everybody,
including the printer owner. The owner is **never linked by address** — a
provider asserting `ADMIN_EMAIL` opens nothing — so the only way the owner gets
in afterwards is an identity they connected on `/me`. The safe order:

1. Run `local,oidc`.
2. Connect the provider on `/me` as the owner (step 4 above), and sign in
   through it once.
3. Set `AUTH_METHODS="oidc"` and restart.

If you get the order wrong, three things say so:

- **The app's log, at start:** ``[auth] AUTH_METHODS has no `local`, and the
  printer owner has not connected single sign-on. Nobody can sign in as the
  owner.``
- **The `migrate` container's log**, where the set-password link would be:
  `!! … has not connected the provider. Nobody can sign in as the printer
  owner.` — and no link, because there is no password to set.
- **The guest list** (`/admin/invites`), for an owner still signed in: a
  warning that passwords are off and the provider is not connected.

All three count only a link to the issuer configured *now*.

With `oidc` alone: the password, sign-up, reset and passkey endpoints answer
404, and the server actions that would set a password refuse before writing;
the sign-in and invitation pages show only the provider's button; `/set-password`
says there are no passwords here; the guest list has no reset control;
`/welcome` and the passkey nudge, which exist to offer a passkey, are skipped;
and `/me` offers no *Disconnect*, because it would be the owner's only way in.
Passwords and passkeys already registered are not deleted, only unusable:
switching back to `local,oidc` brings them back.

**Getting back in** when nobody can sign in as the owner: set
`AUTH_METHODS="local,oidc"` and redeploy. The owner signs in with their
password if they have one; if they never had one, the `migrate` container
prints a set-password link again, as on a first run. Then connect on `/me`.

**A first deployment cannot start `oidc`-only.** There is no owner password and
nothing connected, so the seed prints the warning instead of a link. Start with
`local,oidc`.

#### Changing `OIDC_ISSUER`

Identities are filed under the issuer and the subject together, the issuer
spelt one way: scheme and host in lower case, a default port dropped, trailing
slashes dropped. So respelling the same issuer changes nothing, and anything
else — another host, another path, another realm — is a new provider, even for
the same people:

- **Members** are linked again, by verified address, at their first sign-in
  through the new provider (`auth.sso_linked`, `how: "automatic"`). Somebody
  with no account here needs an invitation, as usual.
- **The printer owner is not.** They are not connected to the new provider
  until they press *Connect …* on `/me` again — and `/me`, `/reauth`, the guest
  list, the start-up warning and the seed all count only links to the issuer
  configured now.
- **Nothing is deleted.** Old links stay in the database and open nothing.

With `oidc` alone that means the owner is locked out the moment the issuer
changes. Switch to `local,oidc` first, change the issuer, reconnect on `/me`,
then switch back.

#### When the provider is down, or its document is wrong

**Start-up.** Better Auth reads the discovery document once, when the app
starts, to set the provider up: its endpoints, where its keys are, and its
issuer. If that fails the log says `Discovery fetch failed for "oidc"` and/or
`Provider "oidc": discovery left no usable authorization endpoint or token
exchange. Provider skipped.` The app starts anyway, the button is still drawn,
and `/api/health` keeps answering 200.

**Every sign-in.** Each time somebody presses the button — on the sign-in page,
the invitation page or `/reauth` — or the owner presses *Connect*, the app
fetches the document again (not cached, ten-second timeout) and checks that its
`issuer` is `OIDC_ISSUER` (spelt as above), that it names an authorization
endpoint, a token endpoint and a `jwks_uri`, and, with an `https://` issuer,
that every endpoint in it is `https://` too. If the fetch fails or a check does, the
flow does not start: the button says "Single sign-on could not be started", the
*Connect* button comes back to `/me` saying the provider could not be reached,
and the log says `single sign-on refused to start:` followed by what was wrong.

**It recovers by itself.** When the start-up read failed, Better Auth tries
again on the next sign-in for that provider (ten-second timeout) and keeps the
result once it works. There is no restart to do, but the first sign-ins after
an outage wait on that retry; if both run on one host, make the app
`depends_on` the provider.

**What does need a restart:** the provider moving its endpoints. The ones in
use are those read when the provider was set up. New signing keys are fetched
from `jwks_uri` as tokens need them, so a key rotation does not.

While the provider is down nobody signs in through it — in `oidc`-only mode,
nobody signs in at all. Sessions already open are this app's own and carry on
until they idle out.

#### When a sign-in through the provider fails

The sign-in page explains a failure in one of a few sentences, chosen from the
`?error=` code the flow came back with. The log has the detail.

| What the person sees | Why | What to do |
| --- | --- | --- |
| "That address has not been invited…" | `invite_required`. With `OIDC_SIGNUP=invite`: no pending invitation for the address the provider reported (the trail has `invite.rejected`, `reason: "no_invitation"`, `via: "oidc"`). **Or it is the printer owner's address and the owner has not connected** (`auth.sso_link_refused`) — the answer is the same on purpose. | Invite that exact address. For the owner: sign in with the password and connect on `/me`. |
| "Your sign-on provider has not confirmed your email address…" | `email_verified` was not the boolean `true` — for a new account, or for a member whose account is not linked yet. The same sentence whether or not anybody here has the address. Trail: `invite.rejected`, `reason: "unverified_email"` for a new account. | Verify the address at the provider, or fix what the provider sends (a string, or nothing). If the ID token carries `email`, it must carry `email_verified` as well. |
| "Your sign-on provider did not share an email address…" | No `email` in the ID token, and none from userinfo. | Grant the client the `email` scope, or the claim mapping behind it. |
| "Your sign-on provider's answer could not be verified…" | `unable_to_get_user_info`: the ID token failed verification (signature, audience, expiry, nonce, issuer), there was no ID token, its `iss` is not `OIDC_ISSUER`, it names no `sub`, or userinfo answered for another subject. | The log says which: `Provider "oidc": id_token failed verification against the discovery JWKS or expected nonce`, or `[auth] single sign-on refused:` and the reason. Check `OIDC_CLIENT_ID` against the token's audience, the signing key, the issuer spelling, and the provider's clock. |
| "That account has been suspended…" | The person's access was revoked here. | Restore it from the guest list, if that was a mistake. |
| "That sign-in attempt did not go through." | Anything else: the token exchange was refused (wrong secret, or a provider that wants `client_secret_basic`), the person cancelled at the provider, the round trip took longer than the ten minutes a flow is kept, a callback replayed or opened in another browser. | The log has Better Auth's reason. A refused exchange is the usual one on a new setup. |
| The provider's own error page, about the redirect URI | The redirect URI the app sent is not registered. | Register `<APP_URL>/api/auth/callback/oidc`, matching `APP_URL` exactly. |
| The button: "Single sign-on could not be started…" | The discovery document could not be read, or failed the checks above; or the provider was skipped at start and the retry failed. | `single sign-on refused to start:` in the log says why. |
| The button: "Too many attempts…" | Better Auth's limit on starting a sign-in: three every ten seconds from one address. | Wait a moment. |
| `/reauth`: "Signing in again with … did not confirm it is you…" | The provider answered from the session it held instead of asking again, sent no `auth_time`, or an `iat` more than ten minutes off this server's clock; or the sign-in failed for any reason in this table. | Make the provider honour `prompt=login` / `max_age=0` and report `auth_time`. The log says `[auth] single sign-on refused: a re-authentication came back…`. A passkey or the password, where `local` is on, confirms it too. |
| `/me`: "… could not be connected. Sign in there as …" | Connecting failed at the provider's end: a different or unverified address, an answer that was not a fresh login, an identity already linked to a member's account, or a browser that came back signed in as somebody else. | Sign in at the provider as `ADMIN_EMAIL`, verified, when it asks. |
| `/me`: "… could not be reached to connect it just now." | The flow did not start: the discovery document failed its checks, or the sign-in aged past five minutes between the confirmation and the button. | Read the log, then try again. |
| Every page answers 500 | A setting is missing or malformed. | The log names the variable. |

[How authentication works](authentication.md#single-sign-on) has the reasoning,
and what the provider is and is not trusted to say;
[the security notes](security-audit.md#single-sign-on) what was checked, and
what is accepted.

### Importing from a link

Off by default. The owner switches it on under **Settings** in the app —
after confirming who they are, and on the audit trail — and it applies to the
next request. Or pin it from `.env.docker`, which locks the switch on that
page (and needs the app restarted):

```sh
IMPORT_SOURCES="printables"
```

The request form then offers *or paste a Printables link* under the dropzone.
Someone pastes the address of a model's page, the app lists that model's
`.stl` and `.3mf` files, they pick one, and the server fetches it — nobody
downloads a model only to upload it again. From there it is an upload in every
respect, and the ticket links back to the model's page.

Four things to know before switching it on:

- **It needs outbound HTTPS** from the app container to `api.printables.com`
  and `files.printables.com`, and nowhere else. On a host with no route out it
  fails with a message saying Printables could not be reached; uploading is
  unaffected.
- **It speaks an API Printables has not published.** There is no documented
  public one, so this uses the endpoint the Printables website itself uses,
  and identifies itself honestly when it does (`PrettyPleasePrint (+<your
  SOURCE_URL>)`). It can change without notice. When it does, importing
  answers that the API may have changed and to upload the file instead — it
  does not half-work. Whether that use suits you under their terms is your
  call to make as the operator; this project has not been told either way.
- **It is not bound by your proxy's upload limit.** The file comes *in* from
  Printables rather than up through Cloudflare or Nginx, so the 100 MB edge cap
  described below does not apply; the app's own 250 MB limit does.
- **A misspelt value stops the app, on purpose.** `IMPORT_SOURCES="printable"`
  makes sign-in and the API answer 500 with a log line naming the variable,
  rather than quietly meaning "off". `/api/health` only checks the database and keeps
  answering 200, so the deploy wizard will not roll this back for you — sign
  in once after changing it.

Only Printables. MakerWorld and Thingiverse are not supported, and
[the architecture notes](architecture.md#importing-from-a-link) say why.

What a signed-in person can make the server do with this is narrow by
construction — they choose a model, never an address — and the
[security notes](security-audit.md#importing-from-a-link) set out what was
checked and what is accepted.

### The owner's settings

A few things are not worth an edit to `.env.docker` and a restart, so the
owner changes them in the app, under **Settings** (`/admin/settings`):

- the name an authenticator shows when somebody adds a passkey
  (`PASSKEY_RP_NAME`),
- the name mail is sent under — the address stays in `MAIL_FROM`,
- the language for anybody who has not chosen one ([`DEFAULT_LOCALE`](#language)),
- whether people can import from a link (`IMPORT_SOURCES`).

A change applies to the next request. Saving asks the owner to confirm who
they are if their sign-in is more than five minutes old, and writes a
`settings.changed` row on the audit trail with each value before and after.

**The environment wins.** A variable set here is used, and its field is
shown locked — *set by `IMPORT_SOURCES`* — so an existing `.env.docker` means
exactly what it meant before, and you can still pin a value from outside.
`IMPORT_SOURCES=""` counts as set: it always meant "off", and it still pins
importing off. `MAIL_FROM` locks the name when it gives one
(`Name <address>`); a bare address leaves the name to the owner.
`PASSKEY_RP_NAME=""` does not count, because it always meant the default
name. The same page shows, read-only, what stays in
the environment: how people sign in, whether mail is set up (never with what),
whether proxy headers are trusted, the source URL and the image tag. Secrets,
the address, the passkey domain and the infrastructure stay here, in
`.env.docker`.

The values live in the database, so they come back with it from a backup.

**Rolling back to v0.4.0 drops the page's choices until you upgrade again.**
v0.4.0 does not know the table: importing goes off unless `IMPORT_SOURCES`
turns it on, and the passkey and mail names go back to what `.env.docker`
says, or the defaults. The row stays in the database, and the choices come
back with the upgrade.

### Language

Nothing to set. Each person picks a language on their profile, and somebody who
has not — or is not signed in — gets the first language their browser asks for
that the app has, then English. The languages are the files in `messages/` of
the source the image was built from; the profile page lists them.

What comes before English — for visitors whose browser asks for none of them,
and for mail to anybody who has not chosen, invitations included — is the
owner's to choose, under **Settings** (*Language for anybody who has not chosen
one*), from the same languages, each by its own name. It applies to the next
request, and is on the audit trail like the page's other settings.

To pin it from outside instead, set the variable; the field is then shown
locked, as for the others:

```sh
DEFAULT_LOCALE="fr"
```

The code is a file's name without `.json`. One the image does not have is
ignored rather than stopping the app — `[i18n] DEFAULT_LOCALE="…" is ignored`
in the app's log, once, with the codes it does have — and the field stays
locked, so the instance is in English, not down. A language saved on the page
whose file a later image no longer has is passed over the same way. A language
cannot be added to a running container: it is built in, so it comes with an
image.

### What to back up

Everything is under `DATA_ROOT`: `db/` (Postgres) and `uploads/` (the uploaded
files). A ZFS snapshot of the dataset captures both. `.env.docker` holds the
secrets and is not in the repo — keep it somewhere you will still have it after
a rebuild, because losing `BETTER_AUTH_SECRET` invalidates every session and
losing `DB_PASSWORD` locks you out of the database.

## Deploying behind a Cloudflare Tunnel

The alternative to the section above, and the better answer on a connection
whose public address is not yours to keep. `docker-compose.tunnel.yml` runs a
`cloudflared` connector beside the app:

```bash
docker compose --env-file .env.docker \
  -f docker-compose.prod.yml -f docker-compose.tunnel.yml up -d
```

Use it **instead of** `docker-compose.proxy.yml`, not alongside it. Running
both leaves two ways in, and the second one is the one nobody remembers.

The difference is direction. A proxy deployment waits to be connected to, so it
needs a public address, an `A` record pointing at it, and 80/443 forwarded to
the host — three things that must all stay true. A tunnel deployment connects
outward: `cloudflared` opens the connection to Cloudflare and requests arrive
back down it. Nothing needs to be reachable from the internet.

That removes a whole class of outage. The deployment this file was written for
was migrated by its ISP from DSL to cable; the old address was handed back, the
`A` record went on pointing at an IP that no longer routed, and Cloudflare
answered **522** for as long as it took someone to notice — with the app
healthy, the certificate valid and the origin serving correctly the entire
time. Nothing in the app's own logs said anything was wrong, because from the
app's point of view nothing was.

It also retires this hostname's origin certificate. Cloudflare terminates TLS
at the edge and the tunnel itself is encrypted, so the app needs no Let's
Encrypt certificate at all — one fewer thing with an expiry date. (Only *its*
certificate: a wildcard that other hostnames still use stays; see below.)

`APP_URL` and `PASSKEY_RP_ID` do not change, because the hostname does not.
That matters more than it looks: passkeys are bound to the RP ID permanently,
so a migration that altered it would silently invalidate every passkey already
registered.

### Setting it up

**In the Cloudflare dashboard**, Zero Trust → Networks → Tunnels → *Create a
tunnel* → *Cloudflared*. Name it, then copy the connector token it shows.

**In `.env.docker`:**

```bash
CF_TUNNEL_TOKEN=eyJhIjoi...        # the connector token, a credential
TRUST_PROXY_HEADERS=cloudflare     # CF-Connecting-IP; see below
```

**Back in the dashboard**, on that tunnel, add one Public Hostname:

| | |
| --- | --- |
| Subdomain / Domain | `ppp` · `example.org` |
| Type | `HTTP` |
| URL | `ppp-app:3000` — the container name, not an IP, and not `localhost` |

`localhost` there would be the connector's own container, which is the mistake
this table exists to prevent. Adding the hostname writes the proxied `CNAME`
for you; **delete the old `A` record afterwards** rather than leaving it as a
second, wrong answer.

Then bring the stack up with the overlay, and once it serves, dismantle **this
app's** old way in: delete its Proxy Host in Nginx Proxy Manager, and stop
passing `docker-compose.proxy.yml`, so `ppp-app` is no longer on the proxy
network. Until you do, the app is still directly reachable — and
`TRUST_PROXY_HEADERS=cloudflare` is only honest while it is not.

**Stop there if anything else is served from the same host.** The 80/443 port
forwards on the router, the proxy itself and a wildcard certificate are
usually shared: every other hostname still proxied the old way arrives through
them. Remove them and those sites go down with **522** — Cloudflare cannot
reach an origin that no longer answers — while ppp, on its tunnel, stays up and
makes the cause harder to see. The forwards and the certificate can only go
once the *last* hostname behind them has moved to a tunnel too; adding each one
as another Public Hostname on a tunnel is how they get there.

### Turn Rocket Loader off, or nobody can sign in

Reported by NelsonFx on the pull request that added this overlay, and it is the
first thing an orange-clouded deployment is likely to hit.

Rocket Loader (Cloudflare dashboard → Speed → Optimization) rewrites every
`<script>` on the page to load through its own deferred loader. This app's
production CSP is:

```
script-src 'self' 'nonce-<per request>' 'strict-dynamic'
```

— with no `unsafe-inline`, on purpose. Next hydrates from an inline bootstrap
script carrying that request's nonce, and `strict-dynamic` lets it pull in the
rest of the chunk graph. Rocket Loader's rewritten scripts **do not carry the
nonce**, so the browser refuses them, hydration never happens, and no client-side
code runs at all.

What you see is worse than an error. Every page renders correctly, because the
server sent the HTML — the board, the ticket, the sign-in form all look right.
They simply do nothing. Sign-in is where it bites first, because `/signin` is a
client component and the passkey and password paths both go through the auth
client, but it takes the upload progress bar, the 3D viewer and the Activity menu
with it. The console shows CSP violations; nothing in the app's own logs does,
because the requests never arrive.

**Fix:** turn Rocket Loader off, either globally or with a Configuration Rule
scoped to this hostname.

There is no way to keep both. The alternative is adding `unsafe-inline` to
`script-src`, which discards what the nonce is there for — see
[the security audit](security-audit.md), where the nonce-and-`strict-dynamic`
policy is the whole answer to "no Content-Security-Policy". A page-speed feature
is not worth that trade on an invite-only app used by five people.

Auto Minify and Brotli are fine; they do not move script tags.

### Cloudflare refuses the upload before the app sees it

The app accepts models up to **250 MB**. Cloudflare's proxy caps request bodies
well below that, and the cap is per plan:

| plan | maximum request body |
| --- | --- |
| Free | 100 MB |
| Pro | 100 MB |
| Business | 200 MB |
| Enterprise | 500 MB by default |

Over the limit, Cloudflare answers **413** at the edge. The request never
reaches the tunnel, so the app logs nothing — the same silent shape as the
Nginx `client_max_body_size` problem above, one hop further out.

This is **not** something the tunnel introduces: it applies to any
orange-clouded hostname, so a deployment already proxied by Cloudflare has the
cap today. There is no setting below Enterprise that raises it. On a Free plan
the effective ceiling is 100 MB, not 250 MB, and `MAX_REQUEST_BYTES` cannot
change that — so either say 100 MB to the people uploading, or move the upload
path off the proxied hostname.

### How it fails, and where to look

A tunnel fails differently from a port forward, which is worth knowing before
you are reading an error at speed:

| symptom | meaning |
| --- | --- |
| **error 1033** | Cloudflare has the hostname but no healthy connector — `cloudflared` is down, cannot find the edge (below), or the token is wrong |
| **502** | the connector is up but cannot reach `ppp-app:3000` — wrong service URL, or the app is unhealthy |
| **413** | the upload cap above |
| **522** | should stop happening; it means something is still resolving to an origin IP |

`docker logs ppp-cloudflared` and the tunnel's own health in the Zero Trust
dashboard are the checks. The dashboard is the authoritative one, because it
knows whether the edge can see the connector — which nothing on the host can.

#### 1033 with a connector that restarts every minute: it is DNS

The connector does not have Cloudflare's addresses built in. It finds the edge
by looking up an SRV record, `_v2-origintunneld._tcp.argotunnel.com`, through
Docker's embedded resolver — which forwards to the host's nameservers **in
order**. If that lookup keeps failing, `cloudflared` retries for about a
minute, exits, and `restart: unless-stopped` starts it again, forever. The
dashboard shows the tunnel *Down* with no active replicas; the app is healthy
throughout.

This is what took the reference deployment down. The host's first nameserver
— a Pi-hole on the LAN — was accepting connections on port 53 but answering
nothing, and the second one was unreachable from that line. The host itself still resolved names, slowly, by falling through to the
third; the connector's lookup timed out before Docker got that far. So every
check made *from the host* looked fine, which is exactly why it is worth
knowing:

- the connector process keeps a fresh start time (`ps -eo pid,lstart,args |
  grep cloudflared`) while the app's does not;
- it never opens a connection to port **7844**, the edge's — only DNS queries;
- asking each of the host's nameservers directly shows which one is dead:

```bash
grep nameserver /etc/resolv.conf
dig SRV _v2-origintunneld._tcp.argotunnel.com @<nameserver>   # each in turn
```

Fix the dead resolver, or move a working one to the front of the host's list;
the next restart picks it up with no change to the stack. A token problem looks
different in `docker logs ppp-cloudflared` — the edge is reached and refuses
it — so read the log before rotating a token that was never the problem.

The connector image is distroless and has neither a shell nor `curl`, so it
carries no compose healthcheck; there is nothing in it to run one with.

`scripts/deploy-wizard.sh` needs no change. It polls the public health URL,
which is still `https://<your hostname>/api/health`, and rolls back on the same
signal as before.
