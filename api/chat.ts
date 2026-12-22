import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import { recordApiCall } from '../lib/apiTracker';
import {
  AllProvidersFailedError,
  chatWithFailover,
  getGroqChatModels,
} from '../lib/aiClient';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'chat', 20, 60 * 1000);
  if (rateCheck.limited) {
    res.setHeader?.('Retry-After', String(rateCheck.resetInSec));
    return res.status(429).json({
      error: `Had perbualan tercapai (Maksimum 20 mesej seminit). Sila tunggu ${rateCheck.resetInSec} saat.`,
    });
  }

  const t0 = Date.now();
  let lastLoggedModel = getGroqChatModels()[0];

  try {
    const rawMessage = req.body?.message;
    if (!rawMessage || typeof rawMessage !== 'string' || !rawMessage.trim()) {
      return res.status(400).json({ error: 'Mesej tidak boleh kosong.' });
    }

    if (rawMessage.trim().length > 500) {
      return res.status(400).json({ error: 'Mesej terlalu panjang. Sila hadkan mesej anda kepada bawah 500 aksara.' });
    }

    if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: 'Tiada kunci API AI (GROQ_API_KEY atau GEMINI_API_KEY) disediakan pada pelayan.' });
    }

    const cleanMessage = rawMessage.trim();
    const cleanHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    const languageName = req.body?.languageName;

    const result = await chatWithFailover({
      history: cleanHistory,
      message: cleanMessage,
      languageName,
    });

    lastLoggedModel = `${result.provider}:${result.model}`;
    recordApiCall('chat', lastLoggedModel, 200, Date.now() - t0);

    return res.status(200).json({
      text: result.text,
      functionCalls: result.functionCalls,
    });
  } catch (error: any) {
    const durationMs = Date.now() - t0;
    console.error('Chat API error:', error?.message || error);

    if (error instanceof AllProvidersFailedError) {
      const status = error.allRateLimited ? 429 : 500;
      recordApiCall('chat', lastLoggedModel, status, durationMs, error.message);
      return res.status(status).json({
        error: error.allRateLimited
          ? 'Had perbualan AI tercapai buat masa ini. Sila cuba lagi sebentar.'
          : 'Maaf, Chef Toma menghadapi masalah sambungan buat masa ini. Sila cuba lagi.',
      });
    }

    recordApiCall('chat', lastLoggedModel, 500, durationMs, error?.message || 'Chat error');
    return res.status(500).json({ error: error?.message || 'Failed to process chat message.' });
  }
}
