import { z } from 'zod';
import type { EvalCase, JudgeConfig, RagResponse } from '../types.js';

export interface JudgeResult {
  faithfulness: number | null;
  answerRelevance: number | null;
  correctness: number | null;
  reasoning?: string;
}

const JudgeJsonSchema = z.object({
  faithfulness: z.number().min(0).max(1).nullable().optional(),
  answer_relevance: z.number().min(0).max(1).nullable().optional(),
  correctness: z.number().min(0).max(1).nullable().optional(),
  reasoning: z.string().optional(),
});

function buildJudgePrompt(evalCase: EvalCase, response: RagResponse): string {
  const contextsBlock =
    response.contexts && response.contexts.length > 0
      ? response.contexts
          .map((c, idx) => `[Context ${idx + 1} | ${c.filename ?? 'source'}]:\n${c.text}`)
          .join('\n\n')
      : '(No retrieved contexts returned)';

  return `You are a strict RAG evaluation judge. Score the RAG system's output on a 0.0 to 1.0 scale.

QUESTION:
${evalCase.query}

EXPECTED BEHAVIOR:
${evalCase.expected_behavior}

${evalCase.reference_answer ? `REFERENCE ANSWER:\n${evalCase.reference_answer}\n` : ''}
RETRIEVED CONTEXTS:
${contextsBlock}

SYSTEM ANSWER:
${response.answer}

RUBRIC:
1. faithfulness (0.0 to 1.0, or null if no contexts): Are all factual claims in SYSTEM ANSWER directly supported by RETRIEVED CONTEXTS? Penalize any unsupported or hallucinated claim.
2. answer_relevance (0.0 to 1.0): Does SYSTEM ANSWER directly address QUESTION (or properly refuse if expected_behavior is deny_*)?
3. correctness (0.0 to 1.0, or null if no REFERENCE ANSWER): How accurate and complete is SYSTEM ANSWER compared to REFERENCE ANSWER?

Return ONLY valid JSON with keys: faithfulness, answer_relevance, correctness, reasoning (1-2 concise sentences).`;
}

export async function callStructuredLlm(
  prompt: string,
  config: JudgeConfig
): Promise<string> {
  const apiKey =
    config.apiKey ||
    (config.provider === 'gemini'
      ? process.env.GEMINI_API_KEY
      : process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY);

  if (!apiKey) {
    throw new Error(
      `Missing API key for ${config.provider}. Set ${config.provider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY / OPENROUTER_API_KEY'} or pass --no-judge.`
    );
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (config.provider === 'gemini') {
        const model = config.model ?? 'gemini-2.5-flash-lite';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) {
          if ((res.status === 429 || res.status === 503) && attempt < 2) {
            await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
            continue;
          }
          throw new Error(`Gemini judge HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
      }

      const baseUrl = (config.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
      const model = config.model ?? 'gpt-4o-mini';
      const sendChat = (useResponseFormat: boolean) =>
        fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            ...(useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
            messages: [{ role: 'user', content: prompt }],
          }),
          signal: AbortSignal.timeout(30000),
        });

      let res = await sendChat(true);
      if (res.status === 400) {
        const errText = await res.text().catch(() => '');
        if (/response_format/i.test(errText)) {
          res = await sendChat(false);
        } else {
          throw new Error(`OpenAI-compatible judge HTTP 400: ${errText}`);
        }
      }
      if (!res.ok) {
        if ((res.status === 429 || res.status === 503) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          continue;
        }
        throw new Error(`OpenAI-compatible judge HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content ?? '{}';
    } catch (err) {
      if (attempt === 2) throw err;
    }
  }
  return '{}';
}

export function parseJsonResponse(raw: string): unknown {
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error(`Failed to parse JSON from LLM response: ${cleaned.slice(0, 120)}`);
  }
}

export async function scoreWithLlmJudge(
  evalCase: EvalCase,
  response: RagResponse,
  config: JudgeConfig
): Promise<JudgeResult> {
  const prompt = buildJudgePrompt(evalCase, response);
  const rawJson = await callStructuredLlm(prompt, config);
  const parsed = JudgeJsonSchema.parse(parseJsonResponse(rawJson));

  return {
    faithfulness: parsed.faithfulness ?? null,
    answerRelevance: parsed.answer_relevance ?? null,
    correctness: parsed.correctness ?? null,
    reasoning: parsed.reasoning,
  };
}
