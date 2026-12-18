/** Local only. Never inspect quotes, fetch URLs or treat a preview as verified evidence. */
export interface MapPreview {
  matchedText?: string | null;
  title?: string | null;
  description?: string | null;
}
export type MapPreviewReader = (raw: Uint8Array, text: string) => MapPreview | undefined;

const MAX_LINK = 4096;
const MAX_FIELDS = 12;
const MAX_FIELD = 240;
const GOOGLE = /^(?:(?:www|maps)\.)?google\.(?:com|ro|de|it|fr|es|co\.uk)$/;
const URLS = /(?:^|[\s(<["'“])((?:https?:\/\/)[^\s<>"”]+)/gi;
const COORDS = /^(-?\d{1,3}(?:\.\d{1,16})?),\s*(-?\d{1,3}(?:\.\d{1,16})?)$/;

export function shortMapUrl(url: URL): boolean {
  return (
    (url.hostname === "maps.app.goo.gl" && /^\/[\w-]{4,128}\/?$/.test(url.pathname)) ||
    (url.hostname === "goo.gl" && /^\/maps\/[\w-]{4,128}\/?$/.test(url.pathname))
  );
}

export function mapUrl(value: string): URL | null {
  if (value.length > MAX_LINK || !/^https?:\/\/[a-z0-9.-]+\//i.test(value) || /[\s\\]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port) return null;
  if (shortMapUrl(url)) return url;
  if (!GOOGLE.test(url.hostname)) return null;
  return /^\/maps(?:\/|$)/.test(url.pathname) || (url.hostname.startsWith("maps.") && url.pathname === "/")
    ? url
    : null;
}

function links(text: string): URL[] {
  const found: URL[] = [];
  if (!/google\.|goo\.gl/i.test(text)) return found;
  for (const match of text.slice(0, 65536).matchAll(URLS)) {
    if (match[1]!.length > MAX_LINK) continue;
    const url = mapUrl(match[1]!.replace(/[.,;:!?)\]'’]+$/, ""));
    if (url) found.push(url);
    if (found.length === 4) break;
  }
  return found;
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment.replace(/\+/g, " "));
  } catch {
    return "";
  }
}

function coordinates(value: string): string | null {
  const match = COORDS.exec(value.trim());
  if (!match || Math.abs(Number(match[1])) > 90 || Math.abs(Number(match[2])) > 180) return null;
  return match[1] + "," + match[2];
}

/** Bound untrusted labels and omit generic map boilerplate, control characters, URLs and tracking parameters. */
export function mapFields(fields: readonly (string | null | undefined)[]): string | null {
  const lines = new Set<string>();
  for (const field of fields) {
    if (!field) continue;
    const value = field
      .slice(0, 1024)
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim()
      .replace(/\s+[-·|–]\s+Google Maps$/i, "")
      .slice(0, MAX_FIELD)
      .trim();
    if (!value || /https?:\/\/|^Google Maps$|^Find local businesses, view maps/i.test(value)) continue;
    lines.add(value);
    if (lines.size === MAX_FIELDS) break;
  }
  return lines.size ? [...lines].join("\n") : null;
}

export function destination(url: URL): string[] {
  if (shortMapUrl(url)) return [];
  const fields: string[] = [];
  const params = url.searchParams;
  const path = url.pathname.split("/").map(decode);
  const add = (value: string | null) => {
    if (!value || /^place_id:/i.test(value)) return;
    if (COORDS.test(value)) {
      const pair = coordinates(value);
      if (pair) fields.push(pair);
    } else fields.push(value);
  };
  if (path[2] === "place" || path[2] === "search") add(path[3] ?? null);
  if (path[2] === "dir") {
    const stops = path.slice(3).filter((part) => part && !/^(?:@|data=)/.test(part));
    add(stops.at(-1) ?? null);
  }
  for (const key of ["destination", "daddr", "query", "q"]) add(params.get(key));
  const view = path.find((part) => part.startsWith("@"))?.slice(1);
  if (
    params.get("map_action") === "pano" ||
    params.has("cbll") ||
    params.get("layer") === "c" ||
    /,3a(?:,|$)/.test(view ?? "")
  ) {
    fields.push("Street View");
  }
  // Prefer the actual pin over the viewport centre (often well outside the place).
  const pin = /!3d(-?[\d.]+)!4d(-?[\d.]+)/.exec(path.join("/"));
  const point = [
    params.get("viewpoint"),
    params.get("cbll"),
    pin && pin[1] + "," + pin[2],
    view?.split(",").slice(0, 2).join(","),
    params.get("ll"),
    params.get("center"),
  ]
    .map((value) => value && coordinates(value))
    .find(Boolean);
  if (point) fields.push(point);
  return fields;
}

export function localMapText(
  text: string | null,
  raw?: Uint8Array | null,
  readPreview?: MapPreviewReader
): string | null {
  if (!text) return null;
  const urls = links(text);
  if (!urls.length) return null;
  const preview = raw && readPreview?.(raw, text);
  const matched = preview?.matchedText;
  const usePreview = matched
    ? urls.some((url) => url.href === mapUrl(matched)?.href)
    : urls.length === 1 && [...text.matchAll(/https?:\/\//gi)].length === 1;
  // Even an opaque short URL with no preview should surface in a search for Google Maps.
  const label = mapFields([
    ...(usePreview ? [preview?.title, preview?.description] : []),
    ...urls.flatMap(destination),
  ]);
  return label ? "Google Maps\n" + label : "Google Maps";
}
