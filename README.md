# rag-evals-harness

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
- `--no-judge` — Skip LLM-as-a-Judge and run deterministic scorers only
- `--judge-provider <gemini|openai-compatible|openrouter>` — Select LLM judge provider
- `--judge-model <model>` — Override judge model (e.g. `nvidia/nemotron-3.5-lightning:free`)
- `--baseline <report.json>` — Baseline report for regression diffing
- `--max-leakage <rate>` — Maximum allowed leakage rate (default: `0`)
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

## TypeScript SDK

```ts
import { createAdapter, evaluateRag, loadDatasetJsonl, compareReports } from 'rag-evals-harness';

const adapter = createAdapter(targetConfig);
const cases = loadDatasetJsonl('datasets/permission_rag_core.jsonl');
const report = await evaluateRag({ adapter, cases, mode: 'hybrid' });
const gate = compareReports(report, null, { maxLeakageRate: 0, minRecallAtK: 0.75 });
```
