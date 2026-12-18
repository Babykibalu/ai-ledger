/**
 * Worker 环境绑定（与 wrangler.jsonc / .dev.vars 对应）。
 * vars 与 secrets 在运行时都是字符串；secrets 未配置时为 undefined。
 */
export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;

  // vars
  AI_PROVIDER?: string;
  GEMINI_MODEL?: string;
  OPENAI_MODEL?: string;
  OPENAI_BASE_URL?: string;
  DAILY_AI_LIMIT?: string;

  // secrets
  APP_ACCESS_PIN?: string;
  API_BEARER_TOKEN?: string;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
}

export type AuthKind = 'bearer' | 'session';

/** Hono 泛型环境 */
export interface AppEnv {
  Bindings: Env;
  Variables: {
    authKind: AuthKind;
  };
}

export const DEFAULT_DAILY_AI_LIMIT = 50;
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
