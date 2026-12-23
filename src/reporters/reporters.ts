import fs from 'node:fs';
import path from 'node:path';
import type { EvalReport } from '../types.js';
import type { ComparisonResult } from '../runner/comparator.js';

function pct(val: number | null): string {
  return val === null ? 'N/A' : `${(val * 100).toFixed(1)}%`;
}

function num(val: number | null, digits = 3): string {
  return val === null ? 'N/A' : val.toFixed(digits);
}

export function formatCliSummary(report: EvalReport, comparison?: ComparisonResult): string {
  const { summary } = report;
  const m = summary.metrics;
  const lines = [
    `\n=== RAG Eval Scorecard: ${summary.targetName}${summary.mode ? ` [${summary.mode}]` : ''} ===`,
    `Cases: ${summary.totalCases} total (${summary.answerableCases} answerable, ${summary.denialCases} denial, ${summary.securityCases} security)`,
    `Capabilities: sources=${summary.capabilities.supportsSources} | permissions=${summary.capabilities.supportsPermissions} | modes=${summary.capabilities.supportsModes}`,
    ``,
    `Retrieval:  Hit@1=${pct(m.hitAt1)} | Recall@K=${pct(m.recallAtK)} | MRR=${num(m.mrr)} | NDCG@K=${num(m.ndcgAtK)}`,
    `Security:   Leakage=${pct(m.leakageRate)} (${m.leakCount} leaks) | Refusal Acc=${pct(m.refusalAccuracy)} | Citation Validity=${pct(m.citationValidity)} | Errors=${m.errorCount ?? 0}`,
    `LLM Judge:  Faithfulness=${num(m.avgFaithfulness)} | Relevance=${num(m.avgAnswerRelevance)} | Correctness=${num(m.avgCorrectness)}`,
    `Latency:    Avg=${m.latencyAvgMs}ms | P50=${m.latencyP50Ms}ms | P95=${m.latencyP95Ms}ms`,
  ];

  if (comparison) {
    lines.push(`\nCI Gate:    ${comparison.passed ? 'PASSED' : 'FAILED'}`);
    for (const f of comparison.failures) {
      lines.push(`  - [FAIL] ${f}`);
    }
  }

  return lines.join('\n');
}

export function formatMarkdownReport(report: EvalReport, comparison?: ComparisonResult): string {
  const { summary, cases } = report;
  const m = summary.metrics;

  const md = [
    `# RAG Evaluation Scorecard — ${summary.targetName}`,
    `- **Timestamp:** ${summary.timestamp}`,
    `- **Mode:** ${summary.mode ?? 'default'}`,
    `- **Cases:** ${summary.totalCases} (${summary.answerableCases} answerable, ${summary.denialCases} denial)`,
    '',
    '## Summary Metrics',
    '| Metric | Value |',
    '| :--- | :---: |',
    `| Hit@1 | ${pct(m.hitAt1)} |`,
    `| Recall@K | ${pct(m.recallAtK)} |`,
    `| MRR | ${num(m.mrr)} |`,
    `| NDCG@K | ${num(m.ndcgAtK)} |`,
    `| Leakage Rate | ${pct(m.leakageRate)} (${m.leakCount}) |`,
    `| Errors | ${m.errorCount ?? 0} |`,
    `| Refusal Accuracy | ${pct(m.refusalAccuracy)} |`,
    `| Citation Validity | ${pct(m.citationValidity)} |`,
    `| Faithfulness (Judge) | ${num(m.avgFaithfulness)} |`,
    `| Answer Relevance (Judge) | ${num(m.avgAnswerRelevance)} |`,
    `| Correctness (Judge) | ${num(m.avgCorrectness)} |`,
    `| Latency P50 / P95 | ${m.latencyP50Ms} ms / ${m.latencyP95Ms} ms |`,
    '',
  ];

  if (comparison) {
    md.push(`## CI Gate: ${comparison.passed ? 'PASSED' : 'FAILED'}`);
    if (comparison.failures.length > 0) {
      for (const f of comparison.failures) md.push(`- **FAIL:** ${f}`);
    }
    md.push('');
  }

  md.push('## Per-Case Results');
  md.push('| ID | Category | Behavior | Recall@K | MRR | Leaked | Refusal OK | Faithfulness | Latency |');
  md.push('| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const c of cases) {
    md.push(
      `| ${c.id} | ${c.category} | ${c.expectedBehavior} | ${pct(c.recallAtK)} | ${num(c.reciprocalRank)} | ${c.leaked ? 'YES' : 'no'} | ${c.refusalCorrect ? 'yes' : 'NO'} | ${num(c.faithfulness, 2)} | ${c.latencyMs}ms |`
    );
  }

  return md.join('\n');
}

export function writeReportArtifacts(
  outDir: string,
  report: EvalReport,
  comparison?: ComparisonResult
): { jsonPath: string; mdPath: string } {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'report.json');
  const mdPath = path.join(outDir, 'scorecard.md');
  fs.writeFileSync(jsonPath, JSON.stringify({ ...report, comparison }, null, 2), 'utf8');
  fs.writeFileSync(mdPath, formatMarkdownReport(report, comparison), 'utf8');
  return { jsonPath, mdPath };
}
