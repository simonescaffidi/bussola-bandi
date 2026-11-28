// API protette da chiave (header x-api-key): usate dal task pianificato e per la manutenzione.
const express = require('express');
const router = express.Router();
const db = require('../db');
const { sendAlert } = require('../alert');
const { upsertBando } = require('../bandi-store');
const { notificaNuovi } = require('../notify');
const { eseguiTutti } = require('../importers');
const { impronta } = require('../importers/monitor');

function requireApiKey(req, res, next) {
  const key = req.get('x-api-key');
  if (!key || !process.env.INGEST_API_KEY || key !== process.env.INGEST_API_KEY) return res.status(401).json({ error: 'unauthorized' });
  next();
}
router.use(requireApiKey);
const json = express.json({ limit: '5mb' });

// Inserimento/aggiornamento di bandi trovati dall'agente giornaliero.
router.post('/ingest', json, async (req, res) => {
  try {
    const { bandi, segnalazione_id } = req.body || {};
    if (!Array.isArray(bandi)) return res.status(400).json({ error: 'bandi deve essere un array' });
    const nuovi = [], scartati = [];
    for (const b of bandi) {
      if (!b || !b.id || !b.title_it || !/^https?:\/\//.test(b.link || '')) { scartati.push(b && b.id); continue; }
      b.origine = b.origine || 'agente';
      if (await upsertBando(b)) nuovi.push(b);
    }
    if (segnalazione_id) await db.query(`UPDATE segnalazioni SET stato='convertita' WHERE id=$1`, [segnalazione_id]);
    const email = await notificaNuovi(nuovi);
    res.json({ ok: true, totale: bandi.length, nuovi: nuovi.length, scartati, email_inviate: email });
  } catch (e) {
    console.error(e);
    await sendAlert('POST /api/ingest', e);
    res.status(500).json({ error: 'errore interno' });
  }
});

// Avvio degli importatori automatici (?solo=incentivitalia,eu,rss,monitor). Risponde subito, il lavoro prosegue in background.
// Se un giro completo è finito da meno di 3 ore non riparte, salvo ?forza=1.
router.post('/import', async (req, res) => {
  const solo = String(req.query.solo || '').split(',').filter(Boolean);
  if (!solo.length && req.query.forza !== '1') {
    const { rows } = await db.query(`SELECT max(created_at) AS t FROM import_log WHERE ok AND importer = 'monitor'`);
    if (rows[0].t && Date.now() - new Date(rows[0].t).getTime() < 3 * 3600 * 1000) return res.json({ ok: true, avviato: false, recente: true });
  }
  eseguiTutti(solo).then(r => console.log('Import completato', JSON.stringify(r))).catch(e => console.error(e));
  res.json({ ok: true, avviato: true });
});

router.get('/import/stato', async (req, res) => {
  const log = await db.query('SELECT importer, ok, dettagli, created_at FROM import_log ORDER BY id DESC LIMIT 12');
  const tot = await db.query(`SELECT origine, count(*)::int AS n FROM bandi WHERE attivo GROUP BY origine ORDER BY n DESC`);
  const fonti = await db.query(`SELECT gruppo, count(*)::int AS n, count(*) FILTER (WHERE monitor_status='ok')::int AS lette, count(*) FILTER (WHERE changed_at IS NOT NULL AND (last_checked_at IS NULL OR changed_at > last_checked_at))::int AS cambiate FROM fonti GROUP BY gruppo ORDER BY n DESC`);
  const segn = await db.query(`SELECT stato, count(*)::int AS n FROM segnalazioni GROUP BY stato`);
  res.json({ bandi_attivi: tot.rows, fonti: fonti.rows, segnalazioni: segn.rows, log: log.rows });
});

// Verifica di raggiungibilità di un sito dal server (per capire quali fonti bloccano il cloud).
router.get('/probe', async (req, res) => {
  const urls = [].concat(req.query.url || []).slice(0, 12);
  const out = [];
  for (const u of urls) {
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BussolaBandi/1.0)', Range: 'bytes=0-2000' }, signal: ctrl.signal });
      const body = await r.text();
      clearTimeout(timer);
      out.push({ url: u, status: r.status, ms: Date.now() - t0, bytes: body.length });
    } catch (e) {
      out.push({ url: u, errore: e.name === 'AbortError' ? 'timeout' : e.message + (e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : ''), ms: Date.now() - t0 });
    }
  }
  res.json(out);
});

// Fonti da leggere: prima quelle la cui pagina è cambiata dall'ultimo controllo dell'agente, poi le meno recenti.
router.get('/fonti/da-controllare', async (req, res) => {
  const n = Math.min(parseInt(req.query.n, 10) || 40, 100);
  const gruppo = req.query.gruppo || null;
  const { rows } = await db.query(
    `SELECT id, nome, gruppo, area, regione, url_bandi, note,
            (changed_at IS NOT NULL AND (last_checked_at IS NULL OR changed_at > last_checked_at)) AS cambiata
     FROM fonti
     WHERE url_bandi <> '' AND ($2::text IS NULL OR gruppo = $2) AND ($3::boolean IS NOT TRUE OR monitor_status <> 'ok')
     ORDER BY (changed_at IS NOT NULL AND (last_checked_at IS NULL OR changed_at > last_checked_at)) DESC,
              (gruppo = 'Altri enti erogatori') ASC, last_checked_at ASC NULLS FIRST, id LIMIT $1`, [n, gruppo, req.query.non_lette === '1']);
  await db.query('UPDATE fonti SET last_checked_at = now() WHERE id = ANY($1)', [rows.map(r => r.id)]);
  res.json(rows);
});

// Aggiunta di una nuova fonte al registro (scoperta dall'agente).
router.post('/fonti', json, async (req, res) => {
  const f = req.body || {};
  if (!f.nome || !/^https?:\/\//.test(f.url_bandi || '')) return res.status(400).json({ error: 'nome e url_bandi obbligatori' });
  const gruppi = ['Nazionali ed europee', 'Regioni e fondi UE regionali', 'Finanziarie e agenzie regionali', 'Camere di Commercio', 'GAL', 'FLAG (pesca)', 'Fonti tematiche', 'Altri enti erogatori'];
  const chiave = String(f.url_bandi).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '') + '|' + String(f.nome).toLowerCase().slice(0, 60);
  const r = await db.query(
    `INSERT INTO fonti (chiave, nome, gruppo, area, regione, url, url_bandi, feed, verificato, note) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,true,$8) ON CONFLICT (chiave) DO NOTHING RETURNING id`,
    [chiave, f.nome, gruppi.includes(f.gruppo) ? f.gruppo : 'Altri enti erogatori', f.area || '', f.regione || '', f.url_bandi, f.feed || '', f.note || 'Aggiunta dall\'agente']);
  res.json({ ok: true, aggiunta: r.rowCount === 1 });
});

// Lettore esterno: un computer con connessione italiana legge le fonti che il server non raggiunge
// (blocchi sui server esteri, pagine in JavaScript) e manda qui la pagina; l'impronta si calcola come per le altre.
router.get('/fonti/esterne', async (req, res) => {
  const { rows } = await db.query(`SELECT id, url_bandi FROM fonti WHERE url_bandi ~ '^https?://' AND (monitor_status <> 'ok' OR esterno_at IS NOT NULL) ORDER BY id`);
  res.json(rows);
});
router.post('/fonti/esterne', express.json({ limit: '4mb' }), async (req, res) => {
  const b = req.body || {};
  const { rows } = await db.query(`SELECT id, url_bandi, hash FROM fonti WHERE id = $1`, [parseInt(b.id, 10) || 0]);
  if (!rows.length) return res.status(404).json({ error: 'fonte non trovata' });
  const f = rows[0];
  const h = impronta(String(b.html || '').slice(0, 3000000), f.url_bandi);
  if (!h) return res.json({ ok: true, letta: false });
  const cambiata = !!(f.hash && f.hash !== h);
  await db.query(`UPDATE fonti SET hash=$2, esterno_at=now(), monitor_at=now(), monitor_status='ok', changed_at = CASE WHEN $3 THEN now() ELSE changed_at END WHERE id=$1`, [f.id, h, cambiata]);
  res.json({ ok: true, letta: true, cambiata });
});

// Correzione dell'indirizzo di una fonte (pagina bandi spostata) o delle sue note.
router.post('/fonti/:id', json, async (req, res) => {
  const f = req.body || {};
  if (f.url_bandi !== undefined && !/^https?:\/\//.test(f.url_bandi)) return res.status(400).json({ error: 'url_bandi non valido' });
  const r = await db.query(`UPDATE fonti SET url_bandi = COALESCE($2, url_bandi), note = COALESCE($3, note), hash = CASE WHEN $2 IS NULL THEN hash ELSE NULL END WHERE id = $1`,
    [req.params.id, f.url_bandi || null, f.note === undefined ? null : String(f.note).slice(0, 500)]);
  res.json({ ok: true, aggiornate: r.rowCount });
});

// Scheda completa di un bando (requisiti, spese, procedura, FAQ) e messa in evidenza.
router.post('/bandi/:id/dettagli', json, async (req, res) => {
  const d = req.body || {};
  const r = await db.query(`UPDATE bandi SET dettagli = $2, in_evidenza = COALESCE($3, in_evidenza) WHERE id = $1`, [req.params.id, JSON.stringify(d.dettagli || {}), typeof d.in_evidenza === 'boolean' ? d.in_evidenza : null]);
  res.json({ ok: true, aggiornati: r.rowCount });
});

// Richieste di assistenza arrivate dal sito.
router.get('/richieste', async (req, res) => {
  const { rows } = await db.query(`SELECT * FROM richieste ORDER BY id DESC LIMIT 200`);
  res.json(rows);
});

// Segnalazioni (avvisi/decreti/notizie dai feed) ancora da trasformare in schede bando.
router.get('/segnalazioni', async (req, res) => {
  const n = Math.min(parseInt(req.query.n, 10) || 40, 100);
  const { rows } = await db.query(`SELECT id, fonte_nome, regione, titolo, link, estratto, pubblicato FROM segnalazioni WHERE stato='nuova' ORDER BY pubblicato DESC NULLS LAST, id DESC LIMIT $1`, [n]);
  res.json(rows);
});
router.post('/segnalazioni/:id', json, async (req, res) => {
  const stato = ['convertita', 'scartata', 'nuova'].includes((req.body || {}).stato) ? req.body.stato : 'scartata';
  await db.query('UPDATE segnalazioni SET stato=$2 WHERE id=$1', [req.params.id, stato]);
  res.json({ ok: true });
});

// Fonti che il controllo automatico non riesce a leggere.
router.get('/fonti/non-lette', async (req, res) => {
  const { rows } = await db.query(`SELECT id, nome, gruppo, regione, url_bandi, monitor_status FROM fonti WHERE url_bandi ~ '^https?://' AND monitor_status <> 'ok' ORDER BY gruppo, id`);
  res.json(rows);
});

// Traduzioni in inglese dei bandi arrivati solo in italiano.
router.get('/traduzioni/mancanti', async (req, res) => {
  const n = Math.min(parseInt(req.query.n, 10) || 60, 150);
  const { rows } = await db.query(`SELECT id, title_it, categoria_it, importo_it, sintesi_it FROM bandi WHERE attivo AND NOT tradotto ORDER BY in_evidenza DESC, (regione IN ('Nazionale','Multiregionale')) DESC, data_chiusura ASC NULLS LAST LIMIT $1`, [n]);
  res.json(rows);
});
router.post('/traduzioni', json, async (req, res) => {
  const lista = Array.isArray((req.body || {}).traduzioni) ? req.body.traduzioni : [];
  let n = 0;
  for (const t of lista) {
    if (!t || !t.id || !t.title_en || !t.sintesi_en) continue;
    const r = await db.query(`UPDATE bandi SET title_en=$2, sintesi_en=$3, importo_en=COALESCE(NULLIF($4,''), importo_en), categoria_en=COALESCE(NULLIF($5,''), categoria_en), tradotto=true WHERE id=$1`,
      [t.id, String(t.title_en).slice(0, 300), String(t.sintesi_en).slice(0, 900), t.importo_en || '', t.categoria_en || '']);
    n += r.rowCount;
  }
  res.json({ ok: true, aggiornati: n });
});

// Esclusione di un bando chiuso, doppione o errato: resta fuori anche ai prossimi import. {"escluso": false} lo riattiva.
router.post('/bandi/:id/escludi', json, async (req, res) => {
  const b = req.body || {};
  const escluso = b.escluso !== false;
  const r = await db.query(`UPDATE bandi SET escluso=$2, attivo=NOT $2, motivo_esclusione=$3 WHERE id=$1`, [req.params.id, escluso, String(b.motivo || '').slice(0, 300)]);
  res.json({ ok: true, aggiornati: r.rowCount });
});

// Correzione puntuale di alcuni campi di un bando (link, date, importo, testi italiani).
const CAMPI_CORREGGIBILI = ['title_it', 'link', 'scadenza', 'data_apertura', 'data_chiusura', 'importo_it', 'sintesi_it', 'beneficiari', 'forma', 'provincia'];
router.post('/bandi/:id/correggi', json, async (req, res) => {
  const b = req.body || {};
  const campi = CAMPI_CORREGGIBILI.filter(c => b[c] !== undefined);
  if (!campi.length) return res.status(400).json({ error: 'nessun campo da correggere', ammessi: CAMPI_CORREGGIBILI });
  if (b.link !== undefined && !/^https?:\/\//.test(b.link)) return res.status(400).json({ error: 'link non valido' });
  const set = campi.map((c, i) => `${c} = $${i + 2}`).join(', ');
  const testoCambiato = campi.some(c => ['title_it', 'importo_it', 'sintesi_it'].includes(c));
  const r = await db.query(`UPDATE bandi SET ${set}, updated_at = now()${testoCambiato ? ', tradotto = false' : ''} WHERE id = $1`, [req.params.id, ...campi.map(c => (b[c] === '' && c.startsWith('data_')) ? null : b[c])]);
  res.json({ ok: true, aggiornati: r.rowCount, campi });
});

// Bandi importanti ancora senza scheda completa.
router.get('/bandi/senza-scheda', async (req, res) => {
  const n = Math.min(parseInt(req.query.n, 10) || 10, 50);
  const { rows } = await db.query(`SELECT id, title_it, ente, link, data_chiusura FROM bandi WHERE attivo AND dettagli IS NULL AND livello = 'nazionale' AND origine <> 'eu' AND ente !~* '^comune' ORDER BY data_chiusura ASC NULLS LAST LIMIT $1`, [n]);
  res.json(rows);
});

// Elenco compatto dei bandi attivi, per evitare duplicati.
router.get('/bandi', async (req, res) => {
  const { rows } = await db.query(`SELECT id, title_it, ente, regione, data_chiusura, origine FROM bandi WHERE attivo AND ($1::text IS NULL OR regione = $1) ORDER BY updated_at DESC LIMIT 2000`, [req.query.regione || null]);
  res.json(rows);
});

module.exports = router;
