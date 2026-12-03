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

/** Aktuelle Meldungen zur deutschen Inflation (Titel + Datum), frei per RSS. */
export async function inflationHeadlines(year) {
  const queries = [
    `Inflation Prognose Deutschland ${year}`,
    `Inflationsrate Deutschland ${year} Jahresdurchschnitt`,
    `Bundesbank Prognose Inflation ${year}`,
    `Inflationsrate Deutschland Statistisches Bundesamt`,
  ];
  const cutoff = Date.now() - 75 * 86400000;     // nur die letzten ~2,5 Monate
  const seen = new Set();
  const out = [];
  for (const q of queries) {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=de&gl=DE&ceid=DE:de`;
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Argus inflation reader)' },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) { console.log(`Inflation-Feed „${q}“: HTTP ${r.status}`); continue; }
      const xml = await r.text();
      for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/g)) {
        const it = m[0];
        const title = decodeXml((it.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]);
        const ms = new Date(decodeXml((it.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/) || [])[1])).getTime();
        if (!title || isNaN(ms) || ms < cutoff) continue;
        const k = title.toLowerCase().replace(/[^a-z0-9äöüß]/g, '').slice(0, 70);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ title, ms });
      }
    } catch (e) { console.log(`Inflation-Feed „${q}“: ${e.message}`); }
  }
  out.sort((a, b) => b.ms - a.ms);
  console.log(`Inflation-Feeds: ${out.length} Meldungen.`);
  return out.slice(0, 80);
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
  const news = await inflationHeadlines(year);
  if (news.length < 3) throw new Error('zu wenige Meldungen in den Feeds');
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const prompt = [
    `Heutiges Datum: ${new Date().toISOString().slice(0, 10)}.`,
    `Hier sind aktuelle Nachrichten-Schlagzeilen (Datum: Titel):`,
    ...news.map(x => `${day(x.ms)}: ${x.title}`),
    ``,
    `Wie hoch ist danach die aktuelle PROGNOSE fuer die Inflationsrate in Deutschland`,
    `im Gesamtjahr ${year} (Verbraucherpreisindex, Jahresdurchschnitt, in Prozent)?`,
    `Stuetze dich NUR auf Zahlen, die in diesen Schlagzeilen stehen, bevorzugt die`,
    `neuesten Prognosen von Bundesbank, ifo, IfW, IWF, EU-Kommission, Sachverstaendigenrat`,
    `oder Statistischem Bundesamt. Ist das Jahr fast vorbei, zaehlt der gemessene bzw.`,
    `erwartete Jahresdurchschnitt. Monatsraten allein sind KEINE Jahresprognose.`,
    `Steht keine passende Zahl in den Schlagzeilen, antworte RATE=NONE. Nichts erfinden.`,
    ``,
    `Antworte NUR mit einer Zeile in exakt diesem Format, ohne weiteren Text:`,
    `RATE=<zahl mit punkt als dezimaltrennzeichen>|QUELLEN=<institut1, institut2>`,
    `Beispiel: RATE=2.1|QUELLEN=Bundesbank, ifo`,
  ].join('\n');

  const raw = await gen(key, prompt);
  if (/RATE\s*=\s*NONE/i.test(raw)) {
    console.log('Inflation: Titel ohne Jahresprognose —\n' + news.slice(0, 25).map(x => `  ${day(x.ms)}: ${x.title}`).join('\n'));
    throw new Error('keine Prognose in den Meldungen');
  }
  const m = /RATE\s*=\s*([0-9]+(?:[.,][0-9]+)?)/i.exec(raw);
  if (!m) throw new Error('keine Rate erkannt: ' + raw.slice(0, 160));
  const rate = parseFloat(m[1].replace(',', '.'));
  // Plausibilitaet: Deutschland lag seit 1950 nie ausserhalb dieses Bandes.
  if (!isFinite(rate) || rate < -3 || rate > 15) {
    throw new Error('unplausible Rate: ' + rate);
  }
  const qs = /QUELLEN\s*=\s*(.+)$/im.exec(raw);
  return {
    year,
    rate: Math.round(rate * 100) / 100,
    month: new Date().toISOString().slice(0, 7),
    sources: qs ? qs[1].trim().slice(0, 120) : '',
    fetchedAt: new Date().toISOString(),
  };
}
