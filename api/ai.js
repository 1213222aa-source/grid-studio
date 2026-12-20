// Vercel serverless function: forwards the grid prompt to Claude through Vercel AI Gateway.
// Auth uses the project's OIDC token, so no API key is stored anywhere.
const MODEL = 'anthropic/claude-sonnet-5.5';
const hits = new Map(); // tiny per-instance rate limit

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'x';
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (list.length >= 8) return res.status(429).json({ error: 'יותר מדי בקשות, נסו שוב בעוד דקה.' });
  list.push(now); hits.set(ip, list);

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const system = String(body.system || '').slice(0, 20000);
  const prompt = String(body.prompt || '').slice(0, 30000);
  if (!prompt) return res.status(400).json({ error: 'חסר טקסט' });

  const token = req.headers['x-vercel-oidc-token'] || process.env.VERCEL_OIDC_TOKEN || process.env.AI_GATEWAY_API_KEY;
  if (!token) return res.status(500).json({ error: 'ה-AI לא מחובר בשרת.' });

  try {
    const r = await fetch('https://ai-gateway.vercel.sh/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 6000,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }]
      })
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: (data.error && data.error.message) || 'שגיאה מה-AI' });
    return res.status(200).json({ text: data.choices?.[0]?.message?.content || '' });
  } catch (e) {
    return res.status(502).json({ error: 'לא הצלחתי להגיע ל-AI.' });
  }
}
