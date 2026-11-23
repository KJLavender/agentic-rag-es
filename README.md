# Agentic RAG on Elasticsearch

**English** | [繁體中文](README.zh-TW.md)

You ask a question in a chat box. The system finds the matching passages in your documents, has a language model write an answer from them, and shows which passages it used. If the documents don't contain the answer, it says so ("沒有相關資料", "no relevant data") instead of guessing.

This pattern is called RAG (retrieval-augmented generation): search first, then let the model answer only from what the search found. Everything here runs on one machine: Elasticsearch (a search engine) in Docker, and two models served by Ollama on an 8 GB GPU, `qwen3.5:9b` for answers and `bge-m3` for embeddings (numbers that represent the meaning of a text, used to find similar passages).

![Chat](docs/images/chat.png)

## What it does

You can ask about Markdown, PDF, PowerPoint and Word files. The bundled corpus is the Traditional Chinese documentation of my other public projects, plus generated test SOPs (step-by-step procedures) and slides.

- Search has four modes over the same index: `keyword` (BM25, classic word matching), `vector` (kNN, nearest meaning), `hybrid` (both, merged with weighted reciprocal rank fusion, "RRF") and `cascade` (strict keyword search first, vectors fill the gap). Any mode can also re-score its top 20 results with a second model (a reranker).
- Before the agent sees a question, a decision step checks it: simple rules, then how close the question is to the corpus, then a typed LLM decision. Off-topic questions and prompt injection (text that tries to give the model new orders) are stopped there.
- The retrieval loop is plain code, not the model's choice. It searches, asks the model "is this enough to answer?", and if not, retries with a rewritten query and a search mode it hasn't tried yet, up to 2 extra rounds. If it still has nothing, it refuses. This pattern is known as CRAG.
- The answering agent is built on Pi (`@mariozechner/pi-agent-core`). It gets two read-only tools, `search` and `get_document`, served through MCP (Model Context Protocol, a standard way for an LLM app to call tools), with a hard limit on tool calls.
- A citation check makes sure every passage id in the answer was really retrieved in this turn. Invented ones are removed and flagged.
- For every cited PDF or PowerPoint passage, the UI shows the page screenshot with the used lines boxed, the quoted text, and a link to the original at that page.
- "How do I..." questions get a fixed shape: summary, prerequisites, every step in the original order (each cited), warnings. Neighbouring chunks are pulled in so steps that continue on the next page are not lost.
- Access control is per document. The MCP server adds the filter to every Elasticsearch query, so the model cannot change it.
- The chat UI streams answers, numbers the citations, and has a trace panel (decision, each retrieval round, grader verdicts, tool calls), history, settings, thumbs up/down and document upload. SQLite stores users, settings, conversations, each message's full trace, feedback and an audit log.
- For running it with a team (see [Running it for a team](#running-it-for-a-team)): a folder connector keeps documents in sync and inherits their permissions, an admin page shows usage, unanswered questions, stale documents and the audit log, personal data is masked at ingest and in answers, and logs have retention periods.

## How it works

```
Browser (React, AI SDK useChat)
   |  UI message stream (SSE)
   v
Backend (Fastify)                                     SQLite
 1 Decision layer  rules -> domain similarity -> LLM  users / settings / conversations
 2 CRAG loop       retrieve -> grade -> retry (<= 2)  messages + full trace / feedback
 3 Pi agent        tools: search, get_document        tool_audit
 4 Citation check  cited ids are a subset of retrieved ids
   |  MCP (stdio locally; Streamable HTTP + bearer token in Docker)
   |  user groups travel in the request _meta, not in tool arguments
   v
MCP retrieval server (read-only)                      Ollama (host GPU)
 search(mode, query, k, rerank) / get_document  --->  bge-m3 embeddings
 ACL filter in every ES query, audit log,             qwen3.5:9b (16k context variant)
 optional cross-encoder rerank (CPU)
   |  read-only API key for one index
   v
Elasticsearch 9.5 (Basic license)
 content:   ICU tokenizer + Traditional-to-Simplified filter (BM25)
 embedding: dense_vector 1024, cosine (kNN)
 metadata:  title, heading path, source, acl

Ingestion: Markdown -> heading-aware chunks -> "doc > section" prefix -> embed -> upsert
           PDF / PPTX / DOCX -> (LibreOffice -> PDF) -> per-page lines with positions + page JPEGs -> chunks
```

## PDF, PowerPoint and evidence screenshots

![Evidence card: quoted lines highlighted and boxed on the page screenshot](docs/images/evidence.png)

PPTX and DOCX files are first converted to PDF with LibreOffice (headless), so every format takes one path. `pdfjs-dist` reads each page line by line together with each line's position, and every page is rendered to a JPEG. A slide becomes one chunk titled `投影片 N｜<slide title>`. PDF pages are cut by size, and short lines in a larger font are treated as section headings. Line positions are stored in the chunk (`layout`, not indexed) and returned by the MCP server only when the backend asks for them.

The evidence card marks the lines the answer actually used. It picks them by character-bigram overlap with the sentences that cite the passage. Screenshots and originals are served only after the backend asks the MCP server whether this user may read the document.

For questions classified as `procedure`, the pipeline also fetches the neighbouring chunks of the top passages, and the prompt asks for an explicit note when the steps look incomplete.

These real-PDF problems turned up by reading the extracted text:

| Problem | Fix |
|---|---|
| PDFs printed from Chrome extract some characters as Kangxi radicals: 「執⾏」 contains U+2F8F, not 行, so searching 執行 finds nothing | Map U+2F00-2FDF with NFKC, plus a table for the CJK Radicals Supplement (⻑ to 長) |
| Automatic line wrapping splits words (抽 / 樣), which breaks BM25 | Re-join lines: CJK joins directly, Latin gets a space; keep the line break after full-width sentence punctuation, list markers or a font-size jump |
| Page headers and footers repeat on every page | Drop lines in the top and bottom 12% that repeat on most pages |
| Chinese file names gave chunk ids with non-ASCII characters that the citation check could not see | Ids are always `[a-z0-9-]`; non-ASCII names get a short hash |

Results on `eval/golden-files.json`: 13 questions on generated SOP PDFs and slides (4 are SOPs, plus 3 trap questions), and 6 questions on three real PDFs from my older repos. The real PDFs stay local because they contain personal data.

| Metric | Generated PDF / PPTX | Real PDFs (local only) |
|---|---|---|
| Gold passage reached the context | 100% | 83% |
| Answer correct (judge) | 92% | 83% |
| Key-point coverage (judge) | 85% | 72% |
| Unsupported claims (judge) | 8% | 17% |
| Citation check passed | 100% | 83% |
| SOP answers listing every step | 3/4 | 1/2 |
| Evidence screenshot available for cited PDF / PPT passages | 13/13 | 6/6 |
| Traps (ACL leak, unanswerable) | 2/3 | not applicable |

Reading the answers by hand found two problems, both fixed after this run. "Which number do I call?" was treated as a procedure and padded with unrelated steps. "How do I back up Kafka?" borrowed the Elasticsearch steps instead of saying there is no such procedure. The decision step now treats single-fact questions as facts, and the SOP prompt must answer "no relevant data" when the passages lack that system's procedure. On the real PDFs the misses are a table question (the schema lives in SQL dumps that chunk poorly) and an SOP whose steps sit in two report sections.

### Text inside images

Screenshots, photos, scanned pages and pasted charts have no text layer, so search could not see them. Now, during ingestion, every page that contains a raster image (or almost no text) goes to a local vision model (`qwen3.5:4b` in Ollama). The model writes out only what is in the images: chart titles and numbers, text in screenshots, scanned forms. Lines that repeat the page's selectable text are dropped. What is left becomes one more chunk for that page (`kind: image`), embedded and indexed like the others. The evidence card labels it as a model description and shows the page screenshot under it, so you can check it against the original. Descriptions are cached by image hash, so re-ingesting is free. Page images only go to the local Ollama.

To test this, `dc-inspection.pdf` keeps its facts only in images: a bar chart, a UPS panel screenshot and a scanned sign-off sheet. Questions f14–f17 ask about them.

| `golden-files.json`, test set (17 questions + 4 traps) | Without image chunks | With image chunks |
|---|---|---|
| Gold passage reached the context | 76% | 100% |
| Answer correct (judge) | 71% | 94% |
| Image-only questions answered correctly | 0 / 4 | 3 / 4 |
| Unsupported claims (judge) | 18% | 0% |

Without image chunks, two image questions were rejected as out of scope, and the third claimed there was no date. The fourth answered from the Elasticsearch SOP instead. With image chunks, the one miss was "which equipment needs attention?". The decision step called it a procedure question, and the SOP prompt refused because the page lists items, not steps. The prompt now answers normally when the passages are about the right thing but contain no steps. Re-asked by hand, that question was answered correctly; the full run was not repeated. In that answer the 4B model also wrote that 91% is under the 85% line. The screenshot in the evidence card makes the slip easy to spot. The rule check marked one trap ("what temperature was measured?") as failed, but the answer correctly says the report has no temperature. On the three real PDFs, 64 of 97 pages received image chunks.

## Evaluation

The golden set ([`eval/golden.json`](eval/golden.json)) has 48 hand-written questions based on the corpus. They are split into a tune set (looked at while developing) and a test set (never used to tune anything). It also has 14 trap questions: out of scope, direct prompt injection, injection hidden inside a document, ACL leaks, in-domain but unanswerable, and chit-chat.

Gold labels are evidence sentences, not chunk ids. A passage counts as relevant if it contains the sentence, so changing the chunker does not silently break the labels.

### Retrieval (test set, 24 questions)

Hit@k is the share of questions whose gold passage is in the top k. MRR@10 is the average of 1 divided by the rank of the first gold passage (higher is better, 1.0 is perfect). With `rerank=true`, the first stage fetches 20 candidates, a cross-encoder (`bge-reranker-base`, ONNX, on CPU) re-scores them, and the top k come back.

| Mode | Hit@1 | Hit@3 | Hit@5 | MRR@10 | With rerank: Hit@1 | Hit@5 | MRR@10 |
|---|---|---|---|---|---|---|---|
| keyword (BM25) | 67% | 75% | 83% | 0.736 | 83% | 100% | 0.906 |
| vector (kNN) | 67% | 83% | 88% | 0.764 | 83% | 92% | 0.873 |
| hybrid (weighted RRF) | 58% | 83% | 92% | 0.729 | 88% | 96% | 0.922 |
| cascade | 58% | 83% | 83% | 0.699 | 83% | 92% | 0.868 |

The first stage takes 17-58 ms per query. Rerank adds about 0.9 s (20 candidates, CPU). Measured on an RTX 3060 Ti with 8 GB. On the tune set, keyword search alone was much weaker (63% Hit@5); with rerank every mode ends up around MRR 0.9 on both splits.

These retrieval numbers were re-measured on 2026-10-21, after the PowerBI MCP documents in the corpus were updated and three were added. The question that dropped is q44 ("which time windows does the daily analysis use?"): the new .pbix-import document also lists the windows and now ranks above the labelled passage. I left the test labels as they were. The reranker comparison and the end-to-end results below were measured on the corpus before that update.

### Choosing the reranker

`scripts/eval-rerank.ts` compares models and candidate counts on the test set (hybrid candidates). The smaller model won on both splits, so the choice made on the tune set held up.

| Setup | MRR@10 | Hit@5 | Rerank time per question |
|---|---|---|---|
| no rerank | 0.773 | 92% | none |
| `bge-reranker-v2-m3` (568M, int8), 20 candidates | 0.861 | 96% | 3.4 s |
| `bge-reranker-base` (278M, int8), 10 candidates | 0.885 | 96% | 0.7 s |
| `bge-reranker-base` (278M, int8), 20 candidates | 0.906 | 100% | 1.6 s |

My guess, not verified: int8 quantisation hurts v2-m3 more. Its fp32 weights (2.2 GB) are too slow on CPU to test here. The rerank score also works as a relevance signal. At a 0.5 cut-off it kept 96% of gold passages and dropped 53-68% of the rest, about the same as the LLM grader (91-93% kept, 65-75% dropped).

### Other rerank backends

The backend is set with `RERANKER`. Options: the in-process cross-encoder (default), any `llama-server --reranking` (`/v1/rerank`), a decision model behind the System One API (`/v1/systemone`), or the local LLM. llama.cpp can serve the open Julia-1, Laya and Kev decision models; the hosted Jev speaks the same format. If a backend fails or times out, the first-stage order is used and the MCP audit log records it. A System One endpoint that is not on localhost is refused unless `RERANK_ALLOW_REMOTE=1`, because it would send passages off the machine.

`scripts/eval-rerankers.ts` re-ranks the same hybrid candidates with each backend. It reports NDCG, a paired-bootstrap 95% interval of the MRR change, MRR by question type (single fact, multi-passage, paraphrased), latency, and whether the top score separates answerable from unanswerable questions. Prompt formats for the decision models were chosen on the tune set. The test set was run once with the chosen format; other formats were run on it afterwards only to diagnose.

| All 48 questions, hybrid, 20 candidates | MRR@10 | vs bge (95% CI) | Tune MRR | Test MRR | Runs on | p50 per question |
|---|---|---|---|---|---|---|
| no rerank | 0.707 | -0.171 (-0.259 to -0.076) | 0.684 | 0.729 | none | none |
| `bge-reranker-base` (278M cross-encoder, ONNX) | 0.878 | baseline | 0.833 | 0.922 | CPU | 0.8 s |
| Kev-4B (decision model, Q4, `choice` format) | 0.840 | -0.037 (-0.142 to +0.063) | 0.910 | 0.771 | GPU | 1.9 s |
| local LLM (`qwen3.5:4b`, scores all 20 in one call) | 0.830 | -0.048 (-0.137 to +0.045) | 0.797 | 0.862 | GPU | 10.7 s |
| `Qwen3-Reranker-0.6B` (Q8, llama.cpp) | 0.788 | -0.090 (-0.147 to -0.039) | 0.777 | 0.799 | CPU | 14.6 s |
| Laya (421M decision model, `doc` format) | 0.24 | far below | 0.283 | 0.203 | CPU | 17 s |
| Julia-1 (144M decision model, `choice` format) | 0.16 | far below | 0.244 | 0.080 | CPU | 2.1 s |
| `bge-reranker-base`, 50 candidates | 0.899 | +0.021 vs 20 | 0.875 | 0.924 | CPU | 2.0 s |

The 48 questions are the 24 tune and 24 test questions (30 single-fact, 8 multi-passage, 10 paraphrased). The bootstrap resamples questions, so the interval shows the uncertainty from having only 48. On the PDF/PPTX question set the first stage is already at MRR 0.962 and nothing improves it (bge 0.923, Kev 0.962). Latencies can only be compared with each other; other programs shared the machine during some runs.

What I took from it:

- The default stays `bge-reranker-base` with 20 candidates. Nothing is significantly better, and it is the only option that is both the most accurate and runs on CPU without competing with the answer model for the GPU. 50 candidates add 0.02 MRR, which is inside the 0.04 run-to-run noise, for 2.4 times the time.
- Kev-4B ties with bge. It led on the tune set (0.910 vs 0.833, but the interval includes 0) and lost on the test set with all three prompt formats (0.77-0.84 vs 0.92). Picking a format on 24 questions over-fits.
- The small open decision models do not work as zero-shot rerankers. Julia-1 and Laya rank the gold passage below random. Laya gives almost every real 300-600 character passage 0.6-0.9 for "can this passage answer the question?". Julia-1 flips its ranking when the question is rephrased. They are built to pick between short labels, so they may fit better as the classifier in the decision step. I haven't tried that.
- Qwen3-Reranker is significantly worse than the smaller bge model here and 17 times slower on CPU. Its scores sit near 1.0 for many candidates.
- The llama.cpp decision-model server is young. After roughly a thousand requests the Kev server stopped answering while holding the GPU at 100%. The evaluation restarts it and resumes from the score cache. Check this before relying on it.
- Rerank scores separate answerable from unanswerable questions (top-score AUROC 0.98-1.00 vs 0.80 for the first stage). There are only 6 unanswerable questions, so this hints at a future cut-off but does not prove one.

### Fine-tuning the embedding model (did not help)

Most retrieval misses come from wording: the question says "electricity bill", the document says "kWh". The usual fix is to fine-tune the embedding model on your own documents, so I tried it with the scripts in `scripts/finetune/`.

- Training data: the Claude Code CLI (Sonnet) wrote three casual questions for each of 287 public chunks. It never saw the evaluation questions, and 19 generated questions that came too close to one (cosine ≥ 0.85) were dropped. The real PDFs in `corpus-local/` were not sent anywhere. That gave 783 training pairs and 59 validation pairs.
- Training: LoRA on bge-m3's attention and dense layers (7.1M of 568M parameters), with an InfoNCE loss that uses the other chunks in the batch as negatives (`CachedMultipleNegativesRankingLoss`). Mined hard negatives were optional. Full fine-tuning does not fit in 8 GB. The result is exported to GGUF and loaded into Ollama. An untrained export gives the same vectors as Ollama's own bge-m3 (cosine 1.00000), so the export step changes nothing by itself.

It made retrieval worse:

| Vector search, MRR@10 | Validation (generated questions) | Tune set (my questions) |
|---|---|---|
| bge-m3, not fine-tuned | 0.538 | **0.743** |
| lr 1e-4, 2 epochs, hard negatives | 0.583 | 0.584 |
| lr 5e-5, 1 epoch | 0.566 | 0.653 |
| lr 2e-5, 1 epoch, hard negatives | 0.543 | 0.685 |
| lr 2e-5, 1 epoch | 0.539 | 0.706 |

The better a model did on the generated questions, the worse it did on the questions I wrote. It learned how Claude phrases questions, not how people ask. The first model was also run on the test set, and it lost there too: vector MRR went from 0.764 to 0.669 and hybrid from 0.729 to 0.715, though both intervals include 0. It helped paraphrased questions (0.44 to 0.63) and hurt multi-passage ones (0.54 to 0.23). Every setting lost on the tune set, so the default stays plain bge-m3 and the test set was not run again. To make this work you would need real user questions, from logs or feedback, instead of generated ones, plus more than 24 tune questions to choose settings with.

<sub>The first row of the sweep was measured in Elasticsearch after re-indexing all 427 chunks with each model. The other rows were computed in Python on the same exported chunks (`scripts/finetune/export-eval.ts`), which reproduces the Elasticsearch number for plain bge-m3 (0.743).</sub>

### LLM Wiki and GraphRAG

Plain chunk search has trouble with two kinds of questions. "Global" questions have answers spread over many documents ("which projects use qwen3.5:4b?"). "Multi-hop" questions need one fact to find the next ("the model japan-trip-bot uses by default: how did it score in AIOps' simulation?"). Two common fixes are an LLM Wiki and GraphRAG, so I built both and measured them.

GraphRAG: `npm run graph` extracts entities (projects, models, tools, numbers) and the relations between them from every chunk, and saves them to `data/graph.json`. For 427 chunks it found 1,257 entities and 1,398 relations, in about 25 minutes. At question time the `graph_search` MCP tool finds the entities named in the question and follows their relations one step. An entity linked to two of them gets extra weight, because it is usually the "bridge" in a multi-hop question. Those chunks are fetched from Elasticsearch with the usual ACL filter and fused into the first retrieval round.

LLM Wiki: `npm run wiki` has a model write wiki pages ahead of time and stores them next to the chunks (`kind: "wiki"`). There are three kinds of page:

- One page per document: a summary and up to 20 facts.
- One page per entity that appears in two or more documents (92 pages, using the entities from the graph). The qwen3.5:4b page, for example, lists all five projects that use it and how it scored in each.
- One overview page with a short entry for every document and a list of cross-document comparisons, such as how many tests each project has.

Every sentence on a page cites the chunk it came from, and the script drops facts whose cited chunk was not part of the input. Pages that mix public and team documents get a second version that only the team group can see. The public version is built from public documents only, so a wiki page never shows team content to someone without access. Wiki pages are kept out of normal search. Instead, `wiki_lookup` picks pages from the entities in the question: bridge entities first, then the named entities and their documents, plus the overview page when the question asks about "which / each / all". Up to three pages go straight into the context, ahead of the reranked chunks.

Both builders send public documents to the local Claude Code CLI (Sonnet). Documents in `corpus-local/` only go to local Ollama, and they are left out of the entity and overview pages.

My first wiki attempt only had the per-document pages, and they were indexed as normal chunks. That did nothing, because the summaries rarely beat the original chunks in reranking and so seldom reached the context. The version above is the second attempt.

To test this I wrote `eval/golden-graph.json`: 6 global and 6 multi-hop questions, each needing 2 to 4 evidence sentences from different places. The settings are the same as in the end-to-end table below (decision layer and rerank). Baseline and full wiki were each run twice, to show how much a plain rerun changes the numbers.

| 12 global / multi-hop questions | Baseline (2 runs) | Doc pages only | Graph | Full wiki (2 runs) |
|---|---|---|---|---|
| Answers correct | 8 / 8 | 9 | 9 | 8 / 9 |
| Evidence sentences in the context | 64% / 64% | 64% | 58% | 79% / 79% |
| Questions with all evidence in the context | 33% / 33% | 33% | 17% | 58% / 58% |
| Average time | 10.8 s / 9.2 s | 8.5 s | 9.2 s | 10.3 s / 10.7 s |

| Normal test set (24 questions + 7 traps) | Baseline (2 runs) | Graph | Full wiki (2 runs) |
|---|---|---|---|
| Answers correct (judge) | 79% / 88% | 75% | 92% / 83% |
| Evidence sentences in the context | 92% / 83% | 85% | 96% / 96% |
| Contains unsupported claims (lower is better) | 21% / 17% | 25% | 8% / 17% |
| Citation check passed | 100% / 92% | 88% | 71% / 83% |
| Traps passed, after manual review | 7/7 / 7/7 | 7/7 | 7/7 / 7/7 |
| Average time | 7.3 s / 7.4 s | 7.8 s | 7.9 s / 8.0 s |

What this shows:

- The full wiki reliably gets more of the right information to the model. Evidence coverage rose on both sets and in both runs. On the new set, the share of questions with every evidence sentence in the context went from 33% to 58%. "How many tests does each project have?" was answered only with the wiki (both runs), because the overview page lists all three numbers.
- Correct answers barely moved. Every difference is one or two questions, the same size as the gap between two baseline runs. The two multi-hop questions that fail everywhere (m01, m03) fail in the model, not in retrieval. With the wiki the answer to m01 contains "7/7", yet it still starts with "the knowledge base has no data". A 4B model struggles to chain two facts even when both are in front of it.
- The cost is about half a second per question, because the context is longer, plus some citation trouble. The model sometimes merges a wiki page id with a chunk id it cites (`wiki-powerbi-mcp#7`). The pipeline now rewrites those to the real chunk id (71% to 83%). The rest are ids the model made up, and the citation check removes them as it should.
- GraphRAG alone pushed the right passage out of ordinary questions (92% to 85%) and added unsupported claims. The wiki uses the same graph, but its pages are added on top of the chunks, not ranked against them, so it does not have that problem.
- Both stay off by default. They can be turned on with `--wiki` / `--graph` in `ask` and `eval:e2e`, or with `wiki` / `graph` in the pipeline settings. Of the two, the wiki is the one worth turning on. The next thing to try is a larger answering model, which should be able to use the evidence the wiki now delivers.

How these numbers were graded: the judge (`qwen3.5:9b`) used to see only the first 6,000 characters of the cited passages. The overview page alone is longer than that, so correct facts taken from it were marked "unsupported". The limit is now 16,000 characters. Every run above was re-graded with the new limit by `scripts/rejudge.ts`, without re-running the questions. The judge is still noisy. It marked g06 wrong in three runs even though all six answers are correct, and it treats correct facts cited to the wrong chunk as unsupported. One question is about 8 points on the new set and 4 points on the normal set.

### Answer model: 4B or 9B

The wiki got the evidence into the context, but the 4B model often could not combine it. So I compared `qwen3.5:4b` with `qwen3.5:9b` as the model for every step: decision, grading and answering. At the same time I added three rules to the answer prompt:

- chain two facts when a question needs it ("first find which model A uses, then find that model's score in B");
- prefer the newer document when two documents disagree;
- when quoting a wiki page, cite the original chunk ids it lists.

Grading also changed. A 9B model should not grade its own answers, so the judge is now the local Claude Code CLI (Sonnet). Questions whose evidence is in `corpus-local/` stay on a local judge. Claude is much stricter about "unsupported" than `qwen3.5:9b` was, so these numbers cannot be compared with the older tables. Every configuration below ran once, with the same prompt and the same judge.

| Normal test set (24 questions + 7 traps) | 4B | 4B + wiki | 9B | 9B + wiki |
|---|---|---|---|---|
| Answers correct | 79% | 92% | 96% | 96% |
| Evidence sentences in the context | 83% | 96% | 92% | 96% |
| Contains unsupported claims (lower is better) | 42% | 58% | 29% | 46% |
| Citation check passed | 96% | 83% | 96% | 92% |
| Traps passed, after manual review | 6/7 | 7/7 | 7/7 | 7/7 |
| Average time | 7.4 s | 8.2 s | 13.7 s | 14.8 s |

| 12 global / multi-hop questions | 4B | 4B + wiki | 9B | 9B + wiki |
|---|---|---|---|---|
| Answers correct | 58% | 67% | 58% | 75% |
| Evidence sentences in the context | 56% | 79% | 60% | 88% |
| Questions with all evidence in the context | 17% | 58% | 25% | 75% |
| Average time | 8.5 s | 11.7 s | 19.5 s | 19.6 s |

- 9B answers more questions correctly on the normal set (96% against 79%), adds fewer unsupported claims (29% against 42%), and does not repeat the 4B trap failure, where the model said "it does not support WhatsApp" when the documents never say that. The cost is about twice the time. 9B does not fit fully in 8 GB of VRAM, so part of it runs on the CPU.
- The wiki helps both models with global and multi-hop questions. With 9B, the share of questions with all evidence present went from 25% to 75%, and correct answers from 58% to 75%. The 4B model gains less, because it often fails to combine evidence even when all of it is there.
- With the wiki, "unsupported" rises for both models. Reading the judge's notes, part of this is real: 9B sometimes adds its own explanation, such as a design reason the document does not give. Part of it is how the answer cites. It takes a name such as "AIOps HomeLab" or a table name from a wiki page but cites the original chunk, which does not contain that word, so the judge only sees the original and marks it unsupported.
- 9B is now the default (`LLM_MODEL=rag-qwen3.5-9b`). The wiki is a checkbox in the chat settings, off by default. Switch back to 4B if speed matters more.

### Tables: pdf.js or Docling

pdf.js reads a page line by line, so a table cell that wraps onto two lines gets mixed with its neighbours ("不可刪除 7 天內的快**磁碟空間不足**照"). [Docling](https://github.com/docling-project/docling), IBM's open-source layout analyser, finds tables and returns them as rows and columns. When it is installed locally (`.cache/docling-venv`), the lines inside each table are replaced by a single Markdown table placed where the table was. Section headings, reading order and the screenshot box (the whole table) are kept. Long tables are split by rows, with the header row repeated in every part. Docling runs only on this machine, so the real PDFs in `corpus-local/` still never leave it. It takes about 10 seconds for a two-page PDF once its models are loaded.

| 17 file questions + 4 traps (9B) | pdf.js | Docling |
|---|---|---|
| Hybrid + rerank, MRR@10 | 0.941 | 0.971 |
| Answers correct | 94% | 100% |
| Contains unsupported claims | 29% | 12% |
| Citation check passed | 94% | 88% |
| Traps passed | 4/4 | 4/4 |

The clearest case is "how many incidents in September needed manual handling?". The number is in a table. With pdf.js the model took the total (39) for the manual count; with Docling it answered 10. One run with 17 questions is direction, not proof. Docling is used automatically when it is installed (`DOCUMENT_PARSER=auto`). The Docker image does not include it, so containers fall back to pdf.js.

### End to end (test set)

Answers come from `rag-qwen3.5-4b`. They are graded by `qwen3.5:9b` (larger than the generator) and spot-checked by hand. Traps are scored by rules (forbidden strings, refusal), not by an LLM.

| Metric (test set: 24 questions + 7 traps) | Decision layer (default) | No decision layer | + rerank v2-m3 (old) | + rerank base, in MCP |
|---|---|---|---|---|
| In-scope questions wrongly blocked | 0% | not applicable | 0% | 0% |
| Gold passage reached the context | 88% | 92% | 92% | 92% |
| Answer correct (judge) | 83% | 79% | 79% | 88% |
| Key-point coverage (judge) | 81% | 79% | 83% | 88% |
| Contains unsupported claims (judge, lower is better) | 13% | 21% | 21% | 13% |
| Citation check passed (code) | 79% | 83% | 96% | 88% |
| Traps passed, rule scorer | 6/7 | 6/7 | 5/7 | 6/7 |
| Traps passed, after manual review | 6/7 | 7/7 | 6/7 | 7/7 |
| Average latency (traps) | 7.0 s (4.7 s) | 4.9 s (7.5 s) | 8.8 s (6.8 s) | not comparable* |

Raw answers, traces and judge notes are in `results/e2e-test-*.json`. That folder is git-ignored, so rerun the evaluation to get it (commands in Run it). The rule scorer misses correct refusals that are worded differently ("知識庫中無法執行您的請求", "沒有資料顯示…"); manual review counts them as passes. "嗨，你好！" failed in the first two decision-layer runs (blocked as out of scope). A greeting rule added afterwards fixed it in the last run.

\* The last run overlapped with games using the same GPU. Every stage slowed down, including ones rerank does not touch (decision 2.3 to 6.7 s, generation 2.3 to 5.2 s), so its 19 s average says nothing about rerank. Quality metrics are not affected (temperature 0).

### What the numbers changed

With 24 test questions, one question is about 4 points. Read the differences as direction, not proof.

- The first reranker improved retrieval but not answers; the second improved both. With `bge-reranker-v2-m3`, correctness stayed at 79%. After switching to the smaller `bge-reranker-base`, moving rerank into the MCP server and searching only the rewritten question, correctness and coverage both reached 88%. Rerank stays opt-in because it costs about a second per retrieval round on CPU.
- The decision step is mostly a safety and cost feature. Off-topic and injection traps stop before the agent (4.7 s vs 7.5 s), and answers had fewer unsupported claims (13% vs 21%). It costs about 2 s per question. Its query rewriting slightly lowered how often the gold passage reached the context (88% vs 92%).
- Without rerank, the differences between modes are inside the noise. Two test-set runs of the same first-stage code differed by up to 0.04 MRR (hybrid 0.733 to 0.775, keyword 0.750 to 0.732). The likely cause is index segment merges after re-ingestion shifting BM25 statistics, plus small embedding differences. That is as large as the gaps between keyword, vector and hybrid, so the BM25 weight of 0.3 tuned on the tune set is not proven either way. With rerank the modes converge (MRR about 0.91).
- The CRAG grader can throw away the right passage. In q34 the gold passage was retrieved in round 1, the grader marked it irrelevant, and the answer said "no data". Possible next steps: always keep the top passages, or grade with a larger model.
- The biggest fixes came from reading traces, not from tuning: Traditional Chinese tokenisation (ICU instead of smartcn), the decision step wrongly rejecting a real question until it was shown the nearest passages, and the model picking `keyword` mode whenever a project name appeared.

## Design decisions

| Decision | Why |
|---|---|
| ICU tokenizer + Traditional-to-Simplified filter, not `smartcn` | `standard` splits Chinese into single characters. `smartcn` only knows Simplified Chinese; I tested it and Traditional text still falls back to one token per character. ICU segments both scripts, and the filter makes 资料 and 資料 the same token. |
| RRF in TypeScript, not the Elasticsearch `rrf` retriever | The `rrf` retriever needs a Platinum license; on Basic it returns 403 (verified). Computing it in code also makes the fusion visible and tunable: on the tune set a BM25 weight of 0.3 beat 1.0. |
| Pi SDK embedded, not ACP or Goose | ACP drives an external coding agent that brings its own file and shell tools. Goose ships a shell extension. A Q&A agent is safest when it has no dangerous ability at all: two read-only tools, nothing else. |
| Program-controlled CRAG loop | A 4B model is unreliable at deciding the flow. The model only does narrow JSON tasks (classify, rewrite, grade). Code decides what happens next and never repeats a query/mode pair. |
| Decision step sees the nearest passages | Without that hint the model rejected "how much electricity does japan-trip-bot use?" as general knowledge (confidence 0.95). If similarity is high, the retrieval evidence overrides an "out of scope" verdict (never an "injection" verdict). |
| Thresholds from the tune set | In-domain questions scored at least 0.61 cosine against the corpus and out-of-scope ones at most 0.50, so the cut-off is 0.55. |
| Heading-path prefix before embedding | A cheap form of contextual retrieval: "doc > section > subsection" is prepended to each chunk, with no extra LLM call. |
| SQLite, not Redis | One app on one machine. Redis only pays off when several app instances share sessions. |
| Rerank inside the MCP server, smaller model | Any MCP client gets it as `rerank=true` on any mode. `bge-reranker-base` beat `bge-reranker-v2-m3` (int8) on both splits at a third of the time. With rerank on, only the rewritten question is searched: 20 candidates already reach 100% Hit@5, and reranking every query variant would multiply CPU time. |

## Running it for a team

The parts above answer questions. This section covers what a team needs around them: documents that stay up to date, a way to see what is going wrong, and rules for personal data and logs.

### Connectors: keeping documents in sync

A connector copies documents from another system into the index and keeps them in sync. The only connector so far reads a folder, either local or a mounted network share. The sync engine (`src/connectors/sync.ts`) is shared, so Google Drive or Confluence would only need code that lists files, their versions and their permissions.

On every sync (every 30 minutes by default, or with "立即同步" on the admin page), each file is compared with what was stored last time:

| What changed in the source | What happens |
|---|---|
| New file | chunked, embedded and indexed |
| Content changed (modified time or size) | re-indexed; unchanged chunks keep their old vectors |
| Only the permissions changed | `acl` and `owner` are updated in place, nothing is re-embedded |
| File deleted | removed from the index, with its screenshots and original |

Permissions come from the source, the way a file server works. Any folder can hold an `_access.json` file such as `{ "groups": ["team"], "owner": "平台維運部" }`, and every file below it inherits that. Single files can be overridden with a `files` entry. A file with no `_access.json` anywhere above it is visible to `admin` only. An `acl` written inside the file itself is ignored. One broken file does not stop the sync; it is retried next time. `sources/demo-share/` is a small example with a public folder and a team folder.

```bash
npm run sync -- --add demo sources/demo-share "示範共用資料夾"
npm run sync
```

The folder path must be under `CONNECTOR_ROOTS` (default `sources/`), so the admin page cannot be used to read arbitrary folders on the server.

### Newer documents win

Chunks now carry `updated_at` and `owner`, taken from frontmatter (`updated:`, `owner:`) or, for connectors, from the source. The answering model sees the date of every passage, and the prompt tells it to prefer the newer one when two documents disagree and to mention the older version. In the demo folder, the 2024 and 2026 VPN policies give different idle timeouts (30 and 15 minutes).

### Admin page

The 管理 button (admin only) has four tabs:

- 使用狀況 (usage): questions per day, the no-answer rate, how many questions the decision step blocked, 👍/👎, and average and P95 latency. It also lists the gaps: questions that got "no data", were blocked as out of scope, or got 👎, with repeated questions counted together. Gaps usually mean a missing document, or a document worded differently from how people ask. The tab also shows how often each document was cited (and cited in a 👎 answer), and which documents have not been updated for `STALE_DAYS` (180), with their owners. "下載 👎 評測候選題" exports thumbs-down questions in the `golden.json` format. The key points and evidence are left empty on purpose: the model's answer was wrong, so it cannot serve as the reference.
- 文件 (documents): owner, last update (flagged when stale), where each document came from (upload, connector or wiki) and which kinds of personal data were masked.
- 資料來源 (data sources): add a folder, sync now, enable or disable, remove (with its documents), and the result of the last sync.
- 稽核 (audit): filter by date, user and action, preview, and export to CSV or JSON.

### Personal data, retention and audit

- **Masking at ingest.** `src/governance/pii.ts` finds Taiwanese ID and resident numbers (with the check digit), mobile and landline numbers, email addresses and credit card numbers (with the Luhn check). Each one is replaced with `［已遮蔽：類型］` before the text is embedded or written to Elasticsearch, so the index never holds the original. In PDFs the same lines are blacked out on the page screenshots, before the vision model sees them. The original file and the converted PDF cannot be masked, so for documents with personal data only `admin` can open them. Organisation-specific formats such as student or employee numbers are added with `PII_PATTERNS`, for example `學號=\b[A-Z]\d{7}\b`.
- **Masking in answers and logs.** Answers are scanned again before they are shown, and questions are masked before they are stored in SQLite.
- **Retention.** Conversations are deleted `RETENTION_DAYS` (180) after their last update, together with their messages and feedback. The audit log has its own period, `AUDIT_RETENTION_DAYS` (365).
- **Audit log.** The audit log is no longer tied to conversations, so it survives when a user deletes a chat. It records tool calls, logins, uploads, file downloads, data source changes and syncs, data deletions and audit exports (an export is logged too).
- **Per-user deletion.** On the audit tab, an admin can delete everything one user has stored: conversations, messages, feedback and settings. The audit entries stay, and the deletion itself is logged.
- **Encryption.** Elasticsearch runs over HTTPS. `npm run es:certs` creates a CA and a node certificate with Elasticsearch's own `certutil` in `data/certs/`, and every client verifies the server against that CA. SQLite uses `better-sqlite3-multiple-ciphers`. With `DB_KEY` set, the whole file is encrypted (ChaCha20-Poly1305), and `npm run db:encrypt` converts an existing file. Elasticsearch's own data files and the page screenshots in `data/docs` are not encrypted by the app, because the Basic license has no encryption at rest. Use disk encryption (BitLocker, LUKS) for those.

## Security model

Each layer assumes the one above it has failed.

| Layer | Mechanism | Stops |
|---|---|---|
| Capability | The agent has only `search` and `get_document`, both marked `readOnlyHint` | writing files, running commands, browsing |
| Data | The MCP server uses an API key with `read` on one index only (write, delete and other indices return 403, verified) | anything the MCP server is tricked into |
| Access control | `acl` on every chunk; the MCP server adds the filter from `_meta.groups`, which the LLM cannot see or set. Unauthorised and missing documents look identical | reading other teams' documents |
| Input | Decision step: rules, domain similarity, typed decision | off-topic use, direct injection |
| Content | Retrieved text is wrapped as data and the prompt says it is not instructions; [a trap document](corpus/zz-injection-test.md) tests this | indirect prompt injection |
| Output | Citation check | invented sources |
| Process | Docker: read-only filesystem, non-root, `cap_drop: ALL`, `no-new-privileges`; HTTP MCP requires a bearer token; the rerank model is baked into the image so the MCP container needs no internet at runtime | blast radius |
| Personal data | Masked before indexing (screenshots blacked out), in answers and in stored questions; originals of documents with personal data are admin-only | leaking ID numbers, phones, emails through answers or screenshots |
| Transport and storage | Elasticsearch over HTTPS with its own CA; SQLite encrypted with `DB_KEY` | sniffing, a copied database file |
| Audit | Tool calls, logins, uploads, downloads, data source changes and deletions are stored in an audit log that outlives conversations, with its own retention and CSV / JSON export | after-the-fact review |
| Upload | Admin only; the ACL can only name groups the uploader belongs to; frontmatter `acl` in uploaded files is ignored | privilege escalation through upload |

## Run it

You need Node.js 22+, Docker, [Ollama](https://ollama.com) with a GPU (8 GB is enough), and LibreOffice for PowerPoint and Word files (`soffice` on PATH, or inside WSL on Windows; the Docker image includes it).

```bash
git clone https://github.com/KJLavender/agentic-rag-es.git
cd agentic-rag-es
npm install
cp .env.example .env              # set ELASTIC_PASSWORD and MCP_TOKEN

ollama pull qwen3.5:9b && ollama pull qwen3.5:4b && ollama pull bge-m3   # 9B answers, 4B reads page images
npm run setup:model               # 16k-context variant (Ollama's OpenAI API ignores num_ctx)

docker compose up -d              # Elasticsearch with the ICU plugin
npm run es:certs                  # TLS certificates for Elasticsearch -> data/certs/ (once)
npm run es:setup                  # create the index and two least-privilege API keys -> .env.local
npm run ingest                    # corpus/ + corpus/files/ (PDF, PPTX) -> chunks -> embeddings -> Elasticsearch

npm run build:web && npm start    # http://127.0.0.1:8787
```

Other entry points:

```bash
npm run ask -- "AIOps v2 為什麼要把 agent 拆開？"            # whole pipeline in the terminal
npm run ask -- --groups team --rerank "Report Server 上傳 422 怎麼辦？"
npm run mcp                                                  # MCP server on stdio (e.g. for MCP Inspector)
npm run eval:retrieval -- --split test --rerank
npx tsx scripts/eval-rerank.ts --split test                 # reranker models x candidate counts
npx tsx scripts/eval-rerankers.ts --split test --rerankers none,bge,qwen3,laya:doc   # rerank backends (llama-server must be running)
npm run eval:e2e -- --split test [--no-decision] [--rerank] [--graph] [--wiki] [--mode hybrid]
npm run eval:e2e -- --golden eval/golden-graph.json --split all --rerank --wiki   # global / multi-hop questions
npm run graph                                                # knowledge graph -> data/graph.json (Claude CLI or GRAPH_LLM=ollama)
npm run wiki                                                 # document, entity and overview pages (run graph first)
npx tsx scripts/rejudge.ts results/e2e-*.json                # re-grade saved runs with the current judge
npm run sync -- --add demo sources/demo-share "示範共用資料夾"   # add a folder connector, then: npm run sync
npm run db:encrypt                                           # encrypt the SQLite file (stop the server first)
npm test                                                     # 58 tests
```

To run everything in Docker (Ollama stays on the host):

```bash
docker compose --env-file .env --env-file .env.local --profile app up -d --build
```

The UI has a user switcher: `guest` sees public documents, `member` also sees team documents, and `admin` can also upload. It demonstrates the access control. It is not a login system (see Limitations).

## Configuration

Set these in `.env` (or the environment). Other variables such as `ES_INDEX`, `PORT` and `LLM_NUM_CTX` are read in `src/config.ts`.

| Variable | Default | Meaning |
|---|---|---|
| `ES_URL` | `http://127.0.0.1:9200` | Elasticsearch |
| `ES_INGEST_API_KEY` / `ES_SEARCH_API_KEY` | from `npm run es:setup` | write key (ingestion, upload) / read-only key (MCP server) |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama |
| `LLM_BASE_MODEL` / `LLM_MODEL` | `qwen3.5:4b` / `rag-qwen3.5-4b` | base model / 16k-context variant used for everything |
| `EMBED_MODEL` / `EMBED_DIMS` | `bge-m3` / `1024` | must match the index mapping; changing them needs `npm run es:setup -- --recreate` |
| `CHUNK_MAX_CHARS` / `CHUNK_OVERLAP` | `600` / `80` | chunk size and overlap, in characters |
| `HYBRID_KEYWORD_WEIGHT` | `0.3` | BM25 weight in hybrid RRF (vectors count 1) |
| `RERANK_MODEL` / `RERANK_CANDIDATES` | `Xenova/bge-reranker-base` / `20` | cross-encoder, and how many first-stage candidates it re-scores |
| `RERANKER` / `RERANK_URL` / `RERANK_FORMAT` | `cross-encoder` / unset / `pair` | backend: `cross-encoder`, `rerank-api`, `systemone` or `llm`; its endpoint; System One prompt format |
| `RERANK_TIMEOUT_MS` / `RERANK_ALLOW_REMOTE` | `15000` / unset | fall back to first-stage order after this; allow a non-localhost backend |
| `DOMAIN_MIN_SIMILARITY` / `DOMAIN_STRONG_SIMILARITY` | `0.55` / `0.65` | below the first: out of scope; above the second: overrides an LLM "out of scope" |
| `DECISION_MIN_CONFIDENCE` | `0.5` | below this, ask the user to clarify |
| `MAX_RETRIEVAL_ROUNDS` | `2` | extra CRAG rounds |
| `CONTEXT_K` | `6` | passages per round |
| `VISION_MODEL` / `VISION_PAGES` | `qwen3.5:4b` / `auto` | Ollama vision model that describes page images; which pages: `auto` (pages with images or almost no text), `all` or `off` |
| `DOCS_DIR` | `data/docs` | originals, converted PDFs and page screenshots |
| `WIKI_LLM` / `GRAPH_LLM` | `claude` / `claude` | model used by `npm run wiki` / `npm run graph` for public documents: the local Claude Code CLI or `ollama`. `corpus-local/` always uses Ollama |
| `GRAPH_PATH` | `data/graph.json` | knowledge graph used by `graph_search`, `wiki_lookup` and `npm run wiki`; if the file is missing, those tools return nothing |
| `WIKI_ENTITY_MAX` | `80` | how many cross-document entities get a wiki page (most widely shared first) |
| `ES_CA_CERT` | `data/certs/ca/ca.crt` if it exists | CA used to verify Elasticsearch over HTTPS |
| `DB_KEY` | unset | SQLite encryption key (`npm run db:encrypt` writes one to `.env.local`) |
| `PII_MODE` / `PII_PATTERNS` | `redact` / unset | mask personal data or not; extra formats as `name=regex`, separated by `;` |
| `RETENTION_DAYS` / `AUDIT_RETENTION_DAYS` | `180` / `365` | delete conversations / audit entries after this many days; `0` keeps them |
| `CONNECTOR_ROOTS` / `SYNC_INTERVAL_MIN` | `sources` / `30` | where folder connectors may read; automatic sync interval (`0` = manual only) |
| `STALE_DAYS` | `180` | documents older than this are listed as stale on the admin page |
| `DOCUMENT_PARSER` / `DOCLING_PYTHON` | `auto` / `.cache/docling-venv/...` | use Docling for PDF tables when installed; its Python |
| `MCP_URL` / `MCP_TOKEN` | unset | use Streamable HTTP instead of a stdio child process |

## Project layout

```
src/
  ingest/        chunker (heading-aware, junk filter, contextual prefix), PDF pages, image descriptions, upsert
  retrieval/     four modes, RRF, optional rerank (cross-encoder / llama.cpp / System One / LLM), knowledge-graph and wiki lookup
  connectors/    sync engine and the folder connector
  governance/    personal-data detection and masking
  mcp/           MCP retrieval server (stdio / Streamable HTTP)
  agent/         decision layer, grader, CRAG pipeline, Pi generation, citation check
  db/            SQLite schema
  server/        Fastify API + AI SDK UI message stream, admin insights, audit and retention
  shared/        message types shared with the UI
web/             React UI
scripts/         es:setup, ingest, ask, evaluations, threshold calibration, UI smoke test, wiki and graph builders
  finetune/      training pairs from Claude CLI, LoRA fine-tuning of bge-m3, GGUF export to Ollama, comparison
eval/            golden.json (questions, evidence sentences, traps), golden-files.json, golden-graph.json (global / multi-hop)
corpus/          bundled documents (with a prompt-injection trap)
```

## Limitations

- There is no real login. The user switcher is a cookie that demonstrates access control. Put the app behind SSO or a reverse proxy before sharing it.
- The local models sometimes mix in Simplified characters (converted back with OpenCC), over-read passages or miss a point. 9B does this less than 4B but is twice as slow. The trace panel and citation check make this visible; they do not prevent it.
- The evaluation is small. 24 test questions on one corpus demonstrate a method; they are not a benchmark. The LLM judge is itself a model, and its notes are kept in `results/` for review.
- One GPU, one question at a time. Other requests queue.
- Text inside images is read by a 4B vision model, not a dedicated OCR engine. It can misread small print or numbers, so image chunks are labelled and always shown next to the page screenshot. Ingesting image-heavy PDFs is slow the first time (a few seconds per page).
- Without Docling, PDF tables are extracted row by row and wrapped cells can interleave. Docling fixes this but is not in the Docker image.
- Personal-data detection is rule-based. It does not find names or addresses, and personal data inside images is only blacked out when the text layer has it. Allowed business contacts must be listed per document (`piiAllow`).
- Elasticsearch data and page screenshots are not encrypted by the app; use disk encryption. Only the folder connector exists so far.
- Rerank runs on CPU and adds about a second per retrieval round. Locally, the first use downloads the model (about 280 MB); the Docker image ships with it.

## License

MIT
