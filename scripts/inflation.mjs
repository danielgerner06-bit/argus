// Inflationsprognose fuer Deutschland, EINMAL PRO MONAT: Google-News-RSS (frei)
// + Gemini ohne Websuche (Gratis-Kontingent) liest die Zahl aus den Titeln.
//
// Warum ueberhaupt: die World Bank veroeffentlicht nur ABGESCHLOSSENE Jahre. Das
// laufende Jahr fehlt dort komplett, und ein Schaetzwert aus dem Mittel der
// letzten Jahre liegt regelmaessig daneben (3,4 % statt real ~2 %). Deshalb holt
// dieses Modul einmal im Monat die aktuelle Prognose der grossen Institute und
// legt sie in sectordata.json ab; die App liest sie von dort.
//
// Sobald das Jahr vorbei ist, wird automatisch fuer das NAECHSTE Jahr gesucht --
// der abgeschlossene Wert kommt dann wieder aus der bestehenden World-Bank-Quelle.

const MODEL0 = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';   // 2.5 ist für neue Schlüssel weg (404)
// Google schaltet alte Modelle ab (dann 404). Einmal je Lauf auf den
// laufend gepflegten Namen wechseln statt still keine Texte mehr zu liefern
// (seit 2026-10-31). Fest waehlbar ueber die Umgebung GEMINI_MODEL.
const MODEL_FALLBACK = 'gemini-flash-lite-latest';
let MODEL = MODEL0;
const modelUrl = (key) => `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`;
const modelGone = (res) => (res.status === 404 && MODEL !== MODEL_FALLBACK)
  ? (console.log(`Gemini-Modell ${MODEL} nicht mehr da — weiter mit ${MODEL_FALLBACK}.`), MODEL = MODEL_FALLBACK, true)
  : false;

// OHNE Websuche (seit 2026-12-03): Geminis Google-Suche ist im Gratis-
// Kontingent nicht frei (429). Stattdessen holt dieses Modul aktuelle
// Meldungen aus Google-News-RSS (frei) und Gemini liest NUR diese Titel.
async function gen(key, prompt) {
  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    // Kein thinkingConfig: neuere Modelle lehnen thinkingBudget 0 mit 400 ab.
    generationConfig: { temperature: 0.1, maxOutputTokens: 1024 },
  });
  let lastErr = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(modelUrl(key), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    if (modelGone(res)) continue;
    if (res.status === 429) {
      lastErr = 'HTTP 429 ' + (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600);
      await new Promise(r => setTimeout(r, 20000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) { lastErr = 'HTTP ' + res.status + ' ' + (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600); continue; }
    const j = await res.json();
    const text = j?.candidates?.[0]?.content?.parts?.map(p => p.text).filter(Boolean).join('').trim();
    if (text) return text;
    lastErr = 'leer';
    await new Promise(r => setTimeout(r, 600));
  }
  throw new Error(lastErr);
}

const decodeXml = (t) => String(t || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/\s+/g, ' ').trim();

const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli',
  'August', 'September', 'Oktober', 'November', 'Dezember'];

async function feedTitles(q, cutoff) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=de&gl=DE&ceid=DE:de`;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Argus inflation reader)' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) { console.log(`Inflation-Feed „${q}“: HTTP ${r.status}`); return []; }
    const xml = await r.text();
    const out = [];
    for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/g)) {
      const it = m[0];
      const title = decodeXml((it.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]);
      const ms = new Date(decodeXml((it.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/) || [])[1])).getTime();
      if (title && !isNaN(ms) && ms >= cutoff) out.push({ title, ms });
    }
    return out;
  } catch (e) { console.log(`Inflation-Feed „${q}“: ${e.message}`); return []; }
}

/**
 * Meldungen zur deutschen Inflation, frei per Google-News-RSS:
 * [general] = Prognosen und neueste Meldungen (letzte ~2,5 Monate),
 * [months]  = je abgelaufenem Monat des Jahres die Meldungen zu dessen Rate.
 */
export async function inflationHeadlines(year) {
  const now = Date.now();
  const seen = new Set();
  const take = (xs, n) => {
    const out = [];
    for (const x of xs.sort((a, b) => b.ms - a.ms)) {
      const k = x.title.toLowerCase().replace(/[^a-z0-9äöüß]/g, '').slice(0, 70);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
      if (out.length >= n) break;
    }
    return out;
  };
  const general = [];
  for (const q of [
    `Inflation Prognose Deutschland ${year}`,
    `Inflationsrate Deutschland ${year} Jahresdurchschnitt`,
    `Bundesbank Prognose Inflation ${year}`,
  ]) general.push(...await feedTitles(q, now - 75 * 86400000));
  const generalTop = take(general, 40);

  // Abgelaufene Monate des Jahres (im neuen Jahr noch keiner).
  const d = new Date();
  const lastMonth = d.getFullYear() > year ? 12 : d.getMonth();   // 0 = noch keiner
  const months = [];
  const yearStart = new Date(year, 0, 1).getTime();
  for (let m = 0; m < lastMonth; m++) {
    const xs = await feedTitles(`Inflationsrate ${MONTHS[m]} ${year} Deutschland Prozent`, yearStart);
    const hits = take(xs.filter(x => x.title.includes(MONTHS[m])), 4);
    months.push({ month: MONTHS[m], items: hits });
  }
  console.log(`Inflation-Feeds: ${generalTop.length} Meldungen, Monate mit Treffer: ${months.filter(m => m.items.length).length}/${months.length}.`);
  return { general: generalTop, months };
}

/** true, wenn fuer [year] in diesem Kalendermonat noch keine Prognose geholt wurde. */
export function inflationDue(prev, year) {
  const month = new Date().toISOString().slice(0, 7);   // YYYY-MM
  const cur = prev?.inflation;
  if (!cur) return true;
  if (cur.year !== year) return true;        // Jahreswechsel -> neues Jahr suchen
  return cur.month !== month;                // schon in diesem Monat geholt?
}

/**
 * Holt die Prognose fuer die deutsche Jahresinflation (VPI, Jahresdurchschnitt).
 * Rueckgabe: { year, rate, month, sources, fetchedAt } oder null bei Misserfolg.
 */
export async function fetchInflationForecast(key, year) {
  const { general, months } = await inflationHeadlines(year);
  if (general.length + months.reduce((n, m) => n + m.items.length, 0) < 3) {
    throw new Error('zu wenige Meldungen in den Feeds');
  }
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const news = [...general, ...months.flatMap(m => m.items)];
  const prompt = [
    `Heutiges Datum: ${new Date().toISOString().slice(0, 10)}.`,
    `Aktuelle Nachrichten-Schlagzeilen zur Inflation in Deutschland (Datum: Titel):`,
    ...general.map(x => `${day(x.ms)}: ${x.title}`),
    ``,
    ...(months.length ? [
      `Schlagzeilen je Monat ${year} zur gemessenen Inflationsrate (Vorjahresvergleich):`,
      ...months.flatMap(m => [`[${m.month}]`, ...(m.items.length ? m.items.map(x => `  ${day(x.ms)}: ${x.title}`) : ['  (keine Meldung)'])]),
      ``,
    ] : []),
    `Lies NUR aus diesen Schlagzeilen ab (nichts erfinden, nichts rechnen):`,
    `- PROGNOSE: die neueste Prognose fuer die Inflationsrate in Deutschland im GESAMTJAHR ${year}`,
    `  (VPI, Jahresdurchschnitt) von Bundesbank, ifo, IfW, IWF, EU-Kommission, Sachverstaendigenrat,`,
    `  Statistischem Bundesamt o. ae. Nur wenn sie ausdruecklich fuer ${year} gilt, sonst NONE.`,
    `- MONATE: je Monat ${year} die vom Statistischen Bundesamt gemeldete Inflationsrate`,
    `  (VPI, gegenueber Vorjahresmonat) fuer Deutschland, sonst NONE fuer diesen Monat.`,
    `  Nicht Eurozone, nicht ein Bundesland, nicht HVPI, wenn eine VPI-Zahl dasteht.`,
    ``,
    `Antworte NUR mit genau diesen zwei Zeilen, ohne weiteren Text, Punkt als Dezimaltrennzeichen:`,
    `PROGNOSE=<zahl oder NONE>|QUELLEN=<institut1, institut2>`,
    `MONATE=${MONTHS.slice(0, Math.max(months.length, 1)).map(m => `${m}:<zahl oder NONE>`).join(';')}`,
  ].join('\n');

  const raw = await gen(key, prompt);
  const ok = v => isFinite(v) && v >= -3 && v <= 15;   // DE seit 1950 nie ausserhalb
  const num = t => parseFloat(String(t).replace(',', '.'));
  let rate = null;
  let sources = '';
  const pm = /PROGNOSE\s*=\s*([0-9]+(?:[.,][0-9]+)?)/i.exec(raw);
  if (pm && ok(num(pm[1]))) {
    rate = num(pm[1]);
    const qs = /QUELLEN\s*=\s*([^\n]+)/i.exec(raw);
    sources = qs ? qs[1].trim().slice(0, 120) : '';
  } else {
    // Keine Jahresprognose: Mittelwert der gemessenen Monatsraten (Code, nicht KI).
    const line = (/MONATE\s*=\s*([^\n]+)/i.exec(raw) || [])[1] || '';
    const vals = [];
    for (const part of line.split(';')) {
      const m = /:\s*(-?[0-9]+(?:[.,][0-9]+)?)/.exec(part);
      if (m && ok(num(m[1]))) vals.push(num(m[1]));
    }
    console.log(`Inflation: Monatsraten ${year} laut Meldungen: ${line.trim() || '—'}`);
    if (months.length && vals.length >= Math.ceil(months.length * 0.6)) {
      rate = vals.reduce((x, y) => x + y, 0) / vals.length;
      sources = `Monatsmittel aus ${vals.length} Destatis-Meldungen`;
    }
  }
  if (rate == null) {
    console.log('Inflation: Titel ohne verwertbare Zahl —\n' + news.slice(0, 40).map(x => `  ${day(x.ms)}: ${x.title}`).join('\n'));
    throw new Error('keine Prognose in den Meldungen: ' + raw.slice(0, 200));
  }
  return {
    year,
    rate: Math.round(rate * 100) / 100,
    month: new Date().toISOString().slice(0, 7),
    sources,
    fetchedAt: new Date().toISOString(),
  };
}
