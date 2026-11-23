import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { createUIMessageStream, pipeUIMessageStreamToResponse } from "ai";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { config } from "../config.js";
import { openDb, schema } from "../db/index.js";
import { esClient } from "../es/index.js";
import { ingestDocument, ingestFile } from "../ingest/ingest.js";
import { llmUp } from "../agent/llm.js";
import { runPipeline, type Trace } from "../agent/pipeline.js";
import { RetrievalClient, type Passage } from "../agent/retrieval-client.js";
import { MODES } from "../retrieval/search.js";
import type { ConversationView, RagUIMessage, SettingsView, UserView } from "../shared/ui.js";
import { computeInsights, evalCandidates, staleDocs, type AnswerRow } from "./insights.js";
import { addSource, listSources, runSync } from "../connectors/run.js";
import { removeDocument } from "../ingest/ingest.js";
import { redact } from "../governance/pii.js";
import { audit, deleteUserData, purgeExpired, queryAudit, toCsv } from "./governance.js";

const db = openDb();
const retrieval = new RetrievalClient();
await retrieval.connect();

// MCP server 的稽核紀錄（stderr）：目前這一輪的先收起來，回答存好後跟 message id 一起寫進 SQLite
let auditBuffer: Record<string, unknown>[] | null = null;
retrieval.onAudit((line) => {
  try {
    const j = JSON.parse(line);
    if (j.audit) return void auditBuffer?.push(j);
  } catch {}
  console.error(`[mcp] ${line}`);
});

// 只有一張 GPU：同一時間只跑一個問題（或一次連接器同步），其他排隊
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
function enqueue<T>(f: () => Promise<T>): Promise<T> {
  const run = queue.then(f);
  queue = run.catch(() => {});
  return run;
}

// 上傳 PDF / PPTX 是 base64，25MB 的檔案約 34MB
const app = Fastify({ logger: { level: "info" }, bodyLimit: 40_000_000 });

// ── 使用者（示範用：用 cookie 選身分，群組一律從資料庫查，不信任前端）──
function currentUser(req: FastifyRequest): UserView {
  const uid = /(?:^|;\s*)uid=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "guest";
  const u = db.select().from(schema.users).where(eq(schema.users.id, uid)).get() ?? db.select().from(schema.users).where(eq(schema.users.id, "guest")).get()!;
  return { id: u.id, name: u.name, groups: u.groups };
}

function getSettings(userId: string): SettingsView {
  const s = db.select().from(schema.settings).where(eq(schema.settings.userId, userId)).get();
  return { mode: (s?.mode ?? "auto") as SettingsView["mode"], rerank: s?.rerank ?? false, showTrace: s?.showTrace ?? true, wiki: s?.wiki ?? false };
}

app.get("/api/health", async () => ({ ok: true, llm: await llmUp() }));
app.get("/api/users", async () => db.select().from(schema.users).all() satisfies UserView[]);
app.get("/api/me", async (req) => ({ user: currentUser(req), settings: getSettings(currentUser(req).id) }));
app.post<{ Body: { userId: string } }>("/api/login", async (req, reply) => {
  const u = db.select().from(schema.users).where(eq(schema.users.id, String(req.body?.userId))).get();
  if (!u) return reply.code(404).send({ error: "沒有這個使用者" });
  reply.header("set-cookie", `uid=${u.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
  audit(db, { userId: u.id, action: "login" });
  return { ok: true };
});

app.put<{ Body: Partial<SettingsView> }>("/api/settings", async (req, reply) => {
  const user = currentUser(req);
  const cur = getSettings(user.id);
  const mode = req.body?.mode ?? cur.mode;
  if (mode !== "auto" && !MODES.includes(mode)) return reply.code(400).send({ error: "mode 不正確" });
  const next = {
    userId: user.id,
    mode,
    rerank: Boolean(req.body?.rerank ?? cur.rerank),
    showTrace: Boolean(req.body?.showTrace ?? cur.showTrace),
    wiki: Boolean(req.body?.wiki ?? cur.wiki),
  };
  db.insert(schema.settings).values(next).onConflictDoUpdate({ target: schema.settings.userId, set: next }).run();
  return getSettings(user.id);
});

// ── 對話紀錄 ──
app.get("/api/conversations", async (req) => {
  const user = currentUser(req);
  return db
    .select({
      id: schema.conversations.id,
      title: schema.conversations.title,
      updatedAt: sql<number>`${schema.conversations.updatedAt}`,
      turns: sql<number>`(SELECT COUNT(*) FROM messages m WHERE m.conversation_id = ${schema.conversations.id} AND m.role = 'user')`,
    })
    .from(schema.conversations)
    .where(eq(schema.conversations.userId, user.id))
    .orderBy(desc(schema.conversations.updatedAt))
    .limit(100)
    .all() satisfies ConversationView[];
});

function ownConversation(userId: string, id: string) {
  return db.select().from(schema.conversations).where(and(eq(schema.conversations.id, id), eq(schema.conversations.userId, userId))).get();
}

/** SQLite 的訊息還原成前端用的 UIMessage（含 trace、來源、查核結果、回饋）。 */
function toUiMessages(conversationId: string): RagUIMessage[] {
  const rows = db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).orderBy(asc(schema.messages.id)).all();
  const ratings = new Map(
    db
      .select()
      .from(schema.feedback)
      .where(sql`${schema.feedback.messageId} IN (SELECT id FROM messages WHERE conversation_id = ${conversationId})`)
      .all()
      .map((f) => [f.messageId, f.rating]),
  );
  return rows.map((m) => {
    if (m.role === "user") return { id: `m${m.id}`, role: "user", parts: [{ type: "text", text: m.content }] };
    const trace = (m.trace ?? {}) as Trace;
    const parts: RagUIMessage["parts"] = [];
    if (trace.decision) parts.push({ type: "data-decision", data: trace.decision });
    for (const r of trace.rounds ?? []) parts.push({ type: "data-retrieval", id: `round-${r.round}`, data: r });
    for (const t of trace.tools ?? []) parts.push({ type: "data-tool", data: t });
    if (m.sources) parts.push({ type: "data-sources", id: "sources", data: m.sources as Passage[] });
    parts.push({ type: "text", text: m.content });
    if (trace.verify) parts.push({ type: "data-verify", id: "verify", data: trace.verify });
    return { id: `m${m.id}`, role: "assistant", parts, metadata: { messageId: m.id, latencyMs: m.latencyMs ?? undefined, rating: ratings.get(m.id) } };
  });
}

app.get<{ Params: { id: string } }>("/api/conversations/:id", async (req, reply) => {
  const c = ownConversation(currentUser(req).id, req.params.id);
  if (!c) return reply.code(404).send({ error: "找不到對話" });
  return { id: c.id, title: c.title, messages: toUiMessages(c.id) };
});

app.delete<{ Params: { id: string } }>("/api/conversations/:id", async (req, reply) => {
  const c = ownConversation(currentUser(req).id, req.params.id);
  if (!c) return reply.code(404).send({ error: "找不到對話" });
  db.delete(schema.conversations).where(eq(schema.conversations.id, c.id)).run();
  return { ok: true };
});

app.post<{ Body: { messageId: number; rating: number; comment?: string } }>("/api/feedback", async (req, reply) => {
  const user = currentUser(req);
  const m = db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .innerJoin(schema.conversations, eq(schema.messages.conversationId, schema.conversations.id))
    .where(and(eq(schema.messages.id, Number(req.body?.messageId)), eq(schema.conversations.userId, user.id), eq(schema.messages.role, "assistant")))
    .get();
  if (!m) return reply.code(404).send({ error: "找不到訊息" });
  const row = { messageId: m.id, rating: req.body.rating > 0 ? 1 : -1, comment: req.body.comment?.slice(0, 1000) ?? null, createdAt: new Date() };
  db.insert(schema.feedback).values(row).onConflictDoUpdate({ target: schema.feedback.messageId, set: row }).run();
  return { ok: true };
});

// ── 問答（AI SDK UI message stream）──
app.post<{ Body: { conversationId?: string; text: string } }>("/api/chat", async (req, reply: FastifyReply) => {
  const user = currentUser(req);
  const text = String(req.body?.text ?? "").trim();
  if (!text) return reply.code(400).send({ error: "問題是空的" });
  let conversationId = req.body?.conversationId;
  if (conversationId && !ownConversation(user.id, conversationId)) return reply.code(404).send({ error: "找不到對話" });
  const now = new Date();
  if (!conversationId) {
    conversationId = randomUUID();
    db.insert(schema.conversations).values({ id: conversationId, userId: user.id, title: text.slice(0, 40), createdAt: now, updatedAt: now }).run();
  }
  // 追問要用的上文：最近 3 輪（伺服器重啟也能從 DB 還原）
  const history = db
    .select({ role: schema.messages.role, content: schema.messages.content })
    .from(schema.messages)
    .where(eq(schema.messages.conversationId, conversationId))
    .orderBy(desc(schema.messages.id))
    .limit(6)
    .all()
    .reverse();
  // 紀錄裡的問題先遮蔽個資（送進 pipeline 的還是原文，檢索才查得到）
  db.insert(schema.messages).values({ conversationId, role: "user", content: redact(text).text, createdAt: now }).run();
  const settings = getSettings(user.id);
  const abort = new AbortController();
  reply.raw.on("close", () => abort.abort());

  const stream = createUIMessageStream<RagUIMessage>({
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageMetadata: { conversationId } });
      const textId = "answer";
      writer.write({ type: "text-start", id: textId });
      if (waiting++ > 0) writer.write({ type: "data-status", data: { text: "排隊中，前面還有人在問" }, transient: true });
      const run = queue.then(async () => {
        auditBuffer = [];
        const started = Date.now();
        const res = await runPipeline(
          { question: text, history, groups: user.groups, settings: { mode: settings.mode, rerank: settings.rerank, wiki: settings.wiki } },
          retrieval,
          (e) => {
            if (e.type === "text") writer.write({ type: "text-delta", id: textId, delta: e.delta });
            else if (e.type === "status") writer.write({ type: "data-status", data: { text: e.text }, transient: true });
            else if (e.type === "retrieval") writer.write({ type: "data-retrieval", id: `round-${e.data.round}`, data: e.data });
            else if (e.type === "sources") writer.write({ type: "data-sources", id: "sources", data: e.data });
            else if (e.type === "verify") writer.write({ type: "data-verify", id: "verify", data: e.data });
            else writer.write({ type: `data-${e.type}`, data: e.data } as never);
          },
          abort.signal,
        );
        const latencyMs = Date.now() - started;
        const saved = db
          .insert(schema.messages)
          .values({
            conversationId: conversationId!,
            role: "assistant",
            content: res.answer,
            createdAt: new Date(),
            trace: res.trace,
            sources: res.sources,
            verifyStatus: res.trace.verify?.status ?? null,
            latencyMs,
          })
          .returning({ id: schema.messages.id })
          .get();
        for (const a of auditBuffer ?? []) {
          audit(db, { at: String(a.at), userId: user.id, action: "tool", messageId: saved.id, detail: { tool: a.tool, args: a.args, groups: a.groups, result_ids: a.result_ids } });
        }
        auditBuffer = null;
        db.update(schema.conversations).set({ updatedAt: new Date() }).where(eq(schema.conversations.id, conversationId!)).run();
        writer.write({ type: "text-end", id: textId });
        writer.write({ type: "finish", messageMetadata: { conversationId, messageId: saved.id, latencyMs } });
      });
      queue = run.catch(() => {}).finally(() => waiting--);
      await run;
    },
    onError: (e) => {
      req.log.error(e);
      return "抱歉，處理問題時發生錯誤，請再試一次。";
    },
  });
  reply.hijack();
  pipeUIMessageStreamToResponse({ response: reply.raw, stream });
});

// ── 文件（只有 admin 群組可以上傳；acl 只能設成自己有的群組）──
function requireAdmin(req: FastifyRequest, reply: FastifyReply): UserView | null {
  const user = currentUser(req);
  if (!user.groups.includes("admin")) {
    reply.code(403).send({ error: "只有 admin 可以管理文件" });
    return null;
  }
  return user;
}

interface DocRow {
  docId: string;
  chunks: number;
  title: string;
  acl: string[];
  source: string;
  kind?: string;
  owner?: string;
  updatedAt?: string;
  ingestedAt: string;
  sourceId?: string;
  pii: string[];
}

/** 每份文件一列：片段數、權限、負責人、更新日期、從哪個連接器來、遮蔽了哪些個資。 */
async function listDocuments(): Promise<DocRow[]> {
  const res = await esClient("ingest").search({
    index: config.esIndex,
    size: 0,
    aggs: {
      docs: {
        terms: { field: "doc_id", size: 1000 },
        aggs: {
          top: { top_hits: { size: 1, _source: ["title", "acl", "source", "kind", "owner", "updated_at", "source_id"] } },
          ingested: { max: { field: "ingested_at" } },
          pii: { terms: { field: "pii", size: 20 } },
        },
      },
    },
  });
  type Bucket = {
    key: string;
    doc_count: number;
    top: { hits: { hits: { _source: { title: string; acl: string[]; source: string; kind?: string; owner?: string; updated_at?: string; source_id?: string } }[] } };
    ingested: { value_as_string?: string };
    pii: { buckets: { key: string }[] };
  };
  return (res.aggregations?.docs as { buckets: Bucket[] }).buckets.map((b) => {
    const s = b.top.hits.hits[0]._source;
    return {
      docId: b.key,
      chunks: b.doc_count,
      title: s.title,
      acl: s.acl,
      source: s.source,
      kind: s.kind,
      owner: s.owner,
      updatedAt: s.updated_at?.slice(0, 10),
      ingestedAt: b.ingested.value_as_string ?? new Date(0).toISOString(),
      sourceId: s.source_id,
      pii: b.pii.buckets.map((p) => p.key),
    };
  });
}

app.get("/api/documents", async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  const docs = await listDocuments();
  const stale = new Set(staleDocs(docs, config.staleDays).map((d) => d.docId));
  return docs.map((d) => ({ ...d, stale: stale.has(d.docId) }));
});

// ── 使用狀況（管理頁）：缺口、回饋、文件使用、過期文件 ──
function answerRows(days: number): AnswerRow[] {
  const since = Date.now() - days * 86_400_000;
  const rows = db.all<Record<string, unknown>>(sql`
    SELECT m.id AS messageId, c.user_id AS userId, m.content AS answer, m.created_at AS createdAt, m.latency_ms AS latencyMs,
           m.verify_status AS verifyStatus, m.trace AS trace, m.sources AS sources, f.rating AS rating, f.comment AS comment,
           (SELECT u.content FROM messages u WHERE u.conversation_id = m.conversation_id AND u.role = 'user' AND u.id < m.id ORDER BY u.id DESC LIMIT 1) AS question
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN feedback f ON f.message_id = m.id
    WHERE m.role = 'assistant' AND m.created_at >= ${since}
    ORDER BY m.id`);
  const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : null);
  return rows.map((r) => ({
    messageId: Number(r.messageId),
    userId: String(r.userId),
    question: String(r.question ?? ""),
    answer: String(r.answer),
    createdAt: Number(r.createdAt),
    latencyMs: r.latencyMs === null ? null : Number(r.latencyMs),
    verifyStatus: (r.verifyStatus as string | null) ?? null,
    trace: json(r.trace),
    sources: json(r.sources),
    rating: r.rating === null ? null : Number(r.rating),
    comment: (r.comment as string | null) ?? null,
  }));
}

app.get<{ Querystring: { days?: string } }>("/api/admin/insights", async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  const days = Math.min(Math.max(Number(req.query.days ?? 30) || 30, 1), 3650);
  const docs = await listDocuments();
  return { ...computeInsights(answerRows(days), days), stale: staleDocs(docs, config.staleDays), staleDays: config.staleDays };
});

app.get("/api/admin/eval-candidates", async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  const body = JSON.stringify({ questions: evalCandidates(answerRows(3650)) }, null, 2);
  return reply.header("content-disposition", "attachment; filename=eval-candidates.json").type("application/json").send(body);
});

app.post<{ Body: { filename: string; content?: string; data?: string; acl?: string[] } }>("/api/documents", async (req, reply) => {
  const user = requireAdmin(req, reply);
  if (!user) return;
  const filename = String(req.body?.filename ?? "").replace(/[^\w.\-一-鿿 ()]/g, "_").slice(0, 120);
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (!["md", "txt", "pdf", "pptx", "docx"].includes(ext)) return reply.code(400).send({ error: "只接受 .md、.txt、.pdf、.pptx、.docx" });
  const allowed = new Set(["public", ...user.groups]);
  const acl = (req.body.acl?.length ? req.body.acl : ["admin"]).map(String);
  if (acl.some((g) => !allowed.has(g))) return reply.code(403).send({ error: `acl 只能是你有的群組：${[...allowed].join(", ")}` });
  if (ext === "md" || ext === "txt") {
    const content = String(req.body?.content ?? "");
    if (!content.trim() || content.length > 500_000) return reply.code(400).send({ error: "內容是空的或超過 500KB" });
    // 上傳檔案裡的 frontmatter acl 不採信，一律用表單選的
    const r = await ingestDocument(content, filename, acl);
    audit(db, { userId: user.id, action: "document.upload", detail: { filename, acl, docId: r.docId, pii: r.pii } });
    return r;
  }
  const data = Buffer.from(String(req.body?.data ?? ""), "base64");
  if (!data.length || data.length > 25_000_000) return reply.code(400).send({ error: "檔案是空的或超過 25MB" });
  const r = await ingestFile(data, filename, { acl, source: filename });
  audit(db, { userId: user.id, action: "document.upload", detail: { filename, acl, docId: r.docId, pii: r.pii } });
  return r;
});

// ── 連接器（資料來源）──
app.get("/api/admin/sources", async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  return listSources(db);
});

app.post<{ Body: { id: string; name?: string; root: string } }>("/api/admin/sources", async (req, reply) => {
  const user = requireAdmin(req, reply);
  if (!user) return;
  try {
    const id = String(req.body?.id ?? "").trim();
    addSource(db, { id, type: "folder", name: String(req.body?.name || id), root: String(req.body?.root ?? ""), enabled: true });
    audit(db, { userId: user.id, action: "source.add", detail: { id, root: req.body?.root } });
  } catch (e) {
    return reply.code(400).send({ error: (e as Error).message });
  }
  return listSources(db);
});

app.post<{ Params: { id: string } }>("/api/admin/sources/:id/sync", async (req, reply) => {
  const user = requireAdmin(req, reply);
  if (!user) return;
  if (!listSources(db).some((s) => s.id === req.params.id)) return reply.code(404).send({ error: "找不到來源" });
  const [result] = await enqueue(() => runSync(db, req.params.id, (m) => req.log.info(m)));
  audit(db, { userId: user.id, action: "source.sync", detail: result });
  return result;
});

app.patch<{ Params: { id: string }; Body: { enabled: boolean } }>("/api/admin/sources/:id", async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  db.update(schema.sources).set({ enabled: Boolean(req.body?.enabled) }).where(eq(schema.sources.id, req.params.id)).run();
  return listSources(db);
});

/** 移除來源：連同從它同步進來的文件一起刪掉。 */
app.delete<{ Params: { id: string } }>("/api/admin/sources/:id", async (req, reply) => {
  const user = requireAdmin(req, reply);
  if (!user) return;
  const items = db.select().from(schema.sourceItems).where(eq(schema.sourceItems.sourceId, req.params.id)).all();
  await enqueue(async () => {
    for (const it of items) await removeDocument(it.docId);
  });
  db.delete(schema.sources).where(eq(schema.sources.id, req.params.id)).run();
  audit(db, { userId: user.id, action: "source.remove", detail: { id: req.params.id, documents: items.map((i) => i.docId) } });
  return listSources(db);
});

if (config.syncIntervalMin > 0) {
  setInterval(() => {
    if (!listSources(db).some((s) => s.enabled)) return;
    enqueue(() => runSync(db, undefined, (m) => app.log.info(m)))
      .then((rs) => rs.forEach((r) => audit(db, { userId: "system", action: "source.sync", detail: r })))
      .catch((e) => app.log.error(e));
  }, config.syncIntervalMin * 60_000).unref();
}

// ── 治理：保存期限、稽核匯出、刪除使用者資料 ──
function purge() {
  const r = purgeExpired(db, config.retentionDays, config.auditRetentionDays);
  if (r.conversations || r.audit) audit(db, { userId: "system", action: "retention.purge", detail: { ...r, retentionDays: config.retentionDays, auditRetentionDays: config.auditRetentionDays } });
}
purge();
setInterval(purge, 86_400_000).unref();

app.get<{ Querystring: { from?: string; to?: string; user?: string; action?: string; format?: string } }>("/api/admin/audit", async (req, reply) => {
  const user = requireAdmin(req, reply);
  if (!user) return;
  const { from, to, action } = req.query;
  const rows = queryAudit(db, { from, to: to ? `${to}~` : undefined, userId: req.query.user || undefined, action: action || undefined });
  // 匯出這件事本身也要留紀錄
  audit(db, { userId: user.id, action: "audit.export", detail: { ...req.query, rows: rows.length } });
  if (req.query.format === "csv") return reply.header("content-disposition", "attachment; filename=audit.csv").type("text/csv; charset=utf-8").send(toCsv(rows));
  if (req.query.format === "json") return reply.header("content-disposition", "attachment; filename=audit.json").type("application/json").send(JSON.stringify(rows, null, 1));
  return rows.slice(0, 200);
});

app.delete<{ Params: { id: string } }>("/api/admin/users/:id/data", async (req, reply) => {
  const user = requireAdmin(req, reply);
  if (!user) return;
  const r = deleteUserData(db, req.params.id);
  audit(db, { userId: user.id, action: "user.delete_data", detail: { target: req.params.id, ...r } });
  return r;
});

// ── 證據截圖與原始檔：先透過 MCP 確認這個使用者查得到這份文件，再給檔案 ──
const accessCache = new Map<string, number>();
async function canRead(user: UserView, docId: string): Promise<boolean> {
  const key = `${user.id}|${docId}`;
  if ((accessCache.get(key) ?? 0) > Date.now()) return true;
  // 沒權限跟不存在一樣：MCP 回空的
  const ok = (await retrieval.getDocument(docId, user.groups)).length > 0;
  if (ok) accessCache.set(key, Date.now() + 60_000);
  return ok;
}

const DOC_ID = /^[a-z0-9][a-z0-9-]{0,80}$/;

app.get<{ Params: { docId: string; page: string } }>("/api/docs/:docId/pages/:page", async (req, reply) => {
  const { docId } = req.params;
  const page = Number(req.params.page.replace(/\.jpg$/, ""));
  if (!DOC_ID.test(docId) || !Number.isInteger(page) || page < 1) return reply.code(400).send({ error: "參數不正確" });
  const file = join(config.docsDir, docId, `p${page}.jpg`);
  if (!(await canRead(currentUser(req), docId)) || !existsSync(file)) return reply.code(404).send({ error: "找不到" });
  return reply.header("cache-control", "private, max-age=300").type("image/jpeg").send(createReadStream(file));
});

app.get<{ Params: { docId: string }; Querystring: { original?: string } }>("/api/docs/:docId/file", async (req, reply) => {
  const { docId } = req.params;
  if (!DOC_ID.test(docId) || !(await canRead(currentUser(req), docId))) return reply.code(404).send({ error: "找不到" });
  const dir = join(config.docsDir, docId);
  // 有個資的文件：截圖已經塗黑，但原檔和轉出的 PDF 沒有遮，只給 admin
  const metaFile = join(dir, "meta.json");
  const meta: { fileType?: string; fileName?: string; pii?: string[] } = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, "utf8")) : {};
  const user = currentUser(req);
  if (meta.pii?.length && !user.groups.includes("admin")) return reply.code(403).send({ error: `這份文件含個資（${meta.pii.join("、")}），原始檔只有管理者能開` });
  audit(db, { userId: user.id, action: "document.download", detail: { docId, original: Boolean(req.query.original) } });
  // 預設給 PDF（PPTX 也轉好了），瀏覽器可以用 #page=N 直接跳到那一頁；?original=1 下載原檔
  if (req.query.original) {
    const file = join(dir, `original.${meta.fileType ?? "pdf"}`);
    if (!existsSync(file)) return reply.code(404).send({ error: "找不到" });
    return reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(meta.fileName ?? `${docId}.${meta.fileType}`)}`).send(createReadStream(file));
  }
  const pdf = join(dir, "source.pdf");
  if (!existsSync(pdf)) return reply.code(404).send({ error: "找不到" });
  return reply.header("cache-control", "private, max-age=300").type("application/pdf").send(createReadStream(pdf));
});

// ── 前端（npm run build:web 之後由這裡提供；開發時用 vite dev server）──
const webDist = resolve("web/dist");
if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html")));
}

await app.listen({ port: config.port, host: process.env.HOST ?? "127.0.0.1" });
