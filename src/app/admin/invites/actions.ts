"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/authz";
import { requireFreshAuth } from "@/lib/reauth";
import { authMethods } from "@/lib/auth-methods";
import { getTranslations } from "next-intl/server";
import { record } from "@/lib/audit";
import { changeRole, transferOwnership } from "@/lib/roles";
import { passwordResetEmail, sendMail, voiceFor } from "@/lib/email";
import {
  createInvite,
  InviteError,
  resendInvite,
  revokeInvite,
  isUniqueViolation,
} from "@/lib/invites";
import {
  RESET_TTL_MINUTES,
  issuePasswordSetupUrl,
  revokePasswordSetupLinks,
} from "@/lib/password-reset";

export type InviteFormState = {
  error?: string;
  /** The address that was invited. */
  sent?: string;
  /**
   * Present only when there was nowhere to mail the link, so the admin has to
   * hand it over. Deliberately not returned when mail worked — see
   * CreatedInvite in src/lib/invites.ts.
   */
  handoverUrl?: string;
};

const InviteSchema = z.object({
  email: z.email("That does not look like an email address."),
  name: z.string().trim().max(80).optional(),
});

export async function sendInviteAction(
  _prev: InviteFormState,
  formData: FormData,
): Promise<InviteFormState> {
  // Every action re-checks the role. Rendering the page is not authorisation.
  const admin = await requireAdmin();
  // An invitation mints a whole new account, which outlives any stolen
  // session. Prove it is you.
  await requireFreshAuth("/admin/invites");

  const parsed = InviteSchema.safeParse({
    email: formData.get("email"),
    name: formData.get("name") || undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Check the form." };
  }

  try {
    const { invite, handoverUrl } = await createInvite({
      email: parsed.data.email,
      name: parsed.data.name ?? null,
      invitedById: admin.id,
    });
    await record({
      action: "invite.sent",
      actor: admin,
      subject: invite.email,
      detail: {
        role: invite.role,
        expiresAt: invite.expiresAt.toISOString(),
        delivery: handoverUrl ? "handover" : "email",
      },
    });
    revalidatePath("/admin/invites");
    return { sent: invite.email, handoverUrl };
  } catch (e) {
    if (e instanceof InviteError) return { error: e.message };
    if (isUniqueViolation(e)) {
      return { error: "That address already has an invite waiting." };
    }
    console.error("invite failed", e);
    return {
      error:
        "The invite could not be sent. Check the mail transport and try again.",
    };
  }
}

export async function resendInviteAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  // Re-sending rotates the token, so it hands out a working link exactly the
  // way the first one did.
  await requireFreshAuth("/admin/invites");
  const id = String(formData.get("id") ?? "");
  try {
    const { invite } = await resendInvite(id);
    await record({ action: "invite.resent", actor: admin, subject: invite.email });
  } catch (e) {
    if (!(e instanceof InviteError)) throw e;
  }
  revalidatePath("/admin/invites");
}

export async function revokeInviteAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const invite = await db.invite.findUnique({ where: { id }, select: { email: true } });
  await revokeInvite(id);
  if (invite) {
    await record({ action: "invite.revoked", actor: admin, subject: invite.email });
  }
  revalidatePath("/admin/invites");
}

/**
 * Reset a member's password.
 *
 * The answer to "I have forgotten it", and to "I wiped the phone my passkey
 * lived on". Mints a single-use link that lets them choose a new password —
 * it does not sign anybody in, which is the meaningful difference from the
 * sign-in link this replaces. Whoever holds that link can set a password and
 * then has to use it; the old one stops working the moment they do.
 *
 * Mailed when there is a transport, handed to the admin when there is not,
 * which is the same split invitations use and the reason the app needs no
 * mail server at all.
 */
export async function resetPasswordAction(
  _prev: InviteFormState,
  formData: FormData,
): Promise<InviteFormState> {
  const admin = await requireAdmin();
  // Passwords are off for this deployment: there is none to reset, and the
  // link would lead to an endpoint that refuses. The guest list offers no
  // control for it; this refuses before a link is minted.
  if (!authMethods().local) return { error: (await getTranslations("passwordsOff"))("refused") };
  // A reset link is the ability to become somebody else. This is the single
  // most valuable thing a captured admin session could be pointed at.
  await requireFreshAuth("/admin/invites");
  const userId = String(formData.get("userId") ?? "");

  const target = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true, preferredLocale: true },
  });
  if (!target) return { error: "No such member." };

  let url: string | null;
  try {
    url = await db.$transaction(async (tx) => {
      // Not for an admin (#129): with co-admins, a reset link for another
      // admin would let one take over the other's account. Admins look after
      // their own sign-in; the guest list renders no control for it. Read
      // under a lock, so a promotion cannot land between this and the link.
      const [row] = await tx.$queryRaw<Array<{ role: string }>>`
        SELECT "role"::text AS "role" FROM "user" WHERE "id" = ${target.id} FOR UPDATE`;
      if (row?.role !== "client") return null;
      // Any earlier link goes first: "reset it again" should leave exactly one
      // live link, and the older one is the likelier to have gone astray.
      await revokePasswordSetupLinks(target.id, tx);
      return issuePasswordSetupUrl(target.id, tx);
    });
  } catch (error) {
    console.error("password reset failed", error);
    return { error: "That link could not be created. Try again." };
  }
  if (!url) return { error: "An admin's password is not reset from here." };

  // A transport that refuses is treated as no transport: the link already
  // exists, and showing it to the admin beats losing it to a bounced send.
  let delivered = false;
  try {
    delivered = await sendMail(
      passwordResetEmail(await voiceFor(target.preferredLocale), {
        to: target.email,
        url,
        expiresInMinutes: RESET_TTL_MINUTES,
      }),
    );
  } catch (error) {
    console.error("reset mail failed; handing the link over instead", error);
  }

  await record({
    action: "password.reset_requested",
    actor: admin,
    subject: target.email,
    detail: {
      forName: target.name,
      validMinutes: RESET_TTL_MINUTES,
      delivery: delivered ? "email" : "handover",
    },
  });

  revalidatePath("/admin/invites");
  // Same rule as invitations: when the link was delivered it stays inside the
  // message, so not even the admin who triggered it can replay it.
  return delivered ? { sent: target.email } : { sent: target.email, handoverUrl: url };
}

/**
 * Revoke, or restore, a member's access.
 *
 * Suspension rather than deletion, deliberately. `Story.uploaderId` cascades,
 * so removing the row would take their whole print history with it — tickets
 * you finished, conversations you had, and the audit trail's actor links.
 * Somebody leaving the office is not a reason to lose the record of what was
 * printed for them.
 *
 * Two things have to happen together or the control is theatre. The admin
 * plugin refuses to create a session for a suspended account, which shuts the
 * door; it does nothing about the session they are already holding, which
 * would keep working until it expired. So the sessions go too, and
 * `currentUser()` refuses a suspended account besides.
 */
export async function setMemberAccessAction(
  _prev: InviteFormState,
  formData: FormData,
): Promise<InviteFormState> {
  const admin = await requireAdmin();
  // Both directions: revoking locks a colleague out, restoring lets somebody
  // back in who was deliberately shut out.
  await requireFreshAuth("/admin/invites");
  const userId = String(formData.get("userId") ?? "");
  const revoke = String(formData.get("revoke") ?? "") === "true";

  const target = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true },
  });
  if (!target) return { error: "No such member." };

  // An admin is not suspended while they are one: make them a member first
  // (#129). That keeps the last admin from being locked out by this door, and
  // it is here rather than only in the UI, which renders no control for them.
  // The role is part of the write, so a promotion at the same moment cannot
  // leave a suspended admin.
  const { count } = await db.user.updateMany({
    where: { id: target.id, role: "client" },
    data: revoke
      ? { banned: true, banReason: `Access revoked by ${admin.name}`, banExpires: null }
      : { banned: false, banReason: null, banExpires: null },
  });
  if (count === 0) return { error: "An admin cannot be suspended. Make them a member first." };

  if (revoke) {
    // Shut the door they are already through, not only the one they would
    // come back to.
    await db.session.deleteMany({ where: { userId: target.id } });
  }

  await record({
    action: revoke ? "access.revoked" : "access.restored",
    actor: admin,
    subject: target.email,
    detail: { forName: target.name },
  });

  revalidatePath("/admin/invites");
  return { sent: target.email };
}

/**
 * Make a member an admin, or an admin a member again (#129). The rules — not
 * yourself, not the owner, not a suspended account, sessions ended, on the
 * audit trail — are `changeRole`'s, in src/lib/roles.ts.
 */
export async function setMemberRoleAction(
  _prev: InviteFormState,
  formData: FormData,
): Promise<InviteFormState> {
  const admin = await requireAdmin();
  // Another admin outlives any stolen session; so does taking one away.
  await requireFreshAuth("/admin/invites");
  const userId = String(formData.get("userId") ?? "");
  const role = String(formData.get("role") ?? "");
  if (role !== "admin" && role !== "client") return { error: "Choose admin or member." };

  const outcome = await changeRole(admin, userId, role);
  if (!outcome.ok) {
    return {
      error: {
        self: "You cannot change your own role. Another admin can.",
        owner: "They own the printer. Only they can hand it over.",
        missing: "No such member.",
        suspended: "Restore their access before making them an admin.",
        unchanged: role === "admin" ? "They are already an admin." : "They are already a member.",
        "not-admin": "You are no longer an admin.",
      }[outcome.reason],
    };
  }

  revalidatePath("/admin/invites");
  return { sent: outcome.email };
}

/**
 * Hand the printer over: another admin becomes the owner, and whoever did it
 * stays an admin the new owner can make a member. `transferOwnership` holds the
 * rules, in src/lib/roles.ts.
 */
export async function transferOwnershipAction(
  _prev: InviteFormState,
  formData: FormData,
): Promise<InviteFormState> {
  const admin = await requireAdmin();
  // Not something a borrowed session should be able to give away.
  await requireFreshAuth("/admin/invites");

  const outcome = await transferOwnership(admin, String(formData.get("userId") ?? ""));
  if (!outcome.ok) {
    return {
      error: {
        self: "You already own the printer.",
        "not-owner": "Only the printer owner can hand it over.",
        missing: "No such member.",
        "not-admin": "Make them an admin first.",
      }[outcome.reason],
    };
  }

  // The whole app: the owner's name is in its copy.
  revalidatePath("/", "layout");
  return { sent: outcome.email };
}
