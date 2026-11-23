/**
 * LLM 評審（eval:e2e 和 rejudge 共用）：用比生成模型大一號的模型，對照回答引用的片段打分。
 */
import { llmJson } from "../../src/agent/llm.js";

export interface Judgement {
  covered: boolean[];
  correct: boolean;
  unsupported: boolean;
  note: string;
}

const JUDGE_SYSTEM = `你是嚴格的評審，檢查知識庫問答系統的回答。只根據提供的「參考片段」判斷，不要用你自己的知識。
- covered：依序判斷每個「必要重點」是否在回答中被正確提到（意思對就算，不用逐字）。
- correct：回答的主要結論正確、沒有跟參考片段矛盾 → true。
- unsupported：回答裡有參考片段沒有支持的具體事實（數字、名稱、做法）→ true。
- note：一句話說明扣分原因；沒問題就留空字串。`;

const JUDGE_SCHEMA = {
  type: "object",
  properties: {
    covered: { type: "array", items: { type: "boolean" } },
    correct: { type: "boolean" },
    unsupported: { type: "boolean" },
    note: { type: "string" },
  },
  required: ["covered", "correct", "unsupported", "note"],
};

/**
 * 參考片段的字數上限。原本 6000 字：wiki 總覽頁一頁就七千多字，後面的內容評審看不到，
 * 回答用到的正確內容會被當成「沒有根據」。16000 字配 16k context 放得下。
 */
export const REF_CHARS = 16000;

export async function judgeAnswer(
  q: { question: string; points: string[] },
  answer: string,
  sources: { id: string; content: string }[],
  model: string,
): Promise<Judgement> {
  const refs = sources.map((s) => `[${s.id}] ${s.content}`).join("\n\n").slice(0, REF_CHARS) || "（沒有）";
  const user = `問題：${q.question}\n\n必要重點：\n${q.points.map((p, i) => `${i + 1}. ${p}`).join("\n")}\n\n參考片段：\n${refs}\n\n回答：\n${answer}`;
  // 評審偶爾把 note 寫太長，JSON 被截斷：重試，最後一次要它把 note 寫短
  let j: Judgement | undefined;
  for (let i = 0; !j; i++) {
    try {
      // temperature 0：同樣的提示重試會得到一樣的輸出，所以重試時直接要求短 note
      const system = i === 0 ? JUDGE_SYSTEM : `${JUDGE_SYSTEM}\nnote 不要超過 60 個字。`;
      j = await llmJson<Judgement>(system, user, JUDGE_SCHEMA, { model, numCtx: 16384, numPredict: 600 });
    } catch (e) {
      if (i >= 2) throw e;
    }
  }
  j.covered = q.points.map((_, i) => Boolean(j.covered?.[i]));
  return j;
}
