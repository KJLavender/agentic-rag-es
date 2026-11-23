/**
 * 連接器同步（命令列版；server 也會每 SYNC_INTERVAL_MIN 分鐘自動跑）。
 *
 *   npm run sync -- --add demo sources/demo-share "示範共用資料夾"   # 新增一個資料夾來源
 *   npm run sync                                                     # 同步全部啟用中的來源
 *   npm run sync -- --source demo                                    # 只同步一個
 *   npm run sync -- --list
 */
import { openDb } from "../src/db/index.js";
import { addSource, listSources, runSync } from "../src/connectors/run.js";

const args = process.argv.slice(2);
const db = openDb();

const add = args.indexOf("--add");
if (add >= 0) {
  const [id, root, name] = args.slice(add + 1);
  if (!id || !root) throw new Error('用法：npm run sync -- --add <id> <資料夾> "名稱"');
  addSource(db, { id, type: "folder", root, name: name ?? id, enabled: true });
  console.log(`已新增來源 ${id}：${root}`);
}

if (args.includes("--list")) {
  for (const s of listSources(db)) console.log(`${s.id}\t${s.type}\t${s.root}\t${s.items} 份\t上次 ${s.lastSyncAt ?? "—"}`);
  process.exit(0);
}

const si = args.indexOf("--source");
const results = await runSync(db, si >= 0 ? args[si + 1] : undefined, console.log);
for (const r of results) {
  console.log(`${r.sourceId}：新增 ${r.added}、更新 ${r.updated}、只改權限 ${r.aclChanged}、刪除 ${r.removed}、沒變 ${r.unchanged}${r.errors.length ? `、失敗 ${r.errors.length}` : ""}`);
  for (const e of r.errors) console.error(`  ${e.externalId}：${e.error}`);
}
process.exit(results.some((r) => r.errors.length) ? 1 : 0);
