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

describe("another change that arrives while somebody types", () => {
  it("does not make the runtime forget the one it held", async () => {
    let ahead = 0;
    const at = () => new Date(Date.now() + ahead).toISOString();
    const rt = new SessionRuntime(at);
    const send = (id: string, source: string, type: string, severity: string, payload: Record<string, unknown> = {}) =>
      rt.ingest({ id, sessionId: "f", timestamp: at(), source, type, severity, payload });
    await send("e1", "development", "development.server_error", "critical");
    await send("f1", "user", "user.focus_changed", "debug", { componentId: "incident-logs", typing: true });
    await send("e2", "development", "development.server_recovered", "info");
    ahead = 60_000;
    const { result } = await send("v1", "user", "user.visibility", "debug", { visible: true, awaySeconds: 120 });
    expect(result.morph.applied).toBe(true);
    ahead = 120_000;
    await send("f2", "user", "user.focus_changed", "debug", { typing: false });
    await vi.waitFor(() => expect(JSON.stringify(rt.getUI("f"))).not.toContain("Runtime incident"), { timeout: 3_000 });
  });
});

describe("a body that was not let to change", () => {
  const at = () => new Date().toISOString();
  const setup = () => {
    const rt = new SessionRuntime(at);
    const send = (id: string, type: string, severity: string, payload: Record<string, unknown> = {}) =>
      rt.ingest({ id, sessionId: "f", timestamp: at(), source: type.startsWith("user.") ? "user" : "development", type, severity, payload });
    return { rt, send, body: () => JSON.stringify(rt.getUI("f")) };
  };

  it("catches up when the autonomy level goes back up, with a problem that is over", async () => {
    const { rt, send, body } = setup();
    await send("e1", "development.server_error", "critical");
    rt.setAutonomy(1);
    await send("e2", "development.server_recovered", "info");
    expect(body()).toContain("Runtime incident");
    rt.setAutonomy(2);
    await vi.waitFor(() => expect(body()).not.toContain("Runtime incident"), { timeout: 3_000 });
  });

  it("and with one that began in the meantime", async () => {
    const { rt, send, body } = setup();
    rt.setAutonomy(0);
    await send("e1", "development.server_error", "critical");
    expect(body()).not.toContain("Runtime incident");
    rt.setAutonomy(2);
    await vi.waitFor(() => expect(body()).toContain("Runtime incident"), { timeout: 3_000 });
  });
});
