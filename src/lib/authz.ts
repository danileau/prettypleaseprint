import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { featureRef, storyRef, storyScope, type Actor } from "@/lib/scope";
import {
  mailConfigured,
  notificationEmail,
  notificationText,
  sendMail,
  voiceFor,
  type NotificationMessage,
} from "@/lib/email";
import { english } from "@/i18n/catalogue";

// The pure rules live in `scope.ts` so they can be imported without pulling in
// `server-only`. Re-exported here so callers have one import to reach for.
export {
  storyScope,
  storyRef,
  FLOW,
  BOARD,
  isTerminal,
  nextStatus,
  assertTransition,
  AuthzError,
  // feature-request rules (the 'frr' track)
  featureScope,
  featureRef,
  featureLabel,
  FEATURE_FLOW,
  FEATURE_BOARD,
  isFeatureTerminal,
  nextFeatureStatus,
  assertFeatureTransition,
  type Actor,
} from "@/lib/scope";

/**
 * The signed-in user, or null. Never throws.
 *
 * Suspension is checked here as well as at sign-in, and the redundancy is the
 * point. The admin plugin refuses to *create* a session for a suspended
 * account, which stops them getting back in but does nothing about the
 * session they already hold — that one keeps working until it expires.
 * Revoking access deletes those sessions, and this is the belt to that
 * braces: a session that somehow survives still resolves to nobody.
 *
 * `cache`d for the request, as `printerName` below is: next-intl's request
 * configuration (src/i18n/request.ts) asks who is reading, to find their
 * language, and so does the page, and one request is one session read. It is
 * React's per-request cache, not a copy kept between requests, so a session
 * revoked or a ban applied is in effect from the next request.
 */
export const currentUser = cache(async (): Promise<Actor | null> => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) return null;

  const u = session.user as typeof session.user & {
    initials?: string | null;
    role?: string | null;
    banned?: boolean | null;
  };

  if (u.banned) return null;

  return {
    id: u.id,
    name: u.name,
    email: u.email,
    initials: u.initials ?? "??",
    role: u.role === "admin" ? "admin" : "client",
  };
});

/**
 * Gate for any page or action that needs an account. Sends people to sign-in
 * with a return path so the invite/e-mail round trip lands where they meant
 * to go.
 */
export async function requireUser(returnTo?: string): Promise<Actor> {
  const user = await currentUser();
  if (user) return user;

  const target = returnTo
    ? `/signin?next=${encodeURIComponent(returnTo)}`
    : "/signin";
  redirect(target);
}

/**
 * Gate for admin-only surfaces (the queue, invite management).
 *
 * Answers 404 rather than 403 on purpose: a client poking at /admin/invites
 * learns nothing about whether that route exists.
 */
export async function requireAdmin(): Promise<Actor> {
  const user = await requireUser();
  if (user.role !== "admin") notFound();
  return user;
}

/**
 * Fetch one story under the caller's scope. A client asking for somebody
 * else's story gets a 404, not a 403 — a 403 would confirm the story exists.
 */
export async function getStoryOr404(storyId: number, actor: Actor) {
  const story = await db.story.findFirst({
    where: { AND: [{ id: storyId }, storyScope(actor)] },
    include: {
      uploader: { select: { id: true, name: true, initials: true } },
      comments: {
        orderBy: { createdAt: "asc" },
        include: {
          author: { select: { id: true, name: true, initials: true, role: true } },
        },
      },
    },
  });
  if (!story) notFound();
  return story;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/**
 * The printer owner: the admin with `isOwner`, which is the one the seed
 * created until they hand it over (`transferOwnership`). With co-admins (#129)
 * this is still the person the app names ("Ruben has been notified"), so the
 * copy reads the same whoever else helps run the printer; notifications go to
 * every admin (`notifyAdmins`). Seniority is only the tie-break for a database
 * where nobody is marked yet, until the next seed marks somebody.
 */
export const printerOwner = cache(() =>
  db.user.findFirst({ where: { role: "admin" }, orderBy: [{ isOwner: "desc" }, { createdAt: "asc" }, { id: "asc" }] }),
);

/** Everyone who runs the printer (#129): the owner first, then by seniority. */
export const admins = cache(() =>
  db.user.findMany({
    where: { role: "admin" },
    orderBy: [{ isOwner: "desc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  }),
);

/**
 * The printer owner's first name, for copy that addresses them directly —
 * "Send it to Ruben", "what's in it for Ruben?". The handoff writes the copy
 * this way on purpose: you are asking a colleague a favour, not filing a
 * ticket against a role.
 *
 * Only ever rendered behind a session. Unauthenticated pages stay generic
 * rather than telling a stranger who runs the printer.
 */
export const printerName = cache(async (): Promise<string> => {
  const admin = await printerOwner();
  return admin?.name.trim().split(/\s+/)[0] ?? "the printer owner";
});

export async function notify(opts: {
  recipientId: string;
  /**
   * Who did it. Nobody is emailed about their own action — the owner moving
   * their own upload along, say. The Activity row is written as before.
   */
  actorId: string;
  storyId?: number;
  /** A feature request this is about, for the 'frr' track. */
  featureId?: number;
  /**
   * What happened, as a key under `notification` in the catalogue and its
   * values. The Activity panel stores it as an English sentence, as it always
   * has; the email is written from the key, in the recipient's language.
   */
  message: NotificationMessage;
}): Promise<void> {
  await db.notification.create({
    data: {
      recipientId: opts.recipientId,
      storyId: opts.storyId ?? null,
      featureId: opts.featureId ?? null,
      text: notificationText(english, opts.message),
    },
  });

  // Not awaited. The row above is the notification; the email is a copy of it,
  // and whoever just accepted a print should not wait on a mail server to be
  // told so — nor have the action fail because one is having a bad afternoon.
  void emailNotification(opts).catch((error) => {
    console.error("[mail] a notification could not be emailed", error);
  });
}

/**
 * The same notification to every admin (#129) — what a request, a withdrawal
 * or a comment from a member used to send the printer owner alone. Whoever
 * has the printer this week hears about it, as does everyone else who runs it.
 *
 * `skipActor` leaves out the admin who did it, where the single-owner code
 * left out the owner acting on their own ticket; without it, the actor's
 * Activity row is written as before (and `notify` never mails them).
 */
export async function notifyAdmins(
  opts: Omit<Parameters<typeof notify>[0], "recipientId">,
  { skipActor }: { skipActor: boolean },
): Promise<void> {
  for (const { id } of await admins()) {
    if (skipActor && id === opts.actorId) continue;
    await notify({ ...opts, recipientId: id });
  }
}

/**
 * The same notification, by mail — where there is a transport, the person has
 * not switched it off, and they still have access.
 *
 * Every notification in the app is raised through `notify`, so this is the one
 * place that decides who gets mail. A new kind of notification is emailed the
 * day it is written, to the same people and on the same terms.
 */
async function emailNotification(opts: {
  recipientId: string;
  actorId: string;
  storyId?: number;
  featureId?: number;
  message: NotificationMessage;
}): Promise<void> {
  if (!mailConfigured()) return;
  if (opts.recipientId === opts.actorId) return;

  const recipient = await db.user.findUnique({
    where: { id: opts.recipientId },
    select: { email: true, name: true, notifyByEmail: true, banned: true, preferredLocale: true },
  });
  // Somebody whose access was revoked hears nothing more from this app.
  if (!recipient || !recipient.notifyByEmail || recipient.banned) return;

  const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
  const at = (path: string) => new URL(path, base).toString();
  const target =
    opts.storyId !== undefined
      ? { url: at(`/story/${opts.storyId}`), ref: storyRef(opts.storyId) }
      : opts.featureId !== undefined
        ? { url: at(`/frr/${opts.featureId}`), ref: featureRef(opts.featureId) }
        : { url: null, ref: null };

  await sendMail(
    // In the recipient's language — not the actor's, and not the request's.
    notificationEmail(await voiceFor(recipient.preferredLocale), {
      to: recipient.email,
      recipientName: recipient.name,
      message: opts.message,
      ...target,
      settingsUrl: at("/me#email"),
    }),
  );
}

/** Notifications are per recipient, and scoped the same way stories are. */
export function unreadCount(actor: Actor) {
  return db.notification.count({
    where: { recipientId: actor.id, read: false },
  });
}
