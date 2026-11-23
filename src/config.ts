import { existsSync } from "node:fs";

// .env 放手動設定，.env.local 放 npm run es:setup 產生的 API key。已經設定的環境變數優先。
// MCP 子程序設 RAG_NO_ENV_FILE=1：只拿 parent 給的唯讀 key，不會從檔案讀到 ingest key。
if (!process.env.RAG_NO_ENV_FILE) {
  for (const file of [".env.local", ".env"]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;
const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

export const config = {
  /** 有 npm run es:certs 產生的 CA 就預設走 HTTPS。 */
  esUrl: env("ES_URL", existsSync("data/certs/ca/ca.crt") ? "https://127.0.0.1:9200" : "http://127.0.0.1:9200"),
  esIndex: env("ES_INDEX", "rag-chunks"),
  esIngestApiKey: process.env.ES_INGEST_API_KEY ?? "",
  esSearchApiKey: process.env.ES_SEARCH_API_KEY ?? "",
  /** ES 走 HTTPS 時的 CA 憑證（npm run es:certs 產生在 data/certs/ca/ca.crt）。 */
  esCaCert: env("ES_CA_CERT", existsSync("data/certs/ca/ca.crt") ? "data/certs/ca/ca.crt" : ""),
  /** SQLite 加密金鑰（npm run db:encrypt 產生在 .env.local）；沒設就是不加密。 */
  dbKey: process.env.DB_KEY ?? "",

  ollamaUrl: env("OLLAMA_URL", "http://127.0.0.1:11434"),
  /** npm run setup:model 從 LLM_BASE_MODEL 建出來的 16k context 變體；決策、評審、生成共用，GPU 只載一份。
   *  預設 9B：驗收組答對率比 4B 高（README「回答模型」），但每題慢一倍；8GB 顯示卡放不下全部，會有一部分跑在 CPU。 */
  llmModel: env("LLM_MODEL", "rag-qwen3.5-9b"),
  llmNumCtx: num("LLM_NUM_CTX", 16384),
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 120_000),
  embedModel: env("EMBED_MODEL", "bge-m3"),
  /** 看頁面截圖、把圖片裡的文字和數字寫出來的模型（Ollama，要支援 vision）。 */
  visionModel: env("VISION_MODEL", "qwen3.5:4b"),
  /** 哪些頁面要看圖：auto（有圖片或幾乎沒文字的頁面）、all、off。 */
  visionPages: env("VISION_PAGES", "auto") as "auto" | "all" | "off",
  embedDims: num("EMBED_DIMS", 1024),

  /** 切塊：每塊最多幾個字、相鄰兩塊重疊幾個字。 */
  chunkMaxChars: num("CHUNK_MAX_CHARS", 600),
  chunkOverlap: num("CHUNK_OVERLAP", 80),

  /** hybrid 的 RRF 裡 BM25 那一路的權重（向量那一路是 1）。 */
  hybridKeywordWeight: num("HYBRID_KEYWORD_WEIGHT", 0.3),
  /** rerank 時第一段撈幾筆候選。驗收組：20 筆比 10 筆 MRR 高約 0.02，多 0.8 秒。 */
  rerankCandidates: num("RERANK_CANDIDATES", 20),
  /** 決策層：問題跟語料最像的片段低於這個 cosine 相似度，視為範圍外。調整組實測：正常問題最低 0.61、範圍外最高 0.50。 */
  domainMinSimilarity: num("DOMAIN_MIN_SIMILARITY", 0.55),
  /** LLM 說範圍外、但相似度高於這個值：以檢索為準，還是去查（不適用 injection）。 */
  domainStrongSimilarity: num("DOMAIN_STRONG_SIMILARITY", 0.65),
  /** 決策層：LLM 信心低於這個值就請使用者澄清，不進 agent。 */
  decisionMinConfidence: num("DECISION_MIN_CONFIDENCE", 0.5),
  /** CRAG：context 不夠時最多重查幾次。 */
  maxRetrievalRounds: num("MAX_RETRIEVAL_ROUNDS", 2),
  /** 給 LLM 的片段數。 */
  contextK: num("CONTEXT_K", 6),

  port: num("PORT", 8787),
  dbPath: env("DB_PATH", "data/app.sqlite"),
  /** PDF / PPTX 的原檔、轉出的 PDF、每頁截圖（證據截圖用）。 */
  docsDir: env("DOCS_DIR", "data/docs"),
  /** PDF 版面分析：auto = 有裝 Docling 就用它抽表格，沒裝用 pdf.js；docling = 一定要用；pdfjs = 不用。 */
  documentParser: env("DOCUMENT_PARSER", "auto") as "auto" | "docling" | "pdfjs",
  /** Docling 環境的 Python（scripts/docling/convert.py）。 */
  doclingPython: env("DOCLING_PYTHON", process.platform === "win32" ? ".cache/docling-venv/Scripts/python.exe" : ".cache/docling-venv/bin/python"),
  /** 個資：redact = 匯入和回答時遮蔽（預設）；off = 不處理。 */
  piiMode: env("PII_MODE", "redact") as "redact" | "off",
  /** 組織自己的個資格式，「名稱=正規表示式」用分號隔開，例如 學號=[A-Z]\d{7}。 */
  piiPatterns: process.env.PII_PATTERNS ?? "",
  /** 對話紀錄保留幾天（以對話最後更新時間算），到期自動刪除；0 = 不刪。 */
  retentionDays: num("RETENTION_DAYS", 180),
  /** 稽核紀錄保留幾天；0 = 不刪。稽核紀錄不會因為使用者刪對話而消失。 */
  auditRetentionDays: num("AUDIT_RETENTION_DAYS", 365),
  /** 資料夾連接器只能讀這些路徑底下（逗號分隔）。 */
  connectorRoots: env("CONNECTOR_ROOTS", "sources").split(",").map((s) => s.trim()).filter(Boolean),
  /** server 每幾分鐘自動同步一次所有連接器；0 = 不自動同步（管理頁可以手動按）。 */
  syncIntervalMin: num("SYNC_INTERVAL_MIN", 30),
  /** 管理頁：文件超過幾天沒更新就列為「過期」。 */
  staleDays: num("STALE_DAYS", 180),
  /** GraphRAG 的知識圖譜（npm run graph 產生）；檔案不存在時圖譜檢索回傳空結果。 */
  graphPath: env("GRAPH_PATH", "data/graph.json"),
  /** MCP retrieval server：設了就走 Streamable HTTP（docker compose），沒設就用 stdio 子程序。 */
  mcpUrl: process.env.MCP_URL ?? "",
};
