/**
 * Google Gemini REST 提供方（Workers 原生 fetch，无 SDK 依赖）。
 * 支持多模态视觉识图（inline_data）、批量分类、Function Calling（最多 3 轮）与 SSE 流式回复。
 */
import type { CategoryDef } from '../../../shared/categories';
import { resolveCategory } from '../../../shared/categories';
import {
  dedupeAssistantLinks,
  executeAssistantTool,
  getGeminiTools,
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
  toGeminiSchema,
} from '../prompts';

export interface GeminiConfig {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface GeminiFunctionCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: GeminiFunctionCall;
  [key: string]: unknown;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { role?: string; parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  error?: { message?: string };
}

export interface BatchClassifyPayloadItem {
  key: string;
  merchant: string;
  remark?: string;
  rawCategory?: string;
  type: string;
  amountYuan: number;
}

export class GeminiProvider implements AIProvider {
  readonly id = 'gemini' as const;
  constructor(private cfg: GeminiConfig) {}

  private endpoint(method: 'generateContent' | 'streamGenerateContent'): string {
    const base = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.cfg.model)}:${method}`;
    return method === 'streamGenerateContent' ? `${base}?alt=sse` : base;
  }

  private async requestRaw(body: Record<string, unknown>, timeoutMs?: number): Promise<GeminiResponse> {
    const res = await (this.cfg.fetchImpl ?? fetch)(this.endpoint('generateContent'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.cfg.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs ?? this.cfg.timeoutMs ?? 25_000),
    });
    const data = (await res.json().catch(() => ({}))) as GeminiResponse;
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${data.error?.message ?? 'unknown error'}`);
    return data;
  }

  private async generate(body: Record<string, unknown>, timeoutMs?: number): Promise<string> {
    const data = await this.requestRaw(body, timeoutMs);
    const text =
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join('') ?? '';
    if (!text) throw new Error(`Gemini 空响应（${data.candidates?.[0]?.finishReason ?? 'no candidates'}）`);
    return text;
  }

  private async requestTurn(
    body: Record<string, unknown>,
    onChunk?: (text: string) => void,
    timeoutMs?: number,
  ): Promise<{ text: string; parts: GeminiPart[]; functionCalls: Array<{ name: string; args: Record<string, unknown> }> }> {
    if (!onChunk) {
      const data = await this.requestRaw(body, timeoutMs);
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text ?? '').join('');
      const functionCalls = parts
        .filter((p) => p.functionCall?.name)
        .map((p) => ({
          name: p.functionCall!.name!,
          args: (p.functionCall!.args && typeof p.functionCall!.args === 'object' ? p.functionCall!.args : {}) as Record<string, unknown>,
        }));
      return { text, parts, functionCalls };
    }

    const res = await (this.cfg.fetchImpl ?? fetch)(this.endpoint('streamGenerateContent'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.cfg.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs ?? this.cfg.timeoutMs ?? 35_000),
    });
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as GeminiResponse;
      throw new Error(`Gemini HTTP ${res.status}: ${errData.error?.message ?? 'unknown error'}`);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.body || contentType.includes('application/json')) {
      const data = (await res.json().catch(() => ({}))) as GeminiResponse;
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text ?? '').join('');
      if (text) onChunk(text);
      const functionCalls = parts
        .filter((p) => p.functionCall?.name)
        .map((p) => ({
          name: p.functionCall!.name!,
          args: (p.functionCall!.args && typeof p.functionCall!.args === 'object' ? p.functionCall!.args : {}) as Record<string, unknown>,
        }));
      return { text, parts, functionCalls };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    const collectedParts: GeminiPart[] = [];
    const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let chunk: GeminiResponse;
      try {
        chunk = JSON.parse(payload) as GeminiResponse;
      } catch {
        return;
      }
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (const p of parts) {
        collectedParts.push(p);
        if (p.functionCall?.name) {
          functionCalls.push({
            name: p.functionCall.name,
            args: (p.functionCall.args && typeof p.functionCall.args === 'object' ? p.functionCall.args : {}) as Record<string, unknown>,
          });
        } else if (!p.thought && typeof p.text === 'string' && p.text) {
          text += p.text;
          onChunk(p.text);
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
    return { text, parts: collectedParts, functionCalls };
  }

  async parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]> {
    const userParts: Array<Record<string, unknown>> = [];
    if (ctx.imageBase64) {
      userParts.push({
        inline_data: {
          mime_type: ctx.imageMimeType || 'image/jpeg',
          data: ctx.imageBase64,
        },
      });
    }
    userParts.push({ text: buildParseUserPrompt(ctx) });

    const text = await this.generate(
      {
        systemInstruction: { parts: [{ text: buildParseSystemPrompt(ctx) }] },
        contents: [{ role: 'user', parts: userParts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: toGeminiSchema(buildTransactionJsonSchema(ctx.customCategories)),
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
    const text = await this.generate(
      {
        systemInstruction: { parts: [{ text: buildBatchClassifySystemPrompt(customCategories) }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify({ items }) }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: toGeminiSchema(buildBatchClassifyJsonSchema(customCategories)),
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
    const contents: Array<Record<string, unknown>> = [
      ...ctx.history.slice(-10).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      { role: 'user', parts: [{ text: buildChatUserPrompt(ctx) }] },
    ];
    const tools = hasTools ? getGeminiTools(ctx.customCategories) : undefined;
    const links: AssistantLinkItem[] = [];
    const maxRounds = hasTools ? 3 : 0;

    for (let round = 0; round <= maxRounds; round++) {
      const allowTools = hasTools && round < maxRounds;
      const turn = await this.requestTurn(
        {
          systemInstruction: { parts: [{ text: buildChatSystemPrompt(hasTools) }] },
          contents,
          ...(allowTools ? { tools } : {}),
          generationConfig: { temperature: 0.5 },
        },
        ctx.callbacks?.onChunk,
      );

      if (!turn.functionCalls.length || !allowTools || !ctx.db) {
        const reply = turn.text.trim();
        if (!reply) throw new Error('Gemini 空响应');
        return { reply, links: dedupeAssistantLinks(links) };
      }

      contents.push({ role: 'model', parts: turn.parts });
      const responseParts: Array<Record<string, unknown>> = [];
      for (const fc of turn.functionCalls) {
        ctx.callbacks?.onTool?.(previewToolLabel(fc.name, fc.args, ctx.customCategories));
        const res = await executeAssistantTool(ctx.db, fc.name, fc.args, ctx.customCategories);
        links.push(...res.links);
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: { result: res.data },
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
    }

    throw new Error('Gemini 工具调用未生成最终回答');
  }

  async chatAssistant(ctx: ChatContext): Promise<string> {
    return (await this.chatAssistantRich(ctx)).reply;
  }
}
