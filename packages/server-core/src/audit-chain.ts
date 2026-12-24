import { createHmac, timingSafeEqual, type KeyObject } from "node:crypto";
import { z } from "zod";
import { AuditRecord, IsoTimestamp, SessionId } from "@particle/contracts";
import { Sha256, canonicalJson, digestOf } from "./digest";

/** An audit record tied to the one before it. */
export const ChainedAuditRecord = z.object({ record: AuditRecord, prevHash: Sha256, hash: Sha256 }).strict();
export type ChainedAuditRecord = z.infer<typeof ChainedAuditRecord>;

/** Where a chain ends: how many records it holds and the hash of the last one. */
export const AuditHead = z.object({ sessionId: SessionId, seq: z.number().int().nonnegative(), hash: Sha256 }).strict();
export type AuditHead = z.infer<typeof AuditHead>;

export function emptyHead(sessionId: string): AuditHead {
  return { sessionId, seq: 0, hash: digestOf("doom.audit.genesis.v1", { sessionId }) };
}

function hashRecord(prevHash: string, record: AuditRecord): string {
  return digestOf("doom.audit.record.v1", { prevHash, record });
}

export function chainHead(sessionId: string, entries: readonly ChainedAuditRecord[]): AuditHead {
  const last = entries.at(-1);
  return last ? { sessionId, seq: entries.length, hash: last.hash } : emptyHead(sessionId);
}

export function extendChain(head: AuditHead, records: readonly AuditRecord[]): ChainedAuditRecord[] {
  let prevHash = head.hash;
  return records.map((record) => {
    const entry = { record, prevHash, hash: hashRecord(prevHash, record) };
    prevHash = entry.hash;
    return entry;
  });
}

export type ChainFault = "malformed" | "wrong_session" | "out_of_order" | "broken_link" | "edited" | "truncated" | "replaced";
export type ChainCheck = { ok: true; head: AuditHead } | { ok: false; reason: ChainFault; seq: number };

/**
 * Walk a chain from the start. An edit, a removal from the middle and a swap show up in the chain
 * itself. Records cut off the end, and a chain written again from scratch, show up only against
 * `anchor`, a head that was kept somewhere the person editing the chain cannot reach.
 */
export function verifyAuditChain(
  sessionId: string,
  entries: readonly ChainedAuditRecord[],
  anchor?: AuditHead,
): ChainCheck {
  let prevHash = emptyHead(sessionId).hash;
  for (const [i, entry] of entries.entries()) {
    const seq = i + 1;
    const bad = (reason: ChainFault): ChainCheck => ({ ok: false, reason, seq });
    if (!ChainedAuditRecord.safeParse(entry).success) return bad("malformed");
    if (entry.record.sessionId !== sessionId) return bad("wrong_session");
    if (entry.record.detail.seq !== seq) return bad("out_of_order");
    if (entry.prevHash !== prevHash) return bad("broken_link");
    // hashed as stored, so a field the schema does not know counts as an edit
    if (entry.hash !== hashRecord(prevHash, entry.record)) return bad("edited");
    prevHash = entry.hash;
  }
  if (anchor) {
    if (anchor.sessionId !== sessionId) return { ok: false, reason: "wrong_session", seq: anchor.seq };
    if (anchor.seq > entries.length) return { ok: false, reason: "truncated", seq: entries.length + 1 };
    const held = chainHead(sessionId, entries.slice(0, anchor.seq));
    if (held.hash !== anchor.hash) return { ok: false, reason: "replaced", seq: anchor.seq };
  }
  return { ok: true, head: chainHead(sessionId, entries) };
}

/** A head signed with a key the database does not hold, to be kept outside the database. */
export const AuditCheckpoint = z.object({ head: AuditHead, at: IsoTimestamp, mac: Sha256 }).strict();
export type AuditCheckpoint = z.infer<typeof AuditCheckpoint>;

function macOf(head: AuditHead, at: string, key: KeyObject): Buffer {
  return createHmac("sha256", key).update(`doom.audit.checkpoint.v1\n${canonicalJson({ head, at })}`).digest();
}

export function signCheckpoint(head: AuditHead, at: string, key: KeyObject): AuditCheckpoint {
  return { head, at, mac: macOf(head, at, key).toString("hex") };
}

/** The head inside a checkpoint, or nothing when this key did not sign it. */
export function openCheckpoint(checkpoint: unknown, key: KeyObject): AuditHead | undefined {
  const parsed = AuditCheckpoint.safeParse(checkpoint);
  if (!parsed.success) return undefined;
  const { head, at, mac } = parsed.data;
  return timingSafeEqual(Buffer.from(mac, "hex"), macOf(head, at, key)) ? head : undefined;
}
