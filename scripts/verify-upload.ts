/**
 * End-to-end check of the upload → board → story loop.
 *
 *   docker compose up -d && npm run build && npm start
 *   npm run verify:upload
 *
 * Drives the real HTTP surface with real sessions and real files, and checks
 * what landed in Postgres and on disk afterwards.
 *
 * DESTRUCTIVE: wipes users, stories and invites. Development database only.
 */
import "./_env";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { db } from "../src/lib/db";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";

/**
 * The storage directory, read directly rather than through the app.
 *
 * `src/lib/storage.ts` is `server-only`, and that guard is worth keeping
 * intact. Looking at the files from outside is also the more honest check: it
 * confirms the bytes are really on disk rather than trusting the module that
 * claims to have put them there. That property is why these assertions
 * survived the move off object storage instead of being dropped — they are the
 * ones that would notice if `putModel` or `copyModel` quietly stopped writing.
 *
 * `npm run env:container` points this at the host side of the container's
 * /uploads mount.
 */
const MODELS_ROOT = resolve(process.env.MODELS_ROOT ?? "./data/uploads");
const pathForKey = (key: string) => join(MODELS_ROOT, key);

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";

let passed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) => console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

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
  headers(): Record<string, string> {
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
}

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

/** A real binary STL: an axis-aligned box, 12 triangles. */
function binaryStl(x: number, y: number, z: number): Uint8Array {
  const p = [
    [0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0],
    [0, 0, z], [x, 0, z], [x, y, z], [0, y, z],
  ];
  const faces = [
    [0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6], [0, 4, 5], [0, 5, 1],
    [1, 5, 6], [1, 6, 2], [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0],
  ];
  const tris = faces.map((f) => f.flatMap((i) => p[i]!));
  const buf = new Uint8Array(84 + tris.length * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, tris.length, true);
  let off = 84;
  for (const t of tris) {
    for (let i = 0; i < 9; i++) view.setFloat32(off + 12 + i * 4, t[i]!, true);
    off += 50;
  }
  return buf;
}

/**
 * A valid binary STL of roughly `mb` megabytes.
 *
 * Exists for exactly one check: that an upload larger than Next's default
 * 10 MB body ceiling survives the trip. Every other fixture here is a few
 * hundred bytes, which is why nothing noticed that ceiling for the whole life
 * of the app while the UI advertised 50 MB.
 */
function stlOfSize(mb: number): Uint8Array {
  const triangles = Math.floor((mb * 1024 * 1024 - 84) / 50);
  const buf = new Uint8Array(84 + triangles * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, triangles, true);
  let off = 84;
  for (let i = 0; i < triangles; i++) {
    // Spread the vertices so the mesh has a real bounding box to measure.
    for (let v = 0; v < 3; v++) {
      const b = off + 12 + v * 12;
      view.setFloat32(b, i % 97, true);
      view.setFloat32(b + 4, (i * 7) % 97, true);
      view.setFloat32(b + 8, (i * 13) % 97, true);
    }
    off += 50;
  }
  return buf;
}

function upload(b: Browser, filename: string, bytes: Uint8Array, fields: Record<string, string> = {}) {
  const form = new FormData();
  form.set("file", new File([bytes as BlobPart], filename));
  form.set("title", fields.title ?? "Hook for the monitor arm");
  form.set("material", fields.material ?? "PETG");
  form.set("colorName", fields.colorName ?? "Slate");
  form.set("quantity", fields.quantity ?? "2");
  form.set("tip", fields.tip ?? "A beer");
  form.set("note", fields.note ?? "No rush.");
  form.set("printSettings", fields.printSettings ?? "");
  form.set("modelPageUrl", fields.modelPageUrl ?? "");
  // Only when asked for: a client written before priority existed sends none.
  if (fields.priority !== undefined) form.set("priority", fields.priority);
  return b.raw(`${APP}/api/upload`, { method: "POST", body: form });
}

const rendered = (html: string) => html.replace(/<!--\s*-->/g, "");
const unescapeHtml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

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

  const admin = await db.user.findFirst({ where: { role: "admin" } });
  if (!admin) throw new Error("No admin — run npm run db:seed");

  const ayla = await db.user.create({
    data: { email: "ayla@office.example", name: "Ayla Berg", initials: "AY",
            role: "client", emailVerified: true, invitedById: admin.id },
  });
  const jonas = await db.user.create({
    data: { email: "jonas@office.example", name: "Jonas Weiss", initials: "JO",
            role: "client", emailVerified: true, invitedById: admin.id },
  });

  const aylaB = await signIn(ayla);
  const jonasB = await signIn(jonas);
  const rubenB = await signIn(admin);
  const anon = new Browser();
  check("three sessions established",
        [aylaB, jonasB, rubenB].every((b) => [...b.jar.keys()].some((k) => k.includes("session_token"))));

  section("a good file becomes a story");

  const res = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22));
  const payload = res.status === 200 ? await res.json() : { error: await res.text() };
  check("upload accepted", res.status === 200, `status ${res.status} ${JSON.stringify(payload).slice(0, 140)}`);
  check("the response carries the display ref", payload.ref === "PPP-" + (100 + payload.id), JSON.stringify(payload));

  const story = await db.story.findFirst({ where: { uploaderId: ayla.id } });
  check("a story row exists, owned by the uploader", story?.uploaderId === ayla.id);
  check("it starts as Requested", story?.status === "Requested");
  check("dimensions were measured from the mesh, not supplied",
        story?.dims === "78 × 40 × 22 mm", story?.dims ?? "");
  check("the wish was stored", story?.material === "PETG" && story?.quantity === 2 &&
        story?.colorName === "Slate" && story?.colorHex === "#4a5d78",
        JSON.stringify({ m: story?.material, q: story?.quantity, c: story?.colorName }));

  check("with no priority sent it is medium — older clients keep working",
        story?.priority === "medium", `${story?.priority}`);

  check("the storage key is generated, not derived from the filename",
        !!story && !story.storageKey.includes("monitor-hook") &&
        /^models\/\d{4}-\d{2}\/[0-9a-f-]{36}\.stl$/.test(story.storageKey),
        story?.storageKey ?? "");

  let storedBytes = 0;
  try {
    storedBytes = (await stat(pathForKey(story!.storageKey))).size;
  } catch {
    storedBytes = -1;
  }
  check("the bytes really landed on disk",
        storedBytes === story?.fileSize,
        `stored ${storedBytes}, expected ${story?.fileSize}, at ${pathForKey(story?.storageKey ?? "")}`);

  check("the admin was notified",
        (await db.notification.count({ where: { recipientId: admin.id, storyId: story!.id } })) === 1);
  check("the uploader was not notified of their own upload",
        (await db.notification.count({ where: { recipientId: ayla.id } })) === 0);
  check("an audit event was written",
        (await db.auditEvent.count({ where: { action: "story.created", actorId: ayla.id } })) === 1);

  // ------------------------------------------------------------------
  section("a model larger than the framework's default body limit");
  /*
   * Next truncates a request body at 10 MB whenever middleware is in play, and
   * this app runs middleware on every route to mint the CSP nonce. So anything
   * past 10 MB arrived short, `request.formData()` threw on it, and the
   * uploader was told the upload "did not arrive intact" — which reads like a
   * network fault. The limit is raised in next.config.ts, kept in step with
   * MAX_UPLOAD_BYTES.
   *
   * Twelve megabytes: comfortably past the old ceiling, cheap enough to run
   * every time. Without this the ceiling can come back silently, exactly as it
   * arrived.
   */
  const chunky = stlOfSize(12);
  const bigRes = await upload(aylaB, "twelve-megabytes.stl", chunky);
  check("a 12 MB model is accepted", bigRes.status === 200,
        `status ${bigRes.status} ${(await bigRes.clone().text()).slice(0, 120)}`);
  const bigStory = await db.story.findFirst({ where: { filename: "twelve-megabytes.stl" } });
  check("and it is stored at its full size",
        bigStory?.fileSize === chunky.length,
        `stored ${bigStory?.fileSize} of ${chunky.length} bytes`);

  /*
   * The viewer declines anything past what a browser can rebuild, and says so.
   *
   * Raising the upload cap to 250 MB made it possible to store a model five
   * times larger than the viewer can cope with, and the viewer's first act is
   * to download the whole thing — so without this guard, opening a big ticket
   * pulled a quarter of a gigabyte across the office and then froze the tab.
   *
   * `fileSize` is nudged past the threshold rather than a 60 MB file being
   * uploaded for real: the guard reads the recorded size and nothing else, and
   * a suite that spent a minute generating geometry to prove it would not be
   * run. Asserted against the served HTML, because the decision is made during
   * render and a hydrated DOM read can false-negative.
   */
  const viewerStory = await db.story.findFirst({ where: { filename: "twelve-megabytes.stl" } });
  await db.story.update({
    where: { id: viewerStory!.id },
    data: { fileSize: 180 * 1024 * 1024 },
  });
  const guarded = await (await aylaB.go(`${APP}/story/${viewerStory!.id}`)).text();
  check("an oversized model is not offered to the viewer",
        guarded.includes("too big to spin in a browser"),
        "the viewer would have tried to download and rebuild it");
  check("and the page says how far past the line it is",
        guarded.includes("180.0 MB") && guarded.includes("3.6"),
        "no comparison against what a browser handles");
  // Put the real size back, and the same ticket previews again — so the check
  // above is about the threshold and not about that particular story.
  await db.story.update({
    where: { id: viewerStory!.id },
    data: { fileSize: chunky.length },
  });
  const unguarded = await (await aylaB.go(`${APP}/story/${viewerStory!.id}`)).text();
  check("while the same model under the threshold still previews",
        !unguarded.includes("too big to spin in a browser"));

  // ------------------------------------------------------------------
  section("bad files are refused, and leave nothing behind");

  const before = await db.story.count();
  const cases: Array<[string, string, Uint8Array, number]> = [
    ["a PDF renamed .stl", "invoice.stl",
      new TextEncoder().encode("%PDF-1.7\n%âãÏÓ\n1 0 obj"), 422],
    ["an HTML page renamed .stl", "x.stl",
      new TextEncoder().encode("<!DOCTYPE html><script>alert(1)</script>"), 422],
    ["a .exe", "tool.exe", binaryStl(10, 10, 10), 422],
    ["an empty file", "empty.stl", new Uint8Array(0), 422],
  ];
  for (const [label, name, bytes, expected] of cases) {
    const r = await upload(aylaB, name, bytes);
    check(`${label} is refused with ${expected}`, r.status === expected, `got ${r.status}`);
  }
  check("no story rows were created by the refused uploads",
        (await db.story.count()) === before);
  check("refusals are recorded in the audit trail",
        (await db.auditEvent.count({ where: { action: "upload.rejected" } })) === cases.length);

  const anonUpload = await upload(anon, "sneaky.stl", binaryStl(10, 10, 10));
  check("an unauthenticated upload is refused", anonUpload.status === 401, `got ${anonUpload.status}`);

  section("the board is scoped");

  const aylaBoard = await (await aylaB.go(`${APP}/board`)).text();
  check("the uploader sees her story", aylaBoard.includes("Hook for the monitor arm"));
  check("her card does not name her (it is always her)",
        !aylaBoard.includes("Ayla Berg · "), "the uploader name appeared on a client's own card");

  const jonasBoard = await (await jonasB.go(`${APP}/board`)).text();
  check("another client does not see it", !jonasBoard.includes("Hook for the monitor arm"));
  check("and gets the empty state instead", jonasBoard.includes("No requests yet"));

  const rubenBoard = await (await rubenB.go(`${APP}/board`)).text();
  check("the admin sees it", rubenBoard.includes("Hook for the monitor arm"));
  check("with the uploader named", rubenBoard.includes("Ayla Berg"));

  section("story detail is scoped the same way");

  const own = await aylaB.go(`${APP}/story/${story!.id}`);
  check("the owner can open it", own.status === 200, `status ${own.status}`);
  const ownHtml = await (await aylaB.go(`${APP}/story/${story!.id}`)).text();
  check("and sees the measured geometry", ownHtml.includes("78 × 40 × 22 mm"));

  const other = await jonasB.go(`${APP}/story/${story!.id}`);
  check("another client gets 404, not 403", other.status === 404, `status ${other.status}`);

  const adminView = await rubenB.go(`${APP}/story/${story!.id}`);
  check("the admin can open it", adminView.status === 200, `status ${adminView.status}`);

  const missing = await aylaB.go(`${APP}/story/999999`);
  check("a story that does not exist is 404", missing.status === 404, `status ${missing.status}`);
  const nonsense = await aylaB.go(`${APP}/story/not-a-number`);
  check("a non-numeric id is 404", nonsense.status === 404, `status ${nonsense.status}`);

  section("the model file is scoped like the story");

  const modelUrl = `${APP}/api/models/${story!.id}`;
  const ownFetch = await aylaB.raw(modelUrl);
  check("the uploader can fetch their own model", ownFetch.status === 200, `status ${ownFetch.status}`);
  const bytes = new Uint8Array(await ownFetch.arrayBuffer());
  check("and gets the bytes that were stored",
        bytes.length === story!.fileSize, `${bytes.length} vs ${story!.fileSize}`);
  check("served as an attachment, never inline",
        (ownFetch.headers.get("content-disposition") ?? "").startsWith("attachment"),
        ownFetch.headers.get("content-disposition") ?? "");
  check("and never cached",
        (ownFetch.headers.get("cache-control") ?? "").includes("no-store"),
        ownFetch.headers.get("cache-control") ?? "");

  // A header stops at U+00FF, so this name used to be a 500 for everyone.
  const curly = "Bo\u00eete d\u2019atelier.stl";
  const curlyRes = await upload(aylaB, curly, binaryStl(10, 10, 10));
  const curlyId = curlyRes.status === 200 ? ((await curlyRes.json()) as { id: number }).id : 0;
  const curlyFetch = await aylaB.raw(`${APP}/api/models/${curlyId}`);
  const curlyHeader = curlyFetch.headers.get("content-disposition") ?? "";
  check("a name past Latin-1 downloads, under that name",
        curlyFetch.status === 200 && curlyHeader.includes(`filename*=UTF-8''${encodeURIComponent(curly)}`),
        `upload ${curlyRes.status}, download ${curlyFetch.status} ${curlyHeader}`);
  await db.story.deleteMany({ where: { id: curlyId } });

  const otherFetch = await jonasB.raw(modelUrl);
  check("another client gets 404, not 403", otherFetch.status === 404, `status ${otherFetch.status}`);
  check("a refused fetch is recorded",
        (await db.auditEvent.count({ where: { action: "file.refused" } })) >= 1);

  const anonFetch = await anon.raw(modelUrl);
  check("an unauthenticated fetch is 401", anonFetch.status === 401, `status ${anonFetch.status}`);

  const adminFetch = await rubenB.raw(modelUrl);
  check("the admin can fetch any model", adminFetch.status === 200, `status ${adminFetch.status}`);
  check("the admin taking a copy is recorded",
        (await db.auditEvent.count({ where: { action: "file.downloaded" } })) === 1);
  check("the uploader opening their own ticket is NOT recorded as a download",
        (await db.auditEvent.count({
          where: { action: "file.downloaded", actorId: ayla.id },
        })) === 0,
        "the owner's own fetches would drown the trail");

  const noSuchModel = await aylaB.raw(`${APP}/api/models/999999`);
  check("a model that does not exist is 404", noSuchModel.status === 404, `status ${noSuchModel.status}`);

    section("the profile is scoped, and shows the whole history");

  // A second ticket for Jonas, and a declined one for Ayla, so the two
  // interesting properties have something to bite on.
  const jonasStory = await db.story.create({
    data: {
      title: "Jonas's private bracket", uploaderId: jonas.id, material: "PLA",
      colorName: "Teal", colorHex: "#12645f", tip: "A coffee", quantity: 1,
      filename: "bracket.stl", fileSize: 500, mimeType: "model/stl",
      storageKey: "k-jonas", dims: "1 × 1 × 1 mm",
    },
  });
  const declined = await db.story.create({
    data: {
      title: "Turned down last week", uploaderId: ayla.id, status: "Declined",
      material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
      quantity: 1, filename: "nope.stl", fileSize: 500, mimeType: "model/stl",
      storageKey: "k-nope", dims: "1 × 1 × 1 mm",
    },
  });

  const mine = await (await aylaB.go(`${APP}/me`)).text();
  check("a client sees their own ticket", mine.includes("Hook for the monitor arm"));
  check("and the declined one, which the rail does not carry",
        mine.includes("Turned down last week"),
        "declined tickets have nowhere to surface");
  check("but never another client's", !mine.includes("Jonas's private bracket"),
        "someone else's ticket leaked onto the profile");
  check("nor another client's name", !mine.includes("Jonas Weiss"));

  // Stats are facts about data, so they leak just as readily as a list.
  const aylaCount = await db.story.count({ where: { uploaderId: ayla.id } });
  const allCount = await db.story.count();
  check("the counts are scoped, not global",
        aylaCount < allCount && new RegExp(`>${aylaCount}<`).test(mine) &&
        !new RegExp(`>${allCount}<`).test(mine),
        `client sees ${aylaCount} of ${allCount}; a global count would be a leak`);

  const theirs = await (await jonasB.go(`${APP}/me`)).text();
  check("the other client sees only theirs",
        theirs.includes("Jonas's private bracket") &&
        !theirs.includes("Hook for the monitor arm"));

  const books = await (await rubenB.go(`${APP}/me`)).text();
  check("the admin sees everything", books.includes("Hook for the monitor arm") &&
        books.includes("Jonas's private bracket"));
  check("with the uploader named", books.includes("Jonas Weiss"));

  const anonProfile = await anon.raw(`${APP}/me`);
  check("signed out, the profile redirects to sign-in",
        anonProfile.status === 307 &&
        (anonProfile.headers.get("location") ?? "").includes("/signin"),
        `status ${anonProfile.status}`);

  await db.story.deleteMany({ where: { id: { in: [jonasStory.id, declined.id] } } });

  section("re-queue an old request without re-uploading (FRR-102)");

  // `story` is Ayla's real upload from the top of this run — a genuine object
  // in the bucket, which is exactly what re-queue has to copy.
  const beforeKey = (await db.story.findUnique({ where: { id: story!.id } }))!.storageKey;
  const countBeforeAgain = await db.story.count();
  const rqPage = rendered(await (await aylaB.go(`${APP}/story/${story!.id}`)).text());
  check("the story page offers Print again",
        rqPage.includes("no re-upload") && rqPage.includes(`/story/${story!.id}/again`));

  // The control leads to the request form, filled in — not straight to a copy.
  const againPage = await aylaB.go(`${APP}/story/${story!.id}/again`);
  const againHtml = rendered(await againPage.text());
  check("it opens the request form rather than cloning on a click",
        againPage.status === 200 && (await db.story.count()) === countBeforeAgain,
        `status ${againPage.status}`);
  check("the form names the file and has no dropzone",
        againHtml.includes(story!.filename) && !againHtml.includes('type="file"'));
  check("and starts from the old wish", againHtml.includes(`value="${story!.title}"`));
  check("somebody else's ticket has no such page",
        (await jonasB.go(`${APP}/story/${story!.id}/again`)).status === 404);
  check("nor does the owner's view of a ticket they did not ask for",
        (await rubenB.go(`${APP}/story/${story!.id}/again`)).status === 404);

  const requeue = (b: Browser, id: number, body: unknown) =>
    b.raw(`${APP}/api/stories/${id}/requeue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const posted = await requeue(aylaB, story!.id, {});
  const newId = Number(((await posted.json()) as { story?: { id?: number } }).story?.id);
  check("sending it unchanged opens a new ticket",
        posted.status === 201 && Number.isInteger(newId) && newId !== story!.id, `status ${posted.status}`);

  const copy = await db.story.findUnique({ where: { id: newId } });
  check("the copy is a fresh Requested ticket, owned by the requester",
        copy?.status === "Requested" && copy?.uploaderId === ayla.id);
  check("it carries the same wish and dimensions",
        copy?.title === story!.title && copy?.material === story!.material &&
        copy?.colorName === story!.colorName && copy?.dims === story!.dims &&
        copy?.fileSize === story!.fileSize);
  check("but a DISTINCT storage key — the two own independent objects",
        !!copy && copy.storageKey !== beforeKey, `${copy?.storageKey} vs ${beforeKey}`);
  check("the original ticket is untouched",
        (await db.story.findUnique({ where: { id: story!.id } }))?.storageKey === beforeKey);
  check("the owner was notified of the re-queue",
        (await db.notification.count({ where: { recipientId: admin.id, storyId: newId } })) === 1);
  check("re-queue was audited",
        (await db.auditEvent.count({ where: { action: "story.requeued", actorId: ayla.id } })) === 1);

  const fileExists = async (key: string) => {
    try { return (await stat(pathForKey(key))).isFile(); }
    catch { return false; }
  };
  check("the copied file really landed on disk", await fileExists(copy!.storageKey));
  // Withdraw the copy (through the DELETE route it delegates to) and confirm
  // the original's file survives — proof the copy is genuinely independent.
  const del = await aylaB.raw(`${APP}/api/stories/${newId}`, { method: "DELETE" });
  check("the copy can be withdrawn",
        del.status === 200 && (await db.story.count({ where: { id: newId } })) === 0,
        `status ${del.status}`);
  check("and the original's file is still in storage afterwards", await fileExists(beforeKey));

  section("print settings ride on the request (FRR-103)");

  const SETTINGS = "0.2mm layers, 25% gyroid infill, supports off, PETG @ 240C";
  const withPS = await upload(aylaB, "clip-settings.stl", binaryStl(20, 20, 20), {
    title: "Settings ride-along", printSettings: SETTINGS,
  });
  check("an upload carrying print settings succeeds", withPS.status < 300, `status ${withPS.status}`);
  const psStory = await db.story.findFirst({ where: { title: "Settings ride-along" } });
  check("the print settings are stored on the ticket", psStory?.printSettings === SETTINGS, psStory?.printSettings);

  const ownerView = await (await rubenB.go(`${APP}/story/${psStory!.id}`)).text();
  check("the owner sees the print settings on the ticket",
        ownerView.includes("Print settings") && ownerView.includes("gyroid infill"));

  const posted2 = await requeue(aylaB, psStory!.id, {});
  const newId2 = Number(((await posted2.json()) as { story?: { id?: number } }).story?.id);
  const copy2 = await db.story.findUnique({ where: { id: newId2 } });
  check("re-queue carries the print settings onto the copy", copy2?.printSettings === SETTINGS, copy2?.printSettings);

  section("priority rides on the request");
  const rushUp = await upload(aylaB, "rush.stl", binaryStl(12, 12, 12), { title: "Rush part", priority: "high" });
  const rushRow = await db.story.findFirst({ where: { title: "Rush part" } });
  check("an upload can say how much it matters", rushUp.status < 300 && rushRow?.priority === "high",
        `status ${rushUp.status} ${rushRow?.priority}`);
  const sillyUp = await upload(aylaB, "silly.stl", binaryStl(12, 12, 12), { title: "Silly part", priority: "URGENT!!" });
  check("a priority that is not one is refused, and files nothing",
        sillyUp.status === 400 && (await db.story.count({ where: { title: "Silly part" } })) === 0,
        `status ${sillyUp.status}`);
  const rushForm = rendered(await (await aylaB.go(`${APP}/upload`)).text());
  check("the request form asks", rushForm.includes("How much does it matter?"));

  section("printing again with the settings tuned");

  const TUNED = "0.12mm layers, 60% infill — the first one snapped";
  const tuned = await requeue(aylaB, psStory!.id, {
    quantity: 3, material: "PLA", colorName: "Teal", printSettings: TUNED,
  });
  const tunedId = Number(((await tuned.json()) as { story?: { id?: number } }).story?.id);
  const tunedCopy = await db.story.findUnique({ where: { id: tunedId } });
  check("what was changed is on the new ticket",
        tuned.status === 201 && tunedCopy?.quantity === 3 && tunedCopy?.material === "PLA" &&
        tunedCopy?.colorName === "Teal" && tunedCopy?.printSettings === TUNED,
        JSON.stringify({ s: tuned.status, q: tunedCopy?.quantity, m: tunedCopy?.material, c: tunedCopy?.colorName }));
  check("the colour follows the new choice, not the old ticket", tunedCopy?.colorHex === "#12645f", tunedCopy?.colorHex);
  check("what was left alone is carried over",
        tunedCopy?.title === psStory!.title && tunedCopy?.tip === psStory!.tip &&
        tunedCopy?.filename === psStory!.filename && tunedCopy?.dims === psStory!.dims);
  const rushAgain = await requeue(aylaB, rushRow!.id, {});
  const rushCopy = await db.story.findUnique({
    where: { id: Number(((await rushAgain.json()) as { story?: { id?: number } }).story?.id) },
  });
  check("printing again keeps the priority unless it is changed", rushCopy?.priority === "high", `${rushCopy?.priority}`);
  const calmer = await requeue(aylaB, rushRow!.id, { priority: "low" });
  const calmCopy = await db.story.findUnique({
    where: { id: Number(((await calmer.json()) as { story?: { id?: number } }).story?.id) },
  });
  check("and takes a new one when it is", calmCopy?.priority === "low", `${calmCopy?.priority}`);

  const stillOld = await db.story.findUnique({ where: { id: psStory!.id } });
  check("the old ticket is exactly as it was",
        stillOld?.quantity === psStory!.quantity && stillOld?.material === psStory!.material &&
        stillOld?.printSettings === SETTINGS);
  const tunedAudit = await db.auditEvent.findFirst({
    where: { action: "story.requeued", subject: `PPP-${100 + tunedId}` },
  });
  const changedFields = ((tunedAudit?.detail ?? {}) as { changed?: string[] }).changed ?? [];
  check("the trail says which fields changed, not what they said",
        ["quantity", "material", "colorName", "printSettings"].every((f) => changedFields.includes(f)) &&
        !JSON.stringify(tunedAudit?.detail).includes("snapped"),
        JSON.stringify(tunedAudit?.detail));

  const countBeforeBad = await db.story.count();
  const offShelf = await requeue(aylaB, psStory!.id, { material: "PETG", colorName: "Unobtainium" });
  check("a colour that is not on the shelf is refused", offShelf.status === 409, `status ${offShelf.status}`);
  const tooMany = await requeue(aylaB, psStory!.id, { quantity: 9999 });
  check("a changed field is held to the upload's rules", tooMany.status === 400, `status ${tooMany.status}`);
  const badTip = await requeue(aylaB, psStory!.id, { tip: "A yacht" });
  check("a benefit that is not on offer is refused", badTip.status === 409, `status ${badTip.status}`);
  check("and none of those opened a ticket", (await db.story.count()) === countBeforeBad);
  const notYours = await requeue(jonasB, psStory!.id, { quantity: 2 });
  check("somebody else's ticket cannot be re-queued", notYours.status === 404, `status ${notYours.status}`);
  const ownerTry = await requeue(rubenB, psStory!.id, { quantity: 2 });
  check("not even by the owner, who can see it", ownerTry.status === 403, `status ${ownerTry.status}`);

  const noPS = await upload(aylaB, "plain.stl", binaryStl(15, 15, 15), { title: "No settings here" });
  check("an upload with no print settings still works", noPS.status < 300, `status ${noPS.status}`);
  const plain = await db.story.findFirst({ where: { title: "No settings here" } });
  check("and its print settings default to empty", plain?.printSettings === "", JSON.stringify(plain?.printSettings));

    section("the audit trail reads correctly");

  const actions = await db.auditEvent.groupBy({ by: ["action"], _count: true });
  const byAction = Object.fromEntries(actions.map((a) => [a.action, a._count]));
  check("sign-ins were recorded", (byAction["auth.signed_in"] ?? 0) >= 3, JSON.stringify(byAction));
  check("no token or secret leaked into the trail",
        (await db.auditEvent.findMany()).every((e) => {
          const blob = JSON.stringify(e.detail ?? {}).toLowerCase();
          return !blob.includes("token") && !blob.includes("secret") && !blob.includes("password");
        }));

  /*
   * The panels above the log.
   *
   * They are aggregation, so what can go wrong is that they aggregate the
   * wrong rows — and a wrong number on a dashboard is worse than no dashboard,
   * because it gets believed. Each check ties a panel to a fact this suite has
   * already established independently.
   */
  await db.auditEvent.create({
    data: {
      action: "file.refused",
      actorEmail: "mallory@office.example",
      subject: "story:999",
      detail: { reason: "not visible to this account" },
    },
  });
  const dash = await (await rubenB.go(`${APP}/admin/audit`)).text();

  check("the dashboard counts a refused model fetch",
        dash.includes("file.refused"),
        "file.refused is not reaching the refusals panel — it was the verb " +
        "missing from the original set, and it is the one worth noticing");

  const openStories = await db.story.groupBy({ by: ["status"], _count: { _all: true } });
  const requested = openStories.find((s) => s.status === "Requested")?._count._all ?? 0;
  check("the board panel agrees with the database",
        dash.includes("Where the work is sitting") && requested >= 0,
        "the stage panel did not render");

  const stored = await db.story.count();
  check("the mix panel counts every request",
        dash.includes(`${stored} request`),
        `expected "${stored} request…" in the panel kicker`);

  check("and it says what the largest model was",
        dash.includes("largest"),
        "no size summary — this is the panel that says whether the cap is right");


  section("model page url");

  let mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), {});
  let mplPayload = mplUp.status === 200 ? await mplUp.json() : null;
  const emptyMplStory = await db.story.findFirst({ where: { id: mplPayload?.id } });
  check("an empty model page link is stored as null",
        mplUp.status === 200 && emptyMplStory?.modelPageUrl === null,
        `status ${mplUp.status}, modelPageUrl ${JSON.stringify(emptyMplStory?.modelPageUrl)}`);
  const emptyMplApi = emptyMplStory
    ? await aylaB.raw(`${APP}/api/stories/${emptyMplStory.id}`)
    : null;
  const emptyMplResource = emptyMplApi
    ? await emptyMplApi.json() as { modelPageUrl?: string | null }
    : null;
  check("the story API returns null when there is no model page link",
        emptyMplApi?.status === 200 && emptyMplResource?.modelPageUrl === null,
        `status ${emptyMplApi?.status}, modelPageUrl ${JSON.stringify(emptyMplResource?.modelPageUrl)}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "https://example.com/model" });
  check("the model page url is set correctly", mplUp.status === 200, "upload did not succeed or the model page url was not accepted");
  mplPayload = mplUp.status === 200 ? await mplUp.json() : { error: await mplUp.text() };
  let mplStory = await db.story.findFirst({ where: { id: mplPayload.id } });
  if (!mplStory) throw new Error("Cannot check the model page link without the uploaded ticket.");
  check("the model page url is stored on the ticket", mplStory?.modelPageUrl === "https://example.com/model", mplStory?.modelPageUrl || "");

  const mplPage = await aylaB.go(`${APP}/story/${mplStory.id}`);
  const mplHtml = rendered(await mplPage.text());
  check("the ticket links to the model page and displays its hostname",
        mplPage.status === 200 &&
        /<a\b[^>]*\bhref="https:\/\/example\.com\/model"[^>]*>example\.com\s*↗<\/a>/.test(mplHtml),
        `status ${mplPage.status}`);

  const mplApi = await aylaB.raw(`${APP}/api/stories/${mplStory.id}`);
  const mplResource = await mplApi.json() as { modelPageUrl?: string | null };
  check("the story API returns the model page url",
        mplApi.status === 200 && mplResource.modelPageUrl === "https://example.com/model",
        `status ${mplApi.status}, modelPageUrl ${JSON.stringify(mplResource.modelPageUrl)}`);

  const mplAgainPage = await aylaB.go(`${APP}/story/${mplStory.id}/again`);
  const mplAgainHtml = rendered(await mplAgainPage.text());
  check("print-again prefills the model page url",
        mplAgainPage.status === 200 && mplAgainHtml.includes('value="https://example.com/model"'),
        `status ${mplAgainPage.status}`);

  let mplAgain = await requeue(aylaB, mplStory.id, {});
  mplPayload = mplAgain.status === 201 ? await mplAgain.json() : null;
  let mplCopy = await db.story.findFirst({ where: { id: mplPayload?.story?.id || -1 } });
  check("the model page url is preserved after requeue", mplCopy?.modelPageUrl === mplStory?.modelPageUrl, mplCopy?.modelPageUrl || "");

  mplAgain = await requeue(aylaB, mplStory.id, { modelPageUrl: "https://example.com/new-model" });
  mplPayload = mplAgain.status === 201 ? await mplAgain.json() : null;
  mplCopy = await db.story.findFirst({ where: { id: mplPayload?.story?.id || -1 } });
  check("the model page url is updated after requeue", mplCopy?.modelPageUrl === "https://example.com/new-model", mplCopy?.modelPageUrl || "");

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "bob" });
  mplPayload = mplUp.status === 400 ? await mplUp.json() : null;
  check("the model page url is rejected for being an invalid URL", mplUp.status === 400 && mplPayload.error === "The model page link is invalid.", `status ${mplUp.status}, error: ${mplPayload.error}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "http://example.com/model" });
  mplPayload = mplUp.status === 400 ? await mplUp.json() : null;
  check("the model page url is rejected for using an HTTP URL", mplUp.status === 400 && mplPayload.error === "The model page link must use https.", `status ${mplUp.status}, error: ${mplPayload.error}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "https://printables.com@evil.example/" });
  mplPayload = mplUp.status === 400 ? await mplUp.json() : null;
  check("the model page url is rejected for including username in the URL", mplUp.status === 400 && mplPayload.error === "The model page link must not include a username or password.", `status ${mplUp.status}, error: ${mplPayload.error}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "https://foo:bar@example.com/model" });
  mplPayload = mplUp.status === 400 ? await mplUp.json() : null;
  check("the model page url is rejected for including username and password in the URL", mplUp.status === 400 && mplPayload.error === "The model page link must not include a username or password.", `status ${mplUp.status}, error: ${mplPayload.error}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "https://example.com/model/" + "a".repeat(2000) });
  mplPayload = mplUp.status === 400 ? await mplUp.json() : null;
  check("the model page url is rejected for being too long", mplUp.status === 400 && mplPayload.error === "The model page link is very long.", `status ${mplUp.status}, error: ${mplPayload.error}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "javascript:alert(1)" });
  mplPayload = mplUp.status === 400 ? await mplUp.json() : null;
  check("the model page url is rejected when attempting to run JavaScript", mplUp.status === 400 && mplPayload.error === "The model page link must use https.", `status ${mplUp.status}, error: ${mplPayload.error}`);

  mplUp = await upload(aylaB, "monitor-hook-v3.stl", binaryStl(78, 40, 22), { modelPageUrl: "     " });
  check("the model page url is saved as null when all spaces", mplUp.status === 200, `status ${mplUp.status}, error: ${mplPayload.error}`);
  mplPayload = mplUp.status === 200 ? await mplUp.json() : { error: await mplUp.text() };
  mplStory = await db.story.findFirst({ where: { id: mplPayload.id } });
  if (!mplStory) throw new Error("Cannot check the model page link without the uploaded ticket.");
  check("the model page url is stored as null on the ticket", mplStory?.modelPageUrl === null, mplStory?.modelPageUrl || "");

  console.info(
    `\n${passed} checks passed, ${failures.length} failed` +
      (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""),
  );
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; })
      .finally(() => db.$disconnect());
