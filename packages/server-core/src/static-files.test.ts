import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { StaticFiles, checkFront, presenceAddress, tailnetAddresses, type FrontSetup, type StaticFile } from "./index";

const CSS: StaticFile = { name: "a.css", type: "text/css", content: "body { color: red }" };

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((done) => (server ? server.close(done) : done(undefined)));
  server = undefined;
});

async function serve(files: StaticFiles): Promise<string> {
  const started = createServer((req, res) => {
    if (!files.answer(req, res)) res.writeHead(418).end();
  });
  server = started;
  await new Promise<void>((done) => started.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
}

describe("static files", () => {
  it("have an address that changes with what is in them", () => {
    const url = (content: string) => new StaticFiles([{ ...CSS, content }]).asset("a.css").url;
    expect(url("x")).toMatch(/^\/assets\/a\.[0-9a-f]{16}\.css$/);
    expect(url("x")).toBe(url("x"));
    expect(url("x")).not.toBe(url("y"));
  });

  it("are not sent again to somebody who has them", async () => {
    const files = new StaticFiles([CSS, { ...CSS, name: "b.css", fixed: true }]);
    const base = await serve(files);
    for (const path of [files.asset("a.css").url, "/b.css"]) {
      const first = await fetch(base + path);
      expect([first.status, await first.text()]).toEqual([200, CSS.content]);
      const etag = first.headers.get("etag") ?? "";
      expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
      for (const known of [etag, `W/${etag}`, `"other", ${etag}`]) {
        const again = await fetch(base + path, { headers: { "if-none-match": known } });
        expect([again.status, await again.text(), again.headers.get("etag")]).toEqual([304, "", etag]);
      }
      expect((await fetch(base + path, { headers: { "if-none-match": '"other"' } })).status).toBe(200);
    }
  });

  it("leave other addresses alone, and let nobody keep one that is not there", async () => {
    const files = new StaticFiles([CSS]);
    const base = await serve(files);
    expect((await fetch(`${base}/else`)).status).toBe(418);
    const gone = await fetch(`${base}/assets/a.0000000000000000.css`);
    expect([gone.status, gone.headers.get("cache-control")]).toEqual([404, "no-store"]);
    const url = base + files.asset("a.css").url;
    expect((await fetch(url, { method: "POST" })).status).toBe(405);
    const head = await fetch(url, { method: "HEAD" });
    expect([head.status, head.headers.get("content-length"), await head.text()]).toEqual([200, String(CSS.content.length), ""]);
  });

  it("refuse a name that would be a path, and an address that is not an origin", () => {
    for (const name of ["../a.css", "a/b.css", "a"]) expect(() => new StaticFiles([{ ...CSS, name }]), name).toThrow();
    expect(() => new StaticFiles([CSS, CSS])).toThrow();
    expect(() => new StaticFiles([CSS], "https://cdn.example/x")).toThrow();
  });
});

describe("what stands in front of the server", () => {
  const sound: FrontSetup = {
    listenHost: "127.0.0.1",
    publicUrl: "https://liestro.example",
    spaceUrl: "https://spaces.example",
    assetUrl: "https://cdn.example",
    push: true,
  };

  it("is fine with TLS outside and loopback inside, and on one machine", () => {
    expect(checkFront(sound)).toEqual({ errors: [], warnings: [] });
    const local = { listenHost: "127.0.0.1", publicUrl: "http://127.0.0.1:8790", spaceUrl: "http://127.0.0.1:8791", push: true };
    expect(checkFront(local)).toEqual({ errors: [], warnings: [] });
  });

  it("is refused when origins that must be apart are one", () => {
    expect(checkFront({ ...sound, spaceUrl: sound.publicUrl }).errors).toHaveLength(1);
    expect(checkFront({ ...sound, spaceUrl: "https://cdn.example" }).errors).toHaveLength(1);
    expect(checkFront({ ...sound, assetUrl: "http://cdn.example" }).errors).toHaveLength(1);
  });

  it("is warned about when the way to it is not encrypted", () => {
    expect(checkFront({ ...sound, listenHost: "0.0.0.0" }).warnings).toHaveLength(1);
    const plain = { ...sound, publicUrl: "http://192.168.0.5:8790" };
    expect(checkFront(plain).warnings).toHaveLength(2);
    expect(checkFront({ ...plain, push: false }).warnings).toHaveLength(1);
  });

  it("can be Tailscale, with two origins on one name and device locks that work", () => {
    const at = tailnetAddresses("Liestro.tail1234.ts.net.");
    expect(at).toEqual({ publicUrl: "https://liestro.tail1234.ts.net", spaceUrl: "https://liestro.tail1234.ts.net:8443" });
    expect(checkFront({ listenHost: "127.0.0.1", ...at, push: true })).toEqual({ errors: [], warnings: [] });
    expect(presenceAddress(at.publicUrl)).toEqual({ origin: at.publicUrl, rpId: "liestro.tail1234.ts.net" });
  });

  it("takes only a machine's full name in a tailnet", () => {
    const wrong = ["", "liestro", "100.64.0.1", "tail1234.ts.net", "https://a.tail1234.ts.net", "a.tail1234.ts.net:443", "a.tail1234.ts.net.evil.test", "a.b.tail1234.ts.net", "-a.tail1234.ts.net"];
    for (const host of wrong) expect(() => tailnetAddresses(host), host).toThrow(/LIESTRO_TAILSCALE_HOST/);
  });
});
