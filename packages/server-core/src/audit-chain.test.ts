import { createSecretKey, randomBytes } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  InMemorySessionStore,
  canonicalJson,
  chainHead,
  dispatch,
  emptyHead,
  extendChain,
  openCheckpoint,
  openSession,
  signCheckpoint,
  verifyAuditChain,
  type Actor,
  type ChainedAuditRecord,
} from "./index";

const now = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const system: Actor = { kind: "system", id: "runner" };

/** Five records written through the store, the way the server writes them. */
async function chain(): Promise<ChainedAuditRecord[]> {
  const store = new InMemorySessionStore();
  await openSession(store, { sessionId: "s" }, { now, actor: owner });
  await dispatch(store, "s", { type: "session.ready" }, { now, actor: system });
  await dispatch(store, "s", { type: "session.pause" }, { now, actor: owner });
  await dispatch(store, "s", { type: "session.resume" }, { now, actor: owner });
  await dispatch(store, "s", { type: "session.resume" }, { now, actor: owner }); // refused, and recorded
  const entries = await store.listAuditChain("s");
  expect(entries).toHaveLength(5);
  return entries;
}

describe("the audit chain", () => {
  it("holds together, also after a trip through JSON", async () => {
    const entries = await chain();
    expect(verifyAuditChain("s", entries)).toEqual({ ok: true, head: chainHead("s", entries) });
    expect(verifyAuditChain("s", JSON.parse(JSON.stringify(entries))).ok).toBe(true);
    expect(verifyAuditChain("s", [])).toEqual({ ok: true, head: emptyHead("s") });
  });

  it("shows an edited record", async () => {
    const entries = await chain();
    entries[2]!.record.detail.to = "stopped";
    expect(verifyAuditChain("s", entries)).toEqual({ ok: false, reason: "edited", seq: 3 });
  });

  it("shows a field added next to the known ones", async () => {
    const entries = await chain();
    Object.assign(entries[1]!.record, { note: "added later" });
    expect(verifyAuditChain("s", entries)).toEqual({ ok: false, reason: "edited", seq: 2 });
  });

  it("shows a record whose own hash was worked out again", async () => {
    const entries = await chain();
    const before = chainHead("s", entries.slice(0, 2));
    const record = { ...entries[2]!.record, kind: "nothing.happened" };
    entries[2] = extendChain(before, [record])[0]!;
    expect(verifyAuditChain("s", entries)).toEqual({ ok: false, reason: "broken_link", seq: 4 });
  });

  it("shows a record taken out of the middle, even with the rest renumbered", async () => {
    const entries = await chain();
    entries.splice(1, 1);
    expect(verifyAuditChain("s", entries)).toEqual({ ok: false, reason: "out_of_order", seq: 2 });
    entries.forEach((entry, i) => (entry.record.detail.seq = i + 1));
    expect(verifyAuditChain("s", entries)).toEqual({ ok: false, reason: "broken_link", seq: 2 });
  });

  it("shows two records that changed places", async () => {
    const entries = await chain();
    [entries[1], entries[2]] = [entries[2]!, entries[1]!];
    expect(verifyAuditChain("s", entries)).toEqual({ ok: false, reason: "out_of_order", seq: 2 });
  });

  it("does not pass for another session's", async () => {
    expect(verifyAuditChain("other", await chain())).toEqual({ ok: false, reason: "wrong_session", seq: 1 });
  });
});

describe("a checkpoint kept elsewhere", () => {
  const key = createSecretKey(randomBytes(32));

  it("shows records cut off the end, which the chain alone cannot", async () => {
    const entries = await chain();
    const head = chainHead("s", entries);
    const cut = entries.slice(0, 3);
    expect(verifyAuditChain("s", cut).ok).toBe(true);
    expect(verifyAuditChain("s", cut, head)).toEqual({ ok: false, reason: "truncated", seq: 4 });
  });

  it("shows a chain written again from the start", async () => {
    const entries = await chain();
    const head = chainHead("s", entries);
    const records = entries.map((e) => ({ ...e.record, kind: "nothing.happened" }));
    const forged = extendChain(emptyHead("s"), records);
    expect(verifyAuditChain("s", forged).ok).toBe(true);
    expect(verifyAuditChain("s", forged, head)).toEqual({ ok: false, reason: "replaced", seq: 5 });
  });

  it("still fits after the chain has grown", async () => {
    const entries = await chain();
    expect(verifyAuditChain("s", entries, chainHead("s", entries.slice(0, 2))).ok).toBe(true);
    expect(verifyAuditChain("s", entries, emptyHead("s")).ok).toBe(true);
  });

  it("opens only as it was signed, with the key that signed it", async () => {
    const head = chainHead("s", await chain());
    const signed = signCheckpoint(head, now, key);
    expect(openCheckpoint(JSON.parse(JSON.stringify(signed)), key)).toEqual(head);
    expect(openCheckpoint({ ...signed, head: { ...head, seq: 1 } }, key)).toBeUndefined();
    expect(openCheckpoint(signed, createSecretKey(randomBytes(32)))).toBeUndefined();
    expect(openCheckpoint({ ...signed, mac: "" }, key)).toBeUndefined();
  });
});

describe("the spelling that is hashed", () => {
  it("ignores field order and missing fields, and nothing else", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: undefined } })).toBe('{"a":{"d":[1,2]},"b":1}');
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});
