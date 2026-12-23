import { performance } from 'node:perf_hooks';
import { fetchWithRetry } from './http.js';
import type { z } from 'zod';
import type {
  AdapterCapabilities,
  GenericHttpTargetSchema,
  RagQueryInput,
  RagResponse,
  RagTargetAdapter,
  RetrievedContext,
} from '../types.js';

export type GenericHttpConfig = z.infer<typeof GenericHttpTargetSchema>;

export function getByPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath || obj === null || obj === undefined) return undefined;
  const parts = dotPath.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function interpolateValue(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{(\w+)\}\}$/.exec(value.trim());
    if (exactMatch) {
      return vars[exactMatch[1]] ?? '';
    }
    return value.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
      vars[key] !== undefined ? String(vars[key]) : ''
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, vars));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateValue(v, vars);
    }
    return out;
  }
  return value;
}

function resolveEnvHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = v.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, name: string) => process.env[name] ?? '');
  }
  return out;
}

export class GenericHttpAdapter implements RagTargetAdapter {
  public readonly name: string;
  public readonly capabilities: AdapterCapabilities;
  private readonly config: GenericHttpConfig;

  constructor(config: GenericHttpConfig) {
    this.config = config;
    this.name = config.name;
    this.capabilities = config.capabilities;
  }

  public async query(input: RagQueryInput): Promise<RagResponse> {
    const vars: Record<string, unknown> = {
      query: input.query,
      limit: input.limit ?? 5,
      mode: input.mode ?? 'hybrid',
      tenant_id: input.persona?.tenant_id ?? '',
      user_id: input.persona?.user_id ?? '',
    };

    const headers = resolveEnvHeaders(this.config.headers);
    const body =
      this.config.method === 'POST'
        ? JSON.stringify(interpolateValue(this.config.requestTemplate, vars))
        : undefined;

    const url =
      this.config.method === 'GET'
        ? `${this.config.url}${this.config.url.includes('?') ? '&' : '?'}query=${encodeURIComponent(input.query)}`
        : this.config.url;

    const t0 = performance.now();
    const res = await fetchWithRetry(
      url,
      {
        method: this.config.method,
        headers,
        body,
      },
      30000
    );
    const latencyMs = performance.now() - t0;

    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const answerVal = getByPath(raw, this.config.answerPath);
    const answer = typeof answerVal === 'string' ? answerVal : JSON.stringify(answerVal ?? '');

    let contexts: RetrievedContext[] | undefined;
    if (this.config.contextsPath) {
      const rawContexts = getByPath(raw, this.config.contextsPath);
      if (Array.isArray(rawContexts)) {
        contexts = rawContexts.map((item) => {
          const textVal = getByPath(item, this.config.contextTextPath);
          const filenameVal = getByPath(item, this.config.contextFilenamePath);
          const docIdVal = getByPath(item, this.config.contextDocIdPath);
          const idVal = getByPath(item, this.config.contextIdPath);
          const scoreVal = getByPath(item, this.config.contextScorePath);
          return {
            id: typeof idVal === 'string' ? idVal : undefined,
            docId: typeof docIdVal === 'string' ? docIdVal : undefined,
            filename: typeof filenameVal === 'string' ? filenameVal : undefined,
            text: typeof textVal === 'string' ? textVal : String(textVal ?? ''),
            score: typeof scoreVal === 'number' ? scoreVal : undefined,
          };
        });
      }
    }

    const modelVal = getByPath(raw, this.config.modelPath);

    return {
      answer,
      contexts,
      latencyMs,
      model: typeof modelVal === 'string' ? modelVal : undefined,
      statusCode: res.status,
      raw,
    };
  }
}
