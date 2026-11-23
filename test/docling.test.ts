import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeTables, tableMarkdown } from "../src/ingest/docling.js";
import { chunkPages } from "../src/ingest/page-chunk.js";
import type { PdfPage } from "../src/ingest/pdf.js";

const rows = [
  ["狀況", "處理方式"],
  ["快照失敗", "重試一次；仍失敗則以 PagerDuty 通知值班 DBA。"],
  ["磁碟空間不足", "先清除超過 14 天的快照，再擴充磁碟。"],
];

test("tableMarkdown：轉成 Markdown 表格；太長就依列切開，每段都有表頭", () => {
  assert.deepEqual(tableMarkdown(rows, "", 1000), ["| 狀況 | 處理方式 |\n|---|---|\n| 快照失敗 | 重試一次；仍失敗則以 PagerDuty 通知值班 DBA。 |\n| 磁碟空間不足 | 先清除超過 14 天的快照，再擴充磁碟。 |"]);
  const parts = tableMarkdown(rows, "表 3", 70);
  assert.equal(parts.length, 2);
  for (const p of parts) assert.ok(p.startsWith("表 3\n| 狀況 | 處理方式 |\n|---|---|\n"));
});

test("mergeTables：表格範圍裡交錯的 pdf.js 行換成一行表格，放在原本的位置；表格外的行不動", () => {
  const line = (text: string, y: number) => ({ text, box: [0.1, y, 0.9, y + 0.02] as [number, number, number, number], size: 0.012 });
  const pages: PdfPage[] = [
    { page: 1, lines: [line("6. 異常處理", 0.1), line("狀況 處理方式快照失敗（state 為 FAILED 或重試一次", 0.2), line("PARTIAL）", 0.23), line("注意：不可刪除 7 天內的快照。", 0.5)] },
  ];
  const merged = mergeTables(pages, [{ page: 1, box: [0.09, 0.19, 0.91, 0.3], rows, caption: "" }], 1000);
  assert.deepEqual(merged[0].lines.map((l) => l.text.split("\n")[0]), ["6. 異常處理", "| 狀況 | 處理方式 |", "注意：不可刪除 7 天內的快照。"]);
  assert.deepEqual(merged[0].lines[1].box, [0.09, 0.19, 0.91, 0.3]);
  // 切塊後表格自成幾行，不會跟上一行黏在一起
  const [chunk] = chunkPages(merged, "page", 600);
  assert.match(chunk.content, /異常處理\n\| 狀況 \| 處理方式 \|\n\|---\|---\|\n\| 快照失敗 \|/);
});
