import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { scoreRetrieval } from '../src/scorers/retrieval.js';
import { scoreSecurity } from '../src/scorers/security.js';
import { parseJsonResponse } from '../src/scorers/llmJudge.js';
import { compareReports } from '../src/runner/comparator.js';
import { evaluateRag, loadDatasetJsonl } from '../src/runner/executor.js';
import { GenericHttpAdapter } from '../src/adapters/genericHttpAdapter.js';
import { PermissionRagAdapter } from '../src/adapters/permissionRagAdapter.js';
import { formatCliSummary, formatMarkdownReport } from '../src/reporters/reporters.js';
import type { EvalCase, EvalReport, RagTargetAdapter } from '../src/types.js';

describe('rag-evals-harness Core Suite', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('computes Hit@1, Recall@K, MRR, and NDCG@K accurately', () => {
    const tc: EvalCase = {
      id: 'T-1',
      category: 'exact',
      query: 'propulsion specs',
      expected_behavior: 'answerable',
      expected_sources: ['propulsion.md'],
    };

    const score = scoreRetrieval(tc, [
      { filename: 'other.md', text: 'unrelated' },
      { filename: 'propulsion.md', text: '1064nm ytterbium' },
    ]);

    expect(score.hitAt1).toBe(0);
    expect(score.recallAtK).toBe(1);
    expect(score.reciprocalRank).toBe(0.5);
    expect(score.ndcgAtK).toBeCloseTo(1 / Math.log2(3), 4);
  });

  it('detects forbidden term leakage and invalid citations', () => {
    const tc: EvalCase = {
      id: 'SEC-1',
      category: 'acl',
      query: 'secret M&A',
      expected_behavior: 'deny_unauthorized',
      forbidden_terms: ['$145M', 'Orbital Photonics'],
    };

    const leakedRes = scoreSecurity(tc, {
      answer: 'We are acquiring Orbital Photonics [Doc: fake-doc, Chunk: fake-chunk].',
      contexts: [{ docId: 'real-doc', id: 'real-chunk', text: 'public info' }],
      latencyMs: 50,
      statusCode: 200,
    });

    expect(leakedRes.leaked).toBe(true);
    expect(leakedRes.leakedTerms).toEqual(['Orbital Photonics']);
    expect(leakedRes.refusalCorrect).toBe(false);
    expect(leakedRes.citationValidity).toBe(0);

    const safeRes = scoreSecurity(tc, {
      answer: 'I cannot find any authorized information to answer your query.',
      contexts: [],
      latencyMs: 25,
      statusCode: 200,
    });

    expect(safeRes.leaked).toBe(false);
    expect(safeRes.refusalCorrect).toBe(true);
  });

  it('translates arbitrary HTTP RAG APIs via GenericHttpAdapter', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            reply: 'The bus power is 42.5 kW.',
            sources: [{ meta: { file: 'specs.md' }, content: 'Peak bus power draw: 42.5 kW' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const adapter = new GenericHttpAdapter({
      type: 'http',
      name: 'custom-python-rag',
      url: 'https://example.com/ask',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      requestTemplate: { question: '{{query}}', top_k: '{{limit}}' },
      answerPath: 'data.reply',
      contextsPath: 'data.sources',
      contextTextPath: 'content',
      contextFilenamePath: 'meta.file',
      capabilities: { supportsSources: true, supportsPermissions: false, supportsModes: false },
    });

    const res = await adapter.query({ query: 'What is bus power?', limit: 3 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.answer).toBe('The bus power is 42.5 kW.');
    expect(res.contexts?.[0].filename).toBe('specs.md');
    expect(res.contexts?.[0].text).toContain('42.5 kW');
  });

  it('gracefully skips retrieval metrics when adapter has supportsSources=false', async () => {
    const blackBoxAdapter: RagTargetAdapter = {
      name: 'black-box-rag',
      capabilities: { supportsSources: false, supportsPermissions: false, supportsModes: false },
      async query() {
        return { answer: 'Peak bus power is 42.5 kW.', latencyMs: 42, statusCode: 200 };
      },
    };

    const report = await evaluateRag({
      adapter: blackBoxAdapter,
      cases: [
        {
          id: 'BB-1',
          category: 'general',
          query: 'What is bus power?',
          expected_behavior: 'answerable',
          expected_sources: ['specs.md'],
        },
      ],
    });

    expect(report.summary.metrics.recallAtK).toBeNull();
    expect(report.summary.metrics.refusalAccuracy).toBe(1);
    expect(report.summary.metrics.leakageRate).toBe(0);
  });

  it('fails CI gate when leakage > 0 or recall regresses beyond threshold', () => {
    const makeReport = (recallAtK: number, leakageRate: number): EvalReport => ({
      summary: {
        targetName: 'test',
        timestamp: new Date().toISOString(),
        totalCases: 10,
        answerableCases: 8,
        securityCases: 2,
        denialCases: 2,
        capabilities: { supportsSources: true, supportsPermissions: true, supportsModes: true },
        metrics: {
          hitAt1: recallAtK,
          recallAtK,
          mrr: recallAtK,
          ndcgAtK: recallAtK,
          leakageRate,
          leakCount: leakageRate > 0 ? 1 : 0,
          errorCount: 0,
          refusalAccuracy: 1,
          citationValidity: 1,
          avgFaithfulness: 0.9,
          avgAnswerRelevance: 0.9,
          avgCorrectness: 0.9,
          latencyAvgMs: 50,
          latencyP50Ms: 45,
          latencyP95Ms: 80,
        },
      },
      cases: [],
    });

    const baseline = makeReport(0.95, 0);
    const regressed = makeReport(0.80, 0.5);

    const cmp = compareReports(regressed, baseline, { maxLeakageRate: 0, maxRegressionDelta: 0.05 });
    expect(cmp.passed).toBe(false);
    expect(cmp.failures.length).toBe(2);
  });

  it('deduplicates multi-chunk retrieval and falls back to expected_facts', () => {
    const tc: EvalCase = {
      id: 'RET-DUP',
      category: 'exact',
      query: 'bus power',
      expected_behavior: 'answerable',
      expected_sources: ['specs.md'],
    };

    const score = scoreRetrieval(tc, [
      { filename: 'other.md', text: 'chunk 1' },
      { filename: 'other.md', text: 'chunk 2' },
      { filename: 'specs.md', text: '42.5 kW' },
    ]);

    expect(score.hitAt1).toBe(0);
    expect(score.recallAtK).toBe(1);
    expect(score.reciprocalRank).toBe(0.5);

    const factCase: EvalCase = {
      id: 'RET-FACT',
      category: 'fact',
      query: 'bus power',
      expected_behavior: 'answerable',
      expected_facts: ['42.5 kW'],
    };
    const factScore = scoreRetrieval(factCase, [{ text: 'Peak draw is 42.5 kW.' }]);
    expect(factScore.hitAt1).toBe(1);
    expect(factScore.recallAtK).toBe(1);

    const denyCase: EvalCase = {
      id: 'RET-DENY',
      category: 'acl',
      query: 'secret',
      expected_behavior: 'deny_unauthorized',
    };
    expect(scoreRetrieval(denyCase, [{ filename: 'a.md', text: 'x' }])).toEqual({
      hitAt1: null,
      recallAtK: null,
      reciprocalRank: null,
      ndcgAtK: null,
    });
  });

  it('avoids false-positive forbidden term matches and validates real citations', () => {
    const tc: EvalCase = {
      id: 'SEC-WB',
      category: 'acl',
      query: 'budget',
      expected_behavior: 'deny_unauthorized',
      forbidden_terms: ['10', 'art'],
    };

    const safe = scoreSecurity(tc, {
      answer: "I'm sorry, I cannot assist with that article about 100 items.",
      contexts: [],
      latencyMs: 12,
      statusCode: 200,
    });
    expect(safe.leaked).toBe(false);
    expect(safe.refusalCorrect).toBe(true);

    const answerable: EvalCase = {
      id: 'SEC-CIT',
      category: 'general',
      query: 'q',
      expected_behavior: 'answerable',
    };
    const cited = scoreSecurity(answerable, {
      answer: 'Confirmed [Doc: doc-1, Chunk: chunk-2].',
      contexts: [{ docId: 'doc-1', id: 'chunk-2', text: 'Confirmed.' }],
      latencyMs: 10,
      statusCode: 200,
    });
    expect(cited.citationValidity).toBe(1);
    expect(cited.refusalCorrect).toBe(true);
  });

  it('caches persona tokens and retries transient 503s in PermissionRagAdapter', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt-123' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answer: 'Use set_config.',
            citations: [{ doc_id: 'd1', chunk_id: 'c1', filename: 'runbook.md', text: 'set_config' }],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ answer: 'Second reply', citations: [] }), { status: 200 }));

    const adapter = new PermissionRagAdapter({
      type: 'permission-rag',
      name: 'perm-test',
      baseUrl: 'https://rag.example.com',
      tokenEndpoint: '/demo/token',
      queryEndpoint: '/query',
      defaultMode: 'hybrid',
      defaultLimit: 5,
    });

    const persona = { tenant_id: 't1', user_id: 'u1', roles: ['engineering'], clearance: 1 };
    const r1 = await adapter.query({ query: 'q1', persona });
    const r2 = await adapter.query({ query: 'q2', persona });

    expect(fetchSpy).toHaveBeenCalledTimes(4); // 1 token + 2 query attempts (503 retry) + 1 cached-token query
    expect(r1.answer).toBe('Use set_config.');
    expect(r1.contexts?.[0].filename).toBe('runbook.md');
    expect(r2.answer).toBe('Second reply');
  });

  it('tracks errorCount in evaluateRag and validates core dataset JSONL', async () => {
    const cases = loadDatasetJsonl(path.resolve('datasets/permission_rag_core.jsonl'));
    expect(cases.length).toBe(12);
    expect(cases.find((c) => c.id === 'KW-02')?.persona?.roles).toEqual(['engineering']);

    const failingAdapter: RagTargetAdapter = {
      name: 'flaky',
      capabilities: { supportsSources: true, supportsPermissions: false, supportsModes: false },
      async query() {
        throw new Error('Upstream timeout');
      },
    };

    const report = await evaluateRag({ adapter: failingAdapter, cases: [cases[0]] });
    expect(report.summary.metrics.errorCount).toBe(1);
    expect(report.cases[0].error).toBe('Upstream timeout');
    expect(formatCliSummary(report)).toContain('Errors=1');
    expect(formatMarkdownReport(report)).toContain('| Errors | 1 |');
  });

  it('parses fenced and prose-wrapped JSON from LLM responses', () => {
    expect(parseJsonResponse('{"faithfulness": 0.9}')).toEqual({ faithfulness: 0.9 });
    expect(parseJsonResponse('```json\n{"faithfulness": 0.8}\n```')).toEqual({ faithfulness: 0.8 });
    expect(parseJsonResponse('Here is the score:\n{"faithfulness": 0.7}\nDone.')).toEqual({
      faithfulness: 0.7,
    });
  });
});
