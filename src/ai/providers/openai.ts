/**
 * OpenAI Chat Completions 提供方（兼容任何 OpenAI 协议中转，通过 OPENAI_BASE_URL 配置）。
 */
import type { AIProvider, ChatContext, ParseContext, ParsedTransaction } from '../interface';
import { coerceParsedOutput, parseJsonLoose } from '../normalize';
import {
  buildChatSystemPrompt,
  buildChatUserPrompt,
  buildParseSystemPrompt,
  buildParseUserPrompt,
  buildTransactionJsonSchema,
} from '../prompts';

export interface OpenAIConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null; refusal?: string | null } }>;
  error?: { message?: string };
}

export class OpenAIProvider implements AIProvider {
  readonly id = 'openai' as const;
  constructor(private cfg: OpenAIConfig) {}

  private async complete(body: Record<string, unknown>): Promise<string> {
    const url = `${this.cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const res = await (this.cfg.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify({ model: this.cfg.model, ...body }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 25_000),
    });
    const data = (await res.json().catch(() => ({}))) as ChatCompletionResponse;
    if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${data.error?.message ?? 'unknown error'}`);
    const msg = data.choices?.[0]?.message;
    if (msg?.refusal) throw new Error(`OpenAI 拒绝：${msg.refusal}`);
    const text = msg?.content ?? '';
    if (!text) throw new Error('OpenAI 空响应');
    return text;
  }

  async parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]> {
    const text = await this.complete({
      temperature: 0.1,
      messages: [
        { role: 'system', content: buildParseSystemPrompt(ctx) },
        { role: 'user', content: buildParseUserPrompt(ctx) },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'ledger_transactions', strict: true, schema: buildTransactionJsonSchema(ctx.customCategories) },
      },
    });
    return coerceParsedOutput(parseJsonLoose(text), ctx);
  }

  async chatAssistant(ctx: ChatContext): Promise<string> {
    const text = await this.complete({
      temperature: 0.6,
      messages: [
        { role: 'system', content: buildChatSystemPrompt() },
        ...ctx.history.slice(-10).map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: buildChatUserPrompt(ctx) },
      ],
    });
    return text.trim();
  }
}
