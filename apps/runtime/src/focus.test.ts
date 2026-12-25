import { describe, it, expect, vi } from "vitest";
import { SessionRuntime } from "./runtime";

/** The server passes no attention of its own, so what a sensor reported is all the guard has. */
describe("typing reported to the server", () => {
  it("keeps the panel being typed in when the problem behind it is over", async () => {
    const rt = new SessionRuntime(() => new Date().toISOString());
    const send = (id: string, source: string, type: string, severity: string, payload: Record<string, unknown> = {}) =>
      rt.ingest({ id, sessionId: "f", timestamp: new Date().toISOString(), source, type, severity, payload });

    await send("e1", "development", "development.server_error", "critical");
    await send("f1", "user", "user.focus_changed", "debug", { componentId: "incident-logs", typing: true });
    const { result } = await send("e2", "development", "development.server_recovered", "info");

    expect(result.morph.guardReasonCodes).toContain("protects_focus");
    expect(JSON.stringify(rt.getUI("f"))).toContain("Runtime incident");

    // and the change that was held for it comes once the cursor has left
    await send("f2", "user", "user.focus_changed", "debug", { typing: false });
    await vi.waitFor(() => expect(JSON.stringify(rt.getUI("f"))).not.toContain("Runtime incident"), { timeout: 3_000 });
  });
});
