/**
 * 同步引擎（所有連接器共用）：拿來源系統現在的文件清單，跟上次同步的狀態比，決定每份文件要做什麼。
 *
 *   新出現        → 匯入（切塊、算向量）
 *   版本變了      → 重新匯入（沒變的片段沿用舊向量，見 upsert）
 *   只有權限變了  → 只改 ES 裡的 acl / owner，不重算向量
 *   來源裡不見了  → 從索引刪掉（含頁面截圖和原檔）
 *
 * 一份文件失敗不影響其他文件；失敗的會記下錯誤，下次同步再試。
 * 狀態怎麼存、怎麼寫進 ES 由呼叫端提供（run.ts），這裡只有判斷邏輯，方便測試。
 */
import { docIdFrom } from "../ingest/chunk.js";
import type { Connector, SourceConfig, SourceItem } from "./types.js";

export interface SyncState {
  externalId: string;
  docId: string;
  version: string;
  acl: string[];
  owner?: string;
  modifiedAt: string;
  syncedAt: string;
  error?: string;
}

export interface SyncStore {
  load(sourceId: string): SyncState[];
  save(sourceId: string, s: SyncState): void;
  remove(sourceId: string, externalId: string): void;
}

export interface SyncTarget {
  ingest(item: SourceItem, docId: string, sourceId: string): Promise<void>;
  remove(docId: string): Promise<void>;
  updateAcl(docId: string, acl: string[], owner?: string): Promise<void>;
}

export interface SyncResult {
  sourceId: string;
  added: number;
  updated: number;
  aclChanged: number;
  removed: number;
  unchanged: number;
  errors: { externalId: string; error: string }[];
  startedAt: string;
  finishedAt: string;
}

/** 文件 id = 來源 id + 路徑（保留副檔名，a.md 和 a.pdf 不會撞）。 */
export const docIdFor = (sourceId: string, externalId: string) => docIdFrom(`${sourceId}/${externalId}.src`);

const sameAccess = (s: SyncState, i: SourceItem) => s.acl.join(",") === [...i.acl].sort().join(",") && (s.owner ?? "") === (i.owner ?? "");

export async function syncSource(cfg: SourceConfig, connector: Connector, store: SyncStore, target: SyncTarget, log: (s: string) => void = () => {}): Promise<SyncResult> {
  const result: SyncResult = { sourceId: cfg.id, added: 0, updated: 0, aclChanged: 0, removed: 0, unchanged: 0, errors: [], startedAt: new Date().toISOString(), finishedAt: "" };
  const items = await connector.list();
  const prev = new Map(store.load(cfg.id).map((s) => [s.externalId, s]));
  const now = () => new Date().toISOString();

  for (const item of items) {
    const old = prev.get(item.externalId);
    prev.delete(item.externalId);
    const docId = old?.docId ?? docIdFor(cfg.id, item.externalId);
    const state: SyncState = { externalId: item.externalId, docId, version: item.version, acl: [...item.acl].sort(), owner: item.owner, modifiedAt: item.modifiedAt, syncedAt: now() };
    try {
      // version 是空字串：上次是第一次匯入就失敗，還沒有真的進過索引
      const isNew = !old || old.version === "";
      if (isNew || old.version !== item.version || old.error) {
        await target.ingest(item, docId, cfg.id);
        isNew ? result.added++ : result.updated++;
        log(`${isNew ? "新增" : "更新"} ${item.externalId}`);
      } else if (!sameAccess(old, item)) {
        await target.updateAcl(docId, state.acl, item.owner);
        result.aclChanged++;
        log(`權限 ${item.externalId}：${old.acl.join(",")} → ${state.acl.join(",")}`);
      } else {
        result.unchanged++;
        continue;
      }
      store.save(cfg.id, state);
    } catch (e) {
      const error = (e as Error).message.slice(0, 500);
      result.errors.push({ externalId: item.externalId, error });
      // 第一次就失敗：記下來，下次再試；本來有的保留舊版本，但標記錯誤讓下次重做
      store.save(cfg.id, { ...(old ?? { ...state, version: "" }), error, syncedAt: now() });
      log(`失敗 ${item.externalId}：${error}`);
    }
  }

  // 剩下的就是來源裡已經不見的文件
  for (const gone of prev.values()) {
    try {
      await target.remove(gone.docId);
      store.remove(cfg.id, gone.externalId);
      result.removed++;
      log(`刪除 ${gone.externalId}`);
    } catch (e) {
      result.errors.push({ externalId: gone.externalId, error: (e as Error).message.slice(0, 500) });
    }
  }
  result.finishedAt = now();
  return result;
}
