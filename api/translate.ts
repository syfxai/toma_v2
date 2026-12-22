import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import { recordApiCall } from '../lib/apiTracker';
import {
  AllProvidersFailedError,
  generateJsonWithFailover,
  getGeminiModels,
  parseJsonSafely,
} from '../lib/aiClient';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'translate', 20, 60 * 1000);
  if (rateCheck.limited) {
    res.setHeader?.('Retry-After', String(rateCheck.resetInSec));
    return res.status(429).json({
      error: `Had terjemahan tercapai. Sila cuba lagi dalam ${rateCheck.resetInSec} saat.`,
    });
  }

  const t0 = Date.now();
  let lastLoggedModel = getGeminiModels()[0];

  try {
    const { content, languageName } = req.body || {};
    if (!content || typeof content !== 'object' || !languageName || typeof languageName !== 'string') {
      return res.status(400).json({ error: 'Content and languageName are required' });
    }

    const translationKey = process.env.GEMINI_API_KEY_TRANSLATE || process.env.GEMINI_API_KEY;
    if (!translationKey && !process.env.GROQ_API_KEY) {
      return res.status(500).json({
        error: 'Tiada kunci API terjemahan (GEMINI_API_KEY_TRANSLATE, GEMINI_API_KEY, atau GROQ_API_KEY) disediakan pada pelayan.',
      });
    }

    const prompt = `Translate all string values in the following JSON object to ${languageName.trim()}. The context is a food recipe, so be natural and use appropriate culinary terms for that language. Do not translate keys. Respond with only the translated JSON object, maintaining the exact same structure and keys. If a value is an array of strings, translate each string in the array.

JSON to translate:
${JSON.stringify(content, null, 2)}`;

    const result = await generateJsonWithFailover(prompt, {
      geminiApiKey: translationKey || '',
    });
    lastLoggedModel = `${result.provider}:${result.model}`;

    const translated = parseJsonSafely(result.text);
    recordApiCall('translate', lastLoggedModel, 200, Date.now() - t0);
    return res.status(200).json(translated);
  } catch (error: any) {
    const durationMs = Date.now() - t0;
    console.error('Error translating content:', error?.message || error);

    if (error instanceof AllProvidersFailedError) {
      const status = error.allRateLimited ? 429 : 500;
      recordApiCall('translate', lastLoggedModel, status, durationMs, error.message);
      return res.status(status).json({
        error: error.allRateLimited
          ? 'Had perkhidmatan terjemahan tercapai buat masa ini. Sila cuba lagi sebentar.'
          : 'Failed to translate content. Please try again.',
      });
    }

    recordApiCall('translate', lastLoggedModel, 500, durationMs, error?.message || 'Translate error');
    return res.status(500).json({ error: 'Failed to translate content. Please try again.' });
  }
}
