import { useEffect, useState } from "react";
import type { UserView } from "../../src/shared/ui";
import { api, type AuditRowView } from "./api";

const ACTIONS: Record<string, string> = {
  tool: "工具呼叫",
  login: "切換身分",
  "document.upload": "上傳文件",
  "document.download": "開啟原始檔",
  "source.add": "新增資料來源",
  "source.sync": "同步資料來源",
  "source.remove": "移除資料來源",
  "user.delete_data": "刪除使用者資料",
  "audit.export": "查詢／匯出稽核",
  "retention.purge": "到期自動刪除",
};

const summary = (r: AuditRowView) => {
  const d = r.detail as Record<string, unknown> | null;
  if (!d) return "";
  if (r.action === "tool") return `${d.tool}：${JSON.stringify(d.args)} → ${(d.result_ids as string[] | undefined)?.join(", ") ?? ""}`;
  return JSON.stringify(d).slice(0, 160);
};

/** 稽核：篩選、預覽最近 200 筆、匯出 CSV / JSON；刪除某個使用者的對話資料。 */
export function Audit() {
  const [users, setUsers] = useState<UserView[]>([]);
  const [f, setF] = useState({ from: "", to: "", user: "", action: "" });
  const [rows, setRows] = useState<AuditRowView[]>([]);
  const [msg, setMsg] = useState("");
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();

  const load = () => api.audit(qs).then(setRows).catch((e) => setMsg(e.message));
  useEffect(() => {
    api.users().then(setUsers);
  }, []);
  useEffect(() => {
    load();
  }, [qs]);

  const wipe = async (u: UserView) => {
    if (!confirm(`刪除「${u.name}」的所有對話、訊息、回饋和設定？稽核紀錄會保留。這個動作不能復原。`)) return;
    try {
      const r = await api.deleteUserData(u.id);
      setMsg(`已刪除 ${u.name} 的 ${r.conversations} 個對話`);
      load();
    } catch (e) {
      setMsg(`失敗：${(e as Error).message}`);
    }
  };

  return (
    <div>
      <div className="upload">
        <label>從 <input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></label>
        <label>到 <input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></label>
        <select value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })}>
          <option value="">所有人</option>
          <option value="system">system（排程）</option>
          {users.map((u) => (
            <option key={u.id} value={u.id}>{u.name}</option>
          ))}
        </select>
        <select value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })}>
          <option value="">所有動作</option>
          {Object.entries(ACTIONS).map(([k, v]) => (
            <option key={k} value={k}>{v}</option>
          ))}
        </select>
        <a href={`/api/admin/audit?${qs}${qs ? "&" : ""}format=csv`}>匯出 CSV</a>
        <a href={`/api/admin/audit?${qs}${qs ? "&" : ""}format=json`}>匯出 JSON</a>
      </div>
      <p className="muted small">稽核紀錄跟對話分開存：使用者刪掉對話，或對話到期被刪，稽核紀錄都還在，只依稽核自己的保存期限刪除。查詢和匯出本身也會留紀錄。</p>
      {msg && <p className="muted">{msg}</p>}
      <table>
        <thead>
          <tr><th>時間</th><th>使用者</th><th>動作</th><th>內容</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="small">{new Date(r.at).toLocaleString("zh-TW")}</td>
              <td>{r.userId}</td>
              <td>{ACTIONS[r.action] ?? r.action}</td>
              <td className="small">{summary(r)}</td>
            </tr>
          ))}
          {!rows.length && (
            <tr><td colSpan={4} className="muted">沒有符合的紀錄。</td></tr>
          )}
        </tbody>
      </table>

      <h3>刪除使用者資料</h3>
      <p className="muted small">刪掉這個人的所有對話、訊息、回饋和設定（例如離職或本人要求）。稽核紀錄保留，刪除這件事也會記一筆。</p>
      <div className="upload">
        {users.map((u) => (
          <button key={u.id} onClick={() => wipe(u)}>刪除 {u.name}</button>
        ))}
      </div>
    </div>
  );
}
