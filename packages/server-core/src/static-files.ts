import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/** A file that is the same for everybody. Nothing of a person or a session may ever be in one. */
export type StaticFile = {
  /** a name with an extension, such as `phone.css` */
  name: string;
  type: string;
  content: string;
  /**
   * Served at `/name` instead of a hashed address, for a file whose address must not change. A
   * browser asks each time whether it is still the same.
   */
  fixed?: true;
};

export type StaticAsset = {
  /** where a page finds it, on the asset origin if there is one */
  url: string;
  /** for the `integrity` attribute, so that whatever delivers it cannot change it */
  integrity: string;
};

/** A year. The address changes with the content, so what is at one address never does. */
export const IMMUTABLE = "public, max-age=31536000, immutable";
/** May be kept, and must not be used without asking first. */
export const REVALIDATE = "no-cache";

const NAME = /^([a-z0-9-]+)\.([a-z0-9]+)$/;
const ASSETS = "/assets/";

/** Weak and strong are treated alike: a proxy that compresses an answer turns one into the other. */
function isKnown(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header.split(",").some((tag) => ["*", etag].includes(tag.trim().replace(/^W\//, "")));
}

/**
 * The only answers of this server that a cache may keep. A hashed file is good for a year, a fixed
 * one is asked about each time, and an address that is not there is never kept, since a new version
 * may put a file there a moment later. Everything else the server says is `no-store`.
 *
 * `base` is the origin a CDN serves `/assets/` on. Without one, pages use this server's own.
 */
export class StaticFiles {
  private readonly served = new Map<string, { type: string; body: Buffer; etag: string; cache: string }>();
  private readonly assets = new Map<string, StaticAsset>();

  constructor(files: readonly StaticFile[], readonly base = "") {
    if (base !== "" && new URL(base).origin !== base) throw new Error("the asset address has to be an origin");
    for (const { name, type, content, fixed } of files) {
      const [, stem, extension] = NAME.exec(name) ?? [];
      if (!stem || this.assets.has(name)) throw new Error(`${name} cannot be the name of a static file`);
      const body = Buffer.from(content, "utf8");
      const digest = createHash("sha256").update(body).digest();
      const hex = digest.toString("hex");
      const path = fixed ? `/${name}` : `${ASSETS}${stem}.${hex.slice(0, 16)}.${extension}`;
      this.served.set(path, { type, body, etag: `"${hex}"`, cache: fixed ? REVALIDATE : IMMUTABLE });
      this.assets.set(name, { url: fixed ? path : base + path, integrity: `sha256-${digest.toString("base64")}` });
    }
  }

  asset(name: string): StaticAsset {
    const asset = this.assets.get(name);
    if (!asset) throw new Error(`there is no static file ${name}`);
    return asset;
  }

  /** Answers when the address is one of a static file, and says whether it did. Asks for no credential. */
  answer(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const file = this.served.get(path);
    if (!file && !path.startsWith(ASSETS)) return false;
    const common = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...common, allow: "GET, HEAD", "cache-control": "no-store" }).end();
      return true;
    }
    if (!file) {
      res.writeHead(404, { ...common, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("not found");
      return true;
    }
    const headers = {
      ...common,
      etag: file.etag,
      "cache-control": file.cache,
      // a file with `integrity` that comes from another origin is only used when that origin allows it
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    };
    if (isKnown(req.headers["if-none-match"], file.etag)) {
      res.writeHead(304, headers).end();
      return true;
    }
    res.writeHead(200, { ...headers, "content-type": file.type, "content-length": file.body.length });
    res.end(req.method === "HEAD" ? undefined : file.body);
    return true;
  }
}
