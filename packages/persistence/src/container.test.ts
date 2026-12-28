import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addressesFromHosts, dropEmpty, ensurePushKey, forgetWorkers, leaveTopCgroup } from "./container";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "liestro-container-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the settings of a container", () => {
  it("leaves out what compose passed on empty, and nothing else", () => {
    const env = { LIESTRO_MODEL: "", LIESTRO_PAIR_OWNER: "me", DM_HOST: "" };
    dropEmpty(env);
    expect(env).toEqual({ LIESTRO_PAIR_OWNER: "me", DM_HOST: "" });
  });

  it("takes the addresses from the two host names, unless they are set", () => {
    const env: Record<string, string | undefined> = { LIESTRO_PUBLIC_HOST: "a.example", LIESTRO_SPACE_HOST: "b.example" };
    addressesFromHosts(env);
    expect(env).toMatchObject({ LIESTRO_PUBLIC_URL: "https://a.example", LIESTRO_SPACE_URL: "https://b.example" });

    const set = { ...env, LIESTRO_PUBLIC_URL: "https://other.example" };
    addressesFromHosts(set);
    expect(set.LIESTRO_PUBLIC_URL).toBe("https://other.example");
  });

  it("refuses one host name without the other, and needs neither", () => {
    expect(() => addressesFromHosts({ LIESTRO_PUBLIC_HOST: "a.example" })).toThrow(/go together/);
    const env = {};
    addressesFromHosts(env);
    expect(env).toEqual({});
  });

  it("makes a push key once a contact is there, and keeps it", () => {
    const file = join(dir, "server.env");
    writeFileSync(file, "LIESTRO_KEY_VAULT=x\n");
    ensurePushKey({}, file);
    expect(readFileSync(file, "utf8")).toBe("LIESTRO_KEY_VAULT=x\n");

    const env: Record<string, string | undefined> = { LIESTRO_PUSH_CONTACT: "mailto:me@example.com" };
    ensurePushKey(env, file);
    expect(env.LIESTRO_KEY_PUSH).toMatch(/^[0-9a-f]{64}$/);
    const written = readFileSync(file, "utf8");
    expect(written).toContain("LIESTRO_KEY_VAULT=x\n");
    expect(written).toContain(`LIESTRO_KEY_PUSH=${env.LIESTRO_KEY_PUSH}\n`);

    ensurePushKey(env, file);
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  it("starts without push when the contact was taken out again, and uses the old key once it is back", () => {
    const file = join(dir, "server.env");
    const key = "a".repeat(64);
    writeFileSync(file, `LIESTRO_KEY_PUSH=${key}\n`);
    // what the file put into the environment; the server does not start on a key without a contact
    const env: Record<string, string | undefined> = { LIESTRO_KEY_PUSH: key };
    ensurePushKey(env, file);
    expect(env).toEqual({});
    expect(readFileSync(file, "utf8")).toBe(`LIESTRO_KEY_PUSH=${key}\n`);

    const again: Record<string, string | undefined> = { LIESTRO_KEY_PUSH: key, LIESTRO_PUSH_CONTACT: "mailto:me@example.com" };
    ensurePushKey(again, file);
    expect(again.LIESTRO_KEY_PUSH).toBe(key);
    expect(readFileSync(file, "utf8")).toBe(`LIESTRO_KEY_PUSH=${key}\n`);
  });
});

describe("the state of a container", () => {
  it("moves its processes below the top cgroup", () => {
    writeFileSync(join(dir, "cgroup.controllers"), "cpu memory pids\n");
    writeFileSync(join(dir, "cgroup.procs"), "17\n");
    leaveTopCgroup(dir);
    expect(readFileSync(join(dir, "server", "cgroup.procs"), "utf8")).toBe("17");
  });

  it("leaves a machine without cgroup v2 alone", () => {
    leaveTopCgroup(dir);
    expect(existsSync(join(dir, "server"))).toBe(false);
  });

  it("forgets earlier workers and keeps everybody's files", () => {
    for (const name of ["workers", "workspaces"]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "one.json"), "{}");
    }
    forgetWorkers(dir);
    expect(existsSync(join(dir, "workers"))).toBe(false);
    expect(existsSync(join(dir, "workspaces", "one.json"))).toBe(true);
    expect(() => forgetWorkers(dir)).not.toThrow();
  });
});
