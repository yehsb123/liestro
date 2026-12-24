import { createSecretKey, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONNECTOR_TOOL,
  EncryptedSecretBroker,
  InMemorySecretVault,
  SecretValue,
  requestFor,
  runConnector,
  signIsolation,
  workerSpec,
  type ConnectorHost,
  type ConnectorRequest,
  type ServerAction,
} from "./index";
import { createWorld } from "./integration/world";
import { allowTestDoubles } from "./test-doubles";

// real identities, approvals, grants, proofs and secrets; only the worker that sends is not one
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

const IMAGE = `ghcr.io/example/connector@sha256:${"a".repeat(64)}`;
const ISSUE: ServerAction = {
  kind: "connector.call",
  credentialRef: "github",
  call: { op: "github.create_issue", repo: "acme/app", title: "제목", body: "본문" },
};

async function setup(answer: unknown, tools = [CONNECTOR_TOOL]) {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const people = await world.openFor("s");
  const key = createSecretKey(randomBytes(32));
  const secrets = new EncryptedSecretBroker({
    vault: new InMemorySecretVault(), keys: { currentId: "k", get: () => key },
    sessions: world.store, clock: world.clock, authority: world.authority,
  });
  const scope = { tools, actions: ["connector.call" as const] };
  const value = new SecretValue("token-1");
  await secrets.store({ ownerId: people.owner.id, ref: "github", origins: ["https://api.github.com"], scope, value }, people.owner);

  const sent: { request: ConnectorRequest; token: string }[] = [];
  const kept: string[] = [];
  let opened = 0;
  const connectors: ConnectorHost = {
    open: async (sessionId) => {
      opened += 1;
      const workerId = `connector-${opened}`;
      const observedAt = world.clock();
      const expiresAt = new Date(Date.parse(observedAt) + 60_000).toISOString();
      const spec = workerSpec({ profile: "connector", image: IMAGE, sessionId });
      return {
        transport: {
          send: async (request, token) => {
            sent.push({ request, token: token.reveal() });
            return answer;
          },
        },
        worker: {
          authority: world.authority,
          identity: await world.identityFor(workerId, sessionId),
          isolation: signIsolation({ workerId, sessionId, tool: CONNECTOR_TOOL, spec, observedAt, expiresAt }, world.isolationKey),
        },
        close: async () => undefined,
      };
    },
  };
  const saveOutput = async (_task: unknown, text: string) => `kept-${kept.push(text)}`;
  const run = async () => {
    const host = { clock: world.clock, actor: people.system, authority: world.authority };
    const result = await runConnector(world.store, { connectors, secrets, saveOutput }, "s", "t", host);
    return result.ok ? "ok" : result.code;
  };
  await people.send(people.agent, { type: "task.submit", taskId: "t", action: ISSUE, reasonSummary: "because" });
  const approve = () => people.send(people.owner, { type: "approval.approve", taskId: "t" });
  return { world, sent, kept, run, approve, task: () => world.task("s", "t"), opened: () => opened };
}

describe("a call to a service outside", () => {
  it("is sent once after it was approved, and the token is written down nowhere", async () => {
    const { world, sent, kept, run, approve, task, opened } = await setup({ status: 201, body: "{}" });
    expect(await run()).toBe("approval_required");
    expect(opened()).toBe(0);

    await approve();
    expect(await run()).toBe("ok");
    expect(sent).toMatchObject([{ token: "token-1", request: { method: "POST", origin: "https://api.github.com", path: "/repos/acme/app/issues" } }]);
    expect(kept).toEqual(["{}"]);
    expect(await task()).toMatchObject({ status: "succeeded", outputRef: "kept-1" });
    expect(JSON.stringify([await world.store.load("s"), await world.store.listAudit("s")])).not.toContain("token-1");

    expect(await run()).toBe("wrong_task_status");
    expect(sent).toHaveLength(1);
  });

  it("is not sent with a token that was saved for another tool", async () => {
    const { sent, run, approve, task } = await setup({ status: 201, body: "{}" }, ["chromium"]);
    await approve();
    await run();
    expect(sent).toEqual([]);
    expect(await task()).toMatchObject({ status: "failed", failure: expect.stringContaining("scope_not_allowed") });
  });

  it.each([
    [{ status: 422, body: "x" }, undefined],
    [{ status: 502, body: "x" }, true],
    ["nonsense", true],
  ])("after %j says whether it may have taken effect", async (answer, outcomeUnknown) => {
    const { run, approve, task } = await setup(answer);
    await approve();
    await run();
    const ended = await task();
    expect([ended?.status, ended?.outcomeUnknown]).toEqual(["failed", outcomeUnknown]);
  });
});

describe("a mail", () => {
  it("has the headers it is given and no others", () => {
    const { body } = requestFor({ op: "gmail.send", to: "a@example.com", subject: "회의 시간이 바뀌었습니다", body: "Bcc: b@example.com\n본문" });
    const raw = Buffer.from(JSON.parse(body ?? "").raw, "base64url").toString("utf8");
    const [head = "", text = ""] = raw.split("\r\n\r\n");
    expect(head.split("\r\n").filter((line) => !line.startsWith(" ")).map((line) => line.split(":")[0])).toEqual([
      "To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding",
    ]);
    expect(Buffer.from(text, "base64").toString("utf8")).toContain("본문");
    const subject = [...head.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(([, word]) => Buffer.from(word ?? "", "base64").toString("utf8")).join("");
    expect(subject).toBe("회의 시간이 바뀌었습니다");
  });
});
