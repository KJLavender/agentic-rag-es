/**
 * LLM Wiki 查詢：依問題挑出要直接放進 context 的 wiki 頁（頁面由 scripts/build-wiki.ts 編好，存在同一個 index，kind = "wiki"）。
 *
 * 三種頁面：
 *   wiki-<doc>        每份文件一頁摘要
 *   wiki-e-<實體>     跨文件的實體頁（例如 qwen3.5:4b：哪些專案用它、各自做什麼）
 *   wiki-overview     所有文件的總覽與跨文件比較
 * 有 team 文件參與的頁面另外編一版（id 後面加 -team，acl 是 team），public 那版只用 public 文件編，
 * 所以 wiki 頁不會把 team 文件的內容帶給沒有權限的人。
 *
 * 挑頁（最多 MAX_PAGES 頁）：
 *   1. 全局題（「哪些」「各個」「分別」…）→ 總覽頁
 *   2. 兩個以上種子共同連到的「橋」實體 → 實體頁（多跳題要的通常就是它）
 *   3. 問題提到的實體 → 實體頁；名稱就是某份文件（專案名）→ 文件頁
 */
import { createHash } from "node:crypto";
import type { Client } from "@elastic/elasticsearch";
import { config } from "../config.js";
import type { ChunkDoc } from "../es/index.js";
import { loadGraph, normEntity, seedsOf, type Graph } from "./graph.js";
import { aclFilter, type Hit } from "./search.js";

export const OVERVIEW_PAGE = "wiki-overview";
export const TEAM_SUFFIX = "-team";
const MAX_PAGES = 3;
const MAX_CHARS = 12000;

/** 答案會散在很多份文件的問題。 */
export const GLOBAL_RE = /哪些|哪幾|各個|各自|各專案|每個|每一個|所有|分別|全部|總共|共有幾|比較|差別|差異/;

/** 頁面 id 要能被引用格式（英數和 -）比對到，中文名稱改用雜湊。 */
export function entityPageId(key: string): string {
  const ascii = key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const pure = /^[\x00-\x7f]+$/.test(key);
  return `wiki-e-${pure && ascii ? ascii : `${ascii ? `${ascii}-` : ""}${createHash("sha1").update(key).digest("hex").slice(0, 8)}`}`;
}

const docKey = (s: string) => normEntity(s).replace(/-/g, "");

/** 依問題排好要找的頁面（還沒管頁面存不存在、有沒有權限）。 */
export function pickPages(graph: Graph, seeds: string[], question: string): string[] {
  const out: string[] = [];
  const push = (id: string) => !out.includes(id) && out.push(id);
  if (GLOBAL_RE.test(question)) push(OVERVIEW_PAGE);
  const seedSet = new Set(seeds);
  const linked = new Map<string, Set<string>>();
  for (const e of graph.edges) {
    for (const [a, b] of [[e.s, e.t], [e.t, e.s]] as const) {
      if (seedSet.has(a) && !seedSet.has(b)) linked.set(b, (linked.get(b) ?? new Set()).add(a));
    }
  }
  const docsOf = (k: string) => new Set((graph.entities[k]?.chunks ?? []).map((c) => c.split("#")[0])).size;
  const bridges = [...linked].filter(([, s]) => s.size >= 2).sort((a, b) => b[1].size - a[1].size || docsOf(b[0]) - docsOf(a[0]));
  for (const [k] of bridges) push(entityPageId(k));
  const docs = new Set(Object.values(graph.entities).flatMap((e) => e.chunks.map((c) => c.split("#")[0])));
  const byKey = new Map([...docs].map((d) => [docKey(d), d]));
  for (const s of seeds) {
    const e = graph.entities[s];
    const doc = byKey.get(docKey(s)) ?? (e ? [e.name, ...e.aliases].map((n) => byKey.get(docKey(n))).find(Boolean) : undefined);
    if (doc) push(`wiki-${doc}`);
    push(entityPageId(s));
  }
  return out;
}

/** 回傳要放進 context 的 wiki 頁（已依權限過濾；同一頁有 team 版又看得到時用 team 版）。 */
export async function wikiLookup(es: Client, query: string, groups: string[]): Promise<{ hits: Hit[]; seeds: string[] }> {
  const g = loadGraph();
  const seeds = g ? seedsOf(query, g.keys) : [];
  const wanted = g ? pickPages(g.graph, seeds, query) : GLOBAL_RE.test(query) ? [OVERVIEW_PAGE] : [];
  if (!wanted.length) return { hits: [], seeds: [] };
  const res = await es.search<ChunkDoc>({
    index: config.esIndex,
    size: wanted.length * 2,
    query: { bool: { filter: [aclFilter(groups), { term: { kind: "wiki" } }, { terms: { doc_id: wanted.flatMap((id) => [id, id + TEAM_SUFFIX]) } }] } },
  });
  const byDoc = new Map(res.hits.hits.map((h) => [h._source!.doc_id, h._source!]));
  const hits: Hit[] = [];
  let total = 0;
  for (const id of wanted) {
    const c = byDoc.get(id + TEAM_SUFFIX) ?? byDoc.get(id);
    if (!c) continue;
    if (hits.length && total + c.content.length > MAX_CHARS) continue;
    total += c.content.length;
    const { embedding: _e, content_hash: _h, ingested_at: _i, acl: _a, ...rest } = c;
    hits.push({ ...rest, score: 0, via: "wiki" });
    if (hits.length >= MAX_PAGES) break;
  }
  return { hits, seeds: seeds.map((s) => g?.graph.entities[s]?.name ?? s) };
}
