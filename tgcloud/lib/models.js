// models.js — что считать чат-моделью, как группировать и какую брать по умолчанию.
// Чистый модуль. Каталог ClaudeHub (GET /v1/models) содержит и картинки/видео/эмбеддинги —
// в /model их показывать не нужно: бот отвечает только текстом.

import { MODEL_PREFERENCE, NVIDIA_MAX_TOKENS, NVIDIA_MODEL_PREFIX } from './config.js';

const NOT_CHAT = /embedding|image|veo|banana|tts|whisper|moderation|rerank/i;

export function isChatModel(m) {
  const id = String(m?.id ?? '');
  if (!id || NOT_CHAT.test(id)) return false;
  if (m.supports_streaming === false) return false;
  const mode = m.pricing?.billing_mode;
  if (mode && mode !== 'token') return false; // «за запрос» — это генерация картинок/видео
  return true;
}

const PROVIDERS = [
  ['Claude', /^claude/i],
  ['GPT', /^gpt/i],
  ['Gemini', /^gemini/i],
  ['DeepSeek', /^deepseek/i],
  ['Grok', /^grok/i],
  ['Kimi', /^kimi/i],
  ['Qwen', /^qwen/i],
  ['GLM', /^glm/i],
];
export const PROVIDER_ORDER = [...PROVIDERS.map((p) => p[0]), 'Другие', 'NVIDIA'];

// /v1/models mixes inference APIs and usually omits model_type. These catalog
// IDs have a chat-completions API. Only show them while NVIDIA lists them.
const NVIDIA_CHAT_IDS = new Set([
  'minimaxai/minimax-m3.1-flash',
  'mistralai/mistral-large-4-1t-a52b',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'poolside/laguna-xs-2.1',
  'stepfun-ai/step-5-preview',
]);

export function isNvidiaModel(id) {
  return typeof id === 'string' && id.startsWith(NVIDIA_MODEL_PREFIX);
}

export function providerOf(id) {
  if (isNvidiaModel(id)) return 'NVIDIA';
  for (const [name, re] of PROVIDERS) if (re.test(id)) return name;
  return 'Другие';
}

/** Ответ /v1/models → компактный отсортированный список только чат-моделей. */
export function normalizeModels(list) {
  const out = [];
  for (const m of list || []) {
    if (!isChatModel(m)) continue;
    const nvidia = isNvidiaModel(m.id);
    out.push({
      id: m.id,
      name: m.display_name || m.name || m.id,
      provider: providerOf(m.id),
      down: m.uptime_status === 'down',
      priceIn: nvidia ? 0 : m.pricing?.price_input_per_1m_usd ?? null,
      priceOut: nvidia ? 0 : m.pricing?.price_output_per_1m_usd ?? null,
      ctx: m.context_length ?? m.context_window ?? null,
      vision: !!m.supports_vision,
      maxOut: m.max_output_tokens ?? m.max_completion_tokens ?? (nvidia ? NVIDIA_MAX_TOKENS : null),
      thinking: !nvidia && !!(m.supports_thinking ?? m.capabilities?.thinking),
    });
  }
  out.sort((a, b) => {
    const pa = PROVIDER_ORDER.indexOf(a.provider);
    const pb = PROVIDER_ORDER.indexOf(b.provider);
    if (pa !== pb) return pa - pb;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0; // новые версии выше
  });
  return out;
}

export function normalizeNvidiaModels(list) {
  return normalizeModels(list.filter((m) => NVIDIA_CHAT_IDS.has(m?.id)).map((m) => ({
    ...m,
    id: NVIDIA_MODEL_PREFIX + m.id,
    display_name: m.display_name || m.id,
    supports_vision: m.supports_vision ?? m.model_type === 'vlm',
  })));
}

/** Модель по умолчанию: первая из списка предпочтений, что есть и не «лежит»; иначе любая живая. */
export function pickDefault(models, preference = MODEL_PREFERENCE) {
  for (const id of preference) {
    const m = models.find((x) => x.id === id && !x.down);
    if (m) return m.id;
  }
  const alive = models.find((m) => !m.down);
  return (alive ?? models[0])?.id ?? preference[0];
}

export function priceLabel(m) {
  if (isNvidiaModel(m?.id)) return 'пробный доступ';
  if (!m || m.priceIn == null) return '';
  const f = (n) => (n >= 10 ? String(Math.round(n)) : String(Math.round(n * 100) / 100));
  return m.priceOut != null && m.priceOut !== m.priceIn
    ? `$${f(m.priceIn)}/${f(m.priceOut)} за 1M`
    : `$${f(m.priceIn)} за 1M`;
}

/** Стоимость запроса в USD по тарифу модели (0, если цены неизвестны). */
export function costUsd(model, tokensIn, tokensOut) {
  if (!model || model.priceIn == null) return 0;
  return (tokensIn * model.priceIn + tokensOut * (model.priceOut ?? model.priceIn)) / 1e6;
}

/**
 * Похожие модели на замену упавшей: живые, близкие по цене, по одной от провайдера (разные провайдеры падают не одновременно).
 * avoid — id моделей, которые только что тоже падали.
 */
export function alternatives(models, failedId, { avoid = new Set(), count = 3 } = {}) {
  const base = models.find((m) => m.id === failedId);
  const price = (m) => m?.priceOut ?? m?.priceIn ?? 0;
  const dist = (m) => (price(base) > 0 && price(m) > 0 ? Math.abs(Math.log(price(m) / price(base))) : 5);
  const pref = (m) => {
    const i = MODEL_PREFERENCE.indexOf(m.id);
    return i < 0 ? 99 : i;
  };
  const pool = models
    .filter((m) => !m.down && m.id !== failedId && !avoid.has(m.id))
    .sort((a, b) => dist(a) - dist(b) || pref(a) - pref(b));
  const out = [];
  const seen = new Set([providerOf(failedId)]);
  for (const m of pool) {
    if (out.length >= count) break;
    if (seen.has(m.provider)) continue;
    seen.add(m.provider);
    out.push(m);
  }
  for (const m of pool) {
    if (out.length >= count) break;
    if (!out.includes(m)) out.push(m);
  }
  return out;
}
