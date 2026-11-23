import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, schema } from "../src/db/index.js";
import { audit, deleteUserData, purgeExpired, queryAudit, toCsv } from "../src/server/governance.js";

function seed() {
  const db = openDb(":memory:");
  const day = 86_400_000;
  const now = Date.parse("2026-11-23T00:00:00Z");
  for (const [id, user, age] of [["old", "guest", 200], ["recent", "guest", 10], ["other", "member", 300]] as const) {
    const at = new Date(now - age * day);
    db.insert(schema.conversations).values({ id, userId: user, title: id, createdAt: at, updatedAt: at }).run();
    const m = db.insert(schema.messages).values({ conversationId: id, role: "assistant", content: "a", createdAt: at }).returning({ id: schema.messages.id }).get();
    db.insert(schema.feedback).values({ messageId: m.id, rating: -1, createdAt: at }).run();
    audit(db, { at: at.toISOString(), userId: user, action: "tool", messageId: m.id, detail: { tool: "search" } });
  }
  return { db, now };
}

test("purgeExpired：對話依最後更新時間刪（訊息、回饋跟著刪），稽核紀錄依自己的期限", () => {
  const { db, now } = seed();
  const r = purgeExpired(db, 180, 250, now);
  assert.deepEqual(r, { conversations: 2, audit: 1 });
  assert.deepEqual(db.select().from(schema.conversations).all().map((c) => c.id), ["recent"]);
  assert.equal(db.select().from(schema.feedback).all().length, 1);
  // 對話刪了，稽核紀錄還在（只有超過 250 天的那筆被刪）
  assert.equal(queryAudit(db, {}).length, 2);
});

test("deleteUserData：刪掉這個人的對話和設定，稽核紀錄保留", () => {
  const { db } = seed();
  assert.deepEqual(deleteUserData(db, "guest"), { conversations: 2 });
  assert.deepEqual(db.select().from(schema.conversations).all().map((c) => c.userId), ["member"]);
  assert.equal(queryAudit(db, { userId: "guest" }).length, 2);
});

test("queryAudit + toCsv：依使用者和日期篩選，CSV 有 BOM、雙引號跳脫", () => {
  const { db } = seed();
  audit(db, { at: "2026-11-22T12:00:00.000Z", userId: "admin", action: "audit.export", detail: { note: 'a "quoted" value' } });
  const rows = queryAudit(db, { from: "2026-11-01", userId: "admin" });
  assert.equal(rows.length, 1);
  const csv = toCsv(rows);
  assert.ok(csv.startsWith("﻿id,at,user_id,action,message_id,detail\r\n"));
  // detail 先轉 JSON（引號變成 \"），CSV 再把每個引號重複一次
  assert.ok(csv.includes(String.raw`\""quoted\""`));
});
