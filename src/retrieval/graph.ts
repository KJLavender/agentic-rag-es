/**
 * GraphRAG 的 local search：從問題提到的實體出發，沿著知識圖譜的關係找相連的片段。
 * 圖由 scripts/build-graph.ts 建好（data/graph.json）；這裡只決定「要哪些片段」，片段本身仍由 ES 依權限撈，
 * 所以圖譜不會讓人看到沒有權限的內容。
 *
 * 計分（同一個片段可以累加）：
 *   問題裡提到的實體（種子）出現在這個片段 → +1
 *   這個片段寫了「種子 —關係→ 其他實體」→ +2
 *   這個片段寫了「種子 —關係→ 橋」，而且「橋」同時連到另一個種子 → +3
 *     （多跳題：「japan-trip-bot 預設的模型在 AIOps 拿幾分」，兩個種子共同連到 qwen3.5:4b）
 * 同一份文件最多取 2 個片段，讓「哪些專案…」這種全局題能涵蓋到不同文件。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { Client } from "@elastic/elasticsearch";
import { config } from "../config.js";
import type { ChunkDoc } from "../es/index.js";
import { aclFilter, type Hit } from "./search.js";

export interface Graph {
  entities: Record<string, { name: string; type: string; aliases: string[]; chunks: string[] }>;
  edges: { s: string; t: string; r: string; chunk: string }[];
}

/** 比對實體名稱用：全形轉半形、小寫、去掉空白和常見標點。 */
export const normEntity = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s`*_"'“”「」()（）]/g, "");

let cache: { mtime: number; graph: Graph; keys: [string, string][] } | null = null;
/** 讀 data/graph.json（檔案改了才重讀）；keys 是「名稱或別名 → 實體 key」，長的在前。 */
export function loadGraph(): typeof cache {
  const path = config.graphPath;
  if (!existsSync(path)) return null;
  const mtime = statSync(path).mtimeMs;
  if (cache?.mtime === mtime) return cache;
  const graph = JSON.parse(readFileSync(path, "utf8")) as Graph;
  // 名稱和別名 → 實體 key；長的先比，避免「aiops」先吃掉「aiopsv2」
  const keys: [string, string][] = [];
  for (const [k, e] of Object.entries(graph.entities)) for (const a of new Set([k, normEntity(e.name), ...e.aliases.map(normEntity)])) keys.push([a, k]);
  keys.sort((a, b) => b[0].length - a[0].length);
  cache = { mtime, graph, keys };
  return cache;
}

/** 問題裡提到哪些實體。純英數的名稱至少 3 個字，避免「v2」「es」這種短字到處命中。 */
export function seedsOf(query: string, keys: [string, string][]): string[] {
  let q = normEntity(query);
  const seeds: string[] = [];
  for (const [name, key] of keys) {
    const minLen = /^[\x00-\x7f]+$/.test(name) ? 3 : 2;
    if (name.length < minLen || !q.includes(name)) continue;
    if (!seeds.includes(key)) seeds.push(key);
    q = q.split(name).join(" "); // 已經比對到的字拿掉，短名稱不會再從長名稱裡命中
  }
  return seeds;
}

export function rankChunks(graph: Graph, seeds: string[]): Map<string, number> {
  const score = new Map<string, number>();
  const add = (id: string, n: number) => score.set(id, (score.get(id) ?? 0) + n);
  const seedSet = new Set(seeds);
  for (const s of seeds) for (const id of graph.entities[s]?.chunks ?? []) add(id, 1);
  // 每個鄰居連到幾個不同的種子：≥ 2 就是多跳的「橋」
  const linked = new Map<string, Set<string>>();
  for (const e of graph.edges) {
    for (const [a, b] of [[e.s, e.t], [e.t, e.s]] as const) {
      if (seedSet.has(a) && !seedSet.has(b)) linked.set(b, (linked.get(b) ?? new Set()).add(a));
    }
  }
  for (const e of graph.edges) {
    const touches = seedSet.has(e.s) || seedSet.has(e.t);
    if (!touches) continue;
    const other = seedSet.has(e.s) ? e.t : e.s;
    const bridge = !seedSet.has(other) && (linked.get(other)?.size ?? 0) >= 2;
    add(e.chunk, bridge ? 3 : 2);
  }
  return score;
}

/** 回傳圖譜推薦的片段（已依權限過濾），以及比對到的實體（trace 用）。 */
export async function graphSearch(es: Client, query: string, k: number, groups: string[]): Promise<{ hits: Hit[]; seeds: string[] }> {
  const g = loadGraph();
  if (!g) return { hits: [], seeds: [] };
  const seeds = seedsOf(query, g.keys);
  if (!seeds.length) return { hits: [], seeds: [] };
  const ranked = [...rankChunks(g.graph, seeds)].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { hits: [], seeds };
  const res = await es.search<ChunkDoc>({
    index: config.esIndex,
    size: Math.min(ranked.length, 60),
    query: { bool: { filter: [aclFilter(groups), { terms: { chunk_id: ranked.slice(0, 60).map(([id]) => id) } }] } },
  });
  const byId = new Map(res.hits.hits.map((h) => [h._source!.chunk_id, h._source!]));
  const perDoc = new Map<string, number>();
  const hits: Hit[] = [];
  for (const [id, s] of ranked) {
    const c = byId.get(id);
    if (!c) continue; // 沒權限或已經不在 index
    const n = perDoc.get(c.doc_id) ?? 0;
    if (n >= 2) continue;
    perDoc.set(c.doc_id, n + 1);
    const { embedding: _e, content_hash: _h, ingested_at: _i, acl: _a, ...rest } = c;
    hits.push({ ...rest, score: s, via: "graph" });
    if (hits.length >= k) break;
  }
  return { hits, seeds: seeds.map((s) => g.graph.entities[s]?.name ?? s) };
}
