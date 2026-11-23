import { useState } from "react";
import type { UserView } from "../../src/shared/ui";
import { Documents } from "./Documents";
import { Insights } from "./Insights";
import { Sources } from "./Sources";
import { Audit } from "./Audit";

const TABS = [
  { id: "insights", label: "使用狀況" },
  { id: "documents", label: "文件" },
  { id: "sources", label: "資料來源" },
  { id: "audit", label: "稽核" },
] as const;

/** 管理頁（admin 群組才看得到）：使用狀況、文件、資料來源、稽核。 */
export function Admin({ user }: { user: UserView }) {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("insights");
  return (
    <div className="docs">
      <div className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </div>
      {tab === "insights" && <Insights />}
      {tab === "documents" && <Documents user={user} />}
      {tab === "sources" && <Sources />}
      {tab === "audit" && <Audit />}
    </div>
  );
}
