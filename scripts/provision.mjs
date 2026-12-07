import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const shopId = arg("shop");
const shopName = arg("name");
const username = arg("username");
const password = arg("password");
const remote = process.argv.includes("--remote");

if (!shopId || !shopName || !username || !password) {
  console.error("Usage: npm run provision -- --shop <id> --name <name> --username <name> --password <strong-password> [--remote]");
  process.exit(1);
}
if (password.length < 12) {
  console.error("Password must be at least 12 characters.");
  process.exit(1);
}

const iterations = 120000;
const salt = crypto.randomBytes(16);
const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
const passwordHash = `pbkdf2$${iterations}$${salt.toString("hex")}$${hash.toString("hex")}`;
const accountId = crypto.randomBytes(12).toString("hex");
const sql = [
  `INSERT OR IGNORE INTO shops (id,name,address,logo_initials,is_open) VALUES ('${shopId.replace(/'/g,"''")}','${shopName.replace(/'/g,"''")}','','${shopName.slice(0,2).toUpperCase().replace(/'/g,"''")}',1);`,
  `INSERT OR REPLACE INTO shopkeeper_accounts (id,shop_id,username,password_hash) VALUES ('${accountId}','${shopId.replace(/'/g,"''")}','${username.toLowerCase().replace(/'/g,"''")}','${passwordHash}');`
].join("\n");

const tempFile = path.join(os.tmpdir(), `queuelite-provision-${process.pid}.sql`);
fs.writeFileSync(tempFile, sql, "utf8");
const args = ["wrangler","d1","execute","queuelite-db",remote?"--remote":"--local","--file",tempFile];
const executable = process.platform === "win32" ? "npx.cmd" : "npx";
const result = spawnSync(executable, args, { stdio:"inherit", shell:false });
fs.unlinkSync(tempFile);
if (result.status !== 0) process.exit(result.status || 1);
console.log(`Provisioned shopkeeper '${username}' for shop '${shopId}'.`);
