"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";

import { setMemberRoleAction, type InviteFormState } from "@/app/admin/invites/actions";
import { Notice } from "@/components/ui";

function Submit({ promote, name }: { promote: boolean; name: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="stamp cursor-pointer rounded-chip border-[3px] border-ink bg-aqua px-[15px] py-[6px] font-mono text-[11.5px] font-bold uppercase text-ink hover:bg-sun disabled:opacity-50"
    >
      {pending ? "Working…" : promote ? `Make ${name} an admin` : `Make ${name} a member`}
    </button>
  );
}

/**
 * Co-admins (#129): "they have the printer this week too".
 *
 * Behind a disclosure, like revoking access, because it is not an everyday
 * action and it hands over the whole admin surface: the pass, the guest list,
 * settings, mail and the audit log. Never rendered on your own row, nor on the
 * owner's — nobody changes their own role, nobody makes the owner a member —
 * and the action holds both whatever the page shows (src/lib/roles.ts).
 */
export function MemberRole({ userId, name, admin }: { userId: string; name: string; admin: boolean }) {
  const [state, formAction] = useActionState<InviteFormState, FormData>(setMemberRoleAction, {});

  return (
    <details>
      <summary className="stamp inline-block cursor-pointer list-none rounded-chip border-[3px] border-ink bg-porcelain px-[15px] py-[8px] text-[14px] font-bold text-ink hover:bg-sun">
        {admin ? "Make a member?" : "Make an admin?"}
      </summary>
      <form action={formAction} className="mt-[8px] max-w-[560px]">
        <input type="hidden" name="userId" value={userId} />
        <input type="hidden" name="role" value={admin ? "client" : "admin"} />
        <div className="rounded-card border-[3px] border-ink bg-cream-2 p-[11px]">
          <p className="m-0 mb-[8px] text-[13.5px] leading-[1.45] text-ink-2">
            {admin ? (
              <>
                {name} goes back to sending requests: no pass, no guest list, no
                settings. Their tickets stay as they are. Signs them out
                everywhere; recorded in the audit log.
              </>
            ) : (
              <>
                {name} runs the printer with you: the pass, the guest list,
                settings, mail and the audit log, and every new request is
                announced to them too. They sign in again to pick it up.
                Recorded in the audit log.
              </>
            )}
          </p>
          <Submit promote={!admin} name={name} />
        </div>
        {state.error && (
          <div className="mt-[8px]">
            <Notice tone="warn">{state.error}</Notice>
          </div>
        )}
      </form>
    </details>
  );
}
