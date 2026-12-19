// Geräteübergreifender Stand der Sammelalben-Favoriten & eigenen Listen.
// GET: lesen (offen). POST: speichern (nur Owner-Token). Last-Write-Wins per Zeitstempel.
import { getRedis, OWNER } from './_redis.js';
import { isOwner, readBody } from './_auth.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const redis = getRedis();
  const user = (req.query.user || OWNER).toString().toLowerCase();
  const key = 'sammelalben:' + user;

  try {
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const data = await redis.get(key);
      const d = (data && typeof data === 'object') ? data : {};
      res.status(200).json({
        favs: Array.isArray(d.favs) ? d.favs : [],
        lists: Array.isArray(d.lists) ? d.lists : [],
        ts: Number(d.ts) || 0
      });
      return;
    }
    if (req.method === 'POST') {
      if (!isOwner(req)) { res.status(401).json({ error: 'unauthorized' }); return; }
      const body = readBody(req);
      const incoming = {
        favs: Array.isArray(body.favs) ? body.favs : [],
        lists: Array.isArray(body.lists) ? body.lists : [],
        ts: Number(body.ts) || Date.now()
      };
      const cur = await redis.get(key);
      const curTs = (cur && typeof cur === 'object' && Number(cur.ts)) || 0;
      // Last-Write-Wins: nur überschreiben, wenn eingehender Stand nicht älter ist
      if (incoming.ts >= curTs) {
        await redis.set(key, incoming);
        res.status(200).json({ ok: true, ts: incoming.ts });
      } else {
        res.status(200).json({ ok: true, ts: curTs, kept: true });
      }
      return;
    }
    res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
}
