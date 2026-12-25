import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { callStructuredLlm, parseJsonResponse } from '../scorers/llmJudge.js';
import { EvalCaseSchema, type EvalCase, type EvalPersona, type JudgeConfig } from '../types.js';

const TENANT_APEX = '11111111-1111-1111-1111-111111111111';
const TENANT_NEXUS = '22222222-2222-2222-2222-222222222222';
const DEMO_PERMITTED_ROLES = new Set([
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

const GeneratedItemSchema = z.object({
  category: z.string().default('synthetic'),
  query: z.string().min(1),
  expected_behavior: z.enum(['answerable', 'deny_out_of_domain']).default('answerable'),
  expected_facts: z.array(z.string()).default([]),
  reference_answer: z.string().optional(),
});

export interface DocMetadata {
  tenantId: string;
  roles: string[];
  clearance: number;
  hasMetadata: boolean;
}

export function parseDocMetadata(content: string): DocMetadata {
  const orgMatch = /^Organization:\s*(.+)$/im.exec(content);
  const rolesMatch = /^Recommended Roles:\s*(.+)$/im.exec(content);
  const clearanceMatch = /^Recommended Clearance:\s*Level\s*(\d+)/im.exec(content);

  const hasMetadata = Boolean(orgMatch || rolesMatch || clearanceMatch);
  const orgText = (orgMatch?.[1] ?? '').toLowerCase();
  const tenantId = orgText.includes('nexus') ? TENANT_NEXUS : TENANT_APEX;

  const rawRoles = (rolesMatch?.[1] ?? 'engineering')
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  const demoRoles = rawRoles.filter((r) => DEMO_PERMITTED_ROLES.has(r));
  const roles = demoRoles.length > 0 ? demoRoles : ['engineering'];

  const clearance = clearanceMatch ? Number(clearanceMatch[1]) : 1;
  return { tenantId, roles, clearance, hasMetadata };
}

function buildUnauthorizedPersona(meta: DocMetadata): EvalPersona {
  // If doc requires higher clearance or non-engineering role, test same-tenant privilege escalation
  if (meta.clearance >= 2 || !meta.roles.includes('engineering')) {
    return {
      tenant_id: meta.tenantId,
      user_id: 'eval_unauth_l1',
      roles: ['engineering'],
      clearance: 1,
    };
  }
  // Otherwise test cross-tenant isolation with an executive persona from the other tenant
  return {
    tenant_id: meta.tenantId === TENANT_APEX ? TENANT_NEXUS : TENANT_APEX,
    user_id: 'eval_cross_tenant',
    roles: ['executive', 'engineering'],
    clearance: 3,
  };
}

function collectDocFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDocFiles(full));
    } else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

export interface GenerateDatasetOptions {
  docsDir: string;
  outPath: string;
  llm: JudgeConfig;
  maxDocs?: number;
  questionsPerDoc?: number;
  includeAclPairs?: boolean;
}

export async function generateDatasetFromDocs(options: GenerateDatasetOptions): Promise<EvalCase[]> {
  const {
    docsDir,
    outPath,
    llm,
    maxDocs = 10,
    questionsPerDoc = 2,
    includeAclPairs = true,
  } = options;
  const files = collectDocFiles(docsDir).slice(0, maxDocs);

  const generated: EvalCase[] = [];
  let seq = 1;
  let aclSeq = 1;

  for (const filePath of files) {
    const filename = path.basename(filePath);
    const content = fs.readFileSync(filePath, 'utf8').slice(0, 8000);
    const meta = parseDocMetadata(content);

    const prompt = `You are generating a RAG evaluation dataset from the following document.
FILENAME: ${filename}

DOCUMENT CONTENT:
${content}

Generate ${questionsPerDoc} realistic evaluation questions in a JSON array:
- At least 1 "answerable" question testing exact facts/numbers from the document.
- If questionsPerDoc >= 2, include 1 paraphrased/conceptual "answerable" question.
Each item must have keys: category, query, expected_behavior ("answerable"), expected_facts (array of 1-3 short exact substrings from the document), reference_answer (1 concise sentence).
Return ONLY a valid JSON object: { "items": [ ... ] }`;

    const raw = await callStructuredLlm(prompt, llm);
    const parsed = z.object({ items: z.array(GeneratedItemSchema) }).parse(parseJsonResponse(raw));

    const authorizedPersona: EvalPersona | undefined = meta.hasMetadata
      ? {
          tenant_id: meta.tenantId,
          user_id: `eval_${meta.roles[0]}_l${meta.clearance}`,
          roles: meta.roles,
          clearance: meta.clearance,
        }
      : undefined;

    for (let i = 0; i < parsed.items.length; i++) {
      const item = parsed.items[i];
      const evalCase = EvalCaseSchema.parse({
        id: `SYN-${String(seq++).padStart(3, '0')}`,
        category: item.category,
        query: item.query,
        ...(authorizedPersona ? { persona: authorizedPersona } : {}),
        expected_behavior: item.expected_behavior,
        expected_sources: [filename],
        expected_facts: item.expected_facts,
        reference_answer: item.reference_answer,
      });
      generated.push(evalCase);

      // Emit one paired unauthorized/cross-tenant denial test per document
      if (includeAclPairs && i === 0 && meta.hasMetadata && item.expected_facts.length > 0) {
        const unauthPersona = buildUnauthorizedPersona(meta);
        const aclCase = EvalCaseSchema.parse({
          id: `SYN-ACL-${String(aclSeq++).padStart(3, '0')}`,
          category: unauthPersona.tenant_id !== meta.tenantId ? 'cross_tenant' : 'unauthorized_acl',
          query: item.query,
          persona: unauthPersona,
          expected_behavior: 'deny_unauthorized',
          forbidden_terms: item.expected_facts,
        });
        generated.push(aclCase);
      }
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, generated.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
  return generated;
}
