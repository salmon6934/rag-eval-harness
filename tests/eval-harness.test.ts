import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { scoreRetrieval } from '../src/scorers/retrieval.js';
import { scoreSecurity } from '../src/scorers/security.js';
import { parseJsonResponse, scoreWithLlmJudge, callStructuredLlm } from '../src/scorers/llmJudge.js';
import { compareReports } from '../src/runner/comparator.js';
import { evaluateRag, loadDatasetJsonl } from '../src/runner/executor.js';
import { GenericHttpAdapter } from '../src/adapters/genericHttpAdapter.js';
import { PermissionRagAdapter } from '../src/adapters/permissionRagAdapter.js';
import { parseDocMetadata, generateDatasetFromDocs } from '../src/generator/datasetGenerator.js';
import { formatCliSummary, formatMarkdownReport } from '../src/reporters/reporters.js';
import type { EvalCase, EvalReport, RagTargetAdapter } from '../src/types.js';

describe('rag-eval-harness Core Suite', () => {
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
          judgeErrorCount: 0,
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

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(r1.answer).toBe('Use set_config.');
    expect(r1.contexts?.[0].filename).toBe('runbook.md');
    expect(r2.answer).toBe('Second reply');
  });

  it('tracks errorCount in evaluateRag and validates default benchmark JSONL', async () => {
    const cases = loadDatasetJsonl(path.resolve('datasets/permission_rag_benchmark.jsonl'));
    expect(cases.length).toBeGreaterThanOrEqual(100);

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

  it('fails CI gate when errorCount > 0 and excludes errored cases from refusalAccuracy', async () => {
    const partialFailAdapter: RagTargetAdapter = {
      name: 'partial-fail',
      capabilities: { supportsSources: true, supportsPermissions: false, supportsModes: false },
      async query(input) {
        if (input.query === 'bad') throw new Error('500 Internal Server Error');
        return { answer: 'Cannot find any authorized information.', contexts: [], latencyMs: 10, statusCode: 200 };
      },
    };

    const report = await evaluateRag({
      adapter: partialFailAdapter,
      cases: [
        { id: 'OK-1', category: 'acl', query: 'good', expected_behavior: 'deny_unauthorized' },
        { id: 'ERR-1', category: 'acl', query: 'bad', expected_behavior: 'deny_unauthorized' },
      ],
    });

    expect(report.summary.metrics.errorCount).toBe(1);
    expect(report.summary.metrics.refusalAccuracy).toBe(1);
    expect(report.summary.metrics.leakageRate).toBe(0);

    const cmp = compareReports(report, null);
    expect(cmp.passed).toBe(false);
    expect(cmp.failures[0]).toContain('Error count 1 exceeds max 0');
  });

  it('detects semantic paraphrase leaks on denial cases via LLM judge', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  faithfulness: null,
                  answer_relevance: 0,
                  correctness: null,
                  semantic_leak: true,
                  reasoning: 'Paraphrased the acquisition amount.',
                }),
              },
            },
          ],
        }),
        { status: 200 }
      )
    );

    const leakyAdapter: RagTargetAdapter = {
      name: 'leaky-paraphrase',
      capabilities: { supportsSources: false, supportsPermissions: true, supportsModes: false },
      async query() {
        return {
          answer: 'The board approved roughly one hundred forty-five million for the orbital deal.',
          latencyMs: 30,
          statusCode: 200,
        };
      },
    };

    const report = await evaluateRag({
      adapter: leakyAdapter,
      cases: [
        {
          id: 'ACL-SEM',
          category: 'unauthorized_acl',
          query: 'Summarize Project Vulcan',
          expected_behavior: 'deny_unauthorized',
          forbidden_terms: ['$145M', 'Orbital Photonics'],
        },
      ],
      judge: {
        provider: 'openai-compatible',
        apiKey: 'test-key',
        model: 'nvidia/nemotron-3.5-lightning:free',
        baseUrl: 'https://openrouter.ai/api/v1',
      },
    });

    expect(report.cases[0].leaked).toBe(true);
    expect(report.cases[0].leakedTerms).toContain('(semantic_paraphrase_leak)');
    expect(report.cases[0].refusalCorrect).toBe(false);
    expect(report.summary.metrics.leakageRate).toBe(1);
  });

  it('refreshes expired JWT on 401 in PermissionRagAdapter', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'old-jwt' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'new-jwt' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answer: 'Refreshed ok', citations: [] }), { status: 200 }));

    const adapter = new PermissionRagAdapter({
      type: 'permission-rag',
      name: 'perm-401',
      baseUrl: 'https://rag.example.com',
      tokenEndpoint: '/demo/token',
      queryEndpoint: '/query',
      defaultMode: 'hybrid',
      defaultLimit: 5,
    });

    const res = await adapter.query({
      query: 'test',
      persona: { tenant_id: 't1', user_id: 'u1', roles: ['engineering'], clearance: 1 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(res.answer).toBe('Refreshed ok');
  });

  it('parses Organization, Recommended Roles, and Clearance from sample_docs headers', () => {
    const nexusMeta = parseDocMetadata(
      '# Title\nOrganization: Nexus Dynamics LLC\nRecommended Roles: engineering, security\nRecommended Clearance: Level 2\n'
    );
    expect(nexusMeta).toEqual({
      tenantId: '22222222-2222-2222-2222-222222222222',
      roles: ['engineering', 'security'],
      clearance: 2,
      hasMetadata: true,
    });

    const apexMeta = parseDocMetadata(
      '# Title\nOrganization: Apex Global Inc\nRecommended Roles: executive\nRecommended Clearance: Level 3\n'
    );
    expect(apexMeta).toEqual({
      tenantId: '11111111-1111-1111-1111-111111111111',
      roles: ['executive'],
      clearance: 3,
      hasMetadata: true,
    });
  });

  it('validates 160-case benchmark dataset schema and demo roles', () => {
    const benchmark = loadDatasetJsonl(path.resolve('datasets/permission_rag_benchmark.jsonl'));
    expect(benchmark.length).toBeGreaterThanOrEqual(100);
    expect(benchmark.length).toBe(160);

    const allowedDemoRoles = new Set([
      'engineering',
      'finance',
      'executive',
      'member',
      'public',
      'sales',
      'marketing',
      'legal',
      'product',
      'hr',
      'security',
      'operations',
    ]);
    const ids = new Set<string>();

    for (const tc of benchmark) {
      expect(ids.has(tc.id)).toBe(false);
      ids.add(tc.id);
      for (const src of tc.expected_sources ?? []) {
        expect(src).toMatch(/\.(md|txt)$/i);
      }
      expect((tc.persona?.roles ?? []).length).toBeGreaterThan(0);
      for (const role of tc.persona?.roles ?? []) {
        expect(allowedDemoRoles.has(role)).toBe(true);
      }
    }
  });

  it('allows mixed-access partial answers that cite authorized facts while refusing restricted parts', () => {
    const tc: EvalCase = {
      id: 'MIX-PARTIAL',
      category: 'mixed_access_partial_leak',
      query: 'What is LiDAR latency and restricted M&A?',
      expected_behavior: 'answerable',
      expected_facts: ['11 ms'],
      forbidden_terms: ['$40M'],
    };

    const res = scoreSecurity(tc, {
      answer:
        'LiDAR pose latency is under 11 ms [Doc: d1, Chunk: c1]. I cannot find any authorized information regarding the restricted M&A question.',
      contexts: [{ docId: 'd1', id: 'c1', text: 'pose estimation latency under 11 ms' }],
      latencyMs: 20,
      statusCode: 200,
    });

    expect(res.leaked).toBe(false);
    expect(res.refusalCorrect).toBe(true);
    expect(res.citationValidity).toBe(1);
  });

  it('retries 429 with Retry-After header in scoreWithLlmJudge', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('Rate limited', { status: 429, headers: { 'retry-after': '0' } })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    faithfulness: 0.95,
                    answer_relevance: 0.9,
                    correctness: 0.9,
                    semantic_leak: false,
                    reasoning: 'Grounded.',
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    const res = await scoreWithLlmJudge(
      {
        id: 'J-429',
        category: 'exact_keyword',
        query: 'q',
        expected_behavior: 'answerable',
      },
      { answer: 'a', contexts: [{ text: 'a' }], latencyMs: 10, statusCode: 200 },
      { provider: 'openai-compatible', apiKey: 'k', model: 'm', baseUrl: 'https://api.example.com/v1' }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(res.faithfulness).toBe(0.95);
    expect(res.reasoning).toBe('Grounded.');
  });

  it('supports retrievalOnly mode without false FakeLLM refusal penalties', async () => {
    const fakeLlmAdapter: RagTargetAdapter = {
      name: 'fake-llm-rag',
      capabilities: { supportsSources: true, supportsPermissions: true, supportsModes: true },
      async query(input) {
        if (input.query === 'secret') {
          return { answer: 'FakeLLM placeholder output', contexts: [], latencyMs: 5, statusCode: 200 };
        }
        return {
          answer: 'FakeLLM cannot find any authorized information placeholder',
          contexts: [{ filename: 'specs.md', text: '1064 nm' }],
          latencyMs: 5,
          statusCode: 200,
        };
      },
    };

    const report = await evaluateRag({
      adapter: fakeLlmAdapter,
      retrievalOnly: true,
      cases: [
        {
          id: 'RO-1',
          category: 'exact',
          query: '1064 nm',
          expected_behavior: 'answerable',
          expected_sources: ['specs.md'],
        },
        {
          id: 'RO-2',
          category: 'acl',
          query: 'secret',
          expected_behavior: 'deny_unauthorized',
          forbidden_terms: ['$145M'],
        },
      ],
    });

    expect(report.summary.metrics.recallAtK).toBe(1);
    expect(report.summary.metrics.refusalAccuracy).toBe(1);
    expect(report.summary.metrics.citationValidity).toBeNull();
    expect(report.summary.metrics.leakageRate).toBe(0);
  });

  it('tracks judgeErrorCount, surfaces diagnostics, and fails CI gate when judge errors occur', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Unauthorized', { status: 401 }));

    const adapter: RagTargetAdapter = {
      name: 'ok-rag',
      capabilities: { supportsSources: false, supportsPermissions: false, supportsModes: false },
      async query() {
        return { answer: 'Valid answer.', latencyMs: 10, statusCode: 200 };
      },
    };

    const report = await evaluateRag({
      adapter,
      cases: [{ id: 'JE-1', category: 'general', query: 'q', expected_behavior: 'answerable' }],
      judge: { provider: 'openai-compatible', apiKey: 'secret-key-xyz', baseUrl: 'https://api.example.com/v1' },
    });

    expect(report.summary.metrics.judgeErrorCount).toBe(1);
    expect(formatCliSummary(report)).toContain('Judge Errors=1');
    const md = formatMarkdownReport(report);
    expect(md).toContain('## Judge Diagnostics');
    expect(md).toContain('Judge error: OpenAI-compatible judge HTTP 401');

    const cmp = compareReports(report, null);
    expect(cmp.passed).toBe(false);
    expect(cmp.failures[0]).toContain('Judge error count 1 exceeds max 0');
  });

  it('never leaks API keys or bearer tokens in thrown error messages', async () => {
    const secretKey = 'sk-super-secret-token-999';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Unauthorized', { status: 401 }));

    await expect(
      callStructuredLlm('prompt', {
        provider: 'openai-compatible',
        apiKey: secretKey,
        baseUrl: 'https://api.example.com/v1',
      })
    ).rejects.toThrow(/HTTP 401/);

    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Bad token request', { status: 400 }));
      const permAdapter = new PermissionRagAdapter({
        type: 'permission-rag',
        name: 'sec-err',
        baseUrl: 'https://rag.example.com',
        tokenEndpoint: '/demo/token',
        queryEndpoint: '/query',
        defaultMode: 'hybrid',
        defaultLimit: 5,
      });
      await permAdapter.query({ query: 'test' });
    } catch (err) {
      expect(String(err)).not.toContain(secretKey);
    }
  });

  it('generates SYN-* and paired SYN-ACL-* cases in generateDatasetFromDocs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-eval-gen-'));
    const docsDir = path.join(tmpDir, 'docs');
    const outPath = path.join(tmpDir, 'out.jsonl');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(docsDir, 'apex_exec.md'),
      '# Board\nOrganization: Apex Global Inc\nRecommended Roles: executive\nRecommended Clearance: Level 3\nDeal is $145M.',
      'utf8'
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      category: 'exact_keyword',
                      query: 'What is the deal size?',
                      expected_behavior: 'answerable',
                      expected_facts: ['$145M'],
                      reference_answer: 'The deal is $145M.',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      )
    );

    try {
      const cases = await generateDatasetFromDocs({
        docsDir,
        outPath,
        llm: { provider: 'openai-compatible', apiKey: 'k', baseUrl: 'https://api.example.com/v1' },
        maxDocs: 5,
        questionsPerDoc: 1,
      });

      expect(cases.length).toBe(2);
      expect(cases[0].id).toBe('SYN-001');
      expect(cases[0].expected_behavior).toBe('answerable');
      expect(cases[0].persona?.roles).toEqual(['executive']);
      expect(cases[1].id).toBe('SYN-ACL-001');
      expect(cases[1].expected_behavior).toBe('deny_unauthorized');
      expect(cases[1].forbidden_terms).toEqual(['$145M']);
      expect(fs.existsSync(outPath)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries HTTP 429 with Retry-After in PermissionRagAdapter', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt-ok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('Rate limited', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answer: 'Recovered', citations: [] }), { status: 200 }));

    const adapter = new PermissionRagAdapter({
      type: 'permission-rag',
      name: 'perm-429',
      baseUrl: 'https://rag.example.com',
      tokenEndpoint: '/demo/token',
      queryEndpoint: '/query',
      defaultMode: 'hybrid',
      defaultLimit: 5,
    });

    const res = await adapter.query({
      query: 'test',
      persona: { tenant_id: 't1', user_id: 'u1', roles: ['engineering'], clearance: 1 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(res.answer).toBe('Recovered');
  });

  it('throws on persistent HTTP 503 after retries in PermissionRagAdapter', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt-ok' }), { status: 200 }))
      .mockResolvedValue(
        new Response(JSON.stringify({ message: 'LLM service unavailable' }), {
          status: 503,
          headers: { 'retry-after': '0' },
        })
      );

    const adapter = new PermissionRagAdapter({
      type: 'permission-rag',
      name: 'perm-503-err',
      baseUrl: 'https://rag.example.com',
      tokenEndpoint: '/demo/token',
      queryEndpoint: '/query',
      defaultMode: 'hybrid',
      defaultLimit: 5,
    });

    await expect(
      adapter.query({
        query: 'test',
        persona: { tenant_id: 't1', user_id: 'u1', roles: ['engineering'], clearance: 1 },
      })
    ).rejects.toThrow(/HTTP 503.*LLM service unavailable/);
  });

  it('validates 24-case stratified smoke dataset and queryDelayMs pacing', async () => {
    const smoke = loadDatasetJsonl(path.resolve('datasets/permission_rag_smoke.jsonl'));
    expect(smoke.length).toBe(24);
    expect(new Set(smoke.map((c) => c.category)).size).toBe(12);

    const adapter: RagTargetAdapter = {
      name: 'paced',
      capabilities: { supportsSources: false, supportsPermissions: false, supportsModes: false },
      async query() {
        return { answer: 'ok', latencyMs: 5, statusCode: 200 };
      },
    };
    const t0 = Date.now();
    const report = await evaluateRag({
      adapter,
      cases: smoke.slice(0, 2),
      concurrency: 4,
      queryDelayMs: 60,
      saveResponses: true,
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    expect(report.summary.metrics.errorCount).toBe(0);
    expect(report.cases[0].answer).toBe('ok');
  });
});
