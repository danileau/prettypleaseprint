"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";

import {
  DEFAULT_STORY_PRIORITY,
  QUANTITY_PRESETS,
  STORY_PRIORITIES,
  type CatalogMaterialChoice,
  type StoryPriorityName,
} from "@/lib/catalog";
// The same numbers the server enforces. `models.ts` cannot be imported here —
// it would pull `fflate` and the mesh parser into the browser bundle — which
// is why these three used to be copied into this file by hand.
import {
  ACCEPTED_EXTENSIONS,
  MAX_UPLOAD_BYTES,
  formatBytes,
} from "@/lib/upload-limits";

/** One owner-managed tip option, passed from the server (see upload/page.tsx). */
type Benefit = { label: string; preferred: boolean };
import { uploadName } from "@/lib/filenames";
import { SOURCE_LABEL, identifySource, type ImportSource } from "@/lib/import-source";
import { Button, Label, Notice } from "@/components/ui";
import { ColorSwatch } from "@/components/color-swatch";

/**
 * An old ticket being printed again. When this is given the form has no
 * dropzone — the file is the old ticket's, copied on the server — and opens
 * with that ticket's wish filled in, ready to be changed.
 */
export type Again = {
  id: number;
  ref: string;
  filename: string;
  fileSize: number;
  title: string;
  material: string;
  colorName: string;
  quantity: number;
  priority: StoryPriorityName;
  tip: string;
  note: string;
  modelPageUrl: string | null;
  printSettings: string;
};

type Phase =
  | { kind: "idle" }
  | { kind: "uploading"; percent: number }
  | { kind: "error"; message: string };

/** What `POST /api/import/files` answers with — a model and its printable files. */
type Listing = {
  source: ImportSource;
  model: { id: string; name: string; url: string; author: string | null; license: string | null };
  files: { id: string; name: string; size: number; tooLarge: boolean }[];
  otherFiles: number;
};

/**
 * The link step, when this instance imports.
 *
 *   idle     nothing asked yet
 *   looking  the server is asking the site what the model holds
 *   listed   it answered; `fileId` is the file picked, if one has been
 */
type Linked =
  | { kind: "idle" }
  | { kind: "looking" }
  | { kind: "listed"; url: string; listing: Listing; fileId: string | null };

/** Segmented control. Handoff §3: track #eaecee, 3px inset, 6px options. */
function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  mono = false,
  label,
}: {
  options: readonly T[];
  value: T;
  onChange: (v: T) => void;
  mono?: boolean;
  label: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex flex-wrap gap-[6px]"
    >
      {options.map((option) => {
        const active = option === value;
        return (
          <button
            key={String(option)}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(option)}
            className={`flex-1 cursor-pointer rounded-chip border-[3px] border-ink px-[10px] py-[8px] font-mono text-[12.5px] font-bold uppercase tracking-[0.06em] transition-colors ${
              active
                ? "bg-cherry-dk text-cream"
                : "bg-porcelain text-ink hover:bg-sun"
            }`}
          >
            {option}
          </button>
        );
      })}
    </div>
  );
}

export function UploadForm({
  owner,
  catalog,
  benefits,
  again,
  importSources = [],
}: {
  owner: string;
  catalog: CatalogMaterialChoice[];
  benefits: Benefit[];
  again?: Again;
  /** The sites this instance imports from. Empty hides the link step entirely. */
  importSources?: ImportSource[];
}) {
  // The words come from the `upload` group the page sends (CLIENT_GROUPS in
  // src/i18n/client-groups.ts): the form's own, the priority names, and the
  // units a size is written in. A refusal from the server is shown as the
  // server wrote it — the API answers in English, and saying its refusals in
  // the reader's language is a change to the API, not to this form.
  const t = useTranslations("upload.form");
  const priorityName = useTranslations("ticket.priority");
  const units = useTranslations("units.bytes");
  const locale = useLocale();
  // In English, exactly what formatBytes always wrote (src/lib/upload-limits.ts).
  const bytes = (n: number) => formatBytes(n, { locale, say: (unit, size) => units(unit, { size }) });
  // Default to a preferred benefit if the owner has marked one, else the first
  // on the list, else empty (the list is seeded, so empty is only a safety net).
  const preferredLabels = benefits.filter((b) => b.preferred).map((b) => b.label);
  const defaultTip = preferredLabels[0] ?? benefits[0]?.label ?? "";
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  // Printing again starts from what was asked for last time — where that is
  // still on the shelf. A material, colour or benefit the owner has since
  // retired falls back to the usual default, and `gone` says which, because a
  // choice that quietly changed under someone is one they will not notice
  // until the print arrives.
  const wanted = catalog.find((item) => item.name === again?.material);
  const initialMaterial = wanted ?? catalog.find((item) => item.name === "PETG") ?? catalog[0]!;
  const wantedColor = wanted?.colors.find((item) => item.name === again?.colorName);
  const initialColor = wantedColor ?? initialMaterial.colors.find((item) => item.name === "Slate") ?? initialMaterial.colors[0]!;
  const tipStillOffered = again ? benefits.some((b) => b.label === again.tip) : false;
  const gone = again
    ? [
        !wanted ? again.material : !wantedColor ? t("materialIn", { material: again.material, colour: again.colorName }) : null,
        !tipStillOffered && benefits.length > 0 ? t("quoted", { tip: again.tip }) : null,
      ].filter((x): x is string => x !== null)
    : [];

  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [link, setLink] = useState("");
  const [linked, setLinked] = useState<Linked>({ kind: "idle" });

  const [title, setTitle] = useState(again?.title ?? "");
  const [material, setMaterial] = useState<string>(initialMaterial.name);
  const [quantity, setQuantity] = useState<number>(again?.quantity ?? 1);
  // What is in the "type a number" box while it is being typed in, or null
  // when it simply shows `quantity`. Kept apart from the number because a box
  // being edited passes through states that are not quantities — empty, most
  // obviously. Coercing each keystroke turned an emptied box straight back
  // into "1", so clearing it to type 3 produced 13.
  const [quantityDraft, setQuantityDraft] = useState<string | null>(null);
  const [priority, setPriority] = useState<StoryPriorityName>(again?.priority ?? DEFAULT_STORY_PRIORITY);
  const [color, setColor] = useState<string>(initialColor.name);
  const [tip, setTip] = useState<string>(
    again && (tipStillOffered || benefits.length === 0) ? again.tip : defaultTip,
  );
  const [note, setNote] = useState(again?.note ?? "");
  const [modelPageUrl, setModelPageUrl] = useState(again?.modelPageUrl ?? "");
  const [printSettings, setPrintSettings] = useState(again?.printSettings ?? "");

  /**
   * Client-side checks are for fast feedback only — the server re-runs all of
   * them against the actual bytes and is the one that decides.
   */
  const accept = useCallback((picked: File | null) => {
    setPhase({ kind: "idle" });
    if (!picked) return setFile(null);

    const ext = picked.name.slice(picked.name.lastIndexOf(".")).toLowerCase();
    if (!(ACCEPTED_EXTENSIONS as readonly string[]).includes(ext)) {
      setFile(null);
      return setPhase({
        kind: "error",
        message: t("badExtension"),
      });
    }
    if (picked.size > MAX_UPLOAD_BYTES) {
      setFile(null);
      return setPhase({
        kind: "error",
        message: t("tooLarge", { size: bytes(picked.size), limit: bytes(MAX_UPLOAD_BYTES) }),
      });
    }
    setFile(picked);
    // One model per ticket: a file from disk replaces a file picked from a link.
    setLinked({ kind: "idle" });
    // No dependencies, though `t` and `bytes` are read: they say the same thing
    // for the page's whole life, the language being the request's, fixed when
    // it loaded.
  }, []);

  // "Printables", "Printables or Thingiverse": a list joined the way the
  // reader's language joins one, which for two names in English is the
  // " or " this used to be written with.
  const sourceNames = new Intl.ListFormat(locale, { type: "disjunction" }).format(
    importSources.map((s) => SOURCE_LABEL[s]),
  );
  const picked =
    linked.kind === "listed"
      ? linked.listing.files.find((f) => f.id === linked.fileId) ?? null
      : null;

  /**
   * Ask the server what the link holds. The browser never talks to the model
   * site itself — `connect-src 'self'` would refuse it, and the server is the
   * one that has to fetch the file anyway.
   */
  async function lookUp() {
    const url = link.trim();
    if (!url || linked.kind === "looking") return;
    // The same parse the server makes, for an answer before the round trip.
    if (!identifySource(url, importSources)) {
      setLinked({ kind: "idle" });
      return setPhase({ kind: "error", message: t("notALink", { sources: sourceNames }) });
    }
    setPhase({ kind: "idle" });
    setLinked({ kind: "looking" });
    try {
      const res = await fetch("/api/import/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLinked({ kind: "idle" });
        return setPhase({ kind: "error", message: body.error ?? t("failed") });
      }
      const listing = body as Listing;
      // A model with exactly one printable file needs no choosing.
      const only = listing.files.length === 1 && !listing.files[0]!.tooLarge ? listing.files[0]!.id : null;
      setFile(null);
      if (inputRef.current) inputRef.current.value = "";
      setLinked({ kind: "listed", url, listing, fileId: only });
      // A model's files are called things like `body_v2_final.stl`; the model
      // itself has a name a person chose. Offered, never forced: only into an
      // empty box, and it stays editable.
      setTitle((current) => current || listing.model.name.slice(0, 120));
    } catch {
      setLinked({ kind: "idle" });
      setPhase({ kind: "error", message: t("dropped") });
    }
  }

  /**
   * Importing sends the wish and two ids; the server fetches the bytes. There
   * is nothing leaving this machine to measure, so no percentage — the bar
   * would be a lie.
   */
  async function sendImport(url: string, fileId: string) {
    setPhase({ kind: "uploading", percent: 100 });
    try {
      const res = await fetch("/api/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url, fileId, title, material, colorName: color, quantity, priority, tip, note, modelPageUrl, printSettings,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return setPhase({ kind: "error", message: body.error ?? t("failed") });
      }
      const id: number | null = body.story?.id ?? null;
      router.push(id === null ? "/board" : `/story/${id}?sent=1`);
      router.refresh();
    } catch {
      setPhase({ kind: "error", message: t("dropped") });
    }
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    accept(e.dataTransfer.files?.[0] ?? null);
  }

  /**
   * Printing again sends the wish and nothing else — there are no bytes to
   * move, so no progress to watch and no reason for XHR.
   */
  async function sendAgain(source: Again) {
    setPhase({ kind: "uploading", percent: 100 });
    try {
      const res = await fetch(`/api/stories/${source.id}/requeue`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, material, colorName: color, quantity, priority, tip, note, modelPageUrl, printSettings }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return setPhase({ kind: "error", message: body.error ?? t("failed") });
      }
      const id: number | null = body.story?.id ?? null;
      router.push(id === null ? "/board" : `/story/${id}?sent=1`);
      router.refresh();
    } catch {
      setPhase({ kind: "error", message: t("dropped") });
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (phase.kind === "uploading") return;
    // Enter in the quantity box submits without blurring it; show what is
    // actually being sent rather than a half-typed draft.
    setQuantityDraft(null);
    if (again) return void sendAgain(again);
    if (linked.kind === "listed" && picked) return void sendImport(linked.url, picked.id);
    if (!file) return;

    const body = new FormData();
    body.set("file", file, uploadName(file.name));
    body.set("title", title);
    body.set("material", material);
    body.set("colorName", color);
    body.set("quantity", String(quantity));
    body.set("priority", priority);
    body.set("tip", tip);
    body.set("note", note);
    body.set("modelPageUrl", modelPageUrl);
    body.set("printSettings", printSettings);

    // XHR rather than fetch: it is still the only way to observe upload
    // progress, and a large model over office wifi needs a real bar.
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    xhr.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      setPhase({
        kind: "uploading",
        percent: Math.round((event.loaded / event.total) * 100),
      });
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        // Handoff §3: submitting navigates to the new story's detail view.
        let id: number | null = null;
        try {
          id = JSON.parse(xhr.responseText).id ?? null;
        } catch {
          /* fall back to the board rather than stranding them here */
        }
        router.push(id === null ? "/board" : `/story/${id}?sent=1`);
        router.refresh();
        return;
      }
      let message = t("failed");
      try {
        message = JSON.parse(xhr.responseText).error ?? message;
      } catch {
        /* a non-JSON error body is not worth surfacing verbatim */
      }
      setPhase({ kind: "error", message });
    });
    xhr.addEventListener("error", () =>
      setPhase({ kind: "error", message: t("droppedMidUpload") }),
    );
    xhr.addEventListener("abort", () => setPhase({ kind: "idle" }));

    setPhase({ kind: "uploading", percent: 0 });
    xhr.send(body);
  }

  const busy = phase.kind === "uploading";
  const selectedMaterial = catalog.find((item) => item.name === material) ?? catalog[0]!;

  function chooseMaterial(next: string) {
    const item = catalog.find((candidate) => candidate.name === next);
    if (!item) return;
    setMaterial(item.name);
    setColor((item.colors.find((candidate) => candidate.name === "Slate") ?? item.colors[0]!).name);
  }

  return (
    <form onSubmit={submit} className="max-w-[780px]">
      {again && (
        <div className="rounded-panel border-[3px] border-ink bg-porcelain px-[22px] py-[17.6px] shadow-stamp">
          <p className="m-0 font-mono text-[11.5px] font-bold uppercase tracking-[0.08em] text-ink-3">
            {t("sameFile", { ref: again.ref })}
          </p>
          <p className="m-0 mt-[4px] break-words font-display text-[19px] text-ink">{again.filename}</p>
          <p className="m-0 mt-[3px] font-mono text-[12px] uppercase tracking-[0.04em] text-ink-3">
            {t("sameFileHint", { size: bytes(again.fileSize) })}
          </p>
        </div>
      )}
      {gone.length > 0 && (
        <div className="mt-[13.2px]">
          <Notice tone="warn">
            {t("gone", {
              count: gone.length,
              what: new Intl.ListFormat(locale, { type: "conjunction" }).format(gone),
            })}
          </Notice>
        </div>
      )}

      {/* ---- dropzone ---- */}
      {!again && <label
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        /*
         * focus-within, because the input it wraps is visually hidden and its
         * own outline would be drawn on a 1px clipped box nobody can see. The
         * label carries the visuals, so the label shows the focus. Same colour
         * and offset as the global ring in globals.css.
         */
        className={`block cursor-pointer rounded-panel border-[3px] border-dashed px-[26.4px] py-[35.2px] text-center transition-colors focus-within:outline focus-within:outline-[3px] focus-within:outline-offset-2 focus-within:outline-cherry-dk ${
          dragging
            ? "border-ink bg-sun"
            : "border-ink-3 bg-porcelain hover:border-ink hover:bg-sun-wash"
        }`}
      >
        {/*
         * sr-only, NOT hidden.
         *
         * This was `className="hidden"` — display:none — which takes the input
         * out of the focus order entirely. A <label> is not focusable, so there
         * was no tab stop anywhere that opened the file picker, and the submit
         * button is disabled until a file is chosen. A keyboard or screen-reader
         * user therefore could not upload anything at all: the app's primary
         * function, unreachable, with no error and nothing to notice.
         *
         * sr-only clips it to a 1px box instead of removing it, so it stays
         * focusable and operable (Space and Enter open the picker) while the
         * dropzone above keeps every bit of the visual design.
         */}
        <input
          ref={inputRef}
          type="file"
          accept=".stl,.3mf,model/stl,model/3mf"
          className="sr-only"
          disabled={busy}
          onChange={(e) => accept(e.target.files?.[0] ?? null)}
        />
        <span
          aria-hidden
          className="mx-auto mb-[13.2px] block h-[56px] w-[56px] rounded-full border-[3px] border-ink bg-aqua"
        />
        <span className="block font-display text-[19px] text-ink">
          {file ? file.name : t("drop")}
        </span>
        <span className="mt-[6px] block font-mono text-[12px] uppercase tracking-[0.04em] text-ink-3">
          {busy && !picked
            ? t("uploading", { percent: phase.percent })
            : file
              ? t("checkedOnSend", { size: bytes(file.size) })
              : t("orChoose", { max: bytes(MAX_UPLOAD_BYTES) })}
        </span>

        {busy && !picked && (
          <span className="mt-[13.2px] block h-[10px] overflow-hidden rounded-full border-[3px] border-ink bg-cream-2">
            <span
              className="block h-full bg-cherry transition-[width] duration-200"
              style={{ width: `${phase.percent}%` }}
            />
          </span>
        )}
      </label>}

      {/* ---- or a link (only where the instance has switched importing on) ---- */}
      {!again && importSources.length > 0 && (
        <div className="mt-[17.6px]">
          <Label htmlFor="import-link">{t("pasteLink", { sources: sourceNames })}</Label>
          <div className="flex flex-wrap gap-[8.8px]">
            <input
              id="import-link"
              type="url"
              inputMode="url"
              value={link}
              disabled={busy}
              onChange={(e) => setLink(e.target.value)}
              // Enter here means "look this up", not "send the request": the
              // form is not ready to send until a file has been picked.
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                void lookUp();
              }}
              placeholder="https://www.printables.com/model/…"
              className="min-w-[240px] flex-1 rounded-card border-[3px] border-ink bg-porcelain px-[15px] py-[12px] text-[16px] text-ink placeholder:text-ink-3"
            />
            <Button
              type="button"
              variant="secondary"
              disabled={busy || linked.kind === "looking" || !link.trim()}
              onClick={() => void lookUp()}
            >
              {linked.kind === "looking" ? t("looking") : t("findFiles")}
            </Button>
          </div>

          {linked.kind === "listed" && (
            <div
              aria-live="polite"
              className="mt-[13.2px] rounded-panel border-[3px] border-ink bg-porcelain px-[22px] py-[17.6px] shadow-stamp"
            >
              <p className="m-0 break-words font-display text-[19px] text-ink">{linked.listing.model.name}</p>
              <p className="m-0 mt-[3px] font-mono text-[12px] uppercase tracking-[0.04em] text-ink-3">
                {[
                  linked.listing.model.author ? t("by", { author: linked.listing.model.author }) : null,
                  linked.listing.model.license,
                ]
                  .filter(Boolean)
                  .join(" · ") || SOURCE_LABEL[linked.listing.source]}
              </p>

              {linked.listing.files.length === 0 ? (
                <p className="m-0 mt-[13.2px] text-[15px] text-ink-2">
                  {t("noPrintable")}
                </p>
              ) : (
                <div
                  role="radiogroup"
                  aria-label={t("whichFile")}
                  className="mt-[13.2px] flex max-h-[280px] flex-col gap-[6px] overflow-y-auto"
                >
                  {linked.listing.files.map((f) => {
                    const active = f.id === linked.fileId;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={f.tooLarge || busy}
                        onClick={() => setLinked({ ...linked, fileId: f.id })}
                        className={`flex cursor-pointer items-baseline justify-between gap-[13.2px] rounded-card border-[3px] border-ink px-[13px] py-[9px] text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          active ? "bg-cherry-dk text-cream" : "bg-cream text-ink hover:bg-sun"
                        }`}
                      >
                        <span className="min-w-0 break-words text-[15px] font-bold">{f.name}</span>
                        <span className="shrink-0 font-mono text-[12px] uppercase tracking-[0.04em]">
                          {bytes(f.size)}
                          {f.tooLarge ? ` · ${t("over", { max: bytes(MAX_UPLOAD_BYTES) })}` : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <p className="m-0 mt-[11px] font-mono text-[11.5px] uppercase tracking-[0.04em] text-ink-3">
                {[
                  linked.listing.files.length > 1 ? t("onePerRequest") : null,
                  linked.listing.otherFiles > 0 ? t("otherFiles", { count: linked.listing.otherFiles }) : null,
                  t("fetchedOnSend"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          )}
        </div>
      )}

      {phase.kind === "error" && (
        <div className="mt-[13.2px]">
          <Notice tone="warn">{phase.message}</Notice>
        </div>
      )}

      {/* ---- title + url ---- */}
      <div className="mt-[26.4px] grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-[22px]">
        <div>
          <Label htmlFor="title">{t("whatIsIt")}</Label>
          <input
            id="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={120}
            placeholder={t("titlePlaceholder")}
            className="w-full rounded-card border-[3px] border-ink bg-porcelain px-[15px] py-[12px] text-[16px] text-ink placeholder:text-ink-3"
          />
        </div>
        <div>
          <Label htmlFor="modelPageUrl">{t("modelPageLabel")}</Label>
          <input
            id="modelPageUrl"
            value={modelPageUrl}
            onChange={(e) => setModelPageUrl(e.target.value)}
            maxLength={2000}
            placeholder="https://www.thingiverse.com/thing..."
            className="w-full rounded-card border-[3px] border-ink bg-porcelain px-[15px] py-[12px] text-[16px] text-ink placeholder:text-ink-3"
          />
        </div>
      </div>

      <div className="mt-[22px] max-w-[420px]">
        <div>
          <Label htmlFor="material">{t("materialLabel")}</Label>
          <Segmented
            label={t("materialAria")}
            options={catalog.map((item) => item.name)}
            value={material}
            onChange={chooseMaterial}
          />
        </div>
      </div>

      {/* ---- quantity ---- */}
      <div className="mt-[22px] max-w-[320px]">
        <Label htmlFor="quantity">{t("howMany")}</Label>
        <Segmented
          label={t("quantityAria")}
          mono
          options={QUANTITY_PRESETS}
          value={QUANTITY_PRESETS.includes(quantity as never) ? quantity : 0}
          onChange={(n) => {
            setQuantityDraft(null);
            setQuantity(n);
          }}
        />
        <div className="mt-[8.8px] flex items-center gap-[8.8px]">
          <label htmlFor="quantity-other" className="font-mono text-[11.5px] uppercase tracking-[0.06em] text-ink-3">
            {t("typeNumber")}
          </label>
          <input
            id="quantity-other"
            type="number"
            min={1}
            max={24}
            value={quantityDraft ?? quantity}
            onChange={(e) => {
              setQuantityDraft(e.target.value);
              // Only a whole number of at least one becomes the quantity. The
              // upper limit is left to the server, whose refusal says who to ask.
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1) setQuantity(n);
            }}
            // Leaving the box settles it: whatever is not a quantity gives way
            // to the last one that was.
            onBlur={() => setQuantityDraft(null)}
            className="w-[80px] rounded-card border-[3px] border-ink bg-porcelain px-[10px] py-[6px] font-mono text-[14px] font-bold tabular-nums text-ink"
          />
        </div>
      </div>

      {/* ---- priority ---- */}
      <div className="mt-[22px] max-w-[420px]">
        <Label htmlFor="priority">{t("howMuch")}</Label>
        <div role="radiogroup" aria-label={t("priorityAria")} className="flex flex-wrap gap-[6px]">
          {STORY_PRIORITIES.map((p) => {
            const active = p === priority;
            return (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setPriority(p)}
                className={`flex-1 cursor-pointer rounded-chip border-[3px] border-ink px-[10px] py-[8px] font-mono text-[12.5px] font-bold uppercase tracking-[0.06em] transition-colors ${
                  active ? "bg-cherry-dk text-cream" : "bg-porcelain text-ink hover:bg-sun"
                }`}
              >
                {priorityName(p)}
              </button>
            );
          })}
        </div>
        <p className="m-0 mt-[8.8px] font-mono text-[11.5px] uppercase tracking-[0.04em] text-ink-3">
          {t("priorityHint", { owner })}
        </p>
      </div>

      {/* ---- colour ---- */}
      <fieldset className="mt-[22px] border-0 p-0">
        <legend className="mb-[8.8px] font-mono text-[12px] font-bold uppercase tracking-[0.1em] text-ink-2">
          {t("colour")}
        </legend>
        <div className="flex flex-wrap gap-[13.2px]">
          {selectedMaterial.colors.map((c) => {
            const active = c.name === color;
            return (
              <button
                key={c.name}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={t("colourAria", { colour: c.name })}
                onClick={() => setColor(c.name)}
                className="flex w-[80px] cursor-pointer flex-col items-center gap-[7px] border-0 bg-transparent p-0"
              >
                <ColorSwatch
                  mode={c.mode}
                  style={c.style}
                  className={`h-[48px] w-[48px] rounded-full border-[3px] border-ink transition-transform ${
                    active ? "scale-110 ring-[4px] ring-cherry-dk ring-offset-2 ring-offset-cream" : ""
                  }`}
                />
                <span
                  className={`font-mono text-[11px] font-bold uppercase tracking-[0.04em] ${
                    active ? "text-cherry-dk" : "text-ink-2"
                  }`}
                >
                  {c.name}
                </span>
              </button>
            );
          })}
        </div>
        <p className="mt-[11px] font-mono text-[11.5px] uppercase tracking-[0.04em] text-ink-3">
          {t("colourHint", { owner })}
        </p>
      </fieldset>

      {/* ---- the tip jar ---- */}
      {/*
        A fieldset with a floated full-width legend broke the layout here: the
        float took the whole row and squeezed the pills into a vertical stack.
        A labelled radiogroup does the same job for assistive tech without
        fighting the box model.
      */}
      <section
        aria-labelledby="tip-heading"
        className="mt-[26.4px] rounded-panel border-[3px] border-ink bg-aqua-wash p-[22px] shadow-stamp"
      >
        <h2 id="tip-heading" className="m-0 mb-[4px] font-display text-[22px] text-ink">
          {t("tipTitle", { owner })}
        </h2>
        <p className="m-0 mb-[8px] text-[14.5px] text-ink-2">
          {t("tipLead", { owner })}
        </p>
        {preferredLabels.length > 0 && (
          <p className="m-0 mb-[15px] font-mono text-[12px] font-bold uppercase tracking-[0.04em] text-cherry-dk">
            {t("prefers", { owner, list: preferredLabels.join(", ") })}
          </p>
        )}
        <div role="radiogroup" aria-labelledby="tip-heading" className="flex flex-wrap gap-[8.8px]">
          {benefits.map((b) => {
            const active = b.label === tip;
            return (
              <button
                key={b.label}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setTip(b.label)}
                className={`stamp cursor-pointer rounded-chip border-[3px] border-ink px-[18px] py-[9px] text-[14px] font-bold transition-colors ${
                  active ? "bg-cherry-dk text-cream" : "bg-porcelain text-ink hover:bg-sun"
                }`}
              >
                {b.preferred && (
                  <span aria-label={t("preferredAria")} title={t("preferredTitle")}>
                    ★{" "}
                  </span>
                )}
                {b.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* ---- note ---- */}
      <div className="mt-[22px]">
        {/* Named, not "he" — the printer owner is a role anyone can hold. */}
        <Label htmlFor="note">{t("noteLabel", { owner })}</Label>
        <textarea
          id="note"
          rows={3}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={2000}
          placeholder={t("notePlaceholder")}
          className="w-full resize-y rounded-card border-[3px] border-ink bg-porcelain px-[15px] py-[12px] text-[16px] text-ink placeholder:text-ink-3"
        />
      </div>

      {/* ---- print settings (optional, FRR-103) ---- */}
      <div className="mt-[22px]">
        <Label htmlFor="printSettings">{t("settingsLabel")}</Label>
        <textarea
          id="printSettings"
          rows={3}
          value={printSettings}
          onChange={(e) => setPrintSettings(e.target.value)}
          maxLength={2000}
          placeholder={t("settingsPlaceholder")}
          className="w-full resize-y rounded-card border-[3px] border-ink bg-porcelain px-[15px] py-[12px] font-mono text-[15px] text-ink placeholder:text-ink-3"
        />
        <p className="m-0 mt-[6px] font-mono text-[11px] uppercase tracking-[0.04em] text-ink-3">
          {t("settingsHint", { owner })}
        </p>
      </div>

      {/* ---- actions ---- */}
      <div className="mt-[26.4px] flex flex-wrap items-center gap-[13.2px]">
        <Button type="submit" disabled={(!file && !again && !picked) || busy} className="px-[30px]">
          {busy
            ? again ? t("sending") : picked ? t("fetching") : t("sendingPercent", { percent: phase.percent })
            : again ? t("sendAgain", { owner }) : t("send", { owner })}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => router.push(again ? `/story/${again.id}` : "/board")}
        >
          {t("cancel")}
        </Button>
        {!file && !again && !picked && (
          <span className="font-mono text-[11.5px] uppercase tracking-[0.06em] text-ink-3">{t("pickFile")}</span>
        )}
      </div>
    </form>
  );
}
