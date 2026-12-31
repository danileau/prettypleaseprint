/**
 * A model's name, on its way in and on its way out.
 *
 * Both trips put the name in a header, and headers are pickier than a disk.
 * No `server-only` here: the upload form uses the first, a route the second.
 */

/**
 * The name a file is uploaded under.
 *
 * It travels in a header of the multipart body, where the OWASP Core Rule Set
 * refuses an apostrophe, a quote, a semicolon or an equals sign (rule 920120,
 * on at its default level) and a colon (922130). Behind such a firewall
 * "Boîte d'atelier.3mf" answers 403 and never reaches this app.
 *
 * So those five are swapped for a near neighbour. The rest, accents included,
 * is left alone, and the server still cleans what it is given (`safeFilename`).
 */
export function uploadName(name: string): string {
  return name.replace(/'/g, "\u2019").replace(/"/g, "").replace(/;/g, ",").replace(/[=:]/g, "-");
}

/**
 * The `Content-Disposition` a model is downloaded with.
 *
 * A header value stops at U+00FF, and `new Response` throws past it: a curly
 * apostrophe, "œ", an emoji, or an accent the way macOS spells it (a letter,
 * then a combining mark) turned the download into a 500. So the real name goes
 * in `filename*` (RFC 6266), which every current browser prefers, and
 * `filename` carries a plain ASCII one for whatever reads only that — the
 * slicer helper does. A plain name needs no second spelling and gets none.
 */
export function attachmentDisposition(name: string): string {
  // The 120-character cut in `safeFilename` can leave half an emoji, which
  // encodeURIComponent refuses.
  const whole = name.replace(/\p{Surrogate}/gu, "_");
  const plain = whole
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/["\\]/g, "")
    .replace(/[^\x20-\x7e]/gu, "_");
  if (plain === whole) return `attachment; filename="${plain}"`;

  const encoded = encodeURIComponent(whole.normalize("NFC")).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}
