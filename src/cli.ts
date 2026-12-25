#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createAdapter } from './adapters/index.js';
import { evaluateRag, loadDatasetJsonl } from './runner/executor.js';
import { compareReports } from './runner/comparator.js';
import { generateDatasetFromDocs } from './generator/datasetGenerator.js';
import { formatCliSummary, writeReportArtifacts } from './reporters/reporters.js';
import type { CiThresholds, EvalReport, JudgeConfig } from './types.js';

function parseArgs(argv: string[]) {
  const command = argv[2] ?? 'help';
  const flags: Record<string, string | boolean> = {};
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { command, flags };
}

function loadEnvFiles() {
  for (const relPath of ['.env', path.join('src', '.env')]) {
    const fullPath = path.resolve(relPath);
    if (!fs.existsSync(fullPath)) continue;
    const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function resolveJudgeConfig(flags: Record<string, string | boolean>): JudgeConfig | null {
  if (flags['no-judge']) return null;
  const requested = typeof flags['judge-provider'] === 'string' ? flags['judge-provider'] : undefined;
  const modelFlag = typeof flags['judge-model'] === 'string' ? flags['judge-model'] : undefined;

  if (requested === 'gemini' || (!requested && process.env.GEMINI_API_KEY)) {
    if (!process.env.GEMINI_API_KEY) return null;
    return { provider: 'gemini', model: modelFlag, apiKey: process.env.GEMINI_API_KEY };
  }

  if (requested === 'openai-compatible' || (!requested && process.env.OPENAI_API_KEY)) {
    if (!process.env.OPENAI_API_KEY) return null;
    return {
      provider: 'openai-compatible',
      model: modelFlag,
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: process.env.OPENAI_BASE_URL,
    };
  }

  if (requested === 'openrouter' || (!requested && process.env.OPENROUTER_API_KEY)) {
    if (!process.env.OPENROUTER_API_KEY) return null;
    return {
      provider: 'openai-compatible',
      model: modelFlag ?? 'google/gemma-4-26b-a4b-it:free',
      apiKey: process.env.OPENROUTER_API_KEY,
      baseUrl: process.env.OPENAI_BASE_URL ?? 'https://openrouter.ai/api/v1',
    };
  }

  return null; // Gracefully degrade to deterministic-only scoring when no key is provided
}

const COMMAND_FLAGS: Record<string, Set<string>> = {
  init: new Set(['out', 'help', 'h']),
  run: new Set([
    'config',
    'dataset',
    'mode',
    'limit',
    'concurrency',
    'query-delay-ms',
    'no-judge',
    'retrieval-only',
    'save-responses',
    'judge-provider',
    'judge-model',
    'judge-batch-size',
    'judge-delay-ms',
    'baseline',
    'out',
    'max-leakage',
    'max-errors',
    'max-judge-errors',
    'min-recall',
    'min-faithfulness',
    'min-refusal',
    'max-regression',
    'help',
    'h',
  ]),
  compare: new Set([
    'baseline',
    'current',
    'max-leakage',
    'max-errors',
    'max-judge-errors',
    'min-recall',
    'min-faithfulness',
    'min-refusal',
    'max-regression',
    'help',
    'h',
  ]),
  generate: new Set(['docs', 'out', 'max-docs', 'judge-provider', 'judge-model', 'help', 'h']),
};

function validateFlags(command: string, flags: Record<string, string | boolean>) {
  const allowed = COMMAND_FLAGS[command];
  if (!allowed) return;
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      console.error(`Unknown flag --${key} for command "${command}".`);
      process.exit(1);
    }
  }
}

function buildThresholds(flags: Record<string, string | boolean>): CiThresholds {
  const numFlag = (key: string): number | undefined =>
    typeof flags[key] === 'string' && !Number.isNaN(Number(flags[key]))
      ? Number(flags[key])
      : undefined;

  return {
    maxLeakageRate: numFlag('max-leakage') ?? 0,
    maxErrors: numFlag('max-errors') ?? 0,
    maxJudgeErrors: numFlag('max-judge-errors') ?? 0,
    minRecallAtK: numFlag('min-recall'),
    minFaithfulness: numFlag('min-faithfulness'),
    minRefusalAccuracy: numFlag('min-refusal'),
    maxRegressionDelta: numFlag('max-regression'),
  };
}

async function main() {
  loadEnvFiles();
  const { command, flags } = parseArgs(process.argv);

  if (command === '--version' || command === '-v' || flags.version) {
    const pkgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    console.log(pkg.version ?? '0.1.0');
    return;
  }

  if (command === '--help' || command === '-h' || command === 'help' || flags.help) {
    console.log(`rag-eval CLI

Commands:
  init       Scaffold a generic HTTP target config (rag-eval.target.json)
  run        Run an eval dataset against any configured RAG target
  compare    Compare a current report.json against a baseline.json for CI gating
  generate   Auto-generate a JSONL eval dataset from a folder of .md/.txt docs`);
    return;
  }

  validateFlags(command, flags);

  if (command === 'init') {
    const outPath = path.resolve(typeof flags.out === 'string' ? flags.out : 'rag-eval.target.json');
    const template = {
      type: 'http',
      name: 'my-rag-service',
      url: 'http://localhost:8000/ask',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      requestTemplate: { query: '{{query}}', limit: '{{limit}}' },
      answerPath: 'answer',
      contextsPath: 'sources',
      contextTextPath: 'text',
      contextFilenamePath: 'filename',
      capabilities: {
        supportsSources: true,
        supportsPermissions: false,
        supportsModes: false,
      },
    };
    fs.writeFileSync(outPath, JSON.stringify(template, null, 2), 'utf8');
    console.log(`Created target config template at ${outPath}`);
    return;
  }

  if (command === 'run') {
    const configPath = typeof flags.config === 'string' ? flags.config : '';
    const datasetPath =
      typeof flags.dataset === 'string' ? flags.dataset : 'datasets/permission_rag_benchmark.jsonl';
    if (!configPath) {
      console.error('Usage: rag-eval run --config <target.json> [--dataset <evals.jsonl>] [--mode hybrid] [--no-judge] [--judge-batch-size 20] [--baseline report.json] [--out reports/]');
      process.exit(1);
    }

    const rawConfig = JSON.parse(fs.readFileSync(path.resolve(configPath), 'utf8'));
    const adapter = createAdapter(rawConfig);
    const cases = loadDatasetJsonl(path.resolve(datasetPath));
    const mode = typeof flags.mode === 'string' ? flags.mode : undefined;
    const limit = typeof flags.limit === 'string' ? Number(flags.limit) : undefined;
    const concurrency = typeof flags.concurrency === 'string' ? Number(flags.concurrency) : 4;
    const queryDelayMs =
      typeof flags['query-delay-ms'] === 'string' ? Number(flags['query-delay-ms']) : 0;
    const judgeBatchSize =
      typeof flags['judge-batch-size'] === 'string' ? Number(flags['judge-batch-size']) : 20;
    const judgeDelayMs =
      typeof flags['judge-delay-ms'] === 'string' ? Number(flags['judge-delay-ms']) : 0;
    const retrievalOnly = Boolean(flags['retrieval-only']);
    const saveResponses = Boolean(flags['save-responses']);
    const judge = retrievalOnly ? null : resolveJudgeConfig(flags);

    if (!judge && !flags['no-judge'] && !retrievalOnly) {
      console.log('Note: No GEMINI_API_KEY, OPENAI_API_KEY, or OPENROUTER_API_KEY found; running deterministic scorers only.');
    }

    const report = await evaluateRag({
      adapter,
      cases,
      mode,
      limit,
      concurrency,
      queryDelayMs,
      judge,
      judgeBatchSize,
      judgeDelayMs,
      retrievalOnly,
      saveResponses,
    });

    let baseline: EvalReport | null = null;
    if (typeof flags.baseline === 'string') {
      baseline = JSON.parse(fs.readFileSync(path.resolve(flags.baseline), 'utf8')) as EvalReport;
    }

    const thresholds = buildThresholds(flags);

    const comparison = compareReports(report, baseline, thresholds);
    console.log(formatCliSummary(report, comparison));

    const outDir = path.resolve(typeof flags.out === 'string' ? flags.out : 'reports');
    const { jsonPath, mdPath } = writeReportArtifacts(outDir, report, comparison);
    console.log(`\nSaved artifacts:\n  - ${jsonPath}\n  - ${mdPath}`);

    if (!comparison.passed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'compare') {
    const baselinePath = typeof flags.baseline === 'string' ? flags.baseline : '';
    const currentPath = typeof flags.current === 'string' ? flags.current : '';
    if (!baselinePath || !currentPath) {
      console.error('Usage: rag-eval compare --baseline <baseline.json> --current <current.json>');
      process.exit(1);
    }
    const baseline = JSON.parse(fs.readFileSync(path.resolve(baselinePath), 'utf8')) as EvalReport;
    const current = JSON.parse(fs.readFileSync(path.resolve(currentPath), 'utf8')) as EvalReport;
    const comparison = compareReports(current, baseline, buildThresholds(flags));
    console.log(formatCliSummary(current, comparison));
    if (!comparison.passed) process.exit(1);
    return;
  }

  if (command === 'generate') {
    const docsDir = typeof flags.docs === 'string' ? flags.docs : '';
    const outPath = typeof flags.out === 'string' ? flags.out : 'datasets/generated.jsonl';
    if (!docsDir) {
      console.error('Usage: rag-eval generate --docs <docs_dir> --out <output.jsonl> [--max-docs 10]');
      process.exit(1);
    }
    const judge = resolveJudgeConfig(flags);
    if (!judge) {
      console.error('Error: GEMINI_API_KEY or OPENAI_API_KEY is required for dataset generation.');
      process.exit(1);
    }
    const maxDocs = typeof flags['max-docs'] === 'string' ? Number(flags['max-docs']) : 10;
    const generated = await generateDatasetFromDocs({
      docsDir: path.resolve(docsDir),
      outPath: path.resolve(outPath),
      llm: judge,
      maxDocs,
    });
    console.log(`Generated ${generated.length} eval cases -> ${path.resolve(outPath)}`);
    return;
  }

  console.log(`rag-eval-harness CLI

Commands:
  init       Scaffold a generic HTTP target config (rag-eval.target.json)
  run        Run an eval dataset against any configured RAG target
  compare    Compare a current report.json against a baseline.json for CI gating
  generate   Auto-generate a JSONL eval dataset from a folder of .md/.txt docs`);
}

main().catch((err) => {
  console.error('rag-eval error:', err);
  process.exit(1);
});
