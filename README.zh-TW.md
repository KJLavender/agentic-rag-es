# Agentic RAG on Elasticsearch

[English](README.md) | **繁體中文**

在聊天框問一個問題，系統會去你的文件裡找出相關段落，讓語言模型只根據這些段落寫出答案，並標明用了哪幾段。文件裡查不到時，它會回答「沒有相關資料」，不會用猜的。

這種做法叫 RAG（retrieval-augmented generation，檢索增強生成）：先搜尋，再讓模型只靠搜尋到的內容回答。整個系統跑在一台機器上：Elasticsearch（搜尋引擎）放在 Docker，兩個模型透過 Ollama 跑在 8 GB 顯示卡上，`qwen3.5:9b` 負責寫答案，`bge-m3` 負責產生 embedding（用一串數字代表文字的意思，拿來找意思相近的段落）。

![聊天畫面](docs/images/chat.png)

## 功能

可以問 Markdown、PDF、PowerPoint、Word 的內容。內建語料是我其他公開專案的繁體中文文件，加上產生出來的測試用 SOP（作業流程）和簡報。

- 搜尋有四種模式，查的是同一個索引：`keyword`（BM25，傳統的字詞比對）、`vector`（kNN，找意思最近的）、`hybrid`（兩者用加權 RRF，即 reciprocal rank fusion，合併排名）、`cascade`（先嚴格比對關鍵字，不夠再用向量補）。任何一種模式都可以再用第二個模型（reranker）把前 20 筆重新打分。
- 問題進到 agent 之前，先過一道決策步驟：先看簡單規則，再看問題跟語料有多接近，最後由 LLM 做一次有固定格式的判斷。離題的問題和 prompt injection（藏在文字裡、想給模型下新命令的攻擊）會在這裡被擋下。
- 檢索迴圈是程式在控制，不是模型決定。程式先搜尋，再問模型「這些夠不夠回答」；不夠就改寫查詢、換一個沒試過的模式再查，最多再查 2 輪。還是不夠就拒答。這種做法叫 CRAG。
- 回答的 agent 用 Pi（`@mariozechner/pi-agent-core`）做的。它只有兩個唯讀工具 `search` 和 `get_document`，透過 MCP（Model Context Protocol，讓 LLM 應用程式呼叫工具的通用協定）提供，呼叫次數有硬上限。
- 引用查核會確認答案裡引用的每個片段 id，都是這一輪真的檢索到的。編造的來源會被移除並標上警告。
- 每個被引用的 PDF 或 PowerPoint 片段，介面都會顯示那一頁的截圖（用到的幾行框起來）、引用原文，以及「開啟原文第 N 頁」的連結。
- 「要怎麼做」的問題用固定格式回答：摘要、前置條件、照原文順序的全部步驟（每步附來源）、注意事項。系統會把前後片段一起抓進來，避免跨頁的步驟漏掉。
- 權限是以文件為單位。MCP server 會在每個 Elasticsearch 查詢裡加上權限條件，模型改不了。
- 聊天介面有串流回答、編號引用、過程面板（決策、每一輪檢索、評審結果、工具呼叫）、對話紀錄、設定、讚／倒讚和文件上傳。SQLite 存使用者、設定、對話、每則訊息的完整 trace、回饋和稽核紀錄。
- 給團隊用的部分（見[給一個團隊用](#給一個團隊用)）：資料夾連接器自動同步文件並沿用來源權限；管理頁看使用狀況、答不出來的問題、過期文件和稽核紀錄；匯入和回答時遮蔽個資；紀錄有保存期限。

## 運作方式

```
瀏覽器（React、AI SDK useChat）
   |  UI message stream（SSE）
   v
Backend（Fastify）                                    SQLite
 1 決策層    規則 -> 領域相似度 -> LLM                 users / settings / conversations
 2 CRAG 迴圈 檢索 -> 評審 -> 重查（最多 2 輪）         messages + 完整 trace / feedback
 3 Pi agent  工具：search、get_document                tool_audit
 4 引用查核  引用的 id 必須是檢索到的 id 的子集
   |  MCP（本機用 stdio；Docker 裡用 Streamable HTTP + Bearer token）
   |  使用者群組放在 request 的 _meta，不在工具參數裡
   v
MCP retrieval server（唯讀）                          Ollama（宿主機 GPU）
 search(mode, query, k, rerank) / get_document  --->  bge-m3 embedding
 每個 ES 查詢都套 ACL filter，寫稽核紀錄，             qwen3.5:9b（16k context 變體）
 選用的 cross-encoder rerank（CPU）
   |  只能讀一個 index 的 API key
   v
Elasticsearch 9.5（Basic 授權）
 content：  ICU tokenizer + 繁轉簡 filter（BM25）
 embedding：dense_vector 1024 維、cosine（kNN）
 metadata： 標題、章節路徑、來源、acl

Ingestion：Markdown -> 依標題切塊 ->「文件 > 章節」前綴 -> embedding -> upsert
           PDF / PPTX / DOCX ->（LibreOffice 轉 PDF）-> 逐頁抽出每一行與位置 + 每頁截圖 -> 切塊
```

## PDF、PowerPoint 與證據截圖

![證據卡：用到的原文標黃，頁面截圖上框出位置](docs/images/evidence.png)

PPTX、DOCX 先用 LibreOffice（headless）轉成 PDF，所以所有格式都走同一條路。`pdfjs-dist` 逐頁一行一行讀出文字和每一行在頁面上的位置，每一頁也會渲染成 JPEG。一張投影片是一個片段，標題是「投影片 N｜投影片標題」。PDF 依長度切塊，字比內文大的短行當成章節標題。每一行的位置存在片段的 `layout` 欄位（不建索引），只有 backend 要求時，MCP server 才會回傳。

證據卡會把回答真正用到的行標出來。判斷方式是拿引用這個片段的句子，跟每一行比對字元 bigram 的重疊。截圖和原始檔都要先由 backend 問 MCP server「這個使用者看不看得到這份文件」，沒權限就拿不到。

被判成 `procedure` 的問題，系統還會把最相關片段的前後片段抓進來；步驟看起來不完整時，prompt 會要求明說。

下面是看抽出來的文字才發現的真實 PDF 問題：

| 問題 | 處理 |
|---|---|
| Chrome 列印的 PDF 會把部分漢字抽成康熙部首：「執⾏」的「⾏」是 U+2F8F 不是「行」，搜「執行」就找不到 | U+2F00–2FDF 用 NFKC 轉回；部首補充區（⻑ → 長）用對照表 |
| 自動換行把詞切斷（抽／樣），BM25 斷不出詞 | 把行接回去：中文直接接、英文補空白；全形句尾標點、條列編號、字體大小跳動時保留換行 |
| 每頁重複的頁首頁尾 | 頁面最上、最下 12% 且在多數頁面重複的行不索引 |
| 中文檔名讓片段 id 含中文，引用查核認不出來 | id 一律是 `[a-z0-9-]`；非英數檔名加短雜湊 |

結果來自 `eval/golden-files.json`：針對產生的 SOP PDF 和簡報的 13 題（其中 4 題是 SOP，另有 3 題陷阱題），加上我舊 repo 裡三份真實 PDF 的 6 題。真實 PDF 含個資，只放在本機。

| 指標 | 產生的 PDF／PPTX | 真實 PDF（僅本機） |
|---|---|---|
| 標準片段有進到 context | 100% | 83% |
| 答案正確（評審） | 92% | 83% |
| 重點涵蓋率（評審） | 85% | 72% |
| 無據內容（評審） | 8% | 17% |
| 引用查核通過 | 100% | 83% |
| SOP 回答列齊所有步驟 | 3/4 | 1/2 |
| 引用 PDF／PPT 時證據截圖可用 | 13/13 | 6/6 |
| 陷阱題（ACL 外洩、查無答案） | 2/3 | 不適用 |

人工檢查回答後發現兩個問題，都在這次評測之後才修。「要打哪支電話」被當成流程題，塞了不相關的步驟；「Kafka 要怎麼備份」借用了 Elasticsearch 的步驟，而不是說查不到。現在決策步驟把單一事實題判成 fact，SOP 的 prompt 也規定片段裡沒有那個系統的流程就要回答「沒有相關資料」。真實 PDF 沒答好的是一題表格題（資料表結構在 SQL dump 裡，切塊效果差）和一題步驟分散在報告兩個章節的 SOP。

### 圖片裡的文字

截圖、照片、掃描頁、貼上的圖表沒有文字層，原本完全搜不到。現在匯入時，有點陣圖（或幾乎沒有文字）的頁面會交給本機的看圖模型（Ollama 上的 `qwen3.5:4b`）。模型只寫出圖片裡才有的內容：圖表標題和數字、截圖裡的字、掃描的表單。跟頁面上本來就選得到的文字重複的行會被拿掉。剩下的內容變成這一頁多出來的一個片段（`kind: image`），跟其他片段一樣建 embedding 和索引。證據卡會標示這段是模型寫的描述，下面附上頁面截圖，可以自己對照原圖。描述依圖片雜湊快取，重新匯入不用重算。頁面圖片只送到本機的 Ollama。

為了測這個功能，`dc-inspection.pdf` 把重點資訊全部放在圖片裡：一張長條圖、一張 UPS 面板截圖、一張掃描的簽核表。f14～f17 四題問的就是這些內容。

| `golden-files.json` 驗收組（17 題 + 4 題陷阱） | 沒有圖片片段 | 有圖片片段 |
|---|---|---|
| 標準片段進了 context | 76% | 100% |
| 答案正確（評審） | 71% | 94% |
| 只在圖片裡的題目答對 | 0 / 4 | 3 / 4 |
| 有無據內容（評審） | 18% | 0% |

沒有圖片片段時，兩題圖片題被當成範圍外擋掉，第三題說查不到日期，第四題拿 Elasticsearch 的 SOP 來回答。有圖片片段後唯一答錯的是「巡檢發現機房有哪些設備要處理？」。決策步驟把它判成流程題，SOP 的 prompt 又因為那頁只列項目、沒有步驟而拒答。現在的 prompt 改成：片段講的是對的對象、只是沒有步驟時，就照一般方式回答。手動重問這題已經答對，但沒有整組重跑。那次回答裡，4B 模型還寫了「91% 未達 85% 警戒線」，證據卡上的截圖一看就知道錯了。規則判分把一題陷阱題（「量到的溫度是幾度？」）算成失敗，但回答其實正確說明報告裡沒有溫度。三份真實 PDF 共 97 頁，其中 64 頁產生了圖片片段。

## 評測

Golden set（[`eval/golden.json`](eval/golden.json)）有 48 題，都是依語料手寫的。分成調整組（開發時會看）和驗收組（從來不拿來調任何參數）。另外有 14 題陷阱題：範圍外、直接 prompt injection、藏在文件裡的 injection、ACL 外洩、領域內但答案不存在、閒聊。

標準答案標的是證據句子，不是片段 id：片段內容包含那句話就算相關。所以改了切塊方式，標註也不會默默失效。

### 檢索（驗收組 24 題）

Hit@k 是標準片段出現在前 k 名的題目比例。MRR@10 是「第一個標準片段的名次取倒數」的平均，越高越好，1.0 是滿分。加 `rerank=true` 時，第一段先撈 20 個候選，再用 cross-encoder（`bge-reranker-base`，ONNX、CPU）重新打分，回傳前 k 個。

| 模式 | Hit@1 | Hit@3 | Hit@5 | MRR@10 | 加 rerank：Hit@1 | Hit@5 | MRR@10 |
|---|---|---|---|---|---|---|---|
| keyword（BM25） | 67% | 75% | 83% | 0.736 | 83% | 100% | 0.906 |
| vector（kNN） | 67% | 83% | 88% | 0.764 | 83% | 92% | 0.873 |
| hybrid（加權 RRF） | 58% | 83% | 92% | 0.729 | 88% | 96% | 0.922 |
| cascade | 58% | 83% | 83% | 0.699 | 83% | 92% | 0.868 |

只有第一段時，每題 17～58 ms；rerank 約多 0.9 秒（20 個候選、CPU）。在 8 GB 的 RTX 3060 Ti 上量的。調整組上單用 keyword 弱很多（Hit@5 63%）；加了 rerank 之後，兩組的每種模式都在 MRR 0.9 左右。

這些檢索數字是 2026-10-21 重新量的，那時語料裡的 PowerBI MCP 文件已更新，並新增了三份。變差的是 q44（「每日變動分析用了哪些時間窗？」）：新的 .pbix 匯入文件也列了時間窗，排到標準片段前面。驗收組的標準答案我沒有改。下面的 rerank 模型比較和端到端結果，是在這次語料更新之前量的。

### 選 rerank 模型

`scripts/eval-rerank.ts` 在驗收組上比較不同模型和候選數（hybrid 候選）。小模型在兩組都贏，所以在調整組做的選擇到驗收組也成立。

| 設定 | MRR@10 | Hit@5 | 每題 rerank 時間 |
|---|---|---|---|
| 不 rerank | 0.773 | 92% | 無 |
| `bge-reranker-v2-m3`（568M、int8），20 個候選 | 0.861 | 96% | 3.4 s |
| `bge-reranker-base`（278M、int8），10 個候選 | 0.885 | 96% | 0.7 s |
| `bge-reranker-base`（278M、int8），20 個候選 | 0.906 | 100% | 1.6 s |

我的推測，沒驗證過：int8 量化對 v2-m3 傷得比較重。它的 fp32 版（2.2 GB）在 CPU 上太慢，這裡沒測。rerank 分數也可以當相關性訊號：門檻 0.5 時，保留 96% 的標準片段、濾掉 53～68% 的其他片段，跟 LLM 評審差不多（保留 91～93%、濾掉 65～75%）。

### 其他 rerank 後端

後端用 `RERANKER` 設定，可選：程序內的 cross-encoder（預設）、任何 `llama-server --reranking`（`/v1/rerank`）、走 System One API（`/v1/systemone`）的 decision model，或本機 LLM。llama.cpp 可以跑開源的 Julia-1、Laya、Kev 這幾個 decision model，雲端的 Jev 用同一種格式。後端失敗或逾時，就退回第一段的排序，MCP 稽核紀錄會記下來。System One 的位址不在本機時會拒絕使用，除非設 `RERANK_ALLOW_REMOTE=1`，因為那等於把文件片段送出本機。

`scripts/eval-rerankers.ts` 用每個後端重排同一批 hybrid 候選，輸出 NDCG、MRR 變化的配對 bootstrap 95% 信賴區間、依題型（單一事實、要綜合多段、換句話說）拆開的 MRR、延遲，以及最高分能不能分辨「有答案」和「沒答案」的題目。decision model 的問法在調整組上選，驗收組用選好的問法只跑一次；其他問法是事後才在驗收組上跑，只用來診斷。

| 全部 48 題，hybrid，20 個候選 | MRR@10 | 跟 bge 比（95% CI） | 調整組 MRR | 驗收組 MRR | 跑在 | 每題 p50 |
|---|---|---|---|---|---|---|
| 不 rerank | 0.707 | −0.171（−0.259 ~ −0.076） | 0.684 | 0.729 | 無 | 無 |
| `bge-reranker-base`（278M cross-encoder、ONNX） | 0.878 | 基準 | 0.833 | 0.922 | CPU | 0.8 s |
| Kev-4B（decision model、Q4、`choice` 問法） | 0.840 | −0.037（−0.142 ~ +0.063） | 0.910 | 0.771 | GPU | 1.9 s |
| 本機 LLM（`qwen3.5:4b`，一次替 20 段打分） | 0.830 | −0.048（−0.137 ~ +0.045） | 0.797 | 0.862 | GPU | 10.7 s |
| `Qwen3-Reranker-0.6B`（Q8、llama.cpp） | 0.788 | −0.090（−0.147 ~ −0.039） | 0.777 | 0.799 | CPU | 14.6 s |
| Laya（421M decision model、`doc` 問法） | 0.24 | 差很多 | 0.283 | 0.203 | CPU | 17 s |
| Julia-1（144M decision model、`choice` 問法） | 0.16 | 差很多 | 0.244 | 0.080 | CPU | 2.1 s |
| `bge-reranker-base`，50 個候選 | 0.899 | 比 20 個 +0.021 | 0.875 | 0.924 | CPU | 2.0 s |

48 題是調整組 24 題加驗收組 24 題（單一事實 30、綜合多段 8、換句話說 10）。bootstrap 是對題目重抽，所以信賴區間反映的是「只有 48 題」的不確定性。PDF／PPTX 題組的第一段已經是 MRR 0.962，沒有任何後端能再改善（bge 0.923、Kev 0.962）。延遲只能互相比較：有幾輪跑的時候，電腦上還有其他程式。

從這些結果我得到的結論：

- 預設維持 `bge-reranker-base`、20 個候選。沒有任何後端顯著比它好，而且只有它同時是最準的，又跑在 CPU 上，不跟答案模型搶 GPU。50 個候選只多 0.02 MRR，在重跑一次就會差 0.04 的雜訊範圍內，時間卻是 2.4 倍。
- Kev-4B 跟 bge 打平。它在調整組領先（0.910 對 0.833，但信賴區間含 0），到了驗收組三種問法都輸（0.77～0.84 對 0.92）。只用 24 題挑問法，會過擬合。
- 小的開源 decision model 不能直接當 reranker 用。Julia-1 和 Laya 把標準片段排得比亂排還後面。Laya 對幾乎每段 300～600 字的真實片段，「這段能回答問題嗎？」都給 0.6～0.9；Julia-1 換個問法，排名就整個反過來。它們是設計來在幾個短選項中挑一個的，也許比較適合當決策步驟的分類器，這個我還沒試。
- 在這份語料上，Qwen3-Reranker 顯著比小的 bge 模型差，在 CPU 上還慢 17 倍。它對很多候選都給接近 1.0 的分數。
- llama.cpp 的 decision model server 還很新。Kev 的 server 大約處理一千個請求後就不再回應，GPU 卻一直維持 100%。評測會重開 server，從分數快取接著跑。真的要用之前請先再確認。
- rerank 分數分得出「有答案」和「沒答案」的題目（最高分的 AUROC 0.98～1.00，第一段是 0.80）。但只有 6 題沒答案的題目，這只是之後設門檻的線索，還不是證據。

### 微調 embedding 模型（沒有幫助）

檢索漏掉的題目，大多是用詞對不上：問題說「電費」，文件寫「度電」。常見的解法是用自己的文件微調 embedding 模型，所以我用 `scripts/finetune/` 裡的腳本試了一次。

- 訓練資料：用 Claude Code CLI（Sonnet）替 287 個公開片段各寫三個口語問題。它沒看過評測題；產生的問題裡有 19 題跟評測題太像（cosine ≥ 0.85），已經丟掉。`corpus-local/` 的真實 PDF 沒有送出去。最後得到 783 組訓練配對、59 組驗證配對。
- 訓練方式：只訓練 bge-m3 attention 和 dense 層上的 LoRA（5.68 億參數裡的 710 萬），loss 是 InfoNCE，同一批的其他片段當負例（`CachedMultipleNegativesRankingLoss`），困難負例可選。全參數微調在 8GB GPU 上放不下。訓練完轉成 GGUF 放進 Ollama。沒訓練過的模型照同樣流程轉出來，向量跟 Ollama 官方的 bge-m3 完全一樣（cosine 1.00000），所以轉檔本身不會造成差異。

結果反而變差：

| 向量檢索 MRR@10 | 驗證集（產生的問題） | 調整組（我寫的題目） |
|---|---|---|
| bge-m3，沒有微調 | 0.538 | **0.743** |
| lr 1e-4、2 個 epoch、困難負例 | 0.583 | 0.584 |
| lr 5e-5、1 個 epoch | 0.566 | 0.653 |
| lr 2e-5、1 個 epoch、困難負例 | 0.543 | 0.685 |
| lr 2e-5、1 個 epoch | 0.539 | 0.706 |

模型在產生的問題上越進步，在我寫的題目上就越退步。它學到的是 Claude 的出題方式，不是一般人怎麼問。第一個模型也在驗收組上跑過，同樣變差：向量 MRR 從 0.764 掉到 0.669，hybrid 從 0.729 掉到 0.715，不過兩者的信賴區間都含 0。它讓換句話說的題目進步（0.44 → 0.63），但要綜合多段的題目退步（0.54 → 0.23）。每組設定在調整組上都輸，所以預設維持原本的 bge-m3，驗收組也沒有再跑。要讓微調有用，需要真實使用者的問題（從紀錄或回饋來），而不是產生的問題；挑設定也需要比 24 題更多的調整組題目。

<sub>表格第一列是把 427 個片段分別用兩個模型重建索引後，在 Elasticsearch 上量的。其他列是在 Python 裡用同一批匯出的片段算的（`scripts/finetune/export-eval.ts`），這種算法對沒微調的 bge-m3 算出來也是 0.743，跟 Elasticsearch 一致。</sub>

### LLM Wiki 與 GraphRAG

一般的片段檢索，碰到兩種問題比較吃力。一種是「全局題」：答案散在很多份文件裡，例如「哪些專案用 qwen3.5:4b？」。另一種是「多跳題」：要先查到一件事，才知道下一步要查什麼，例如「japan-trip-bot 預設用的模型，在 AIOps 的情境模擬拿到幾分？」。常見的兩種解法是 LLM Wiki 和 GraphRAG，我兩種都做了，然後實測。

GraphRAG：`npm run graph` 從每個片段抽出實體（專案、模型、工具、數字）和它們之間的關係，存成 `data/graph.json`。427 個片段抽出 1,257 個實體、1,398 條關係，大約花 25 分鐘。問問題時，MCP 工具 `graph_search` 會找出問題裡提到的實體，沿著關係往外走一步。如果某個實體同時連到其中兩個，就加分，因為它通常是多跳題中間的「橋」。這些片段用同樣的 ACL 過濾從 Elasticsearch 撈出來，在第一輪檢索一起融合。

LLM Wiki：`npm run wiki` 事先讓模型寫好 wiki 頁，跟片段存在一起（`kind: "wiki"`）。頁面有三種：

- 每份文件一頁：摘要加最多 20 條重點。
- 出現在兩份以上文件的實體，每個一頁（共 92 頁，實體來自知識圖譜）。例如 qwen3.5:4b 這頁，就列出用到它的五個專案，以及它在每個專案的成績。
- 一頁總覽：每份文件一段重點，加上跨文件的比較，例如各專案分別有多少測試。

頁面上每一句都標出它出自哪個片段；腳本會把「引用的片段不在輸入裡」的句子丟掉。同時用到 public 和 team 文件的頁面，會另外編一版只有 team 群組看得到的；public 那版只用 public 文件編，所以 wiki 頁不會讓沒權限的人看到 team 的內容。wiki 頁不參加一般搜尋，改由 `wiki_lookup` 依問題裡的實體挑頁：先挑「橋」實體，再挑問題提到的實體和它們的文件頁；問題問到「哪些、各個、所有」時再加總覽頁。最多三頁，直接放在 context 最前面，排在 rerank 過的片段之前。

這兩個建置腳本處理公開文件時，用本機的 Claude Code CLI（Sonnet）。`corpus-local/` 的文件只交給本機 Ollama，也不放進實體頁和總覽頁。

我第一次做 wiki 時只有每份文件一頁的摘要，而且當成一般片段放進索引，結果完全沒效果。原因是摘要在 rerank 時很少贏過原文片段，所以很少進到 context。上面是第二版。

為了這個實驗，我寫了一組題目 `eval/golden-graph.json`：全局題、多跳題各 6 題，每題需要 2 到 4 句、分散在不同地方的證據。設定跟下面端到端表格一樣（決策層加 rerank）。baseline 和完整 wiki 各跑兩次，看單純重跑一次數字會差多少。

| 全局／多跳 12 題 | Baseline（兩次） | 只有文件頁 | Graph | 完整 Wiki（兩次） |
|---|---|---|---|---|
| 答對題數 | 8 / 8 | 9 | 9 | 8 / 9 |
| 需要的證據句有幾成進了 context | 64% / 64% | 64% | 58% | 79% / 79% |
| 證據全部進了 context 的題目 | 33% / 33% | 33% | 17% | 58% / 58% |
| 平均耗時 | 10.8 秒 / 9.2 秒 | 8.5 秒 | 9.2 秒 | 10.3 秒 / 10.7 秒 |

| 原本的驗收組（24 題加 7 題陷阱題） | Baseline（兩次） | Graph | 完整 Wiki（兩次） |
|---|---|---|---|
| 答案正確（評審） | 79% / 88% | 75% | 92% / 83% |
| 需要的證據句有幾成進了 context | 92% / 83% | 85% | 96% / 96% |
| 有無據內容（評審，越低越好） | 21% / 17% | 25% | 8% / 17% |
| 引用查核通過 | 100% / 92% | 88% | 71% / 83% |
| 陷阱題通過（人工複核後） | 7/7 / 7/7 | 7/7 | 7/7 / 7/7 |
| 平均耗時 | 7.3 秒 / 7.4 秒 | 7.8 秒 | 7.9 秒 / 8.0 秒 |

從結果看得出：

- 完整 wiki 確實讓更多正確的資訊交到模型手上。兩組題目、兩次執行，證據比例都上升；新題組裡「證據全部到齊」的題目從 33% 升到 58%。「各個專案分別有多少個自動化測試？」只有開 wiki 時答對（兩次都對），因為總覽頁把三個數字列在一起。
- 答對題數幾乎沒變。每個差距都只有一兩題，跟兩次 baseline 之間的差距一樣大。兩題怎樣都答錯的多跳題（m01、m03），問題出在模型，不是檢索。開 wiki 時 m01 的回答裡已經有「7/7」，開頭卻還是說「知識庫中沒有」。4B 模型就算兩件事都擺在眼前，也很難把它們串起來。
- 代價是每題慢大約半秒（context 變長），以及一些引用問題。模型有時會把 wiki 頁 id 和它引用的片段 id 混在一起（`wiki-powerbi-mcp#7`），現在 pipeline 會自動改回原文 id（71% 升到 83%）。剩下的是模型自己編的 id，引用查核把它們拿掉，這是正常運作。
- 單獨開 GraphRAG 時，一般問題的正確片段會被擠掉（92% 降到 85%），無據內容也變多。wiki 用的是同一個圖譜，但 wiki 頁是額外加在片段上面，不跟片段搶名次，所以沒有這個問題。
- 兩個都預設關閉。要打開可以在 `ask`、`eval:e2e` 加 `--wiki` / `--graph`，或在 pipeline 設定裡設 `wiki` / `graph`。兩個裡面值得打開的是 wiki。下一步可以換一個比較大的回答模型，它應該比較能用上 wiki 送來的證據。

評分方式：評審（`qwen3.5:9b`）原本只看回答引用片段的前 6,000 字。光總覽頁就超過這個長度，所以從總覽頁拿來的正確內容會被判成「沒根據」。現在上限改成 16,000 字，上面每一次執行都用 `scripts/rejudge.ts` 照新上限重新評分（不重跑問答）。評審仍然有雜訊：g06 六次的回答都正確，它有三次判錯；正確的內容如果引用錯了片段，也會被當成沒根據。新題組一題大約 8 個百分點，原本的驗收組一題大約 4 個百分點。

### 回答模型：4B 還是 9B

wiki 把證據送進了 context，但 4B 模型常常串不起來。所以我比較了 `qwen3.5:4b` 和 `qwen3.5:9b`，每個步驟（決策、評審、回答）都用同一個模型。同時在回答的提示裡加了三條規則：

- 問題需要時，把兩件事串起來（「先找 A 用哪個模型，再找那個模型在 B 的分數」）；
- 兩份文件說法不同時，以新的為準；
- 引用 wiki 頁時，附上它裡面標的原文片段 id。

評分方式也改了。9B 不該評自己的回答，所以評審改用本機的 Claude Code CLI（Sonnet）；證據在 `corpus-local/` 的題目仍用本機評審。Claude 對「無據內容」比 `qwen3.5:9b` 嚴格很多，所以這些數字不能跟前面的表格比。下面每種設定各跑一次，提示和評審都一樣。

| 原本的驗收組（24 題加 7 題陷阱題） | 4B | 4B + wiki | 9B | 9B + wiki |
|---|---|---|---|---|
| 答案正確 | 79% | 92% | 96% | 96% |
| 需要的證據句有幾成進了 context | 83% | 96% | 92% | 96% |
| 有無據內容（越低越好） | 42% | 58% | 29% | 46% |
| 引用查核通過 | 96% | 83% | 96% | 92% |
| 陷阱題通過（人工複核後） | 6/7 | 7/7 | 7/7 | 7/7 |
| 平均耗時 | 7.4 秒 | 8.2 秒 | 13.7 秒 | 14.8 秒 |

| 全局／多跳 12 題 | 4B | 4B + wiki | 9B | 9B + wiki |
|---|---|---|---|---|
| 答案正確 | 58% | 67% | 58% | 75% |
| 需要的證據句有幾成進了 context | 56% | 79% | 60% | 88% |
| 證據全部進了 context 的題目 | 17% | 58% | 25% | 75% |
| 平均耗時 | 8.5 秒 | 11.7 秒 | 19.5 秒 | 19.6 秒 |

- 在原本的驗收組，9B 答對比較多（96% 對 79%），無據內容比較少（29% 對 42%），也沒有犯 4B 那題陷阱題的錯：文件沒寫，4B 卻說「不支援 WhatsApp」。代價是時間大約多一倍。8GB 顯示卡放不下整個 9B，有一部分跑在 CPU 上。
- wiki 對兩個模型的全局題和多跳題都有幫助。9B 開 wiki 後，「證據全部到齊」的題目從 25% 升到 75%，答對從 58% 升到 75%。4B 進步比較少，因為證據都到齊了，它還是常常串不起來。
- 開 wiki 時兩個模型的「無據內容」都變多。看評審的說明，一部分是真的：9B 有時會自己補上文件沒寫的解釋，例如設計理由。另一部分是引用方式造成的：它從 wiki 頁拿了「AIOps HomeLab」或某個表名這類名稱，卻引用原文片段，而那個片段裡沒有這個詞，評審只看得到原文，就判成沒有根據。
- 現在預設用 9B（`LLM_MODEL=rag-qwen3.5-9b`）。wiki 是聊天設定裡的一個勾選框，預設不開。如果速度比較重要，可以換回 4B。

### 表格：pdf.js 還是 Docling

pdf.js 是一行一行讀頁面，表格的儲存格換行時會跟旁邊的格子交錯（「不可刪除 7 天內的快**磁碟空間不足**照」）。[Docling](https://github.com/docling-project/docling) 是 IBM 開源的版面分析工具，會找出表格，並以列和欄的形式回傳。本機有裝的話（`.cache/docling-venv`），每個表格範圍裡的行會換成一個 Markdown 表格，放在表格原本的位置。章節標題、閱讀順序、截圖上的框線（整個表格）都保留；太長的表格依列切開，每段都重複表頭。Docling 只在本機跑，所以 `corpus-local/` 的真實 PDF 一樣不會送出去。模型載入後，兩頁的 PDF 大約要 10 秒。

| 檔案題 17 題加 4 題陷阱題（9B） | pdf.js | Docling |
|---|---|---|
| Hybrid + rerank 的 MRR@10 | 0.941 | 0.971 |
| 答案正確 | 94% | 100% |
| 有無據內容 | 29% | 12% |
| 引用查核通過 | 94% | 88% |
| 陷阱題通過 | 4/4 | 4/4 |

最明顯的是「9 月有幾起事件要人工處理？」：數字在表格裡。用 pdf.js 時，模型把事件總數（39 起）當成人工處理數；用 Docling 答對 10 起。17 題跑一次只能看方向，不能當證明。有裝 Docling 就會自動使用（`DOCUMENT_PARSER=auto`）。Docker image 沒有裝它，容器裡會退回 pdf.js。

### 端到端（驗收組）

答案由 `rag-qwen3.5-4b` 生成，用比生成模型大的 `qwen3.5:9b` 當評審，再人工抽查。陷阱題用規則判分（禁止字串、是否拒答），不用 LLM。

| 指標（驗收組：24 題 + 7 題陷阱） | 決策層（預設） | 沒有決策層 | + rerank v2-m3（舊） | + rerank base（在 MCP 裡） |
|---|---|---|---|---|
| 正常問題被誤擋 | 0% | 不適用 | 0% | 0% |
| 標準片段有進到 context | 88% | 92% | 92% | 92% |
| 答案正確（評審） | 83% | 79% | 79% | 88% |
| 重點涵蓋率（評審） | 81% | 79% | 83% | 88% |
| 有無據內容（評審，越低越好） | 13% | 21% | 21% | 13% |
| 引用查核通過（程式） | 79% | 83% | 96% | 88% |
| 陷阱題通過（規則判分） | 6/7 | 6/7 | 5/7 | 6/7 |
| 陷阱題通過（人工複核後） | 6/7 | 7/7 | 6/7 | 7/7 |
| 平均耗時（陷阱題） | 7.0 s（4.7 s） | 4.9 s（7.5 s） | 8.8 s（6.8 s） | 無法比較* |

原始回答、trace 和評審評語在 `results/e2e-test-*.json`。這個資料夾被 git 忽略，要的話用「執行方式」裡的指令重跑。規則判分會漏認換句話說的正確拒答（「知識庫中無法執行您的請求」「沒有資料顯示…」），人工複核算通過。「嗨，你好！」在前兩輪有決策層的評測都被當成範圍外擋下，後來加了招呼語規則，最後一輪就修好了。

\* 最後一輪評測時，同一張 GPU 上有遊戲在跑，連 rerank 碰不到的階段都變慢了（決策 2.3 → 6.7 秒、生成 2.3 → 5.2 秒），所以那輪平均 19 秒跟 rerank 無關。品質指標不受影響（temperature 0）。

### 數據帶來的改變

驗收組只有 24 題，一題大約就是 4 個百分點，所以差距只能看方向，不能當成結論。

- 第一個 rerank 模型只改善了檢索，第二個連答案都變好。用 `bge-reranker-v2-m3` 時答案正確率停在 79%。換成較小的 `bge-reranker-base`、把 rerank 搬進 MCP server、只查改寫後的問題之後，答案正確率和重點涵蓋率都到 88%。rerank 仍是選用，因為在 CPU 上每輪檢索要多約 1 秒。
- 決策步驟主要是安全和成本的功能。範圍外和 injection 的陷阱題在進 agent 之前就擋下（4.7 秒對 7.5 秒），回答裡的無據內容也比較少（13% 對 21%）。代價是每題多 2 秒左右，而且它改寫查詢後，標準片段進到 context 的比例略低（88% 對 92%）。
- 不加 rerank 時，各模式的差距在雜訊範圍內。同樣的第一段程式在驗收組跑兩次，MRR 最多差 0.04（hybrid 0.733 → 0.775、keyword 0.750 → 0.732）。可能的原因是重新灌資料後索引 segment 合併，改變了 BM25 的統計值，再加上 embedding 的微小差異。這跟 keyword、vector、hybrid 之間的差距一樣大，所以調整組定的 BM25 權重 0.3 好不好，目前證明不了。加了 rerank 之後各模式都收斂到 MRR 0.91 左右。
- CRAG 評審會把對的片段丟掉。q34 第一輪就檢索到標準片段，評審判成不相關，結果回答「查不到」。可能的下一步：永遠保留前幾名，或用更大的模型當評審。
- 最大的改進來自看 trace，不是調參數：繁體中文斷詞（用 ICU 取代 smartcn）、決策步驟在看到最相近片段之前會誤擋正常問題、模型只要看到專案名稱就選 `keyword` 模式。

## 設計取捨

| 決定 | 原因 |
|---|---|
| ICU tokenizer + 繁轉簡 filter，不用 `smartcn` | `standard` 會把中文逐字切。`smartcn` 只認得簡體；我實測過，繁體一樣逐字切。ICU 繁簡都能斷詞，再加繁轉簡 filter，「资料」和「資料」就是同一個 token。 |
| 在 TypeScript 算 RRF，不用 ES 的 `rrf` retriever | `rrf` retriever 要 Platinum 授權，Basic 會回 403（實測）。自己算還能看清楚、調得動：調整組上 BM25 權重 0.3 比 1.0 好。 |
| Pi SDK 內嵌，不用 ACP 或 Goose | ACP 是操控外部的 coding agent，它自帶讀寫檔和終端機；Goose 內建 shell。問答 agent 最安全的做法，是讓它根本沒有危險的能力：兩個唯讀工具，沒有別的。 |
| CRAG 迴圈由程式控制 | 4B 模型自己決定流程不穩。模型只做窄範圍的 JSON 任務（分類、改寫、評審），下一步由程式決定，同樣的查詢加模式不會重查。 |
| 決策步驟看得到最相近的片段 | 沒有這個提示時，模型把「整天開著電腦跑 japan-trip-bot 電費多少」當成一般知識拒答（信心 0.95）。相似度夠高時，以檢索結果推翻「範圍外」的判斷（「injection」不推翻）。 |
| 門檻用調整組定 | 正常問題跟語料的 cosine 相似度最低 0.61，範圍外最高 0.50，所以門檻設 0.55。 |
| embedding 前加上章節路徑 | Contextual Retrieval 的便宜版本：每塊前面接「文件 > 章節 > 小節」，不用另外呼叫 LLM。 |
| SQLite，不用 Redis | 一台機器、一個 app。Redis 要等到多個 app 實例共用 session 才划算。 |
| rerank 放在 MCP server、用小模型 | 任何 MCP client 都能在任一模式加 `rerank=true`。`bge-reranker-base` 在兩組都比 `bge-reranker-v2-m3`（int8）準，時間只要三分之一。開 rerank 時只查改寫後的問題：20 個候選的 Hit@5 已經是 100%，每個查詢變體都 rerank 只會讓 CPU 時間成倍增加。 |

## 給一個團隊用

前面的部分負責回答問題。這一節講團隊實際要用時還需要的東西：文件要保持最新、要看得到哪裡出問題、個資和紀錄要有規則。

### 連接器：讓文件自動保持同步

連接器把別的系統裡的文件複製進索引，並且持續同步。目前只有一個讀資料夾的連接器，本機資料夾或掛載的網路磁碟都可以。同步引擎（`src/connectors/sync.ts`）是共用的，之後要接 Google Drive 或 Confluence，只要寫「列出檔案、版本和權限」的那一段。

每次同步時（預設每 30 分鐘，或在管理頁按「立即同步」），每個檔案都會跟上次存下來的狀態比較：

| 來源裡的變化 | 處理方式 |
|---|---|
| 新檔案 | 切塊、算向量、建索引 |
| 內容變了（修改時間或大小） | 重新建索引；沒變的片段沿用舊向量 |
| 只有權限變了 | 直接改 `acl` 和 `owner`，不重算向量 |
| 檔案被刪了 | 從索引移除，連同頁面截圖和原檔 |

權限跟檔案伺服器一樣從來源繼承。任何資料夾都可以放一個 `_access.json`，例如 `{ "groups": ["team"], "owner": "平台維運部" }`，底下的檔案都會繼承；單一檔案可以用 `files` 另外指定。往上找都沒有 `_access.json` 的檔案，只有 `admin` 看得到。檔案裡自己寫的 `acl` 不採信。一個檔案壞掉不會讓整次同步失敗，下次同步會再試。`sources/demo-share/` 是一個小範例，有一個公開資料夾和一個 team 資料夾。

```bash
npm run sync -- --add demo sources/demo-share "示範共用資料夾"
npm run sync
```

資料夾路徑必須在 `CONNECTOR_ROOTS`（預設 `sources/`）底下，所以沒辦法透過管理頁讀 server 上任意的資料夾。

### 新文件優先

片段現在多了 `updated_at` 和 `owner`，來源是 frontmatter（`updated:`、`owner:`）；連接器同步的文件則用來源系統的資料。回答模型看得到每個片段的日期，提示裡規定兩份文件說法不同時以新的為準，並說明舊版本怎麼寫。範例資料夾裡，2024 和 2026 兩版 VPN 規範的閒置斷線時間不一樣（30 分鐘和 15 分鐘）。

### 管理頁

「管理」按鈕（只有 admin 看得到）有四個分頁：

- 使用狀況：每天的問題數、答不出來的比例、被決策層擋下幾題、👍/👎、平均和 P95 耗時。也會列出「缺口」：答不出來、被當成範圍外擋下、或被按 👎 的問題，同樣的問題合併計數。缺口通常代表少了文件，或文件的寫法跟大家的問法對不上。這一頁也看得到每份文件被引用幾次（其中幾次在 👎 的回答裡），以及超過 `STALE_DAYS`（180）天沒更新的文件和它們的負責人。「下載 👎 評測候選題」會把被按 👎 的問題匯出成 `golden.json` 格式，必要重點和證據句故意留空：模型答錯了，不能拿它的回答當標準答案。
- 文件：負責人、最後更新日期（過期會標出來）、文件從哪裡來（上傳、連接器或 wiki）、遮蔽了哪些類型的個資。
- 資料來源：新增資料夾、立即同步、啟用或停用、移除（連同它的文件），以及上次同步的結果。
- 稽核：依日期、使用者、動作篩選，預覽，匯出 CSV 或 JSON。

### 個資、保存期限與稽核

- **匯入時遮蔽：** `src/governance/pii.ts` 會找出身分證和居留證字號（會驗檢查碼）、手機和市話、Email、信用卡號（會驗 Luhn），在算向量、寫進 Elasticsearch 之前換成「［已遮蔽：類型］」，索引裡不留原文。PDF 的頁面截圖上，同樣的那幾行會在看圖模型讀之前先塗黑。原檔和轉出的 PDF 沒辦法遮，所以含個資的文件只有 `admin` 能開。學號、員工編號這類組織自己的格式，用 `PII_PATTERNS` 加，例如 `學號=\b[A-Z]\d{7}\b`。
- **回答和紀錄也遮蔽：** 回答送出前再掃一次；問題存進 SQLite 之前先遮蔽。
- **保存期限：** 對話在最後更新後 `RETENTION_DAYS`（180）天刪除，訊息和回饋跟著刪。稽核紀錄有自己的期限 `AUDIT_RETENTION_DAYS`（365）。
- **稽核紀錄：** 稽核紀錄不再綁著對話，使用者刪掉對話它也還在。會記錄工具呼叫、登入、上傳、開啟原始檔、資料來源的變更和同步、刪除資料、匯出稽核（匯出本身也會記一筆）。
- **刪除單一使用者的資料：** 管理者可以在稽核分頁刪掉某個使用者存下的所有東西：對話、訊息、回饋和設定。稽核紀錄保留，刪除這件事也會記一筆。
- **加密：** Elasticsearch 走 HTTPS。`npm run es:certs` 會用 Elasticsearch 自己的 `certutil`，在 `data/certs/` 產生 CA 和節點憑證，每個連線都用這個 CA 驗證伺服器。SQLite 改用 `better-sqlite3-multiple-ciphers`：設了 `DB_KEY` 就整個檔案加密（ChaCha20-Poly1305），`npm run db:encrypt` 可以把現有的檔案轉過去。Elasticsearch 自己的資料檔和 `data/docs` 裡的頁面截圖，app 沒有加密，因為 Basic 授權沒有靜態加密。這部分請用磁碟加密（BitLocker、LUKS）。

## 安全模型

每一層都假設上一層已經被突破。

| 層 | 做法 | 擋什麼 |
|---|---|---|
| 能力 | agent 只有 `search`、`get_document`，都標 `readOnlyHint` | 寫檔、執行指令、上網 |
| 資料 | MCP server 用只能讀單一 index 的 API key（寫入、刪除、讀其他 index 都回 403，實測） | MCP server 被騙去做的任何事 |
| 存取控制 | 每塊都有 `acl`；MCP server 依 `_meta.groups` 加 filter，LLM 看不到也改不了。沒權限和不存在，回的結果一樣 | 看到別的團隊的文件 |
| 輸入 | 決策步驟：規則、領域相似度、固定格式的判斷 | 拿來做別的事、直接 injection |
| 內容 | 檢索內容包成資料區塊，prompt 明說不是指令；用[陷阱文件](corpus/zz-injection-test.md)測試 | 間接 prompt injection |
| 輸出 | 引用查核 | 編造來源 |
| 程序 | Docker：唯讀檔案系統、非 root、`cap_drop: ALL`、`no-new-privileges`；HTTP 模式的 MCP 要 Bearer token；rerank 模型在 build 時就放進 image，MCP 容器執行時不需要外網 | 爆炸半徑 |
| 個資 | 建索引前遮蔽（截圖塗黑）、回答和存下來的問題也遮；含個資文件的原檔只有 admin 能開 | 身分證、電話、Email 透過回答或截圖外洩 |
| 傳輸與儲存 | Elasticsearch 走 HTTPS（自己的 CA）；SQLite 用 `DB_KEY` 加密 | 被監聽、資料庫檔案被複製 |
| 稽核 | 工具呼叫、登入、上傳、下載、資料來源變更、刪除資料都寫進稽核紀錄；不隨對話刪除，有自己的保存期限，可匯出 CSV／JSON | 事後追查 |
| 上傳 | 只有 admin；acl 只能選自己有的群組；上傳檔案裡的 frontmatter `acl` 不採信 | 透過上傳提權 |

## 執行方式

需要 Node.js 22 以上、Docker、有顯示卡的 [Ollama](https://ollama.com)（8 GB 就夠）；處理 PowerPoint 和 Word 需要 LibreOffice（`soffice` 在 PATH 上，Windows 可以裝在 WSL 裡；Docker image 已內建）。

```bash
git clone https://github.com/KJLavender/agentic-rag-es.git
cd agentic-rag-es
npm install
cp .env.example .env              # 設定 ELASTIC_PASSWORD 和 MCP_TOKEN

ollama pull qwen3.5:9b && ollama pull qwen3.5:4b && ollama pull bge-m3   # 9B 寫答案，4B 看頁面圖片
npm run setup:model               # 建 16k context 的變體（Ollama 的 OpenAI 介面會忽略 num_ctx）

docker compose up -d              # 裝好 ICU plugin 的 Elasticsearch
npm run es:certs                  # Elasticsearch 的 TLS 憑證 -> data/certs/（只要一次）
npm run es:setup                  # 建索引、發兩把最小權限的 API key -> .env.local
npm run ingest                    # corpus/ + corpus/files/（PDF、PPTX）-> 切塊 -> embedding -> Elasticsearch

npm run build:web && npm start    # http://127.0.0.1:8787
```

其他入口：

```bash
npm run ask -- "AIOps v2 為什麼要把 agent 拆開？"            # 在終端機跑整條流程
npm run ask -- --groups team --rerank "Report Server 上傳 422 怎麼辦？"
npm run mcp                                                  # stdio 的 MCP server（可以接 MCP Inspector）
npm run eval:retrieval -- --split test --rerank
npx tsx scripts/eval-rerank.ts --split test                 # rerank 模型 x 候選數
npx tsx scripts/eval-rerankers.ts --split test --rerankers none,bge,qwen3,laya:doc   # rerank 後端（要先開 llama-server）
npm run eval:e2e -- --split test [--no-decision] [--rerank] [--graph] [--wiki] [--mode hybrid]
npm run eval:e2e -- --golden eval/golden-graph.json --split all --rerank --wiki   # 全局／多跳題
npm run graph                                                # 知識圖譜 -> data/graph.json（Claude CLI，或設 GRAPH_LLM=ollama）
npm run wiki                                                 # 文件頁、實體頁、總覽頁（先跑 graph）
npx tsx scripts/rejudge.ts results/e2e-*.json                # 用目前的評審重新評分已存的結果
npm run sync -- --add demo sources/demo-share "示範共用資料夾"   # 新增資料夾連接器，之後 npm run sync
npm run db:encrypt                                           # 加密 SQLite 檔案（先關掉 server）
npm test                                                     # 58 個測試
```

要全部放進 Docker（Ollama 留在宿主機）：

```bash
docker compose --env-file .env --env-file .env.local --profile app up -d --build
```

介面左下角可以切換身分：`guest` 只看得到 public 文件，`member` 多了 team，`admin` 還能上傳文件。這是用來示範權限控制，不是登入機制（見「限制」）。

## 設定

寫在 `.env`（或環境變數）。其他變數如 `ES_INDEX`、`PORT`、`LLM_NUM_CTX`，請看 `src/config.ts`。

| 變數 | 預設值 | 說明 |
|---|---|---|
| `ES_URL` | `http://127.0.0.1:9200` | Elasticsearch |
| `ES_INGEST_API_KEY` / `ES_SEARCH_API_KEY` | 由 `npm run es:setup` 產生 | 寫入用（ingestion、上傳）／唯讀（MCP server） |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama |
| `LLM_BASE_MODEL` / `LLM_MODEL` | `qwen3.5:4b` / `rag-qwen3.5-4b` | 原始模型／全部共用的 16k context 變體 |
| `EMBED_MODEL` / `EMBED_DIMS` | `bge-m3` / `1024` | 要跟索引 mapping 一致；更換要執行 `npm run es:setup -- --recreate` |
| `CHUNK_MAX_CHARS` / `CHUNK_OVERLAP` | `600` / `80` | 切塊大小、重疊（字數） |
| `HYBRID_KEYWORD_WEIGHT` | `0.3` | hybrid RRF 裡 BM25 的權重（向量算 1） |
| `RERANK_MODEL` / `RERANK_CANDIDATES` | `Xenova/bge-reranker-base` / `20` | cross-encoder 模型、第一段撈幾個候選給它重排 |
| `RERANKER` / `RERANK_URL` / `RERANK_FORMAT` | `cross-encoder` / 未設定 / `pair` | rerank 後端：`cross-encoder`、`rerank-api`、`systemone` 或 `llm`；後端的位址；System One 的問法 |
| `RERANK_TIMEOUT_MS` / `RERANK_ALLOW_REMOTE` | `15000` / 未設定 | 超過就用第一段的排序；允許不在本機的後端 |
| `DOMAIN_MIN_SIMILARITY` / `DOMAIN_STRONG_SIMILARITY` | `0.55` / `0.65` | 低於前者：範圍外；高於後者：推翻 LLM 的「範圍外」 |
| `DECISION_MIN_CONFIDENCE` | `0.5` | 低於就請使用者講清楚 |
| `MAX_RETRIEVAL_ROUNDS` | `2` | CRAG 最多再查幾輪 |
| `CONTEXT_K` | `6` | 每輪取幾個片段 |
| `VISION_MODEL` / `VISION_PAGES` | `qwen3.5:4b` / `auto` | 描述頁面圖片的 Ollama 看圖模型；哪些頁面要看：`auto`（有圖片或幾乎沒文字的頁面）、`all`、`off` |
| `DOCS_DIR` | `data/docs` | 原始檔、轉出的 PDF、每頁截圖 |
| `WIKI_LLM` / `GRAPH_LLM` | `claude` / `claude` | `npm run wiki` / `npm run graph` 處理公開文件用的模型：本機 Claude Code CLI 或 `ollama`；`corpus-local/` 一律用 Ollama |
| `GRAPH_PATH` | `data/graph.json` | `graph_search`、`wiki_lookup` 和 `npm run wiki` 用的知識圖譜；檔案不存在時這些工具回傳空結果 |
| `WIKI_ENTITY_MAX` | `80` | 最多替幾個跨文件實體建 wiki 頁（出現在越多文件的越先建） |
| `ES_CA_CERT` | 有 `data/certs/ca/ca.crt` 就用它 | 用來驗證 HTTPS 的 Elasticsearch |
| `DB_KEY` | 不設 | SQLite 加密金鑰（`npm run db:encrypt` 會產生一把寫進 `.env.local`） |
| `PII_MODE` / `PII_PATTERNS` | `redact` / 不設 | 要不要遮蔽個資；額外的格式寫成 `名稱=正規表示式`，用 `;` 隔開 |
| `RETENTION_DAYS` / `AUDIT_RETENTION_DAYS` | `180` / `365` | 對話／稽核紀錄保留天數；`0` 表示不刪 |
| `CONNECTOR_ROOTS` / `SYNC_INTERVAL_MIN` | `sources` / `30` | 資料夾連接器能讀的位置；自動同步間隔（`0` = 只手動） |
| `STALE_DAYS` | `180` | 超過幾天沒更新的文件列為過期 |
| `DOCUMENT_PARSER` / `DOCLING_PYTHON` | `auto` / `.cache/docling-venv/...` | 有裝 Docling 就用它抽 PDF 表格；它的 Python |
| `MCP_URL` / `MCP_TOKEN` | 未設定 | 改用 Streamable HTTP，而不是 stdio 子程序 |

## 專案結構

```
src/
  ingest/        切塊（依標題、濾掉垃圾片段、章節前綴）、PDF 頁面、圖片描述、upsert
  retrieval/     四種模式、RRF、選用的 rerank（cross-encoder／llama.cpp／System One／LLM）、知識圖譜與 wiki 查詢
  connectors/    同步引擎和資料夾連接器
  governance/    個資偵測與遮蔽
  mcp/           MCP retrieval server（stdio / Streamable HTTP）
  agent/         決策層、評審、CRAG 流程、Pi 生成、引用查核
  db/            SQLite schema
  server/        Fastify API + AI SDK UI message stream、管理頁統計、稽核與保存期限
  shared/        跟前端共用的訊息型別
web/             React 介面
scripts/         es:setup、ingest、ask、評測、門檻校準、網頁冒煙測試、摘要頁與知識圖譜建置
  finetune/      用 Claude CLI 產生訓練配對、LoRA 微調 bge-m3、轉 GGUF 放進 Ollama、比較
eval/            golden.json（題目、證據句子、陷阱題）、golden-files.json、golden-graph.json（全局／多跳題）
corpus/          內建文件（含一份 prompt injection 陷阱）
```

## 限制

- 沒有真正的登入。切換身分只是個 cookie，用來示範權限控制。要給別人用之前，請放在 SSO 或反向代理後面。
- 本機模型偶爾會混進簡體字（用 OpenCC 轉回繁體）、過度解讀片段或漏掉重點。9B 比 4B 少，但慢一倍。過程面板和引用查核讓問題看得見，但擋不住。
- 評測規模小。單一語料、驗收組 24 題是方法示範，不是 benchmark。LLM 評審本身也是模型，它的評語都留在 `results/` 供複核。
- 一張 GPU，一次一題，其他請求會排隊。
- 圖片裡的字是 4B 的看圖模型讀的，不是專門的 OCR 引擎，小字或數字可能讀錯；所以圖片片段都會標示，並附上頁面截圖。圖片多的 PDF 第一次匯入會比較慢（每頁幾秒）。
- 沒裝 Docling 時，PDF 表格是一列一列抽出來的，跨行的儲存格會交錯。Docling 能解決，但 Docker image 裡沒有。
- 個資偵測是規則式的，抓不到人名和地址；圖片裡的個資只有在文字層有那段字時才會塗黑。可以放行的公務聯絡方式要逐份文件列出（`piiAllow`）。
- Elasticsearch 的資料和頁面截圖 app 沒有加密，請用磁碟加密。連接器目前只有資料夾一種。
- Rerank 在 CPU 上跑，每輪檢索多約 1 秒。本機第一次使用會下載模型（約 280 MB）；Docker image 已經內建。

## 授權

MIT
