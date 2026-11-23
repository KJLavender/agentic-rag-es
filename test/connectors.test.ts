import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderConnector, resolveAccess } from "../src/connectors/folder.js";
import { docIdFor, syncSource, type SyncState, type SyncStore, type SyncTarget } from "../src/connectors/sync.js";
import type { Connector, SourceItem } from "../src/connectors/types.js";

const cfg = { id: "demo", type: "folder" as const, name: "demo", root: ".", enabled: true };

function memoryStore(): SyncStore & { rows: Map<string, SyncState> } {
  const rows = new Map<string, SyncState>();
  return { rows, load: () => [...rows.values()], save: (_s, st) => void rows.set(st.externalId, st), remove: (_s, id) => void rows.delete(id) };
}

function recorder(fail: string[] = []): SyncTarget & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    ingest: async (item, docId) => {
      if (fail.includes(item.externalId)) throw new Error("壞掉的檔案");
      calls.push(`ingest ${docId}`);
    },
    remove: async (docId) => void calls.push(`remove ${docId}`),
    updateAcl: async (docId, acl) => void calls.push(`acl ${docId} ${acl.join(",")}`),
  };
}

const item = (externalId: string, version: string, acl = ["public"]): SourceItem => ({
  externalId, name: externalId, location: externalId, version, modifiedAt: "2026-11-01T00:00:00Z", acl, read: async () => Buffer.from(""),
});
const source = (items: SourceItem[]): Connector => ({ list: async () => items });

test("syncSource：新增、內容變了才重新匯入、只改權限不重算、來源刪掉就刪", async () => {
  const store = memoryStore();
  let t = recorder();
  let r = await syncSource(cfg, source([item("a.md", "1"), item("b.md", "1")]), store, t);
  assert.equal(r.added, 2);

  t = recorder();
  r = await syncSource(cfg, source([item("a.md", "2"), item("b.md", "1", ["team"])]), store, t);
  assert.deepEqual([r.updated, r.aclChanged, r.unchanged], [1, 1, 0]);
  assert.deepEqual(t.calls, [`ingest ${docIdFor("demo", "a.md")}`, `acl ${docIdFor("demo", "b.md")} team`]);

  t = recorder();
  r = await syncSource(cfg, source([item("a.md", "2")]), store, t);
  assert.deepEqual([r.removed, r.unchanged], [1, 1]);
  assert.deepEqual(t.calls, [`remove ${docIdFor("demo", "b.md")}`]);
  assert.deepEqual([...store.rows.keys()], ["a.md"]);
});

test("syncSource：一份失敗不影響其他份，下次同步會重試", async () => {
  const store = memoryStore();
  let r = await syncSource(cfg, source([item("ok.md", "1"), item("bad.pdf", "1")]), store, recorder(["bad.pdf"]));
  assert.equal(r.added, 1);
  assert.equal(r.errors.length, 1);
  r = await syncSource(cfg, source([item("ok.md", "1"), item("bad.pdf", "1")]), store, recorder());
  assert.deepEqual([r.added, r.unchanged, r.errors.length], [1, 1, 0]);
});

test("docIdFor：保留副檔名，同名不同類型的檔案不會撞 id；中文路徑也是合法 id", () => {
  assert.notEqual(docIdFor("demo", "a.md"), docIdFor("demo", "a.pdf"));
  assert.match(docIdFor("demo", "政策/請假.md"), /^[a-z0-9][a-z0-9-]*$/);
});

test("FolderConnector：權限從最近的 _access.json 繼承，files 可以覆寫單一檔案，沒有設定的只有 admin", async () => {
  const root = mkdtempSync(join(tmpdir(), "rag-folder-"));
  try {
    mkdirSync(join(root, "team", "hr"), { recursive: true });
    mkdirSync(join(root, "loose"));
    writeFileSync(join(root, "team", "_access.json"), JSON.stringify({ groups: ["team"], owner: "維運", files: { "secret.md": { groups: ["admin"] } } }));
    writeFileSync(join(root, "team", "a.md"), "# A");
    writeFileSync(join(root, "team", "secret.md"), "# S");
    writeFileSync(join(root, "team", "hr", "b.md"), "# B");
    writeFileSync(join(root, "loose", "c.md"), "# C");
    writeFileSync(join(root, "team", "notes.xlsx"), "x");
    const items = await new FolderConnector(root).list();
    const by = Object.fromEntries(items.map((i) => [i.externalId, i]));
    assert.deepEqual(Object.keys(by), ["loose/c.md", "team/a.md", "team/hr/b.md", "team/secret.md"]);
    assert.deepEqual([by["team/a.md"].acl, by["team/a.md"].owner], [["team"], "維運"]);
    assert.deepEqual(by["team/hr/b.md"].acl, ["team"]);
    assert.deepEqual(by["team/secret.md"].acl, ["admin"]);
    assert.deepEqual(by["loose/c.md"].acl, ["admin"]);
    // 改了內容 → version 變
    const v = by["team/a.md"].version;
    writeFileSync(join(root, "team", "a.md"), "# A2");
    utimesSync(join(root, "team", "a.md"), new Date(), new Date(Date.now() + 5000));
    const again = await new FolderConnector(root).list();
    assert.notEqual(again.find((i) => i.externalId === "team/a.md")!.version, v);
    assert.deepEqual(resolveAccess(root, join(root, "loose", "c.md")).acl, ["admin"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
