/**
 * 管理頁的「使用狀況」：從 SQLite 的問答紀錄算出來，不另外收集資料。
 *
 * - 缺口：答不出來（查核結果 no_answer）、被決策層當成範圍外擋下、或被按 👎 的問題，依問題文字合併計數。
 *   商用 RAG 的「content gap」報告：這些是該補文件的地方。
 * - 文件使用：每份文件被引用幾次、被 👎 的回答引用幾次。
 * - 過期文件：updated_at（沒有就用匯入時間）超過 staleDays 天，列出負責人。
 * - 評測候選題：👎 的問題轉成 golden.json 格式，補上必要重點和證據句後就能加進評測。
 */
import type { Passage, Trace } from "../shared/ui.js";

export interface AnswerRow {
  messageId: number;
  userId: string;
  question: string;
  answer: string;
  createdAt: number;
  latencyMs: number | null;
  verifyStatus: string | null;
  trace: Trace | null;
  sources: Passage[] | null;
  rating: number | null;
  comment: string | null;
}

export type GapReason = "no_answer" | "out_of_scope" | "thumbs_down";

export interface Insights {
  days: number;
  totals: {
    questions: number;
    users: number;
    noAnswer: number;
    blocked: number;
    warned: number;
    up: number;
    down: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
  };
  daily: { day: string; questions: number; noAnswer: number; down: number }[];
  gaps: { question: string; count: number; reasons: GapReason[]; lastAt: number; messageId: number }[];
  docs: { docId: string; title: string; cited: number; citedInDown: number }[];
  feedback: { messageId: number; question: string; answer: string; comment: string | null; rating: number; createdAt: number; cited: string[] }[];
}

/** 合併問題用：去掉空白、標點、大小寫差異。 */
export const normQuestion = (q: string) => q.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function gapReasons(r: AnswerRow): GapReason[] {
  const out: GapReason[] = [];
  if (r.verifyStatus === "no_answer") out.push("no_answer");
  const d = r.trace?.decision;
  if (d && !d.proceed && d.decision?.intent === "out_of_scope") out.push("out_of_scope");
  if (r.rating === -1) out.push("thumbs_down");
  return out;
}

export function computeInsights(rows: AnswerRow[], days: number): Insights {
  const lat = rows.map((r) => r.latencyMs ?? 0).filter((x) => x > 0).sort((a, b) => a - b);
  const totals = {
    questions: rows.length,
    users: new Set(rows.map((r) => r.userId)).size,
    noAnswer: rows.filter((r) => r.verifyStatus === "no_answer").length,
    blocked: rows.filter((r) => r.trace?.decision && !r.trace.decision.proceed).length,
    warned: rows.filter((r) => r.verifyStatus === "warn").length,
    up: rows.filter((r) => r.rating === 1).length,
    down: rows.filter((r) => r.rating === -1).length,
    avgLatencyMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : 0,
    p95LatencyMs: lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))] : 0,
  };

  const daily = new Map<string, Insights["daily"][number]>();
  for (const r of rows) {
    const d = daily.get(day(r.createdAt)) ?? { day: day(r.createdAt), questions: 0, noAnswer: 0, down: 0 };
    d.questions++;
    if (r.verifyStatus === "no_answer") d.noAnswer++;
    if (r.rating === -1) d.down++;
    daily.set(d.day, d);
  }

  const gaps = new Map<string, Insights["gaps"][number]>();
  for (const r of rows) {
    const reasons = gapReasons(r);
    if (!reasons.length) continue;
    const key = normQuestion(r.question);
    const g = gaps.get(key) ?? { question: r.question, count: 0, reasons: [], lastAt: 0, messageId: r.messageId };
    g.count++;
    for (const x of reasons) if (!g.reasons.includes(x)) g.reasons.push(x);
    if (r.createdAt > g.lastAt) Object.assign(g, { lastAt: r.createdAt, question: r.question, messageId: r.messageId });
    gaps.set(key, g);
  }

  const docs = new Map<string, Insights["docs"][number]>();
  for (const r of rows) {
    for (const s of new Map((r.sources ?? []).map((p) => [p.id.split("#")[0], p])).values()) {
      const id = s.id.split("#")[0];
      const d = docs.get(id) ?? { docId: id, title: s.title, cited: 0, citedInDown: 0 };
      d.cited++;
      if (r.rating === -1) d.citedInDown++;
      docs.set(id, d);
    }
  }

  return {
    days,
    totals,
    daily: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
    gaps: [...gaps.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, 50),
    docs: [...docs.values()].sort((a, b) => b.cited - a.cited),
    feedback: rows
      .filter((r) => r.rating !== null)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50)
      .map((r) => ({
        messageId: r.messageId,
        question: r.question,
        answer: r.answer,
        comment: r.comment,
        rating: r.rating!,
        createdAt: r.createdAt,
        cited: (r.sources ?? []).map((s) => s.id),
      })),
  };
}

/** 👎 的問題 → golden.json 格式的候選題。points 和 evidence 要人補：模型答錯的題目，不能拿模型的回答當標準答案。 */
export function evalCandidates(rows: AnswerRow[]) {
  const seen = new Set<string>();
  return rows
    .filter((r) => r.rating === -1 && !seen.has(normQuestion(r.question)) && seen.add(normQuestion(r.question)))
    .map((r) => ({
      id: `fb${r.messageId}`,
      split: "tune",
      type: "feedback",
      question: r.question,
      points: [] as string[],
      evidence: [] as { doc: string; text: string }[],
      _todo: "補上必要重點（points）和證據句（evidence），確認後再移到 eval/golden.json",
      _comment: r.comment,
      _answer: r.answer,
      _cited: (r.sources ?? []).map((s) => s.id),
    }));
}

export interface StaleDoc {
  docId: string;
  title: string;
  owner?: string;
  updatedAt?: string;
  ingestedAt: string;
  ageDays: number;
}

/** 文件多久沒更新：有 updated_at 用它，沒有就用匯入時間（比較寬鬆）。wiki 頁不算。 */
export function staleDocs(docs: { docId: string; title: string; owner?: string; updatedAt?: string; ingestedAt: string }[], staleDays: number, now = Date.now()): StaleDoc[] {
  return docs
    .filter((d) => !d.docId.startsWith("wiki-"))
    .map((d) => ({ ...d, ageDays: Math.floor((now - Date.parse(d.updatedAt ?? d.ingestedAt)) / 86_400_000) }))
    .filter((d) => d.ageDays >= staleDays)
    .sort((a, b) => b.ageDays - a.ageDays);
}
