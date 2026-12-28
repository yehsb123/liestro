// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { PageSocket, buttons, mountWorkspace, stage, unmountWorkspace } from "./mountWorkspace.testkit";

/**
 * `?connect=1` connects from a mount effect, and the body closes its socket when it unmounts.
 * Strict mode mounts, unmounts and mounts again: the first run's socket was closed and the second
 * run was turned away because the first was still "switching", so the page said "server" for good
 * with nothing behind it.
 */
afterEach(unmountWorkspace);

describe("a page opened with ?connect=1", () => {
  for (const strict of [false, true]) {
    it(`holds exactly one live socket${strict ? ", in strict mode too" : ""}`, async () => {
      await mountWorkspace("?connect=1", { strict });
      expect(PageSocket.live()).toHaveLength(1);
      expect(buttons("Runtime: server ●")).toHaveLength(1);
      expect(stage()).toContain("server body");
    }, 30_000);
  }
});
