import { AccountRegistry, ownerNumber, parseAccountId } from "./accounts.js";
import { readLinkedAccount, type LinkedAccount } from "./credentials.js";
import { ask, leftoverFix } from "./cli-prompt.js";
import { ACCOUNT_USAGE, MIGRATE_USAGE, accountPaths, paths, type Config } from "./config.js";
import { CONTROL_ROUTES, RELOAD_TIMEOUT_MS, askRunningServer, publishedControl } from "./control.js";
import { WazapError, asWazapError } from "./errors.js";
import { lockHolder } from "./lock.js";
import { say } from "./logger.js";
import { rollbackMigration } from "./migrate.js";
import { serviceHolding } from "./service.js";
import { brand, fix, info, maskNumber, ok, warn } from "./ui.js";

/** How long `account remove` waits for the running server to stop the account and delete it. */
const REMOVE_TIMEOUT_MS = 30_000;

export interface StatusAccountRow {
  id: string;
  name: string;
  enabled: boolean;
  default: boolean;
  account: LinkedAccount | null;
  /** The jid remembered at link time, so an unlinked row still says whose it was. */
  owner: string | null;
}

type AccountVerb = "list" | "add" | "remove" | "enable" | "disable" | "default";

function parseAccountVerb(verb: string | undefined): AccountVerb {
  switch (verb) {
    case "list":
    case "add":
    case "remove":
    case "enable":
    case "disable":
    case "default":
      return verb;
    default:
      throw new WazapError("INVALID_ID", `Unknown account command "${verb ?? ""}".`, ACCOUNT_USAGE);
  }
}

/** The number is masked: a status screenshot should not carry it. */
export function describeAccount(account: LinkedAccount): string {
  const number = maskNumber(account.number);
  return account.name ? `${account.name} (${number})` : number;
}

export function describeStatusAccount(row: StatusAccountRow): string {
  const flag = row.enabled ? "enabled" : "disabled";
  const who =
    row.account !== null
      ? describeAccount(row.account)
      : row.owner !== null
        ? `was ${maskNumber(ownerNumber(row.owner))}`
        : "not linked";
  return `${row.id}  ${flag}  ${who}`;
}

export function accountRows(config: Config): StatusAccountRow[] {
  const registry = AccountRegistry.load(config.dataDir);
  return registry.all().map((record) => {
    let linked: LinkedAccount | null;
    try {
      linked = readLinkedAccount(accountPaths(config.dataDir, record.id).authDir);
    } catch {
      linked = null;
    }
    return {
      id: record.id,
      name: record.name,
      enabled: record.enabled,
      default: record.id === registry.defaultId(),
      account: linked,
      owner: record.owner ?? null,
    };
  });
}

export async function runAccount(config: Config): Promise<void> {
  const [rawVerb, id] = config.args;
  const verb = parseAccountVerb(rawVerb);
  switch (verb) {
    case "list":
      if (id !== undefined)
        throw new WazapError("INVALID_ID", `Cannot run \`wazap account list ${id}\`.`, ACCOUNT_USAGE);
      listAccounts(config);
      return;
    case "add":
      if (id === undefined) throw new WazapError("INVALID_ID", "Missing account id.", ACCOUNT_USAGE);
      await addAccount(config, id);
      return;
    case "remove":
      if (id === undefined) throw new WazapError("INVALID_ID", "Missing account id.", ACCOUNT_USAGE);
      await removeAccount(config, id);
      return;
    case "enable":
      if (id === undefined) throw new WazapError("INVALID_ID", "Missing account id.", ACCOUNT_USAGE);
      await enableAccount(config, id, true);
      return;
    case "disable":
      if (id === undefined) throw new WazapError("INVALID_ID", "Missing account id.", ACCOUNT_USAGE);
      await enableAccount(config, id, false);
      return;
    case "default":
      if (id === undefined) throw new WazapError("INVALID_ID", "Missing account id.", ACCOUNT_USAGE);
      await defaultAccount(config, id);
      return;
    default: {
      const _exhaustive: never = verb;
      return _exhaustive;
    }
  }
}

function listAccounts(config: Config): void {
  for (const row of accountRows(config)) {
    say(`${describeStatusAccount(row)}${row.default ? "  (default)" : ""}`);
  }
}

/**
 * The registry changed on disk; a running server applies it now. Nothing here
 * changes the exit code: the change itself is saved either way, and a server
 * this line cannot reach (an older wazap) still needs the restart it names.
 */
async function applyToRunningServer(config: Config): Promise<void> {
  const p = paths(config.dataDir);
  try {
    const answer = await askRunningServer<{ kept?: unknown }>(
      p.controlFile,
      p.lockFile,
      CONTROL_ROUTES.reload,
      {},
      RELOAD_TIMEOUT_MS
    );
    if (answer.kind === "unreachable") {
      say(warn(`A server is running (pid ${answer.pid}); restart it for this to apply.`));
      return;
    }
    const kept = answer.kind === "answered" && Array.isArray(answer.body.kept) ? answer.body.kept : [];
    if (kept.length > 0) {
      say(warn(`The running server keeps serving ${kept.join(", ")}: it has no other enabled account.`));
    }
  } catch (err) {
    const failure = asWazapError(err);
    say(warn(`The running server did not apply it: ${failure.message}`));
    if (failure.fix) say(fix(failure.fix));
  }
}

async function addAccount(config: Config, id: string): Promise<void> {
  const registry = AccountRegistry.load(config.dataDir);
  if (config.json) {
    // For a program that makes sure an account exists: one JSON line on stdout, and an account already
    // there is an answer (created: false) rather than a failure it has to recognise by its wording.
    // A running server is told either way: an earlier add whose reload never reached it is picked up now.
    const slug = parseAccountId(id);
    const created = registry.get(slug) === undefined;
    const record = created ? registry.add(slug, config.accountName) : registry.get(slug)!;
    process.stdout.write(`${JSON.stringify({ account_id: record.id, created, enabled: record.enabled })}\n`);
    await applyToRunningServer(config);
    return;
  }
  const record = registry.add(id, config.accountName);
  say(ok(`Account "${record.id}" added.`));
  await applyToRunningServer(config);
}

async function removeAccount(config: Config, id: string): Promise<void> {
  const registry = AccountRegistry.load(config.dataDir);
  if (registry.get(id) === undefined) {
    throw new WazapError("INVALID_ID", `No account "${id}".`, "Run `wazap account list`");
  }
  // Removing an account under a live hub would orphan its socket. A running
  // server that answers stops the account and deletes it itself; one that does
  // not (an older wazap) has to be stopped by hand, so the fix names whichever
  // holder it is.
  const p = paths(config.dataDir);
  const running = lockHolder(p.lockFile);
  if (running !== null && publishedControl(p.controlFile, running) === null) throw holderRefusal(config, running);
  if (!config.assumeYes) {
    if (process.stdin.isTTY !== true) {
      throw new WazapError("INVALID_ID", `Refusing to delete account "${id}" without --yes.`, "Re-run with --yes");
    }
    const answer = await ask(`${brand("?")} Delete account "${id}" and its local data? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) {
      say(info("Cancelled."));
      return;
    }
  }
  if (running !== null) {
    const answer = await askRunningServer(
      p.controlFile,
      p.lockFile,
      CONTROL_ROUTES.remove,
      { account_id: id },
      REMOVE_TIMEOUT_MS
    );
    if (answer.kind === "answered") {
      say(ok(`Account "${id}" removed.`));
      return;
    }
    if (answer.kind === "unreachable") throw holderRefusal(config, answer.pid ?? running);
  }
  registry.remove(id);
  say(ok(`Account "${id}" removed.`));
}

function holderRefusal(config: Config, pid: number): WazapError {
  return new WazapError(
    "INVALID_ID",
    `wazap is running (pid ${pid}).`,
    leftoverFix(pid, serviceHolding(config.dataDir, pid) !== null)
  );
}

async function enableAccount(config: Config, id: string, enabled: boolean): Promise<void> {
  const registry = AccountRegistry.load(config.dataDir);
  if (enabled) registry.enable(id);
  else registry.disable(id);
  say(ok(`Account "${id}" ${enabled ? "enabled" : "disabled"}.`));
  await applyToRunningServer(config);
}

async function defaultAccount(config: Config, id: string): Promise<void> {
  AccountRegistry.load(config.dataDir).setDefault(id);
  say(ok(`Default account: "${id}".`));
  await applyToRunningServer(config);
}

export function runMigrate(config: Config): void {
  const [verb] = config.args;
  if (verb !== "rollback") {
    throw new WazapError("INVALID_ID", `Cannot run \`wazap migrate ${config.args.join(" ")}\`.`, MIGRATE_USAGE);
  }
  rollbackMigration(config.dataDir);
  say(ok("Rolled back the data-dir layout."));
}
