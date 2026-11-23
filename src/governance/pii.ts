/**
 * 個資偵測與遮蔽。用在三個地方：
 *   1. 匯入：片段內容和頁面文字在算向量、寫進 ES 之前先遮蔽（索引裡不留原文），頁面截圖上對應的那幾行塗黑。
 *   2. 回答：送出前再掃一次（看圖模型或生成模型可能把個資寫出來）。
 *   3. 紀錄：使用者問題存進 SQLite 前遮蔽。
 *
 * 內建台灣常見格式：身分證／居留證字號（驗檢查碼）、手機、市話、Email、信用卡號（驗 Luhn）。
 * 組織自己的格式（學號、員工編號）用 PII_PATTERNS 加，例如 PII_PATTERNS="學號=\b[A-Z]\d{7}\b;員工編號=\bE\d{6}\b"。
 * 公司的公務聯絡方式（資安專線的信箱、值班手機）不是個資，但格式一樣：文件負責人可以在文件的中繼資料列出例外
 * （_meta.json 的 piiAllow、frontmatter 的 pii_allow），只放行列出的那幾個值，其他照樣遮蔽。
 * 規則式偵測抓不到人名和地址，這是已知限制（見 README）。
 */
import { config } from "../config.js";

interface Detector {
  type: string;
  re: RegExp;
  valid?: (m: string) => boolean;
}

/** 身分證、新式居留證：第一碼英文字母換成兩位數，加權總和是 10 的倍數。 */
export function validTwId(id: string): boolean {
  const s = id.toUpperCase();
  if (!/^[A-Z][1289]\d{8}$/.test(s)) return false;
  const letters = "ABCDEFGHJKLMNPQRSTUVXYWZIO";
  const n = letters.indexOf(s[0]) + 10;
  const digits = [Math.floor(n / 10), n % 10, ...s.slice(1).split("").map(Number)];
  const weights = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];
  return digits.reduce((sum, d, i) => sum + d * weights[i], 0) % 10 === 0;
}

export function luhn(num: string): boolean {
  const d = num.replace(/\D/g, "");
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let x = Number(d[d.length - 1 - i]);
    if (i % 2) x = x * 2 > 9 ? x * 2 - 9 : x * 2;
    sum += x;
  }
  return sum % 10 === 0;
}

const BUILTIN: Detector[] = [
  { type: "身分證字號", re: /(?<![A-Za-z0-9])[A-Z][1289]\d{8}(?!\d)/g, valid: validTwId },
  { type: "Email", re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
  { type: "信用卡號", re: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, valid: luhn },
  { type: "手機", re: /(?<!\d)(?:\+886[- ]?9|09)\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/g },
  // 市話要有括號或連字號，避免把一般數字當成電話
  { type: "市話", re: /(?:\(0\d{1,2}\)\s?|(?<!\d)0\d{1,2}-)\d{3,4}-?\d{4}(?!\d)/g },
];

function customDetectors(spec: string): Detector[] {
  return spec
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf("=");
      if (i <= 0) throw new Error(`PII_PATTERNS 格式不對：${s}（要寫成 名稱=正規表示式）`);
      return { type: s.slice(0, i).trim(), re: new RegExp(s.slice(i + 1), "g") };
    });
}

let cached: { spec: string; list: Detector[] } | null = null;
function detectors(): Detector[] {
  if (cached?.spec !== config.piiPatterns) cached = { spec: config.piiPatterns, list: [...BUILTIN, ...customDetectors(config.piiPatterns)] };
  return cached.list;
}

export interface Redaction {
  text: string;
  /** 遮蔽了哪些類型、各幾處。 */
  found: Record<string, number>;
}

const digits = (s: string) => s.replace(/[\s()+-]/g, "").toLowerCase();

/**
 * 找出個資並換成「［已遮蔽：類型］」。關掉（PII_MODE=off）時原樣回傳。
 * allow：放行的值（比對時忽略空白、括號、連字號和大小寫）。
 */
export function redact(text: string, enabled = config.piiMode !== "off", allow: string[] = []): Redaction {
  const found: Record<string, number> = {};
  if (!enabled || !text) return { text, found };
  const allowed = new Set(allow.map(digits));
  let out = text;
  for (const d of detectors()) {
    out = out.replace(d.re, (m) => {
      if (d.valid && !d.valid(m)) return m;
      if (allowed.has(digits(m))) return m;
      found[d.type] = (found[d.type] ?? 0) + 1;
      return `［已遮蔽：${d.type}］`;
    });
  }
  return { text: out, found };
}

export const hasPii = (text: string) => Object.keys(redact(text, true).found).length > 0;
