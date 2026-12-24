import { createSecretKey, randomUUID, type KeyObject } from "node:crypto";
import { isAbsolute, join } from "node:path";
import {
  BwrapSandboxHost,
  DockerCli,
  DockerSandboxHost,
  ExecutionAuthority,
  OutputFiles,
  SandboxPreference,
  authenticate,
  bwrapCandidate,
  digestOf,
  dockerCandidate,
  memoryTool,
  signIdentity,
  startServer,
  stopOnSignals,
  type IdentityClaims,
  type RunningTask,
} from "@particle/server-core";
import { connect } from "./pg";
import { PgGrantLedger, PgSessionStore, ensureServerSchema } from "./server-store";

/**
 * The server as a process: `pnpm --filter @particle/persistence server`. It puts the parts together
 * and decides nothing. There is no HTTP yet, so it cleans up, waits and stops, and no task reaches it.
 * Anything missing or malformed ends it before it touches the database.
 */

const say = (line: string) => console.log(`[liestro] ${line}`);

function needed(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function readKeys() {
  const names = ["USER", "AGENT", "SYSTEM", "WORKER", "GRANT", "ISOLATION"] as const;
  const texts = names.map((name) => {
    const text = needed(`LIESTRO_KEY_${name}`).toLowerCase();
    // the value is left out of the message, because it may be a key with a typing error in it
    if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`LIESTRO_KEY_${name} has to be 32 bytes in hexadecimal`);
    return text;
  });
  if (new Set(texts).size !== names.length) throw new Error("every LIESTRO_KEY_ has to be a different one");
  const [user, agent, system, worker, grant, isolation] = texts.map((text) => createSecretKey(Buffer.from(text, "hex"))) as [
    KeyObject, KeyObject, KeyObject, KeyObject, KeyObject, KeyObject,
  ];
  return { identity: { user, agent, system, worker }, grant, isolation };
}

async function main(): Promise<void> {
  const keys = readKeys();
  const databaseUrl = needed("DATABASE_URL");
  const installationId = needed("LIESTRO_INSTALLATION_ID");
  const stateDir = needed("LIESTRO_STATE_DIR");
  if (!isAbsolute(stateDir)) throw new Error("LIESTRO_STATE_DIR has to be an absolute path");
  const preference = SandboxPreference.parse(process.env.LIESTRO_SANDBOX?.trim() || "auto");
  const image = process.env.LIESTRO_WORKER_IMAGE?.trim();

  const { sql } = connect(databaseUrl);
  try {
    await ensureServerSchema(sql);
    const sessions = new PgSessionStore(sql);
    const ledger = new PgGrantLedger(sql);
    const clock = () => new Date().toISOString();

    /** The server signs for itself and its workers, for an hour. People and agents come in later. */
    const login = (kind: "system" | "worker", id: string, sessionId?: string) => {
      const issuedAt = clock();
      const expiresAt = new Date(Date.parse(issuedAt) + 60 * 60 * 1_000).toISOString();
      const claims: IdentityClaims = { kind, id, credentialId: randomUUID(), issuedAt, expiresAt, ...(sessionId ? { sessionId } : {}) };
      const isRevoked = (_credentialId: string, subjects: readonly string[]) => ledger.isRevoked(subjects);
      return authenticate(signIdentity(claims, keys.identity), { keys: keys.identity, isRevoked }, clock());
    };
    const system = async () => {
      const result = await login("system", "server");
      if (!result.ok || result.kind !== "actor") throw new Error("the server's own identity was refused");
      return result.actor;
    };
    const identityFor = async (workerId: string, sessionId: string) => {
      const result = await login("worker", workerId, sessionId);
      if (!result.ok || result.kind !== "worker") throw new Error("a worker's identity was refused");
      return result.worker;
    };

    const shared = {
      installationId,
      isolationKey: keys.isolation,
      authority: new ExecutionAuthority({ grantKey: keys.grant, isolationKey: keys.isolation, ledger, sessions, clock }),
      identityFor,
      clock,
      // a session has one owner, so a folder per session never mixes two people's results
      saveOutput: (_task: RunningTask, text: string, sessionId: string) =>
        new OutputFiles(join(stateDir, "outputs", digestOf("liestro.outputs.v1", { sessionId }))).save(text),
    };
    const server = await startServer({
      preference,
      candidates: [
        ...(image ? [dockerCandidate(new DockerSandboxHost({ ...shared, docker: new DockerCli(), image }))] : []),
        bwrapCandidate(new BwrapSandboxHost({ ...shared, stateDir })),
      ],
      sessions,
      ledger,
      tools: [memoryTool],
      system,
      clock,
      say,
    });
    const stop = () => server.stop().finally(() => sql.end({ timeout: 1 }));
    stopOnSignals({ stop }, process, say);
    say(`ready, workers run in ${server.sandbox}`);
  } catch (error) {
    await sql.end({ timeout: 1 }).catch(() => undefined);
    throw error;
  }
}

main().catch((error: unknown) => {
  say(`not started: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
