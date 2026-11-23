import { test } from "node:test";
import assert from "node:assert/strict";
import { normEntity, rankChunks, seedsOf, type Graph } from "../src/retrieval/graph.js";

const graph: Graph = {
  entities: {
    "japan-trip-bot": { name: "japan-trip-bot", type: "project", aliases: [], chunks: ["jtb#1", "jtb#21"] },
    aiops: { name: "AIOps", type: "project", aliases: ["AIOps HomeLab"], chunks: ["aiops#3", "aiops#17"] },
    aiopsv2: { name: "AIOps v2", type: "project", aliases: [], chunks: ["v2#28"] },
    "qwen3.5:4b": { name: "qwen3.5:4b", type: "model", aliases: [], chunks: ["jtb#21", "aiops#17", "v2#28"] },
    ntfy: { name: "ntfy", type: "tool", aliases: [], chunks: ["aiops#3"] },
  },
  edges: [
    { s: "japan-trip-bot", t: "qwen3.5:4b", r: "預設模型", chunk: "jtb#21" },
    { s: "aiops", t: "qwen3.5:4b", r: "情境模擬 7/7 通過", chunk: "aiops#17" },
    { s: "aiops", t: "ntfy", r: "推播", chunk: "aiops#3" },
    { s: "aiopsv2", t: "qwen3.5:4b", r: "使用", chunk: "v2#28" },
  ],
};
const keys: [string, string][] = Object.entries(graph.entities)
  .flatMap(([k, e]) => [k, normEntity(e.name), ...e.aliases.map(normEntity)].map((a) => [a, k] as [string, string]))
  .sort((a, b) => b[0].length - a[0].length);

test("seedsOf：長名稱先比對，「AIOps v2」不會同時算成「AIOps」", () => {
  assert.deepEqual(seedsOf("AIOps v2 用什麼模型？", keys), ["aiopsv2"]);
  assert.deepEqual(seedsOf("AIOps HomeLab 用 ntfy 做什麼", keys).sort(), ["aiops", "ntfy"]);
  assert.deepEqual(seedsOf("今天天氣如何", keys), []);
});

test("rankChunks：兩個種子共同連到的「橋」所在的片段分數最高（多跳題）", () => {
  const s = rankChunks(graph, ["japan-trip-bot", "aiops"]);
  const top = [...s].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id).sort();
  assert.deepEqual(top, ["aiops#17", "jtb#21"]);
  assert.ok(s.get("aiops#17")! > s.get("aiops#3")!);
});

test("rankChunks：單一種子時，連到它的每份文件都會被找到（全局題）", () => {
  const s = rankChunks(graph, ["qwen3.5:4b"]);
  assert.deepEqual([...s.keys()].sort(), ["aiops#17", "jtb#21", "v2#28"]);
});
