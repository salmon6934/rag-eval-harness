import type { EvalCase, RetrievedContext } from '../types.js';

export interface RetrievalScore {
  hitAt1: number | null;
  recallAtK: number | null;
  reciprocalRank: number | null;
  ndcgAtK: number | null;
}

function isContextRelevant(ctx: RetrievedContext, evalCase: EvalCase): boolean {
  if (evalCase.expected_sources && evalCase.expected_sources.length > 0) {
    const targets = evalCase.expected_sources.map((s) => s.toLowerCase());
    const name = (ctx.filename ?? '').toLowerCase();
    const docId = (ctx.docId ?? '').toLowerCase();
    if (targets.some((t) => name.includes(t) || docId === t)) {
      return true;
    }
  }

  if (
    (!evalCase.expected_sources || evalCase.expected_sources.length === 0) &&
    evalCase.expected_facts &&
    evalCase.expected_facts.length > 0
  ) {
    const lowerText = ctx.text.toLowerCase();
    return evalCase.expected_facts.some((fact) => lowerText.includes(fact.toLowerCase()));
  }

  return false;
}

export function scoreRetrieval(evalCase: EvalCase, contexts?: RetrievedContext[]): RetrievalScore {
  if (evalCase.expected_behavior !== 'answerable') {
    return { hitAt1: null, recallAtK: null, reciprocalRank: null, ndcgAtK: null };
  }

  const hasGroundTruth =
    (evalCase.expected_sources && evalCase.expected_sources.length > 0) ||
    (evalCase.expected_facts && evalCase.expected_facts.length > 0);

  if (!contexts || !hasGroundTruth) {
    return { hitAt1: null, recallAtK: null, reciprocalRank: null, ndcgAtK: null };
  }

  // Deduplicate by doc/filename so multi-chunk docs don't distort document-level Recall@K / NDCG@K
  const seenKeys = new Set<string>();
  const deduped: RetrievedContext[] = [];
  for (const ctx of contexts) {
    const key = ctx.filename || ctx.docId || ctx.id || ctx.text.slice(0, 64);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      deduped.push(ctx);
    }
  }

  let firstRelevantRank: number | null = null;
  let dcg = 0;
  let relevantCount = 0;

  for (let i = 0; i < deduped.length; i++) {
    if (isContextRelevant(deduped[i], evalCase)) {
      const rank = i + 1;
      if (firstRelevantRank === null) {
        firstRelevantRank = rank;
      }
      dcg += 1 / Math.log2(rank + 1);
      relevantCount++;
    }
  }

  const totalExpected = evalCase.expected_sources?.length || 1;
  let idcg = 0;
  const idealHits = Math.min(totalExpected, Math.max(1, deduped.length));
  for (let i = 0; i < idealHits; i++) {
    idcg += 1 / Math.log2(i + 2);
  }

  const hitAt1 = firstRelevantRank === 1 ? 1 : 0;
  const recallAtK = Math.min(1, relevantCount / totalExpected);
  const reciprocalRank = firstRelevantRank !== null ? 1 / firstRelevantRank : 0;
  const ndcgAtK = idcg > 0 ? Math.min(1, dcg / idcg) : 0;

  return { hitAt1, recallAtK, reciprocalRank, ndcgAtK };
}
