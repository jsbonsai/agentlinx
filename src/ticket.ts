/**
 * Join tickets: the single token `agentlinx up` prints and `agentlinx join` consumes.
 */

const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const TICKET_PREFIX = "alx1.";

export interface JoinTicket {
  endpoint: string;
  fingerprint: string;
  code: string;
  room: string;
}

/**
 * Everything `join` needs, as one token. A ticket is exactly as sensitive as the invite code it
 * carries (single use, five minutes), and like that code it travels in the environment, never in
 * argv. The fingerprint inside is what makes it safe to paste: the joiner pins that key before it
 * sends the code, so a ticket replayed against another host proves nothing to it.
 */
export function encodeJoinTicket(t: JoinTicket): string {
  const body = JSON.stringify({ e: t.endpoint, f: t.fingerprint.replace(/[:-]/g, "").toUpperCase(), c: t.code, r: t.room });
  return TICKET_PREFIX + Buffer.from(body, "utf8").toString("base64url");
}

/** Null on anything that is not a well-formed ticket; every field is re-validated by `join`. */
export function decodeJoinTicket(raw: string): JoinTicket | null {
  const text = raw.trim();
  if (!text.startsWith(TICKET_PREFIX) || text.length > 2048) return null;
  try {
    const doc: unknown = JSON.parse(Buffer.from(text.slice(TICKET_PREFIX.length), "base64url").toString("utf8"));
    if (typeof doc !== "object" || doc === null) return null;
    const { e, f, c, r } = doc as Record<string, unknown>;
    if (typeof e !== "string" || typeof f !== "string" || typeof c !== "string" || typeof r !== "string") return null;
    if (!/^[0-9A-F]{64}$/.test(f) || !/^[0-9a-f]{16,128}$/.test(c) || !SAFE_NAME.test(r)) return null;
    if (!/^[\x21-\x7E]{3,255}$/.test(e)) return null;
    return { endpoint: e, fingerprint: f.match(/../g)!.join(":"), code: c, room: r };
  } catch {
    return null;
  }
}

