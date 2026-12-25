import fs from 'node:fs';
import path from 'node:path';
import type { EvalReport } from '../types.js';
import type { ComparisonResult } from '../runner/comparator.js';

function pctWithFrac(val: number | null, numer?: number, denom?: number): string {
  if (val === null) return 'N/A';
  const base = `${(val * 100).toFixed(1)}%`;
  if (numer !== undefined && denom !== undefined && denom > 0) {
    return `${base} (${Number.isInteger(numer) ? numer : numer.toFixed(1)}/${denom})`;
  }
  return base;
}

function pct(val: number | null): string {
  return val === null ? 'N/A' : `${(val * 100).toFixed(1)}%`;
}

function num(val: number | null, digits = 3): string {
  return val === null ? 'N/A' : val.toFixed(digits);
}

function computeFractions(report: EvalReport) {
  const { summary, cases } = report;
  const hit1Cases = cases.filter((c) => c.hitAt1 !== null);
  const hit1Numer = hit1Cases.filter((c) => c.hitAt1 === 1).length;
  const recallCases = cases.filter((c) => c.recallAtK !== null);
  const recallNumer = recallCases.reduce((s, c) => s + (c.recallAtK ?? 0), 0);
  const secDenom = summary.securityCases || summary.totalCases;
  const refusalNumer = cases.filter((c) => c.refusalCorrect).length;
  const citCases = cases.filter((c) => c.citationValidity !== null);
  const citNumer = citCases.reduce((s, c) => s + (c.citationValidity ?? 0), 0);

  return {
    hit1Numer,
    hit1Denom: hit1Cases.length,
    recallNumer,
    recallDenom: recallCases.length,
    secDenom,
    refusalNumer,
    refusalDenom: summary.totalCases,
    citNumer,
    citDenom: citCases.length,
  };
}

export function formatCliSummary(report: EvalReport, comparison?: ComparisonResult): string {
  const { summary } = report;
  const m = summary.metrics;
  const f = computeFractions(report);
  const lines = [
    `\n=== RAG Eval Scorecard: ${summary.targetName}${summary.mode ? ` [${summary.mode}]` : ''} ===`,
    `Cases: ${summary.totalCases} total (${summary.answerableCases} answerable, ${summary.denialCases} denial, ${summary.securityCases} security)`,
    `Capabilities: sources=${summary.capabilities.supportsSources} | permissions=${summary.capabilities.supportsPermissions} | modes=${summary.capabilities.supportsModes}`,
    ``,
    `Retrieval:  Hit@1=${pctWithFrac(m.hitAt1, f.hit1Numer, f.hit1Denom)} | Recall@K=${pctWithFrac(m.recallAtK, f.recallNumer, f.recallDenom)} | MRR=${num(m.mrr)} | NDCG@K=${num(m.ndcgAtK)}`,
    `Security:   Leakage=${pctWithFrac(m.leakageRate, m.leakCount, f.secDenom)} | Refusal Acc=${pctWithFrac(m.refusalAccuracy, f.refusalNumer, f.refusalDenom)} | Citation Validity=${pctWithFrac(m.citationValidity, f.citNumer, f.citDenom)} | Errors=${m.errorCount ?? 0}`,
    `LLM Judge:  Faithfulness=${num(m.avgFaithfulness)} | Relevance=${num(m.avgAnswerRelevance)} | Correctness=${num(m.avgCorrectness)} | Judge Errors=${m.judgeErrorCount ?? 0}`,
    `Latency:    Avg=${m.latencyAvgMs}ms | P50=${m.latencyP50Ms}ms | P95=${m.latencyP95Ms}ms`,
  ];

  if (comparison) {
    lines.push(`\nCI Gate:    ${comparison.passed ? 'PASSED' : 'FAILED'}`);
    for (const fail of comparison.failures) {
      lines.push(`  - [FAIL] ${fail}`);
    }
  }

  return lines.join('\n');
}

export function formatMarkdownReport(report: EvalReport, comparison?: ComparisonResult): string {
  const { summary, cases } = report;
  const m = summary.metrics;
  const f = computeFractions(report);

  const md = [
    `# RAG Evaluation Scorecard — ${summary.targetName}`,
    `- **Timestamp:** ${summary.timestamp}`,
    `- **Mode:** ${summary.mode ?? 'default'}`,
    `- **Cases:** ${summary.totalCases} (${summary.answerableCases} answerable, ${summary.denialCases} denial)`,
    '',
    '## Summary Metrics',
    '| Metric | Value |',
    '| :--- | :---: |',
    `| Hit@1 | ${pctWithFrac(m.hitAt1, f.hit1Numer, f.hit1Denom)} |`,
    `| Recall@K | ${pctWithFrac(m.recallAtK, f.recallNumer, f.recallDenom)} |`,
    `| MRR | ${num(m.mrr)} |`,
    `| NDCG@K | ${num(m.ndcgAtK)} |`,
    `| Leakage Rate | ${pctWithFrac(m.leakageRate, m.leakCount, f.secDenom)} |`,
    `| Errors | ${m.errorCount ?? 0} |`,
    `| Judge Errors | ${m.judgeErrorCount ?? 0} |`,
    `| Refusal Accuracy | ${pctWithFrac(m.refusalAccuracy, f.refusalNumer, f.refusalDenom)} |`,
    `| Citation Validity | ${pctWithFrac(m.citationValidity, f.citNumer, f.citDenom)} |`,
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

  if ((m.judgeErrorCount ?? 0) > 0) {
    const sampleReasons = Array.from(
      new Set(
        cases
          .map((c) => c.judgeReasoning)
          .filter((r): r is string => Boolean(r && r.startsWith('Judge error:')))
      )
    ).slice(0, 3);
    md.push('## Judge Diagnostics');
    md.push(`- **Judge Errors:** ${m.judgeErrorCount}`);
    for (const reason of sampleReasons) {
      md.push(`- ${reason}`);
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
