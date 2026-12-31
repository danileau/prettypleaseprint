"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";

import { transferOwnershipAction, type InviteFormState } from "@/app/admin/invites/actions";
import { Notice } from "@/components/ui";

function Submit({ name }: { name: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="stamp cursor-pointer rounded-chip border-[3px] border-ink bg-cherry-wash px-[15px] py-[6px] font-mono text-[11.5px] font-bold uppercase text-cherry-dk hover:bg-cherry hover:text-cream disabled:opacity-50"
    >
      {pending ? "Working…" : `Make ${name} the owner`}
    </button>
  );
}

/**
 * The printer changes hands (#129). Rendered for the owner only, on another
 * admin's row. In the colours of the destructive controls: whoever presses it
 * cannot take it back, only be given it back. `transferOwnership` in
 * src/lib/roles.ts holds the rules whatever the page shows.
 */
export function HandOver({ userId, name }: { userId: string; name: string }) {
  const [state, formAction] = useActionState<InviteFormState, FormData>(transferOwnershipAction, {});

  return (
    <details>
      <summary className="stamp inline-block cursor-pointer list-none rounded-chip border-[3px] border-ink bg-cherry-wash px-[15px] py-[8px] text-[14px] font-bold text-cherry-dk hover:bg-cherry-dk hover:text-cream">
        Hand the printer over?
      </summary>
      <form action={formAction} className="mt-[8px] max-w-[560px]">
        <input type="hidden" name="userId" value={userId} />
        <input type="hidden" name="handOver" value="true" />
        <div className="rounded-card border-[3px] border-ink bg-cream-2 p-[11px]">
          <p className="m-0 mb-[8px] text-[13.5px] leading-[1.45] text-ink-2">
            {name} becomes the printer owner: the one the app names, and the one
            no other admin can make a member. You stay an admin, and {name} can
            change that. Only {name} can hand it back. Recorded in the audit log.
          </p>
          <Submit name={name} />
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
