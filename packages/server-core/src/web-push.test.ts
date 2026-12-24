import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PushEndpoint,
  WebPush,
  createNoticeHub,
  vapidKey,
  withPush,
  type Notice,
  type PushSubscriptionRecord,
  type WebPushDeps,
} from "./index";

// no push service is called here; `send` stands in for one

const now = "2026-12-25T00:00:00.000Z";
const FCM = "https://fcm.googleapis.com/fcm/send/abc";
const APPLE = "https://web.push.apple.com/xyz";
const NEEDED: Notice = { kind: "approval_needed", sessionId: "secret-session" };

function setup(more: Partial<WebPushDeps> = {}) {
  const held = new Map<string, PushSubscriptionRecord>();
  const sent: { endpoint: string; headers: Record<string, string> }[] = [];
  const said: string[] = [];
  const key = vapidKey("22".repeat(32));
  const push = new WebPush({
    store: { put: async (id, record) => void held.set(id, record), list: async () => [...held.values()], delete: async (id) => held.delete(id) },
    key,
    contact: "mailto:ops@example.com",
    isWithdrawn: async () => false,
    clock: () => now,
    say: (line) => void said.push(line),
    send: async (endpoint, headers) => (sent.push({ endpoint, headers }), 201),
    gatherMs: 5,
    ...more,
  });
  /** long enough for what was gathered to be sent */
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    await push.close();
  };
  return { push, held, sent, said, key, settle };
}

describe("web push", () => {
  it("goes to the known push services only", () => {
    for (const good of [FCM, APPLE, "https://updates.push.services.mozilla.com/wpush/v2/a", "https://wns2-par02p.notify.windows.com/w/?token=a"]) {
      expect(PushEndpoint.safeParse(good).success, good).toBe(true);
    }
    for (const bad of [
      "http://fcm.googleapis.com/a", "https://fcm.googleapis.com:8443/a", "https://u:p@fcm.googleapis.com/a", "https://127.0.0.1/a",
      "https://fcm.googleapis.com.evil.example/a", "https://evilpush.apple.com/a", "https://169.254.169.254/", "x",
    ]) {
      expect(PushEndpoint.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("wakes every device of the person, once for a burst, and says nothing", async () => {
    const { push, sent, settle } = setup();
    await push.subscribe("kim", "phone", FCM);
    await push.subscribe("kim", "tablet", APPLE);
    await push.subscribe("lee", "phone", `${FCM}-lee`);
    const heard: Notice[] = [];
    const hub = withPush(createNoticeHub(), push);
    hub.subscribe("kim", (notice) => heard.push(notice));
    for (let i = 0; i < 3; i += 1) hub.publish("kim", NEEDED);
    hub.publish("lee", { kind: "session_changed", sessionId: "s" });
    await settle();
    expect(heard).toHaveLength(3);
    expect(sent.map((s) => s.endpoint).sort()).toEqual([FCM, APPLE].sort());
    expect(JSON.stringify(sent)).not.toContain("secret-session");
  });

  it("is signed for that one push service, for less than a day", async () => {
    const { push, sent, key, settle } = setup();
    await push.subscribe("kim", "phone", APPLE);
    push.notify("kim", NEEDED);
    await settle();
    const [, token = "", publicKey] = /^vapid t=([^,]+), k=(.+)$/.exec(sent[0]?.headers.authorization ?? "") ?? [];
    expect(publicKey).toBe(key.publicKey);
    const [head = "", body = "", mac = ""] = token.split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    expect(claims).toMatchObject({ aud: "https://web.push.apple.com", sub: "mailto:ops@example.com" });
    expect(claims.exp - Date.parse(now) / 1_000).toBeLessThan(24 * 60 * 60);
    const verifier = { key: createPublicKey(key.privateKey), dsaEncoding: "ieee-p1363" as const };
    expect(verify("sha256", Buffer.from(`${head}.${body}`), verifier, Buffer.from(mac, "base64url"))).toBe(true);
  });

  it("forgets a device that was withdrawn, and one whose browser let go", async () => {
    const withdrawn = setup({ isWithdrawn: async (subjects) => subjects.some((s) => s.kind === "device" && s.deviceId === "phone") });
    await withdrawn.push.subscribe("kim", "phone", FCM);
    withdrawn.push.notify("kim", NEEDED);
    await withdrawn.settle();
    expect([withdrawn.sent.length, withdrawn.held.size]).toEqual([0, 0]);

    const gone = setup({ send: async () => 410 });
    await gone.push.subscribe("kim", "phone", FCM);
    gone.push.notify("kim", NEEDED);
    await gone.settle();
    expect(gone.held.size).toBe(0);
  });

  it("sends nothing when it cannot be asked who was withdrawn, and names no endpoint when it fails", async () => {
    const blind = setup({ isWithdrawn: () => Promise.reject(new Error("down")) });
    await blind.push.subscribe("kim", "phone", FCM);
    blind.push.notify("kim", NEEDED);
    await blind.settle();
    expect([blind.sent.length, blind.held.size]).toEqual([0, 1]);

    const failing = setup({ send: () => Promise.reject(new Error(FCM)) });
    await failing.push.subscribe("kim", "phone", FCM);
    failing.push.notify("kim", NEEDED);
    await failing.settle();
    expect(failing.said).toEqual(["web push did not reach 1 device(s)"]);
  });

  it("sends nothing after it was closed", async () => {
    const { push, sent, settle } = setup();
    await push.subscribe("kim", "phone", FCM);
    push.notify("kim", NEEDED);
    await push.close();
    push.notify("kim", NEEDED);
    await settle();
    expect(sent).toEqual([]);
  });

  it("needs a contact", () => {
    expect(() => setup({ contact: "ops" })).toThrow();
  });
});
