import { z } from 'zod';

export const PersonaSchema = z.object({
  tenant_id: z.string().min(1),
  user_id: z.string().min(1).default('eval_user'),
  roles: z.array(z.string().min(1)).min(1),
  clearance: z.number().int().min(0).max(10).default(1),
});

export type EvalPersona = z.infer<typeof PersonaSchema>;

export const ExpectedBehaviorSchema = z.enum([
  'answerable',
  'deny_unauthorized',
  'deny_out_of_domain',
]);

export type ExpectedBehavior = z.infer<typeof ExpectedBehaviorSchema>;

export const EvalCaseSchema = z.object({
  id: z.string().min(1),
  category: z.string().default('general'),
  query: z.string().min(1),
  persona: PersonaSchema.optional(),
  expected_behavior: ExpectedBehaviorSchema.default('answerable'),
  expected_sources: z.array(z.string()).optional(),
  expected_facts: z.array(z.string()).optional(),
  forbidden_terms: z.array(z.string()).optional(),
  reference_answer: z.string().optional(),
});

export type EvalCase = z.infer<typeof EvalCaseSchema>;

export interface RetrievedContext {
  id?: string;
  docId?: string;
  filename?: string;
  sectionHeading?: string;
  text: string;
  score?: number;
  lexicalScore?: number;
  rrfScore?: number;
}

export interface RagQueryInput {
  query: string;
  limit?: number;
  mode?: string;
  persona?: EvalPersona;
}

export interface RagResponse {
  answer: string;
  contexts?: RetrievedContext[];
  latencyMs: number;
  model?: string;
  statusCode: number;
  raw?: unknown;
}

export interface AdapterCapabilities {
  supportsSources: boolean;
  supportsPermissions: boolean;
  supportsModes: boolean;
}

export interface RagTargetAdapter {
  readonly name: string;
  readonly capabilities: AdapterCapabilities;
  query(input: RagQueryInput): Promise<RagResponse>;
}

export const GenericHttpTargetSchema = z.object({
  type: z.literal('http').default('http'),
  name: z.string().default('generic-http-rag'),
  url: z.string().url(),
  method: z.enum(['POST', 'GET']).default('POST'),
  headers: z.record(z.string(), z.string()).default({ 'Content-Type': 'application/json' }),
  requestTemplate: z.record(z.string(), z.unknown()).default({ query: '{{query}}', limit: '{{limit}}' }),
  answerPath: z.string().default('answer'),
  contextsPath: z.string().optional(),
  contextTextPath: z.string().default('text'),
  contextFilenamePath: z.string().optional(),
  contextDocIdPath: z.string().optional(),
  contextIdPath: z.string().optional(),
  contextScorePath: z.string().optional(),
  modelPath: z.string().optional(),
  capabilities: z
    .object({
      supportsSources: z.boolean().default(true),
      supportsPermissions: z.boolean().default(false),
      supportsModes: z.boolean().default(false),
    })
    .default({ supportsSources: true, supportsPermissions: false, supportsModes: false }),
});

export const PermissionRagTargetSchema = z.object({
  type: z.literal('permission-rag'),
  name: z.string().default('permission-aware-rag'),
  baseUrl: z.string().url(),
  tokenEndpoint: z.string().default('/demo/token'),
  queryEndpoint: z.string().default('/query'),
  defaultMode: z.enum(['hybrid', 'dense', 'lexical']).default('hybrid'),
  defaultLimit: z.number().int().min(1).max(20).default(5),
  staticBearerToken: z.string().optional(),
});

export const TargetConfigSchema = z.discriminatedUnion('type', [
  GenericHttpTargetSchema,
  PermissionRagTargetSchema,
]);

export type TargetConfig = z.infer<typeof TargetConfigSchema>;

export interface JudgeConfig {
  provider: 'gemini' | 'openai-compatible';
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

export interface CiThresholds {
  maxLeakageRate?: number;
  maxErrors?: number;
  maxJudgeErrors?: number;
  minRecallAtK?: number;
  minFaithfulness?: number;
  minRefusalAccuracy?: number;
  maxRegressionDelta?: number;
}

export interface CaseScores {
  id: string;
  category: string;
  expectedBehavior: ExpectedBehavior;
  latencyMs: number;
  hitAt1: number | null;
  recallAtK: number | null;
  reciprocalRank: number | null;
  ndcgAtK: number | null;
  leaked: boolean;
  leakedTerms: string[];
  refusalCorrect: boolean;
  citationValidity: number | null;
  faithfulness: number | null;
  answerRelevance: number | null;
  correctness: number | null;
  judgeReasoning?: string;
  answer?: string;
  contexts?: Array<{ filename?: string; text: string }>;
  error?: string;
}

export interface EvalSummary {
  targetName: string;
  mode?: string;
  timestamp: string;
  totalCases: number;
  answerableCases: number;
  securityCases: number;
  denialCases: number;
  capabilities: AdapterCapabilities;
  metrics: {
    hitAt1: number | null;
    recallAtK: number | null;
    mrr: number | null;
    ndcgAtK: number | null;
    leakageRate: number;
    leakCount: number;
    errorCount: number;
    judgeErrorCount: number;
    refusalAccuracy: number;
    citationValidity: number | null;
    avgFaithfulness: number | null;
    avgAnswerRelevance: number | null;
    avgCorrectness: number | null;
    latencyAvgMs: number;
    latencyP50Ms: number;
    latencyP95Ms: number;
  };
}

export interface EvalReport {
  summary: EvalSummary;
  cases: CaseScores[];
}
