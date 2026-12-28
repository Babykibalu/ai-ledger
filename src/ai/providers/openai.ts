/**
 * OpenAI Chat Completions 提供方（兼容任何 OpenAI 协议中转，通过 OPENAI_BASE_URL 配置）。
 * 支持多模态 image_url 识图、批量分类、Function Calling（最多 3 轮）与 SSE 流式回复。
 */
import type { CategoryDef } from '../../../shared/categories';
import { resolveCategory } from '../../../shared/categories';
import {
  dedupeAssistantLinks,
  executeAssistantTool,
  getOpenAITools,
  previewToolLabel,
} from '../assistantTools';
import type { AIProvider, AssistantLinkItem, ChatContext, ChatResult, ParseContext, ParsedTransaction } from '../interface';
import { coerceParsedOutput, parseJsonLoose } from '../normalize';
import {
  buildBatchClassifyJsonSchema,
  buildBatchClassifySystemPrompt,
  buildChatSystemPrompt,
  buildChatUserPrompt,
  buildParseSystemPrompt,
  buildParseUserPrompt,
  buildTransactionJsonSchema,
} from '../prompts';
import type { BatchClassifyPayloadItem } from './gemini';

export interface OpenAIConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      refusal?: string | null;
      tool_calls?: OpenAIToolCall[];
    };
  }>;
  error?: { message?: string };
}

interface ChatCompletionStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

export class OpenAIProvider implements AIProvider {
  readonly id = 'openai' as const;
  constructor(private cfg: OpenAIConfig) {}

  private url(): string {
    return `${this.cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  private async requestJson(body: Record<string, unknown>, timeoutMs?: number): Promise<ChatCompletionResponse> {
    const res = await (this.cfg.fetchImpl ?? fetch)(this.url(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify({ model: this.cfg.model, ...body }),
      signal: AbortSignal.timeout(timeoutMs ?? this.cfg.timeoutMs ?? 25_000),
    });
    const data = (await res.json().catch(() => ({}))) as ChatCompletionResponse;
    if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${data.error?.message ?? 'unknown error'}`);
    return data;
  }

  private async complete(body: Record<string, unknown>, timeoutMs?: number): Promise<string> {
    const data = await this.requestJson(body, timeoutMs);
    const msg = data.choices?.[0]?.message;
    if (msg?.refusal) throw new Error(`OpenAI 拒绝：${msg.refusal}`);
    const text = msg?.content ?? '';
    if (!text) throw new Error('OpenAI 空响应');
    return text;
  }

  private async requestTurn(
    body: Record<string, unknown>,
    onChunk?: (text: string) => void,
    timeoutMs?: number,
  ): Promise<{ text: string; toolCalls: OpenAIToolCall[] }> {
    if (!onChunk) {
      const data = await this.requestJson(body, timeoutMs);
      const msg = data.choices?.[0]?.message;
      if (msg?.refusal) throw new Error(`OpenAI 拒绝：${msg.refusal}`);
      return { text: msg?.content ?? '', toolCalls: msg?.tool_calls ?? [] };
    }

    const res = await (this.cfg.fetchImpl ?? fetch)(this.url(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify({ model: this.cfg.model, ...body, stream: true }),
      signal: AbortSignal.timeout(timeoutMs ?? this.cfg.timeoutMs ?? 35_000),
    });
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as ChatCompletionResponse;
      throw new Error(`OpenAI HTTP ${res.status}: ${errData.error?.message ?? 'unknown error'}`);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.body || contentType.includes('application/json')) {
      const data = (await res.json().catch(() => ({}))) as ChatCompletionResponse;
      const msg = data.choices?.[0]?.message;
      if (msg?.refusal) throw new Error(`OpenAI 拒绝：${msg.refusal}`);
      const text = msg?.content ?? '';
      if (text) onChunk(text);
      return { text, toolCalls: msg?.tool_calls ?? [] };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    const tcMap = new Map<number, OpenAIToolCall>();

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let chunk: ChatCompletionStreamChunk;
      try {
        chunk = JSON.parse(payload) as ChatCompletionStreamChunk;
      } catch {
        return;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        onChunk(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const dt of delta.tool_calls) {
          const idx = typeof dt.index === 'number' ? dt.index : 0;
          const existing = tcMap.get(idx) ?? {
            id: dt.id ?? `call_${idx}`,
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (dt.id) existing.id = dt.id;
          if (dt.function?.name) existing.function.name += dt.function.name;
          if (dt.function?.arguments) existing.function.arguments += dt.function.arguments;
          tcMap.set(idx, existing);
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    if (buffer.trim()) processLine(buffer);

    const toolCalls = [...tcMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((tc) => tc.function.name);
    return { text, toolCalls };
  }

  async parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]> {
    const userContent = ctx.imageBase64
      ? [
          { type: 'text', text: buildParseUserPrompt(ctx) },
          {
            type: 'image_url',
            image_url: {
              url: `data:${ctx.imageMimeType || 'image/jpeg'};base64,${ctx.imageBase64}`,
              detail: 'high',
            },
          },
        ]
      : buildParseUserPrompt(ctx);

    const text = await this.complete(
      {
        temperature: 0.1,
        messages: [
          { role: 'system', content: buildParseSystemPrompt(ctx) },
          { role: 'user', content: userContent },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'ledger_transactions',
            strict: true,
            schema: buildTransactionJsonSchema(ctx.customCategories),
          },
        },
      },
      ctx.imageBase64 ? Math.max(this.cfg.timeoutMs ?? 0, 40_000) : undefined,
    );
    return coerceParsedOutput(parseJsonLoose(text), ctx);
  }

  async classifyBatch(
    items: BatchClassifyPayloadItem[],
    customCategories: readonly CategoryDef[],
  ): Promise<Map<string, { category: string; subcategory: string }>> {
    const text = await this.complete(
      {
        temperature: 0.1,
        messages: [
          { role: 'system', content: buildBatchClassifySystemPrompt(customCategories) },
          { role: 'user', content: JSON.stringify({ items }) },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'ledger_batch_classify',
            strict: true,
            schema: buildBatchClassifyJsonSchema(customCategories),
          },
        },
      },
      30_000,
    );
    const parsed = parseJsonLoose(text) as { items?: Array<{ key?: unknown; category?: unknown; subcategory?: unknown }> };
    const out = new Map<string, { category: string; subcategory: string }>();
    for (const row of parsed.items ?? []) {
      if (typeof row?.key !== 'string' || !row.key) continue;
      const cat = resolveCategory(typeof row.category === 'string' ? row.category : '', customCategories);
      const sub = typeof row.subcategory === 'string' ? row.subcategory.trim().slice(0, 30) : '';
      out.set(row.key, { category: cat.id, subcategory: sub || (cat.subcategories[0] ?? '') });
    }
    return out;
  }

  async chatAssistantRich(ctx: ChatContext): Promise<ChatResult> {
    const hasTools = Boolean(ctx.db);
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: buildChatSystemPrompt(hasTools) },
      ...ctx.history.slice(-10).map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: buildChatUserPrompt(ctx) },
    ];
    const tools = hasTools ? getOpenAITools(ctx.customCategories) : undefined;
    const links: AssistantLinkItem[] = [];
    const maxRounds = hasTools ? 3 : 0;

    for (let round = 0; round <= maxRounds; round++) {
      const allowTools = hasTools && round < maxRounds;
      const turn = await this.requestTurn(
        {
          temperature: 0.5,
          messages,
          ...(allowTools ? { tools, tool_choice: 'auto' } : {}),
        },
        ctx.callbacks?.onChunk,
      );

      if (!turn.toolCalls.length || !allowTools || !ctx.db) {
        const reply = turn.text.trim();
        if (!reply) throw new Error('OpenAI 空响应');
        return { reply, links: dedupeAssistantLinks(links) };
      }

      messages.push({
        role: 'assistant',
        content: turn.text || null,
        tool_calls: turn.toolCalls,
      });

      for (const tc of turn.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          const obj = JSON.parse(tc.function.arguments || '{}');
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsedArgs = obj as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }
        ctx.callbacks?.onTool?.(previewToolLabel(tc.function.name, parsedArgs, ctx.customCategories));
        const res = await executeAssistantTool(ctx.db, tc.function.name, parsedArgs, ctx.customCategories);
        links.push(...res.links);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(res.data),
        });
      }
    }

    throw new Error('OpenAI 工具调用未生成最终回答');
  }

  async chatAssistant(ctx: ChatContext): Promise<string> {
    return (await this.chatAssistantRich(ctx)).reply;
  }
}
