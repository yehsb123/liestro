import { createSecretKey, randomUUID, type KeyObject } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import { envNumber } from "@particle/contracts";
import {
  BwrapBrowserWorkers,
  BwrapConnectorHost,
  BwrapSandboxHost,
  ChatModelConfig,
  ChromiumHost,
  CodingRun,
  CodingRuns,
  DeletionLedgers,
  DesktopSharing,
  DeviceKeyRecord,
  DeviceKeys,
  DeviceRecord,
  DockerCli,
  DockerSandboxHost,
  EgressLog,
  EncryptedSecretBroker,
  ExecutionAuthority,
  FileSecretVault,
  GoogleSignIn,
  JsonFiles,
  KeptBrowsers,
  MockCoder,
  MockJudge,
  MockPlanner,
  ModelCoder,
  ModelJudge,
  ModelPlanner,
  OutputFiles,
  OwnerErasure,
  PendingErasure,
  PushContact,
  PushSubscriptionRecord,
  SandboxPreference,
  Schedule,
  ScreenRun,
  ScreenRuns,
  SurfaceLocks,
  TurnUrl,
  WebPush,
  authenticate,
  bwrapCandidate,
  chatModelFor,
  checkFront,
  codeTool,
  createApiHandler,
  createBrowserLauncher,
  createNoticeHub,
  createPairings,
  createSpaceHandler,
  createTaskPump,
  dockerCandidate,
  exportOwner,
  fileTool,
  memoryTool,
  openDesktops,
  presenceAddress,
  revokeAccess,
  runDueSchedules,
  signIdentity,
  spacePath,
  spaceTool,
  startServer,
  stopOnSignals,
  subjectKey,
  sweepSessions,
  tailnetAddresses,
  turnServer,
  vapidKey,
  withNotices,
  withPush,
  type Actor,
  type BrowserHost,
  type IdentityClaims,
  type OwnerPlaces,
  type RunningTask,
} from "@particle/server-core";
import { connect } from "./pg";
import { PgGrantLedger, PgSessionStore, ensureServerSchema } from "./server-store";
import { skydiveJudge } from "./skydive";
import { stateFolders } from "./state-folders";
import { webrtcLibrary } from "./webrtc-library";

/**
 * The server as a process: `pnpm --filter @particle/persistence server`. It puts the parts together
 * and decides nothing. Anything missing or malformed ends it before it touches the database.
 *
 * It listens on two ports of loopback: one for the phone and its API, and one for Spaces, which must
 * never share an origin with it. A browser, a desktop, calls to services outside, and a person's export and
 * erasure need bubblewrap, and a desktop needs a WebRTC library as well, see `webrtc-library.ts`. What it has
 * no worker for is refused and stays in the queue until its approval lapses.
 *
 * An approval needs a device that is unlocked for it, which browsers offer only on https or `localhost`.
 * On any other address it approves nothing. The first device comes in by `LIESTRO_PAIR_OWNER`, for
 * whoever runs the machine.
 */

const SWEEP_MS = 30_000;
const say = (line: string) => console.log(`[liestro] ${line}`);

const given = (name: string) => process.env[name]?.trim() || undefined;
function needed(name: string): string {
  const value = given(name);
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function readKeys() {
  const names = ["USER", "AGENT", "SYSTEM", "WORKER", "GRANT", "ISOLATION", "VAULT", "LINK"] as const;
  const texts = names.map((name) => {
    const text = needed(`LIESTRO_KEY_${name}`).toLowerCase();
    // the value is left out of the message, because it may be a key with a typing error in it
    if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`LIESTRO_KEY_${name} has to be 32 bytes in hexadecimal`);
    return text;
  });
  if (new Set(texts).size !== names.length) throw new Error("every LIESTRO_KEY_ has to be a different one");
  const [user, agent, system, worker, grant, isolation, vault, link] = texts.map((text) =>
    createSecretKey(Buffer.from(text, "hex")),
  ) as [KeyObject, KeyObject, KeyObject, KeyObject, KeyObject, KeyObject, KeyObject, KeyObject];
  return { identity: { user, agent, system, worker }, grant, isolation, vault, link };
}

/** Which model answers. Without one named, the mock does. */
function readModel(): ChatModelConfig {
  const parsed = ChatModelConfig.safeParse(
    Object.fromEntries(
      Object.entries({
        provider: given("LIESTRO_MODEL_PROVIDER") ?? "mock",
        model: given("LIESTRO_MODEL"),
        baseUrl: given("LIESTRO_MODEL_BASE_URL"),
        keyRef: given("LIESTRO_MODEL_KEY_REF"),
      }).filter(([, value]) => value !== undefined),
    ),
  );
  if (!parsed.success) {
    throw new Error("LIESTRO_MODEL_PROVIDER does not go together with the other LIESTRO_MODEL settings, see .env.example");
  }
  return parsed.data;
}

/** An address people open, without a slash at the end. */
function readOrigin(name: string, fallback: string): string {
  const url = new URL(given(name) ?? fallback);
  if (!/^https?:$/.test(url.protocol) || url.pathname !== "/") throw new Error(`${name} has to be an http(s) address without a path`);
  return url.origin;
}

/** Web push is off unless both are there, because it goes through the makers of the browsers. */
function readPush(): { key: ReturnType<typeof vapidKey>; contact: string } | undefined {
  const [text, contact] = [given("LIESTRO_KEY_PUSH"), given("LIESTRO_PUSH_CONTACT")];
  if (!text && !contact) return undefined;
  if (!text || !contact) throw new Error("LIESTRO_KEY_PUSH and LIESTRO_PUSH_CONTACT go together");
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw new Error("LIESTRO_KEY_PUSH has to be 32 bytes in hexadecimal");
  if (!PushContact.safeParse(contact).success) throw new Error("LIESTRO_PUSH_CONTACT has to be a mailto: or https: address");
  return { key: vapidKey(text), contact };
}

/** A TURN relay for desktops, for phones that cannot reach this machine directly. */
function readRelay(): { urls: string[]; secret: KeyObject } | undefined {
  const [url, secret] = [given("LIESTRO_TURN_URL"), given("LIESTRO_TURN_SECRET")];
  if (!url && !secret) return undefined;
  if (!url || !secret) throw new Error("LIESTRO_TURN_URL and LIESTRO_TURN_SECRET go together");
  if (!TurnUrl.safeParse(url).success) throw new Error("LIESTRO_TURN_URL has to look like turns:turn.example.com:5349");
  return { urls: [url], secret: createSecretKey(Buffer.from(secret, "utf8")) };
}

/** The client Google gave whoever runs this server. Gmail's sign-in is off without it. */
function readGoogle(): { clientId: string; clientSecret: string } | undefined {
  const [clientId, clientSecret] = [given("LIESTRO_GOOGLE_CLIENT_ID"), given("LIESTRO_GOOGLE_CLIENT_SECRET")];
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) throw new Error("LIESTRO_GOOGLE_CLIENT_ID and LIESTRO_GOOGLE_CLIENT_SECRET go together");
  return { clientId, clientSecret };
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function listen(handler: RequestListener, host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

/** Streams would stay open for ever, so they are cut off. */
function shut(server: Server): Promise<void> {
  const closed = new Promise<void>((done) => server.close(() => done()));
  server.closeAllConnections();
  return closed;
}

async function main(): Promise<void> {
  const keys = readKeys();
  const model = readModel();
  const databaseUrl = needed("DATABASE_URL");
  const installationId = needed("LIESTRO_INSTALLATION_ID");
  const stateDir = needed("LIESTRO_STATE_DIR");
  const folders = stateFolders(stateDir);
  const preference = SandboxPreference.parse(given("LIESTRO_SANDBOX") ?? "auto");
  const image = given("LIESTRO_WORKER_IMAGE");
  const httpHost = given("LIESTRO_HTTP_HOST") ?? "127.0.0.1";
  const httpPort = envNumber(process.env.LIESTRO_HTTP_PORT, 8790, "LIESTRO_HTTP_PORT", 1, 65_535);
  const spacePort = envNumber(process.env.LIESTRO_SPACE_PORT, 8791, "LIESTRO_SPACE_PORT", 1, 65_535);
  const tailnetHost = given("LIESTRO_TAILSCALE_HOST");
  if (tailnetHost && (given("LIESTRO_PUBLIC_URL") || given("LIESTRO_SPACE_URL"))) {
    // a device's lock belongs to one address, so there is no serving two
    throw new Error("LIESTRO_TAILSCALE_HOST does not go together with LIESTRO_PUBLIC_URL, LIESTRO_SPACE_URL or the two host names for Caddy");
  }
  const tailnet = tailnetHost ? tailnetAddresses(tailnetHost) : undefined;
  // by its name, because a browser offers no device lock on an IP address
  const publicUrl = readOrigin("LIESTRO_PUBLIC_URL", tailnet?.publicUrl ?? `http://localhost:${httpPort}`);
  const spaceUrl = readOrigin("LIESTRO_SPACE_URL", tailnet?.spaceUrl ?? `http://127.0.0.1:${spacePort}`);
  if (publicUrl === spaceUrl) throw new Error("LIESTRO_SPACE_URL has to be another origin than LIESTRO_PUBLIC_URL");
  const assetUrl = given("LIESTRO_ASSET_URL") && readOrigin("LIESTRO_ASSET_URL", publicUrl);
  const pushSetup = readPush();
  const relay = readRelay();
  const front = checkFront({ listenHost: httpHost, publicUrl, spaceUrl, assetUrl, push: pushSetup !== undefined });
  if (front.errors.length > 0) throw new Error(front.errors.join("; "));
  for (const warning of front.warnings) say(`check the setup: ${warning}`);
  const pairFor = given("LIESTRO_PAIR_OWNER");
  const address = presenceAddress(publicUrl);
  if (!address) say("approvals are refused: a device's lock needs LIESTRO_PUBLIC_URL to be https with a name, or localhost");
  const googleClient = readGoogle();
  const chromium = given("LIESTRO_CHROMIUM");
  const keepMinutes = envNumber(process.env.LIESTRO_BROWSER_KEEP_MINUTES, 10, "LIESTRO_BROWSER_KEEP_MINUTES", 0, 60);

  const { sql } = connect(databaseUrl);
  /** what has to be ended again, the last one first */
  const endings: (() => Promise<unknown>)[] = [() => sql.end({ timeout: 1 })];
  const endAll = async () => {
    const failures: unknown[] = [];
    for (const end of endings.splice(0).reverse()) await end().catch((error: unknown) => failures.push(error));
    if (failures.length > 0) throw failures[0];
  };

  try {
    await ensureServerSchema(sql);
    const ledger = new PgGrantLedger(sql);
    const clock = () => new Date().toISOString();
    const pushStore = new JsonFiles<PushSubscriptionRecord>(folders.push, PushSubscriptionRecord);
    const push =
      pushSetup &&
      new WebPush({
        ...pushSetup,
        store: pushStore,
        isWithdrawn: (subjects) => ledger.isRevoked(subjects.map(subjectKey)),
        clock,
        say,
      });
    if (push) endings.push(() => push.close());
    const notices = push ? withPush(createNoticeHub(), push) : createNoticeHub();
    const stored = new PgSessionStore(sql);
    const sessions = withNotices(stored, notices);

    const vouch = (credential: unknown) => {
      const isRevoked = (_credentialId: string, subjects: readonly string[]) => ledger.isRevoked(subjects);
      return authenticate(credential, { keys: keys.identity, isRevoked }, clock());
    };
    /** The server signs for itself, its workers and its agents, for an hour. People come in by pairing. */
    const login = (kind: "system" | "worker" | "agent", id: string, sessionId?: string) => {
      const issuedAt = clock();
      const expiresAt = new Date(Date.parse(issuedAt) + 60 * 60 * 1_000).toISOString();
      const claims: IdentityClaims = { kind, id, credentialId: randomUUID(), issuedAt, expiresAt, ...(sessionId ? { sessionId } : {}) };
      return vouch(signIdentity(claims, keys.identity));
    };
    const actorFor = async (kind: "system" | "agent", id: string, sessionId?: string): Promise<Actor> => {
      const result = await login(kind, id, sessionId);
      if (!result.ok || result.kind !== "actor") throw new Error(`the identity of the ${kind} was refused`);
      return result.actor;
    };
    const system = () => actorFor("system", "server");
    const agentFor = (sessionId: string, agentId: string) => actorFor("agent", agentId, sessionId);
    const identityFor = async (workerId: string, sessionId: string) => {
      const result = await login("worker", workerId, sessionId);
      if (!result.ok || result.kind !== "worker") throw new Error("a worker's identity was refused");
      return result.worker;
    };

    const outputsOf = (sessionId: string) => new OutputFiles(folders.outputsOf(sessionId));
    const readOutput = (sessionId: string, outputRef: string) => outputsOf(sessionId).read(outputRef);

    const authority = new ExecutionAuthority({ grantKey: keys.grant, isolationKey: keys.isolation, ledger, sessions, clock });
    const vault = new FileSecretVault(folders.secrets);
    const secrets = new EncryptedSecretBroker({
      vault,
      keys: { currentId: "vault-1", get: (id) => (id === "vault-1" ? keys.vault : undefined) },
      sessions,
      clock,
      authority,
    });
    const schedules = new JsonFiles<Schedule>(folders.schedules, Schedule);
    const devices = new JsonFiles<DeviceRecord>(folders.devices, DeviceRecord);
    const keyStore = new JsonFiles<DeviceKeyRecord>(folders.deviceKeys, DeviceKeyRecord);
    const deviceKeys = address && new DeviceKeys({ store: keyStore, devices, address, clock });
    const google = googleClient && new GoogleSignIn({ ...googleClient, redirectUri: `${publicUrl}/`, clock });

    const shared = {
      installationId,
      isolationKey: keys.isolation,
      authority,
      identityFor,
      clock,
      saveOutput: async (_task: RunningTask, text: string, sessionId: string) =>
        text === "" ? undefined : outputsOf(sessionId).save(text),
    };
    const bubblewrap = new BwrapSandboxHost({ ...shared, stateDir });
    const egress = new EgressLog({ pathOf: folders.egressOf, clock });
    const connectorHost = new BwrapConnectorHost(bubblewrap, {}, egress);
    // Gmail and GitHub are extras, so a machine that cannot call them still gets a server
    const canCall = await connectorHost.check().then(
      () => true,
      (error: unknown) => {
        say(`calls to services outside are refused: ${reasonOf(error)}`);
        return false;
      },
    );
    const browserHost = async (path: string): Promise<BrowserHost | undefined> => {
      try {
        const workers = new BwrapBrowserWorkers({ host: bubblewrap, chromium: path, sessions, log: egress });
        await workers.check();
        const host = new ChromiumHost({
          launcher: createBrowserLauncher({ workers }),
          image: await bubblewrap.image(),
          // the form `bubblewrap` finds and ends again when this server is gone
          nextWorkerId: () => `b-${randomUUID()}`,
          isolationKey: keys.isolation,
          authority,
          identityFor,
          clock,
          saveOutput: async (text, sessionId) => (text === "" ? undefined : outputsOf(sessionId).save(text)),
        });
        return keepMinutes > 0 ? new KeptBrowsers({ browsers: host, sessions, idleMs: keepMinutes * 60_000 }) : host;
      } catch (error) {
        say(`browser tasks are refused: ${reasonOf(error)}`);
        return undefined;
      }
    };
    const browsers = chromium ? await browserHost(chromium) : undefined;
    if (!chromium) say("browser tasks are refused: LIESTRO_CHROMIUM is not set");
    const desktops = await openDesktops({
      host: bubblewrap,
      library: webrtcLibrary,
      // the server's end of the connection goes through the relay under a name of its own
      iceServers: () => (relay ? [turnServer(relay, { id: `server:${installationId}` }, clock())] : []),
    }).catch((error: unknown) => {
      say(`watching a desktop is refused: ${reasonOf(error)}`);
      return undefined;
    });
    const locks = new SurfaceLocks();
    const server = await startServer({
      preference,
      locks,
      candidates: [
        ...(image ? [dockerCandidate(new DockerSandboxHost({ ...shared, docker: new DockerCli(), image }))] : []),
        bwrapCandidate(bubblewrap),
      ],
      browsers,
      browserSandbox: "bwrap",
      desktops: desktops?.workers,
      connectors: canCall
        ? { host: connectorHost, saveOutput: shared.saveOutput, tokenFor: google?.tokenFor, sandbox: "bwrap" }
        : undefined,
      sessions,
      ledger,
      tools: [memoryTool, fileTool, codeTool, spaceTool],
      secrets,
      system,
      clock,
      say,
    });
    endings.push(() => server.stop());

    const pump = createTaskPump({
      sessions,
      run: async (sessionId, taskId) => {
        const result = await server.run(sessionId, taskId);
        void coding.advance(sessionId);
        void screenRuns.advance(sessionId);
        return result;
      },
      say,
    });
    endings.push(async () => pump.close());
    const codingStore = new JsonFiles<CodingRun>(folders.coding, CodingRun);
    const coding = new CodingRuns({
      store: sessions,
      runs: codingStore,
      agentFor,
      readOutput,
      clock,
      submitted: pump.kick,
      changed: ({ ownerId, sessionId, status }) => {
        const atWork = status === "planning" || status === "writing" || status === "checking" || status === "running";
        notices.publish(ownerId, { kind: atWork ? "session_changed" : "task_finished", sessionId });
      },
      say,
    });
    endings.push(() => coding.close());
    const screenRunStore = new JsonFiles<ScreenRun>(folders.screenRuns, ScreenRun);
    const screenRuns = new ScreenRuns({
      store: sessions,
      runs: screenRunStore,
      agentFor,
      readOutput,
      clock,
      submitted: pump.kick,
      changed: ({ ownerId, sessionId, status }) => {
        const atWork = status === "acting" || status === "reading" || status === "judging";
        notices.publish(ownerId, { kind: atWork ? "session_changed" : "task_finished", sessionId });
      },
      say,
    });
    endings.push(() => screenRuns.close());
    /** after anything a person did: it may have queued a task, or ended one a run waits for */
    const kick = (sessionId: string) => {
      pump.kick(sessionId);
      void coding.advance(sessionId);
      void screenRuns.advance(sessionId);
    };
    // with another sandbox nothing would clear away what is left of a bubblewrap desktop
    const screens = server.sandbox === "bwrap" ? desktops?.screens : undefined;
    if (desktops && !screens) say("watching a desktop is refused: it needs bwrap");
    const sharing = new DesktopSharing({ store: sessions, screens, system, clock, locks });
    endings.push(() => sharing.closeAll());

    // with Docker the files are in volumes, where neither of these would find them
    const places: OwnerPlaces | undefined =
      server.sandbox === "bwrap"
        ? {
            sessions,
            eraser: stored,
            vault,
            ledgers: new DeletionLedgers(folders.deletions),
            erasures: new JsonFiles<PendingErasure>(folders.erasures, PendingErasure),
            devices,
            schedules,
            coding: codingStore,
            screenRuns: screenRunStore,
            deviceRecords: [pushStore, keyStore],
            egress,
            filesOf: folders.filesOf,
            outputsOf: folders.outputsOf,
            memoryOf: folders.memoryOf,
            foldersOf: folders.foldersOf,
            memoryFolderOf: folders.memoryFolderOf,
            revoke: async (subject) => {
              const by = await system();
              return revokeAccess({ ledger, sessions, system: by, clock }, subject, by);
            },
            settled: async (sessionIds) => {
              for (const sessionId of sessionIds) await sharing.close(sessionId);
              await server.settled(sessionIds);
            },
            clock,
          }
        : undefined;
    const erasure = places && new OwnerErasure(places);
    if (!places) say("export and erasure of a person are refused: they need bwrap");

    const pairings = createPairings({ keys: keys.identity, clock });
    const chatModel = (owner: Actor) => chatModelFor(model, secrets, owner);
    const api = createApiHandler({
      sessions,
      authenticate: vouch,
      system,
      agentFor,
      clock,
      kick,
      coding: { runs: coding, coder: (owner) => (model.provider === "mock" ? new MockCoder() : new ModelCoder(chatModel(owner))) },
      // without a browser every run would only wait for a task that nothing can carry out
      screenRuns: browsers && {
        runs: screenRuns,
        judge: (owner) => skydiveJudge?.(owner) ?? (model.provider === "mock" ? new MockJudge() : new ModelJudge(chatModel(owner))),
      },
      chatModel,
      planner: (owner) => (model.provider === "mock" ? new MockPlanner() : new ModelPlanner(chatModel(owner))),
      schedules,
      secrets,
      sharing,
      pairings,
      devices,
      deviceKeys,
      confirmPresence: deviceKeys?.confirm,
      google,
      data: places && erasure && {
        export: (ownerId) => exportOwner(places, ownerId),
        erase: (ownerId, byDeviceId) => erasure.start(ownerId, byDeviceId),
      },
      egress,
      notices,
      readOutput,
      spaceUrl: (space, preview) => spaceUrl + spacePath(space, keys.link, preview ? { now: clock() } : undefined),
      revoke: async (subject, by) => revokeAccess({ ledger, sessions, system: await system(), clock }, subject, by),
      push,
      iceServers: (actor) => (relay ? [turnServer(relay, actor, clock())] : []),
      assetUrl,
      say,
    });
    const phone = await listen(api, httpHost, httpPort);
    endings.push(() => shut(phone));
    const spaces = await listen(
      createSpaceHandler({ sessions, linkKey: keys.link, readOutput, clock, bodyOrigin: publicUrl }),
      httpHost,
      spacePort,
    );
    endings.push(() => shut(spaces));

    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;
    const sweep = async (): Promise<void> => {
      const failed = () => say("the sweep did not get through, trying again");
      await runDueSchedules({ store: sessions, schedules, agentFor, clock, submitted: pump.kick, say }).catch(failed);
      await sweepSessions({ sessions, system, clock, pump, say }).catch(failed);
      await coding.advance();
      await screenRuns.advance();
      const left = await erasure?.resume().catch(() => 1);
      if (left) say(`erasures that are not finished, trying again: ${left}`);
      if (!stopping) timer = setTimeout(() => void (sweeping = sweep()), SWEEP_MS);
    };
    let sweeping = sweep();
    endings.push(async () => {
      stopping = true;
      clearTimeout(timer);
      await sweeping;
    });

    stopOnSignals({ stop: endAll }, process, say);
    say(`ready on ${publicUrl}, workers run in ${server.sandbox}, answers come from ${model.provider}`);
    // whoever sees this line can become the owner once, so it is printed only when asked for
    if (pairFor) say(`open within ten minutes on the device to add: ${publicUrl}/#pair=${pairings.offer(pairFor)}`);
  } catch (error) {
    await endAll().catch(() => undefined);
    throw error;
  }
}

main().catch((error: unknown) => {
  say(`not started: ${reasonOf(error)}`);
  process.exitCode = 1;
});
