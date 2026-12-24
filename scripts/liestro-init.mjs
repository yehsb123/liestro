// Writes the settings of a new Liestro server, with keys of its own, to a file only its owner can read:
//   node scripts/liestro-init.mjs /etc/liestro/server.env /var/lib/liestro
// It never changes a file that is there, because its keys may be the only ones that open what was saved.
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const [file, stateDir, ...more] = process.argv.slice(2);
if (!file || !stateDir || more.length > 0 || !isAbsolute(stateDir) || /[\s"'\\#$]/.test(stateDir)) {
  console.error("use: node scripts/liestro-init.mjs <settings file> </absolute/state/folder>");
  process.exit(1);
}

const KEYS = ["USER", "AGENT", "SYSTEM", "WORKER", "GRANT", "ISOLATION", "VAULT", "LINK", "BACKUP"];
const lines = [
  "# Whoever reads this file can act as this server. Keep a copy of VAULT and BACKUP somewhere else:",
  "# without them neither the saved credentials nor a backup can be opened.",
  ...KEYS.map((name) => `LIESTRO_KEY_${name}=${randomBytes(32).toString("hex")}`),
  `LIESTRO_INSTALLATION_ID=${randomUUID()}`,
  `LIESTRO_STATE_DIR=${stateDir}`,
  "LIESTRO_SANDBOX=bwrap",
  "# Fill this in. The other settings are explained in .env.example.",
  "DATABASE_URL=",
  "# A name of your choice for the first start, to add your phone. Empty it after that.",
  "LIESTRO_PAIR_OWNER=",
  "",
];

try {
  writeFileSync(file, lines.join("\n"), { flag: "wx", mode: 0o600 });
} catch (error) {
  console.error(error.code === "EEXIST" ? `${file} is already there and was not changed` : `not written: ${error.message}`);
  process.exit(1);
}
console.log(`${file} was written. Set DATABASE_URL and LIESTRO_PAIR_OWNER in it, then see docs/INSTALL_SERVER.md.`);
