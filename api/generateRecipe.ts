import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import { recordApiCall } from '../lib/apiTracker';
import {
  AllProvidersFailedError,
  generateJsonWithFailover,
  getGeminiModels,
  isRateLimitError,
  parseJsonSafely,
} from '../lib/aiClient';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'generateRecipe', 10, 60 * 1000);
  if (rateCheck.limited) {
    res.setHeader?.('Retry-After', String(rateCheck.resetInSec));
    return res.status(429).json({
      error: `Had permintaan tercapai (Maksimum 10 resepi seminit). Sila cuba lagi dalam ${rateCheck.resetInSec} saat.`,
    });
  }

  const t0 = Date.now();
  let lastLoggedModel = getGeminiModels()[0];

  try {
    const rawIngredients = req.body?.ingredients;
    if (!rawIngredients || typeof rawIngredients !== 'string' || !rawIngredients.trim()) {
      return res.status(400).json({ error: 'Sila masukkan bahan masakan atau nama hidangan yang ingin dicari.' });
    }

    if (rawIngredients.trim().length > 500) {
      return res.status(400).json({ error: 'Input terlalu panjang. Sila hadkan carian kepada bawah 500 aksara.' });
    }

    const cleanIngredients = rawIngredients.trim();

    if (!process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY) {
      return res.status(500).json({ error: 'Tiada kunci API AI (GEMINI_API_KEY atau GROQ_API_KEY) disediakan pada pelayan.' });
    }

    const prompt = `Expert Culinary AI for Malaysian home cooks.

    **CRITICAL RULES:**
    1. **STRICTLY HALAL:** The generated recipe must NOT contain pork, lard, alcohol, non-halal animals, or any non-halal/syubhah ingredients.
    2. **POLITE REFUSAL:** If the user's input explicitly asks for inherently non-halal items (e.g. pork, lard, bacon, ham, wine, beer, rum, whiskey, sake, mirin, etc.), return this EXACT JSON: { "error": "Minta maaf ya, Toma hanya berkongsi resepi yang halal dan suci sahaja untuk keselesaan kita semua. 😊 Boleh kita cuba bahan lain?" }
    3. **SAFE INTERPRETATION:** If the user inputs a dish or ingredient that is generally halal but could occasionally involve syubhah items (e.g. buttercream, tiramisu, vanilla ice cream, gelatin, etc.), DO NOT refuse. Instead, generate a halal version of the recipe using explicitly halal alternatives (e.g. halal vanilla extract, halal gelatin, halal-certified unsalted butter, etc.). Do not use phrasing that mentions "alcohol-free" or references alcohol in the output ingredients/instructions; instead, write "halal vanilla extract", "halal gelatin", or "halal ingredient".
    4. **REAL FOOD ONLY:** Reject non-food/nonsense with error JSON: { "error": "Maaf ya, sila masukkan bahan makanan yang sebenar untuk Toma bantu." }

    **DETERMINE THE SCENARIO:**
    - **Single Dish / Specific Ingredients:** Create one detailed, delicious Malaysian recipe (creative name and description).
    - **Collection / Broad Search / Chef Name:** Return 8-12 distinct relevant recipe titles + short one-sentence descriptions.

    **SPECS:** Clear steps, estimated nutrition (with mg/µg for vitamins/minerals), English JSON.

    **OUTPUT FORMAT:**
    - Single: { "recipeName", "description", "prepTime", "cookTime", "totalTime", "servings", "ingredients": [], "instructions": [], "nutrition": { "calories", "protein", "fat", "carbohydrates", "vitamins": ["Vitamin C (12mg)"], "minerals": ["Iron (2.5mg)"], "others": [], "healthScore": "healthy|unhealthy" } }
    - List: { "results": [{ "title", "description" }] }

    User Input: ${cleanIngredients}`;

    const result = await generateJsonWithFailover(prompt);
    lastLoggedModel = `${result.provider}:${result.model}`;

    const data = parseJsonSafely(result.text);
    if (data?.error) {
      recordApiCall('generateRecipe', lastLoggedModel, 400, Date.now() - t0, String(data.error));
      return res.status(400).json({ error: data.error });
    }

    recordApiCall('generateRecipe', lastLoggedModel, 200, Date.now() - t0);
    return res.status(200).json(data);
  } catch (error: any) {
    const durationMs = Date.now() - t0;
    console.error('Error generating recipe in API:', error?.message || error);

    if (error instanceof AllProvidersFailedError) {
      const status = error.allRateLimited ? 429 : 500;
      recordApiCall('generateRecipe', lastLoggedModel, status, durationMs, error.message);
      if (error.allRateLimited) {
        return res.status(429).json({ error: 'RATE_LIMIT_REACHED' });
      }
      return res.status(500).json({
        error: 'Pelayan AI gagal menjana resepi buat masa ini. Sila cuba lagi sebentar.',
      });
    }

    const rateLimited = isRateLimitError(error);
    recordApiCall('generateRecipe', lastLoggedModel, rateLimited ? 429 : 500, durationMs, error?.message);

    if (rateLimited) {
      return res.status(429).json({ error: 'RATE_LIMIT_REACHED' });
    }

    return res.status(500).json({
      error: error?.message || 'Could not get a recipe from the kitchen. Please try again.',
    });
  }
}
