// Geräteübergreifender Rang-Stand der Badges (Kategorie → erreichte Stufe).
// GET: Stand lesen (offen). POST: Stand ergänzen (nur mit Owner-Token; Max-Merge, sinkt nie).
// Zusätzlich (kind=sammelalben): Favoriten & eigene Listen der Sammelalben, Last-Write-Wins.
import { getRedis, OWNER } from './_redis.js';
import { isOwner, readBody } from './_auth.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const redis = getRedis();
  const user = (req.query.user || OWNER).toString().toLowerCase();
  const kind = (req.query.kind || '').toString();

  try {
    // ----- Sammelalben: Favoriten & eigene Listen (Last-Write-Wins) -----
    if (kind === 'sammelalben') {
      const skey = 'sammelalben:' + user;
      if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const d = await redis.get(skey);
        const o = (d && typeof d === 'object') ? d : {};
        res.status(200).json({
          favs: Array.isArray(o.favs) ? o.favs : [],
          lists: Array.isArray(o.lists) ? o.lists : [],
          ts: Number(o.ts) || 0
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
        const cur = await redis.get(skey);
        const curTs = (cur && typeof cur === 'object' && Number(cur.ts)) || 0;
        if (incoming.ts >= curTs) {
          await redis.set(skey, incoming);
          res.status(200).json({ ok: true, ts: incoming.ts });
        } else {
          res.status(200).json({ ok: true, ts: curTs, kept: true });
        }
        return;
      }
      res.status(405).json({ error: 'method not allowed' });
      return;
    }

    // ----- Badge-Rang-Stände (Max-Merge) -----
    const key = 'badgelevels:' + user;
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const levels = await redis.get(key);
      res.status(200).json({ levels: (levels && typeof levels === 'object' && !Array.isArray(levels)) ? levels : {} });
      return;
    }
    if (req.method === 'POST') {
      if (!isOwner(req)) { res.status(401).json({ error: 'unauthorized' }); return; }
      const body = readBody(req);
      const incoming = (body.levels && typeof body.levels === 'object' && !Array.isArray(body.levels)) ? body.levels : {};
      const cur = await redis.get(key);
      const merged = (cur && typeof cur === 'object' && !Array.isArray(cur)) ? { ...cur } : {};
      for (const [k, v] of Object.entries(incoming)) {
        const n = Number(v);
        if (Number.isFinite(n)) merged[k] = Math.max(Number(merged[k]) || 0, n);   // Stufe sinkt nie
      }
      await redis.set(key, merged);
      res.status(200).json({ ok: true, count: Object.keys(merged).length });
      return;
    }
    res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
}
