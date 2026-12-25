import { describe, it, expect } from "vitest";
import { createRuntimeCore } from "./factory";
import { replay } from "./replay";
import { findById } from "@particle/ui-protocol";
import type { MatterEvent } from "@particle/contracts";

/**
 * A server hears where somebody is typing as an event like any other, folds it into the belief,
 * and has nobody to pass it to the guard by hand. The guard has to read the belief, or the one
 * promise it makes to a person who is typing holds only in the browser.
 */
function makeClock() {
  let n = 0;
  return { iso: () => `2026-12-25T00:00:${String(n % 60).padStart(2, "0")}Z`, ms: () => (++n) * 10_000 };
}
const ev = (id: string, type: string, severity: MatterEvent["severity"], payload: MatterEvent["payload"] = {}): MatterEvent => ({
  id, sessionId: "s", timestamp: "2026-12-25T00:00:00Z", source: type.startsWith("user.") ? "user" : "development", type, severity, payload,
});
const typingIn = (id: string, componentId: string) => ev(id, "user.focus_changed", "debug", { componentId, typing: true });
const incident = (core: ReturnType<typeof createRuntimeCore>) => findById(core.getBlueprint("s").root, "incident");

describe("the guard reads the attention the belief holds", () => {
  it("keeps the panel somebody is typing in when only an event said so", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.server_error", "critical"));
    await core.ingest(typingIn("f1", "incident-logs"));

    const rec = await core.ingest(ev("e2", "development.server_recovered", "info"));
    expect(rec.morph.guardReasonCodes).toContain("protects_focus");
    expect(incident(core)).toBeDefined();
  });

  it("takes the panel down on the next tick after the typing, though the problem is long over", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.server_error", "critical"));
    await core.ingest(typingIn("f1", "incident-logs"));
    await core.ingest(ev("e2", "development.server_recovered", "info"));
    await core.ingest(ev("f2", "user.focus_changed", "debug", { typing: false }));
    expect(incident(core)).toBeDefined();

    await core.ingest(ev("r1", "runtime.reconcile", "debug"));
    expect(incident(core)).toBeUndefined();
    // and only once: with nothing held, a tick is nothing to think about
    expect((await core.ingest(ev("r2", "runtime.reconcile", "debug"))).deliberated).toBe(false);
  });

  it("lets the panel go once the typing has stopped", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.server_error", "critical"));
    await core.ingest(typingIn("f1", "incident-logs"));
    await core.ingest(ev("f2", "user.focus_changed", "debug", { typing: false }));

    await core.ingest(ev("e2", "development.server_recovered", "info"));
    expect(incident(core)).toBeUndefined();
  });

  it("still takes the word of a host that passes the attention itself", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.server_error", "critical"));
    await core.ingest(typingIn("f1", "incident-logs"));

    await core.ingest(ev("e2", "development.server_recovered", "info"), { typing: false });
    expect(incident(core)).toBeUndefined();
  });

  it("holds the same change when the log is replayed", async () => {
    const log = [ev("e1", "development.server_error", "critical"), typingIn("f1", "incident-logs"), ev("e2", "development.server_recovered", "info")]
      .map((e, i) => ({ ...e, timestamp: `2026-12-25T00:0${i}:00Z` }));
    const r = await replay(log);
    expect(r.steps[2]?.morph.guardReasonCodes).toContain("protects_focus");
  });
});
