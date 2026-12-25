import { performance } from 'node:perf_hooks';
import { fetchWithRetry } from './http.js';
import type { z } from 'zod';
import type {
  AdapterCapabilities,
  EvalPersona,
  PermissionRagTargetSchema,
  RagQueryInput,
  RagResponse,
  RagTargetAdapter,
  RetrievedContext,
} from '../types.js';

export type PermissionRagConfig = z.infer<typeof PermissionRagTargetSchema>;

interface CitationPayload {
  doc_id?: string;
  chunk_id?: string;
  filename?: string;
  section_heading?: string;
  text?: string;
  similarity?: number;
  lexical_score?: number;
  rrf_score?: number;
}

export class PermissionRagAdapter implements RagTargetAdapter {
  public readonly name: string;
  public readonly capabilities: AdapterCapabilities = {
    supportsSources: true,
    supportsPermissions: true,
    supportsModes: true,
  };

  private readonly config: PermissionRagConfig;
  private readonly tokenCache = new Map<string, string>();

  constructor(config: PermissionRagConfig) {
    this.config = config;
    this.name = config.name;
  }

  private async getToken(persona?: EvalPersona, forceRefresh = false): Promise<string> {
    if (this.config.staticBearerToken) {
      return this.config.staticBearerToken;
    }

    const effectivePersona: EvalPersona = persona ?? {
      tenant_id: '11111111-1111-1111-1111-111111111111',
      user_id: 'eval_default',
      roles: ['engineering'],
      clearance: 1,
    };

    const cacheKey = `${effectivePersona.tenant_id}:${effectivePersona.user_id}:${effectivePersona.roles.join(',')}:${effectivePersona.clearance}`;
    if (!forceRefresh) {
      const cached = this.tokenCache.get(cacheKey);
      if (cached) return cached;
    } else {
      this.tokenCache.delete(cacheKey);
    }

    const baseUrl = this.config.baseUrl.replace(/\/$/, '');
    const res = await fetchWithRetry(
      `${baseUrl}${this.config.tokenEndpoint}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(effectivePersona),
      },
      15000
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Failed to mint persona token (HTTP ${res.status}): ${errBody}`);
    }

    const data = (await res.json()) as { token?: string };
    if (!data.token) {
      throw new Error('Token endpoint did not return a token');
    }

    this.tokenCache.set(cacheKey, data.token);
    return data.token;
  }

  public async query(input: RagQueryInput): Promise<RagResponse> {
    const token = await this.getToken(input.persona);
    const baseUrl = this.config.baseUrl.replace(/\/$/, '');
    const sendQuery = (bearer: string) =>
      fetchWithRetry(
        `${baseUrl}${this.config.queryEndpoint}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({
            query: input.query,
            limit: input.limit ?? this.config.defaultLimit,
            mode: input.mode ?? this.config.defaultMode,
          }),
        },
        45000
      );

    const t0 = performance.now();
    let res = await sendQuery(token);
    if (res.status === 401 && !this.config.staticBearerToken) {
      const refreshedToken = await this.getToken(input.persona, true);
      res = await sendQuery(refreshedToken);
    }
    const latencyMs = performance.now() - t0;

    const raw = (await res.json().catch(() => ({}))) as {
      answer?: string;
      model?: string;
      citations?: CitationPayload[];
      message?: string;
    };

    if (res.status >= 500) {
      throw new Error(`RAG query failed (HTTP ${res.status}): ${raw.message ?? 'Upstream server error'}`);
    }

    const contexts: RetrievedContext[] = Array.isArray(raw.citations)
      ? raw.citations.map((c) => ({
          id: c.chunk_id,
          docId: c.doc_id,
          filename: c.filename,
          sectionHeading: c.section_heading,
          text: c.text ?? '',
          score: c.rrf_score ?? c.similarity,
          lexicalScore: c.lexical_score,
          rrfScore: c.rrf_score,
        }))
      : [];

    return {
      answer: raw.answer ?? raw.message ?? '',
      contexts,
      latencyMs,
      model: raw.model,
      statusCode: res.status,
      raw,
    };
  }
}
