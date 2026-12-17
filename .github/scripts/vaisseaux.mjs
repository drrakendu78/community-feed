// SPDX-FileCopyrightText: © 2026 Djamel Lazreg (drrakendu78) <https://djamellazreg.fr>
// SPDX-License-Identifier: LicenseRef-PolyForm-Strict-1.0.0
//
// La liste des vaisseaux du flux (community-feed/vaisseaux/vaisseaux.json), tirée de la liste OFFICIELLE de RSI (la
// matrice des vaisseaux du site, publique, la même que lit SHIPSNATCHER). L'appli la télécharge à chaque démarrage
// (src-tauri/src/vaisseaux_feed.rs) : un vaisseau qui sort arrive dans le hangar sans mise à jour de l'appli.
//
// Tourne seul dans le dépôt du flux, deux fois par jour (.github/workflows/vaisseaux.yml) : il ne publie que si la liste a
// changé, et jamais une liste suspecte (moins de 150 vaisseaux, une page qui n'est pas du JSON…).
//
// RSI refuse parfois la machine de GitHub (page anti-robots, HTTP 403 : 15/12 et 17/12/2026) ou ne répond pas : la passe
// finit alors SANS erreur, avec un avertissement, et rien n'est publié (la liste en ligne reste la dernière bonne ; la
// passe suivante réessaie). Elle échoue seulement si la liste n'a pas été lue chez RSI depuis 3 jours : une vraie panne
// doit se voir. Aucun contournement de leur protection (même demande, même identité).
//
//   node generer.mjs [--sortie <fichier>]   en local : écrit le fichier (par défaut ./vaisseaux.json), rien d'autre
//   node generer.mjs --github                dans GitHub Actions : met à jour vaisseaux/vaisseaux.json par l'API GitHub
//                                            (GITHUB_TOKEN, GITHUB_REPOSITORY), puis vide le cache de jsDelivr
//
// Node ≥ 18, aucune dépendance.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MATRICE = 'https://robertsspaceindustries.com/ship-matrix/index';
const CHEMIN_FLUX = 'vaisseaux/vaisseaux.json';
const SCHEMA = 'stelliverse-vaisseaux/1';
const MINIMUM = 150;
const IMAGES = 'https://media.robertsspaceindustries.com/';
const AGENT = 'Mozilla/5.0 (compatible; community-feed vaisseaux)';

const args = process.argv.slice(2);
const val = (nom, defaut) => { const i = args.indexOf(nom); return i >= 0 && args[i + 1] ? args[i + 1] : defaut; };

/** RSI refuse (anti-robots, surcharge) ou ne répond pas : pas une erreur du flux, la passe suivante réessaie. */
class RsiIndisponible extends Error {}
const REFUS = new Set([403, 429, 500, 502, 503, 504]);
const DELAI_PANNE = 3 * 24 * 3600e3; // 3 jours sans liste lue chez RSI : une vraie panne, la passe échoue
const ETAPE_TEMOIN = 'Liste lue chez RSI'; // l'étape du workflow qui ne tourne que si la liste a été lue

async function lireJson(url, options = {}) {
  let r, texte;
  try {
    r = await fetch(url, { ...options, headers: { 'User-Agent': AGENT, Accept: 'application/json', ...(options.headers || {}) }, signal: AbortSignal.timeout(60_000) });
    texte = await r.text();
  } catch (e) { throw new RsiIndisponible(`${url} : injoignable (${e?.name === 'TimeoutError' ? 'délai dépassé' : String(e?.message || e)})`); }
  if (!r.ok) { const m = `${url} : HTTP ${r.status} ${texte.slice(0, 200)}`; throw REFUS.has(r.status) ? new RsiIndisponible(m) : new Error(m); }
  // une page (anti-robots, maintenance) au lieu de la liste, même avec un code 200 : RSI refuse, pas une erreur du flux
  try { return JSON.parse(texte); } catch { throw new RsiIndisponible(`${url} : la réponse n'est pas du JSON (${texte.slice(0, 120).replace(/\s+/g, ' ')})`); }
}

const texte = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const nombre = (v, max) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 100) / 100 : null; };
const capitale = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

function image(v) {
  const u = String(v?.media?.[0]?.images?.store_small ?? '');
  return u.startsWith(IMAGES) && u.length <= 300 && !/["'<>\s]/.test(u) ? u : '';
}

// Une fiche de la matrice → les champs dont l'appli a besoin (noms et codes tels que RSI les écrit : ce sont aussi ceux
// de l'import du hangar RSI).
function fiche(v) {
  const taille = texte(v.size, 20).toLowerCase();
  const type = texte(v.type, 30).toLowerCase();
  return {
    name: texte(v.name, 80),
    maker: texte(v.manufacturer?.code, 10).toUpperCase(),
    focus: texte(v.focus, 80),
    type: capitale(type),
    size: capitale(taille === 'null' ? '' : taille),
    img: image(v),
    length: nombre(v.length, 3000),
    width: nombre(v.beam, 3000),
    height: nombre(v.height, 3000),
    mass: nombre(v.mass, 1e9),
    cargo: nombre(v.cargocapacity, 1e6),
    crewMin: nombre(v.min_crew, 500),
    crewMax: nombre(v.max_crew, 500),
    scm: nombre(v.scm_speed, 5000),
    boost: nombre(v.afterburner_speed, 5000),
    ground: taille === 'vehicle' || type === 'ground',
    concept: texte(v.production_status, 30) !== 'flight-ready',
    rsiId: Number.isInteger(Number(v.id)) ? Number(v.id) : null,
    url: /^\/pledge\/[\w\-/.]+$/.test(String(v.url ?? '')) ? String(v.url) : '',
  };
}

async function liste() {
  const j = await lireJson(MATRICE);
  if (!j || j.success !== 1 || !Array.isArray(j.data)) throw new Error('matrice RSI : format inattendu');
  const vus = new Set();
  const vaisseaux = j.data.map(fiche).filter((v) => {
    const cle = v.name.toLowerCase();
    if (!v.name || !/^[A-Z0-9_]{2,10}$/.test(v.maker) || vus.has(cle)) return false;
    vus.add(cle);
    return true;
  }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (vaisseaux.length < MINIMUM) throw new Error(`matrice RSI : ${vaisseaux.length} vaisseaux seulement, rien n'est publié`);
  const empreinte = crypto.createHash('sha256').update(JSON.stringify(vaisseaux)).digest('hex');
  return { schema: SCHEMA, source: MATRICE, genere: new Date().toISOString(), empreinte, nombre: vaisseaux.length, vaisseaux };
}

// ── GitHub : une mise à jour d'un seul fichier par l'API (pas de clone du flux, qui pèse des centaines de Mo) ──
async function github(contenu) {
  const depot = process.env.GITHUB_REPOSITORY, jeton = process.env.GITHUB_TOKEN;
  if (!depot || !jeton) throw new Error('--github : GITHUB_REPOSITORY et GITHUB_TOKEN sont nécessaires');
  const api = `https://api.github.com/repos/${depot}/contents/${CHEMIN_FLUX}`;
  const entetes = { Authorization: `Bearer ${jeton}`, 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json' };
  for (let essai = 1; essai <= 3; essai++) {
    let sha = null, ancienne = null;
    const r = await fetch(`${api}?ref=main`, { headers: { ...entetes, 'User-Agent': AGENT } });
    if (r.ok) {
      const f = await r.json();
      sha = f.sha;
      try { ancienne = JSON.parse(Buffer.from(f.content, 'base64').toString('utf8')).empreinte; } catch {}
    } else if (r.status !== 404) throw new Error(`lecture de ${CHEMIN_FLUX} : HTTP ${r.status}`);
    if (ancienne === contenu.empreinte) { console.log(`inchangée : ${contenu.nombre} vaisseaux, rien à publier`); return false; }
    const corps = { message: `data(vaisseaux): ${contenu.nombre} vaisseaux (liste officielle RSI) — ${contenu.genere.slice(0, 10)}`,
      content: Buffer.from(JSON.stringify(contenu, null, 1) + '\n').toString('base64'), branch: 'main', ...(sha ? { sha } : {}) };
    const p = await fetch(api, { method: 'PUT', headers: { ...entetes, 'User-Agent': AGENT, 'Content-Type': 'application/json' }, body: JSON.stringify(corps) });
    if (p.ok) { console.log(`publiée : ${contenu.nombre} vaisseaux`); return true; }
    // 409 / 422 : le fichier a bougé entre la lecture et l'écriture (Stelliverse Release pousse aussi dans le flux)
    if ((p.status === 409 || p.status === 422) && essai < 3) { await new Promise((ok) => setTimeout(ok, 3000 * essai)); continue; }
    throw new Error(`écriture de ${CHEMIN_FLUX} : HTTP ${p.status} ${(await p.text()).slice(0, 200)}`);
  }
  return false;
}

/** La dernière passe où la liste a VRAIMENT été lue chez RSI (son étape témoin a tourné ; une passe d'avant ce témoin qui
 *  a réussi l'avait lue aussi). → { date (null si aucune), vues (passes réussies examinées) }. Le jeton a « actions: read ». */
async function derniereLecture() {
  const depot = process.env.GITHUB_REPOSITORY, ici = String(process.env.GITHUB_RUN_ID || '');
  const h = { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json', 'User-Agent': AGENT };
  const r = await fetch(`https://api.github.com/repos/${depot}/actions/workflows/vaisseaux.yml/runs?status=success&per_page=20`, { headers: h, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`passes de la tâche : HTTP ${r.status}`);
  let vues = 0;
  for (const run of (await r.json()).workflow_runs || []) {
    if (String(run.id) === ici) continue;
    vues++;
    const j = await fetch(`https://api.github.com/repos/${depot}/actions/runs/${run.id}/jobs`, { headers: h, signal: AbortSignal.timeout(20_000) });
    if (!j.ok) throw new Error(`étapes de la passe ${run.id} : HTTP ${j.status}`);
    const temoin = ((await j.json()).jobs || []).flatMap((x) => x.steps || []).find((s) => s.name === ETAPE_TEMOIN);
    if (!temoin || temoin.conclusion === 'success') return { date: new Date(run.created_at), vues };
  }
  return { date: null, vues };
}

/** Une valeur pour les étapes suivantes du workflow (`steps.liste.outputs.<cle>`). */
const sortieEtape = (cle, valeur) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${cle}=${valeur}\n`); };

async function principal() {
  let contenu;
  try {
    contenu = await liste();
  } catch (e) {
    if (!(e instanceof RsiIndisponible) || !args.includes('--github')) throw e;
    let lu = null;
    try { lu = await derniereLecture(); } catch (x) { console.log(`::warning title=Dernière lecture inconnue::${String(x.message).slice(0, 160)}`); }
    if (lu && lu.date && Date.now() - lu.date.getTime() > DELAI_PANNE) throw new Error(`RSI ne donne plus la liste depuis le ${lu.date.toISOString().slice(0, 16).replace('T', ' ')} UTC (plus de 3 jours) — ${e.message}`);
    if (lu && !lu.date && lu.vues >= 6) throw new Error(`RSI n'a donné la liste à aucune des ${lu.vues} dernières passes — ${e.message}`);
    console.log(`::warning title=RSI indisponible::${e.message.replace(/\s+/g, ' ').slice(0, 170)} — rien de changé, la passe suivante réessaie${lu && lu.date ? ` (liste lue pour la dernière fois le ${lu.date.toISOString().slice(0, 16).replace('T', ' ')} UTC)` : ''}`);
    sortieEtape('etat', 'rsi');
    return;
  }
  if (args.includes('--github')) {
    sortieEtape('etat', 'ok');
    if (await github(contenu)) {
      // jsDelivr garde @main en cache plusieurs heures : on le vide pour que les joueurs l'aient tout de suite
      const purge = `https://purge.jsdelivr.net/gh/${process.env.GITHUB_REPOSITORY}@main/${CHEMIN_FLUX}`;
      const r = await fetch(purge, { headers: { 'User-Agent': AGENT } }).catch(() => null);
      console.log(`cache jsDelivr : ${r ? r.status : 'injoignable'}`);
    }
    return;
  }
  const sortie = path.resolve(val('--sortie', 'vaisseaux.json'));
  fs.mkdirSync(path.dirname(sortie), { recursive: true });
  fs.writeFileSync(sortie, JSON.stringify(contenu, null, 1) + '\n');
  console.log(`${contenu.nombre} vaisseaux → ${sortie} (empreinte ${contenu.empreinte.slice(0, 12)})`);
}

principal().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
