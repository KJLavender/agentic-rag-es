/**
 * 連接器：把外部系統（資料夾、Google Drive、Confluence…）的文件同步進知識庫。
 * 每個連接器只負責「列出現在有哪些文件、各自的版本和權限、讀內容」；
 * 新增、更新、只改權限、刪除的判斷都在 sync.ts，所有連接器共用。
 */
export interface SourceItem {
  /** 在來源系統裡的穩定 id（資料夾連接器用相對路徑）。 */
  externalId: string;
  /** 檔名（決定檔案類型）。 */
  name: string;
  /** 顯示用的位置，會存成片段的 source。 */
  location: string;
  /** 內容版本：變了才重新切塊、算向量。資料夾用「修改時間 + 大小」，雲端服務用 etag / revision。 */
  version: string;
  /** 來源系統的最後修改時間（ISO）。 */
  modifiedAt: string;
  /** 從來源系統繼承的權限（群組）。檔案裡的 frontmatter acl 不採信。 */
  acl: string[];
  owner?: string;
  read(): Promise<Buffer>;
}

export interface Connector {
  list(): Promise<SourceItem[]>;
}

export interface SourceConfig {
  /** 只能是小寫英數和 -：會變成文件 id 的前綴。 */
  id: string;
  type: "folder";
  name: string;
  /** folder：資料夾路徑（必須在 CONNECTOR_ROOTS 底下）。 */
  root: string;
  enabled: boolean;
}

export const SUPPORTED = /\.(md|txt|pdf|pptx|docx)$/i;
