import { createCipheriv, createDecipheriv, randomBytes, type KeyObject } from "node:crypto";
import { inspect } from "node:util";
import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import type { ServerAction } from "./actions";
import { findRunningTask } from "./approval";
import { canonicalJson } from "./digest";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";
import { isIdentityRevoked, isVerifiedOwner, type WorkerIdentity } from "./identity";
import type { SessionStore } from "./ports";
import { SessionState, type Actor } from "./state";
import { testDoublesAllowed } from "./test-doubles";

const HIDDEN = "[secret]";
const MAX_SECRET = 4_000;
const CIPHER = "aes-256-gcm";

/**
 * A secret in memory. Printing it, joining it into a string or turning it into JSON gives a
 * placeholder, so it does not reach a log by accident. `reveal` is the only way to the text.
 *
 * `clear` drops the reference. JavaScript cannot wipe a string, so the text may stay in this
 * process's memory until it is collected.
 */
export class SecretValue {
  #text: string | undefined;

  constructor(text: string) {
    if (text.length === 0 || text.length > MAX_SECRET) throw new Error("a secret is empty or too long");
    this.#text = text;
  }

  reveal(): string {
    if (this.#text === undefined) throw new Error("this secret was already cleared");
    return this.#text;
  }

  clear(): void {
    this.#text = undefined;
  }

  toString(): string {
    return HIDDEN;
  }

  toJSON(): string {
    return HIDDEN;
  }

  [inspect.custom](): string {
    return HIDDEN;
  }
}

/** Where a secret may be typed: one https origin, written the way a browser reports it. */
export const SecretOrigin = z.string().refine(
  (raw) => {
    try {
      const url = new URL(raw);
      return url.protocol === "https:" && url.origin === raw;
    } catch {
      return false;
    }
  },
  { message: "must be an https origin with no path" },
);

const Base64 = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);

/** Which tools may be lent a secret, and what for. */
export const SecretScope = z
  .object({
    tools: z.array(Identifier).min(1).max(20),
    actions: z.array(z.enum(["browser.fill_credential", "connector.call", "model.call"])).min(1),
  })
  .strict();
export type SecretScope = z.infer<typeof SecretScope>;

/** What may be known about a secret without opening it. */
export const SecretInfo = z
  .object({
    ownerId: Identifier,
    ref: Identifier,
    origins: z.array(SecretOrigin).min(1).max(20),
    /** a secret saved without one is lent to no tool at all */
    scope: SecretScope.optional(),
    createdAt: IsoTimestamp,
  })
  .strict();
export type SecretInfo = z.infer<typeof SecretInfo>;

/** The only form a vault stores. Strict, so a row with a plaintext field in it is refused. */
export const SealedSecret = SecretInfo.extend({
  keyId: Identifier,
  iv: Base64,
  tag: Base64,
  ciphertext: Base64,
}).strict();
export type SealedSecret = z.infer<typeof SealedSecret>;

export interface SecretVault {
  put(secret: SealedSecret): Promise<void>;
  get(ownerId: string, ref: string): Promise<SealedSecret | undefined>;
  list(ownerId: string): Promise<SealedSecret[]>;
  delete(ownerId: string, ref: string): Promise<boolean>;
}

/** The keys that seal secrets. They live apart from the vault and are never backed up with it. */
export interface SecretKeys {
  readonly currentId: string;
  get(keyId: string): KeyObject | undefined;
}

export type SecretUse =
  | { ok: true }
  | { ok: false; code: "not_allowed" | "scope_not_allowed" | "origin_not_allowed" | "secret_unavailable" | "entry_failed" };

export type SecretInput = { ownerId: string; ref: string; origins: string[]; scope?: SecretScope; value: SecretValue };

/** `grant` has to be redeemed already, and `worker` is the one it was made out to. */
export type SecretRequest = {
  sessionId: string;
  taskId: string;
  origin: string;
  grant?: ExecutionGrant;
  worker?: WorkerIdentity;
};

/**
 * Holds secrets for people and hands one out only while a task that names it is running. There is
 * no method that returns a secret to its caller.
 *
 * `by` is the owner as `authenticate` vouched for them. The first three throw for anybody else.
 */
export interface SecretBroker {
  store(input: SecretInput, by?: Actor): Promise<SecretInfo>;
  list(ownerId: string, by?: Actor): Promise<SecretInfo[]>;
  remove(ownerId: string, ref: string, by?: Actor): Promise<boolean>;
  /**
   * Lend the secret to `enter` for one running task. `origin` is what the browser driver reports
   * for the page in front of it, not what the model says. `enter` answers whether it was typed.
   * One grant is good for one loan.
   */
  use(request: SecretRequest, enter: (secret: SecretValue) => Promise<boolean>): Promise<SecretUse>;
}

/** `origin` is where the key will be sent, and `tool` is the provider it is sent to. */
export type ModelKeyRequest = { ownerId: string; ref: string; origin: string; tool: string };

/**
 * Lends the key of a model provider. No task stands behind a chat, so it asks for the owner in
 * person, and for a scope that names both the provider and `model.call`.
 */
export interface ModelKeyLender {
  lendModelKey(request: ModelKeyRequest, by: Actor, enter: (secret: SecretValue) => Promise<boolean>): Promise<SecretUse>;
}

/** The secret an action names, for the kinds of action that may name one. */
function credentialOf(action: ServerAction): { kind: "browser.fill_credential" | "connector.call"; ref: string } | undefined {
  if (action.kind !== "browser.fill_credential" && action.kind !== "connector.call") return undefined;
  return { kind: action.kind, ref: action.credentialRef };
}

/** Everything around the ciphertext is authenticated with it, so rows cannot be swapped or widened. */
function boundTo(secret: Omit<SealedSecret, "iv" | "tag" | "ciphertext">): Buffer {
  const { ownerId, ref, origins, scope, createdAt, keyId } = secret;
  return Buffer.from(canonicalJson({ v: 1, ownerId, ref, origins, scope, createdAt, keyId }), "utf8");
}

export class EncryptedSecretBroker implements SecretBroker, ModelKeyLender {
  constructor(
    private readonly deps: {
      vault: SecretVault;
      keys: SecretKeys;
      sessions: SessionStore;
      clock: () => string;
      /** without it nothing is lent, except in this package's own tests */
      authority?: ExecutionAuthority;
    },
  ) {}

  async store(input: SecretInput, by?: Actor): Promise<SecretInfo> {
    this.ownerOnly(input.ownerId, by);
    const { vault, keys, clock } = this.deps;
    const info = SecretInfo.parse({
      ownerId: input.ownerId,
      ref: input.ref,
      origins: input.origins,
      ...(input.scope ? { scope: input.scope } : {}),
      createdAt: clock(),
    });
    const keyId = keys.currentId;
    const key = keys.get(keyId);
    if (!key) throw new Error("the current secret key is missing");
    const iv = randomBytes(12);
    const cipher = createCipheriv(CIPHER, key, iv);
    cipher.setAAD(boundTo({ ...info, keyId }));
    const ciphertext = Buffer.concat([cipher.update(input.value.reveal(), "utf8"), cipher.final()]);
    await vault.put({
      ...info,
      keyId,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    });
    return info;
  }

  async list(ownerId: string, by?: Actor): Promise<SecretInfo[]> {
    this.ownerOnly(ownerId, by);
    const held = await this.deps.vault.list(ownerId);
    return held.map(({ ownerId: owner, ref, origins, scope, createdAt }) => ({
      ownerId: owner,
      ref,
      origins,
      ...(scope ? { scope } : {}),
      createdAt,
    }));
  }

  async remove(ownerId: string, ref: string, by?: Actor): Promise<boolean> {
    this.ownerOnly(ownerId, by);
    return this.deps.vault.delete(ownerId, ref);
  }

  async use(request: SecretRequest, enter: (secret: SecretValue) => Promise<boolean>): Promise<SecretUse> {
    const { authority } = this.deps;
    if (!authority && !testDoublesAllowed()) return { ok: false, code: "not_allowed" };
    // the owner and the name of the secret come from the saved session, never from the request
    const state = SessionState.safeParse(await this.deps.sessions.load(request.sessionId));
    if (!state.success) return { ok: false, code: "not_allowed" };
    const running = findRunningTask(state.data, request.taskId);
    const named = running.ok ? credentialOf(running.task.action) : undefined;
    if (!named) return { ok: false, code: "not_allowed" };

    const { ownerId } = state.data.session;
    const sealed = await this.deps.vault.get(ownerId, named.ref);
    if (!sealed || sealed.ownerId !== ownerId || sealed.ref !== named.ref) {
      return { ok: false, code: "secret_unavailable" };
    }
    if (!sealed.origins.includes(request.origin)) return { ok: false, code: "origin_not_allowed" };

    if (authority) {
      // last, because it reads the session once more and spends the one loan the grant is good for
      const lent = await authority.lend(request.grant, request.worker);
      if (!lent.ok || lent.claims.sessionId !== request.sessionId || lent.claims.taskId !== request.taskId) {
        return { ok: false, code: "not_allowed" };
      }
      const { scope } = sealed;
      if (!scope || !scope.tools.includes(lent.claims.tool) || !scope.actions.includes(named.kind)) {
        return { ok: false, code: "scope_not_allowed" };
      }
    }
    return this.lendOpened(sealed, enter);
  }

  async lendModelKey(
    { ownerId, ref, origin, tool }: ModelKeyRequest,
    by: Actor,
    enter: (secret: SecretValue) => Promise<boolean>,
  ): Promise<SecretUse> {
    if (!isVerifiedOwner(by, ownerId, this.deps.clock()) || (await isIdentityRevoked(by))) {
      return { ok: false, code: "not_allowed" };
    }
    const sealed = await this.deps.vault.get(ownerId, ref);
    if (!sealed || sealed.ownerId !== ownerId || sealed.ref !== ref) return { ok: false, code: "secret_unavailable" };
    if (!sealed.origins.includes(origin)) return { ok: false, code: "origin_not_allowed" };
    const { scope } = sealed;
    if (!scope || !scope.tools.includes(tool) || !scope.actions.includes("model.call")) {
      return { ok: false, code: "scope_not_allowed" };
    }
    return this.lendOpened(sealed, enter);
  }

  private async lendOpened(sealed: SealedSecret, enter: (secret: SecretValue) => Promise<boolean>): Promise<SecretUse> {
    const secret = this.open(sealed);
    if (!secret) return { ok: false, code: "secret_unavailable" };
    try {
      return (await enter(secret)) ? { ok: true } : { ok: false, code: "entry_failed" };
    } catch {
      // a driver's error can quote what it was typing, so the error goes no further
      return { ok: false, code: "entry_failed" };
    } finally {
      secret.clear();
    }
  }

  private ownerOnly(ownerId: string, by: Actor | undefined): void {
    if (!isVerifiedOwner(by, ownerId, this.deps.clock())) throw new Error("only the owner may manage their secrets");
  }

  private open(sealed: SealedSecret): SecretValue | undefined {
    const key = this.deps.keys.get(sealed.keyId);
    if (!key) return undefined;
    try {
      const decipher = createDecipheriv(CIPHER, key, Buffer.from(sealed.iv, "base64"), { authTagLength: 16 });
      decipher.setAAD(boundTo(sealed));
      decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
      const text = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]);
      return new SecretValue(text.toString("utf8"));
    } catch {
      return undefined;
    }
  }
}

/** A vault for tests and local runs. */
export class InMemorySecretVault implements SecretVault {
  private readonly held = new Map<string, SealedSecret>();

  private static key(ownerId: string, ref: string): string {
    return JSON.stringify([ownerId, ref]);
  }

  async put(secret: SealedSecret): Promise<void> {
    const sealed = SealedSecret.parse(secret);
    this.held.set(InMemorySecretVault.key(sealed.ownerId, sealed.ref), sealed);
  }

  async get(ownerId: string, ref: string): Promise<SealedSecret | undefined> {
    return structuredClone(this.held.get(InMemorySecretVault.key(ownerId, ref)));
  }

  async list(ownerId: string): Promise<SealedSecret[]> {
    return structuredClone([...this.held.values()].filter((s) => s.ownerId === ownerId));
  }

  async delete(ownerId: string, ref: string): Promise<boolean> {
    return this.held.delete(InMemorySecretVault.key(ownerId, ref));
  }
}
