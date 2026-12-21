// SoirFR — DATAtourisme (national open tourism data, ADN Tourisme)
// Official API rather than a scrape: the offices de tourisme, agences
// départementales and comités régionaux publish here directly, so this is the
// same material as Décibelles Data without the markup in the way.
// Licence Ouverte 2.0 — free reuse, attribution required.
//
// ── Fixed 9 Aug 2026 ──────────────────────────────────────────────────────
// 1. API and insert failures are now reported instead of silently swallowed.
//    The old `if (!res.ok) break;` meant every failure produced a cheerful
//    200 {"success": true, "total_added": 0} and nothing was ever logged.
// 2. page[size] -> page_size. The old name was not recognised, so every
//    request quietly fell back to the default page of 20.
// 3. uuid added to the fields list. Passing `fields` returns exactly that
//    list, so uuid never arrived, every row got an empty source_event_id,
//    and the in-memory dedup threw away everything after the first row.
// 4. mapCat now only emits category slugs that exist, and falls back to
//    'autre' rather than 'patrimoine'.
// 5. Blood drives added to the junk blocklist.
//
// ── Fixed 27 Aug 2026 ─────────────────────────────────────────────────────
// 10. The existing-id fetch asked for limit=20000. Supabase caps every
//     response at 1000 rows and ignores the rest of that limit, so this run
//     only ever knew 1000 of ~3,900 datatourisme events. Everything past the
//     first 1000 looked new, was queued for insert, and was rejected 409 on
//     events_source_event_id_unique. It degraded quietly as the archive grew
//     and reached zero rows added on 23 Aug. Now paginated with Range
//     headers, and the run refuses to insert at all if that set comes back
//     incomplete. A rejected batch is also retried row by row, because one
//     already-present row used to discard the other forty-nine.
// ──────────────────────────────────────────────────────────────────────────

const SB_URL = 'https://ebinsidruxvbzukobshf.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'sb_publishable_QSnlPXEopb6x8m8N3K396Q_YPazJ0IM';
const API = 'https://api.datatourisme.fr/v1/entertainmentAndEvent';

// Only geo_distance actually narrows the result set. The documented filters
// on department and on takesPlaceAt dates are accepted and then ignored (they
// return the unfiltered total), so date and department are applied here after
// fetching. Verified against the live API, Aug 2026.
const ZONES = [
  { dept: '71', name: 'Saône-et-Loire', lat: 46.7806, lng: 4.8531, radius: '55km', pages: 10 },
  { dept: '21', name: "Côte-d'Or", lat: 47.3220, lng: 5.0415, radius: '55km' },
  { dept: '89', name: 'Yonne', lat: 47.7980, lng: 3.5670, radius: '50km' },
  { dept: '58', name: 'Nièvre', lat: 46.9900, lng: 3.1590, radius: '50km' },
  { dept: '39', name: 'Jura', lat: 46.6750, lng: 5.5540, radius: '50km' },
  { dept: '25', name: 'Doubs', lat: 47.2380, lng: 6.0240, radius: '50km' },
  { dept: '70', name: 'Haute-Saône', lat: 47.6220, lng: 6.1550, radius: '45km' },
  { dept: '90', name: 'Belfort', lat: 47.6380, lng: 6.8630, radius: '25km' },
];

// Departments we keep. A circle drawn around one prefecture spills into its
// neighbours, so the postcode decides what is actually stored.
const KEEP_DEPTS = new Set(ZONES.map(z => z.dept));

// FIX 2: the parameter is page_size, maximum 250.
const PAGE_SIZE = 250;
const PAGES_PER_ZONE = 4;   // 4 pages x 250 = up to 1000 examined per zone
const ADD_BUDGET = 400;     // max new rows inserted per run
let ADDS_USED = 0;

// FIX 10: a batch of 50 is rejected whole if even one row is already present.
// A rejected batch is halved and retried, which isolates the offending rows in
// roughly a dozen requests rather than fifty. Bounded, because every retry is
// its own HTTP request and the function has a wall clock.
const SPLIT_BUDGET = 400;
let SPLITS_USED = 0;

module.exports = async function handler(req, res) {
  const CRON_SECRET = process.env.CRON_SECRET;
  const DT_KEY = process.env.DATATOURISME_API_KEY;

  // FIX 7: the guard rejected the request before the API key was ever used,
  // and said nothing about why. Two changes:
  //   - both sides are trimmed, because a secret pasted with a trailing
  //     newline never matches and looks identical in the dashboard
  //   - a rejection now logs enough to tell a real cron invocation apart from
  //     an unauthenticated poke, without ever printing the secret itself
  const authHeader = String(req.headers['authorization'] || '').trim();
  const expected = CRON_SECRET ? `Bearer ${String(CRON_SECRET).trim()}` : null;
  if (expected && authHeader !== expected) {
    console.error('[datatourisme] auth rejected ' + JSON.stringify({
      has_auth_header: Boolean(req.headers['authorization']),
      received_length: authHeader.length,
      expected_length: expected.length,
      // Present on every genuine Vercel cron invocation. If this is null, the
      // request did not come from the scheduler.
      cron_schedule_header: req.headers['x-vercel-cron-schedule'] || null,
      user_agent: req.headers['user-agent'] || null,
    }));
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!DT_KEY) return res.status(500).json({ error: 'No DATATOURISME_API_KEY' });

  ADDS_USED = 0;
  SPLITS_USED = 0;
  const today = new Date().toISOString().split('T')[0];
  const results = [], errors = [];

  // Existing ids once per run, then checked in memory.
  // FIX 10: limit=20000 was silently capped at 1000. Page through instead.
  const existingIds = new Set();
  let existing_known = 0;
  let existing_complete = false;
  const EXISTING_PAGE = 1000;
  try {
    for (let from = 0; ; from += EXISTING_PAGE) {
      const r = await fetch(
        `${SB_URL}/rest/v1/events?source_name=eq.datatourisme&select=source_event_id&order=source_event_id.asc`,
        { headers: {
            'apikey': SB_KEY,
            'Authorization': `Bearer ${SB_KEY}`,
            'Range-Unit': 'items',
            'Range': `${from}-${from + EXISTING_PAGE - 1}`,
        } }
      );
      if (!r.ok) {
        errors.push({ stage: 'load_existing', status: r.status, from, body: (await r.text()).slice(0, 300) });
        break;
      }
      const page = (await r.json()) || [];
      for (const e of page) existingIds.add(String(e.source_event_id));
      if (page.length < EXISTING_PAGE) { existing_complete = true; break; }
      if (from > 200000) {
        errors.push({ stage: 'load_existing', error: 'pagination runaway guard tripped' });
        break;
      }
    }
    existing_known = existingIds.size;
  } catch (e) {
    errors.push({ stage: 'load_existing', error: e.message });
  }

  // FIX 10: inserting against a partial id set is exactly the failure this
  // fixes. Better to do nothing and say so than to spend the run on 409s.
  if (!existing_complete) {
    const aborted = {
      success: false,
      aborted: true,
      reason: 'existing id set incomplete, refusing to insert',
      existing_known,
      errors,
    };
    console.error('[datatourisme] ' + JSON.stringify(aborted));
    return res.status(200).json(aborted);
  }

  for (const zone of ZONES) {
    if (ADDS_USED >= ADD_BUDGET) break;
    try {
      const r = await harvestZone(zone, DT_KEY, today, existingIds);
      const { errors: zoneErrors, ...counts } = r;
      results.push({ source: `datatourisme_${zone.dept}`, ...counts });
      for (const err of zoneErrors) errors.push({ source: `datatourisme_${zone.dept}`, ...err });
    } catch (e) {
      errors.push({ source: `datatourisme_${zone.dept}`, stage: 'zone', error: e.message });
    }
  }

  const total_added = results.reduce((s, r) => s + (r.added || 0), 0);
  const total_kept  = results.reduce((s, r) => s + (r.kept  || 0), 0);
  const total_found = results.reduce((s, r) => s + (r.found || 0), 0);
  const total_skipped_duplicate = results.reduce((s, r) => s + (r.skipped_duplicate || 0), 0);

  // FIX 1: success now means success. If anything failed, it says so here.
  const summary = {
    success: errors.length === 0,
    existing_known,
    total_found,
    total_kept,
    total_added,
    total_skipped_duplicate,
    results,
    errors,
  };

  // FIX 6: Vercel's log viewer shows console output, not the response body.
  // Without these lines you can trigger the cron and still see nothing.
  console.log('[datatourisme] ' + JSON.stringify({
    success: summary.success,
    existing_known,
    total_found,
    total_kept,
    total_added,
    total_skipped_duplicate,
    per_zone: results,
  }));
  for (const err of errors) console.error('[datatourisme] ' + JSON.stringify(err));

  return res.status(200).json(summary);
};

async function harvestZone(zone, key, today, existingIds) {
  let found = 0, kept = 0, added = 0, pages = 0, skipped_duplicate = 0;
  const errors = [];
  const rows = [];

  const params = new URLSearchParams({
    geo_distance: `${zone.lat},${zone.lng},${zone.radius}`,
    // FIX 3: uuid must be requested explicitly or source_event_id comes back empty.
    fields: 'uuid,label,takesPlaceAt,isLocatedAt,hasDescription,hasMainRepresentation,offers,hasBeenCreatedBy,hasContact,lastUpdate',
    page_size: String(PAGE_SIZE),
  });
  let url = `${API}?${params}`;

  while (url && pages < (zone.pages || PAGES_PER_ZONE) && ADDS_USED + rows.length < ADD_BUDGET) {
    let res;
    try {
      res = await fetch(url, { headers: { 'X-API-Key': key } });
    } catch (e) {
      errors.push({ stage: 'fetch', url: String(url).slice(0, 200), error: e.message });
      break;
    }
    // FIX 1: this is the line that hid the problem for a week.
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).slice(0, 400); } catch {}
      errors.push({ stage: 'api', status: res.status, url: String(url).slice(0, 200), body });
      break;
    }
    let data;
    try {
      data = await res.json();
    } catch (e) {
      errors.push({ stage: 'parse', url: String(url).slice(0, 200), error: e.message });
      break;
    }

    const objects = data.objects || [];
    if (!objects.length) break;
    pages++;
    found += objects.length;

    for (const o of objects) {
      const row = mapPoi(o, today);
      if (!row) continue;
      if (!KEEP_DEPTS.has(row.department)) continue;
      // FIX 3: never dedup on an empty id, it would swallow the whole run.
      if (!row.source_event_id) continue;
      if (existingIds.has(row.source_event_id)) continue;
      if (isJunk(row.title, row.description)) continue;
      existingIds.add(row.source_event_id);
      rows.push(row);
      kept++;
    }

    url = data.meta && data.meta.next ? data.meta.next : null;
    await sleep(150); // well inside the 10 req/s guidance
  }

  for (let i = 0; i < rows.length; i += 50) {
    if (ADDS_USED >= ADD_BUDGET) break;
    const r = await insertRows(rows.slice(i, i + 50), errors);
    added += r.added;
    skipped_duplicate += r.skipped;
  }

  return { found, kept, added, skipped_duplicate, pages, errors };
}

// FIX 10: one already-present row used to reject all fifty. There are two
// unique constraints on events and paginating the id set only cures
// collisions on the first, so a 409 halves the batch and retries each half.
// A batch of fifty holding one duplicate resolves in about a dozen requests.
async function insertRows(batch, errors) {
  if (!batch.length || ADDS_USED >= ADD_BUDGET) return { added: 0, skipped: 0 };

  const r = await postRows(batch);
  if (r.ok) {
    ADDS_USED += batch.length;
    return { added: batch.length, skipped: 0 };
  }
  if (r.status !== 409) {
    // FIX 1: insert failures were swallowed too.
    errors.push({ stage: 'insert', status: r.status, rows: batch.length, body: r.body });
    return { added: 0, skipped: 0 };
  }
  // A single row rejected as a duplicate is the expected case, not an error.
  if (batch.length === 1) return { added: 0, skipped: 1 };

  if (SPLITS_USED >= SPLIT_BUDGET) {
    errors.push({ stage: 'insert_split', error: 'split budget exhausted', rows: batch.length });
    return { added: 0, skipped: 0 };
  }
  SPLITS_USED++;

  const mid = Math.floor(batch.length / 2);
  const a = await insertRows(batch.slice(0, mid), errors);
  const b = await insertRows(batch.slice(mid), errors);
  return { added: a.added + b.added, skipped: a.skipped + b.skipped };
}

// FIX 10: one POST with the response already read, so the caller can branch
// on 409 without having to re-read a body that has already been consumed.
async function postRows(batch) {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/events`, {
      method: 'POST',
      headers: {
        'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}`,
        'Content-Type': 'application/json', 'Prefer': 'return=minimal'
      },
      body: JSON.stringify(batch)
    });
    if (r.ok) return { ok: true, status: r.status };
    let body = '';
    try { body = (await r.text()).slice(0, 400); } catch {}
    return { ok: false, status: r.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: e.message };
  }
}

// Turn one DATAtourisme POI into an events row, or null if it is unusable.
function mapPoi(o, today) {
  const title = pickLang(o.label);
  if (!title) return null;

  // takesPlaceAt lists every occurrence of a recurring event, so take the
  // soonest one that has not finished. Nothing live means nothing to show.
  const timing = (Array.isArray(o.takesPlaceAt) ? o.takesPlaceAt : [])
    .filter(t => t && (t.endDate || t.startDate) && (t.endDate || t.startDate) >= today)
    .sort((a, b) => String(a.startDate || a.endDate).localeCompare(String(b.startDate || b.endDate)))[0];
  if (!timing || !timing.startDate) return null;

  const place = (o.isLocatedAt || [])[0] || {};
  const addr = (place.address || [])[0] || {};
  const postcode = addr.postalCode || null;
  const department = postcode ? String(postcode).slice(0, 2) : null;
  if (!department) return null;

  const lat = place.geo ? parseFloat(place.geo.latitude) : NaN;
  const lng = place.geo ? parseFloat(place.geo.longitude) : NaN;
  const location = (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0)
    ? `POINT(${lng} ${lat})` : null;

  const desc = (o.hasDescription || [])[0] || {};
  const description = (pickLang(desc.description) || pickLang(desc.shortDescription) || '')
    .replace(/\s+/g, ' ').trim().slice(0, 1000) || null;

  const price = firstPrice(o.offers);

  return {
    title: String(title).slice(0, 500),
    description,
    category: pickCategory(title, description, o.type),
    address: Array.isArray(addr.streetAddress) ? addr.streetAddress[0] : (addr.streetAddress || null),
    city: addr.addressLocality || null,
    postcode,
    department,
    region: 'Bourgogne-Franche-Comté',
    country: 'FR',
    location,
    starts_at: timing.startTime
      ? `${timing.startDate}T${pad(timing.startTime)}${parisOffset(timing.startDate)}`
      : timing.startDate,
    ends_at: timing.endDate || null,
    image_url: firstImage(o.hasMainRepresentation),
    price_min: price,
    is_free: price === 0,
    booking_url: firstHomepage(o.hasContact) || firstHomepage(o.hasBeenCreatedBy) || null,
    source_type: 'scraper',
    source_name: 'datatourisme',
    source_url: firstHomepage(o.hasContact) || firstHomepage(o.hasBeenCreatedBy) || null,
    source_event_id: String(o.uuid || o.uri || '').slice(0, 200),
    status: 'active',
    scraped_at: new Date().toISOString(),
  };
}

// Values arrive as { "@fr": "...", "@en": "..." }; French first, then anything.
function pickLang(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  return v['@fr'] || v['@en'] || Object.values(v)[0] || null;
}

// FIX 8: DATAtourisme publishes local wall-clock times. Storing "18:00" bare
// makes Postgres read it as UTC, which showed every event two hours late in
// summer. Europe/Paris is UTC+2 from the last Sunday of March to the last
// Sunday of October, UTC+1 otherwise.
function parisOffset(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  const y = d.getUTCFullYear();
  const lastSunday = (year, month) => {
    const last = new Date(Date.UTC(year, month + 1, 0));
    return new Date(Date.UTC(year, month, last.getUTCDate() - last.getUTCDay()));
  };
  const start = lastSunday(y, 2);   // March
  const end = lastSunday(y, 9);     // October
  return (d >= start && d < end) ? '+02:00' : '+01:00';
}

function pad(t) {
  const m = String(t).match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}:00` : '00:00:00';
}

function firstPrice(offers) {
  for (const o of (offers || [])) {
    for (const p of (o.priceSpecification || [])) {
      const v = Array.isArray(p.minPrice) ? p.minPrice[0] : p.minPrice;
      const n = parseFloat(v);
      if (!isNaN(n)) return n;
    }
  }
  return null;
}

function firstImage(reps) {
  for (const r of (reps || [])) {
    for (const res of (r.hasRelatedResource || [])) {
      const loc = Array.isArray(res.locator) ? res.locator[0] : res.locator;
      if (loc) return String(loc);
    }
  }
  return null;
}

function firstHomepage(node) {
  if (!node) return null;
  const list = Array.isArray(node) ? node : [node];
  for (const n of list) {
    const hp = n && n.homepage;
    const url = Array.isArray(hp) ? hp[0] : hp;
    if (url) return String(url);
  }
  return null;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Blocklist — reject clearly commercial/junk events ────────────────────
function isJunk(title, description) {
  if (!title) return true;
  const t = title.toLowerCase();
  const junkPhrases = [
    'recrutement sans cv', 'recrute des ', 'recrute un ', 'recrutez sans',
    'manpower', 'adecco', 'france travail', 'pôle emploi',
    'job corner', 'job dating', 'job forum',
    "mardis de l'intérim", "mercredis de l'intérim",
    'les mardis du transport', 'les mercredis du transport',
    'ras interim', 'kelyps', 'interaction interim', 'actual interim',
    "permanence de l'agence", 'permanence leader',
    'forum des métiers', 'forum emploi',
    'immersion professionnelle', 'découvrez nos métiers',
    'préparateur de commandes',
    'formation en soudure', 'formation frigoriste',
    'aftral', 'keolis recrutement',
    'bilan de santé', 'permanence sociale',
    'permanence juridique', 'permanence administrative',
    'carsat', 'cnav', 'caf de ', 'caf du ',
    'mutualité française', 'cpam', 'urssaf',
    ' formation ', 'de formation', 'en formation',
    'stage de ', 'session de formation', 'formation professionnelle',
    // FIX 5: blood drives are not events anyone browses a map for.
    'don du sang', 'don de sang', 'collecte de sang', 'collecte don du sang',
    'donneurs de sang', 'donneur de sang', 'établissement français du sang',
  ];
  return junkPhrases.some(kw => t.includes(kw));
}

// FIX 4: only emits slugs that exist in the categories table. The old default
// was 'patrimoine', which is why that bucket became a dumping ground.
// NOTE: 'patrimoine' still needs a row in the categories table for the site
// filter chip to appear.
// FIX 9: the title decides the category. Reading title and description as one
// blob let a word in the body text win: "A2C - Balade du mardi", whose
// description mentions "dégustation au retour", was filed under dégustations
// instead of nature. Only fall back to the description when the title says
// nothing useful.
function pickCategory(title, description, types) {
  const fromTitle = mapCat(title);
  if (fromTitle !== 'autre') return fromTitle;
  return mapCat(`${title} ${description || ''} ${(types || []).join(' ')}`);
}

function mapCat(raw) {
  if (!raw) return 'autre';
  const r = raw.toLowerCase();
  if (/balade enchant/.test(r)) return 'patrimoine';
  if (/\bconcert\b|\bjazz\b|\brock\b|\bchanson\b|\borchestre\b|\bpiano\b|\bchorale\b|\bchant\b|\bblues\b|\bgospel\b|\bopéra\b|\brécital\b|\bfanfare\b|musique live|soirée musicale|musicevent/.test(r)) return 'musique';
  if (/\bcinéma\b|\bciné\b|\bfilm\b|\bprojection\b|\bdocumentaire\b|screeningevent/.test(r)) return 'cinema';
  if (/\bthéâtre\b|\bspectacle\b|\bcomédie\b|\bdanse\b|\bballet\b|\bcirque\b|stand.up|theaterevent|danceevent/.test(r)) return 'theatre';
  if (/\bexposition\b|\bgalerie\b|\bvernissage\b|\bpeinture\b|\bsculpture\b|\bmusée\b|exhibitionevent/.test(r)) return 'expo';
  if (/\benfants?\b|\bjeunesse\b|\bconte\b|\bmarionnette\b|jeune public|childrensevent/.test(r)) return 'enfants';
  if (/portes? ouvertes?|visite du domaine|visite de cave|visite guidée/.test(r)) return 'portes-ouvertes';
  if (/\bdégustation\b|degustation|\boenolog|\bvignoble\b|cave à vin|domaine viticole|vendanges|millésime/.test(r)) return 'degustation';
  if (/gastronom|culinaire|\bgourmand\b|\bbanquet\b|\bbrunch\b|marché gourmand|foodevent/.test(r)) return 'gastronomie';
  if (/\bbrocante\b|vide.grenier|\bpuces\b|\bbraderie\b/.test(r)) return 'brocante';
  if (/\bmarché\b|marchés du/.test(r)) return 'marche';
  if (/\byoga\b|\bmarathon\b|\btrail\b|\btriathlon\b|\bcyclisme\b|\bnatation\b|\brugby\b|\bbasket\b|\btennis\b|\bfootball\b|\bescalade\b|\bjudo\b|\bcourse à pied\b|tournoi sportif|sportsevent/.test(r)) return 'sport';
  if (/randonnée|\bbalade\b|\bnature\b|\bforêt\b|\bjardin\b|\bbotanique\b|bain de forêt/.test(r)) return 'nature';
  if (/\bfestival\b|\bfête\b|foire de|\bcarnaval\b|\bkermesse\b|festivalevent/.test(r)) return 'fete';
  // FIX 4: conference is a real slug; it used to be filed under patrimoine.
  if (/\bconférence\b|\bdébat\b|\bcolloque\b|rencontre littéraire/.test(r)) return 'conference';
  // FIX 4: 'ateliers' is not a category slug, so workshops go to autre.
  if (/\batelier\b|\bworkshop\b|\binitiation\b|traininevent/.test(r)) return 'autre';
  if (/\bvisite\b|\bpatrimoine\b|\barchéol|\bcathédrale\b|\babbaye\b|\bchâteau\b|\bmédiéval\b/.test(r)) return 'patrimoine';
  // FIX 4: fallback is autre, not patrimoine.
  return 'autre';
}
