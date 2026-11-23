import { test } from "node:test";
import assert from "node:assert/strict";
import { luhn, redact, validTwId } from "../src/governance/pii.js";

test("validTwId：檢查碼對才算（A123456789 是常見的合法範例）", () => {
  assert.equal(validTwId("A123456789"), true);
  assert.equal(validTwId("A123456788"), false);
  assert.equal(validTwId("A323456789"), false);
});

test("luhn：測試用卡號 4111 1111 1111 1111 合法，改一碼就不合法", () => {
  assert.equal(luhn("4111 1111 1111 1111"), true);
  assert.equal(luhn("4111 1111 1111 1112"), false);
});

test("redact：遮蔽身分證、手機、市話、Email、信用卡，並計數", () => {
  const r = redact("王小明 A123456789，手機 0912-345-678，公司 (02)2345-6789，信箱 ming@example.com，卡號 4111-1111-1111-1111。", true);
  assert.equal(r.text, "王小明 ［已遮蔽：身分證字號］，手機 ［已遮蔽：手機］，公司 ［已遮蔽：市話］，信箱 ［已遮蔽：Email］，卡號 ［已遮蔽：信用卡號］。");
  assert.deepEqual(r.found, { 身分證字號: 1, 手機: 1, 市話: 1, Email: 1, 信用卡號: 1 });
});

test("redact：不把一般數字、版本號、檢查碼不對的字串當成個資", () => {
  const s = "RTO 2 小時、qwen3.5:4b、OPS-DC-1028、分機 5566、2026-07-01、A123456788、測試 121 個";
  assert.deepEqual(redact(s, true), { text: s, found: {} });
});

test("redact：PII_MODE=off 時原樣回傳", () => {
  assert.equal(redact("A123456789", false).text, "A123456789");
});

test("redact：allow 裡的值（公務聯絡方式）不遮，其他照樣遮；比對忽略連字號和大小寫", () => {
  const r = redact("資安信箱 Security@yunqiao.example、值班 0900000711；承辦人手機 0912-345-678。", true, ["security@yunqiao.example", "0900-000-711"]);
  assert.equal(r.text, "資安信箱 Security@yunqiao.example、值班 0900000711；承辦人手機 ［已遮蔽：手機］。");
});
