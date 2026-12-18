/** Standalone, explicit network command. No imports from account or MCP modules. */
import { pathToFileURL } from "node:url";
import { mapFields, mapUrl, shortMapUrl, destination } from "./map-links.js";

/** Only send the short token to Google. Never follow the response or consume a page. */
export async function resolveMapLink(value: string, request = fetch): Promise<string> {
  const url = mapUrl(value);
  if (!url || url.protocol !== "https:" || !shortMapUrl(url))
    throw new Error("Expected one HTTPS Google Maps short link.");
  url.search = "";
  url.hash = "";
  let response;
  try {
    response = await request(url, {
      method: "HEAD",
      redirect: "manual",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error("Could not reach the Google Maps short-link service.");
  }
  const redirect = response.headers.get("location");
  const target = redirect && mapUrl(redirect);
  if (
    ![301, 302, 303, 307, 308].includes(response.status) ||
    !target ||
    target.protocol !== "https:" ||
    shortMapUrl(target)
  ) {
    throw new Error("No direct HTTPS Google Maps destination returned.");
  }
  const labels = mapFields(destination(target));
  if (!labels || labels === "Street View") throw new Error("No readable place or coordinates in the destination.");
  return labels;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4 || process.argv[2] !== "--resolve") {
    process.stderr.write("Usage: node dist/map-link.js --resolve '<short HTTPS Google Maps URL>'\n");
    process.exitCode = 2;
  } else {
    try {
      const labels = await resolveMapLink(process.argv[3]);
      process.stdout.write(JSON.stringify({ source: "Google Maps redirect", labels: labels.split("\n") }) + "\n");
    } catch (error) {
      process.stderr.write((error instanceof Error ? error.message : "Map lookup failed.") + "\n");
      process.exitCode = 1;
    }
  }
}
