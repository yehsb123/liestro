import { createHash, createHmac, timingSafeEqual, type KeyObject } from "node:crypto";
import { z } from "zod";

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

function write(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(write).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    const parts = Object.keys(fields)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${write(fields[key])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * One spelling for one value. The value goes through JSON first, so what is hashed before a save
 * is what a database hands back, and field order does not matter.
 */
export function canonicalJson(value: unknown): string {
  return write(JSON.parse(JSON.stringify(value)));
}

/** `purpose` keeps a digest made for one thing from standing in for another. */
export function digestOf(purpose: string, value: unknown): string {
  return createHash("sha256").update(`${purpose}\n${canonicalJson(value)}`, "utf8").digest("hex");
}

/** A digest only the holder of `key` can make. */
export function macOf(purpose: string, value: unknown, key: KeyObject): string {
  return createHmac("sha256", key).update(`${purpose}\n${canonicalJson(value)}`, "utf8").digest("hex");
}

/** `mac` has to have passed `Sha256` first, so both sides are the same length. */
export function macMatches(mac: string, purpose: string, value: unknown, key: KeyObject): boolean {
  return timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(macOf(purpose, value, key), "hex"));
}
