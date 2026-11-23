import { useEffect, useState } from "react";
import { api, type InsightsView } from "./api";

const REASON: Record<string, string> = { no_answer: "答不出來", out_of_scope: "被當成範圍外", thumbs_down: "👎" };
const fmtTime = (ms: number) => new Date(ms).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const pct = (x: number, n: number) => (n ? `${Math.round((x / n) * 100)}%` : "—");

/** 使用狀況：問了多少、哪些問題答不出來（該補文件的地方）、回饋、文件使用、過期文件。 */
export function Insights() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<InsightsView | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    api.insights(days).then(setData).catch((e) => setErr(e.message));
  }, [days]);

  if (err) return <p className="warn-text">{err}</p>;
  if (!data) return <p className="muted">載入中…</p>;
  const t = data.totals;
  const maxDay = Math.max(1, ...data.daily.map((d) => d.questions));

  return (
    <div className="insights">
      <div className="row">
        <label>
          期間{" "}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[7, 30, 90, 365].map((d) => (
              <option key={d} value={d}>最近 {d} 天</option>
            ))}
          </select>
        </label>
        <a href="/api/admin/eval-candidates">下載 👎 評測候選題（JSON）</a>
      </div>

      <div className="stats">
        <div><b>{t.questions}</b><span>問題（{t.users} 位使用者）</span></div>
        <div><b>{pct(t.noAnswer, t.questions)}</b><span>答不出來（{t.noAnswer}）</span></div>
        <div><b>{pct(t.blocked, t.questions)}</b><span>被決策層擋下（{t.blocked}）</span></div>
        <div><b>{t.up} / {t.down}</b><span>👍 / 👎</span></div>
        <div><b>{(t.avgLatencyMs / 1000).toFixed(1)}s</b><span>平均耗時（P95 {(t.p95LatencyMs / 1000).toFixed(1)}s）</span></div>
      </div>

      {data.daily.length > 0 && (
        <section>
          <h3>每天的問題數</h3>
          <div className="bars">
            {data.daily.map((d) => (
              <div key={d.day} className="bar" title={`${d.day}：${d.questions} 題，答不出 ${d.noAnswer}，👎 ${d.down}`}>
                <span style={{ height: `${(d.questions / maxDay) * 100}%` }} />
                <small>{d.day.slice(5)}</small>
              </div>
            ))}
          </div>
        </section>
      )}

      <section>
        <h3>缺口：答不出來或被 👎 的問題</h3>
        <p className="muted small">同樣的問題合併計數。這些通常代表知識庫缺文件，或文件寫法跟使用者的問法對不上。</p>
        {data.gaps.length ? (
          <table>
            <thead>
              <tr><th>問題</th><th>次數</th><th>原因</th><th>最近</th></tr>
            </thead>
            <tbody>
              {data.gaps.map((g) => (
                <tr key={g.messageId}>
                  <td>{g.question}</td>
                  <td>{g.count}</td>
                  <td>{g.reasons.map((r) => REASON[r] ?? r).join("、")}</td>
                  <td className="muted">{fmtTime(g.lastAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">這段期間沒有。</p>
        )}
      </section>

      <section>
        <h3>最近的回饋</h3>
        {data.feedback.length ? (
          <table>
            <thead>
              <tr><th></th><th>問題</th><th>回答（開頭）</th><th>引用</th></tr>
            </thead>
            <tbody>
              {data.feedback.map((f) => (
                <tr key={f.messageId}>
                  <td>{f.rating > 0 ? "👍" : "👎"}</td>
                  <td>{f.question}{f.comment && <div className="muted small">意見：{f.comment}</div>}</td>
                  <td className="small">{f.answer.slice(0, 120)}{f.answer.length > 120 ? "…" : ""}</td>
                  <td className="muted small">{f.cited.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">還沒有人按 👍 或 👎。</p>
        )}
      </section>

      <section>
        <h3>文件被引用的次數</h3>
        <table>
          <thead>
            <tr><th>文件</th><th>被引用</th><th>其中被 👎</th></tr>
          </thead>
          <tbody>
            {data.docs.map((d) => (
              <tr key={d.docId}>
                <td>{d.title}<div className="muted small">{d.docId}</div></td>
                <td>{d.cited}</td>
                <td className={d.citedInDown ? "warn-text" : "muted"}>{d.citedInDown}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h3>過期文件（超過 {data.staleDays} 天沒更新）</h3>
        {data.stale.length ? (
          <table>
            <thead>
              <tr><th>文件</th><th>負責人</th><th>最後更新</th><th>天數</th></tr>
            </thead>
            <tbody>
              {data.stale.map((d) => (
                <tr key={d.docId}>
                  <td>{d.title}<div className="muted small">{d.docId}</div></td>
                  <td>{d.owner ?? <span className="muted">未設定</span>}</td>
                  <td>{d.updatedAt ?? <span className="muted">未標日期（用匯入時間 {d.ingestedAt.slice(0, 10)}）</span>}</td>
                  <td>{d.ageDays}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">沒有。</p>
        )}
      </section>
    </div>
  );
}
