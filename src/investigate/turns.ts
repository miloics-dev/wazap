import { foldText } from "../db/fold.js";
import type { Evidence } from "./evidence.js";

export function sender(item: Pick<Evidence, "from_me">) {
  return item.from_me === true ? "self" : item.from_me === false ? "other" : "unknown";
}

const unquoted = (query: string) =>
  foldText(query.replace(/„[^”"]*[”"]|“[^”]*”|"[^"]*"|«[^»]*»/gu, " "))
    .replace(/[-‐‑’']/gu, " ")
    .replace(/\s+/gu, " ");

export function asksForReply(query: string) {
  return /\b(?:raspun\w*|replica|ce (?:mi a|i am|a|am) (?:mai )?(?:spus|zis|scris)|cum (?:a|am) reactionat|reply|replied|respond\w*|answer\w*|what did .+ say)\b/u.test(
    unquoted(query)
  );
}

// A cue is a warning about the premise of the question. Never use it to
// identify a contact, discard a citation or infer a missing source flag.
export function checkAuthors(query: string, timeline: Evidence[]) {
  const parts = unquoted(query).split(/\b(?:sau|versus|or)\b/u);
  return timeline.map((item) => {
    const role = sender(item);
    const base: Evidence & { sender: ReturnType<typeof sender>; author_check?: "possible_mismatch" } = {
      ...item,
      sender: role,
    };
    if (role === "unknown" || item.anchor_id || item.chat_kind || !item.text) return base;
    let q = parts[0];
    if (parts.length > 1) {
      const label: string[] = foldText(item.chat_name ?? "").match(/\p{L}{3,}/gu) ?? [];
      const matches = parts.filter((p) => p.match(/\p{L}{3,}/gu)?.some((w) => label.includes(w)));
      if (matches.length !== 1) return base;
      q = matches[0];
    }
    const mine =
      /\b(?:(?:i |le )?am (?:mai )?(?:scris|trimis|zis|spus|propus|cerut|recomandat|intrebat|raspuns)|mesajul (?:meu|pentru|catre)|ii (?:ziceam|scriam|spuneam)|i (?:wrote|sent|said|told|asked)|did i (?:write|send|say|ask))\b/u;
    const theirs =
      /\b(?:mi (?:a|au) (?:mai )?(?:scris|trimis|zis|spus|propus|cerut|recomandat|raspuns)|m a (?:intrebat|rugat)|imi (?:zicea|scria|spunea)|mesajul (?:de la|primit)|am primit (?:mesajul|raspunsul)|(?:wrote|sent|told|asked) me)\b/u;
    const personal = /\b(?:credeam|eram|plecam|terminam|estimam|asteptam|sustineam|spuneam|ziceam|scriam)\b/u;
    // In a reply question the opening clause is about the answer. Only
    // use an explicit subordinate cue for the question that preceded it.
    if (asksForReply(q) && item.text.includes("?")) {
      const clause = q.split(/\b(?:cand|dupa ce|when|after)\b/u);
      if (clause.length !== 2) return base;
      q = clause[1];
    }
    // The subject of a reported statement can differ from its sender.
    const head = q.split(/\b(?:ca|that)\b/u)[0];
    if (mine.test(head) || theirs.test(head)) q = head;
    const own = mine.test(q) || (!theirs.test(q) && personal.test(q) && !/\b(?:spunea|zicea|scria|intreba)\b/u.test(q));
    const incoming = theirs.test(q);
    if (own === incoming || own === item.from_me) return base;
    return { ...base, author_check: "possible_mismatch" as const };
  });
}
