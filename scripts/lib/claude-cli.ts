/**
 * 本機 Claude Code CLI 當 LLM backend（走 Claude 訂閱，不需要 API key）。
 * 只用在離線腳本（產生訓練資料、編譯 wiki、抽知識圖譜），線上問答仍然用本機 Ollama。
 * corpus-local/ 的真實文件不可以送進來：呼叫端要先用 localOnlyDocs() 排除。
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { docIdFrom } from "../../src/ingest/chunk.js";

export function claudeJson<T>(system: string, prompt: string, schema: object, model = process.env.CLAUDE_MODEL ?? "sonnet"): Promise<T> {
  const args = ["-p", "--output-format", "json", "--model", model, "--effort", "medium",
    "--system-prompt", system, "--json-schema", JSON.stringify(schema), "--tools", "", "--setting-sources", "", "--no-session-persistence"];
  return new Promise((resolve, reject) => {
    const p = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      try {
        const j = JSON.parse(out) as { is_error?: boolean; structured_output?: T; result?: string };
        if (code !== 0 || j.is_error || !j.structured_output) return reject(new Error(`claude CLI 失敗（${code}）：${(j.result ?? err).slice(0, 300)}`));
        resolve(j.structured_output);
      } catch {
        reject(new Error(`claude CLI 輸出不是 JSON（${code}）：${(out || err).slice(0, 300)}`));
      }
    });
    p.stdin.end(prompt, "utf8");
  });
}

/** corpus-local/ 的文件（真實資料、可能有個資）：只能用本機模型處理。 */
export function localOnlyDocs(): Set<string> {
  return new Set(existsSync("corpus-local") ? readdirSync("corpus-local").filter((f) => /\.(pdf|pptx|docx|md|txt)$/i.test(f)).map(docIdFrom) : []);
}

/** 失敗重試幾次（CLI 偶爾逾時或格式不對）。 */
export async function retry<T>(f: () => Promise<T>, times = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= times) throw e;
    }
  }
}
