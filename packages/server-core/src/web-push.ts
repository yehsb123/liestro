import { createECDH, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import type { Notice, NoticeHub } from "./notifications";
import type { RevocationSubject } from "./subjects";

/** How long a push service holds a message for a phone that is off. An approval lapses as well. */
const TTL_S = 60 * 60;
/** Notices that come this close together are one push. */
const GATHER_MS = 2_000;
const SEND_MS = 10_000;
/** RFC 8292 allows a day at most. */
const TOKEN_S = 12 * 60 * 60;

/**
 * The push services of the browsers there are. A phone names the address the server then calls, so
 * without this list anybody with a device could have the server call an address of their choice.
 */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export const PushEndpoint = z
  .string()
  .max(2_000)
  .refine(
    (raw) => {
      if (!URL.canParse(raw)) return false;
      const { protocol, hostname, port, username, password } = new URL(raw);
      return protocol === "https:" && !port && !username && !password && PUSH_HOSTS.some((host) => host.test(hostname));
    },
    { message: "not the address of a known push service" },
  );

/**
 * One device that wants to be woken. Whoever knows the endpoint can try to push to it, so it belongs
 * in the control area and in no log. The browser's keys are not kept, because nothing is encrypted
 * for it: a push of this server has no content.
 */
export const PushSubscriptionRecord = z
  .object({ ownerId: Identifier, deviceId: Identifier, endpoint: PushEndpoint, createdAt: IsoTimestamp })
  .strict();
export type PushSubscriptionRecord = z.infer<typeof PushSubscriptionRecord>;

/** `JsonFiles` is one. */
export interface PushStore {
  put(key: string, record: PushSubscriptionRecord): Promise<void>;
  list(): Promise<PushSubscriptionRecord[]>;
  delete(key: string): Promise<boolean>;
}

/**
 * Hands one message to a push service and answers with its status. It must follow no redirect,
 * which could lead anywhere, and it must not hang.
 */
export type PushTransport = (endpoint: string, headers: Record<string, string>) => Promise<number>;

export const fetchPush: PushTransport = async (endpoint, headers) => {
  const response = await fetch(endpoint, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(SEND_MS) });
  await response.body?.cancel();
  return response.status;
};

export const PushContact = z
  .string()
  .max(300)
  .regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, "the contact for web push has to be a mailto: or https: address");

/** The server's key for push services (VAPID), from 32 bytes in hexadecimal. */
export function vapidKey(hex: string): { publicKey: string; privateKey: KeyObject } {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(hex, "hex");
  const point = ecdh.getPublicKey(); // 0x04, then x and y
  const part = (from: number, to: number) => point.subarray(from, to).toString("base64url");
  const jwk = { kty: "EC", crv: "P-256", x: part(1, 33), y: part(33, 65), d: Buffer.from(hex, "hex").toString("base64url") };
  return { publicKey: point.toString("base64url"), privateKey: createPrivateKey({ key: jwk, format: "jwk" }) };
}

export type WebPushDeps = {
  store: PushStore;
  key: ReturnType<typeof vapidKey>;
  /** a `PushContact`, at which a push service can reach whoever runs this server */
  contact: string;
  /** Whether access of the device or its owner was withdrawn. `GrantLedger` knows. */
  isWithdrawn: (subjects: readonly RevocationSubject[]) => Promise<boolean>;
  clock: () => string;
  /** never given an endpoint or what a notice was about */
  say: (line: string) => void;
  send?: PushTransport;
  gatherMs?: number;
};

const keyOf = (ownerId: string, deviceId: string) => JSON.stringify([ownerId, deviceId]);

/**
 * Wakes a phone whose page is closed. A push says nothing at all, not even which session: the
 * maker of the browser learns that something happened and when, and the page shows the rest once it
 * is opened. That is still something, so a server without a key and a contact has no web push.
 */
export class WebPush {
  private readonly gathering = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sending = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly deps: WebPushDeps) {
    PushContact.parse(deps.contact);
  }

  /** What a browser asks for as `applicationServerKey`. */
  get publicKey(): string {
    return this.deps.key.publicKey;
  }

  /** One per device; a new one replaces the last. The caller has checked who asks. */
  async subscribe(ownerId: string, deviceId: string, endpoint: string): Promise<void> {
    const record = PushSubscriptionRecord.parse({ ownerId, deviceId, endpoint, createdAt: this.deps.clock() });
    await this.deps.store.put(keyOf(ownerId, deviceId), record);
  }

  async unsubscribe(ownerId: string, deviceId: string): Promise<void> {
    await this.deps.store.delete(keyOf(ownerId, deviceId));
  }

  /** Only for what a person may be waiting for. It returns at once and never throws. */
  notify(ownerId: string, { kind }: Notice): void {
    if (this.closed || kind === "session_changed" || this.gathering.has(ownerId)) return;
    const timer = setTimeout(() => {
      this.gathering.delete(ownerId);
      const sent: Promise<void> = this.wake(ownerId)
        .catch(() => this.deps.say("web push did not get through"))
        .finally(() => void this.sending.delete(sent));
      this.sending.add(sent);
    }, this.deps.gatherMs ?? GATHER_MS);
    this.gathering.set(ownerId, timer);
  }

  /** Nothing new is sent. What was gathered is dropped: the page shows it when it is opened. */
  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.gathering.values()) clearTimeout(timer);
    this.gathering.clear();
    await Promise.all(this.sending);
  }

  private async wake(ownerId: string): Promise<void> {
    const devices = (await this.deps.store.list()).filter((record) => record.ownerId === ownerId);
    const results = await Promise.allSettled(devices.map((device) => this.push(device)));
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed > 0) this.deps.say(`web push did not reach ${failed} device(s)`);
  }

  private async push({ ownerId, deviceId, endpoint }: PushSubscriptionRecord): Promise<void> {
    const { isWithdrawn, send = fetchPush } = this.deps;
    // asked each time; when it cannot be answered, nothing is sent
    if (await isWithdrawn([{ kind: "user", userId: ownerId }, { kind: "device", userId: ownerId, deviceId }])) {
      return this.unsubscribe(ownerId, deviceId);
    }
    const status = await send(endpoint, {
      authorization: `vapid t=${this.token(new URL(endpoint).origin)}, k=${this.publicKey}`,
      ttl: String(TTL_S),
      urgency: "high",
      // one that was not delivered yet is replaced, so that a phone does not wake up to a pile
      topic: "liestro",
    });
    // the browser has let go of it
    if (status === 404 || status === 410) return this.unsubscribe(ownerId, deviceId);
    if (status < 200 || status > 299) throw new Error(`the push service answered ${status}`);
  }

  /** A signed note that says who is calling, for this one push service (RFC 8292). */
  private token(audience: string): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const exp = Math.floor(Date.parse(this.deps.clock()) / 1_000) + TOKEN_S;
    const text = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({ aud: audience, exp, sub: this.deps.contact })}`;
    const mac = sign("sha256", Buffer.from(text, "utf8"), { key: this.deps.key.privateKey, dsaEncoding: "ieee-p1363" });
    return `${text}.${mac.toString("base64url")}`;
  }
}

/** The same hub, which also wakes the phones of whoever a notice is for. */
export function withPush(hub: NoticeHub, push: WebPush): NoticeHub {
  return {
    subscribe: (ownerId, listener) => hub.subscribe(ownerId, listener),
    publish: (ownerId, notice) => {
      hub.publish(ownerId, notice);
      push.notify(ownerId, notice);
    },
  };
}
