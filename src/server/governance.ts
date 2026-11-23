/**
 * 治理：稽核紀錄、保存期限、刪除使用者資料、稽核匯出。
 *
 * audit_log 跟對話分開存，沒有外鍵：使用者刪掉對話（或保存期限到了刪對話）時，稽核紀錄還在，
 * 只依 AUDIT_RETENTION_DAYS 自己的期限刪。舊的 tool_audit 表會隨對話一起刪，所以改寫到這裡。
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.js";

export type AuditAction =
  | "tool" // MCP 工具呼叫（agent 查了什麼、拿到哪些片段）
  | "login"
  | "document.upload"
  | "document.download"
  | "source.add"
  | "source.sync"
  | "source.remove"
  | "user.delete_data"
  | "audit.export"
  | "retention.purge";

export interface AuditEntry {
  at?: string;
  userId: string;
  action: AuditAction;
  detail?: unknown;
  messageId?: number | null;
}

export function audit(db: Db, e: AuditEntry): void {
  db.run(sql`INSERT INTO audit_log (at, user_id, action, detail, message_id) VALUES (${e.at ?? new Date().toISOString()}, ${e.userId}, ${e.action}, ${e.detail === undefined ? null : JSON.stringify(e.detail)}, ${e.messageId ?? null})`);
}

export interface AuditRow {
  id: number;
  at: string;
  userId: string;
  action: string;
  detail: unknown;
  messageId: number | null;
}

export function queryAudit(db: Db, f: { from?: string; to?: string; userId?: string; action?: string; limit?: number }): AuditRow[] {
  const rows = db.all<{ id: number; at: string; user_id: string; action: string; detail: string | null; message_id: number | null }>(sql`
    SELECT id, at, user_id, action, detail, message_id FROM audit_log
    WHERE at >= ${f.from ?? "0000"} AND at <= ${f.to ?? "9999"}
      AND (${f.userId ?? null} IS NULL OR user_id = ${f.userId ?? null})
      AND (${f.action ?? null} IS NULL OR action = ${f.action ?? null})
    ORDER BY id DESC LIMIT ${Math.min(f.limit ?? 10_000, 100_000)}`);
  return rows.map((r) => ({ id: r.id, at: r.at, userId: r.user_id, action: r.action, detail: r.detail ? JSON.parse(r.detail) : null, messageId: r.message_id }));
}

/** CSV（Excel 開得起來：加 BOM，欄位用雙引號包、裡面的雙引號重複一次）。 */
export function toCsv(rows: AuditRow[]): string {
  const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const head = ["id", "at", "user_id", "action", "message_id", "detail"];
  return "﻿" + [head.join(","), ...rows.map((r) => [r.id, r.at, r.userId, r.action, r.messageId ?? "", r.detail === null ? "" : JSON.stringify(r.detail)].map(q).join(","))].join("\r\n") + "\r\n";
}

/** 到期資料：對話依最後更新時間（訊息、回饋跟著刪），稽核紀錄依自己的期限。回傳刪了幾筆。 */
export function purgeExpired(db: Db, retentionDays: number, auditRetentionDays: number, now = Date.now()): { conversations: number; audit: number } {
  let conversations = 0;
  let audit = 0;
  if (retentionDays > 0) {
    const cutoff = now - retentionDays * 86_400_000;
    conversations = db.run(sql`DELETE FROM conversations WHERE updated_at < ${cutoff}`).changes;
  }
  if (auditRetentionDays > 0) {
    const cutoff = new Date(now - auditRetentionDays * 86_400_000).toISOString();
    audit = db.run(sql`DELETE FROM audit_log WHERE at < ${cutoff}`).changes;
  }
  return { conversations, audit };
}

/** 刪掉一個使用者的對話、訊息、回饋、設定。稽核紀錄保留（資安需要），刪除這件事本身也會記一筆。 */
export function deleteUserData(db: Db, userId: string): { conversations: number } {
  const conversations = db.run(sql`DELETE FROM conversations WHERE user_id = ${userId}`).changes;
  db.run(sql`DELETE FROM settings WHERE user_id = ${userId}`);
  return { conversations };
}
