import type { ConversationView, RagUIMessage, SettingsView, UserView } from "../../src/shared/ui";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

export interface DocumentView {
  docId: string;
  title: string;
  acl: string[];
  source: string;
  chunks: number;
  kind?: string;
  owner?: string;
  updatedAt?: string;
  ingestedAt: string;
  sourceId?: string;
  pii: string[];
  stale: boolean;
}

export interface SourceView {
  id: string;
  type: string;
  name: string;
  root: string;
  enabled: boolean;
  items: number;
  lastSyncAt: string | null;
  lastResult: { added: number; updated: number; aclChanged: number; removed: number; unchanged: number; errors: { externalId: string; error: string }[] } | null;
}

export interface AuditRowView {
  id: number;
  at: string;
  userId: string;
  action: string;
  detail: unknown;
  messageId: number | null;
}

export interface InsightsView {
  days: number;
  totals: { questions: number; users: number; noAnswer: number; blocked: number; warned: number; up: number; down: number; avgLatencyMs: number; p95LatencyMs: number };
  daily: { day: string; questions: number; noAnswer: number; down: number }[];
  gaps: { question: string; count: number; reasons: string[]; lastAt: number; messageId: number }[];
  docs: { docId: string; title: string; cited: number; citedInDown: number }[];
  feedback: { messageId: number; question: string; answer: string; comment: string | null; rating: number; createdAt: number; cited: string[] }[];
  stale: { docId: string; title: string; owner?: string; updatedAt?: string; ingestedAt: string; ageDays: number }[];
  staleDays: number;
}

export const api = {
  me: () => call<{ user: UserView; settings: SettingsView }>("/api/me"),
  users: () => call<UserView[]>("/api/users"),
  login: (userId: string) => call("/api/login", { method: "POST", body: JSON.stringify({ userId }) }),
  saveSettings: (s: Partial<SettingsView>) => call<SettingsView>("/api/settings", { method: "PUT", body: JSON.stringify(s) }),
  conversations: () => call<ConversationView[]>("/api/conversations"),
  conversation: (id: string) => call<{ id: string; title: string; messages: RagUIMessage[] }>(`/api/conversations/${id}`),
  deleteConversation: (id: string) => call(`/api/conversations/${id}`, { method: "DELETE" }),
  feedback: (messageId: number, rating: number) => call("/api/feedback", { method: "POST", body: JSON.stringify({ messageId, rating }) }),
  documents: () => call<DocumentView[]>("/api/documents"),
  insights: (days: number) => call<InsightsView>(`/api/admin/insights?days=${days}`),
  sources: () => call<SourceView[]>("/api/admin/sources"),
  addSource: (s: { id: string; name: string; root: string }) => call<SourceView[]>("/api/admin/sources", { method: "POST", body: JSON.stringify(s) }),
  syncSource: (id: string) => call(`/api/admin/sources/${id}/sync`, { method: "POST", body: "{}" }),
  toggleSource: (id: string, enabled: boolean) => call(`/api/admin/sources/${id}`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
  removeSource: (id: string) => call(`/api/admin/sources/${id}`, { method: "DELETE" }),
  audit: (qs: string) => call<AuditRowView[]>(`/api/admin/audit?${qs}`),
  deleteUserData: (id: string) => call<{ conversations: number }>(`/api/admin/users/${id}/data`, { method: "DELETE" }),
  /** 文字檔送 content；PDF / PPTX / Word 送 base64 的 data。 */
  upload: (filename: string, file: { content?: string; data?: string }, acl: string[]) =>
    call<{ docId: string; chunks: number; embedded: number; pages?: number }>("/api/documents", { method: "POST", body: JSON.stringify({ filename, ...file, acl }) }),
};
