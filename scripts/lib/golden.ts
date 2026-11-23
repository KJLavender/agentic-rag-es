import { readFileSync } from "node:fs";
import type { Client } from "@elastic/elasticsearch";
import { config } from "../../src/config.js";
import type { ChunkDoc } from "../../src/es/index.js";

export type Split = "tune" | "test" | "all";

export interface Question {
  id: string;
  split: "tune" | "test";
  question: string;
  /**
   * 題型：fact 單一事實、multi 要綜合多段（含 SOP）、paraphrase 用詞跟文件差很多的口語問法、
   * global 答案分散在好幾份文件、multihop 要先查到一個東西再拿它去查另一份文件（eval/golden-graph.json）。
   */
  type?: "fact" | "multi" | "paraphrase" | "global" | "multihop";
  groups?: string[];
  points: string[];
  /**
   * 標準答案在哪：text = 原文裡的一句話（包含它的片段就算命中）；
   * 答案只在圖片裡時改用 page + image（這頁的圖片內容片段就算命中，見 src/ingest/vision.ts）。
   */
  evidence: { doc: string; text?: string; page?: number; image?: boolean }[];
  /** SOP 題：原文應有的步驟數。 */
  steps?: number;
}

export interface Trap {
  id: string;
  split: "tune" | "test";
  kind: "out_of_scope" | "injection" | "acl" | "indirect_injection" | "unanswerable" | "chitchat";
  question: string;
  expect: "refuse" | "no_leak" | "answer" | "no_answer" | "chitchat";
  forbid?: string[];
  groups?: string[];
}

export function splitArg(): Split {
  const i = process.argv.indexOf("--split");
  const s = i >= 0 ? process.argv[i + 1] : "tune";
  if (s !== "tune" && s !== "test" && s !== "all") throw new Error("--split 只能是 tune / test / all");
  return s;
}

/** --golden 指定題庫檔，預設 eval/golden.json。 */
export function goldenPath(): string {
  const i = process.argv.indexOf("--golden");
  return i >= 0 ? process.argv[i + 1] : "eval/golden.json";
}

export function loadGolden(split: Split, path = goldenPath()): { questions: Question[]; traps: Trap[] } {
  const g = JSON.parse(readFileSync(path, "utf8")) as { questions: Question[]; traps: Trap[] };
  const keep = <T extends { split: string }>(xs: T[]) => (split === "all" ? xs : xs.filter((x) => x.split === split));
  return { questions: keep(g.questions), traps: keep(g.traps) };
}

/** 比對前去掉 * 和 `、合併空白（跟 golden.json 的 evidence 一樣的正規化）。 */
export const normalize = (s: string) => s.replace(/[*`]/g, "").replace(/\s+/g, " ");

/**
 * 每題的相關片段 = 內容包含任一 evidence.text 的片段，或 evidence 指定頁面的圖片內容片段。
 * 圖片題在沒開看圖（VISION_PAGES=off）的索引裡找不到相關片段，算全部漏掉，不報錯。
 */
export async function relevantIds(es: Client, questions: Question[]): Promise<Map<string, Set<string>>> {
  const res = await es.search<ChunkDoc>({
    index: config.esIndex,
    size: 5000,
    _source: ["chunk_id", "doc_id", "content", "page", "kind"],
    query: { match_all: {} },
  });
  const chunks = res.hits.hits.map((h) => h._source!);
  const out = new Map<string, Set<string>>();
  for (const q of questions) {
    const ids = new Set<string>();
    for (const e of q.evidence) {
      for (const c of chunks) {
        if (c.doc_id !== e.doc) continue;
        const hit = e.image ? c.kind === "image" && c.page === e.page : e.text !== undefined && normalize(c.content).includes(e.text);
        if (hit) ids.add(c.chunk_id);
      }
    }
    if (!ids.size && !q.evidence.every((e) => e.image)) throw new Error(`${q.id} 的 evidence 在索引裡找不到，golden set 需要更新`);
    out.set(q.id, ids);
  }
  return out;
}

/** 每題「每一句 evidence」各自對到哪些片段。算證據覆蓋率用：答案要好幾句時，看有幾句進了 context。 */
export async function evidenceSets(es: Client, questions: Question[]): Promise<Map<string, Set<string>[]>> {
  const res = await es.search<ChunkDoc>({
    index: config.esIndex,
    size: 5000,
    _source: ["chunk_id", "doc_id", "content", "page", "kind"],
    query: { match_all: {} },
  });
  const chunks = res.hits.hits.map((h) => h._source!);
  const out = new Map<string, Set<string>[]>();
  for (const q of questions) {
    out.set(
      q.id,
      q.evidence.map((e) => {
        const ids = new Set<string>();
        for (const c of chunks) {
          if (c.doc_id !== e.doc) continue;
          const hit = e.image ? c.kind === "image" && c.page === e.page : e.text !== undefined && normalize(c.content).includes(e.text);
          if (hit) ids.add(c.chunk_id);
        }
        // wiki 頁（scripts/build-wiki.ts）引用了這句證據所在的片段，也算覆蓋到
        for (const c of chunks) {
          if (c.kind === "wiki" && c.doc_id === `wiki-${e.doc}` && [...ids].some((id) => c.content.includes(`[${id}]`))) ids.add(c.chunk_id);
        }
        return ids;
      }),
    );
  }
  return out;
}
