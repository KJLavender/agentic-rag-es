/**
 * 用 Docling（IBM 開源的文件版面分析，scripts/docling/convert.py）把 PDF 裡的表格抽成結構化的列和欄。
 *
 * pdf.js 是一行一行抽文字，表格的儲存格換行時會交錯（「不可刪除 7 天內的快磁碟空間不足照」）。
 * 這裡把落在表格範圍裡的 pdf.js 行拿掉，在同一個位置換成一行 Markdown 表格：
 * 閱讀順序、章節標題、證據截圖的框線（整個表格）都保留。太長的表格依列切開，每段都重複表頭。
 *
 * 需要本機的 Docling 環境（DOCLING_PYTHON）；沒裝或失敗時退回 pdf.js 的結果，不讓匯入失敗。
 * 只在本機執行，corpus-local 的真實文件不會送出去。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "../config.js";
import type { Box, PageLine, PdfPage } from "./pdf.js";

export interface DoclingTable {
  page: number;
  box: Box;
  rows: string[][];
  caption: string;
}

const run = promisify(execFile);

export function doclingAvailable(): boolean {
  return config.documentParser !== "pdfjs" && existsSync(config.doclingPython);
}

/** 跑 Docling，回傳每個表格的頁碼、位置和儲存格。沒裝或出錯回傳 null。 */
export async function doclingTables(pdfPath: string): Promise<DoclingTable[] | null> {
  if (!doclingAvailable()) {
    if (config.documentParser === "docling") throw new Error(`DOCUMENT_PARSER=docling，但找不到 ${config.doclingPython}`);
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), "docling-"));
  try {
    const out = join(dir, "out.json");
    await run(config.doclingPython, ["scripts/docling/convert.py", pdfPath, out], {
      timeout: 15 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, HF_HUB_DISABLE_SYMLINKS_WARNING: "1", PYTHONIOENCODING: "utf-8" },
    });
    const j = JSON.parse(readFileSync(out, "utf8")) as { items: { type: string; page: number; box: Box; rows?: string[][]; caption?: string }[] };
    return j.items.filter((i) => i.type === "table" && i.rows?.length).map((i) => ({ page: i.page, box: i.box, rows: i.rows!, caption: i.caption ?? "" }));
  } catch (e) {
    if (config.documentParser === "docling") throw e;
    console.warn(`[docling] ${pdfPath} 失敗，改用 pdf.js 的結果：${(e as Error).message.slice(0, 200)}`);
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cell = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "／").trim();

/** 列 → Markdown 表格；超過 maxChars 就依列切成好幾段，每段都有表頭。 */
export function tableMarkdown(rows: string[][], caption: string, maxChars: number): string[] {
  const [head, ...body] = rows.map((r) => r.map(cell));
  const header = [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`].join("\n");
  const title = caption ? `${cell(caption)}\n` : "";
  const parts: string[] = [];
  let cur: string[] = [];
  for (const r of body) {
    const line = `| ${r.join(" | ")} |`;
    if (cur.length && title.length + header.length + cur.join("\n").length + line.length > maxChars) {
      parts.push(cur.join("\n"));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length || !parts.length) parts.push(cur.join("\n"));
  return parts.map((p) => `${title}${header}${p ? `\n${p}` : ""}`);
}

const inside = (l: PageLine, b: Box) => {
  const cx = (l.box[0] + l.box[2]) / 2;
  const cy = (l.box[1] + l.box[3]) / 2;
  const pad = 0.01;
  return cx >= b[0] - pad && cx <= b[2] + pad && cy >= b[1] - pad && cy <= b[3] + pad;
};

/** 把表格範圍裡的 pdf.js 行換成 Markdown 表格行（放在原本第一行的位置）。 */
export function mergeTables(pages: PdfPage[], tables: DoclingTable[], maxChars: number): PdfPage[] {
  return pages.map((p) => {
    const mine = tables.filter((t) => t.page === p.page);
    if (!mine.length) return p;
    const lines: PageLine[] = [];
    const placed = new Set<DoclingTable>();
    for (const l of p.lines) {
      const t = mine.find((x) => inside(l, x.box));
      if (!t) {
        lines.push(l);
        continue;
      }
      if (placed.has(t)) continue;
      placed.add(t);
      for (const md of tableMarkdown(t.rows, t.caption, maxChars)) lines.push({ text: md, box: t.box, size: l.size });
    }
    // 表格範圍裡沒有 pdf.js 的行（例如表格是圖片）：放在頁尾
    for (const t of mine) if (!placed.has(t)) for (const md of tableMarkdown(t.rows, t.caption, maxChars)) lines.push({ text: md, box: t.box, size: 0 });
    return { ...p, lines };
  });
}
