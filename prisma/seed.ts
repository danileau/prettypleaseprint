/**
 * Bootstraps the first admin — the printer owner.
 *
 * This is the one account that is not created by an invitation, because
 * somebody has to be able to send the first one. It is written straight
 * through Prisma rather than Better Auth: there is no invite to validate
 * against, only a row.
 *
 * The row alone cannot sign in — it has no password and no username. So when
 * the admin has no credential yet, the seed mints a single-use set-password
 * link and prints it. That link is the whole handover: whoever runs the deploy
 * reads it out of the container logs and uses it once.
 *
 * The password deliberately does NOT come from the environment. A password in
 * `.env.docker` is a password in `docker inspect`, in the shell history that
 * wrote the file, and in every backup of the host — and it would still be
 * sitting there, valid, months later. A link that expires in half an hour is
 * a smaller thing to leak.
 *
 * Idempotent: re-running it updates the name, and mints a new link only while
 * the admin still has no password. It never resets an existing one.
 */
import { PrismaClient } from "@prisma/client";

import { RESET_TTL_MINUTES, newResetToken, resetIdentifier } from "./reset-token";
import { seedAuthMethods, seedNormalIssuer } from "./auth-env";

const db = new PrismaClient();

// Mirrors src/lib/tokens.ts. Duplicated so the seed runs without the app's
// module graph (and its "server-only" imports).
function initialsFor(name: string): string {
  const first = name.trim().split(/\s+/).filter(Boolean)[0];
  if (!first) return "??";
  return [...first].slice(0, 2).join("").toUpperCase();
}

const appUrl = (path: string) =>
  new URL(path, process.env.BETTER_AUTH_URL ?? "http://localhost:3000").toString();

async function main() {
  const email = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
  const name = (process.env.ADMIN_NAME ?? "").trim();

  if (!email || !name) {
    throw new Error(
      "Set ADMIN_EMAIL and ADMIN_NAME in .env before seeding — they define " +
        "the printer owner.",
    );
  }

  // ADMIN_EMAIL names the first owner. After that the app decides (#129):
  // admins are made on the guest list, and the owner hands the printer over
  // there. So roles and ownership are read here and never changed — only an
  // instance whose admins are all somebody else is refused, because that is
  // ADMIN_EMAIL changed by mistake, and seeding would make a stranger an
  // admin. This runs on every deploy, so it must never fail on an instance the
  // app itself put in a valid state.
  const named = await db.user.findUnique({ where: { email } });
  if (!named) {
    const existingAdmin = await db.user.findFirst({
      where: { role: "admin" },
      orderBy: [{ isOwner: "desc" }, { createdAt: "asc" }],
    });
    if (existingAdmin) {
      throw new Error(
        `An admin already exists (${existingAdmin.email}), and ADMIN_EMAIL names nobody here. ` +
          `To hand the printer over, make the new owner an admin on the guest list and use ` +
          `"Hand the printer over?" there — seeding does not create a second admin.`,
      );
    }
    await db.user.create({
      data: { email, name, initials: initialsFor(name), role: "admin", isOwner: true, emailVerified: true },
    });
  }

  // Nobody marked: a database whose only admin was made by an image from
  // before the column, after its migration ran. The one ADMIN_EMAIL names,
  // or else the earliest.
  let owner = await db.user.findFirst({ where: { isOwner: true } });
  if (!owner) {
    const heir =
      named?.role === "admin"
        ? named
        : await db.user.findFirst({ where: { role: "admin" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    if (!heir) throw new Error(`Nobody here is an admin, and ${email} is a member. Make them one in the database.`);
    owner = await db.user.update({ where: { id: heir.id }, data: { isOwner: true } });
  }

  if (owner.email === email) {
    owner = await db.user.update({ where: { id: owner.id }, data: { name, initials: initialsFor(name) } });
  } else {
    console.warn(
      `ADMIN_EMAIL (${email}) is not the printer owner any more: ${owner.email} is, handed over in the app. ` +
        `Left as it is. Set ADMIN_EMAIL and ADMIN_NAME to theirs to stop this message.`,
    );
  }
  const admin = owner;

  console.info(`Printer owner ready: ${admin.name} <${admin.email}>`);

  // The default benefits (tip options). Idempotent and non-destructive: an
  // upsert per label with an empty update, so a re-run (the migrator runs the
  // seed on every deploy) never overwrites the owner's edits — a renamed,
  // retired or preferred benefit is left exactly as they set it, and a retired
  // default is not resurrected. New default labels are appended.
  const DEFAULT_BENEFITS = [
    "A beer",
    "A coffee",
    "A spool of filament",
    "Nerd stuff",
    "Nothing, sorry",
  ];
  for (let i = 0; i < DEFAULT_BENEFITS.length; i++) {
    await db.benefit.upsert({
      where: { label: DEFAULT_BENEFITS[i]! },
      update: {},
      create: { label: DEFAULT_BENEFITS[i]!, sortOrder: i + 1 },
    });
  }
  console.info(`Benefits ready: ${DEFAULT_BENEFITS.length} default tip(s) present.`);

  // Where local sign-in is off there is no password to set, and the link below
  // would lead to a page that says so. The owner gets in through the provider —
  // but only once they have connected it from /me: the owner is never linked
  // implicitly, so a provider asserting this address does not open the account
  // (`linkRule` in src/lib/auth.ts). Without that connection there is no way
  // in as the owner at all, and this says so.
  //
  // Read through ./auth-env.ts rather than src/lib/auth-methods.ts: the
  // migrator image carries `prisma/` and nothing from `src/`. Parsed exactly
  // as the app parses it — unset or blank is `local` — and `verify:sso` holds
  // the two against each other. A name that is not a method, the app refuses
  // by name when it starts.
  if (!seedAuthMethods(process.env.AUTH_METHODS).local) {
    // Linked through the provider configured now — `issuer|sub`, the issuer
    // spelt as the app spells it (./auth-env.ts). A link from before
    // OIDC_ISSUER changed opens nothing.
    const issuer = seedNormalIssuer((process.env.OIDC_ISSUER ?? "").trim());
    const connected = await db.account.findFirst({
      where: { userId: admin.id, providerId: "oidc", accountId: { startsWith: `${issuer}|` } },
      select: { id: true },
    });
    if (connected) {
      console.info(
        `\nSign-in here is single sign-on only (AUTH_METHODS=${process.env.AUTH_METHODS}).\n` +
          `Sign in at ${appUrl("/signin")} through your provider as ${admin.email}.\n` +
          "Then invite the rest of the office from /admin/invites.",
      );
    } else {
      console.error(
        `\n!! Sign-in here is single sign-on only (AUTH_METHODS=${process.env.AUTH_METHODS}),\n` +
          `!! and ${admin.email} has not connected the provider. Nobody can sign in as\n` +
          "!! the printer owner. Set AUTH_METHODS=\"local,oidc\" and run this again:\n" +
          "!! it then prints a link to set the owner's password. Sign in with it,\n" +
          "!! connect the provider on /me, and only then take local out.\n" +
          "!! See docs/deployment.md, Single sign-on.",
      );
    }
    return;
  }

  // The link below is for whoever runs the deploy to open, so it is minted only
  // for the owner that ADMIN_EMAIL names. Somebody handed the printer in the
  // app already signs in their own way, perhaps without a password, and a way
  // into their account does not belong in the deploy log.
  if (admin.email !== email) return;

  // A `credential` account with a password is the thing that makes signing in
  // possible. A passkey creates no such row, so somebody who enrolled one and
  // never set a password still counts as needing this — which is correct: the
  // passkey is the accelerator, the password is the way back.
  const credential = await db.account.findFirst({
    where: { userId: admin.id, providerId: "credential", password: { not: null } },
    select: { id: true },
  });

  if (credential) {
    console.info(
      "A password is already set. Re-seeding never resets it — use " +
        "\"Forgotten password?\" on the guest list if it has been lost.",
    );
    return;
  }

  // Any link an earlier run printed goes first, so "re-run it and a fresh link
  // appears" is true rather than "and now there are two". Reset rows are the
  // only ones whose value is a bare user id; WebAuthn challenges store JSON.
  await db.verification.deleteMany({ where: { value: admin.id } });

  const token = newResetToken();
  await db.verification.create({
    data: {
      identifier: resetIdentifier(token),
      value: admin.id,
      expiresAt: new Date(Date.now() + RESET_TTL_MINUTES * 60_000),
    },
  });

  const url = appUrl(`/set-password?token=${encodeURIComponent(token)}`);

  console.info(
    `\nNo password set yet. Open this once, within ${RESET_TTL_MINUTES} minutes,\n` +
      `to choose a username and a password:\n\n  ${url}\n\n` +
      "Then invite the rest of the office from /admin/invites.\n" +
      "Lost it? Re-run the seed and a fresh link is printed.",
  );
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
