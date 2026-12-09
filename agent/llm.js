/**
 * ============================================
 * AGENTE IA — CLIENTE LLM (OpenAI o Anthropic)
 * ============================================
 * El runner habla siempre en formato Anthropic (bloques text / tool_use /
 * tool_result). Si el proveedor es OpenAI, este archivo traduce ida y vuelta
 * a Chat Completions con tool calling. Así se cambia de proveedor sin tocar
 * nada más.
 *
 * Multi-tenant: proveedor, modelo y key salen del tenant actual
 * (tenants.config.agent_provider / agent_model / openai_api_key /
 * anthropic_api_key, las keys cifradas). Si el tenant no tiene key propia,
 * se usan las variables globales:
 *   OPENAI_API_KEY     -> usa OpenAI (la misma key de los bots de WhatsApp)
 *   ANTHROPIC_API_KEY  -> usa Anthropic
 *   AGENT_PROVIDER     -> 'openai' | 'anthropic' para forzar uno si están las dos
 *   AGENT_MODEL        -> modelo (default: gpt-4o-mini en OpenAI, claude-sonnet-5-5 en Anthropic)
 */
const axios = require('axios');
const { tenantConfig, tenantSecret } = require('../tenancy/settings');
const usoIa = require('../services/usoIa');

const KEY_VARS = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };
const SECRETOS = { openai: 'openai_api_key', anthropic: 'anthropic_api_key' };

/** { provider, model, key, keyVar } para el tenant actual (o globales si no hay tenant). */
function settings() {
  const propias = { openai: tenantSecret(SECRETOS.openai), anthropic: tenantSecret(SECRETOS.anthropic) };
  const elegido = tenantConfig('agent_provider') ||
    (propias.openai ? 'openai' : propias.anthropic ? 'anthropic' : null) ||
    process.env.AGENT_PROVIDER ||
    (process.env.OPENAI_API_KEY ? 'openai' : process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'openai');
  const provider = String(elegido).toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
  const model = tenantConfig('agent_model', 'AGENT_MODEL') || (provider === 'anthropic' ? 'claude-sonnet-5-5' : 'gpt-4o-mini');
  const key = propias[provider] || process.env[KEY_VARS[provider]] || '';
  return { provider, model, key, keyVar: KEY_VARS[provider] };
}

const RETRY_STATUS = [408, 409, 429, 500, 502, 503, 504, 529];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasKey = () => !!settings().key;

async function post(url, body, headers, PROVIDER) {
  let lastErr;
  for (let intento = 0; intento < 4; intento++) {
    try {
      const { data } = await axios.post(url, body, {
        timeout: 90 * 1000,
        headers: { 'content-type': 'application/json', ...headers },
      });
      return data;
    } catch (e) {
      lastErr = e;
      const status = e.response?.status;
      if (status && !RETRY_STATUS.includes(status)) break;
      const retryAfter = Number(e.response?.headers?.['retry-after']);
      await sleep(retryAfter ? retryAfter * 1000 : 2000 * 2 ** intento);
    }
  }
  const status = lastErr.response?.status;
  const detalle = lastErr.response?.data?.error?.message || lastErr.message;
  throw new Error(`API ${PROVIDER}${status ? ` ${status}` : ''}: ${detalle}`);
}

// ---------- Anthropic (formato nativo) ----------
function anthropic({ system, messages, tools, maxTokens }, s) {
  return post(
    'https://api.anthropic.com/v1/messages',
    { model: s.model, max_tokens: maxTokens, system, messages, ...(tools && tools.length ? { tools } : {}) },
    { 'x-api-key': s.key, 'anthropic-version': '2023-06-01' },
    s.provider
  );
}

// ---------- OpenAI (traducción) ----------
function toOpenAIMessages(system, messages) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue; }

    if (m.role === 'assistant') {
      const text = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') || null;
      const calls = m.content.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
      }));
      out.push({ role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }

    // user: resultados de herramientas y/o texto
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const content = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content });
      } else if (b.type === 'text') {
        out.push({ role: 'user', content: b.text });
      }
    }
  }
  return out;
}

function fromOpenAI(data) {
  const msg = data.choices?.[0]?.message || {};
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const c of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(c.function?.arguments || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: c.id, name: c.function?.name, input });
  }
  return {
    content,
    stop_reason: (msg.tool_calls || []).length ? 'tool_use' : 'end_turn',
    usage: { input_tokens: data.usage?.prompt_tokens || 0, output_tokens: data.usage?.completion_tokens || 0 },
  };
}

async function openai({ system, messages, tools, maxTokens }, s) {
  const data = await post(
    'https://api.openai.com/v1/chat/completions',
    {
      model: s.model,
      max_completion_tokens: maxTokens,
      messages: toOpenAIMessages(system, messages),
      // Sin herramientas (p. ej. un análisis que devuelve JSON) no se mandan tools ni tool_choice
      ...(tools && tools.length ? {
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })),
        tool_choice: 'auto',
        parallel_tool_calls: true,
      } : {}),
    },
    { Authorization: `Bearer ${s.key}` },
    s.provider
  );
  return fromOpenAI(data);
}

/** Error cuando el tenant llegó a su tope mensual de IA (no se reintenta). */
class TopeIaError extends Error {
  constructor() {
    super('El tenant llegó al tope de consumo de IA del mes');
    this.code = 'TOPE_IA';
  }
}

async function createMessage({ system, messages, tools, maxTokens = 1500, origen = 'agente' }) {
  const s = settings();
  if (!(await usoIa.puedeGastar())) throw new TopeIaError();
  const r = s.provider === 'anthropic'
    ? await anthropic({ system, messages, tools, maxTokens }, s)
    : await openai({ system, messages, tools, maxTokens }, s);
  // Medición por tenant (tokens y costo estimado): ver services/usoIa.js
  await usoIa.registrar({ origen, modelo: r.model || s.model, entrada: r.usage?.input_tokens, salida: r.usage?.output_tokens });
  return r;
}

// MODEL / PROVIDER / KEY_VAR se calculan para el tenant del contexto en cada acceso.
module.exports = {
  createMessage, hasKey, settings, TopeIaError,
  get MODEL() { return settings().model; },
  get PROVIDER() { return settings().provider; },
  get KEY_VAR() { return settings().keyVar; },
};
