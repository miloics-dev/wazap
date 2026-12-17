import { once } from "node:events";
import { createInterface } from "node:readline/promises";
import { paths, type Config } from "./config.js";
import { lockHolder } from "./lock.js";
import { say } from "./logger.js";
import { stripPasted } from "./transcribe/settings.js";
import { warn } from "./ui.js";

/**
 * The one line that names the leftover pid, so greet, login and logout cannot
 * drift. `kill` on a service-held pid just gets it restarted by the supervisor,
 * so that case names the service verb instead.
 */
export function leftoverFix(pid: number, heldByService = false): string {
  return heldByService ? "stop it first: `wazap service stop`" : `stop it first: kill ${pid}`;
}

/** A setting the running server reads only at start asks for a restart, on the spot. */
export function warnIfServerRunning(config: Config): void {
  const running = lockHolder(paths(config.dataDir).lockFile);
  if (running !== null) say(warn(`A server is running (pid ${running}); restart it for this to apply.`));
}

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * A secret typed at the prompt, echoed nowhere: not as characters, not as stars.
 * readline is given no output stream at all, which is the only mute that holds
 * on current Node — overriding `_writeToOutput` no longer reaches the interface's
 * own writer. `terminal` still follows the real stdin, so a TTY goes into raw
 * mode (the kernel stops echoing too) and a pipe reads one line for a script.
 */
export async function askSecret(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: undefined, terminal: process.stdin.isTTY === true });
  process.stderr.write(question);
  try {
    // End of input answers nothing rather than hanging the command, and the
    // caller refuses an empty secret.
    const answered = rl.question("").catch(() => "");
    return stripPasted(await Promise.race([answered, once(rl, "close").then(() => "")]));
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}
