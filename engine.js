'use strict';
/**
 * BahnInfo Data Engine v2
 * Queries: Wikidata SPARQL · Overpass API · transport.rest
 * Normalizes + caches all results in localStorage (TTL-based)
 */

const ENGINE = (() => {

  // ─── CONFIG ─────────────────────────────────────
  const CACHE_TTL = {
    vehicles:   6 * 60 * 60 * 1000,  // 6h
    operators:  24 * 60 * 60 * 1000, // 24h
    routes:     12 * 60 * 60 * 1000, // 12h
    departures: 60 * 1000            // 1min
  };

  const ENDPOINTS = {
    wikidata:  'https://query.wikidata.org/sparql',
    overpass:  'https://overpass-api.de/api/interpreter',
    transport: 'https://v6.db.transport.rest'
  };

  // ─── CACHE ──────────────────────────────────────
  function cacheGet(key) {
    try {
      const raw = localStorage.getItem('be_' + key);
      if (!raw) return null;
      const { data, ts, ttl } = JSON.parse(raw);
      if (Date.now() - ts > ttl) { localStorage.removeItem('be_' + key); return null; }
      return data;
    } catch { return null; }
  }
  function cacheSet(key, data, ttl) {
    try { localStorage.setItem('be_' + key, JSON.stringify({ data, ts: Date.now(), ttl })); }
    catch (e) {
      // Storage full – clear old entries
      for (let k of Object.keys(localStorage).filter(k => k.startsWith('be_'))) localStorage.removeItem(k);
      try { localStorage.setItem('be_' + key, JSON.stringify({ data, ts: Date.now(), ttl })); } catch {}
    }
  }

  // ─── WIKIDATA SPARQL ────────────────────────────
  async function sparql(query) {
    const url = ENDPOINTS.wikidata + '?format=json&query=' + encodeURIComponent(query);
    const r = await fetch(url, { headers: { Accept: 'application/sparql-results+json' } });
    if (!r.ok) throw new Error('Wikidata HTTP ' + r.status);
    const j = await r.json();
    return j.results.bindings;
  }

  // ─── VEHICLE QUERIES ────────────────────────────
  const VEHICLE_QUERY_DE = `
SELECT DISTINCT ?item ?name ?hersteller ?herstellerLabel ?antrieb ?antriebLabel
  ?vmax ?leistung ?baujahr ?inDienst ?spurweite ?land ?landLabel ?bild ?beschreibung
WHERE {
  ?item wdt:P31/wdt:P279* wd:Q93301 .        # Schienenfahrzeug
  { ?item wdt:P495 wd:Q183 . }               # hergestellt in DE
  UNION
  { ?item wdt:P17 wd:Q183 . }                # Heimatland DE
  UNION
  { ?item wdt:P127/wdt:P17 wd:Q183 . }       # Eigentümer in DE
  OPTIONAL { ?item wdt:P1705 ?name . FILTER(LANG(?name)="de") }
  OPTIONAL { ?item wdt:P176 ?hersteller . }
  OPTIONAL { ?item wdt:P1029 ?antrieb . }
  OPTIONAL { ?item wdt:P531 ?vmax . }
  OPTIONAL { ?item wdt:P2816 ?leistung . }
  OPTIONAL { ?item wdt:P571 ?baujahr . }
  OPTIONAL { ?item wdt:P729 ?inDienst . }
  OPTIONAL { ?item wdt:P17 ?land . }
  OPTIONAL { ?item wdt:P18 ?bild . }
  OPTIONAL {
    ?item schema:description ?beschreibung .
    FILTER(LANG(?beschreibung)="de")
  }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "de,en". }
}
LIMIT 250`;

  const VEHICLE_QUERY_DACH = `
SELECT DISTINCT ?item ?itemLabel ?herstellerLabel ?antriebLabel
  ?vmax ?leistung ?baujahr ?inDienst ?landLabel ?beschreibung
WHERE {
  ?item wdt:P31/wdt:P279* wd:Q93301 .
  {
    { ?item wdt:P17 wd:Q183 . } UNION   # DE
    { ?item wdt:P17 wd:Q40 .  } UNION   # AT
    { ?item wdt:P17 wd:Q39 .  }         # CH
  }
  OPTIONAL { ?item wdt:P176 ?hersteller . }
  OPTIONAL { ?item wdt:P1029 ?antrieb . }
  OPTIONAL { ?item wdt:P531 ?vmax . }
  OPTIONAL { ?item wdt:P2816 ?leistung . }
  OPTIONAL { ?item wdt:P571 ?baujahr . }
  OPTIONAL { ?item wdt:P729 ?inDienst . }
  OPTIONAL { ?item wdt:P17 ?land . }
  OPTIONAL {
    ?item schema:description ?beschreibung .
    FILTER(LANG(?beschreibung)="de")
  }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "de,en". }
}
LIMIT 350`;

  // Normalize a raw Wikidata binding → clean vehicle object
  function normalizeVehicle(b, idx) {
    const name = val(b.name) || val(b.itemLabel) || 'Unbekannt';
    const qid  = b.item?.value?.split('/').pop() || '';
    const vmax = parseFloat(val(b.vmax)) || null;
    const leistung = parseFloat(val(b.leistung)) || null;
    const baujahr  = val(b.baujahr)?.substring(0,4) || null;
    const inDienst = val(b.inDienst)?.substring(0,4) || null;
    const hersteller = val(b.herstellerLabel) || 'k.A.';
    const land = val(b.landLabel) || 'DE';
    const antrieb = guessAntrieb(val(b.antriebLabel), name);
    const kategorie = guessKategorie(name, antrieb, vmax);
    return {
      id: qid || 'v' + idx,
      qid,
      bezeichnung: name,
      hersteller,
      antrieb,
      kategorie,
      vMax: vmax,
      leistung: leistung ? leistung + ' kW' : null,
      baujahre: baujahr || '—',
      inDienst: inDienst ? parseInt(inDienst) : null,
      land,
      beschreibung: val(b.beschreibung) || null,
      bild: val(b.bild) || null,
      status: inDienst && parseInt(inDienst) > 1940 ? 'Im Einsatz' : 'Historisch/Museum',
      wikidataUrl: b.item?.value || null
    };
  }

  function val(binding) { return binding?.value ?? null; }

  function guessAntrieb(antriebLabel, name) {
    const n = (name + ' ' + (antriebLabel||'')).toLowerCase();
    if (n.includes('dampf') || n.includes('steam')) return 'Dampf';
    if (n.includes('diesel-hydraul')) return 'Diesel-hydraulisch';
    if (n.includes('diesel-elektr')) return 'Diesel-elektrisch';
    if (n.includes('diesel')) return 'Diesel';
    if (n.includes('wasserstoff') || n.includes('hydrogen') || n.includes('fcemu')) return 'Brennstoffzelle/H₂';
    if (n.includes('akku') || n.includes('batterie') || n.includes('bemu')) return 'Batterie-elektrisch';
    if (n.includes('hybrid')) return 'Hybrid';
    if (n.includes('oberleit') || n.includes('elektro') || n.includes('electric') || n.includes('emu') || n.includes('evu')) return 'Elektrisch';
    if (antriebLabel) return antriebLabel;
    return 'Elektrisch';
  }

  function guessKategorie(name, antrieb, vmax) {
    const n = name.toLowerCase();
    if (n.includes('ice') || (vmax && vmax >= 280)) return 'Hochgeschwindigkeitszug';
    if (n.includes('intercity') || n.includes(' ic ') || n.includes('ec ') || n.includes('railjet')) return 'Intercity';
    if (n.includes('s-bahn') || n.includes('sbahn') || n.includes('et 4') || n.includes('et 5')) return 'S-Bahn';
    if (n.includes('dampf') || antrieb === 'Dampf') return 'Dampflokomotive';
    if (n.includes('talent') || n.includes('flirt') || n.includes('desiro') || n.includes('coradia') || n.includes('lint') || n.includes('gtw') || n.includes('alstom')) return 'Regionaltriebzug';
    if (n.includes('lok') || n.includes('br 1') || n.includes('traxx') || n.includes('vectron') || n.includes('taurus') || n.includes('re 4') || n.includes('re 6')) return antrieb === 'Diesel' || antrieb.includes('Diesel') ? 'Diesellokomotive' : 'Elektrolokomotive';
    if (antrieb === 'Diesel' || antrieb.includes('Diesel')) return 'Regionaltriebzug (Diesel)';
    return 'Triebzug';
  }

  // ─── OPERATOR QUERIES ───────────────────────────
  const OPERATOR_QUERY = `
SELECT DISTINCT ?item ?itemLabel ?gruendung ?mitarbeiter ?umsatz ?land ?landLabel
  ?website ?hqLabel ?beschreibung
WHERE {
  ?item wdt:P31/wdt:P279* wd:Q928830 .      # Eisenbahngesellschaft
  {
    { ?item wdt:P17 wd:Q183 . } UNION
    { ?item wdt:P17 wd:Q40 .  } UNION
    { ?item wdt:P17 wd:Q39 .  }
  }
  OPTIONAL { ?item wdt:P571 ?gruendung . }
  OPTIONAL { ?item wdt:P1128 ?mitarbeiter . }
  OPTIONAL { ?item wdt:P2139 ?umsatz . }
  OPTIONAL { ?item wdt:P17 ?land . }
  OPTIONAL { ?item wdt:P856 ?website . }
  OPTIONAL { ?item wdt:P159 ?hq . }
  OPTIONAL {
    ?item schema:description ?beschreibung .
    FILTER(LANG(?beschreibung)="de")
  }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "de,en". }
}
LIMIT 150`;

  function normalizeOperator(b, idx) {
    const name = val(b.itemLabel) || 'Unbekannt';
    const qid  = b.item?.value?.split('/').pop() || '';
    return {
      id: qid || 'op' + idx,
      qid,
      name,
      kuerzel: makeKuerzel(name),
      farbe: pickColor(idx),
      land: val(b.landLabel) || '—',
      gruendung: val(b.gruendung)?.substring(0,4) || null,
      mitarbeiter: val(b.mitarbeiter) ? parseInt(val(b.mitarbeiter)) : null,
      umsatz: val(b.umsatz) || null,
      website: val(b.website) || null,
      hauptsitz: val(b.hqLabel) || null,
      beschreibung: val(b.beschreibung) || null,
      wikidataUrl: b.item?.value || null
    };
  }

  function makeKuerzel(name) {
    const map = {
      'Deutsche Bahn': 'DB', 'DB InfraGO': 'InfraGO',
      'Österreichische Bundesbahnen': 'ÖBB', 'Schweizerische Bundesbahnen': 'SBB',
      'BLS AG': 'BLS', 'FlixTrain': 'FLX', 'Transdev': 'TDV',
      'Eurobahn': 'ERB', 'SWEG': 'SWEG', 'ODEG': 'ODEG',
      'National Express': 'NEX', 'Go-Ahead': 'GA',
      'Abellio': 'ABL', 'Arriva': 'ARR', 'Keolis': 'KEO',
    };
    for (const [k, v] of Object.entries(map)) { if (name.includes(k)) return v; }
    return name.split(/[\s\-]/)[0].substring(0,5).toUpperCase();
  }

  const PALETTE = [
    '#EC0016','#0052A5','#006CB7','#008D4F','#FF6B35',
    '#7D0553','#BE1414','#E2001A','#CC4400','#0066CC',
    '#003063','#8B0000','#2D6A4F','#1B4F72','#6C3483',
    '#B7950B','#784212','#1A5276','#117A65','#922B21',
  ];
  function pickColor(idx) { return PALETTE[idx % PALETTE.length]; }

  // ─── OVERPASS: ROUTES BY OPERATOR ───────────────
  async function fetchOperatorRoutes(operatorNames) {
    // Fetch train routes in DACH region with operator info
    const query = `
[out:json][timeout:40];
(
  relation["type"="route"]["route"~"^(train|light_rail|subway)$"]["country"~"de|at|ch"](44.0,5.5,55.5,17.5);
  relation["type"="route"]["route"~"^(train|light_rail)$"](44.0,5.5,55.5,17.5);
);
out tags geom qt;`;
    const r = await fetch(ENDPOINTS.overpass, {
      method: 'POST',
      body: 'data=' + encodeURIComponent(query)
    });
    if (!r.ok) throw new Error('Overpass HTTP ' + r.status);
    const j = await r.json();
    return normalizeRoutes(j.elements);
  }

  function normalizeRoutes(elements) {
    const routes = [];
    for (const el of elements) {
      if (el.type !== 'relation') continue;
      const t = el.tags || {};
      const coords = extractCoords(el);
      if (!coords.length) continue;
      const operator = t.operator || t['operator:en'] || t.network || 'Unbekannt';
      const ref  = t.ref || t.name || '';
      const from = t.from || '';
      const to   = t.to   || '';
      routes.push({
        id:       el.id,
        name:     t.name || `${ref} ${from}–${to}`.trim(),
        operator,
        ref,
        from,
        to,
        type:     t.route || 'train',
        electrified: t.electrified !== 'no',
        maxSpeed: t.maxspeed ? parseInt(t.maxspeed) : null,
        coords    // array of [lat,lng] arrays (polylines)
      });
    }
    return routes;
  }

  function extractCoords(relation) {
    const lines = [];
    if (!relation.members) return lines;
    for (const m of relation.members) {
      if (m.type === 'way' && m.geometry) {
        const line = m.geometry.map(p => [p.lat, p.lon]);
        if (line.length > 1) lines.push(line);
      }
    }
    return lines;
  }

  // ─── TRANSPORT.REST ─────────────────────────────
  async function fetchStationSuggestions(query) {
    const r = await fetch(`${ENDPOINTS.transport}/locations?query=${encodeURIComponent(query)}&results=8&stops=true&poi=false&addresses=false`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  async function fetchDepartures(stationId, opts = {}) {
    const params = new URLSearchParams({
      duration: opts.duration || 60,
      results:  opts.results  || 30,
    });
    if (opts.onlyIC) { params.set('bus','false'); params.set('ferry','false'); params.set('subway','false'); params.set('tram','false'); }
    const r = await fetch(`${ENDPOINTS.transport}/stops/${stationId}/departures?${params}`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return j.departures || j;
  }

  // ─── ANALYSIS / SUMMARIZE ───────────────────────
  function analyzeVehicles(vehicles) {
    const byKat = {};
    const byLand = {};
    const byAntrieb = {};
    for (const v of vehicles) {
      byKat[v.kategorie]   = (byKat[v.kategorie]   || 0) + 1;
      byLand[v.land]       = (byLand[v.land]        || 0) + 1;
      byAntrieb[v.antrieb] = (byAntrieb[v.antrieb] || 0) + 1;
    }
    return { total: vehicles.length, byKategorie: byKat, byLand, byAntrieb };
  }

  function analyzeDepartures(deps) {
    if (!deps || !deps.length) return '';
    const total     = deps.length;
    const delayed   = deps.filter(d => d.delay > 300).length;
    const cancelled = deps.filter(d => d.cancelled).length;
    const onTime    = total - delayed - cancelled;
    const pct       = Math.round(onTime / total * 100);
    let note = pct >= 85 ? 'Normalbetrieb.' : pct >= 60 ? 'Eingeschränkter Betrieb.' : '⚠ Störungen.';
    return `${total} Züge · ${onTime} pünktlich · ${delayed} verspätet · ${cancelled} ausgefallen → ${pct}% Pünktlichkeit · ${note}`;
  }

  // ─── PUBLIC API ─────────────────────────────────
  return {
    async getVehicles(force = false) {
      if (!force) {
        const cached = cacheGet('vehicles_dach');
        if (cached) return cached;
      }
      const raw = await sparql(VEHICLE_QUERY_DACH);
      const vehicles = raw
        .map((b, i) => normalizeVehicle(b, i))
        .filter(v => v.bezeichnung !== 'Unbekannt' && v.bezeichnung.length > 1)
        .filter((v, i, arr) => arr.findIndex(x => x.bezeichnung === v.bezeichnung) === i); // dedup
      cacheSet('vehicles_dach', vehicles, CACHE_TTL.vehicles);
      return vehicles;
    },

    async getOperators(force = false) {
      if (!force) {
        const cached = cacheGet('operators_dach');
        if (cached) return cached;
      }
      const raw = await sparql(OPERATOR_QUERY);
      const ops = raw
        .map((b, i) => normalizeOperator(b, i))
        .filter(o => o.name !== 'Unbekannt')
        .filter((o, i, arr) => arr.findIndex(x => x.name === o.name) === i);
      cacheSet('operators_dach', ops, CACHE_TTL.operators);
      return ops;
    },

    async getRoutes(operatorNames, force = false) {
      if (!force) {
        const cached = cacheGet('routes_dach');
        if (cached) return cached;
      }
      const routes = await fetchOperatorRoutes(operatorNames);
      cacheSet('routes_dach', routes, CACHE_TTL.routes);
      return routes;
    },

    async searchStation(q)           { return fetchStationSuggestions(q); },
    async getDepartures(id, opts)    { return fetchDepartures(id, opts); },
    analyzeVehicles,
    analyzeDepartures,
    pickColor,
    makeKuerzel,
    guessKategorie,
    guessAntrieb,

    cacheInfo() {
      const keys = Object.keys(localStorage).filter(k => k.startsWith('be_'));
      return keys.map(k => {
        try {
          const { ts, ttl } = JSON.parse(localStorage.getItem(k));
          const age = Math.round((Date.now() - ts) / 60000);
          const left = Math.round((ttl - (Date.now() - ts)) / 60000);
          return { key: k.replace('be_',''), age: age + 'min alt', expires: left > 0 ? left + 'min' : 'abgelaufen' };
        } catch { return { key: k }; }
      });
    },

    clearCache() {
      Object.keys(localStorage).filter(k => k.startsWith('be_')).forEach(k => localStorage.removeItem(k));
    }
  };
})();
