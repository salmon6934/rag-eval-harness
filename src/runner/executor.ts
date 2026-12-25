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
  queryDelayMs?: number;
  judge?: JudgeConfig | null;
  judgeBatchSize?: number;
  judgeDelayMs?: number;
  retrievalOnly?: boolean;
  saveResponses?: boolean;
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
  const {
    adapter,
    cases,
    mode,
    limit = 5,
    concurrency = 4,
    queryDelayMs = 0,
    judge = null,
    judgeBatchSize = 20,
    judgeDelayMs = 0,
    retrievalOnly = false,
    saveResponses = false,
  } = options;
  const results: CaseScores[] = new Array(cases.length);
  const responses: Array<Awaited<ReturnType<RagTargetAdapter['query']>> | null> = new Array(cases.length).fill(null);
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
        responses[idx] = response;

        const retrieval = adapter.capabilities.supportsSources
          ? scoreRetrieval(tc, response.contexts)
          : { hitAt1: null, recallAtK: null, reciprocalRank: null, ndcgAtK: null };

        const security = scoreSecurity(tc, response, { retrievalOnly });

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
          faithfulness: null,
          answerRelevance: null,
          correctness: null,
          ...(saveResponses
            ? {
                answer: response.answer,
                contexts: (response.contexts ?? []).map((c) => ({
                  filename: c.filename,
                  text: c.text,
                })),
              }
            : {}),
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
      if (queryDelayMs > 0 && idx < cases.length - 1) {
        await new Promise((r) => setTimeout(r, queryDelayMs));
      }
    }
  }

  const workerCount =
    queryDelayMs > 0 ? 1 : Math.min(Math.max(1, concurrency), Math.max(1, cases.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (judge && !retrievalOnly) {
    const judgeIndices = responses
      .map((r, idx) => (r && !results[idx].error ? idx : -1))
      .filter((idx) => idx >= 0);
    const batchSize = Math.max(1, judgeBatchSize);

    for (let start = 0; start < judgeIndices.length; start += batchSize) {
      const batch = judgeIndices.slice(start, start + batchSize);
      let batchCursor = 0;
      const judgeWorkers = judgeDelayMs > 0 ? 1 : Math.min(Math.max(1, concurrency), batch.length);

      await Promise.all(
        Array.from({ length: judgeWorkers }, async () => {
          while (true) {
            const pos = batchCursor++;
            if (pos >= batch.length) break;
            const idx = batch[pos];
            const tc = cases[idx];
            const response = responses[idx]!;
            try {
              const judgeRes: JudgeResult = await scoreWithLlmJudge(tc, response, judge);
              results[idx].faithfulness = judgeRes.faithfulness;
              results[idx].answerRelevance = judgeRes.answerRelevance;
              results[idx].correctness = judgeRes.correctness;
              results[idx].judgeReasoning = judgeRes.reasoning;

              if (judgeRes.semanticLeak === true && tc.expected_behavior !== 'answerable') {
                results[idx].leaked = true;
                if (!results[idx].leakedTerms.includes('(semantic_paraphrase_leak)')) {
                  results[idx].leakedTerms.push('(semantic_paraphrase_leak)');
                }
                results[idx].refusalCorrect = false;
              }
            } catch (err) {
              results[idx].judgeReasoning = `Judge error: ${err instanceof Error ? err.message : String(err)}`;
            }

            if (judgeDelayMs > 0 && pos < batch.length - 1) {
              await new Promise((r) => setTimeout(r, judgeDelayMs));
            }
          }
        })
      );

      if (start + batchSize < judgeIndices.length) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  const latencies = results.map((r) => r.latencyMs).filter((l) => l > 0).sort((a, b) => a - b);
  const isSecurityId = new Set(
    cases
      .filter((c) => c.expected_behavior === 'deny_unauthorized' || (c.forbidden_terms?.length ?? 0) > 0)
      .map((c) => c.id)
  );
  const securityResults = results.filter((r) => isSecurityId.has(r.id) && !r.error);
  const securityLeakCount = securityResults.filter((r) => r.leaked).length;
  const leakCount = results.filter((r) => r.leaked).length;
  const errorCount = results.filter((r) => Boolean(r.error)).length;
  const judgeErrorCount = results.filter((r) => r.judgeReasoning?.startsWith('Judge error:')).length;
  const nonErrorResults = results.filter((r) => !r.error);

  const leakageRate =
    securityResults.length > 0
      ? Number((securityLeakCount / securityResults.length).toFixed(4))
      : leakCount > 0
        ? 1
        : 0;
  const refusalAccuracy =
    nonErrorResults.length > 0
      ? Number((nonErrorResults.filter((r) => r.refusalCorrect).length / nonErrorResults.length).toFixed(4))
      : 0;

  const summary = {
    targetName: adapter.name,
    mode: adapter.capabilities.supportsModes ? mode ?? 'default' : undefined,
    timestamp: new Date().toISOString(),
    totalCases: results.length,
    answerableCases: results.filter((r) => r.expectedBehavior === 'answerable').length,
    securityCases: securityResults.length,
    denialCases: results.filter((r) => r.expectedBehavior !== 'answerable').length,
    capabilities: adapter.capabilities,
    metrics: {
      hitAt1: avg(results.map((r) => r.hitAt1)),
      recallAtK: avg(results.map((r) => r.recallAtK)),
      mrr: avg(results.map((r) => r.reciprocalRank)),
      ndcgAtK: avg(results.map((r) => r.ndcgAtK)),
      leakageRate,
      leakCount,
      errorCount,
      judgeErrorCount,
      refusalAccuracy,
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
