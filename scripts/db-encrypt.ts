/**
 * 把 SQLite（對話、回饋、稽核紀錄）改成加密的檔案。先關掉 server 再跑。
 *
 *   npm run db:encrypt
 *
 * - .env.local 沒有 DB_KEY 就產生一把隨機金鑰寫進去（不進 git）。金鑰掉了，資料就打不開，要另外備份。
 * - 已經加密的檔案不會再處理；用的是 SQLite3MultipleCiphers 的預設加密（ChaCha20-Poly1305）。
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { config } from "../src/config.js";

const path = config.dbPath;
if (!existsSync(path)) throw new Error(`找不到 ${path}；server 第一次啟動時會建立`);

let key = config.dbKey;
if (!key) {
  key = randomBytes(32).toString("hex");
  const lines = existsSync(".env.local") ? readFileSync(".env.local", "utf8").split("\n").filter((l) => l && !l.startsWith("DB_KEY=")) : [];
  writeFileSync(".env.local", [...lines, `DB_KEY=${key}`].join("\n") + "\n");
  console.log("已產生 DB_KEY 寫進 .env.local（請另外備份：金鑰掉了資料就打不開）");
}

const plain = new Database(path);
let encrypted = false;
try {
  plain.prepare("SELECT count(*) FROM sqlite_master").get();
} catch {
  encrypted = true;
}
if (encrypted) {
  plain.close();
  const check = new Database(path);
  check.pragma(`key='${key}'`);
  check.prepare("SELECT count(*) FROM sqlite_master").get();
  check.close();
  console.log(`${path} 已經是加密的，金鑰正確，不用處理`);
  process.exit(0);
}
// rekey 不能在 WAL 模式下做：先切回 DELETE、把 WAL 寫回主檔
plain.pragma("wal_checkpoint(TRUNCATE)");
plain.pragma("journal_mode = DELETE");
plain.pragma(`rekey='${key}'`);
plain.close();

const db = new Database(path);
db.pragma(`key='${key}'`);
const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number };
db.pragma("journal_mode = WAL");
db.close();
console.log(`已加密 ${path}（${tables.n} 個資料表）`);
