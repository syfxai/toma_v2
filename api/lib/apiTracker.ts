import { GoogleGenAI } from '@google/genai';
import {
  fetchWithTimeout,
  getGeminiModels,
  getGroqChatModels,
  getGroqReasoningEffort,
  withTimeout,
} from './aiClient';

export interface ApiCallLog {
  id: string;
  timestamp: string;
  endpoint: string;
  model: string;
  status: number;
  durationMs: number;
  error?: string;
}

export interface ServiceHealth {
  name: string;
  provider: 'Groq' | 'Google Gemini';
  model: string;
  status: 'healthy' | 'degraded' | 'down' | 'untested';
  latencyMs?: number;
  lastChecked?: string;
  message?: string;
}

interface ApiMetrics {
  totalCalls: number;
  successCalls: number;
  failedCalls: number;
  avgLatencyMs: number;
  endpointStats: Record<string, { calls: number; errors: number; avgLatency: number }>;
}

const callLogs: ApiCallLog[] = [];
const MAX_LOGS = 50;

let metrics: ApiMetrics = {
  totalCalls: 0,
  successCalls: 0,
  failedCalls: 0,
  avgLatencyMs: 0,
  endpointStats: {},
};

export function recordApiCall(
  endpoint: string,
  model: string,
  status: number,
  durationMs: number,
  error?: string
) {
  metrics.totalCalls += 1;
  if (status >= 200 && status < 400) {
    metrics.successCalls += 1;
  } else {
    metrics.failedCalls += 1;
  }

  // Rolling average latency
  metrics.avgLatencyMs = Math.round(
    ((metrics.avgLatencyMs * (metrics.totalCalls - 1)) + durationMs) / metrics.totalCalls
  );

  if (!metrics.endpointStats[endpoint]) {
    metrics.endpointStats[endpoint] = { calls: 0, errors: 0, avgLatency: 0 };
  }
  const ep = metrics.endpointStats[endpoint];
  ep.calls += 1;
  if (status >= 400) ep.errors += 1;
  ep.avgLatency = Math.round(((ep.avgLatency * (ep.calls - 1)) + durationMs) / ep.calls);

  const log: ApiCallLog = {
    id: Math.random().toString(36).substring(2, 9),
    timestamp: new Date().toISOString(),
    endpoint,
    model,
    status,
    durationMs,
    error: error ? error.substring(0, 200) : undefined,
  };

  callLogs.unshift(log);
  if (callLogs.length > MAX_LOGS) {
    callLogs.pop();
  }
}

export function getApiMetrics() {
  return {
    metrics,
    logs: callLogs,
  };
}

const HEALTH_TIMEOUT_MS = 8000;

async function pingGemini(apiKey: string, model: string): Promise<{ ok: boolean; latencyMs: number; message: string; status: 'healthy' | 'degraded' | 'down' }> {
  const t0 = Date.now();
  try {
    const ai = new GoogleGenAI({ apiKey });
    const resp = await withTimeout(
      ai.models.generateContent({
        model,
        contents: 'ping',
      }),
      HEALTH_TIMEOUT_MS,
      `Gemini ${model}`
    );
    const latencyMs = Date.now() - t0;
    if (resp.text) {
      return { ok: true, latencyMs, status: 'healthy', message: 'Berfungsi dengan pantas' };
    }
    return { ok: false, latencyMs, status: 'degraded', message: 'Respons kosong diterima' };
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      status: 'down',
      message: err?.message || 'Gagal menghubungi Gemini',
    };
  }
}

export async function checkAllApiHealth(): Promise<ServiceHealth[]> {
  const results: ServiceHealth[] = [];
  const groqKey = process.env.GROQ_API_KEY;
  const groqChatModel = getGroqChatModels()[0];
  const geminiKey = process.env.GEMINI_API_KEY;
  const geminiModel = getGeminiModels()[0];

  // 1. Check Groq Chat
  if (!groqKey) {
    results.push({
      name: 'Chef Toma Chat',
      provider: 'Groq',
      model: groqChatModel,
      status: 'down',
      message: 'GROQ_API_KEY tidak dijumpai',
    });
  } else {
    const t0 = Date.now();
    try {
      const reasoningEffort = getGroqReasoningEffort(groqChatModel);
      const body: Record<string, any> = {
        model: groqChatModel,
        messages: [{ role: 'user', content: 'ping' }],
        max_completion_tokens: 16,
      };
      if (reasoningEffort) {
        body.reasoning_effort = reasoningEffort;
      }

      const res = await fetchWithTimeout(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        HEALTH_TIMEOUT_MS
      );

      const latency = Date.now() - t0;
      if (res.ok) {
        results.push({
          name: 'Chef Toma Chat',
          provider: 'Groq',
          model: groqChatModel,
          status: 'healthy',
          latencyMs: latency,
          lastChecked: new Date().toISOString(),
          message: 'Berfungsi dengan lancar',
        });
      } else {
        const errData = await res.json().catch(() => null);
        results.push({
          name: 'Chef Toma Chat',
          provider: 'Groq',
          model: groqChatModel,
          status: 'down',
          latencyMs: latency,
          lastChecked: new Date().toISOString(),
          message: errData?.error?.message || `HTTP ${res.status}`,
        });
      }
    } catch (err: any) {
      results.push({
        name: 'Chef Toma Chat',
        provider: 'Groq',
        model: groqChatModel,
        status: 'down',
        latencyMs: Date.now() - t0,
        lastChecked: new Date().toISOString(),
        message: err?.message || 'Gagal menghubungi Groq',
      });
    }
  }

  // 2. Check Groq Whisper (Voice Transcription)
  if (!groqKey) {
    results.push({
      name: 'Transkripsi Suara (Whisper)',
      provider: 'Groq',
      model: 'whisper-large-v3-turbo',
      status: 'down',
      message: 'GROQ_API_KEY tidak dijumpai',
    });
  } else {
    const t0 = Date.now();
    try {
      const res = await fetchWithTimeout(
        'https://api.groq.com/openai/v1/models/whisper-large-v3-turbo',
        {
          headers: { Authorization: `Bearer ${groqKey}` },
        },
        HEALTH_TIMEOUT_MS
      );
      const latency = Date.now() - t0;
      if (res.ok) {
        results.push({
          name: 'Transkripsi Suara (Whisper)',
          provider: 'Groq',
          model: 'whisper-large-v3-turbo',
          status: 'healthy',
          latencyMs: latency,
          lastChecked: new Date().toISOString(),
          message: 'Model tersedia & sedia digunakan',
        });
      } else {
        results.push({
          name: 'Transkripsi Suara (Whisper)',
          provider: 'Groq',
          model: 'whisper-large-v3-turbo',
          status: 'degraded',
          latencyMs: latency,
          lastChecked: new Date().toISOString(),
          message: `Model status HTTP ${res.status}`,
        });
      }
    } catch (err: any) {
      results.push({
        name: 'Transkripsi Suara (Whisper)',
        provider: 'Groq',
        model: 'whisper-large-v3-turbo',
        status: 'down',
        latencyMs: Date.now() - t0,
        lastChecked: new Date().toISOString(),
        message: err?.message || 'Gagal menghubungi model audio',
      });
    }
  }

  // 3. Check Gemini Recipe Generator
  let primaryGeminiCheck: { ok: boolean; latencyMs: number; message: string; status: 'healthy' | 'degraded' | 'down' } | null = null;
  if (!geminiKey) {
    results.push({
      name: 'Penjana Resepi AI',
      provider: 'Google Gemini',
      model: geminiModel,
      status: 'down',
      message: 'GEMINI_API_KEY tidak dijumpai',
    });
  } else {
    primaryGeminiCheck = await pingGemini(geminiKey, geminiModel);
    results.push({
      name: 'Penjana Resepi AI',
      provider: 'Google Gemini',
      model: geminiModel,
      status: primaryGeminiCheck.status,
      latencyMs: primaryGeminiCheck.latencyMs,
      lastChecked: new Date().toISOString(),
      message: primaryGeminiCheck.message,
    });
  }

  // 4. Check Gemini Translator
  const translateKey = process.env.GEMINI_API_KEY_TRANSLATE || geminiKey;
  if (!translateKey) {
    results.push({
      name: 'Penterjemah Bahasa',
      provider: 'Google Gemini',
      model: geminiModel,
      status: 'down',
      message: 'Kunci API terjemahan tidak dijumpai',
    });
  } else if (process.env.GEMINI_API_KEY_TRANSLATE && process.env.GEMINI_API_KEY_TRANSLATE !== geminiKey) {
    const translateCheck = await pingGemini(translateKey, geminiModel);
    results.push({
      name: 'Penterjemah Bahasa',
      provider: 'Google Gemini',
      model: geminiModel,
      status: translateCheck.status,
      latencyMs: translateCheck.latencyMs,
      lastChecked: new Date().toISOString(),
      message: translateCheck.message,
    });
  } else {
    results.push({
      name: 'Penterjemah Bahasa',
      provider: 'Google Gemini',
      model: geminiModel,
      status: primaryGeminiCheck?.status === 'healthy' ? 'healthy' : 'degraded',
      latencyMs: primaryGeminiCheck?.latencyMs,
      lastChecked: new Date().toISOString(),
      message: `Berkongsi enjin ${geminiModel}`,
    });
  }

  return results;
}
