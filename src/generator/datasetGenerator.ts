import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { callStructuredLlm, parseJsonResponse } from '../scorers/llmJudge.js';
import { EvalCaseSchema, type EvalCase, type JudgeConfig } from '../types.js';

const GeneratedItemSchema = z.object({
  category: z.string().default('synthetic'),
  query: z.string().min(1),
  expected_behavior: z.enum(['answerable', 'deny_out_of_domain']).default('answerable'),
  expected_facts: z.array(z.string()).default([]),
  reference_answer: z.string().optional(),
});

export interface GenerateDatasetOptions {
  docsDir: string;
  outPath: string;
  llm: JudgeConfig;
  maxDocs?: number;
  questionsPerDoc?: number;
}

export async function generateDatasetFromDocs(options: GenerateDatasetOptions): Promise<EvalCase[]> {
  const { docsDir, outPath, llm, maxDocs = 10, questionsPerDoc = 2 } = options;
  const files = fs
    .readdirSync(docsDir)
    .filter((f) => /\.(md|txt)$/i.test(f))
    .sort()
    .slice(0, maxDocs);

  const generated: EvalCase[] = [];
  let seq = 1;

  for (const filename of files) {
    const content = fs.readFileSync(path.join(docsDir, filename), 'utf8').slice(0, 3500);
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

    for (const item of parsed.items) {
      const evalCase = EvalCaseSchema.parse({
        id: `SYN-${String(seq++).padStart(3, '0')}`,
        category: item.category,
        query: item.query,
        expected_behavior: item.expected_behavior,
        expected_sources: [filename],
        expected_facts: item.expected_facts,
        reference_answer: item.reference_answer,
      });
      generated.push(evalCase);
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, generated.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
  return generated;
}
