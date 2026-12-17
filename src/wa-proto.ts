/**
 * Lightweight Baileys protobuf and receipt helpers shared by the live runtime
 * without pulling in the legacy in-memory `Store` class (`src/store.ts`).
 */
import { proto, type Chat as BaileysChat } from "baileys";
import { protoNumber } from "./messages.js";

/** How far one of the account's own messages got, as WhatsApp confirmed it. */
export interface Receipt {
  /** proto.WebMessageInfo.Status: 0 error, 1 pending, 2 sent, 3 delivered, 4 read, 5 played. */
  status?: number;
  /** In a group, per participant jid: when it reached them. */
  users?: Record<string, UserMoments>;
}

/** When a message was delivered to, read and played by one person, epoch ms. */
export interface UserMoments {
  delivered?: number;
  read?: number;
  played?: number;
}

const STATUS = proto.WebMessageInfo.Status;

/**
 * A status only climbs. ERROR is the one out of order: it can only follow a
 * send still pending, so it outranks that and nothing WhatsApp confirmed.
 */
function statusRank(status: number): number {
  return status === STATUS.ERROR ? STATUS.PENDING + 0.5 : status;
}

export function raiseStatus(receipt: Receipt, status: number): void {
  if (receipt.status === undefined || statusRank(status) > statusRank(receipt.status)) receipt.status = status;
}

/** Each moment keeps its latest; the message's status climbs to the furthest any one person got. */
export function raiseUser(receipt: Receipt, user: string, moments: UserMoments): void {
  const users = (receipt.users ??= {});
  const standing = (users[user] ??= {});
  for (const field of ["delivered", "read", "played"] as const) {
    const at = moments[field];
    if (at !== undefined && at > (standing[field] ?? 0)) standing[field] = at;
  }
  if (standing.read !== undefined || standing.played !== undefined) raiseStatus(receipt, STATUS.READ);
  else if (standing.delivered !== undefined) raiseStatus(receipt, STATUS.DELIVERY_ACK);
}

/** A receipt's timestamps, which WhatsApp sends in seconds, as epoch ms. */
export function momentsOf(receipt: proto.IUserReceipt): UserMoments {
  const ms = (value: typeof receipt.readTimestamp): number | undefined => {
    const seconds = protoNumber(value);
    return seconds ? seconds * 1000 : undefined;
  };
  const moments: UserMoments = {};
  const delivered = ms(receipt.receiptTimestamp);
  const read = ms(receipt.readTimestamp);
  const played = ms(receipt.playedTimestamp);
  if (delivered !== undefined) moments.delivered = delivered;
  if (read !== undefined) moments.read = read;
  if (played !== undefined) moments.played = played;
  return moments;
}

/** History-sync chat rows can embed the latest full message. Keep one payload store, not a hidden second copy. */
export function chatMetadata(chat: BaileysChat): BaileysChat {
  const metadata = { ...chat };
  delete metadata.messages;
  return metadata;
}

/** decodeChat over the stored bytes themselves, without the base64 round trip. */
export function decodeChatBytes(bytes: Uint8Array): BaileysChat | null {
  try {
    return proto.Conversation.decode(bytes) as unknown as BaileysChat;
  } catch {
    return null;
  }
}
