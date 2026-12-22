import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import { recordApiCall } from '../lib/apiTracker';
import { AllProvidersFailedError, transcribeAudioWithFailover } from '../lib/aiClient';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '25mb',
    },
  },
};

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'transcribe', 15, 60 * 1000);
  if (rateCheck.limited) {
    res.setHeader?.('Retry-After', String(rateCheck.resetInSec));
    return res.status(429).json({
      error: `Had transkripsi suara tercapai. Sila cuba lagi dalam ${rateCheck.resetInSec} saat.`,
    });
  }

  const t0 = Date.now();
  let lastLoggedModel = 'groq:whisper-large-v3-turbo';

  try {
    const { audioBase64, mimeType } = req.body || {};

    if (!audioBase64 || typeof audioBase64 !== 'string') {
      return res.status(400).json({ error: 'No audio provided' });
    }

    if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        error: 'Tiada kunci API transkripsi (GROQ_API_KEY atau GEMINI_API_KEY) disediakan pada pelayan.',
      });
    }

    const audioBuffer = Buffer.from(audioBase64, 'base64');
    if (audioBuffer.length < 1024) {
      return res.status(400).json({ error: 'Audio is too short to transcribe' });
    }

    const audioMimeType = typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : 'audio/webm';
    const result = await transcribeAudioWithFailover({
      audioBuffer,
      audioBase64,
      mimeType: audioMimeType,
    });

    lastLoggedModel = `${result.provider}:${result.model}`;
    recordApiCall('transcribe', lastLoggedModel, 200, Date.now() - t0);
    return res.status(200).json({ text: result.text });
  } catch (error: any) {
    const durationMs = Date.now() - t0;
    console.error('Transcription error:', error?.message || error);

    if (error instanceof AllProvidersFailedError) {
      const onlyNoSpeech = error.details.length > 0 && error.details.every((d) => d.status === 422);
      const status = onlyNoSpeech ? 422 : error.allRateLimited ? 429 : 500;
      recordApiCall('transcribe', lastLoggedModel, status, durationMs, error.message);

      if (onlyNoSpeech) {
        return res.status(422).json({ error: 'No speech detected' });
      }
      if (error.allRateLimited) {
        return res.status(429).json({ error: 'Had transkripsi suara tercapai. Sila cuba lagi sebentar.' });
      }
      return res.status(500).json({ error: 'Voice transcription failed.' });
    }

    recordApiCall('transcribe', lastLoggedModel, 500, durationMs, error?.message || 'Transcribe error');
    return res.status(500).json({ error: error?.message || 'Voice transcription failed.' });
  }
}
