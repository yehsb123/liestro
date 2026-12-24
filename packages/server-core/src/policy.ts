import { ACTION_RISK, type ServerAction } from "./actions";
import { digestOf } from "./digest";

/** Last labels that name something on a private network rather than on the internet. */
const LOCAL_SUFFIXES = new Set(["localhost", "local", "internal", "lan", "home", "corp", "arpa"]);

function isPublicIpv4(parts: number[]): boolean {
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata included
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  return true;
}

/**
 * Whether a host name, as `URL` spells it, may be on the internet. `URL` has already turned
 * decimal and hexadecimal IPv4 spellings into dotted ones. Every IPv6 literal is refused.
 *
 * A public name can still resolve to a private address. Only the egress proxy can see that, so
 * this check does not replace it.
 */
export function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[")) return false;
  const labels = host.split(".");
  const last = labels.at(-1) ?? "";
  if (/^\d+$/.test(last)) return isPublicIpv4(labels.map(Number));
  return labels.length > 1 && !LOCAL_SUFFIXES.has(last);
}

/** Raise this when a rule changes in code rather than in the tables hashed below. */
const POLICY_REVISION = 1;

const POLICY_VERSION = digestOf("doom.policy.v1", {
  revision: POLICY_REVISION,
  risk: ACTION_RISK,
  localSuffixes: [...LOCAL_SUFFIXES].sort(),
});

/** Which rules are in force. An approval given under other rules has to be asked for again. */
export function policyVersion(): string {
  return POLICY_VERSION;
}

/** Actions nobody can approve, whatever the autonomy level. */
export function forbiddenByPolicy(action: ServerAction): boolean {
  return action.kind === "browser.open" && !isPublicHost(new URL(action.url).hostname);
}
