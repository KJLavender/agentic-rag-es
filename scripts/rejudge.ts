/**
 * 用目前的評審設定（scripts/lib/judge.ts）重新評分已經跑過的 eval:e2e 結果，不重跑問答。
 * 評審規則改了（例如參考片段的字數上限）時，舊結果才能跟新結果放在一起比。
 *
 *   npx tsx scripts/rejudge.ts results/e2e-a.json results/e2e-b.json [--judge qwen3.5:9b]
 *
 * 參考片段：結果檔有 sources 就用它；舊結果檔沒有，就用 trace 裡引用查核通過的 id（沒引用時用整個 context），
 * 從結果檔對應的 index 撈回內容。輸出 <原檔名>.rejudged-<評審>.json，並印出每個檔案的答對率。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { config } from "../src/config.js";
import { esClient, type ChunkDoc } from "../src/es/index.js";
import { loadGolden } from "./lib/golden.js";
import { judgeAnswer, type Judgement } from "./lib/judge.js";

const args = process.argv.slice(2);
const ji = args.indexOf("--judge");
const judgeModel = ji >= 0 ? args.splice(ji, 2)[1] : "claude";
const es = esClient("search");

interface Saved {
  id: string;
  question: string;
  answer: string;
  sources?: string[];
  judge: Judgement;
  trace: { context: string[]; verify?: { cited: string[] } };
}

for (const file of args) {
  const out = file.replace(/\.json$/, `.rejudged-${judgeModel.replace(/[^\w.-]/g, "_")}.json`);
  if (existsSync(out)) {
    console.log(`${file}｜已經重評過，跳過`);
    continue;
  }
  const res = JSON.parse(readFileSync(file, "utf8")) as { golden?: string; questions: Saved[] };
  // 檔名裡有 index 名稱（rag-chunks-wiki 要比 rag-chunks 先比）
  const index = /-(rag-chunks-[a-z0-9]+)-\d{4}-/.exec(file)?.[1] ?? config.esIndex;
  const goldenFile = /e2e-golden-graph/.test(file) ? "eval/golden-graph.json" : /e2e-golden-files/.test(file) ? "eval/golden-files.json" : "eval/golden.json";
  const golden = new Map(loadGolden("all", goldenFile).questions.map((q) => [q.id, q]));
  let correct = 0;
  let unsupported = 0;
  for (const s of res.questions) {
    const q = golden.get(s.id);
    if (!q) throw new Error(`${file}：golden 裡找不到 ${s.id}`);
    const ids = s.sources ?? (s.trace.verify?.cited.length ? s.trace.verify.cited : s.trace.context);
    const hits = ids.length ? await es.search<ChunkDoc>({ index, size: ids.length, query: { terms: { chunk_id: ids } } }) : null;
    const byId = new Map((hits?.hits.hits ?? []).map((h) => [h._source!.chunk_id, h._source!.content]));
    const sources = ids.filter((id) => byId.has(id)).map((id) => ({ id, content: byId.get(id)! }));
    const before = s.judge.correct;
    s.judge = await judgeAnswer(q, s.answer, sources, judgeModel);
    correct += Number(s.judge.correct);
    unsupported += Number(s.judge.unsupported);
    if (before !== s.judge.correct) process.stderr.write(`${s.id}：${before ? "對" : "錯"} → ${s.judge.correct ? "對" : "錯"}\n`);
  }
  writeFileSync(out, JSON.stringify(res, null, 1));
  const n = res.questions.length;
  console.log(`${file}｜答對 ${correct}/${n}（${((correct / n) * 100).toFixed(0)}%）｜無據 ${unsupported}/${n}`);
}
process.exit(0);
