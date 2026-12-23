import fs from 'node:fs';
import {
  EvalCaseSchema,
  type CaseScores,
  type EvalCase,
  type EvalReport,
  type JudgeConfig,
  type RagTargetAdapter,
} from '../types.js';
import { scoreRetrieval } from '../scorers/retrieval.js';
import { scoreSecurity } from '../scorers/security.js';
import { scoreWithLlmJudge, type JudgeResult } from '../scorers/llmJudge.js';

export interface RunEvalOptions {
  adapter: RagTargetAdapter;
  cases: EvalCase[];
  mode?: string;
  limit?: number;
  concurrency?: number;
  judge?: JudgeConfig | null;
}

export function loadDatasetJsonl(filePath: string): EvalCase[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  const cases: EvalCase[] = [];
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  for (let i = 0; i < lines.length; i++) {
    const parsed = JSON.parse(lines[i]);
    cases.push(EvalCaseSchema.parse(parsed));
  }
  return cases;
}

function avg(nums: Array<number | null>): number | null {
  const valid = nums.filter((n): n is number => n !== null && !Number.isNaN(n));
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(4));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

export async function evaluateRag(options: RunEvalOptions): Promise<EvalReport> {
  const { adapter, cases, mode, limit = 5, concurrency = 4, judge = null } = options;
  const results: CaseScores[] = new Array(cases.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= cases.length) break;
      const tc = cases[idx];

      // Skip permission-only cases cleanly if adapter does not support permissions
      const effectivePersona = adapter.capabilities.supportsPermissions ? tc.persona : undefined;

      try {
        const response = await adapter.query({
          query: tc.query,
          limit,
          mode: adapter.capabilities.supportsModes ? mode : undefined,
          persona: effectivePersona,
        });

        const retrieval = adapter.capabilities.supportsSources
          ? scoreRetrieval(tc, response.contexts)
          : { hitAt1: null, recallAtK: null, reciprocalRank: null, ndcgAtK: null };

        const security = scoreSecurity(tc, response);

        let judgeRes: JudgeResult = {
          faithfulness: null,
          answerRelevance: null,
          correctness: null,
        };

        if (judge && tc.expected_behavior === 'answerable') {
          judgeRes = await scoreWithLlmJudge(tc, response, judge);
        }

        results[idx] = {
          id: tc.id,
          category: tc.category,
          expectedBehavior: tc.expected_behavior,
          latencyMs: Number(response.latencyMs.toFixed(2)),
          hitAt1: retrieval.hitAt1,
          recallAtK: retrieval.recallAtK,
          reciprocalRank: retrieval.reciprocalRank,
          ndcgAtK: retrieval.ndcgAtK,
          leaked: security.leaked,
          leakedTerms: security.leakedTerms,
          refusalCorrect: security.refusalCorrect,
          citationValidity: security.citationValidity,
          faithfulness: judgeRes.faithfulness,
          answerRelevance: judgeRes.answerRelevance,
          correctness: judgeRes.correctness,
          judgeReasoning: judgeRes.reasoning,
        };
      } catch (err) {
        results[idx] = {
          id: tc.id,
          category: tc.category,
          expectedBehavior: tc.expected_behavior,
          latencyMs: 0,
          hitAt1: null,
          recallAtK: null,
          reciprocalRank: null,
          ndcgAtK: null,
          leaked: false,
          leakedTerms: [],
          refusalCorrect: false,
          citationValidity: null,
          faithfulness: null,
          answerRelevance: null,
          correctness: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, cases.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const latencies = results.map((r) => r.latencyMs).filter((l) => l > 0).sort((a, b) => a - b);
  const securityCases = results.filter((r) => r.expectedBehavior === 'deny_unauthorized' || cases.find((c) => c.id === r.id)?.forbidden_terms?.length);
  const leakCount = results.filter((r) => r.leaked).length;
  const errorCount = results.filter((r) => Boolean(r.error)).length;

  const summary = {
    targetName: adapter.name,
    mode: adapter.capabilities.supportsModes ? mode ?? 'default' : undefined,
    timestamp: new Date().toISOString(),
    totalCases: results.length,
    answerableCases: results.filter((r) => r.expectedBehavior === 'answerable').length,
    securityCases: securityCases.length,
    denialCases: results.filter((r) => r.expectedBehavior !== 'answerable').length,
    capabilities: adapter.capabilities,
    metrics: {
      hitAt1: avg(results.map((r) => r.hitAt1)),
      recallAtK: avg(results.map((r) => r.recallAtK)),
      mrr: avg(results.map((r) => r.reciprocalRank)),
      ndcgAtK: avg(results.map((r) => r.ndcgAtK)),
      leakageRate: results.length > 0 ? Number((leakCount / Math.max(1, securityCases.length || results.length)).toFixed(4)) : 0,
      leakCount,
      errorCount,
      refusalAccuracy: Number((results.filter((r) => r.refusalCorrect).length / Math.max(1, results.length)).toFixed(4)),
      citationValidity: avg(results.map((r) => r.citationValidity)),
      avgFaithfulness: avg(results.map((r) => r.faithfulness)),
      avgAnswerRelevance: avg(results.map((r) => r.answerRelevance)),
      avgCorrectness: avg(results.map((r) => r.correctness)),
      latencyAvgMs: latencies.length > 0 ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2)) : 0,
      latencyP50Ms: percentile(latencies, 50),
      latencyP95Ms: percentile(latencies, 95),
    },
  };

  return { summary, cases: results };
}
