import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AuthenticationCreds } from "baileys";
import { AccountDb, StorageError } from "./db/index.js";
import { RESET_FIX, WazapError } from "./errors.js";
import { logError } from "./logger.js";

export interface LinkedAccount {
  /** Canonical `<digits>@s.whatsapp.net`. */
  id: string;
  name: string;
  number: string;
}

export const CREDS_FILE = "creds.json";

/**
 * A key id becomes a filename. `/` and `:` keep their historic escapes, and
 * `+` and `=` stay as they are — base64 app-state key ids carry them, and the
 * files already on disk hold those names. Every other byte outside a plain
 * name — `\` included, a separator on Windows — folds to `_`, so an id read
 * off the wire can never walk out of `dir`.
 */
export function fileFor(dir: string, name: string): string {
  return join(dir, name.replace(/\//g, "__").replace(/:/g, "-").replace(/[^A-Za-z0-9._@+=-]/g, "_"));
}

/**
 * The stored credentials could not be read for a reason that may pass (EMFILE, EIO, EACCES, a disk
 * not there yet after a wake). Not "nothing is linked": reading it that way would start a fresh
 * session whose first save writes over the real one. The caller retries instead.
 */
export class CredentialsReadError extends WazapError {
  declare readonly fix: string;
  constructor(readonly errno: string) {
    super(
      "SERVICE_ERROR",
      errno === "ENOENT" ? "The stored credentials file is missing." : `The stored credentials could not be read (${errno}).`,
      errno === "ENOENT" ? CREDENTIALS_MISSING_FIX : CREDENTIALS_READ_FIX
    );
    this.name = "CredentialsReadError";
  }
}

/** A running session's credentials gone from under it: usually a disk not mounted yet, sometimes gone for good. */
export const CREDENTIALS_MISSING_FIX =
  "wazap retries until the file is back (a data disk not mounted yet); if it is gone for good, run `wazap logout`, then link again";

/** What to do about credentials the file system would not read: never a logout, which deletes them. */
export const CREDENTIALS_READ_FIX =
  "check that the user wazap runs as owns the account's auth folder and can read it, then retry; do not log out";

/** Only a file that is not there means nothing is linked; any other failure to read it is thrown. */
export function missingOrThrow(err: unknown): null {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return null;
  throw new CredentialsReadError(typeof code === "string" ? code : "unknown error");
}

/** The linked account, or null when no account is linked. Throws SESSION_CORRUPT, or CredentialsReadError. */
export function readLinkedAccount(dir: string): LinkedAccount | null {
  let text: string;
  try {
    text = readFileSync(fileFor(dir, CREDS_FILE), "utf8");
  } catch (err) {
    return missingOrThrow(err);
  }
  let creds: Partial<AuthenticationCreds>;
  try {
    creds = JSON.parse(text) as Partial<AuthenticationCreds>;
  } catch {
    throw new WazapError("SESSION_CORRUPT", `Stored credentials in ${dir} are unreadable.`, RESET_FIX);
  }
  if (!creds || typeof creds !== "object") {
    throw new WazapError("SESSION_CORRUPT", `Stored credentials in ${dir} are unreadable.`, RESET_FIX);
  }
  // Baileys itself treats an account with `me` as linked (socket.js: `if (!creds.me)`
  // pairs a device, else logs in). `registered` is only ever set by the
  // pairing-code flow, so a QR-linked session would look unlinked forever.
  if (!creds.me?.id) return null;
  const number = creds.me.id.split(":")[0]!.split("@")[0]!;
  return { id: `${number}@s.whatsapp.net`, name: creds.me.name || "", number };
}

/**
 * Whether these credentials finished a pairing: WhatsApp's signed device identity (`account`) is
 * only written on pair-success. Asking for a code already writes `me`, so `me` alone says nothing.
 * False when there is no file or it cannot be read.
 */
export function pairingCompleted(dir: string): boolean {
  try {
    const creds = JSON.parse(readFileSync(fileFor(dir, CREDS_FILE), "utf8")) as Partial<AuthenticationCreds> | null;
    return creds != null && typeof creds === "object" && creds.account != null;
  } catch {
    return false;
  }
}

export function clearAuth(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * What a logout deletes: the credentials. The account database stays for the
 * same number to link again, and an earlier wazap's `store.json` is a legacy
 * file now, imported once and then moved aside on its own schedule.
 *
 * Given the account folder, the database is first tied to the number the
 * credentials name, created when the account never started on this version:
 * a different number linking later then sets it aside and marks the fresh one
 * `skipped`, instead of importing the earlier number's legacy files into its
 * own history. A database that already names another number keeps it. Not for
 * a service holding the database open: it claimed it at start.
 */
export function clearSession(p: { authDir: string; root?: string }): void {
  if (p.root !== undefined) bindAccountDatabase(p.root, p.authDir);
  clearAuth(p.authDir);
}

function bindAccountDatabase(root: string, authDir: string): void {
  let owner: string | null;
  try {
    owner = readLinkedAccount(authDir)?.id ?? null;
  } catch {
    return;
  }
  if (owner === null) return;
  let db: AccountDb | null = null;
  try {
    db = AccountDb.open(join(root, "wazap.sqlite"), { now: () => Date.now() });
    db.bindOwner(owner);
  } catch (err) {
    if (!(err instanceof StorageError) || err.code !== "OWNER_MISMATCH") logError("bind the account database to its number", err);
  } finally {
    db?.close();
  }
}
