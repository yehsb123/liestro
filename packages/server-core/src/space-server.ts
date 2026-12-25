import type { KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { Identifier, IsoTimestamp, SessionId } from "@particle/contracts";
import { Sha256, macMatches, macOf } from "./digest";
import type { SessionStore } from "./ports";
import { SessionState } from "./state";
import { SPACE_TYPES, SpaceBundle } from "./workspace-tools";

export type Space = {
  name: string;
  /** the bundle that was packed last */
  draftRef: string;
  /** the bundle everybody with the link sees; absent while it is not published */
  publishedRef?: string;
};

/**
 * The Spaces of a session, read off the tasks that succeeded. There is no second record that could
 * say something else than the approvals and the trail do.
 *
 * Publishing fixes the bundle there was when it was asked for. Packing again needs no approval at
 * level 3, so it changes the draft and never what is public.
 */
export function spacesOf(state: SessionState): Space[] {
  const done = state.tasks
    .filter((t) => t.status === "succeeded")
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  const packed: { name: string; ref: string; at: number }[] = [];
  const spaces = new Map<string, Space>();
  for (const { action, outputRef, createdAt, updatedAt } of done) {
    if (action.kind === "space.create" && outputRef) {
      packed.push({ name: action.name, ref: outputRef, at: Date.parse(updatedAt) });
      spaces.set(action.name, { ...spaces.get(action.name), name: action.name, draftRef: outputRef });
    } else if (action.kind === "space.publish") {
      const space = spaces.get(action.name);
      const seen = packed.filter((p) => p.name === action.name && p.at <= Date.parse(createdAt)).at(-1);
      if (space && seen) space.publishedRef = seen.ref;
    } else if (action.kind === "space.delete") {
      spaces.delete(action.name);
      for (let i = packed.length - 1; i >= 0; i -= 1) if (packed[i]?.name === action.name) packed.splice(i, 1);
    }
  }
  return [...spaces.values()];
}

const PREVIEW_MS = 10 * 60 * 1_000;
const PURPOSE = "liestro.space.link.v1";

const SpaceLink = z.object({ sessionId: SessionId, name: Identifier, previewUntil: IsoTimestamp.optional() }).strict();
type SpaceLink = z.infer<typeof SpaceLink>;

function sealLink(link: SpaceLink, key: KeyObject): string {
  return `${Buffer.from(JSON.stringify(link), "utf8").toString("base64url")}.${macOf(PURPOSE, link, key)}`;
}

function openLink(token: string, key: KeyObject): SpaceLink | undefined {
  const [text = "", mac] = token.split(".");
  if (!Sha256.safeParse(mac).success) return undefined;
  try {
    const link = SpaceLink.parse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
    return macMatches(mac as string, PURPOSE, link, key) ? link : undefined;
  } catch {
    return undefined;
  }
}

/** The path of a Space on its own origin. A preview is for its owner and ends after ten minutes. */
export function spacePath(space: { sessionId: string; name: string }, key: KeyObject, preview?: { now: string }): string {
  const { sessionId, name } = space;
  const until = preview && new Date(Date.parse(preview.now) + PREVIEW_MS).toISOString();
  return `/s/${sealLink({ sessionId, name, ...(until ? { previewUntil: until } : {}) }, key)}/`;
}

export type SpaceServerDeps = {
  sessions: SessionStore;
  /** signs links; a key of its own */
  linkKey: KeyObject;
  readOutput: (sessionId: string, outputRef: string) => Promise<string | undefined>;
  clock: () => string;
  /** the one origin that may show a Space in a frame */
  bodyOrigin?: string;
};

/**
 * Serves Spaces, and nothing else. It has to listen on an origin of its own, never on that of the
 * API. A model wrote these pages, so no script in them runs, they reach no address and they send no
 * form. Allowing scripts takes a change of the first rule in `CLAUDE.md` first.
 */
export function createSpaceHandler(deps: SpaceServerDeps) {
  const policy = [
    "sandbox",
    "default-src 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${deps.bodyOrigin ?? "'none'"}`,
  ].join("; ");

  const find = async (url: string): Promise<{ type: string; content: Buffer } | undefined> => {
    const [, token = "", rest = ""] = /^\/s\/([^/?#]+)\/([^?#]*)/.exec(url) ?? [];
    const link = openLink(token, deps.linkKey);
    if (!link) return undefined;
    if (link.previewUntil && !(Date.parse(deps.clock()) < Date.parse(link.previewUntil))) return undefined;
    const state = SessionState.parse(await deps.sessions.load(link.sessionId));
    // a stopped session takes no `space.delete` any more, so ending it is what takes its pages down
    if (state.session.status === "stopped") return undefined;
    const space = spacesOf(state).find((s) => s.name === link.name);
    const ref = link.previewUntil ? space?.draftRef : space?.publishedRef;
    const text = ref && (await deps.readOutput(link.sessionId, ref));
    if (!text) return undefined;
    const path = decodeURIComponent(rest) || "index.html";
    const file = SpaceBundle.parse(JSON.parse(text)).files.find((f) => f.path === path);
    const type = SPACE_TYPES[path.split(".").at(-1) as keyof typeof SPACE_TYPES];
    return file && type ? { type, content: Buffer.from(file.base64, "base64") } : undefined;
  };

  return (req: IncomingMessage, res: ServerResponse): void => {
    const answer = async () => {
      const found = req.method === "GET" ? await find(req.url ?? "").catch(() => undefined) : undefined;
      res.writeHead(found ? 200 : 404, {
        "content-type": found?.type ?? "text/plain; charset=utf-8",
        "content-security-policy": policy,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      });
      res.end(found?.content ?? "not found");
    };
    answer().catch(() => res.destroy());
  };
}
