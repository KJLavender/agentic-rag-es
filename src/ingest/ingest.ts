import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { embed } from "../embed.js";
import { esClient, type ChunkDoc } from "../es/index.js";
import { chunkMarkdown, contextualText, docIdFrom, hash, parseDocument } from "./chunk.js";
import { chunkPages, type PageChunk } from "./page-chunk.js";
import { officeToPdf } from "./office.js";
import { blackout, openPdf, pageImageCounts, readPdfPages, renderPdfPages } from "./pdf.js";
import { redact } from "../governance/pii.js";
import { doclingTables, mergeTables } from "./docling.js";
import { describePage, needsVision } from "./vision.js";

export interface IngestResult {
  docId: string;
  title: string;
  chunks: number;
  embedded: number;
  removed: number;
  pages?: number;
  /** 有幾頁的圖片內容被看圖模型描述成片段。 */
  imagePages?: number;
  /** 遮蔽了哪些類型的個資。 */
  pii?: string[];
  /** Docling 抽出幾個表格（沒用 Docling 時沒有這個欄位）。 */
  tables?: number;
}

export const FILE_TYPES = ["md", "txt", "pdf", "pptx", "docx"] as const;

export type ChunkInput = Omit<ChunkDoc, "embedding" | "content_hash" | "ingested_at" | "chunk_id" | "doc_id" | "title" | "source" | "acl" | "file_type" | "updated_at" | "owner" | "source_id">;

export interface DocMeta {
  docId: string;
  title: string;
  source: string;
  acl: string[];
  fileType: string;
  updatedAt?: string;
  owner?: string;
  sourceId?: string;
  /** 文件負責人核可、不用遮蔽的值（公務聯絡方式）。 */
  piiAllow?: string[];
}

/**
 * 切好的片段 → embedding → upsert。
 * chunk_id 當 _id，重跑不會重複；內容沒變的片段沿用舊向量；文件變短時刪掉多出來的舊片段。
 */
export async function upsert(meta: DocMeta, rawChunks: ChunkInput[]): Promise<IngestResult> {
  const es = esClient("ingest");
  // 個資在寫進索引、算向量之前遮蔽：ES 裡不留原文（PDF 頁面在 ingestFile 已經先遮過，這裡是最後一道）
  const piiTypes = new Set<string>();
  const chunks = rawChunks.map((c) => {
    const r = redact(c.content, undefined, meta.piiAllow);
    Object.keys(r.found).forEach((t) => piiTypes.add(t));
    const lines = c.layout?.lines.map((l) => ({ ...l, t: redact(l.t, undefined, meta.piiAllow).text }));
    return { ...c, content: r.text, ...(lines ? { layout: { lines } } : {}) };
  });
  for (const c of rawChunks) for (const t of c.pii ?? []) piiTypes.add(t);
  const docs: Omit<ChunkDoc, "embedding">[] = chunks.map((c) => {
    const text = contextualText(meta.title, c.heading_path, c.content);
    return {
      ...c,
      chunk_id: `${meta.docId}#${c.position}`,
      doc_id: meta.docId,
      title: meta.title,
      source: meta.source,
      acl: meta.acl,
      file_type: meta.fileType,
      ...(meta.updatedAt ? { updated_at: meta.updatedAt } : {}),
      ...(meta.owner ? { owner: meta.owner } : {}),
      ...(meta.sourceId ? { source_id: meta.sourceId } : {}),
      ...(piiTypes.size ? { pii: [...piiTypes] } : {}),
      content_hash: hash(text + config.embedModel),
      ingested_at: new Date().toISOString(),
    };
  });

  // 沿用沒變的向量：同一個 chunk_id、同樣的 hash 就不用再算
  const existing = new Map<string, { hash: string; embedding: number[] }>();
  if (docs.length) {
    const prev = await es.mget<ChunkDoc>({ index: config.esIndex, ids: docs.map((d) => d.chunk_id), _source_includes: ["content_hash", "embedding"] });
    for (const d of prev.docs) {
      if ("found" in d && d.found && d._source) existing.set(d._id, { hash: d._source.content_hash, embedding: d._source.embedding });
    }
  }
  const todo = docs.filter((d) => existing.get(d.chunk_id)?.hash !== d.content_hash);
  const vectors = await embed(todo.map((d) => contextualText(d.title, d.heading_path, d.content)));
  const fresh = new Map(todo.map((d, i) => [d.chunk_id, vectors[i]]));

  if (docs.length) {
    const ops = docs.flatMap((d) => [
      { index: { _index: config.esIndex, _id: d.chunk_id } },
      { ...d, embedding: fresh.get(d.chunk_id) ?? existing.get(d.chunk_id)!.embedding },
    ]);
    const res = await es.bulk({ operations: ops, refresh: "wait_for" });
    if (res.errors) {
      const first = res.items.find((i) => i.index?.error)?.index?.error;
      throw new Error(`bulk 寫入失敗：${JSON.stringify(first)}`);
    }
  }

  const removed = await es.deleteByQuery({
    index: config.esIndex,
    refresh: true,
    query: { bool: { filter: [{ term: { doc_id: meta.docId } }], must_not: [{ terms: { chunk_id: docs.map((d) => d.chunk_id) } }] } },
  });
  return { docId: meta.docId, title: meta.title, chunks: docs.length, embedded: todo.length, removed: removed.deleted ?? 0, ...(piiTypes.size ? { pii: [...piiTypes] } : {}) };
}

/** 把整份文件從索引刪掉（片段、頁面截圖、原檔）。連接器發現來源裡的檔案不見時用。 */
export async function removeDocument(docId: string): Promise<number> {
  const res = await esClient("ingest").deleteByQuery({ index: config.esIndex, refresh: true, query: { term: { doc_id: docId } } });
  rmSync(join(config.docsDir, docId), { recursive: true, force: true });
  return res.deleted ?? 0;
}

/** 只改權限和負責人，不重算向量（來源系統改了分享設定時）。 */
export async function updateDocumentAccess(docId: string, acl: string[], owner?: string): Promise<number> {
  const res = await esClient("ingest").updateByQuery({
    index: config.esIndex,
    refresh: true,
    query: { term: { doc_id: docId } },
    script: { lang: "painless", source: "ctx._source.acl = params.acl; if (params.owner == null) { ctx._source.remove('owner') } else { ctx._source.owner = params.owner }", params: { acl, owner: owner ?? null } },
  });
  return res.updated ?? 0;
}

/** Markdown / 純文字。frontmatter 可以帶 title / source / acl。 */
export async function ingestDocument(raw: string, fileName: string, aclOverride?: string[], extra: Partial<FileMeta> = {}): Promise<IngestResult> {
  const doc = parseDocument(raw, fileName);
  if (aclOverride?.length) doc.acl = aclOverride;
  const docId = extra.docId ?? doc.docId;
  const chunks = chunkMarkdown(doc.body, doc.title, config.chunkMaxChars, config.chunkOverlap);
  return upsert(
    {
      docId,
      title: doc.title,
      source: extra.source ?? doc.source,
      acl: doc.acl,
      fileType: fileName.toLowerCase().endsWith(".txt") ? "txt" : "md",
      updatedAt: doc.updatedAt ?? extra.updatedAt,
      owner: doc.owner ?? extra.owner,
      sourceId: extra.sourceId,
      piiAllow: [...(doc.piiAllow ?? []), ...(extra.piiAllow ?? [])],
    },
    chunks.map((c) => ({ heading_path: c.headingPath, content: c.content, position: c.position })),
  );
}

export interface FileMeta {
  title?: string;
  acl: string[];
  source?: string;
  /** 連接器同步時用路徑算出的 id（避免不同資料夾的同名檔案撞 id）；沒給就用檔名。 */
  docId?: string;
  updatedAt?: string;
  owner?: string;
  sourceId?: string;
  piiAllow?: string[];
}

/**
 * PDF / PPTX / DOCX：Office 檔先用 LibreOffice 轉 PDF，再逐頁抽文字（含位置）、渲染每頁截圖。
 * 原檔、轉出的 PDF、每頁截圖存在 DOCS_DIR/<doc_id>/，前端顯示證據截圖時由 backend 檢查權限後提供。
 */
export async function ingestFile(data: Buffer, fileName: string, meta: FileMeta): Promise<IngestResult> {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (!["pdf", "pptx", "docx"].includes(ext)) throw new Error(`不支援的檔案類型：${ext}`);
  const docId = meta.docId ?? docIdFrom(fileName);
  const pdf = ext === "pdf" ? data : await officeToPdf(data, ext);
  const doc = await openPdf(new Uint8Array(pdf));
  try {
    const dir = join(config.docsDir, docId);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "source.pdf"), pdf);
    // 表格交給 Docling 抽（有裝的話）：換掉 pdf.js 交錯的表格行
    let rawPages = await readPdfPages(doc);
    const tables = await doclingTables(join(dir, "source.pdf"));
    if (tables?.length) rawPages = mergeTables(rawPages, tables, config.chunkMaxChars * 2);
    // 每一行先遮蔽個資：切塊、證據框線用的都是遮過的文字；記下哪幾行有個資，截圖上塗黑
    const piiTypes = new Set<string>();
    const piiBoxes = new Map<number, [number, number, number, number][]>();
    const pages = rawPages.map((p) => ({
      ...p,
      lines: p.lines.map((l) => {
        const r = redact(l.text, undefined, meta.piiAllow);
        if (!Object.keys(r.found).length) return l;
        Object.keys(r.found).forEach((t) => piiTypes.add(t));
        piiBoxes.set(p.page, [...(piiBoxes.get(p.page) ?? []), l.box]);
        return { ...l, text: r.text };
      }),
    }));
    const title = meta.title || (await doc.getMetadata().catch(() => null))?.info?.["Title" as never] || fileName.replace(/\.[^.]+$/, "");

    writeFileSync(join(dir, `original.${ext}`), data);
    await renderPdfPages(doc, dir);
    for (const [page, boxes] of piiBoxes) await blackout(join(dir, `p${page}.jpg`), boxes);
    // 有個資的文件：原檔和轉出的 PDF 沒辦法遮，server 只給 admin 下載（見 src/server/index.ts）
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ docId, title, fileName, fileType: ext, pages: pages.length, pii: [...piiTypes] }, null, 2));

    const chunks: PageChunk[] = chunkPages(pages, ext === "pdf" ? "page" : "slide", config.chunkMaxChars);
    const textChunks: ChunkInput[] = chunks.map((c, i) => ({
      heading_path: c.headingPath,
      content: c.content,
      position: i,
      page: c.page,
      layout: { lines: c.lines.map((l) => ({ t: l.text, b: l.box })) },
      ...(piiTypes.size ? { pii: [...piiTypes] } : {}),
    }));
    const imageChunks = await describeImagePages(doc, pages, dir, String(title), ext === "pdf" ? "第 # 頁" : "投影片 #", textChunks.length);
    const res = await upsert(
      { docId, title: String(title), source: meta.source ?? fileName, acl: meta.acl, fileType: ext, updatedAt: meta.updatedAt, owner: meta.owner, sourceId: meta.sourceId, piiAllow: meta.piiAllow },
      [...textChunks, ...imageChunks],
    );
    return { ...res, pages: pages.length, imagePages: imageChunks.length, ...(tables ? { tables: tables.length } : {}) };
  } finally {
    await doc.loadingTask.destroy();
  }
}


/**
 * 有圖片（或幾乎沒文字）的頁面交給看圖模型，把圖片裡的文字和數字寫成這頁的額外片段。
 * 模型沒開、出錯時只印警告：文字片段照樣匯入，不讓整份文件失敗。
 */
async function describeImagePages(
  doc: Awaited<ReturnType<typeof openPdf>>,
  pages: Awaited<ReturnType<typeof readPdfPages>>,
  dir: string,
  title: string,
  pageLabel: string,
  startPosition: number,
): Promise<ChunkInput[]> {
  if (config.visionPages === "off") return [];
  const images = await pageImageCounts(doc);
  const out: ChunkInput[] = [];
  for (const p of pages) {
    const pageText = p.lines.map((l) => l.text).join("\n");
    if (config.visionPages === "auto" && !needsVision(images[p.page - 1] ?? 0, pageText)) continue;
    try {
      const text = await describePage({ image: readFileSync(join(dir, `p${p.page}.jpg`)), pageText, title, page: p.page });
      if (!text) continue;
      out.push({
        heading_path: `${pageLabel.replace("#", String(p.page))}｜圖片內容（模型描述）`,
        content: text,
        position: startPosition + out.length,
        page: p.page,
        kind: "image",
      });
    } catch (err) {
      console.warn(`[vision] ${title} 第 ${p.page} 頁看圖失敗，只匯入文字：${(err as Error).message}`);
    }
  }
  return out;
}
