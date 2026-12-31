import "./_env";
/**
 * End-to-end check of the admin queue and the status flow.
 *
 *   npm run verify:queue
 *
 * Drives the real forms — the admin panel is plain server-rendered forms, so
 * this posts exactly what a browser with JavaScript off would post. Which is
 * also the point: the flow has to work without a client bundle.
 *
 * DESTRUCTIVE: wipes users and stories. Development database only.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { PrismaClient } from "@prisma/client";

import { db } from "../src/lib/db";
import { clientIpFrom, ipSource } from "../src/lib/client-ip";
import { BOARD, nextStatus, storyRef as storyRefOf } from "../src/lib/scope";
import { CONTRIBUTORS } from "../src/lib/contributors";
import { issuePasswordSetupUrl } from "../src/lib/password-reset";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) =>
  console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

class Browser {
  jar = new Map<string, string>();
  private store(r: Response) {
    for (const line of r.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      const k = pair!.slice(0, i).trim();
      const v = pair!.slice(i + 1).trim();
      if (!v || line.includes("Max-Age=0")) this.jar.delete(k);
      else this.jar.set(k, v);
    }
  }
  private headers(): Record<string, string> {
    const h: Record<string, string> = { origin: APP };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    return h;
  }
  async raw(url: string, init: RequestInit = {}) {
    const r = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { ...(init.headers ?? {}), ...this.headers() },
    });
    this.store(r);
    return r;
  }
  async go(url: string, init: RequestInit = {}) {
    let r = await this.raw(url, init);
    for (let i = 0; i < 8; i++) {
      const loc = r.headers.get("location");
      if (!loc || r.status < 300 || r.status >= 400) break;
      r = await this.raw(new URL(loc, url).toString());
    }
    return r;
  }
  /** Replays a server-action form the way a JS-less browser does. */
  async submit(url: string, html: string, formIndex: number, values: Record<string, string>) {
    const forms = html.match(/<form\b[\s\S]*?<\/form>/g) ?? [];
    const form = forms[formIndex];
    if (!form) throw new Error(`no form #${formIndex} on ${url}`);
    const body = new FormData();
    for (const tag of form.match(/<input\b[^>]*>/g) ?? []) {
      if (!tag.includes('type="hidden"')) continue;
      const n = /name="([^"]*)"/.exec(tag)?.[1];
      const v = /value="([^"]*)"/.exec(tag)?.[1] ?? "";
      if (n) body.append(unescapeHtml(n), unescapeHtml(v));
    }
    for (const [k, v] of Object.entries(values)) body.set(k, v);
    return this.raw(url, { method: "POST", body });
  }
}
/**
 * React SSR puts an empty comment between static text and an interpolation,
 * so "offers {tip}" reaches the wire as "offers <!-- -->A beer". Asserting on
 * the raw markup therefore fails on copy that is perfectly correct.
 */
const rendered = (html: string) => html.replace(/<!--\s*-->/g, "");

/** Reads one parameter out of a Location header, with form decoding. */
function paramOf(location: string | null, key: string): string {
  if (!location) return "";
  const q = location.split("?")[1] ?? "";
  return new URLSearchParams(q).get(key) ?? "";
}

const unescapeHtml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
   .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * A signed-in browser for an existing user row.
 *
 * Takes the id as well as the address because a password is set against the
 * account, not the mailbox: `ensureCredentials` gives the row a username and
 * a password through the app's own reset endpoint, and the sign-in below is
 * the same request the sign-in form makes. `verify:auth` owns the real
 * registration path; this is the short way to a session.
 */
async function signIn(user: { id: string; email: string }): Promise<Browser> {
  const b = new Browser();
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await ensureCredentials(APP, user.id, usernameFor(user.email));
  await signInWithPassword(b, APP, usernameFor(user.email));
  return b;
}

/** Finds the index of the form whose markup contains a marker. */
function formIndexContaining(html: string, marker: string): number {
  const forms = html.match(/<form\b[\s\S]*?<\/form>/g) ?? [];
  return forms.findIndex((f) => f.includes(marker));
}

async function makeStory(uploaderId: string, title: string, status = "Requested") {
  return db.story.create({
    data: {
      title, status: status as never, uploaderId,
      material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
      quantity: 1, note: "", filename: "part.stl", fileSize: 1234,
      mimeType: "model/stl", storageKey: `k-${title}`, dims: "10 × 10 × 10 mm",
    },
  });
}

async function main() {
  section("setup");
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await db.auditEvent.deleteMany();
  await db.notification.deleteMany();
  await db.story.deleteMany();
  await db.verification.deleteMany();
  await db.session.deleteMany();
  await db.invite.deleteMany();
  await db.user.deleteMany({ where: { role: "client" } });
  // Co-admins a killed run promoted (#129) and never put back.
  await db.user.deleteMany({ where: { role: "admin", email: { endsWith: "@office.example" } } });

  const admin = await db.user.findFirst({ where: { role: "admin" }, orderBy: [{ isOwner: "desc" }, { createdAt: "asc" }] });
  if (!admin) throw new Error("No admin — run npm run db:seed");
  const ayla = await db.user.create({
    data: { email: "ayla@office.example", name: "Ayla Berg", initials: "AY",
            role: "client", emailVerified: true, invitedById: admin.id },
  });

  let ruben = await signIn(admin);
  const client = await signIn(ayla);
  console.info(`  admin=${admin.email}  client=${ayla.email}`);

  // ------------------------------------------------------------------
  section("the queue is admin-only");
  const denied = await client.go(`${APP}/queue`);
  check("a client gets 404, not 403", denied.status === 404, `status ${denied.status}`);

  const home = await client.go(`${APP}/`);
  check("a client's home is the rail, not the queue",
        rendered(await home.text()).includes("The backlog"));

  const adminHome = await ruben.go(`${APP}/`);
  check("the admin's home is the queue",
        rendered(await adminHome.text()).includes("queue"));

  // ------------------------------------------------------------------
  section("accepting a ticket");
  const story = await makeStory(ayla.id, "Hook for the monitor arm");
  let page = await (await ruben.go(`${APP}/queue`)).text();
  check("it shows up under Waiting on you",
        page.includes("Waiting on you") && page.includes("Hook for the monitor arm"));
  check("with the wish spelled out", rendered(page).includes("offers A beer"),
        "the wish line did not render as expected");

  const acceptIdx = formIndexContaining(page, "Accept it");
  const accepted = await ruben.submit(`${APP}/queue`, page, acceptIdx, {});
  check("accept redirects with a result",
        accepted.status >= 300 && accepted.status < 400,
        `status ${accepted.status}`);

  let row = await db.story.findUnique({ where: { id: story.id } });
  check("Requested -> Accepted", row?.status === "Accepted", String(row?.status));
  check("the uploader was notified",
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: story.id } })) === 1);
  check("and it was audited",
        (await db.auditEvent.count({ where: { action: "story.status_changed" } })) === 1);
  // `+` is form encoding for a space; decodeURIComponent leaves it alone,
  // so the message has to be read with URLSearchParams.
  check("the toast names the person told",
        paramOf(accepted.headers.get("location"), "toast").includes("Ayla Berg notified"),
        paramOf(accepted.headers.get("location"), "toast"));

  // ------------------------------------------------------------------
  section("priority orders the queue, and is changed on the ticket");
  const routine = await makeStory(ayla.id, "Routine drawer organiser");
  const rush = await makeStory(ayla.id, "Rush job for Friday");
  await db.story.update({ where: { id: rush.id }, data: { priority: "high" } });
  const someday = await makeStory(ayla.id, "Someday desk toy");
  await db.story.update({ where: { id: someday.id }, data: { priority: "low" } });

  const ordered = rendered(await (await ruben.go(`${APP}/queue`)).text());
  const at = (title: string) => ordered.indexOf(title);
  check("the urgent one is first in Waiting on you, though it was filed later",
        at("Rush job for Friday") > 0 && at("Rush job for Friday") < at("Routine drawer organiser") &&
        at("Routine drawer organiser") < at("Someday desk toy"),
        `${at("Rush job for Friday")} / ${at("Routine drawer organiser")} / ${at("Someday desk toy")}`);

  const ticket = await (await client.go(`${APP}/story/${routine.id}`)).text();
  const prioForm = (ticket.match(/<form\b[\s\S]*?<\/form>/g) ?? [])
    .findIndex((f) => f.includes('name="priority"'));
  check("the requester's ticket offers a priority control", prioForm >= 0);
  const set = await client.submit(`${APP}/story/${routine.id}`, ticket, prioForm, { priority: "high" });
  check("submitting it is accepted", set.status >= 300 && set.status < 400, `status ${set.status}`);
  check("and the ticket's priority changed",
        (await db.story.findUnique({ where: { id: routine.id } }))?.priority === "high");
  const board = rendered(await (await client.go(`${APP}/board`)).text());
  const cardOf = (title: string) => {
    const i = board.indexOf(title);
    return i < 0 ? "" : board.slice(Math.max(0, i - 900), i);
  };
  check("a high ticket's card says so", />High</.test(cardOf("Routine drawer organiser")));
  await db.story.update({ where: { id: routine.id }, data: { priority: "medium" } });
  const boardAfter = rendered(await (await client.go(`${APP}/board`)).text());
  const j = boardAfter.indexOf("Routine drawer organiser");
  check("a medium one's does not",
        j > 0 && !/>(High|Medium|Low)</.test(boardAfter.slice(Math.max(0, j - 900), j)));

  await db.story.update({ where: { id: routine.id }, data: { status: "Done" } });
  const done = await (await client.go(`${APP}/story/${routine.id}`)).text();
  check("a finished ticket no longer offers the control", !done.includes('name="priority"'));
  await db.story.deleteMany({ where: { id: { in: [routine.id, rush.id, someday.id] } } });

  // ------------------------------------------------------------------
  section("prints by person — the owner picks people and sees what they sent");
  const bea = await db.user.create({
    data: { email: "bea@office.example", name: "Bea Quist", initials: "BQ", role: "client",
            emailVerified: true, invitedById: admin.id },
  });
  const aylaPart = await makeStory(ayla.id, "Ayla's cable clip");
  const beaPart = await makeStory(bea.id, "Bea's phone stand", "Done");
  const beaOther = await makeStory(bea.id, "Bea's declined thing", "Declined");

  const hidden = await client.go(`${APP}/admin/prints`);
  check("a client gets 404 for the page", hidden.status === 404, `status ${hidden.status}`);
  check("and for a selection naming a colleague",
        (await client.go(`${APP}/admin/prints?who=${bea.id}`)).status === 404);

  const nobody = rendered(await (await ruben.go(`${APP}/admin/prints`)).text());
  check("with nobody picked it lists the people, each with their count, and no tickets",
        nobody.includes("Bea Quist") && nobody.includes(ayla.name) &&
        nobody.includes("Nobody picked yet") && !nobody.includes("Bea's phone stand"));

  const justBea = rendered(await (await ruben.go(`${APP}/admin/prints?who=${bea.id}`)).text());
  check("picking one person shows everything they uploaded, in any state",
        justBea.includes("Bea's phone stand") && justBea.includes("Bea's declined thing") &&
        justBea.includes("2 tickets from Bea Quist"));
  check("and nobody else's", !justBea.includes("Ayla's cable clip"));

  const both = rendered(await (await ruben.go(`${APP}/admin/prints?who=${bea.id}&who=${ayla.id}`)).text());
  check("picking several shows all of theirs",
        both.includes("Bea's phone stand") && both.includes("Ayla's cable clip"));
  check("a picked person's link takes them back out",
        both.includes(`href="/admin/prints?who=${ayla.id}"`) || both.includes(`href="/admin/prints?who=${bea.id}"`));

  const junk = rendered(await (await ruben.go(`${APP}/admin/prints?who=nobody-real&who=${bea.id}`)).text());
  // Asserted on the links the page draws, not on the whole document: Next
  // copies the raw query string into its own payload, so the junk id is in the
  // HTML either way and "it appears nowhere" would fail for a correct page.
  check("an id that names nobody is dropped — it is in none of the links the page builds",
        junk.includes("Bea's phone stand") && !/href="[^"]*nobody-real/.test(junk) &&
        junk.includes("2 tickets from Bea Quist"));

  const guestRows = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("the guest list links each member to their prints",
        guestRows.includes(`/admin/prints?who=${bea.id}`));

  await db.story.deleteMany({ where: { id: { in: [aylaPart.id, beaPart.id, beaOther.id] } } });
  await db.user.delete({ where: { id: bea.id } });

  // ------------------------------------------------------------------
  section("the flow only moves forward, one step at a time");
  for (const expected of ["Printing", "Delivery", "Done"]) {
    page = await (await ruben.go(`${APP}/queue`)).text();
    const idx = formIndexContaining(page, `Move to ${expected}`);
    check(`the only offer is "Move to ${expected}"`, idx >= 0);
    if (idx < 0) break;
    await ruben.submit(`${APP}/queue`, page, idx, {});
    row = await db.story.findUnique({ where: { id: story.id } });
    check(`advanced to ${expected}`, row?.status === expected, String(row?.status));
  }

  // Delivery is the end of the line; posting again must not wrap around.
  const atEnd = await ruben.raw(`${APP}/queue`, {
    method: "POST",
    body: (() => { const f = new FormData(); f.set("id", String(story.id)); f.set("from", "/queue"); return f; })(),
  });
  row = await db.story.findUnique({ where: { id: story.id } });
  check("a bare POST cannot drive an action", row?.status === "Done",
        `status is now ${row?.status} (raw POST returned ${atEnd.status})`);

  // ------------------------------------------------------------------
  section("declining");
  const fresh = await makeStory(ayla.id, "Cable comb, 6 slots");
  page = await (await ruben.go(`${APP}/queue`)).text();
  const declineIdx = formIndexContaining(page, "Yes, decline");
  await ruben.submit(`${APP}/queue`, page, declineIdx, {});
  row = await db.story.findUnique({ where: { id: fresh.id } });
  check("Requested -> Declined", row?.status === "Declined", String(row?.status));
  check("declining is audited",
        (await db.auditEvent.count({ where: { action: "story.declined" } })) === 1);

  /*
   * A bare POST carries no action id, so Next never routes it and nothing runs.
   * That makes this a check that a stray POST at the page URL is inert — NOT a
   * check that the transition rule holds, which it would pass even if
   * `assertTransition` were deleted.
   *
   * The rule itself is covered, and properly: `verify:api` asserts a 403 for
   * declining an Accepted ticket, and both front doors call the same
   * `src/lib/stories.ts`, so the service is exercised either way. Named for
   * what it does rather than what it looks like it does.
   */
  const late = await makeStory(ayla.id, "Too late to decline", "Printing");
  const lateRes = await ruben.raw(`${APP}/story/${late.id}`, {
    method: "POST",
    body: (() => { const f = new FormData(); f.set("id", String(late.id)); f.set("from", `/story/${late.id}`); return f; })(),
  });
  row = await db.story.findUnique({ where: { id: late.id } });
  check("a stray POST at a ticket URL is inert", row?.status === "Printing",
        `status ${row?.status}, response ${lateRes.status}`);

  // ------------------------------------------------------------------
  section("flagging");
  const flagged = await makeStory(ayla.id, "Thin walls somewhere", "Accepted");
  page = await (await ruben.go(`${APP}/story/${flagged.id}`)).text();
  const flagIdx = formIndexContaining(page, 'name="reason"');
  await ruben.submit(`${APP}/story/${flagged.id}`, page, flagIdx, { reason: "walls are 0.6mm in two spots" });
  row = await db.story.findUnique({ where: { id: flagged.id } });
  check("the ticket is flagged", row?.flagged === true);
  check("with the reason the admin typed",
        row?.flagReason === "walls are 0.6mm in two spots", row?.flagReason ?? "");
  check("flagging does NOT change the status", row?.status === "Accepted", String(row?.status));
  check("the reason reaches the uploader's notification",
        (await db.notification.findFirst({
          where: { recipientId: ayla.id, storyId: flagged.id }, orderBy: { createdAt: "desc" },
        }))?.text.includes("0.6mm") === true);

  const emptyReason = await ruben.submit(`${APP}/story/${flagged.id}`,
    await (await ruben.go(`${APP}/story/${flagged.id}`)).text(),
    formIndexContaining(await (await ruben.go(`${APP}/story/${flagged.id}`)).text(), 'name="reason"'),
    { reason: "x" });
  check("a reason under three characters is refused",
        paramOf(emptyReason.headers.get("location"), "error").length > 0,
        emptyReason.headers.get("location") ?? "");

  page = await (await ruben.go(`${APP}/story/${flagged.id}`)).text();
  const clearIdx = formIndexContaining(page, "Clear the flag");
  check("a flag can be cleared", clearIdx >= 0, "no way to clear it — that is a dead end");
  if (clearIdx >= 0) {
    await ruben.submit(`${APP}/story/${flagged.id}`, page, clearIdx, {});
    row = await db.story.findUnique({ where: { id: flagged.id } });
    check("clearing removes the flag and its reason",
          row?.flagged === false && row?.flagReason === null);
  }

  // ------------------------------------------------------------------
  section("a client cannot drive any of it");
  const target = await makeStory(ayla.id, "Not yours to move");
  const before = target.status;
  for (const [label, path] of [
    ["queue", `${APP}/queue`],
    ["story detail", `${APP}/story/${target.id}`],
  ] as Array<[string, string]>) {
    const f = new FormData();
    f.set("id", String(target.id));
    f.set("from", path.replace(APP, ""));
    await client.raw(path, { method: "POST", body: f });
    const after = await db.story.findUnique({ where: { id: target.id } });
    check(`posting the ${label} action as a client changes nothing`,
          after?.status === before, `status became ${after?.status}`);
  }
  // The verbs those owner actions write, named — not every `story.*`. A client
  // is a legitimate actor on some of them now (changing the priority of their
  // own ticket, above), and "no story verb at all" would have this check fail
  // for a reason that has nothing to do with what it is guarding.
  check("the client never appears as the actor of an owner's action",
        (await db.auditEvent.count({
          where: {
            actorId: ayla.id,
            action: { in: ["story.status_changed", "story.declined", "story.flagged", "story.flag_cleared"] },
          },
        })) === 0);

  // ------------------------------------------------------------------
  section("the conversation");
  const talk = await makeStory(ayla.id, "Something to discuss", "Accepted");

  // The client writes first.
  let talkPage = await (await client.go(`${APP}/story/${talk.id}`)).text();
  let sayIdx = formIndexContaining(talkPage, 'name="body"');
  check("a client gets a composer on their own ticket", sayIdx >= 0);
  await client.submit(`${APP}/story/${talk.id}`, talkPage, sayIdx, {
    body: "Slate if you have it, otherwise anything dark.",
  });
  let thread = await db.comment.findMany({ where: { storyId: talk.id } });
  check("the comment is stored", thread.length === 1, `${thread.length} comments`);
  check("attributed to the client", thread[0]?.authorId === ayla.id);
  check("and the printer owner is told",
        (await db.notification.count({
          where: { recipientId: admin.id, storyId: talk.id },
        })) === 1);
  check("the client is not told about their own comment",
        (await db.notification.count({
          where: { recipientId: ayla.id, storyId: talk.id },
        })) === 0);

  // The owner replies.
  talkPage = await (await ruben.go(`${APP}/story/${talk.id}`)).text();
  check("the earlier comment is on the page",
        rendered(talkPage).includes("otherwise anything dark"));
  sayIdx = formIndexContaining(talkPage, 'name="body"');
  await ruben.submit(`${APP}/story/${talk.id}`, talkPage, sayIdx, {
    body: "Only bone white on the spool today — alright?",
  });
  check("the reply is stored",
        (await db.comment.count({ where: { storyId: talk.id } })) === 2);
  check("and this time the uploader is told",
        (await db.notification.count({
          where: { recipientId: ayla.id, storyId: talk.id },
        })) === 1);
  check("commenting is audited",
        (await db.auditEvent.count({ where: { action: "comment.added" } })) === 2);

  // Empty is refused.
  const emptySaid = await client.submit(
    `${APP}/story/${talk.id}`,
    await (await client.go(`${APP}/story/${talk.id}`)).text(),
    formIndexContaining(await (await client.go(`${APP}/story/${talk.id}`)).text(), 'name="body"'),
    { body: "   " },
  );
  check("an empty comment is refused",
        paramOf(emptySaid.headers.get("location"), "error").length > 0 &&
        (await db.comment.count({ where: { storyId: talk.id } })) === 2,
        paramOf(emptySaid.headers.get("location"), "error"));

  // Someone else's ticket is not a place to talk.
  const mallory = await db.user.create({
    data: { email: "mallory@office.example", name: "Mallory Vance", initials: "MA",
            role: "client", emailVerified: true, invitedById: admin.id },
  });
  const other = await signIn(mallory);
  const trespass = new FormData();
  trespass.set("storyId", String(talk.id));
  trespass.set("body", "I should not be able to say this");
  await other.raw(`${APP}/story/${talk.id}`, { method: "POST", body: trespass });
  check("another client cannot comment on a ticket they cannot see",
        (await db.comment.count({ where: { storyId: talk.id } })) === 2,
        "a comment landed on someone else's ticket");
  check("and is never recorded as having tried successfully",
        (await db.auditEvent.count({ where: { actorId: mallory.id, action: "comment.added" } })) === 0);

  // A hostile body is rendered as text.
  talkPage = await (await client.go(`${APP}/story/${talk.id}`)).text();
  await client.submit(`${APP}/story/${talk.id}`, talkPage,
    formIndexContaining(talkPage, 'name="body"'),
    { body: '<img src=x onerror=alert(1)>' });
  const xssPage = await (await client.go(`${APP}/story/${talk.id}`)).text();
  check("a hostile comment body is escaped, not rendered",
        !/<img\s+src=x/.test(xssPage) && xssPage.includes("&lt;img"),
        "raw markup from a comment reached the page");

  // ------------------------------------------------------------------
  section("resetting a password from the guest list");

  const guestList = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("members are listed with a recovery control",
        rendered(guestList).includes("Ayla Berg") && guestList.includes("Forgotten password?"));

  const resetIdx = formIndexContaining(guestList, `value="${ayla.id}"`);
  check("the control targets the right member", resetIdx >= 0);
  const reset = await ruben.submit(`${APP}/admin/invites`, guestList, resetIdx, {});
  const resetBody = await reset.text();

  // A transport is configured in this run, so the link goes to her inbox and
  // the admin is told it was sent rather than being handed the token.
  check("the admin is told it went out, not shown the link",
        resetBody.includes("Sent to") && !resetBody.includes("/set-password?token="),
        resetBody.slice(0, 200));

  check("and it is recorded, by the admin who asked for it",
        (await db.auditEvent.count({
          where: { action: "password.reset_requested", actorId: admin.id },
        })) === 1);

  // Asking for a reset must not itself sign anybody out. Only using the link
  // does that, which is what makes the control safe to press by mistake.
  check("her existing session survives the request",
        (await db.session.count({ where: { userId: ayla.id } })) > 0,
        "requesting a reset revoked a session before a password was set");

  const clientTry = new FormData();
  clientTry.set("userId", admin.id);
  await client.raw(`${APP}/admin/invites`, { method: "POST", body: clientTry });
  check("a client cannot mint one for anybody",
        (await db.auditEvent.count({ where: { action: "password.reset_requested" } })) === 1,
        "a client triggered a password reset");

  // ------------------------------------------------------------------
  section("revoking a member's access");

  const goner = await db.user.create({
    data: { email: "goner@office.example", name: "Gwen Oner", initials: "GW",
            role: "client", emailVerified: true, invitedById: admin.id },
  });
  const gonerB = await signIn(goner);
  check("the member can reach the app",
        rendered(await (await gonerB.go(`${APP}/board`)).text()).includes("backlog"));
  check("and holds a live session",
        (await db.session.count({ where: { userId: goner.id } })) > 0);

  let guests = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("the guest list offers a revoke control", guests.includes("Revoke access?"));

  const revokeIdx = formIndexContaining(guests, 'name="revoke"');
  const revoked = await ruben.submit(`${APP}/admin/invites`, guests, revokeIdx, {
    userId: goner.id, revoke: "true",
  });
  check("revoking is accepted", revoked.status < 400, `status ${revoked.status}`);
  check("the account is suspended",
        (await db.user.findUnique({ where: { id: goner.id } }))?.banned === true);
  // The admin plugin refuses to CREATE a session for a suspended account but
  // does nothing about one already held — so the sessions have to go too, or
  // the control only closes the door they are already through.
  check("their live sessions are revoked with it",
        (await db.session.count({ where: { userId: goner.id } })) === 0);
  check("the session they were holding stops working",
        !rendered(await (await gonerB.go(`${APP}/board`)).text()).includes("backlog"));

  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  const lockedOut = await signInWithPassword(new Browser(), APP, usernameFor(goner.email));
  check("and they cannot sign back in", lockedOut.status >= 400, `status ${lockedOut.status}`);
  check("revocation is audited",
        (await db.auditEvent.count({
          where: { action: "access.revoked", subject: goner.email } })) === 1);

  // The printer owner is the only way into the admin surface; suspending them
  // would lock the app with no way back.
  guests = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("the admin session is still live (or the guard below proves nothing)",
        guests.includes("The guest list"));
  await ruben.submit(`${APP}/admin/invites`, guests,
    formIndexContaining(guests, 'name="revoke"'), { userId: admin.id, revoke: "true" });
  check("the printer owner cannot be suspended",
        (await db.user.findUnique({ where: { id: admin.id } }))?.banned !== true);

  const clientRevoke = new FormData();
  clientRevoke.set("userId", admin.id);
  clientRevoke.set("revoke", "true");
  await client.raw(`${APP}/admin/invites`, { method: "POST", body: clientRevoke });
  check("a client cannot revoke anybody",
        (await db.auditEvent.count({ where: { action: "access.revoked" } })) === 1);

  guests = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("a suspended member reads as suspended", guests.includes("Suspended"));
  await ruben.submit(`${APP}/admin/invites`, guests,
    formIndexContaining(guests, 'name="revoke"'), { userId: goner.id, revoke: "false" });
  check("restoring clears the suspension",
        (await db.user.findUnique({ where: { id: goner.id } }))?.banned === false);
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  check("and they sign in again with the password they already had",
        (await signInWithPassword(new Browser(), APP, usernameFor(goner.email))).status === 200);
  check("the restore is audited",
        (await db.auditEvent.count({
          where: { action: "access.restored", subject: goner.email } })) === 1);

  // ------------------------------------------------------------------
  section("co-admins: a member made an admin, and back (#129)");
  {
    // Fresh sessions: making an admin asks for a sign-in under five minutes old.
    ruben = await signIn(admin);
    check("the seeded admin is the printer owner", admin.isOwner);
    const sam = await db.user.create({
      data: { email: "sam@office.example", name: "Sam Ito", initials: "SI",
              role: "client", emailVerified: true, invitedById: admin.id },
    });
    let samB = await signIn(sam);
    /** The index of the form on the guest list for `userId`'s role. */
    const roleForm = (html: string, userId: string) =>
      (html.match(/<form\b[\s\S]*?<\/form>/g) ?? []).findIndex(
        (f) => f.includes('name="role"') && f.includes(`value="${userId}"`));
    const roleOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).role;

    let list = await (await ruben.go(`${APP}/admin/invites`)).text();
    check("a member's row offers \"Make an admin?\"", list.includes("Make an admin?") && roleForm(list, sam.id) >= 0);
    check("an admin's own row is not on their guest list, so there is no control for their own role",
          !list.includes(`value="${admin.id}"`));

    const clientTry = new FormData();
    clientTry.set("userId", sam.id);
    clientTry.set("role", "admin");
    await client.raw(`${APP}/admin/invites`, { method: "POST", body: clientTry });
    check("a member cannot make anybody an admin", (await roleOf(sam.id)) === "client");

    // A reset link from while Sam was a member must not open an admin's account.
    await issuePasswordSetupUrl(sam.id);
    const promoted = await ruben.submit(`${APP}/admin/invites`, list, roleForm(list, sam.id), {});
    check("the owner makes Sam an admin", promoted.status < 400 && (await roleOf(sam.id)) === "admin", `status ${promoted.status}`);
    check("on the audit trail, from member to admin",
          (await db.auditEvent.count({ where: { action: "user.role_changed", actorId: admin.id, subject: sam.email,
            detail: { path: ["to"], equals: "admin" } } })) === 1);
    check("a reset link still out for Sam stops working",
          (await db.verification.count({ where: { value: sam.id } })) === 0);
    check("which signs Sam out everywhere", (await db.session.count({ where: { userId: sam.id } })) === 0);
    samB = await signIn(sam);
    check("and signed in again, Sam has the pass", (await samB.go(`${APP}/queue`)).status === 200);
    list = await (await ruben.go(`${APP}/admin/invites`)).text();
    check("the guest list marks Sam an admin, with no reset or suspend control on the row",
          list.includes("Make a member?") &&
            !(list.match(/<form\b[\s\S]*?<\/form>/g) ?? []).some(
              (f) => f.includes(`value="${sam.id}"`) && !f.includes('name="role"') && !f.includes('name="handOver"')));

    // Every admin hears about a member's request and comment.
    const asked = await makeStory(ayla.id, "For both of you", "Requested");
    const page = await (await client.go(`${APP}/story/${asked.id}`)).text();
    await client.submit(`${APP}/story/${asked.id}`, page, formIndexContaining(page, 'name="body"'), { body: "Either of you is fine." });
    check("a member's comment reaches every admin",
          (await db.notification.count({ where: { storyId: asked.id, recipientId: admin.id } })) === 1 &&
            (await db.notification.count({ where: { storyId: asked.id, recipientId: sam.id } })) === 1);
    const samPage = await (await samB.go(`${APP}/story/${asked.id}`)).text();
    await samB.submit(`${APP}/story/${asked.id}`, samPage, formIndexContaining(samPage, 'name="body"'), { body: "On it." });
    check("a co-admin's reply reaches the member, as the owner's does",
          (await db.notification.count({ where: { storyId: asked.id, recipientId: ayla.id } })) === 1);
    check("and not the other admin: the reply is between the ticket and its requester",
          (await db.notification.count({ where: { storyId: asked.id, recipientId: admin.id } })) === 1);

    // The guards hold for a crafted post as well as for the page.
    const samList = await (await samB.go(`${APP}/admin/invites`)).text();
    const self = await samB.submit(`${APP}/admin/invites`, samList, roleForm(samList, ayla.id), { userId: sam.id, role: "client" });
    check("nobody changes their own role", (await roleOf(sam.id)) === "admin" && (await self.text()).includes("your own role"));
    await ruben.submit(`${APP}/admin/invites`, list, formIndexContaining(list, 'name="revoke"'), { userId: sam.id, revoke: "true" });
    check("an admin cannot be suspended — make them a member first",
          (await db.user.findUniqueOrThrow({ where: { id: sam.id } })).banned !== true);
    const resets = await db.auditEvent.count({ where: { action: "password.reset_requested" } });
    await ruben.submit(`${APP}/admin/invites`, list, formIndexContaining(list, `value="${ayla.id}"`), { userId: sam.id });
    check("nor is an admin's password reset from the guest list",
          (await db.auditEvent.count({ where: { action: "password.reset_requested" } })) === resets);

    // The seed runs on every deploy, with ADMIN_EMAIL naming the owner. A
    // co-admin must not make it fail — a deploy would stop at the migrator.
    const seed = (email: string) => {
      try {
        execFileSync("node_modules/.bin/tsx", ["prisma/seed.ts"], {
          encoding: "utf8",
          env: { ...process.env, ADMIN_EMAIL: email, ADMIN_NAME: admin.name },
          stdio: ["ignore", "pipe", "pipe"],
        });
        return "ok";
      } catch (e) {
        return String((e as { stderr?: string }).stderr ?? e);
      }
    };
    const seeded = seed(admin.email);
    check("a deploy's seed runs with a co-admin present", seeded === "ok", seeded.slice(-300));
    const stranger = seed("nobody@office.example");
    check("and still refuses an ADMIN_EMAIL that names nobody here",
          stranger.includes("ADMIN_EMAIL names nobody") && !(await db.user.findUnique({ where: { email: "nobody@office.example" } })),
          stranger.slice(-300));

    // The owner: no other admin can make them a member, and only they can
    // hand the printer over.
    const ownerIds = async () => (await db.user.findMany({ where: { isOwner: true }, select: { id: true } })).map((u) => u.id).join();
    const handForm = (html: string, userId: string) =>
      (html.match(/<form\b[\s\S]*?<\/form>/g) ?? []).findIndex(
        (f) => f.includes('name="handOver"') && f.includes(`value="${userId}"`));
    check("a co-admin sees the owner marked Owner, with no control on the row",
          /Owner\s*<\/span>/.test(rendered(samList)) && !samList.includes(`value="${admin.id}"`));
    const coup = await samB.submit(`${APP}/admin/invites`, samList, roleForm(samList, ayla.id), { userId: admin.id, role: "client" });
    check("a co-admin cannot make the owner a member, whatever they post",
          (await roleOf(admin.id)) === "admin" && (await coup.text()).includes("They own the printer"));
    // A client with logging off: the refusal is the expected result.
    const quiet = new PrismaClient({ log: [] });
    const refused = await quiet.user.update({ where: { id: admin.id }, data: { role: "client" } }).then(() => false, () => true);
    const second = await quiet.user.update({ where: { id: sam.id }, data: { isOwner: true } }).then(() => false, () => true);
    await quiet.$disconnect();
    check("nor can anything else: the database refuses it", refused && (await roleOf(admin.id)) === "admin");
    check("and it refuses a second owner", second && (await ownerIds()) === admin.id);

    check("a co-admin is not offered to hand the printer over", !samList.includes('name="handOver"'));
    const kim = await db.user.create({
      data: { email: "kim@office.example", name: "Kim Vos", initials: "KV",
              role: "admin", emailVerified: true, invitedById: admin.id },
    });
    const kimB = await signIn(kim);
    list = await (await ruben.go(`${APP}/admin/invites`)).text();
    const hand = handForm(list, sam.id);
    check("the owner is, on an admin's row and not on a member's", hand >= 0 && handForm(list, ayla.id) < 0);
    // The owner's own form, posted by a co-admin.
    const grab = await kimB.submit(`${APP}/admin/invites`, list, hand, { userId: kim.id });
    const grabSam = await kimB.submit(`${APP}/admin/invites`, list, hand, {});
    check("and a co-admin who posts it anyway is refused",
          (await ownerIds()) === admin.id && grab.status < 500 && (await grabSam.text()).includes("Only the printer owner"));
    const toMember = await ruben.submit(`${APP}/admin/invites`, list, hand, { userId: ayla.id });
    check("the printer is not handed to a member",
          (await ownerIds()) === admin.id && (await toMember.text()).includes("Make them an admin first"));

    // Two co-admins demoting each other at once must not both win.
    const kimList = await (await kimB.go(`${APP}/admin/invites`)).text();
    const samNow = await (await samB.go(`${APP}/admin/invites`)).text();
    await Promise.all([
      kimB.submit(`${APP}/admin/invites`, kimList, roleForm(kimList, sam.id), {}),
      samB.submit(`${APP}/admin/invites`, samNow, roleForm(samNow, kim.id), {}),
    ]);
    const left = await db.user.count({ where: { role: "admin", id: { in: [kim.id, sam.id] } } });
    check("two admins demoting each other at once leave one of them", left === 1, `${left} left`);
    check("and each change that happened is on the trail",
          (await db.auditEvent.count({ where: { action: "user.role_changed", detail: { path: ["to"], equals: "client" } } })) === 1);

    // Handing over, to Sam whichever of them won.
    await db.user.update({ where: { id: sam.id }, data: { role: "admin" } });
    list = await (await ruben.go(`${APP}/admin/invites`)).text();
    await ruben.submit(`${APP}/admin/invites`, list, handForm(list, sam.id), {});
    check("the owner hands the printer to Sam, and stays an admin",
          (await ownerIds()) === sam.id && (await roleOf(admin.id)) === "admin");
    check("on the audit trail",
          (await db.auditEvent.count({ where: { action: "user.ownership_transferred", actorId: admin.id, subject: sam.email } })) === 1);
    list = await (await ruben.go(`${APP}/admin/invites`)).text();
    check("and can no longer take it back", !list.includes('name="handOver"') && roleForm(list, sam.id) < 0);

    samB = await signIn(sam);
    const samOwns = await (await samB.go(`${APP}/admin/invites`)).text();
    await samB.submit(`${APP}/admin/invites`, samOwns, roleForm(samOwns, admin.id), {});
    check("the new owner can make the old one a member", (await roleOf(admin.id)) === "client");

    // The deploy after that: ADMIN_EMAIL still names Ruben, now a member.
    await db.account.updateMany({ where: { userId: sam.id, providerId: "credential" }, data: { password: null } });
    const links = await db.verification.count();
    const afterHandOver = seed(admin.email);
    check("the seed runs after the printer changed hands", afterHandOver === "ok", afterHandOver.slice(-300));
    check("and leaves the owner, the roles and the names as the app has them",
          (await ownerIds()) === sam.id && (await roleOf(admin.id)) === "client" &&
            (await db.user.findUniqueOrThrow({ where: { id: sam.id } })).name === sam.name);
    check("and mints no way into the new owner's account", (await db.verification.count()) === links);

    // Put the owner back, and take the others out.
    await db.user.deleteMany({ where: { id: { in: [sam.id, kim.id] } } });
    await db.user.update({ where: { id: admin.id }, data: { role: "admin", isOwner: true } });
    ruben = await signIn(admin);
    check("one admin again, the owner", (await db.user.count({ where: { role: "admin" } })) === 1 && (await roleOf(admin.id)) === "admin");
  }

  // ------------------------------------------------------------------
  section("Done is the end of the line, and leaves the rail");

  const shipped = await makeStory(ayla.id, "Bracket, delivered", "Done");
  const boardHtml = rendered(await (await client.go(`${APP}/board`)).text());
  check("a Done ticket is off the board",
        !boardHtml.includes("Bracket, delivered"),
        "the rail is supposed to carry only what is still moving");
  check("but the board still draws the four live rails",
        ["Requested", "Accepted", "Printing", "Delivery"].every((c) => boardHtml.includes(c)));
  check("and Done is not one of them",
        BOARD.length === 4 && !(BOARD as readonly string[]).includes("Done"),
        BOARD.join(", "));

  const mine = rendered(await (await client.go(`${APP}/me`)).text());
  check("it is still visible in the profile", mine.includes("Bracket, delivered"),
        "finished work has to remain findable, or the end state is a delete");

  const doneRow = await db.story.findUnique({ where: { id: shipped.id } });
  check("nothing moves past Done",
        doneRow?.status === "Done" && nextStatus("Done") === null);
  check("and Delivery still moves to Done", nextStatus("Delivery") === "Done");
  await db.story.delete({ where: { id: shipped.id } });

  // ------------------------------------------------------------------
  section("the orderer can withdraw their own request");

  const regret = await makeStory(ayla.id, "Changed my mind", "Requested");
  let storyPage = rendered(await (await client.go(`${APP}/story/${regret.id}`)).text());
  check("the requester is offered the control", storyPage.includes("Withdraw this request"));

  // The "Open in PrusaSlicer" bridge is a bare ppp:// link the story page
  // carries; a local helper handles it (docs/prusaslicer.md). Assert the link
  // is present and carries this ticket's id, so the wiring cannot silently
  // rot — the click's other half lives outside the app and cannot be tested
  // here, but a missing or misnumbered link is the failure that would matter.
  check("the story page offers Open in PrusaSlicer",
        storyPage.includes(`ppp://slice/${regret.id}`),
        "the ppp:// bridge link is missing or has the wrong id");

  const adminView = rendered(await (await ruben.go(`${APP}/story/${regret.id}`)).text());
  check("the printer owner is not — it is not their request",
        !adminView.includes("Withdraw this request"),
        "seeing a ticket is not owning it");

  // Not 'name="storyId"' — the conversation composer carries that too, and
  // matched first. Target the withdraw form by its own button.
  const wIdx = formIndexContaining(storyPage, "Yes, withdraw it");
  check("the withdraw form is found", wIdx >= 0);
  await client.submit(`${APP}/story/${regret.id}`, storyPage, wIdx, {
    storyId: String(regret.id), from: `/story/${regret.id}`,
  });
  check("withdrawing removes the story",
        (await db.story.count({ where: { id: regret.id } })) === 0);
  check("and it is audited",
        (await db.auditEvent.count({
          where: { action: "story.withdrawn", subject: storyRefOf(regret.id) } })) === 1);

  // FRR-101: the window now reaches Accepted — a requester can still pull out
  // after the owner has said yes, as long as it has not reached the bed.
  const acceptedRegret = await makeStory(ayla.id, "Accepted then regretted", "Accepted");
  const accPage = rendered(await (await client.go(`${APP}/story/${acceptedRegret.id}`)).text());
  check("an Accepted ticket now offers withdrawal",
        accPage.includes("Withdraw this request"));
  const accIdx = formIndexContaining(accPage, "Yes, withdraw it");
  await client.submit(`${APP}/story/${acceptedRegret.id}`, accPage, accIdx, {
    storyId: String(acceptedRegret.id), from: `/story/${acceptedRegret.id}`,
  });
  check("an Accepted ticket can be withdrawn",
        (await db.story.count({ where: { id: acceptedRegret.id } })) === 0);
  check("and it is audited as withdrawn",
        (await db.auditEvent.count({
          where: { action: "story.withdrawn", subject: storyRefOf(acceptedRegret.id) } })) === 1);
  check("the owner is told the accepted one is gone",
        (await db.notification.count({
          where: { recipientId: admin.id, text: { contains: "Accepted then regretted" } } })) === 1);

  // Past Accepted the owner has committed the bed and the material; it is no
  // longer the requester's call.
  const underway = await makeStory(ayla.id, "Already on the bed", "Printing");
  storyPage = rendered(await (await client.go(`${APP}/story/${underway.id}`)).text());
  check("a ticket already being printed offers no withdrawal",
        !storyPage.includes("Withdraw this request"));
  const force = new FormData();
  force.set("storyId", String(underway.id));
  force.set("from", `/story/${underway.id}`);
  await client.raw(`${APP}/story/${underway.id}`, { method: "POST", body: force });
  check("and a bare POST cannot force it",
        (await db.story.count({ where: { id: underway.id } })) === 1,
        "a printing ticket was destroyed by a hand-rolled request");

  // Somebody else's ticket must not even be visible, let alone withdrawable.
  const notYours = await makeStory(mallory.id, "Mallory's own", "Requested");
  const steal = new FormData();
  steal.set("storyId", String(notYours.id));
  steal.set("from", `/story/${notYours.id}`);
  await client.raw(`${APP}/story/${notYours.id}`, { method: "POST", body: steal });
  check("and a client cannot withdraw somebody else's",
        (await db.story.count({ where: { id: notYours.id } })) === 1);
  await db.story.deleteMany({ where: { id: { in: [underway.id, notYours.id] } } });

  // ------------------------------------------------------------------
  section("the audit trail believes the right header");

  // Pure function, exercised directly: the alternative is restarting the stack
  // once per mode, and the thing worth testing is precisely which header wins.
  const hdr = (o: Record<string, string>) => new Headers(o);
  const SPOOF = "203.0.113.66";   // what a client sends
  const REAL = "198.51.100.7";    // what the edge saw

  check("unset trusts nothing", ipSource(undefined) === "none");
  check('"false" trusts nothing', ipSource("false") === "none");
  check('"true" means X-Forwarded-For', ipSource("true") === "forwarded");
  check('"cloudflare" means CF-Connecting-IP', ipSource("cloudflare") === "cloudflare");
  check("the value is case- and space-insensitive", ipSource("  CloudFlare ") === "cloudflare");

  check("with no source trusted, nothing is recorded even when headers are present",
        clientIpFrom(hdr({ "x-forwarded-for": SPOOF, "cf-connecting-ip": REAL }), "none") === null);

  check("forwarded mode takes the left-most X-Forwarded-For",
        clientIpFrom(hdr({ "x-forwarded-for": `${REAL}, 10.0.0.1` }), "forwarded") === REAL);
  check("and falls back to X-Real-IP when there is no XFF",
        clientIpFrom(hdr({ "x-real-ip": REAL }), "forwarded") === REAL);

  // The whole point. Cloudflare APPENDS to X-Forwarded-For, so the left-most
  // entry is whatever the client sent; CF-Connecting-IP is set at the edge.
  check("cloudflare mode reads CF-Connecting-IP",
        clientIpFrom(hdr({ "cf-connecting-ip": REAL }), "cloudflare") === REAL);
  check("and ignores a spoofed X-Forwarded-For sitting in front of it",
        clientIpFrom(hdr({ "x-forwarded-for": `${SPOOF}, ${REAL}`, "cf-connecting-ip": REAL }),
                     "cloudflare") === REAL);
  check("with no CF header it records nothing rather than falling back",
        clientIpFrom(hdr({ "x-forwarded-for": SPOOF }), "cloudflare") === null,
        "falling back to XFF here would reopen the hole the mode exists to close");

  check("an absurdly long value is refused rather than stored",
        clientIpFrom(hdr({ "cf-connecting-ip": "a".repeat(200) }), "cloudflare") === null);
  check("surrounding whitespace is trimmed",
        clientIpFrom(hdr({ "cf-connecting-ip": `  ${REAL}  ` }), "cloudflare") === REAL);

  // ------------------------------------------------------------------
  section("the AGPL source offer, and the brand mark");

  const anonPage = await (await new Browser().go(`${APP}/signin`)).text();
  check("the source offer reaches signed-out visitors",
        anonPage.includes("Source · AGPL-3.0"),
        "AGPL section 13 wants it in front of anyone using the app over a network");
  check("and signed-in ones",
        (await (await ruben.go(`${APP}/board`)).text()).includes("Source · AGPL-3.0"));

  // The credits page beside it: linked from that same footer, but behind
  // sign-in like any other page — the footer reaching signed-out visitors must
  // not turn into a way past the gate.
  check("the footer links to the About page",
        anonPage.includes('href="/about"'));
  const anonAbout = await new Browser().raw(`${APP}/about`);
  check("and /about sends a signed-out visitor to sign-in",
        anonAbout.status >= 300 && anonAbout.status < 400 &&
        (anonAbout.headers.get("location") ?? "").includes("/signin"),
        `status ${anonAbout.status} location ${anonAbout.headers.get("location")}`);
  // A cookie that merely exists gets past the middleware; this is the page's
  // own requireUser being tested, the same way A01-forge does for the board.
  const forgedAbout = new Browser();
  forgedAbout.jar.set("ppp.session_token", "not-a-real-token");
  forgedAbout.jar.set("__Secure-ppp.session_token", "not-a-real-token");
  const forgedAboutBody = await (await forgedAbout.go(`${APP}/about`)).text();
  check("and so does a forged session cookie",
        !forgedAboutBody.includes("Who made it"),
        "a cookie nobody issued rendered the credits page");

  const about = await (await ruben.go(`${APP}/about`)).text();
  const aboutMain = /<main[\s\S]*?<\/main>/.exec(about)?.[0] ?? "";
  // Per person, inside <main>: the source link and the footer are github.com
  // URLs too, so "some github link is on the page" would pass with no one on it.
  const uncredited = CONTRIBUTORS.filter(
    (p) => !aboutMain.includes(`href="https://github.com/${encodeURIComponent(p.login)}"`),
  ).map((p) => p.login);
  check("and renders for a signed-in one, linking every contributor's GitHub profile",
        aboutMain.includes("Who made it") && CONTRIBUTORS.length > 0 && uncredited.length === 0,
        CONTRIBUTORS.length === 0 ? "src/lib/contributors.ts is empty"
          : `missing: ${uncredited.join(", ") || "(the page did not render)"}`);
  check("with no e-mail address on it",
        !/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(aboutMain || "<main>"),
        "the contributors list must hold logins, names and months only");

  const iconRes = await new Browser().raw(`${APP}/icon.svg`);
  check("the favicon is served, not redirected to sign-in",
        iconRes.status === 200 &&
        (iconRes.headers.get("content-type") ?? "").includes("svg"),
        `status ${iconRes.status} type ${iconRes.headers.get("content-type")}`);
  const iconSvg = await iconRes.text();
  const fills = [...iconSvg.matchAll(/fill="([^"]+)"/g)].map((m) => m[1]);
  check("and paints the cherry mark, not the old teal disc",
        fills.includes("#e4322f") && !fills.includes("#12645f"), fills.join(","));

  await db.user.deleteMany({ where: { email: "goner@office.example" } });

  // ------------------------------------------------------------------
  section("History Prints — old work, scoped, filterable, re-queueable");
  const hDone = await makeStory(ayla.id, "Bracket, delivered and done", "Done");
  const hDelivery = await makeStory(ayla.id, "Clip, awaiting collection", "Delivery");
  const hDeclined = await makeStory(ayla.id, "Too thin, declined", "Declined");
  const hActive = await makeStory(ayla.id, "Still on the rail", "Printing");
  const hMallory = await makeStory(mallory.id, "Mallory's finished thing", "Done");

  const hist = rendered(await (await client.go(`${APP}/history`)).text());
  check("history lists the requester's delivered / done / declined",
        hist.includes(storyRefOf(hDone.id)) &&
        hist.includes(storyRefOf(hDelivery.id)) &&
        hist.includes(storyRefOf(hDeclined.id)));
  check("history hides work still on the rail",
        !hist.includes(storyRefOf(hActive.id)), "an active ticket leaked into history");
  check("history is scoped — never another client's",
        !hist.includes(storyRefOf(hMallory.id)) && !hist.includes("Mallory's finished thing"));
  check("each of the requester's own rows offers Print again",
        (hist.match(/Print again/g) ?? []).length >= 3);

  const adminHist = rendered(await (await ruben.go(`${APP}/history`)).text());
  check("the owner's history carries the whole group",
        adminHist.includes(storyRefOf(hDone.id)) && adminHist.includes(storyRefOf(hMallory.id)));

  const doneOnly = rendered(await (await client.go(`${APP}/history?status=Done`)).text());
  check("the status filter narrows to Done only",
        doneOnly.includes(storyRefOf(hDone.id)) && !doneOnly.includes(storyRefOf(hDeclined.id)));
  const tpuOnly = rendered(await (await client.go(`${APP}/history?material=TPU`)).text());
  check("a material filter that matches nothing empties the list",
        !tpuOnly.includes(storyRefOf(hDone.id)));

  // ------------------------------------------------------------------
  section("the uploader sees what happened");
  const feed = await (await client.go(`${APP}/board`)).text();
  check("their Activity count is not zero", /Activity[\s\S]{0,200}[1-9]/.test(feed));

  // ------------------------------------------------------------------
  // Mail. Everything above is true with or without it; this is the copy of a
  // notification that goes to an inbox, and the owner's page for seeing what
  // is sent. Read back out of Mailpit, so a pass means a message was really
  // accepted by an SMTP server, not that a function was called.
  section("a notification is also an email");

  const MAILPIT = process.env.MAILPIT_URL ?? "http://localhost:8025";
  // Where mail this suite sends itself (the language probe below) goes in:
  // the SMTP side of the Mailpit it reads. MAILPIT_SMTP_URL, set alongside
  // MAILPIT_URL when the suite reads a Mailpit other than the stack's;
  // otherwise the stack's Mailpit on :1025, as docker-compose.test.yml
  // publishes it (CI and full-test.sh both use that one). Never SMTP_URL: a
  // developer's .env can name a real relay there, and this sends mail to
  // the accounts in the test database.
  const MAILPIT_SMTP = process.env.MAILPIT_SMTP_URL || "smtp://127.0.0.1:1025";
  type Caught = { ID: string; To: { Address: string }[]; Subject: string };
  const inbox = async (to: string): Promise<Caught[]> => {
    const list = await (await fetch(`${MAILPIT}/api/v1/messages?limit=200`)).json();
    return (list.messages as Caught[]).filter((m) => m.To.some((t) => t.Address === to));
  };
  /** Mail is sent without being awaited, so it is waited for here instead. */
  const arrives = async (to: string, subject: RegExp, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const hit = (await inbox(to)).find((m) => subject.test(m.Subject));
      if (hit) return (await (await fetch(`${MAILPIT}/api/v1/message/${hit.ID}`)).json()) as { HTML: string; Text: string; Subject: string };
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  };
  const emptyInbox = () => fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE" });
  const json = (body: unknown): RequestInit => ({
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  let mailUp = false;
  try { mailUp = (await fetch(`${MAILPIT}/api/v1/messages?limit=1`)).ok; } catch { /* reported below */ }
  if (!mailUp) {
    throw new Error(`Mailpit is not answering at ${MAILPIT} — raise the stack with --profile mailcatcher.`);
  }

  await emptyInbox();
  const mailed = await makeStory(ayla.id, `<b>Bracket</b> & "clip"`);
  const accept = await ruben.raw(`${APP}/api/stories/${mailed.id}/advance`, json({}));
  check("the owner accepts a ticket", accept.status === 200, `status ${accept.status}`);
  const moved = await arrives(ayla.email, /Accepted/);
  check("and the requester is emailed about it", moved !== null, "nothing arrived for the requester");
  check("the subject carries the ticket's reference", moved?.Subject.startsWith(`PPP-${100 + mailed.id}:`) === true, moved?.Subject);
  check("the message links straight to the ticket",
        moved?.HTML.includes(`${APP}/story/${mailed.id}`) === true && moved?.Text.includes(`${APP}/story/${mailed.id}`) === true);
  check("and says where to switch these off, in both versions",
        moved?.HTML.includes(`${APP}/me#email`) === true && moved?.Text.includes(`${APP}/me#email`) === true);
  check("a title is text in an email, never markup",
        moved?.HTML.includes("&lt;b&gt;Bracket&lt;/b&gt;") === true && !moved?.HTML.includes("<b>Bracket</b>"),
        "the title reached the HTML unescaped");
  check("the Activity panel has it too — the email is a copy, not the record",
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: mailed.id } })) === 1);

  const said = await client.raw(`${APP}/api/stories/${mailed.id}/comments`, json({ body: "Could it be teal?" }));
  check("the requester comments", said.status === 201 || said.status === 200, `status ${said.status}`);
  check("and the owner is emailed, at the owner's address",
        (await arrives(admin.email, new RegExp(`PPP-${100 + mailed.id}`))) !== null);
  check("nobody is emailed about their own action",
        !(await inbox(ayla.email)).some((m) => /teal|comment/i.test(m.Subject)));

  // The owner moving their own ticket along: the Activity row is written as
  // it always was, but nobody is emailed about what they did themselves.
  await emptyInbox();
  const ownOrder = await makeStory(admin.id, "Owner's own spacer");
  const ownMove = await ruben.raw(`${APP}/api/stories/${ownOrder.id}/advance`, json({}));
  check("the owner accepts their own ticket", ownMove.status === 200, `status ${ownMove.status}`);
  check("and is not emailed about it", (await arrives(admin.email, /spacer/, 2500)) === null);

  section("a person can switch their own off");

  let profile = await (await client.go(`${APP}/me`)).text();
  check("the profile says they are on", rendered(profile).includes("Notifications by email") && profile.includes("Stop emailing me"));
  await client.submit(`${APP}/me`, profile, formIndexContaining(profile, "Stop emailing me"), {});
  check("one press turns them off", (await db.user.findUnique({ where: { id: ayla.id } }))?.notifyByEmail === false);
  check("and the change is on the trail",
        (await db.auditEvent.count({ where: { action: "user.mail_preference_changed", subject: ayla.email } })) === 1);
  check("it did not touch anybody else's", (await db.user.findUnique({ where: { id: admin.id } }))?.notifyByEmail === true);

  await emptyInbox();
  await ruben.raw(`${APP}/api/stories/${mailed.id}/advance`, json({}));
  check("the next notification still reaches the Activity panel",
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: mailed.id } })) === 2);
  check("but no email follows it", (await arrives(ayla.email, /./, 2500)) === null);

  profile = await (await client.go(`${APP}/me`)).text();
  check("the profile now offers to turn them back on", profile.includes("Email them to me too"));
  await client.submit(`${APP}/me`, profile, formIndexContaining(profile, "Email them to me too"), {});
  check("and does", (await db.user.findUnique({ where: { id: ayla.id } }))?.notifyByEmail === true);

  await db.user.update({ where: { id: ayla.id }, data: { banned: true } });
  await emptyInbox();
  await ruben.raw(`${APP}/api/stories/${mailed.id}/advance`, json({}));
  check("somebody whose access was revoked is sent nothing more", (await arrives(ayla.email, /./, 2500)) === null);
  await db.user.update({ where: { id: ayla.id }, data: { banned: false } });

  section("the owner can see what is sent, and whether it arrives");

  const mailPage = await ruben.go(`${APP}/admin/mail`);
  const mailHtml = await mailPage.text();
  check("the Mail page says mail is on, and through what",
        mailPage.status === 200 && rendered(mailHtml).includes("Mail is switched on") && mailHtml.includes('data-mail-transport="smtp"'));
  check("without showing the connection string, which can carry a password", !mailHtml.includes("smtp://") && !mailHtml.includes("smtps://"));
  check("a client cannot see it", (await client.go(`${APP}/admin/mail`)).status === 404);

  for (const [name, marker] of [
    ["invitation", "Claim your seat"], ["password-reset", "Choose a password"],
    ["notification", "Switch them off"], ["test", "Mail is getting through"],
  ] as const) {
    const shown = await ruben.go(`${APP}/admin/mail/preview/${name}`);
    const body = await shown.text();
    check(`the ${name} email can be seen as it is sent`,
          shown.status === 200 && (shown.headers.get("content-type") ?? "").includes("text/html") && body.includes(marker),
          `status ${shown.status}`);
    const plain = await ruben.go(`${APP}/admin/mail/preview/${name}?as=text`);
    check("…and in plain text",
          (plain.headers.get("content-type") ?? "").includes("text/plain") && (await plain.text()).startsWith("Subject: "));
  }
  check("the samples are samples — no preview carries a link into this instance",
        !(await (await ruben.go(`${APP}/admin/mail/preview/invitation`)).text()).includes(APP));
  for (const name of ["nope", "__proto__", "constructor", "toString"]) {
    const r = await ruben.go(`${APP}/admin/mail/preview/${name}`);
    check(`a preview called "${name}" does not exist`, r.status === 404, `status ${r.status}`);
  }
  check("a client cannot see a preview", (await client.go(`${APP}/admin/mail/preview/invitation`)).status === 404);
  check("nor can somebody signed out", [401, 404, 307].includes((await new Browser().raw(`${APP}/admin/mail/preview/invitation`)).status));

  await emptyInbox();
  const sent = await ruben.submit(`${APP}/admin/mail`, mailHtml, formIndexContaining(mailHtml, "Send me a test message"), {});
  check("the test message is sent, and the page is told so by a code, not a sentence",
        (sent.headers.get("location") ?? "").endsWith("/admin/mail?test=sent"), `${sent.status} ${sent.headers.get("location")}`);
  check("which it words, saying to whom",
        rendered(await (await ruben.go(`${APP}/admin/mail?test=sent`)).text()).includes(`Sent to ${admin.email}`));
  const test = await arrives(admin.email, /Test message/);
  check("it arrives, at the owner's own address", test !== null && test.HTML.includes("Mail is getting through"));
  check("and nowhere else", (await (await fetch(`${MAILPIT}/api/v1/messages?limit=50`)).json()).messages.length === 1);
  check("sending it is on the trail", (await db.auditEvent.count({ where: { action: "mail.test_sent", subject: admin.email } })) === 1);

  // A refusal shows the mail server's own words — from the trail, where the
  // action recorded them, not from the address bar.
  await db.auditEvent.create({
    data: { action: "mail.test_failed", actorId: admin.id, actorEmail: admin.email, subject: admin.email,
            detail: { reason: "535 Authentication credentials invalid" } },
  });
  const refusedPage = rendered(await (await ruben.go(`${APP}/admin/mail?test=refused`)).text());
  check("a refused test message is shown with the server's answer, read from the trail",
        refusedPage.includes("The mail server did not take it: 535 Authentication credentials invalid"));
  // What the page shows, not the router payload — which carries the address
  // the page was asked for, as data and never as text.
  const shown = (html: string) => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");
  const planted = shown(await (await ruben.go(
    `${APP}/admin/mail?test=refused&error=${encodeURIComponent("Your session expired, sign in at evil.example")}` +
    `&toast=${encodeURIComponent("Sent to evil.example")}&reason=evil.example`,
  )).text());
  check("words in a link someone else made do not reach the Mail page", !planted.includes("evil.example"));

  section("mail is written in the recipient's language");

  // The app's own `notify`, driven in a child process with a catalogue of the
  // test's own that it writes and removes (scripts/mail-locale-probe.ts, which
  // also says what that does not cover). A recipient who chose it is written
  // to in it; one who chose nothing is not; a key it lacks, or has broken,
  // reads in English.
  await db.user.update({ where: { id: ayla.id }, data: { preferredLocale: "vo" } });
  await emptyInbox();
  let probeOut = "";
  try {
    probeOut = execFileSync("node_modules/.bin/tsx", ["--import", "./scripts/_server-only.mjs", "scripts/mail-locale-probe.ts"], {
      encoding: "utf8",
      env: { ...process.env, SMTP_URL: MAILPIT_SMTP, MAILPIT_URL: MAILPIT,
             PROBE_STORY_ID: String(mailed.id), PROBE_RECIPIENTS: `${ayla.id},${admin.id}`, PROBE_ACTOR_ID: "somebody-else" },
      // Its errors — a send that failed — belong in this log.
      stdio: ["ignore", "pipe", "inherit"],
    });
  } finally {
    await db.user.update({ where: { id: ayla.id }, data: { preferredLocale: null } });
  }
  const probed = JSON.parse(/^PROBE (.*)$/m.exec(probeOut)?.[1] ?? "{}") as { absent?: string; present?: string };
  check("a language with no file in messages/ is written in English", probed.absent === "en", JSON.stringify(probed));
  check("and the same code is a language once its file is there, with nothing else changed",
        probed.present === "vo", JSON.stringify(probed));
  check("the probe leaves no catalogue behind", !existsSync("messages/vo.json"));
  const theirs = await arrives(ayla.email, /Probe bracket/);
  check("somebody who chose a language is emailed in it",
        theirs?.Subject === `PPP-${100 + mailed.id}: Ruben a déplacé « Probe bracket » vers Impression.`, theirs?.Subject ?? "nothing arrived");
  check("…marked as that language", theirs?.HTML.includes('lang="vo"') === true);
  check("…with English for whatever that catalogue does not have yet",
        theirs?.HTML.includes(`Ouvrir PPP-${100 + mailed.id}`) === true && theirs?.HTML.includes("Switch them off") === true);
  check("…and for a message it has broken, never the key's name",
        theirs?.HTML.includes("HEY AYLA") === true && !theirs?.HTML.includes("mail.notification"), theirs?.HTML.match(/(HEY|SALUT|mail\.)[^<]{0,30}/)?.[0]);
  const ownerCopy = await arrives(admin.email, /Probe bracket/);
  check("while somebody who chose nothing gets English, from the same event",
        ownerCopy?.Subject === `PPP-${100 + mailed.id}: Ruben moved “Probe bracket” to Printing.`,
        ownerCopy?.Subject ?? `nothing arrived; inbox: ${JSON.stringify((await inbox(admin.email)).map((m) => m.Subject))}`);
  check("the Activity panel keeps the English sentence for both",
        (await db.notification.count({ where: { text: "Ruben moved “Probe bracket” to Printing." } })) === 2);

  const { voiceFor, mailPreview, mailPreviewNames, testEmail } = await import("../src/lib/email");
  for (const odd of ["../en", "xx/../../package", "EN", "zz", "xx", "vo"]) {
    check(`a preferredLocale of "${odd}" is written in English`, (await voiceFor(odd)).lang === "en");
  }

  const { NOTIFICATION_VALUES } = await import("../src/lib/email");
  const { partsOf } = await import("../src/i18n/message-parts");
  const enCatalogue = JSON.parse(readFileSync("messages/en.json", "utf8")) as { notification: Record<string, string> };
  const drift = Object.entries(enCatalogue.notification).filter(
    ([key, message]) =>
      partsOf(message).args.join() !== [...((NOTIFICATION_VALUES as Record<string, readonly string[]>)[key] ?? [])].sort().join(),
  );
  check("every notification's values, as notify is typed, are its English placeholders",
        drift.length === 0, drift.map(([k]) => k).join(", "));

  section("with passwords off, no mail offers one");

  const english = await voiceFor(null);
  check("the Mail page lists no password-reset message", !mailPreviewNames(false).includes("password-reset"));
  check("and there is no preview of one to open", mailPreview("password-reset", english, false) === null);
  check("with passwords on, there is", mailPreview("password-reset", english, true) !== null);
  const testOff = testEmail(english, { to: "x@office.example", sentBy: "R", passwords: false });
  check("the test message does not promise password resets",
        !/password/i.test(testOff.text) && !/password/i.test(testOff.html), testOff.text);

  console.info(
    `\n${passed} checks passed, ${failures.length} failed` +
      (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""),
  );
  process.exitCode = failures.length ? 1 : 0;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
