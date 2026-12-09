// Täglicher Cron: (1) eigene neue RG-Arten erkennen und belohnen,
// (2) neue Uploads von Freunden erkennen – jeweils per Push melden.
import webpush from 'web-push';
import { getRedis, OWNER } from '../_redis.js';

// Jahres-Check kann viele iNat-Abrufe bündeln -> längeres Zeitlimit zulassen.
export const config = { maxDuration: 60 };

const INAT = 'https://api.inaturalist.org/v1';
const APP_URL = 'https://i-naturalist.vercel.app/';

// ===== IUCN-Gefährdungsstatus (serverseitige Kopie der App-Logik aus index.html) =====
const IUCN_NUM_TO_CODE = { 0: 'NE', 5: 'DD', 10: 'LC', 20: 'NT', 30: 'VU', 40: 'EN', 50: 'CR', 60: 'EW', 70: 'EX' };
const IUCN_CODE_NAME = {
  NE: 'Nicht bewertet', DD: 'Ungenügende Daten', LC: 'Nicht gefährdet', NT: 'Potenziell gefährdet',
  VU: 'Gefährdet', EN: 'Stark gefährdet', CR: 'Vom Aussterben bedroht', EW: 'In der Natur ausgestorben', EX: 'Ausgestorben'
};
function iucnCodeOfStatus(s) {
  if (s.iucn != null && IUCN_NUM_TO_CODE[s.iucn]) return IUCN_NUM_TO_CODE[s.iucn];
  const code = (s.status || '').toString().toUpperCase();
  return IUCN_CODE_NAME[code] ? code : null;        // nur echte IUCN-Kürzel akzeptieren
}
// Weltweiter IUCN-Code einer Art: nur die globale Red-List-Bewertung (keine regionalen Listen).
function iucnGlobalCode(taxon) {
  if (!taxon) return null;
  const iucnAll = (taxon.conservation_statuses || []).filter(s => s && s.authority === 'IUCN Red List');
  if (!iucnAll.length) return null;
  const globals = iucnAll.filter(s => !s.place && s.place_id == null);
  if (globals.length) {
    globals.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return iucnCodeOfStatus(globals[0]);
  }
  const codes = [...new Set(iucnAll.map(iucnCodeOfStatus).filter(Boolean))];
  return codes.length === 1 ? codes[0] : null;
}

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

// Globalen IUCN-Code je Taxon abrufen (Batches à 30 IDs, 5 parallel). Map taxonId -> { code, name }.
async function fetchIucnCodes(taxonIds) {
  const out = {};
  const batches = [];
  for (let i = 0; i < taxonIds.length; i += 30) batches.push(taxonIds.slice(i, i + 30));
  const CONC = 5;
  for (let i = 0; i < batches.length; i += CONC) {
    const slice = batches.slice(i, i + CONC);
    const results = await Promise.all(slice.map(async batch => {
      try {
        const r = await fetch(`${INAT}/taxa/${batch.join(',')}?locale=de`);
        const j = await r.json();
        return j.results || [];
      } catch (e) { return []; }
    }));
    for (const list of results) {
      for (const t of list) {
        out[t.id] = { code: iucnGlobalCode(t) || 'NE', name: t.preferred_common_name || t.name || ('Taxon ' + t.id) };
      }
    }
  }
  return out;
}

// Jahres-Check: aktuelle globale IUCN-Einstufungen mit gespeichertem Snapshot vergleichen.
// Bei Änderungen -> Push + Diff für die App ablegen. Läuft real höchstens 1×/Jahr.
async function checkIucnStatuses(redis, pushReady, speciesIds, force) {
  const checkedAt = await redis.get('iucn_checked_at:' + OWNER);
  const due = force || typeof checkedAt !== 'number' || (Date.now() - checkedAt) >= YEAR_MS;
  if (!due) return { skipped: 'not due', nextInDays: Math.ceil((YEAR_MS - (Date.now() - checkedAt)) / 86400000) };
  if (!speciesIds || !speciesIds.length) return { skipped: 'no species' };

  const live = await fetchIucnCodes(speciesIds);                 // { id: {code,name} }
  const current = {};
  for (const [id, v] of Object.entries(live)) current[id] = v.code;

  const prev = await redis.get('iucn_snapshot:' + OWNER);
  await redis.set('iucn_snapshot:' + OWNER, current);
  await redis.set('iucn_checked_at:' + OWNER, Date.now());

  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) {
    return { baseline: Object.keys(current).length };            // Erstlauf: nur Basislinie, keine Meldung
  }

  const changes = [];
  for (const [id, code] of Object.entries(current)) {
    if (id in prev && prev[id] !== code) {
      const name = (live[id] && live[id].name) || ('Taxon ' + id);
      changes.push({ id: Number(id), name, from: prev[id], to: code,
        fromName: IUCN_CODE_NAME[prev[id]] || prev[id], toName: IUCN_CODE_NAME[code] || code });
    }
  }

  if (changes.length) {
    await redis.set('iucn_changes:' + OWNER, { at: Date.now(), changes });
    if (pushReady) {
      let title, body;
      if (changes.length === 1) {
        const c = changes[0];
        title = '🛡️ Gefährdungsstatus geändert';
        body = `${c.name}: ${c.fromName} → ${c.toName}`;
      } else {
        title = `🛡️ ${changes.length} Arten neu eingestuft`;
        body = changes.slice(0, 3).map(c => `${c.name}: ${c.from}→${c.to}`).join(', ') + (changes.length > 3 ? ' …' : '');
      }
      const pushed = await sendToAll(redis, { title, body, url: APP_URL });
      return { changed: changes.length, pushed };
    }
    return { changed: changes.length, pushed: 0 };
  }
  return { changed: 0 };
}

async function currentSpeciesIds() {
  const ids = new Set();
  let page = 1, total = Infinity;
  while (ids.size < total && page <= 6) {
    const r = await fetch(`${INAT}/observations/species_counts?user_id=${OWNER}&quality_grade=research&hrank=species&per_page=500&page=${page}`);
    const j = await r.json();
    total = j.total_results || 0;
    for (const x of (j.results || [])) if (x.taxon && x.taxon.id) ids.add(x.taxon.id);
    if (!j.results || !j.results.length) break;
    page++;
  }
  return [...ids];
}

// Gesamt-Beobachtungszahl eines Nutzers (nur die Zahl, ohne Ergebnisse -> günstig).
async function obsCount(login) {
  const r = await fetch(`${INAT}/observations?user_id=${encodeURIComponent(login)}&per_page=0`);
  const j = await r.json();
  return j.total_results || 0;
}

// Payload an alle abonnierten Geräte senden; tote Abos (404/410) entfernen.
async function sendToAll(redis, payload) {
  const map = (await redis.hgetall('subs')) || {};
  let pushed = 0;
  for (const [endpoint, sub] of Object.entries(map)) {
    try { await webpush.sendNotification(sub, JSON.stringify(payload), { urgency: 'high', TTL: 86400 }); pushed++; }
    catch (err) { if (err && (err.statusCode === 404 || err.statusCode === 410)) await redis.hdel('subs', endpoint); }
  }
  return pushed;
}

export default async function handler(req, res) {
  // Optionaler Schutz: wenn CRON_SECRET gesetzt ist, muss Vercel es mitschicken.
  if (process.env.CRON_SECRET && req.headers.authorization !== 'Bearer ' + process.env.CRON_SECRET) {
    res.status(401).json({ error: 'unauthorized' }); return;
  }
  const pushReady = !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
  if (pushReady) {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:m.foppe@more-fire.com',
      process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY
    );
  }

  try {
    const redis = getRedis();
    const out = { pushed: 0 };

    // ===== (1) Eigene neue Research-Grade-Arten =====
    const current = await currentSpeciesIds();
    if (current.length) {
      const known = await redis.get('known:' + OWNER);
      if (!Array.isArray(known)) {
        await redis.set('known:' + OWNER, current);
        out.ownBaseline = current.length;
      } else {
        const knownSet = new Set(known);
        const newIds = current.filter(id => !knownSet.has(id));
        out.ownNew = newIds.length;
        if (newIds.length && pushReady) {
          let title = '🎉 Neue Art freigeschaltet!', body = `${newIds.length} neue Art(en) in Forschungsqualität.`;
          try {
            const r = await fetch(`${INAT}/taxa/${newIds.slice(0, 3).join(',')}?locale=de`);
            const j = await r.json();
            const names = (j.results || []).map(t => t.preferred_common_name || t.name).filter(Boolean);
            if (newIds.length === 1) { body = names[0] || body; }
            else { title = `🎉 ${newIds.length} neue Arten!`; body = names.join(', ') + (newIds.length > 3 ? ' …' : ''); }
          } catch (e) {}
          out.pushed += await sendToAll(redis, { title, body, url: APP_URL });
        }
        await redis.set('known:' + OWNER, current);
      }
    } else {
      out.ownSkipped = 'no data';
    }

    // ===== (2) Neue Uploads von Freunden =====
    const friends = await redis.get('friends:' + OWNER);
    if (Array.isArray(friends) && friends.length) {
      const news = []; // { login, added }
      for (const login of friends) {
        try {
          const count = await obsCount(login);
          const prev = await redis.get('friend_count:' + login);
          if (typeof prev !== 'number') { await redis.set('friend_count:' + login, count); continue; } // Basislinie
          if (count > prev) news.push({ login, added: count - prev });
          if (count !== prev) await redis.set('friend_count:' + login, count);
        } catch (e) { /* einzelnen Freund überspringen */ }
      }
      out.friendNews = news.length;
      if (news.length && pushReady) {
        let title, body;
        if (news.length === 1) {
          title = `🔭 @${news[0].login} hat etwas hochgeladen`;
          body = `${news[0].added} neue Beobachtung${news[0].added === 1 ? '' : 'en'}.`;
        } else {
          title = `🔭 ${news.length} Freunde mit neuen Uploads`;
          body = news.slice(0, 4).map(x => `@${x.login} (+${x.added})`).join(', ') + (news.length > 4 ? ' …' : '');
        }
        out.pushed += await sendToAll(redis, { title, body, url: APP_URL });
      }
    }

    // ===== (3) Jährlicher IUCN-Gefährdungsstatus-Check (läuft real höchstens 1×/Jahr) =====
    try {
      const force = req.query && (req.query.iucn === 'force' || req.query.force_iucn === '1');
      out.iucn = await checkIucnStatuses(redis, pushReady, current, force);
      if (out.iucn && typeof out.iucn.pushed === 'number') out.pushed += out.iucn.pushed;
    } catch (e) { out.iucn = { error: String(e) }; }

    res.status(200).json(out);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
}
