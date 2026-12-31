/**
 * Keep React's own bookkeeping out of what a form sends.
 *
 * For a server action behind `useActionState`, React writes the call into the
 * form as hidden inputs named `$ACTION_1:0`, `$ACTION_1:1`…, so that it can be
 * posted with no script running. Once the page is live they serve no purpose,
 * but the browser still sends them, as `name="_1_$ACTION_1:1"` in a part's
 * header — and a colon there is what the OWASP Core Rule Set refuses (rule
 * 922130, on at its default level). Behind such a firewall the form answers
 * 403 and the request never reaches this app.
 *
 * So the inputs stay in the page, and are dropped as the browser gathers the
 * form. A submission made without script, or before it has loaded, still
 * carries them: there they are the only thing that says which action to run.
 *
 * Give this as the `ref` of any form whose action comes from `useActionState`.
 */
export function withoutActionFields(form: HTMLFormElement | null) {
  if (!form) return;
  form.addEventListener("formdata", dropActionFields);
  return () => form.removeEventListener("formdata", dropActionFields);
}

function dropActionFields({ formData }: FormDataEvent) {
  for (const name of [...formData.keys()]) {
    if (name.startsWith("$ACTION_")) formData.delete(name);
  }
}
