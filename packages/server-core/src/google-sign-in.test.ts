import { describe, expect, it } from "vitest";
import { GMAIL_ORIGIN, GoogleSignIn, SIGN_IN_TTL_MS, SecretValue, type Actor, type PostForm } from "./index";

// Google is a stand-in here; nothing is sent

const phone: Actor = { kind: "user", id: "owner", deviceId: "phone" };
const BOTH = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";

function setup(post: PostForm = async () => ({ status: 200, body: { refresh_token: "refresh-1", scope: BOTH } })) {
  let now = Date.parse("2026-12-25T00:00:00.000Z");
  const sent: Record<string, string>[] = [];
  const google = new GoogleSignIn({
    clientId: "client",
    clientSecret: "client-secret",
    redirectUri: "https://liestro.example/",
    clock: () => new Date(now).toISOString(),
    post: async (url, form) => (sent.push({ url, ...form }), post(url, form)),
  });
  const begin = (actor = phone) => {
    const url = new URL(google.start(actor));
    return { url, state: url.searchParams.get("state") ?? "" };
  };
  return { google, sent, begin, later: (ms: number) => void (now += ms) };
}

describe("signing in to Gmail", () => {
  it("sends the person to Google without the secret, and keeps what comes back", async () => {
    const { google, sent, begin } = setup();
    const { url, state } = begin();
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.href).not.toContain("client-secret");

    const kept = await google.finish(phone, { state, code: "code" });
    expect(kept?.reveal()).toContain("refresh-1");
    expect(sent).toMatchObject([{ url: "https://oauth2.googleapis.com/token", code: "code", redirect_uri: "https://liestro.example/" }]);
    // good once
    expect(await google.finish(phone, { state, code: "code" })).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("ends only on the device it began on, in time, with all that was asked for", async () => {
    const { google, sent, begin, later } = setup();
    const { state } = begin();
    expect(await google.finish({ ...phone, deviceId: "tablet" }, { state, code: "c" })).toBeUndefined();
    expect(await google.finish(phone, { state: "made-up", code: "c" })).toBeUndefined();
    later(SIGN_IN_TTL_MS);
    expect(await google.finish(phone, { state, code: "c" })).toBeUndefined();
    expect(sent).toEqual([]);

    const partly = setup(async () => ({ status: 200, body: { refresh_token: "r", scope: BOTH.split(" ")[0] } }));
    expect(await partly.google.finish(phone, { state: partly.begin().state, code: "c" })).toBeUndefined();
  });

  it("trades what was kept for a token that lasts an hour, for Gmail only", async () => {
    const { google, sent } = setup(async () => ({ status: 200, body: { access_token: "access-1" } }));
    const saved = () => new SecretValue("google-refresh:refresh-1");
    expect((await google.tokenFor(GMAIL_ORIGIN, saved()))?.reveal()).toBe("access-1");
    expect(sent).toMatchObject([{ grant_type: "refresh_token", refresh_token: "refresh-1" }]);
    expect(await google.tokenFor("https://api.github.com", saved())).toBeUndefined();
    // a token somebody saved by hand is passed on as it is
    expect((await google.tokenFor("https://api.github.com", new SecretValue("ghp_x")))?.reveal()).toBe("ghp_x");
    expect(sent).toHaveLength(1);
  });

  it("has no token when Google says no or cannot be reached", async () => {
    for (const post of [async () => ({ status: 400, body: { error: "invalid_grant" } }), () => Promise.reject(new Error("offline"))]) {
      expect(await setup(post).google.tokenFor(GMAIL_ORIGIN, new SecretValue("google-refresh:r"))).toBeUndefined();
    }
  });
});
