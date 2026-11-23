import { test } from "node:test";
import assert from "node:assert/strict";
import { computeInsights, evalCandidates, staleDocs, type AnswerRow } from "../src/server/insights.js";

const row = (o: Partial<AnswerRow>): AnswerRow => ({
  messageId: 1,
  userId: "guest",
  question: "q",
  answer: "a",
  createdAt: Date.parse("2026-11-20T10:00:00Z"),
  latencyMs: 5000,
  verifyStatus: "ok",
  trace: null,
  sources: null,
  rating: null,
  comment: null,
  ...o,
});

test("computeInsights：缺口依問題文字合併（忽略空白和標點），列出原因", () => {
  const rows = [
    row({ messageId: 1, question: "Kafka 怎麼備份？", verifyStatus: "no_answer" }),
    row({ messageId: 2, question: "kafka怎麼備份", verifyStatus: "no_answer", rating: -1 }),
    row({ messageId: 3, question: "AIOps v2 有幾個測試？", rating: 1 }),
  ];
  const s = computeInsights(rows, 30);
  assert.equal(s.totals.questions, 3);
  assert.equal(s.totals.noAnswer, 2);
  assert.equal(s.totals.up, 1);
  assert.equal(s.totals.down, 1);
  assert.equal(s.gaps.length, 1);
  assert.equal(s.gaps[0].count, 2);
  assert.deepEqual(s.gaps[0].reasons.sort(), ["no_answer", "thumbs_down"]);
});

test("computeInsights：同一個回答引用同一份文件的多個片段，只算一次", () => {
  const p = (id: string) => ({ id, title: "AIOps", section: "", source: "", score: 0, via: "both", content: "" });
  const s = computeInsights([row({ sources: [p("aiops#1"), p("aiops#2")], rating: -1 })], 30);
  assert.deepEqual(s.docs, [{ docId: "aiops", title: "AIOps", cited: 1, citedInDown: 1 }]);
});

test("evalCandidates：只收 👎，同一題只收一次，points / evidence 留給人補", () => {
  const c = evalCandidates([row({ messageId: 7, question: "A？", rating: -1 }), row({ messageId: 8, question: "A?", rating: -1 }), row({ messageId: 9, rating: 1 })]);
  assert.equal(c.length, 1);
  assert.equal(c[0].id, "fb7");
  assert.deepEqual(c[0].points, []);
});

test("staleDocs：有 updated_at 用它，沒有用匯入時間；wiki 頁不算", () => {
  const now = Date.parse("2026-11-23T00:00:00Z");
  const docs = [
    { docId: "old", title: "舊", updatedAt: "2025-01-01", ingestedAt: "2026-11-01T00:00:00Z" },
    { docId: "new", title: "新", updatedAt: "2026-10-01", ingestedAt: "2026-11-01T00:00:00Z" },
    { docId: "wiki-old", title: "wiki", ingestedAt: "2020-01-01T00:00:00Z" },
  ];
  assert.deepEqual(staleDocs(docs, 180, now).map((d) => d.docId), ["old"]);
});
