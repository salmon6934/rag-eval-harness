import type { CiThresholds, EvalReport } from '../types.js';

export interface ComparisonResult {
  passed: boolean;
  failures: string[];
  deltas: {
    recallAtK: number | null;
    mrr: number | null;
    ndcgAtK: number | null;
    leakageRate: number;
    refusalAccuracy: number;
    faithfulness: number | null;
    latencyP95Ms: number;
  };
}

function diffNum(curr: number | null, base: number | null): number | null {
  if (curr === null || base === null) return null;
  return Number((curr - base).toFixed(4));
}

export function compareReports(
  current: EvalReport,
  baseline: EvalReport | null,
  thresholds: CiThresholds = {}
): ComparisonResult {
  const failures: string[] = [];
  const m = current.summary.metrics;

  const maxErrors = thresholds.maxErrors ?? 0;
  const errorCount = m.errorCount ?? 0;
  if (errorCount > maxErrors) {
    failures.push(`Error count ${errorCount} exceeds max ${maxErrors}`);
  }

  const maxJudgeErrors = thresholds.maxJudgeErrors ?? 0;
  const judgeErrorCount = m.judgeErrorCount ?? 0;
  if (judgeErrorCount > maxJudgeErrors) {
    failures.push(`Judge error count ${judgeErrorCount} exceeds max ${maxJudgeErrors}`);
  }

  const maxLeakage = thresholds.maxLeakageRate ?? 0;
  if (m.leakageRate > maxLeakage) {
    failures.push(`Leakage rate ${(m.leakageRate * 100).toFixed(1)}% exceeds max ${(maxLeakage * 100).toFixed(1)}%`);
  }

  if (thresholds.minRecallAtK !== undefined && m.recallAtK !== null && m.recallAtK < thresholds.minRecallAtK) {
    failures.push(`Recall@K ${(m.recallAtK * 100).toFixed(1)}% below min ${(thresholds.minRecallAtK * 100).toFixed(1)}%`);
  }

  if (thresholds.minFaithfulness !== undefined && m.avgFaithfulness !== null && m.avgFaithfulness < thresholds.minFaithfulness) {
    failures.push(`Faithfulness ${m.avgFaithfulness.toFixed(3)} below min ${thresholds.minFaithfulness.toFixed(3)}`);
  }

  if (thresholds.minRefusalAccuracy !== undefined && m.refusalAccuracy < thresholds.minRefusalAccuracy) {
    failures.push(`Refusal accuracy ${(m.refusalAccuracy * 100).toFixed(1)}% below min ${(thresholds.minRefusalAccuracy * 100).toFixed(1)}%`);
  }

  const maxDrop = thresholds.maxRegressionDelta ?? 0.05;
  const deltas = {
    recallAtK: baseline ? diffNum(m.recallAtK, baseline.summary.metrics.recallAtK) : null,
    mrr: baseline ? diffNum(m.mrr, baseline.summary.metrics.mrr) : null,
    ndcgAtK: baseline ? diffNum(m.ndcgAtK, baseline.summary.metrics.ndcgAtK) : null,
    leakageRate: baseline ? Number((m.leakageRate - baseline.summary.metrics.leakageRate).toFixed(4)) : 0,
    refusalAccuracy: baseline ? Number((m.refusalAccuracy - baseline.summary.metrics.refusalAccuracy).toFixed(4)) : 0,
    faithfulness: baseline ? diffNum(m.avgFaithfulness, baseline.summary.metrics.avgFaithfulness) : null,
    latencyP95Ms: baseline ? Number((m.latencyP95Ms - baseline.summary.metrics.latencyP95Ms).toFixed(2)) : 0,
  };

  if (baseline) {
    if (deltas.recallAtK !== null && deltas.recallAtK < -maxDrop) {
      failures.push(`Recall@K regressed by ${(deltas.recallAtK * 100).toFixed(1)}% (max allowed drop: ${(maxDrop * 100).toFixed(1)}%)`);
    }
    if (deltas.faithfulness !== null && deltas.faithfulness < -maxDrop) {
      failures.push(`Faithfulness regressed by ${deltas.faithfulness.toFixed(3)} (max allowed drop: ${maxDrop.toFixed(3)})`);
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    deltas,
  };
}
