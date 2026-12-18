/**
 * Google Gemini REST 提供方（Workers 原生 fetch，无 SDK 依赖）。
 */
import type { AIProvider, ChatContext, ParseContext, ParsedTransaction } from '../interface';
import { coerceParsedOutput, parseJsonLoose } from '../normalize';
import {
  buildChatSystemPrompt,
  buildChatUserPrompt,
  buildParseSystemPrompt,
  buildParseUserPrompt,
  buildTransactionJsonSchema,
  toGeminiSchema,
} from '../prompts';

export interface GeminiConfig {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>;
  error?: { message?: string };
}

export class GeminiProvider implements AIProvider {
  readonly id = 'gemini' as const;
  constructor(private cfg: GeminiConfig) {}

  private async generate(body: Record<string, unknown>): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.cfg.model)}:generateContent`;
    const res = await (this.cfg.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.cfg.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 25_000),
    });
    const data = (await res.json().catch(() => ({}))) as GeminiResponse;
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${data.error?.message ?? 'unknown error'}`);
    const text =
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join('') ?? '';
    if (!text) throw new Error(`Gemini 空响应（${data.candidates?.[0]?.finishReason ?? 'no candidates'}）`);
    return text;
  }

  async parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]> {
    const text = await this.generate({
      systemInstruction: { parts: [{ text: buildParseSystemPrompt(ctx) }] },
      contents: [{ role: 'user', parts: [{ text: buildParseUserPrompt(ctx) }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: toGeminiSchema(buildTransactionJsonSchema(ctx.customCategories)),
      },
    });
    return coerceParsedOutput(parseJsonLoose(text), ctx);
  }

  async chatAssistant(ctx: ChatContext): Promise<string> {
    const contents = [
      ...ctx.history.slice(-10).map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      { role: 'user', parts: [{ text: buildChatUserPrompt(ctx) }] },
    ];
    const text = await this.generate({
      systemInstruction: { parts: [{ text: buildChatSystemPrompt() }] },
      contents,
      generationConfig: { temperature: 0.6 },
    });
    return text.trim();
  }
}
