import { test } from "node:test";
import assert from "node:assert/strict";
import type { Graph } from "../src/retrieval/graph.js";
import { entityPageId, OVERVIEW_PAGE, pickPages } from "../src/retrieval/wiki.js";

const graph: Graph = {
  entities: {
    "japan-trip-bot": { name: "japan-trip-bot", type: "project", aliases: [], chunks: ["japan-trip-bot#1", "japan-trip-bot#21"] },
    aiops: { name: "AIOps", type: "project", aliases: ["AIOps HomeLab"], chunks: ["aiops#3", "aiops#17"] },
    "qwen3.5:4b": { name: "qwen3.5:4b", type: "model", aliases: [], chunks: ["japan-trip-bot#21", "aiops#17"] },
    ntfy: { name: "ntfy", type: "tool", aliases: [], chunks: ["aiops#3"] },
  },
  edges: [
    { s: "japan-trip-bot", t: "qwen3.5:4b", r: "預設模型", chunk: "japan-trip-bot#21" },
    { s: "aiops", t: "qwen3.5:4b", r: "情境模擬 7/7 通過", chunk: "aiops#17" },
    { s: "aiops", t: "ntfy", r: "推播", chunk: "aiops#3" },
  ],
};

test("entityPageId：只用英數和 -，中文名稱改用雜湊，引用格式才比對得到", () => {
  assert.equal(entityPageId("qwen3.5:4b"), "wiki-e-qwen3-5-4b");
  assert.match(entityPageId("黑名單"), /^wiki-e-[0-9a-f]{8}$/);
  assert.match(`[${entityPageId("Power BI 報表")}#0]`, /^\[[A-Za-z0-9][A-Za-z0-9-]*#\d+\]$/);
});

test("pickPages：多跳題先給兩個種子共同連到的「橋」實體頁，再給種子自己的文件頁", () => {
  const pages = pickPages(graph, ["japan-trip-bot", "aiops"], "japan-trip-bot 預設用的模型，在 AIOps 的情境模擬拿到幾分？");
  assert.equal(pages[0], entityPageId("qwen3.5:4b"));
  assert.ok(pages.includes("wiki-japan-trip-bot") && pages.includes("wiki-aiops"));
  assert.ok(!pages.includes(OVERVIEW_PAGE));
});

test("pickPages：全局題加總覽頁；沒有實體也照樣給總覽", () => {
  assert.deepEqual(pickPages(graph, [], "各個專案分別有多少個自動化測試？"), [OVERVIEW_PAGE]);
  assert.deepEqual(pickPages(graph, ["qwen3.5:4b"], "哪些專案用 qwen3.5:4b？").slice(0, 2), [OVERVIEW_PAGE, entityPageId("qwen3.5:4b")]);
  assert.deepEqual(pickPages(graph, [], "今天天氣如何"), []);
});
