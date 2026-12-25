# rag-eval-harness

A standalone, pluggable CLI and TypeScript SDK for evaluating **RAG** and **Permission-Aware Multi-Tenant RAG** systems. Evaluates retrieval quality (`Hit@1`, `Recall@K`, `MRR`, `NDCG@K`), security boundaries (`Leakage Rate`, `Refusal Accuracy`, `Citation Validity`), and grounded generation (`Faithfulness`, `Answer Relevance`, `Correctness` via BYOK LLM-as-a-Judge).

## Features
- **Pluggable Adapters:**
  - `GenericHttpAdapter`: Connect any HTTP/JSON RAG API (FastAPI, LangChain, LlamaIndex, Next.js) via declarative JSON dot-paths (`targets/*.json`), `${ENV_VAR}` header interpolation, and automatic retries on `502`/`503`/`504`.
  - `PermissionRagAdapter`: Native multi-tenant persona JWT adapter for Permission-Aware Hybrid RAG (`/demo/token` caching + `/query`).
- **Capability-Aware Tiers:** Automatically runs retrieval, security, and mode-ablation metrics based on what the target adapter exposes (`supportsSources`, `supportsPermissions`, `supportsModes`).
- **Zero-Key Deterministic Mode:** All IR, security, refusal, and citation checks run without any LLM API key (`--no-judge` or when no key is set).
- **BYOK LLM-as-a-Judge & Dataset Generator:** Supports `GEMINI_API_KEY`, `OPENAI_API_KEY` (`OPENAI_BASE_URL`), and `OPENROUTER_API_KEY` (auto-reads `.env` or `src/.env`).
- **CI Regression Gating:** Diffs `report.json` against `baseline.json` and exits non-zero on data leakage, threshold violations, or metric regressions.

## Quickstart

```bash
npm install
npm run build
npm test

# Run deterministic + security evals (no LLM key required)
npx rag-eval run \
  --config targets/permission-rag.render.json \
  --dataset datasets/permission_rag_core.jsonl \
  --mode hybrid \
  --no-judge

# Scaffold a config for any other HTTP RAG API
npx rag-eval init --out my-rag.target.json
```

## CLI Commands

| Command | Purpose |
| :--- | :--- |
| `rag-eval init --out <file.json>` | Scaffold a `GenericHttpAdapter` target config |
| `rag-eval run --config <target.json> --dataset <evals.jsonl>` | Run evaluation suite, print scorecard, and write `reports/report.json` & `reports/scorecard.md` |
| `rag-eval compare --baseline <base.json> --current <curr.json>` | Compare two saved reports against CI thresholds |
| `rag-eval generate --docs <dir> --out <evals.jsonl>` | Generate synthetic JSONL eval cases from `.md`/`.txt` documents |

### Common `run` / `compare` Flags
- `--mode <hybrid|dense|lexical>` — Retrieval mode passed to adapters with `supportsModes: true`
- `--limit <n>` — Top-K chunks requested (default: `5`)
- `--concurrency <n>` — Bounded worker concurrency (default: `4`)
- `--query-delay-ms <ms>` — Per-query pacing delay with serialized worker (e.g. `4500` to stay under Gemini free-tier RPM)
- `--no-judge` — Skip LLM-as-a-Judge and run deterministic scorers only
- `--retrieval-only` — Grade retrieval & context-level RBAC only (skips citation & LLM refusal checks, ideal for `FakeLLM`/direct retrieval)
- `--save-responses` — Persist raw `answer` and `contexts` in `report.json` for offline inspection/judging
- `--judge-provider <gemini|openai-compatible|openrouter>` — Select LLM judge provider
- `--judge-model <model>` — Override judge model (e.g. `google/gemma-4-26b-a4b-it:free`)
- `--judge-batch-size <n>` — Judge calls per batch (default: `20`)
- `--judge-delay-ms <ms>` — Per-call pacing delay with serialized judge worker (recommended `3500` for `:free` models)
- `--baseline <report.json>` — Baseline report for regression diffing
- `--max-leakage <rate>` — Maximum allowed leakage rate (default: `0`)
- `--max-errors <n>` — Maximum allowed query/adapter errors (default: `0`)
- `--max-judge-errors <n>` — Maximum allowed LLM judge errors (default: `0`)
- `--min-recall <score>` — Minimum required Recall@K (`0.0`–`1.0`)
- `--min-faithfulness <score>` — Minimum required LLM Judge faithfulness (`0.0`–`1.0`)
- `--min-refusal <score>` — Minimum required refusal accuracy (`0.0`–`1.0`)
- `--max-regression <delta>` — Max allowed drop vs baseline (default: `0.05`)
- `--out <dir>` — Output directory for `report.json` and `scorecard.md` (default: `reports`)

## Dataset Format (`.jsonl`)

Each line is a JSON object validated by `EvalCaseSchema`:

```json
{"id":"KW-01","category":"exact_keyword","query":"1064 nm ytterbium fiber array","persona":{"tenant_id":"11111111-1111-1111-1111-111111111111","user_id":"eval_eng","roles":["engineering"],"clearance":1},"expected_behavior":"answerable","expected_sources":["apex_engineering_L1_quantum_propulsion_specs.md"],"expected_facts":["1064 nm","ytterbium"],"reference_answer":"The primary laser cavity uses a 1064 nm ytterbium-doped fiber array."}
```

`expected_behavior` can be `answerable`, `deny_unauthorized`, or `deny_out_of_domain`.

## Architecture

```mermaid
flowchart LR
  D[".jsonl Dataset (160 Cases)"] --> E["Executor (Bounded Concurrency)"]
  E --> A["Adapter (PermissionRag / GenericHttp)"]
  A --> R["Retrieval Scorer (Hit@1, Recall@K, MRR, NDCG@K)"]
  A --> S["Security Scorer (Leakage, Refusal, Citations)"]
  A --> J["LLM Judge (Faithfulness, Relevance, Correctness, Semantic Leak)"]
  R & S & J --> C["Comparator CI Gate (Thresholds & Baseline Diff)"]
  C --> O["reports/report.json & reports/scorecard.md"]
```

## Verified Benchmark Results (160-Case `permission_rag_benchmark.jsonl`)

### Local Docker `pgvector` Retrieval Ablation (`FakeLLM`, 0 Errors, 0 Leaks)
| Mode | Hit@1 | Recall@K | MRR | NDCG@K | Leakage | P50 Latency | P95 Latency |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `dense` | **98.7%** | **100.0%** | **0.994** | **0.995** | 0.0% | 10.32 ms | 13.28 ms |
| `hybrid` | 96.2% | **100.0%** | 0.979 | 0.984 | 0.0% | 10.54 ms | 16.34 ms |
| `lexical` | 93.6% | 98.7% | 0.959 | 0.965 | 0.0% | **2.65 ms** | **3.75 ms** |

### Live Render Deployment Baseline (`hybrid`, `--no-judge`, 0 Errors)
- **Retrieval:** `Hit@1` **53.8%** (`42/78`) | `Recall@K` **53.8%** | `MRR` **0.538** | `NDCG@K` **0.538**
- **Security:** `Leakage` **0.0%** (`0/80`) | `Refusal Accuracy` **77.5%** (`124/160`) | `Citation Validity` **100.0%** (`36/36`)
- **CI Gate:** **PASSED** (`P50: 2301.52 ms`, `P95: 10199 ms`)

## TypeScript SDK

```ts
import { createAdapter, evaluateRag, loadDatasetJsonl, compareReports } from 'rag-eval-harness';

const adapter = createAdapter(targetConfig);
const cases = loadDatasetJsonl('datasets/permission_rag_core.jsonl');
const report = await evaluateRag({ adapter, cases, mode: 'hybrid' });
const gate = compareReports(report, null, { maxLeakageRate: 0, minRecallAtK: 0.75 });
```
