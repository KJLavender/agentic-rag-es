import { useEffect, useState } from "react";
import { api, type SourceView } from "./api";

/** 資料來源（連接器）：新增資料夾、立即同步、看上次同步的結果。 */
export function Sources() {
  const [sources, setSources] = useState<SourceView[]>([]);
  const [form, setForm] = useState({ id: "", name: "", root: "sources/" });
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState("");

  const load = () => api.sources().then(setSources).catch((e) => setMsg(e.message));
  useEffect(() => {
    load();
  }, []);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    setMsg("");
    try {
      await f();
      await load();
    } catch (e) {
      setMsg(`失敗：${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <p className="muted small">
        連接器定期把來源裡的文件同步進知識庫（預設每 30 分鐘）：新檔案會匯入、改過的重新匯入、刪掉的從索引移除。
        權限沿用來源的設定（資料夾裡的 _access.json），檔案自己寫的 acl 不採信。
      </p>
      <table>
        <thead>
          <tr><th>來源</th><th>位置</th><th>文件</th><th>上次同步</th><th></th></tr>
        </thead>
        <tbody>
          {sources.map((s) => {
            const r = s.lastResult;
            return (
              <tr key={s.id}>
                <td>{s.name}<div className="muted small">{s.id} · {s.type}{s.enabled ? "" : " · 已停用"}</div></td>
                <td className="small">{s.root}</td>
                <td>{s.items}</td>
                <td className="small">
                  {s.lastSyncAt ? new Date(s.lastSyncAt).toLocaleString("zh-TW") : <span className="muted">還沒同步</span>}
                  {r && (
                    <div className={r.errors.length ? "warn-text" : "muted"}>
                      新增 {r.added}、更新 {r.updated}、改權限 {r.aclChanged}、刪除 {r.removed}、沒變 {r.unchanged}
                      {r.errors.length > 0 && `、失敗 ${r.errors.length}（${r.errors.map((e) => e.externalId).join("、")}）`}
                    </div>
                  )}
                </td>
                <td className="actions">
                  <button disabled={!!busy} onClick={() => run(s.id, () => api.syncSource(s.id))}>{busy === s.id ? "同步中…" : "立即同步"}</button>
                  <button disabled={!!busy} onClick={() => run(s.id, () => api.toggleSource(s.id, !s.enabled))}>{s.enabled ? "停用" : "啟用"}</button>
                  <button
                    disabled={!!busy}
                    onClick={() => confirm(`移除「${s.name}」，並刪掉從它同步進來的 ${s.items} 份文件？`) && run(s.id, () => api.removeSource(s.id))}
                  >
                    移除
                  </button>
                </td>
              </tr>
            );
          })}
          {!sources.length && (
            <tr><td colSpan={5} className="muted">還沒有資料來源。</td></tr>
          )}
        </tbody>
      </table>

      <h3>新增資料夾來源</h3>
      <div className="upload">
        <input placeholder="id（小寫英數和 -）" value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} />
        <input placeholder="名稱" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder="資料夾路徑" value={form.root} onChange={(e) => setForm({ ...form, root: e.target.value })} />
        <button className="primary" disabled={!form.id || !form.root || !!busy} onClick={() => run("add", () => api.addSource(form))}>新增</button>
      </div>
      <p className="muted small">路徑必須在 server 設定的 CONNECTOR_ROOTS 底下（預設 sources/）。</p>
      {msg && <p className="warn-text">{msg}</p>}
    </div>
  );
}
