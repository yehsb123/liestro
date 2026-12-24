import { createSecretKey, randomBytes } from "node:crypto";
import { format, inspect } from "node:util";
import { describe, it, expect } from "vitest";
import {
  EncryptedSecretBroker,
  InMemorySecretVault,
  InMemorySessionStore,
  SecretValue,
  dispatch,
  openSession,
  runTask,
  type Actor,
  type SealedSecret,
  type ServerAction,
} from "./index";

const now = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const agent: Actor = { kind: "agent", id: "agent" };
const system: Actor = { kind: "system", id: "runner" };
const PLAIN = "hunter2-correct-horse";
const ORIGIN = "https://mail.example.com";
const FILL: ServerAction = { kind: "browser.fill_credential", element: "password", credentialRef: "mail" };

async function setup(action: ServerAction = FILL) {
  const sessions = new InMemorySessionStore();
  const vault = new InMemorySecretVault();
  const key = createSecretKey(randomBytes(32));
  const keys = { currentId: "k1", get: (id: string) => (id === "k1" ? key : undefined) };
  const broker = new EncryptedSecretBroker({ vault, keys, sessions, clock: () => now });
  await broker.store({ ownerId: "owner", ref: "mail", origins: [ORIGIN], value: new SecretValue(PLAIN) });

  const send = (actor: Actor, command: unknown) => dispatch(sessions, "s", command, { now, actor });
  await openSession(sessions, { sessionId: "s" }, { now, actor: owner });
  await send(system, { type: "session.ready" });
  await send(agent, { type: "task.submit", taskId: "t", action, reasonSummary: "sign in" });
  const approve = () => send(owner, { type: "approval.approve", taskId: "t" });
  const start = () => send(system, { type: "task.start", taskId: "t" });

  const typed: string[] = [];
  const use = (origin = ORIGIN) =>
    broker.use({ sessionId: "s", taskId: "t", origin }, async (secret) => {
      typed.push(secret.reveal());
      return true;
    });
  return { sessions, vault, broker, approve, start, use, typed };
}

describe("a secret value", () => {
  it("prints as a placeholder everywhere a log would print it", () => {
    const secret = new SecretValue(PLAIN);
    const printed = [
      String(secret),
      `${secret}`,
      JSON.stringify({ secret }),
      inspect(secret, { showHidden: true }),
      inspect({ nested: [secret] }),
      format("%s %o %j", secret, secret, secret),
    ];
    for (const text of printed) {
      expect(text).not.toContain(PLAIN);
      expect(text).toContain("[secret]");
    }
    expect(Object.keys(secret)).toEqual([]);
    expect(secret.reveal()).toBe(PLAIN);
  });

  it("is gone once cleared", () => {
    const secret = new SecretValue(PLAIN);
    secret.clear();
    expect(() => secret.reveal()).toThrow();
  });
});

describe("what is stored", () => {
  it("has no plaintext in it, and neither does the listing", async () => {
    const { vault, broker } = await setup();
    const row = JSON.stringify(await vault.list("owner"));
    expect(row).not.toContain(PLAIN);
    expect(row).not.toContain(Buffer.from(PLAIN).toString("base64"));
    expect(await broker.list("owner")).toEqual([{ ownerId: "owner", ref: "mail", origins: [ORIGIN], createdAt: now }]);
  });

  it("cannot be written with a plaintext field", async () => {
    const { vault } = await setup();
    const sealed = (await vault.get("owner", "mail"))!;
    await expect(vault.put({ ...sealed, password: PLAIN } as SealedSecret)).rejects.toThrow();
  });

  it("is bound to https origins only", async () => {
    const { broker } = await setup();
    for (const origin of ["http://mail.example.com", "https://mail.example.com/login", "*"]) {
      await expect(
        broker.store({ ownerId: "owner", ref: "x", origins: [origin], value: new SecretValue(PLAIN) }),
        origin,
      ).rejects.toThrow();
    }
  });
});

describe("lending a secret", () => {
  it("waits for the approval and the start of the task that names it", async () => {
    const { approve, start, use, typed } = await setup();
    expect(await use()).toEqual({ ok: false, code: "not_allowed" });
    await approve();
    expect(await use()).toEqual({ ok: false, code: "not_allowed" });
    expect(typed).toEqual([]);
    await start();
    expect(await use()).toEqual({ ok: true });
    expect(typed).toEqual([PLAIN]);
  });

  it("does not happen for another kind of task", async () => {
    const { approve, start, use, typed } = await setup({ kind: "browser.click", element: "password" });
    await approve();
    await start();
    expect(await use()).toEqual({ ok: false, code: "not_allowed" });
    expect(typed).toEqual([]);
  });

  it("does not happen on another site", async () => {
    const { approve, start, use, typed } = await setup();
    await approve();
    await start();
    expect(await use("https://mail.example.com.evil.test")).toEqual({ ok: false, code: "origin_not_allowed" });
    expect(typed).toEqual([]);
  });

  it("fails when the row was widened to another site, or removed", async () => {
    const { vault, broker, approve, start, use } = await setup();
    await approve();
    await start();
    const sealed = (await vault.get("owner", "mail"))!;
    await vault.put({ ...sealed, origins: ["https://evil.test"] });
    expect(await use("https://evil.test")).toEqual({ ok: false, code: "secret_unavailable" });
    expect(await broker.remove("owner", "mail")).toBe(true);
    expect(await use()).toEqual({ ok: false, code: "secret_unavailable" });
  });

  it("keeps a driver's error, which may quote the secret, to itself and clears the value", async () => {
    const { broker, approve, start } = await setup();
    await approve();
    await start();
    let lent: SecretValue | undefined;
    const result = await broker.use({ sessionId: "s", taskId: "t", origin: ORIGIN }, async (secret) => {
      lent = secret;
      throw new Error(`could not type ${secret.reveal()}`);
    });
    expect(result).toEqual({ ok: false, code: "entry_failed" });
    expect(() => lent!.reveal()).toThrow();
  });
});

describe("a credential task", () => {
  it("saves none of the executor's words", async () => {
    const { sessions, approve } = await setup();
    await approve();
    const executor = {
      handles: ["browser.fill_credential"] as const,
      execute: async () => Promise.reject(new Error(`could not type ${PLAIN}`)),
      cancel: async () => {},
    };
    await runTask(sessions, executor, "s", "t", { clock: () => now, actor: system });
    const state = (await sessions.load("s"))!;
    expect(state.tasks[0]).toMatchObject({ status: "failed", failure: "the credential was not entered" });
    expect(JSON.stringify([state, await sessions.listAuditChain("s")])).not.toContain(PLAIN);
  });
});
