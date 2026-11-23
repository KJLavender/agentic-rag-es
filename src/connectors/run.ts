/**
 * 把同步引擎接上真的東西：SQLite 存狀態、ES 存片段、依設定建出連接器。server 和 npm run sync 共用。
 */
import { resolve, sep } from "node:path";
import { and, eq } from "drizzle-orm";
import { config } from "../config.js";
import type { Db } from "../db/index.js";
import { schema } from "../db/index.js";
import { isoDate } from "../ingest/chunk.js";
import { ingestDocument, ingestFile, removeDocument, updateDocumentAccess } from "../ingest/ingest.js";
import { FolderConnector } from "./folder.js";
import { syncSource, type SyncResult, type SyncState, type SyncStore, type SyncTarget } from "./sync.js";
import type { Connector, SourceConfig } from "./types.js";

/** 資料夾連接器只能讀 CONNECTOR_ROOTS 底下的路徑：管理介面填的路徑不能指到整台機器。 */
export function checkRoot(root: string): string {
  const full = resolve(root);
  const ok = config.connectorRoots.some((r) => {
    const base = resolve(r);
    return full === base || full.startsWith(base + sep);
  });
  if (!ok) throw new Error(`路徑必須在 ${config.connectorRoots.join("、")} 底下（CONNECTOR_ROOTS）`);
  return full;
}

export function connectorFor(cfg: SourceConfig): Connector {
  switch (cfg.type) {
    case "folder":
      return new FolderConnector(checkRoot(cfg.root));
  }
}

export function sqliteStore(db: Db): SyncStore {
  const t = schema.sourceItems;
  return {
    load: (sourceId) =>
      db.select().from(t).where(eq(t.sourceId, sourceId)).all().map(
        (r): SyncState => ({ externalId: r.externalId, docId: r.docId, version: r.version, acl: r.acl, owner: r.owner ?? undefined, modifiedAt: r.modifiedAt, syncedAt: r.syncedAt, error: r.error ?? undefined }),
      ),
    save: (sourceId, s) => {
      const row = { sourceId, externalId: s.externalId, docId: s.docId, version: s.version, acl: s.acl, owner: s.owner ?? null, modifiedAt: s.modifiedAt, syncedAt: s.syncedAt, error: s.error ?? null };
      db.insert(t).values(row).onConflictDoUpdate({ target: [t.sourceId, t.externalId], set: row }).run();
    },
    remove: (sourceId, externalId) => db.delete(t).where(and(eq(t.sourceId, sourceId), eq(t.externalId, externalId))).run(),
  };
}

export const esTarget: SyncTarget = {
  async ingest(item, docId, sourceId) {
    const data = await item.read();
    const meta = { docId, source: `${sourceId}:${item.location}`, updatedAt: isoDate(item.modifiedAt), owner: item.owner, sourceId };
    // 權限一律用來源系統的，不看檔案自己的 frontmatter acl
    if (/\.(md|txt)$/i.test(item.name)) await ingestDocument(data.toString("utf8"), item.name, item.acl, meta);
    else await ingestFile(data, item.name, { ...meta, acl: item.acl });
  },
  remove: async (docId) => void (await removeDocument(docId)),
  updateAcl: async (docId, acl, owner) => void (await updateDocumentAccess(docId, acl, owner)),
};

export function listSources(db: Db): (SourceConfig & { lastSyncAt: string | null; lastResult: SyncResult | null; items: number })[] {
  return db
    .select()
    .from(schema.sources)
    .all()
    .map((s) => ({
      id: s.id,
      type: s.type,
      name: s.name,
      root: s.root,
      enabled: s.enabled,
      lastSyncAt: s.lastSyncAt,
      lastResult: (s.lastResult as SyncResult | null) ?? null,
      items: db.select().from(schema.sourceItems).where(eq(schema.sourceItems.sourceId, s.id)).all().length,
    }));
}

export function addSource(db: Db, cfg: SourceConfig) {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(cfg.id)) throw new Error("來源 id 只能用小寫英數字和 -（最多 31 字）");
  checkRoot(cfg.root);
  db.insert(schema.sources).values(cfg).run();
}

/** 同步一個或全部（啟用中的）來源，結果寫回 sources 表。 */
export async function runSync(db: Db, sourceId?: string, log: (s: string) => void = () => {}): Promise<SyncResult[]> {
  const out: SyncResult[] = [];
  for (const s of listSources(db).filter((x) => (sourceId ? x.id === sourceId : x.enabled))) {
    let result: SyncResult;
    try {
      result = await syncSource(s, connectorFor(s), sqliteStore(db), esTarget, (m) => log(`[${s.id}] ${m}`));
    } catch (e) {
      const now = new Date().toISOString();
      result = { sourceId: s.id, added: 0, updated: 0, aclChanged: 0, removed: 0, unchanged: 0, errors: [{ externalId: "*", error: (e as Error).message }], startedAt: now, finishedAt: now };
    }
    db.update(schema.sources).set({ lastSyncAt: result.finishedAt, lastResult: result }).where(eq(schema.sources.id, s.id)).run();
    out.push(result);
  }
  return out;
}
