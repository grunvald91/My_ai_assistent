// Тестовый «мир»: настоящая БД (SQLite в памяти) со схемой из tgcloud/schema.js, заглушки Telegram Bot API
// и ClaudeHub (с потоковым SSE), готовое приложение createApp и удобные «клиенты» для сценариев.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { client, BotApiError, InputFile } from '../shim/sdk.js';
import * as T from '../../tgcloud/schema.js';
import * as store from '../../tgcloud/lib/store.js';
import { createLlm } from '../../tgcloud/lib/llm.js';
import { createApp } from '../../tgcloud/lib/app.js';
import { DEFAULTS, API_BASE, NVIDIA_API_BASE } from '../../tgcloud/lib/config.js';

export const OWNER = 1001;
export const BOT_ID = 777;
export const BOT_NAME = 'testbot';

// ───────── схема из описания таблиц ─────────
const tables = Object.values(T).filter((t) => t && typeof t === 'object' && Symbol.for('drizzle:Name') in t);
const SQL_TYPE = { SQLiteInteger: 'INTEGER', SQLiteText: 'TEXT', SQLiteReal: 'REAL', SQLiteBoolean: 'INTEGER', SQLiteTextJson: 'TEXT' };

function ddl(t) {
  const cfg = getTableConfig(t);
  const cols = cfg.columns.map((c) => {
    let s = `"${c.name}" ${SQL_TYPE[c.columnType] ?? 'TEXT'}`;
    if (c.primary) s += ' PRIMARY KEY' + (c.autoIncrement ? ' AUTOINCREMENT' : '');
    if (c.notNull && !c.primary) s += ' NOT NULL';
    if (c.isUnique) s += ' UNIQUE';
    if (c.hasDefault && c.default !== undefined && !c.defaultFn) {
      const d = c.default;
      s += ' DEFAULT ' + (typeof d === 'string' ? `'${d.replace(/'/g, "''")}'` : typeof d === 'boolean' ? (d ? 1 : 0) : d);
    }
    return s;
  });
  const out = [`CREATE TABLE IF NOT EXISTS "${cfg.name}" (${cols.join(', ')})`];
  for (const ix of cfg.indexes) {
    const c = ix.config;
    out.push(`CREATE INDEX IF NOT EXISTS "${c.name}" ON "${cfg.name}" (${c.columns.map((x) => `"${x.name}"`).join(', ')})`);
  }
  return out;
}

let schemaReady = false;
export async function resetDb() {
  if (!schemaReady) {
    for (const t of tables) for (const q of ddl(t)) await client.execute(q);
    schemaReady = true;
  }
  for (const t of tables) await client.execute(`DELETE FROM "${getTableConfig(t).name}"`);
  await client.execute(`DELETE FROM sqlite_sequence`).catch(() => {});
}

// ───────── ClaudeHub ─────────
export const MODELS = [
  { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', uptime_status: 'up', max_output_tokens: 128000, supports_thinking: true, pricing: { billing_mode: 'token', price_input_per_1m_usd: 3, price_output_per_1m_usd: 15 } },
  { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', uptime_status: 'up', max_output_tokens: 128000, supports_thinking: true, pricing: { billing_mode: 'token', price_input_per_1m_usd: 15, price_output_per_1m_usd: 75 } },
  { id: 'gpt-5', display_name: 'GPT-5', uptime_status: 'up', max_output_tokens: 32000, supports_thinking: true, pricing: { billing_mode: 'token', price_input_per_1m_usd: 1.25, price_output_per_1m_usd: 10 } },
  { id: 'gemini-banana-image', display_name: 'Image', pricing: { billing_mode: 'request' } },
];

const enc = new TextEncoder();
function sseBody(text, usage) {
  const parts = text.length > 8 ? [text.slice(0, Math.ceil(text.length / 2)), text.slice(Math.ceil(text.length / 2))] : [text];
  const lines = parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
  lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`, 'data: [DONE]\n\n');
  return {
    async *[Symbol.asyncIterator]() {
      for (const l of lines) yield enc.encode(l);
    },
  };
}
// Поток в формате Anthropic (/v1/messages): сначала «размышления», потом текст.
function sseAnthropic(text, usage, { thinking = false, stop = 'end_turn' } = {}) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const half = Math.ceil(text.length / 2);
  const lines = [ev('message_start', { message: { usage: { input_tokens: usage.prompt_tokens, output_tokens: 1 } } })];
  let idx = 0;
  if (thinking) {
    lines.push(ev('content_block_start', { index: idx, content_block: { type: 'thinking' } }));
    lines.push(ev('content_block_delta', { index: idx, delta: { type: 'thinking_delta', thinking: 'Хм, сначала подумаю над задачей…' } }));
    lines.push(ev('content_block_stop', { index: idx++ }));
  }
  lines.push(ev('content_block_start', { index: idx, content_block: { type: 'text', text: '' } }));
  for (const part of text.length > 8 ? [text.slice(0, half), text.slice(half)] : [text]) lines.push(ev('content_block_delta', { index: idx, delta: { type: 'text_delta', text: part } }));
  lines.push(ev('content_block_stop', { index: idx }));
  lines.push(ev('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: usage.completion_tokens } }), ev('message_stop', {}));
  return {
    async *[Symbol.asyncIterator]() {
      for (const l of lines) yield enc.encode(l);
    },
  };
}
const jsonRes = (status, obj) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj, text: async () => JSON.stringify(obj) });

export async function createWorld({ ownerIds = [OWNER], cfg = {}, github = true, exaKey = '', yandexRaspKey = '', widgetWebhookVerified = false, nvidiaApiKey = '' } = {}) {
  await resetDb();
  const w = {
    now: 1_800_000_000, // 2027-01-15, фиксированное «сейчас»
    tg: [], // все вызовы Bot API: { method, params }
    exaCalls: [], // запросы к Exa
    exaReply: null, // ответ Exa: массив results или 'fail'
    tutuCalls: [], // MCP initialize/notification/tools/call
    tutuReply: null, // структурированный ответ Туту или 'fail'
    llmCalls: [], // тела запросов к ClaudeHub
    llmPaths: [], // путь каждого запроса (/v1/chat/completions или /v1/messages)
    llmReplies: [], // очередь ответов: строка или функция (body) => строка | { status, body }
    llmDefault: (body) => {
      // Semantic AI mock for tests, not a production route parser.
      if (String(body.messages?.[0]?.content ?? '').includes('TRANSIT_INTENT_JSON')) {
        const input = JSON.parse(body.messages.at(-1).content);
        const q = String(input.question).toLowerCase();
        const mode = ({search_etrain:'commuter',search_rail:'rail',search_bus:'bus',search_avia:'plane',search_multitransport:'mixed'})[input.previous?.mode] ?? 'commuter';
        if (q.includes('из сочи в адлер')) return JSON.stringify({
          intent: 'schedule', origin: 'Сочи', destination: 'Адлер', date: 'today', mode, next: false,
        });
        if (q.includes('из адлера на красную поляну')) return JSON.stringify({
          intent: 'schedule', origin: 'Адлер', destination: 'Красная Поляна', date: 'today', mode, next: false,
          details: q.includes('остановк') || q.includes('подробн'),
        });
        if (q.includes('завтра') && input.previous) return JSON.stringify({
          intent: 'schedule', origin: input.previous.origin, destination: input.previous.destination,
          date: 'tomorrow', mode, next: false,
        });
        if (q.includes('автобус') && q.includes('москв') && q.includes('твер')) return JSON.stringify({
          intent:'schedule',origin:'Москва',destination:'Тверь',date:q.includes('завтра')?'tomorrow':'today',mode:'bus',next:false,details:q.includes('остановк'),
        });
        if ((q.includes('самол') || q.includes('авиабилет')) && q.includes('москв') && q.includes('сочи')) return JSON.stringify({
          intent:'schedule',origin:'Москва',destination:'Сочи',date:'today',mode:'plane',next:false,details:false,
        });
        if (q.includes('добраться') && q.includes('москв') && q.includes('казань')) return JSON.stringify({
          intent:'schedule',origin:'Москва',destination:'Казань',date:'tomorrow',mode:'mixed',next:false,details:false,
        });
        if (q.includes('следующ') && input.previous) return JSON.stringify({
          intent: 'schedule', origin: input.previous.origin, destination: input.previous.destination,
          date: input.previous.date, mode, next: true,
        });
        return JSON.stringify({ intent: 'clarify', origin: '', destination: '', date: 'today', mode, next: false });
      }
      return ('Ответ на: ' + ([...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '')).slice(0, 200);
    },
    failures: new Map(), // method → очередь ошибок BotApiError
    nextMessageId: 100,
    widgetApiSupported: false,
    widgetWebhookUpdates: null,
    modelFetches: 0,
    nvidiaRequests: [],
    nvidiaCatalog: { data: [] },
    gh: { calls: [], repos: {}, prs: [], refs: [], commits: [], blobs: [], putFiles: [], dispatches: [], reruns: [], issues: [], comments: [] }, // заглушка GitHub (см. ниже)
    files: new Map(), // file_id → байты для api.getFileContent
    balance: { balance: 1234.5, currency: 'RUB' },
  };
  w.advance = (s) => (w.now += s);

  globalThis.__tg = async (method, params) => {
    w.tg.push({ method, params });
    const q = w.failures.get(method);
    if (q?.length) {
      const f = q.shift();
      if (f) throw f;
    }
    switch (method) {
      case 'getMe':
        return { id: BOT_ID, is_bot: true, username: BOT_NAME, first_name: 'Test' };
      case 'getWebhookInfo':
        return {
          url: 'https://telegram.example.test/webhook',
          allowed_updates: w.widgetWebhookUpdates ??
            (w.widgetApiSupported
              ? ['message', 'callback_query', 'widget_query', 'shared_widget_query']
              : ['message', 'callback_query']),
        };
      case 'sendWidget':
        if (!w.widgetApiSupported) return true; // older SDK: no verified Message result
        return { message_id: ++w.nextMessageId, chat: { id: params.chat_id }, widget: { chat_data: params.chat_data } };
      case 'sendMessage':
      case 'sendPhoto':
      case 'sendDocument':
        return { message_id: ++w.nextMessageId, chat: { id: params.chat_id }, date: w.now, text: params.text };
      case 'getFileContent':
        return w.files.get(params.file_id ?? params) ?? new Uint8Array([255, 216, 255, 224, 0, 16]);
      case 'sendMediaGroup':
        return params.media.map(() => ({ message_id: ++w.nextMessageId, chat: { id: params.chat_id } }));
      default:
        return true;
    }
  };

  globalThis.__fetch = async (url, opts = {}) => {
    if (url === 'https://mcp.tutu.ru/mcp') {
      const msg = JSON.parse(opts.body);
      w.tutuCalls.push(msg);
      if (w.tutuReply === 'fail') return jsonRes(503, { error: 'down' });
      if (w.tutuReply === 'stall') return new Promise(() => {});
      if (msg.method === 'initialize') return jsonRes(200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'tutu', version: '1' } } });
      if (msg.method === 'notifications/initialized') return { ok: true, status: 202 };
      if (msg.method === 'tools/call') {
        const offers = [
          { departure_at: new Date((w.now + 4200) * 1000).toISOString(), from: { name: 'Сочи' }, to: { name: 'Адлер' } },
          { departure_at: new Date((w.now + 900) * 1000).toISOString(), from: { name: 'Сочи' }, to: { name: 'Адлер' } },
          { departure_at: new Date((w.now + 7200) * 1000).toISOString(), from: { name: 'Сочи' }, to: { name: 'Адлер' } },
        ];
        return jsonRes(200, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(w.tutuReply ?? { offers, meta: { complete: true } }) }] } });
      }
      return jsonRes(400, { error: 'unknown method' });
    }
    if (url === 'https://api.exa.ai/search') {
      w.exaCalls.push({ headers: opts.headers, body: JSON.parse(opts.body) });
      if (w.exaReply === 'fail') return jsonRes(500, { error: 'boom' });
      if (w.exaReply === 'stall') return new Promise(() => {}); // Exa «завис»
      return jsonRes(200, { results: w.exaReply ?? [{ title: 'Курс рубля сегодня', url: 'https://example.com/rub', publishedDate: '2027-01-15T08:00:00Z', highlights: ['Доллар стоит 91 рубль.'] }] });
    }
    if (url.startsWith('https://api.github.com')) return fakeGithub(w, url.slice('https://api.github.com'.length), opts);
    const nvidia = url.startsWith(NVIDIA_API_BASE + '/');
    const path = url.replace(nvidia ? NVIDIA_API_BASE : API_BASE, '');
    if (nvidia) {
      w.nvidiaRequests.push({ path, authorization: opts.headers?.Authorization });
      if (path === '/v1/models') {
        return w.nvidiaCatalog ? jsonRes(200, w.nvidiaCatalog) : jsonRes(503, { error: { message: 'down' } });
      }
    }
    if (path === '/v1/models') {
      w.modelFetches++;
      return jsonRes(200, { data: MODELS });
    }
    if (path === '/v1/balance') return jsonRes(200, w.balance);
    if (path === '/v1/chat/completions') {
      const body = JSON.parse(opts.body);
      w.llmCalls.push(body);
      w.llmPaths.push(path);
      let r = w.llmReplies.length ? w.llmReplies.shift() : w.llmDefault;
      if (typeof r === 'function') r = r(body);
      if (r && typeof r === 'object' && r.stall != null) {
        // модель написала начало и «зависла» (поток больше ничего не отдаёт)
        const head = `data: ${JSON.stringify({ choices: [{ delta: { content: r.stall } }] })}\n\n`;
        return { ok: true, status: 200, headers: { get: () => null }, body: { async *[Symbol.asyncIterator]() { if (r.stall) yield enc.encode(head); await new Promise(() => {}); } } };
      }
      if (r && typeof r === 'object') return jsonRes(r.status, r.body ?? { error: { message: 'err' } });
      const usage = { prompt_tokens: 100, completion_tokens: Math.max(1, Math.ceil(String(r).length / 4)) };
      if (!body.stream) return { ...jsonRes(200, { choices: [{ message: { content: r }, finish_reason: 'stop' }], usage }) };
      return { ok: true, status: 200, headers: { get: () => null }, body: sseBody(String(r), usage) };
    }
    if (path === '/v1/messages') {
      const body = JSON.parse(opts.body);
      w.llmCalls.push(body);
      w.llmPaths.push(path);
      let r = w.llmReplies.length ? w.llmReplies.shift() : w.llmDefault;
      if (typeof r === 'function') r = r(body);
      if (r && typeof r === 'object') return jsonRes(r.status, r.body ?? { error: { message: 'err' } });
      const usage = { prompt_tokens: 100, completion_tokens: Math.max(1, Math.ceil(String(r).length / 4)) };
      if (!body.stream) return jsonRes(200, { content: [{ type: 'text', text: r }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: usage.completion_tokens } });
      return { ok: true, status: 200, headers: { get: () => null }, body: sseAnthropic(String(r), usage, { thinking: !!body.thinking }) };
    }
    return jsonRes(404, {});
  };

  const llm = createLlm({ fetch: globalThis.__fetch, apiKey: 'sk-hub-test', nvidiaApiKey, base: API_BASE, sleep: async () => {}, retries: 2, pulse: store.ping });
  const app = createApp({
    api: new Proxy({}, { get: (_, m) => (typeof m === 'string' && m !== 'then' ? (p) => globalThis.__tg(m, p ?? {}) : undefined) }),
    store,
    llm,
    cfg: { ...DEFAULTS, richMessages: false, codeViaActions: false, bgViaActions: false, ...cfg },
    now: () => w.now,
    sleep: async () => {},
    InputFile,
    fetch: globalThis.__fetch,
    ghToken: github ? 'ghp_testtoken' : '',
    selfRepo: 'grunvald91/my_ai_assistent',
    exaKey,
    yandexRaspKey,
    pulse: store.ping,
    ownerIds,
    widgetWebhookVerified,
  });
  w.app = app;
  w.store = store;

  // ───────── клиенты ─────────
  let uid = 1;
  const send = (type, payload) => app.handle(type, payload, { update: { update_id: uid++ } });
  w.dispatchRaw = send;

  const user = (id, name = 'Имя') => ({ id, is_bot: false, first_name: name });
  w.say = (text, { from = OWNER, chat = from, extra = {} } = {}) =>
    send('message', { message_id: ++w.nextMessageId, date: w.now, chat: { id: chat, type: 'private' }, from: user(from), text, ...extra });
  w.photo = (fileId, { caption, group, from = OWNER } = {}) =>
    send('message', {
      message_id: ++w.nextMessageId, date: w.now, chat: { id: from, type: 'private' }, from: user(from),
      photo: [{ file_id: fileId + '_s', width: 10, height: 10 }, { file_id: fileId, width: 100, height: 100 }],
      ...(caption ? { caption } : {}), ...(group ? { media_group_id: group } : {}),
    });
  // документ: bytes — Uint8Array/Buffer/строка (по умолчанию пустой)
  w.doc = (fileId, { name = 'файл.txt', mime = '', bytes, caption, group, from = OWNER } = {}) => {
    if (bytes !== undefined) w.files.set(fileId, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes));
    return send('message', {
      message_id: ++w.nextMessageId, date: w.now, chat: { id: from, type: 'private' }, from: user(from),
      document: { file_id: fileId, file_name: name, mime_type: mime, file_size: w.files.get(fileId)?.length ?? 0 },
      ...(caption ? { caption } : {}), ...(group ? { media_group_id: group } : {}),
    });
  };
  w.group = (text, { chat = -5001, from = 2002, title = 'Тестовая группа', replyTo, extra = {} } = {}) =>
    send('message', {
      message_id: ++w.nextMessageId, date: w.now, chat: { id: chat, type: 'supergroup', title }, from: user(from, 'Гость'), text,
      ...(replyTo ? { reply_to_message: replyTo } : {}), ...extra,
    });
  w.press = (data, { messageId = 5, chat = OWNER, from = OWNER, markup } = {}) =>
    send('callback_query', { id: 'cb' + uid, from: user(from), data, message: { message_id: messageId, chat: { id: chat, type: chat > 0 ? 'private' : 'supergroup' }, ...(markup ? { reply_markup: markup } : {}) } });

  // ───────── удобные выборки ─────────
  w.calls = (method) => w.tg.filter((c) => c.method === method).map((c) => c.params);
  w.sent = (chat) => w.calls('sendMessage').filter((p) => chat == null || p.chat_id === chat);
  w.last = (chat) => w.sent(chat).at(-1);
  w.clear = () => {
    w.tg.length = 0;
    w.llmCalls.length = 0;
    w.llmPaths.length = 0;
  };
  w.fail = (method, code, description, parameters) => {
    const q = w.failures.get(method) ?? [];
    q.push(new BotApiError(method, code, description, parameters));
    w.failures.set(method, q);
  };
  w.setGroupMode = async (chat, mode, title = 'Тестовая группа') => {
    await store.ensureChat(chat, { type: 'supergroup', title }, w.now);
    await store.updateChat(chat, { groupMode: mode });
  };
  return w;
}

export { assert };


// ───────── заглушка GitHub REST API ─────────
// w.gh.repos[full] = { default_branch, private, empty, files: { path: text } }
function fakeGithub(w, path, opts) {
  const method = opts.method ?? 'GET';
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  const g = w.gh;
  g.calls.push({ method, path, body });
  const res = (status, obj) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj, text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) });
  const [p, qs] = path.split('?');
  let m;
  if (p === '/user') return res(200, { login: 'me' });
  if (p === '/user/repos') return res(200, Object.entries(g.repos).map(([full_name, r]) => ({ full_name, private: !!r.private })));
  if (!(m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p))) return res(404, { message: 'Not Found' });
  const lookup = `${m[1]}/${m[2]}`.toLowerCase();
  const key = Object.keys(g.repos).find((k) => k.toLowerCase() === lookup);
  if (!key) return res(404, { message: 'Not Found' });
  const repo = g.repos[key];
  const rest = m[3] ?? '';
  if (rest === '') return res(200, { full_name: repo.canonical ?? key, private: !!repo.private, default_branch: repo.default_branch ?? 'main' });
  if (/^\/collaborators\/[^/]+\/permission$/.test(rest)) return res(200, { permission: repo.agentPermission ?? 'write' });
  if (/^\/commits\/[^/]+\/statuses$/.test(rest)) return res(200, repo.statuses ?? []);
  const filesOf = (branch) => repo.branchFiles?.[branch] ?? repo.files;
  if (rest.startsWith('/git/trees/')) {
    if (repo.empty) return res(409, { message: 'Git Repository is empty.' });
    const br = decodeURIComponent(rest.slice('/git/trees/'.length).split('?')[0]);
    return res(200, { truncated: false, tree: Object.entries(filesOf(br)).map(([path, c]) => ({ path, type: 'blob', size: c.length, sha: createHash('sha1').update(c).digest('hex') })) });
  }
  if (rest.startsWith('/branches')) return res(200, [{ name: 'main' }, ...Object.keys(repo.branchFiles ?? {}).map((name) => ({ name }))]);
  if ((m = /^\/contents\/(.+)$/.exec(rest))) {
    const file = decodeURIComponent(m[1]);
    if (method === 'PUT') {
      g.putFiles.push({ repo: key, path: file, content: Buffer.from(body.content, 'base64').toString('utf8'), message: body.message });
      repo.empty = false;
      repo.files[file] = Buffer.from(body.content, 'base64').toString('utf8');
      return res(201, {});
    }
    const files = filesOf(new URLSearchParams(qs ?? '').get('ref'));
    return files[file] === undefined ? res(404, { message: 'Not Found' }) : res(200, files[file]);
  }
  if (rest.startsWith('/git/ref/heads/')) return res(200, { object: { sha: 'base-sha' } });
  if (rest.startsWith('/git/commits/base-sha')) return res(200, { tree: { sha: 'base-tree' } });
  if (rest === '/git/blobs') {
    g.blobs.push(body.content);
    return res(201, { sha: 'blob-' + g.blobs.length });
  }
  if (rest === '/git/trees') return res(201, { sha: 'tree-1', _entries: body.tree });
  if (rest === '/git/commits') {
    g.commits.push({ repo: key, message: body.message, parents: body.parents, tree: body.tree });
    return res(201, { sha: 'abcdef1234567' });
  }
  if (rest === '/git/refs' && method === 'POST') {
    if (g.refs.some((r) => r.repo === key && r.ref === body.ref)) return res(422, { message: 'Reference already exists' });
    g.refs.push({ repo: key, ref: body.ref, sha: body.sha, kind: 'create' });
    return res(201, {});
  }
  if (rest.startsWith('/git/refs/heads/') && method === 'PATCH') {
    g.refs.push({ repo: key, ref: 'refs/heads/' + rest.slice('/git/refs/heads/'.length), sha: body.sha, kind: 'update' });
    return res(200, {});
  }
  // ── Superagent Issues
  if (rest === '/issues' && method === 'POST') {
    if (repo.issuesDenied) return res(403, { message: 'Forbidden' });
    const number = g.issues.length + 300;
    g.issues.push({ repo: key, number, title: body.title, body: body.body });
    return res(201, { number, html_url: 'https://github.com/' + key + '/issues/' + number });
  }
  if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest)) && method === 'GET') {
    return res(200, g.comments.filter((c) => c.issue === Number(m[1])));
  }
  // ── Actions
  if (rest.startsWith('/actions/workflows') && method === 'GET' && rest.includes('/runs')) {
    const id = Number(/workflows\/(\d+)\/runs/.exec(rest)[1]);
    const r = (repo.runs ?? []).filter((x) => x.workflow_id === id);
    return res(200, { workflow_runs: g.dispatches.length ? r : [] });
  }
  if (rest.startsWith('/actions/workflows') && method === 'GET') return repo.actionsDenied ? res(403, { message: 'Resource not accessible by personal access token' }) : res(200, { workflows: repo.workflows ?? [] });
  if ((m = /^\/actions\/workflows\/([\w.%-]+)\/dispatches$/.exec(rest))) {
    if (repo.actionsDenied) return res(403, { message: 'Resource not accessible by personal access token' });
    if (repo.dispatchFails) return res(422, { message: repo.dispatchFails });
    g.dispatches.push({ repo: key, workflow: /^\d+$/.test(m[1]) ? Number(m[1]) : decodeURIComponent(m[1]), ref: body.ref, inputs: body.inputs });
    return res(204, null);
  }
  if (rest.startsWith('/actions/runs') && method === 'GET' && rest.endsWith('/jobs')) return res(200, { jobs: repo.jobs ?? [] });
  if (rest.startsWith('/actions/runs') && method === 'GET') return repo.actionsDenied ? res(403, { message: 'Resource not accessible by personal access token' }) : res(200, { workflow_runs: repo.runs ?? [] });
  if ((m = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest))) {
    g.reruns.push({ repo: key, run: Number(m[1]) });
    return res(201, {});
  }
  if (/^\/pulls\/[1-9][0-9]*$/.test(rest) && method === 'GET') {
    const number = Number(rest.split('/')[2]);
    return res(200, repo.pullStatuses?.[number] ?? { state: 'open', merged: false, draft: false, html_url: 'https://github.com/' + key + '/pull/' + number });
  }
  if (rest === '/pulls' && method === 'GET') {
    const head = decodeURIComponent(/head=([^&]*)/.exec(qs ?? '')?.[1] ?? '').split(':')[1];
    const i = g.prs.findIndex((p) => p.repo === key && p.head === head);
    return res(200, i >= 0 ? [{ html_url: `https://github.com/${key}/pull/${i + 1}` }] : []);
  }
  if (rest === '/pulls') {
    if (repo.prFails) return res(422, { message: 'PR failed' });
    if (g.prs.some((p) => p.repo === key && p.head === body.head && p.base === body.base)) return res(422, { message: 'A pull request already exists for this branch' });
    g.prs.push({ repo: key, ...body });
    return res(201, { html_url: `https://github.com/${key}/pull/${g.prs.length}` });
  }
  return res(404, { message: 'Not Found: ' + rest });
}
