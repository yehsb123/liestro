import { z } from "zod";
import { Identifier, type RiskLevel } from "@particle/contracts";
import { ConnectorCall } from "./connector-calls";
import { digestOf } from "./digest";

/** Longest text one action may carry: a page of a document, not a whole archive. */
export const MAX_ACTION_TEXT = 20_000;
export const MAX_PATH = 400;
export const MAX_URL = 2_000;

/**
 * A path inside the session's own workspace. Relative, with no way up and out of it. The file
 * driver still has to resolve links before it opens anything; this refuses what is wrong on sight.
 */
export const WorkspacePath = z
  .string()
  .min(1)
  .max(MAX_PATH)
  .refine(
    (p) =>
      !/[\u0000-\u001F\u007F-\u009F\\]/.test(p) &&
      !/^[A-Za-z]:/.test(p) &&
      p.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    { message: "must be a relative path inside the workspace" },
  );

/** A web address, without a user name or password written into it. */
export const WebUrl = z
  .string()
  .max(MAX_URL)
  .refine(
    (raw) => {
      try {
        const url = new URL(raw);
        return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
      } catch {
        return false;
      }
    },
    { message: "must be an http(s) address with no credentials in it" },
  );

const Text = z.string().max(MAX_ACTION_TEXT);

/** Whom a memory is about. Left out, it is about nobody in particular. */
export const MemorySubject = z.object({ kind: z.enum(["person", "group"]), name: Identifier }).strict();
export type MemorySubject = z.infer<typeof MemorySubject>;

/**
 * Everything the agent can ask a server to do. The model fills one of these in; it never writes
 * code that this runtime runs; `code.run` starts files in a worker of its own. Every object is strict, so an extra field such as a risk the model
 * picked for itself is refused rather than ignored.
 *
 * `element` is an id the driver handed out when it read the page or the window.
 * `credentialRef` names a stored credential. The secret itself never travels in an action.
 */
export const ServerAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file.read"), path: WorkspacePath }).strict(),
  z.object({ kind: z.literal("file.write"), path: WorkspacePath, text: Text }).strict(),
  z.object({ kind: z.literal("file.delete"), path: WorkspacePath }).strict(),
  z.object({ kind: z.literal("memory.search"), query: Text, about: MemorySubject.optional() }).strict(),
  z.object({ kind: z.literal("memory.save"), text: Text, about: MemorySubject.optional() }).strict(),
  z.object({ kind: z.literal("browser.read") }).strict(),
  z.object({ kind: z.literal("browser.open"), url: WebUrl }).strict(),
  z.object({ kind: z.literal("browser.click"), element: Identifier }).strict(),
  z.object({ kind: z.literal("browser.fill"), element: Identifier, text: Text }).strict(),
  z.object({ kind: z.literal("browser.fill_credential"), element: Identifier, credentialRef: Identifier }).strict(),
  z.object({ kind: z.literal("desktop.read") }).strict(),
  z.object({ kind: z.literal("desktop.click"), element: Identifier }).strict(),
  z.object({ kind: z.literal("desktop.click_at"), x: z.number().int(), y: z.number().int() }).strict(),
  z.object({ kind: z.literal("desktop.type"), text: Text }).strict(),
  z.object({ kind: z.literal("code.run"), workspace: WorkspacePath, instruction: Text }).strict(),
  z.object({ kind: z.literal("space.create"), name: Identifier, source: WorkspacePath }).strict(),
  z.object({ kind: z.literal("space.publish"), name: Identifier }).strict(),
  z.object({ kind: z.literal("space.delete"), name: Identifier }).strict(),
  z.object({ kind: z.literal("connector.call"), credentialRef: Identifier, call: ConnectorCall }).strict(),
]);
export type ServerAction = z.infer<typeof ServerAction>;
export type ServerActionKind = ServerAction["kind"];

/**
 * How risky each action is. Decided here, never by whoever asks.
 *
 * Opening an address counts as an external effect because an address can carry data out. Running
 * code does too, although its worker has no network and no keys, so a person is asked every time.
 */
export const ACTION_RISK: Readonly<Record<ServerActionKind, RiskLevel>> = {
  "file.read": "read",
  "file.write": "safe_write",
  "file.delete": "destructive",
  "memory.search": "read",
  "memory.save": "safe_write",
  "browser.read": "read",
  "browser.open": "external_effect",
  "browser.click": "external_effect",
  "browser.fill": "external_effect",
  "browser.fill_credential": "external_effect",
  "desktop.read": "read",
  "desktop.click": "external_effect",
  "desktop.click_at": "external_effect",
  "desktop.type": "external_effect",
  "code.run": "external_effect",
  "space.create": "safe_write",
  "space.publish": "external_effect",
  "space.delete": "destructive",
  // reading as well: it goes out under the person's name, and what it asks for can carry data out
  "connector.call": "external_effect",
};

export function riskOf(action: ServerAction): RiskLevel {
  return ACTION_RISK[action.kind];
}

/**
 * What an action points at, for the audit trail: a path, a host, a name. Text somebody wrote, a
 * search, an address beyond its host and the name of a credential are left out, because the
 * trail outlives the task.
 */
export function auditTarget(action: ServerAction): string | undefined {
  switch (action.kind) {
    case "file.read":
    case "file.write":
    case "file.delete":
      return action.path;
    case "browser.open":
      return new URL(action.url).host;
    case "browser.click":
    case "browser.fill":
    case "browser.fill_credential":
    case "desktop.click":
      return action.element;
    case "desktop.click_at":
      return `${action.x},${action.y}`;
    case "code.run":
      return action.workspace;
    case "space.create":
    case "space.publish":
    case "space.delete":
      return action.name;
    case "connector.call":
      return action.call.op;
    default:
      return undefined;
  }
}

/**
 * The one thing an action touches, in full. An approval is tied to it. Unlike `auditTarget` it
 * holds whole addresses and credential names, so it stays out of the audit trail.
 */
export function resourceOf(action: ServerAction): string {
  switch (action.kind) {
    case "file.read":
    case "file.write":
    case "file.delete":
      return `workspace:${action.path}`;
    case "code.run":
      return `workspace:${action.workspace}`;
    case "memory.search":
    case "memory.save":
      return "memory";
    case "browser.read":
      return "browser:page";
    case "browser.open":
      return `url:${action.url}`;
    case "browser.click":
    case "browser.fill":
      return `browser-element:${action.element}`;
    case "browser.fill_credential":
      return `credential:${JSON.stringify([action.credentialRef, action.element])}`;
    case "desktop.read":
      return "desktop:screen";
    case "desktop.click":
      return `desktop-element:${action.element}`;
    case "desktop.click_at":
      return `desktop-point:${action.x},${action.y}`;
    case "desktop.type":
      return "desktop:focus";
    case "space.create":
    case "space.publish":
    case "space.delete":
      return `space:${action.name}`;
    case "connector.call":
      return `connector:${JSON.stringify([action.call.op, action.credentialRef])}`;
  }
}

/** Everything the action would be carried out with, as one hash. */
export function argsHashOf(action: ServerAction): string {
  return digestOf("doom.action.args.v1", ServerAction.parse(action));
}

/** Parsing puts the fields in schema order, so a round trip through a database compares equal. */
export function sameAction(a: ServerAction, b: ServerAction): boolean {
  return JSON.stringify(ServerAction.parse(a)) === JSON.stringify(ServerAction.parse(b));
}
