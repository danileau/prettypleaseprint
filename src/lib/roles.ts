import "server-only";

import { Prisma } from "@prisma/client";

import { auditRow } from "@/lib/audit";
import { db } from "@/lib/db";
import { revokePasswordSetupLinks } from "@/lib/password-reset";
import type { Actor } from "@/lib/scope";

/**
 * Making a member an admin, or an admin a member again (#129), and handing the
 * printer over.
 *
 * The rules, each checked here and not only by what the page renders:
 *
 *   - Only an admin does it, and the action asks them for a fresh sign-in
 *     first (`requireFreshAuth`): a new admin outlives any stolen session.
 *   - Nobody changes their own role, and nobody makes the owner a member. So
 *     there is always an admin, and always the owner among them.
 *   - Only the owner hands the ownership over, and only to somebody who is an
 *     admin already. They stay an admin; the new owner can change that.
 *   - A suspended account is not promoted; it is restored first, on purpose.
 *   - Both directions end the person's sessions. A demoted admin must not keep
 *     the pass open in a tab; a promoted member signs in again and finds it.
 *   - Both directions kill any reset link still out for them. One minted while
 *     they were a member would otherwise open an admin's account.
 *
 * Every change here first locks every admin row and the target's, in one order.
 * Two admins demoting each other at the same moment are serialised: the second
 * waits, then reads the first one's change, finds that it is no longer an
 * admin, and is refused. The target's lock does the same against a suspension
 * (`setMemberAccessAction`) and a password reset (`resetPasswordAction`).
 *
 * The database holds the owner's rule as well: at most one owner, and only an
 * admin (`user_single_owner` and `user_owner_is_admin`).
 *
 * The audit row is written in the same transaction, so a role never changes
 * without its `user.role_changed` row, nor the other way round.
 */

export type RoleChangeOutcome =
  | { ok: true; email: string; role: "admin" | "client" }
  | { ok: false; reason: "self" | "owner" | "missing" | "suspended" | "unchanged" | "not-admin" };

export type TransferOutcome =
  | { ok: true; email: string }
  | { ok: false; reason: "self" | "not-owner" | "missing" | "not-admin" };

type Locked = { id: string; role: string; isOwner: boolean };

/** Every admin and the target, locked until the transaction ends. */
const lockAdminsAnd = (tx: Prisma.TransactionClient, targetId: string) =>
  tx.$queryRaw<Locked[]>(
    Prisma.sql`SELECT "id", "role"::text AS "role", "isOwner" FROM "user"
      WHERE "role" = 'admin' OR "id" = ${targetId} ORDER BY "id" FOR UPDATE`,
  );

export async function changeRole(actor: Actor, targetId: string, role: "admin" | "client"): Promise<RoleChangeOutcome> {
  if (targetId === actor.id) return { ok: false, reason: "self" };

  return db.$transaction(async (tx) => {
    const locked = await lockAdminsAnd(tx, targetId);
    // The actor's own role, as of this transaction — not as of their session.
    if (!locked.some((r) => r.id === actor.id && r.role === "admin")) return { ok: false, reason: "not-admin" } as const;

    const target = await tx.user.findUnique({
      where: { id: targetId },
      select: { id: true, email: true, name: true, role: true, banned: true, isOwner: true },
    });
    if (!target) return { ok: false, reason: "missing" } as const;
    if (target.role === role) return { ok: false, reason: "unchanged" } as const;
    if (target.isOwner) return { ok: false, reason: "owner" } as const;
    if (role === "admin" && target.banned) return { ok: false, reason: "suspended" } as const;

    await tx.user.update({ where: { id: target.id }, data: { role } });
    await tx.session.deleteMany({ where: { userId: target.id } });
    await revokePasswordSetupLinks(target.id, tx);
    await tx.auditEvent.create({
      data: await auditRow({
        action: "user.role_changed",
        actor,
        subject: target.email,
        detail: { forName: target.name, from: target.role, to: role },
      }),
    });
    return { ok: true, email: target.email, role } as const;
  });
}

/** The owner names another admin the owner, and stays on as an admin. */
export async function transferOwnership(actor: Actor, targetId: string): Promise<TransferOutcome> {
  if (targetId === actor.id) return { ok: false, reason: "self" };

  return db.$transaction(async (tx) => {
    const locked = await lockAdminsAnd(tx, targetId);
    if (!locked.some((r) => r.id === actor.id && r.isOwner)) return { ok: false, reason: "not-owner" } as const;

    const target = await tx.user.findUnique({
      where: { id: targetId },
      select: { id: true, email: true, name: true, role: true, banned: true },
    });
    if (!target) return { ok: false, reason: "missing" } as const;
    if (target.role !== "admin" || target.banned) return { ok: false, reason: "not-admin" } as const;

    // Given up first: the index allows one owner at every moment.
    await tx.user.update({ where: { id: actor.id }, data: { isOwner: false } });
    await tx.user.update({ where: { id: target.id }, data: { isOwner: true } });
    await tx.auditEvent.create({
      data: await auditRow({
        action: "user.ownership_transferred",
        actor,
        subject: target.email,
        detail: { forName: target.name, from: actor.email, to: target.email },
      }),
    });
    return { ok: true, email: target.email } as const;
  });
}
