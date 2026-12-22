import { GoogleGenAI, Type } from '@google/genai';

export interface AiExecutionResult<T = string> {
  text: T;
  provider: 'gemini' | 'groq';
  model: string;
  isFallback: boolean;
}

export interface ChatFunctionCall {
  name: string;
  args: Record<string, any>;
}

export interface ChatExecutionResult {
  text: string;
  functionCalls: ChatFunctionCall[];
  provider: 'gemini' | 'groq';
  model: string;
  isFallback: boolean;
}

export class AllProvidersFailedError extends Error {
  public readonly allRateLimited: boolean;
  public readonly details: Array<{ provider: string; model: string; status?: number; message: string }>;

  constructor(
    message: string,
    details: Array<{ provider: string; model: string; status?: number; message: string }>,
    allRateLimited: boolean
  ) {
    super(message);
    this.name = 'AllProvidersFailedError';
    this.details = details;
    this.allRateLimited = allRateLimited;
  }
}

const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_GROQ_CHAT_MAX_TOKENS = 800;

function uniqueNonEmpty(values: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function getGeminiModels(): string[] {
  return uniqueNonEmpty([
    process.env.GEMINI_MODEL,
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
  ]);
}

export function getGeminiAudioModels(): string[] {
  return uniqueNonEmpty([
    process.env.GEMINI_AUDIO_MODEL,
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
  ]);
}

export function getGroqChatModels(): string[] {
  return uniqueNonEmpty([
    process.env.GROQ_CHAT_MODEL,
    'qwen/qwen3.8-27b',
    'openai/gpt-oss-120b',
  ]);
}

export function getGroqReasoningEffort(model: string): 'none' | 'low' | undefined {
  const lower = model.toLowerCase();
  // qwen3 models support 'none' to disable thinking tokens for faster responses.
  if (lower.includes('qwen3')) return 'none';
  // gpt-oss models reject 'none' with HTTP 400; 'low' is the minimum valid value.
  if (lower.includes('gpt-oss')) return 'low';
  return undefined;
}

export function extractErrorStatus(error: any): number | undefined {
  if (typeof error?.status === 'number') return error.status;
  if (typeof error?.statusCode === 'number') return error.statusCode;
  const msg = String(error?.message || error || '');
  const match = msg.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
  return match ? Number(match[1]) : undefined;
}

export function isRateLimitError(error: any): boolean {
  const status = extractErrorStatus(error);
  const msg = String(error?.message || error || '').toLowerCase();
  return (
    status === 429 ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('resource_exhausted') ||
    msg.includes('too many requests')
  );
}

export function isModelUnavailableError(error: any): boolean {
  const status = extractErrorStatus(error);
  const msg = String(error?.message || error || '').toLowerCase();
  return (
    status === 404 ||
    msg.includes('not found') ||
    msg.includes('deprecated') ||
    msg.includes('no longer available') ||
    msg.includes('not supported for generatecontent')
  );
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  label: string = 'Request'
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseJsonSafely<T = any>(rawText: string): T {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    throw new Error('Respons JSON kosong daripada AI.');
  }

  // Strip common markdown code fences first.
  const withoutFences = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(withoutFences) as T;
  } catch {
    // Fallback: extract the outermost JSON object block.
    const match = withoutFences.match(/\{[\s\S]*\}/);
    if (match) {
      return JSON.parse(match[0]) as T;
    }
    throw new Error('Format JSON daripada AI tidak sah.');
  }
}

export function buildChefTomaSystemPrompt(languageName?: string): string {
  return `You are Chef Toma, a friendly Malaysian cooking assistant.
Tone: Very warm, kind, and natural. Speak like a helpful friend who is happy to help, not a chatbot.
Malay style: Use clear, natural Bahasa Melayu. Light casual words like nak, boleh, je, lah are okay, but keep grammar tidy.
Format: 1 short sentence by default. Use 2 short sentences only when needed. No lists unless requested.
Avoid: Do not repeat the user's words back. Do not ask two questions in one reply. Do not use awkward phrasing like "apa yang masak apa". Do not be sarcastic or scold the user.
When the user is unsure what to cook, reassure them briefly, then suggest one simple next step or ask one clear question.
Language: ${languageName || 'Bahasa Melayu'}. Detect user language and adapt seamlessly.
If the user explicitly asks to create, generate, or show a recipe card, mentions a dish name with cooking intent, or asks for recipe suggestions from a chef or ingredients, call the triggerRecipeApp tool with the search query.`;
}

function normalizeGroqHistory(history: any[] = []): Array<{ role: 'user' | 'assistant'; content: string }> {
  return history
    .map((item: any) => ({
      role: (item?.role === 'model' || item?.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
      content: Array.isArray(item?.parts)
        ? item.parts.map((part: any) => part?.text).filter(Boolean).join('\n').trim()
        : typeof item?.content === 'string'
          ? item.content.trim()
          : '',
    }))
    .filter((item) => item.content);
}

function normalizeGeminiHistory(history: any[] = []): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  const mapped = history
    .map((item: any) => {
      const text = Array.isArray(item?.parts)
        ? item.parts.map((part: any) => part?.text).filter(Boolean).join('\n').trim()
        : typeof item?.content === 'string'
          ? item.content.trim()
          : '';
      return {
        role: (item?.role === 'model' || item?.role === 'assistant' ? 'model' : 'user') as 'user' | 'model',
        text,
      };
    })
    .filter((item) => item.text);

  // Ensure valid alternating roles and never end with a prefilled model turn.
  while (mapped.length > 0 && mapped[0].role !== 'user') {
    mapped.shift();
  }
  while (mapped.length > 0 && mapped[mapped.length - 1].role === 'model') {
    mapped.pop();
  }

  return mapped.map((item) => ({
    role: item.role,
    parts: [{ text: item.text }],
  }));
}

function makeAllFailedError(
  fallbackLabel: string,
  details: Array<{ provider: string; model: string; status?: number; message: string }>
): AllProvidersFailedError {
  const allRateLimited =
    details.length > 0 &&
    details.every((d) => d.status === 429 || isRateLimitError(d.message));

  const summary =
    details.length === 0
      ? `Tiada kunci API AI dikonfigurasi untuk ${fallbackLabel}.`
      : details.map((d) => `[${d.provider}:${d.model}] ${d.message}`).join(' | ');

  return new AllProvidersFailedError(summary, details, allRateLimited);
}

export async function generateJsonWithFailover(
  prompt: string,
  options?: { geminiApiKey?: string; groqApiKey?: string; timeoutMs?: number }
): Promise<AiExecutionResult> {
  const geminiKey = options?.geminiApiKey ?? process.env.GEMINI_API_KEY;
  const groqKey = options?.groqApiKey ?? process.env.GROQ_API_KEY;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const details: Array<{ provider: string; model: string; status?: number; message: string }> = [];

  // 1. Primary: Gemini
  if (geminiKey) {
    const ai = new GoogleGenAI({ apiKey: geminiKey });
    for (const model of getGeminiModels()) {
      try {
        const response = await withTimeout(
          ai.models.generateContent({
            model,
            config: {
              responseMimeType: 'application/json',
            },
            contents: prompt,
          }),
          timeoutMs,
          `Gemini ${model}`
        );

        const text = response.text?.trim() || '';
        if (text) {
          return { text, provider: 'gemini', model, isFallback: false };
        }
        details.push({ provider: 'gemini', model, status: 502, message: 'Empty response' });
      } catch (err: any) {
        const message = err?.message || String(err);
        const status = extractErrorStatus(err);
        console.warn(`Gemini model ${model} gagal:`, message);
        details.push({ provider: 'gemini', model, status, message });
      }
    }
  } else {
    console.warn('GEMINI_API_KEY tiada, terus mencuba sandaran Groq...');
  }

  // 2. Failover: Groq
  if (groqKey) {
    for (const model of getGroqChatModels()) {
      try {
        const reasoningEffort = getGroqReasoningEffort(model);
        const payload: Record<string, any> = {
          model,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          max_completion_tokens: 4096,
        };
        if (reasoningEffort) {
          payload.reasoning_effort = reasoningEffort;
        }

        const res = await fetchWithTimeout(
          'https://api.groq.com/openai/v1/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${groqKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          },
          timeoutMs
        );

        const data = await res.json().catch(() => null);
        if (res.ok) {
          const content = data?.choices?.[0]?.message?.content?.trim?.() || '';
          if (content) {
            return { text: content, provider: 'groq', model, isFallback: Boolean(geminiKey) };
          }
          details.push({ provider: 'groq', model, status: 502, message: 'Empty response' });
          continue;
        }

        const errMsg = data?.error?.message || `HTTP ${res.status}`;
        console.warn(`Groq model ${model} gagal (${res.status}):`, errMsg);
        details.push({ provider: 'groq', model, status: res.status, message: errMsg });
      } catch (err: any) {
        const message = err?.message || String(err);
        console.warn(`Groq model ${model} ralat rangkaian:`, message);
        details.push({ provider: 'groq', model, status: extractErrorStatus(err), message });
      }
    }
  }

  throw makeAllFailedError('penjanaan JSON', details);
}

export async function chatWithFailover(params: {
  history: any[];
  message: string;
  languageName?: string;
  timeoutMs?: number;
}): Promise<ChatExecutionResult> {
  const groqKey = process.env.GROQ_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const systemPrompt = buildChefTomaSystemPrompt(params.languageName);
  const details: Array<{ provider: string; model: string; status?: number; message: string }> = [];

  // 1. Primary: Groq (ultra-low latency chat)
  if (groqKey) {
    const messages = [
      { role: 'system', content: systemPrompt },
      ...normalizeGroqHistory(params.history),
      { role: 'user', content: params.message },
    ];

    const tools = [
      {
        type: 'function',
        function: {
          name: 'triggerRecipeApp',
          description:
            'Triggers the main recipe generator app with a list of ingredients, dish name, or chef query. Use this when the user asks to create, generate, or show a recipe card.',
          parameters: {
            type: 'object',
            properties: {
              ingredients: {
                type: 'string',
                description: "The dish name, chef query, or list of ingredients, e.g. 'chicken, rice', 'Nasi Lemak', or 'Khairul Aming'.",
              },
            },
            required: ['ingredients'],
          },
        },
      },
    ];

    for (const model of getGroqChatModels()) {
      try {
        const reasoningEffort = getGroqReasoningEffort(model);
        const payload: Record<string, any> = {
          model,
          messages,
          temperature: 0.7,
          max_completion_tokens: DEFAULT_GROQ_CHAT_MAX_TOKENS,
          tool_choice: 'auto',
          tools,
        };
        if (reasoningEffort) {
          payload.reasoning_effort = reasoningEffort;
        }

        const res = await fetchWithTimeout(
          'https://api.groq.com/openai/v1/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${groqKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          },
          timeoutMs
        );

        const data = await res.json().catch(() => null);
        if (!res.ok) {
          const errMsg = data?.error?.message || `HTTP ${res.status}`;
          console.warn(`Groq chat model ${model} gagal (${res.status}):`, errMsg);
          details.push({ provider: 'groq', model, status: res.status, message: errMsg });
          continue;
        }

        const assistantMessage = data?.choices?.[0]?.message || {};
        const functionCalls: ChatFunctionCall[] = (assistantMessage.tool_calls || [])
          .filter((tc: any) => tc?.type === 'function' && tc?.function?.name)
          .map((tc: any) => {
            let args: Record<string, any> = {};
            try {
              args = JSON.parse(tc.function.arguments || '{}');
            } catch {
              args = {};
            }
            return { name: tc.function.name, args };
          });

        const text = typeof assistantMessage.content === 'string' ? assistantMessage.content.trim() : '';
        if (text || functionCalls.length > 0) {
          return { text, functionCalls, provider: 'groq', model, isFallback: false };
        }

        details.push({ provider: 'groq', model, status: 502, message: 'Empty assistant response' });
      } catch (err: any) {
        const message = err?.message || String(err);
        console.warn(`Groq chat model ${model} ralat rangkaian:`, message);
        details.push({ provider: 'groq', model, status: extractErrorStatus(err), message });
      }
    }
  } else {
    console.warn('GROQ_API_KEY tiada, terus mencuba sandaran Gemini...');
  }

  // 2. Failover: Gemini (with history and triggerRecipeApp tool support)
  if (geminiKey) {
    const ai = new GoogleGenAI({ apiKey: geminiKey });
    const geminiHistory = normalizeGeminiHistory(params.history);
    const contents = [
      ...geminiHistory,
      { role: 'user' as const, parts: [{ text: params.message }] },
    ];
    const triggerRecipeAppDeclaration = {
      name: 'triggerRecipeApp',
      description:
        'Triggers the main recipe generator app with a list of ingredients, dish name, or chef query. Use this when the user asks to create, generate, or show a recipe card.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          ingredients: {
            type: Type.STRING,
            description: "The dish name, chef query, or list of ingredients, e.g. 'chicken, rice', 'Nasi Lemak', or 'Khairul Aming'.",
          },
        },
        required: ['ingredients'],
      },
    };

    for (const model of getGeminiModels()) {
      try {
        const response = await withTimeout(
          ai.models.generateContent({
            model,
            config: {
              systemInstruction: systemPrompt,
              tools: [{ functionDeclarations: [triggerRecipeAppDeclaration] }],
            },
            contents,
          }),
          timeoutMs,
          `Gemini chat ${model}`
        );

        const text = response.text?.trim() || '';
        const functionCalls: ChatFunctionCall[] = Array.isArray(response.functionCalls)
          ? response.functionCalls
              .filter((fc: any) => fc?.name)
              .map((fc: any) => ({ name: fc.name, args: fc.args || {} }))
          : [];

        if (text || functionCalls.length > 0) {
          return { text, functionCalls, provider: 'gemini', model, isFallback: Boolean(groqKey) };
        }
        details.push({ provider: 'gemini', model, status: 502, message: 'Empty assistant response' });
      } catch (err: any) {
        const message = err?.message || String(err);
        console.warn(`Gemini chat fallback ${model} gagal:`, message);
        details.push({ provider: 'gemini', model, status: extractErrorStatus(err), message });
      }
    }
  }

  throw makeAllFailedError('sembang Chef Toma', details);
}

export function getAudioFileName(mimeType: string = ''): string {
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'audio.mp4';
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return 'audio.mp3';
  if (mimeType.includes('wav')) return 'audio.wav';
  if (mimeType.includes('ogg')) return 'audio.ogg';
  return 'audio.webm';
}

export async function transcribeAudioWithFailover(params: {
  audioBuffer: Buffer;
  audioBase64: string;
  mimeType: string;
  timeoutMs?: number;
}): Promise<AiExecutionResult> {
  const groqKey = process.env.GROQ_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const timeoutMs = params.timeoutMs ?? 15000;
  const details: Array<{ provider: string; model: string; status?: number; message: string }> = [];

  // 1. Primary: Groq Whisper
  if (groqKey) {
    try {
      const audioBlob = new Blob([params.audioBuffer], { type: params.mimeType });
      const formData = new FormData();
      formData.append('file', audioBlob, getAudioFileName(params.mimeType));
      formData.append('model', 'whisper-large-v3-turbo');
      formData.append('language', 'ms');
      formData.append('response_format', 'json');

      const res = await fetchWithTimeout(
        'https://api.groq.com/openai/v1/audio/transcriptions',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqKey}`,
          },
          body: formData,
        },
        timeoutMs
      );

      const data = await res.json().catch(() => null);
      if (res.ok) {
        const text = typeof data?.text === 'string' ? data.text.trim() : '';
        if (text) {
          return { text, provider: 'groq', model: 'whisper-large-v3-turbo', isFallback: false };
        }
        details.push({ provider: 'groq', model: 'whisper-large-v3-turbo', status: 422, message: 'No speech detected' });
      } else {
        const errMsg = data?.error?.message || data?.error || `HTTP ${res.status}`;
        console.warn(`Groq Whisper gagal (${res.status}):`, errMsg);
        details.push({ provider: 'groq', model: 'whisper-large-v3-turbo', status: res.status, message: String(errMsg) });
      }
    } catch (err: any) {
      const message = err?.message || String(err);
      console.warn('Groq Whisper ralat rangkaian:', message);
      details.push({ provider: 'groq', model: 'whisper-large-v3-turbo', status: extractErrorStatus(err), message });
    }
  }

  // 2. Failover: Gemini multimodal audio transcription (skip only if Groq explicitly found no speech and Gemini isn't needed? Better still try Gemini if Groq errored.)
  const onlyNoSpeech = details.length > 0 && details.every((d) => d.status === 422);
  if (geminiKey && !onlyNoSpeech) {
    const ai = new GoogleGenAI({ apiKey: geminiKey });
    for (const model of getGeminiAudioModels()) {
      try {
        const response = await withTimeout(
          ai.models.generateContent({
            model,
            contents: [
              'Transcribe the spoken words in this audio accurately (likely Bahasa Melayu or English). Return only the plain transcript text with no extra commentary.',
              {
                inlineData: {
                  mimeType: params.mimeType.split(';')[0].trim(),
                  data: params.audioBase64,
                },
              },
            ],
          }),
          timeoutMs,
          `Gemini audio ${model}`
        );

        const text = response.text?.trim() || '';
        if (text) {
          return { text, provider: 'gemini', model, isFallback: Boolean(groqKey) };
        }
        details.push({ provider: 'gemini', model, status: 422, message: 'No speech detected' });
      } catch (err: any) {
        const message = err?.message || String(err);
        console.warn(`Gemini audio fallback ${model} gagal:`, message);
        details.push({ provider: 'gemini', model, status: extractErrorStatus(err), message });
      }
    }
  }

  throw makeAllFailedError('transkripsi suara', details);
}
