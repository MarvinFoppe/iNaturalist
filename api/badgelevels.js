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
          curated: Array.isArray(o.curated) ? o.curated : [],
          rejected: Array.isArray(o.rejected) ? o.rejected : [],
          lists: Array.isArray(o.lists) ? o.lists : [],
          ts: Number(o.ts) || 0
        });
        return;
      }
      if (req.method === 'POST') {
        if (!isOwner(req)) { res.status(401).json({ error: 'unauthorized' }); return; }
        const body = readBody(req);
        const incoming = {
          curated: Array.isArray(body.curated) ? body.curated : [],
          rejected: Array.isArray(body.rejected) ? body.rejected : [],
          lists: Array.isArray(body.lists) ? body.lists : [],
          ts: Number(body.ts) || Date.now()
        };
        const cur = await redis.get(skey);
        const curObj = (cur && typeof cur === 'object') ? cur : {};
        const curTs = Number(curObj.ts) || 0;
        // Additives Merge (Union) – nie durch Ueberschreiben verlieren
        const uni = (a, b, keyFn) => {
          const m = new Map();
          (Array.isArray(a) ? a : []).concat(Array.isArray(b) ? b : []).forEach(x => { if (x) m.set(keyFn(x), x); });
          return [...m.values()];
        };
        const kScope = c => (c.scope||'') + '|' + (c.place||'') + '|' + (c.famId||'');
        const merged = {
          // eingehende Listen zuerst -> aktuellste Geraete-Version gewinnt bei gleicher id
          curated:  uni(incoming.curated,  curObj.curated,  kScope),
          rejected: uni(incoming.rejected, curObj.rejected, kScope),
          lists:    uni(incoming.lists,    curObj.lists,    l => l.id),
          ts: Math.max(incoming.ts || 0, curTs)
        };
        await redis.set(skey, merged);
        res.status(200).json({ ok: true, ts: merged.ts, merged: { curated: merged.curated.length, lists: merged.lists.length } });
        return;
      }
      res.status(405).json({ error: 'method not allowed' });
      return;
    }

    // ----- Neues Sammelhefte-Modell (sa2): Alben + Lieblingsbilder (Last-Write-Wins per ts) -----
    if (kind === 'sa2') {
      const k2 = 'sa2:' + user;
      if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const d = await redis.get(k2);
        const o = (d && typeof d === 'object') ? d : {};
        res.status(200).json({
          albums: Array.isArray(o.albums) ? o.albums : [],
          favs: Array.isArray(o.favs) ? o.favs : [],
          ts: Number(o.ts) || 0
        });
        return;
      }
      if (req.method === 'POST') {
        if (!isOwner(req)) { res.status(401).json({ error: 'unauthorized' }); return; }
        const body = readBody(req);
        const incoming = {
          albums: Array.isArray(body.albums) ? body.albums : [],
          favs: Array.isArray(body.favs) ? body.favs : [],
          ts: Number(body.ts) || Date.now()
        };
        const cur = await redis.get(k2);
        const curObj = (cur && typeof cur === 'object') ? cur : { ts: 0 };
        const curTs = Number(curObj.ts) || 0;
        // Last-Write-Wins: die neuere Fassung (ts) gewinnt – so greifen Löschen/Umbenennen geräteübergreifend.
        const winner = (incoming.ts >= curTs)
          ? incoming
          : { albums: Array.isArray(curObj.albums) ? curObj.albums : [], favs: Array.isArray(curObj.favs) ? curObj.favs : [], ts: curTs };
        await redis.set(k2, winner);
        res.status(200).json({ ok: true, ts: winner.ts, albums: winner.albums.length });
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
