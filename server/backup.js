// Sauvegarde et restauration complètes : recettes (avec favoris, notes, historique), photos, menu et courses.
//
// Format : une archive .tar.gz (ustar, sans aucune dépendance) dont le contenu reproduit le dossier de données :
//   sauvegarde.json   description (format, date, version, effectifs)
//   recettes.json  menu.json  etat.json
//   photos/<id>.full.jpg  photos/<id>.thumb.jpg …
// Elle s'ouvre avec n'importe quel outil d'archive : en cas de catastrophe, on peut récupérer les fichiers à la main.
//
// Rien de ce qui est lu dans une archive n'est cru sur parole : noms de fichiers en liste blanche, tailles plafonnées
// (y compris après décompression), recettes revalidées, photos reconnues d'après leurs octets, menu et courses nettoyés.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { validateRecipe } from '../shared/recipe.js';

export const FORMAT_SAUVEGARDE = 'recetteur-sauvegarde/v1';
export const CONTENT_TYPE = 'application/gzip';

const MAX_JSON = 128 * 1024 * 1024; // un fichier .json de l'archive
const MAX_PHOTO = 6 * 1024 * 1024; // comme l'envoi d'une photo
const MAX_TOTAL = 1024 * 1024 * 1024; // taille totale APRÈS décompression (protège d'une « bombe » gzip)
const INTERVALLE_AUTO_MS = 24 * 3600 * 1000;
const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/;
const PHOTO_FILE = /^([a-z0-9][a-z0-9-]*)\.(full|thumb)\.(jpg|png|webp)$/;
const AUTO_FILE = /^recetteur-\d{4}-\d{2}-\d{2}_\d{4}\.tar\.gz$/;
const SECURITY_FILE = /^avant-restauration-.*\.tar\.gz$/;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const SLOTS = ['matin', 'midi', 'soir'];

const fail = (status, message) => Object.assign(new Error(message), { status });
const bad = (message) => fail(400, message);

// ------------------------------------------------------------------ tar (ustar)

function tarHeader(name, size, mtimeMs) {
  const b = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const i = name.lastIndexOf('/');
    if (i < 1 || Buffer.byteLength(name.slice(i + 1)) > 100 || Buffer.byteLength(name.slice(0, i)) > 155) throw new Error(`nom trop long pour l'archive : ${name}`);
    prefix = name.slice(0, i);
    name = name.slice(i + 1);
  }
  b.write(name, 0, 100, 'utf8');
  b.write('0000644\0', 100);
  b.write('0000000\0', 108);
  b.write('0000000\0', 116);
  b.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  b.write(`${Math.floor(mtimeMs / 1000).toString(8).padStart(11, '0')}\0`, 136);
  b.fill(0x20, 148, 156); // la somme de contrôle se calcule avec des espaces à sa place
  b.write('0', 156);
  b.write('ustar\0', 257);
  b.write('00', 263);
  b.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const x of b) sum += x;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return b;
}

const cstr = (b, from, len) => {
  const s = b.subarray(from, from + len);
  const z = s.indexOf(0);
  return s.subarray(0, z < 0 ? len : z).toString('utf8');
};

function parseHeader(h) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  const stored = parseInt(cstr(h, 148, 8).trim(), 8);
  if (!Number.isFinite(stored) || stored !== sum) throw bad('Archive illisible : ce n’est pas une sauvegarde Recetteur (en-tête invalide).');
  if (h[124] & 0x80) throw bad('Archive refusée : fichier démesuré.');
  const size = parseInt(cstr(h, 124, 12).trim() || '0', 8);
  if (!Number.isSafeInteger(size) || size < 0) throw bad('Archive illisible (taille invalide).');
  const prefix = cstr(h, 257, 6).startsWith('ustar') ? cstr(h, 345, 155) : '';
  const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
  return { name: (prefix ? `${prefix}/` : '') + cstr(h, 0, 100), size, type };
}

/** File d'octets : on ne concatène que ce qu'on consomme (pas de recopie quadratique sur un gros fichier). */
class Bytes {
  chunks = [];
  length = 0;
  push(c) {
    this.chunks.push(c);
    this.length += c.length;
  }
  take(n) {
    if (this.length < n) return null;
    const out = [];
    let need = n;
    while (need > 0) {
      const c = this.chunks[0];
      if (c.length <= need) {
        out.push(c);
        need -= c.length;
        this.chunks.shift();
      } else {
        out.push(c.subarray(0, need));
        this.chunks[0] = c.subarray(need);
        need = 0;
      }
    }
    this.length -= n;
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }
}

/** Entrées d'un flux tar : { name, type, data }. Refuse dès l'en-tête une entrée plus grosse que `maxOf(name)`. */
async function* readTar(source, maxOf) {
  const q = new Bytes();
  let cur = null;
  let ended = false;
  for await (const chunk of source) {
    q.push(chunk);
    for (;;) {
      if (!cur) {
        const h = q.take(512);
        if (!h) break;
        if (h.every((x) => x === 0)) { ended = true; continue; } // blocs de fin d'archive
        if (ended) throw bad('Archive illisible (données après la fin).');
        const e = parseHeader(h);
        if (e.size > maxOf(e)) throw bad(`Archive refusée : « ${e.name} » est trop volumineux.`);
        cur = { ...e, pad: (512 - (e.size % 512)) % 512 };
      }
      const raw = q.take(cur.size + cur.pad);
      if (!raw) break;
      yield { name: cur.name, type: cur.type, data: raw.subarray(0, cur.size) };
      cur = null;
    }
  }
  if (cur) throw bad('Archive tronquée : le fichier est incomplet (envoi interrompu ?).');
}

/** Nom autorisé dans une archive, ou null. Tout le reste est ignoré (jamais écrit sur le disque). */
function classify(rawName) {
  const name = rawName.replace(/^(\.\/)+/, '');
  if (['sauvegarde.json', 'recettes.json', 'menu.json', 'etat.json'].includes(name)) return { kind: 'json', name };
  const m = /^photos\/([^/]+)$/.exec(name);
  if (m && PHOTO_FILE.test(m[1])) return { kind: 'photo', name: m[1] };
  return null;
}

// ------------------------------------------------------------------ nettoyage des données lues

const clampInt = (v, min, max, dflt = min) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const isoOr = (v, dflt = null) => (ISO.test(String(v ?? '')) ? String(v) : dflt);
const stamp = (v, dflt) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : dflt);

function cleanEntry(id, raw, photos, nowIso) {
  if (!SAFE_ID.test(id) || id.length > 90 || !raw || typeof raw !== 'object') return { ok: false, titre: id };
  const { recipe } = validateRecipe(raw.recette);
  if (!recipe) return { ok: false, titre: raw.recette?.titre ?? id };
  const files = photos.get(id);
  const e = {
    id,
    recette: recipe,
    photo: files?.full ? { v: Math.round(Number(raw.photo?.v)) || Date.now(), full: files.full, ...(files.thumb ? { thumb: files.thumb } : {}) } : null,
    favori: !!raw.favori,
    etoiles: clampInt(raw.etoiles, 0, 5, 0),
    memo: String(raw.memo ?? '').slice(0, 5000),
    derniere_cuisson: isoOr(raw.derniere_cuisson),
    nb_cuissons: clampInt(raw.nb_cuissons, 0, 100000, 0),
    cree_le: stamp(raw.cree_le, nowIso),
    modifie_le: stamp(raw.modifie_le, nowIso),
  };
  if (Array.isArray(raw.cuissons_manuelles)) e.cuissons_manuelles = raw.cuissons_manuelles.filter((d) => ISO.test(String(d))).slice(-200);
  return { ok: true, entry: e };
}

function cleanMenu(raw, known) {
  const seen = new Set();
  const repas = [];
  for (const r of Array.isArray(raw?.repas) ? raw.repas : []) {
    if (!r || typeof r !== 'object' || repas.length >= 5000) continue;
    const id = Math.round(Number(r.id));
    if (!(id >= 1) || seen.has(id) || !ISO.test(String(r.date)) || !SLOTS.includes(r.slot) || !known(r.recipeId)) continue;
    seen.add(id);
    repas.push({ id, date: r.date, slot: r.slot, recipeId: r.recipeId, servings: clampInt(r.servings, 1, 100, 4), position: clampInt(r.position, 0, 1000, 0), fait: !!r.fait });
  }
  const suivant = Math.max(Math.round(Number(raw?.suivant)) || 1, 1 + repas.reduce((m, r) => Math.max(m, r.id), 0));
  return { version: 1, suivant, repas };
}

function cleanEtat(raw) {
  const courses = {};
  const weeks = Object.keys(raw?.courses && typeof raw.courses === 'object' ? raw.courses : {}).filter((k) => ISO.test(k)).sort().slice(-12);
  for (const k of weeks) {
    const c = raw.courses[k] ?? {};
    courses[k] = {
      coches: (Array.isArray(c.coches) ? c.coches : []).map(String).slice(0, 2000),
      manuels: (Array.isArray(c.manuels) ? c.manuels : []).slice(0, 500).filter((m) => m && typeof m === 'object')
        .map((m) => ({ id: String(m.id), texte: String(m.texte ?? '').slice(0, 200), coche: !!m.coche })),
    };
  }
  const stock = [...new Set((Array.isArray(raw?.stock) ? raw.stock : []).map(String))].slice(0, 2000);
  return { courses, stock };
}

// ------------------------------------------------------------------

/**
 * @param {object} o
 * @param {string} o.dataDir
 * @param {{recettes:object, menu:object, etat:object}} o.stores  JsonStore (recettes, menu, etat)
 * @param {(b:Buffer)=>{ext:string}|null} o.sniffImage
 * @param {string} [o.dossier]    dossier des copies automatiques ('' = désactivées)
 * @param {number} [o.conserver]  nombre de copies automatiques conservées
 * @param {string} [o.version]
 */
export function createBackups({ dataDir, stores, sniffImage, log = console, dossier = '', conserver = 7, version = 'dev', now = () => new Date() }) {
  const { recettes, menu, etat } = stores;
  const photosDir = path.join(dataDir, 'photos');
  const safetyDir = path.join(dataDir, 'sauvegardes');
  const stateFile = path.join(dataDir, 'sauvegarde-auto.json');
  const keep = Math.min(60, Math.max(1, Math.round(Number(conserver)) || 7));
  let timers = [];
  let running = false;

  const photoFiles = () => {
    let names = [];
    try { names = fs.readdirSync(photosDir); } catch { /* pas encore de photo */ }
    return names.filter((n) => PHOTO_FILE.test(n) && Object.hasOwn(recettes.data.recettes, PHOTO_FILE.exec(n)[1]));
  };
  const etatSansMinuteurs = () => ({ ...etat.data, minuteurs: undefined }); // les minuteurs sont éphémères : on ne les sauvegarde pas

  function counts() {
    return { recettes: Object.keys(recettes.data.recettes).length, photos: photoFiles().filter((n) => n.includes('.full.')).length, repas: menu.data.repas.length };
  }

  // ---- écriture

  async function put(out, buf) {
    if (!out.write(buf)) await once(out, 'drain');
  }
  async function putFile(out, name, buf, mtimeMs = Date.now()) {
    await put(out, tarHeader(name, buf.length, mtimeMs));
    await put(out, buf);
    if (buf.length % 512) await put(out, Buffer.alloc(512 - (buf.length % 512)));
  }

  /** Écrit l'archive tar (non compressée) dans `out`. Les données JSON sont figées au début : l'archive est cohérente. */
  async function pack(out) {
    const c = counts();
    const jsons = [
      ['sauvegarde.json', { format: FORMAT_SAUVEGARDE, cree_le: now().toISOString(), version_app: version, recettes: c.recettes, photos: c.photos, repas: c.repas }, true],
      ['recettes.json', recettes.data],
      ['menu.json', menu.data],
      ['etat.json', etatSansMinuteurs()],
    ].map(([name, data, pretty]) => [name, Buffer.from(JSON.stringify(data, null, pretty ? 2 : 0))]);
    const files = photoFiles();
    for (const [name, buf] of jsons) await putFile(out, name, buf);
    for (const f of files) {
      let buf;
      try { buf = fs.readFileSync(path.join(photosDir, f)); } catch { continue; } // photo supprimée pendant l'écriture
      await putFile(out, `photos/${f}`, buf);
    }
    await put(out, Buffer.alloc(1024)); // fin d'archive
  }

  /** Archive compressée vers un flux (réponse HTTP, fichier). */
  async function writeTo(dest) {
    const gz = zlib.createGzip({ level: 6 });
    const piped = pipeline(gz, dest);
    piped.catch(() => {}); // l'erreur est relancée plus bas ; évite une « promesse rejetée non gérée » en attendant
    try {
      await pack(gz);
      gz.end();
    } catch (e) {
      gz.destroy(e);
    }
    await piped;
  }

  const localStamp = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  };
  const downloadName = () => `recetteur-${localStamp(now())}.tar.gz`;

  async function writeFile(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await writeTo(fs.createWriteStream(tmp));
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    return fs.statSync(file).size;
  }

  function prune(dir, re, n) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => re.test(f)).sort(); } catch { return; }
    for (const f of names.slice(0, Math.max(0, names.length - n))) fs.rmSync(path.join(dir, f), { force: true });
  }

  // ---- lecture

  /** Lit une archive. `stage` : dossier où poser les photos (null = on les compte seulement). */
  async function readArchive(readable, stage) {
    const gunzip = zlib.createGunzip();
    readable.on('error', (e) => gunzip.destroy(e));
    readable.pipe(gunzip);
    let total = 0;
    const counted = (async function* () {
      for await (const c of gunzip) {
        total += c.length;
        if (total > MAX_TOTAL) throw bad('Archive refusée : contenu décompressé trop volumineux (1 Go maximum).');
        yield c;
      }
    })();
    const arc = { json: {}, photos: new Map(), photosRefusees: 0 };
    try {
      // Un fichier inconnu (en-tête « pax » d'un autre outil, dossier…) est toléré s'il est petit, puis ignoré.
      const cap = (h) => { const k = classify(h.name); return !k ? 64 * 1024 : k.kind === 'photo' ? MAX_PHOTO : MAX_JSON; };
      for await (const e of readTar(counted, cap)) {
        const k = e.type === '0' ? classify(e.name) : null;
        if (!k) continue;
        if (k.kind === 'json') {
          try { arc.json[k.name] = JSON.parse(e.data.toString('utf8')); } catch { throw bad(`« ${k.name} » est illisible dans cette archive.`); }
        } else {
          if (!sniffImage(e.data)) { arc.photosRefusees++; continue; } // pas une vraie image : jamais conservée
          const [, id, kind, ext] = PHOTO_FILE.exec(k.name);
          if (stage) {
            fs.mkdirSync(stage, { recursive: true });
            fs.writeFileSync(path.join(stage, k.name), e.data);
          }
          arc.photos.set(id, { ...(arc.photos.get(id) ?? {}), [kind]: ext });
        }
      }
    } catch (e) {
      gunzip.destroy();
      readable.unpipe(gunzip);
      if (e.status) throw e;
      throw bad('Fichier illisible : ce n’est pas une archive de sauvegarde Recetteur (.tar.gz).');
    }
    return arc;
  }

  /**
   * Restauration.
   *  - « completer » : ajoute les recettes absentes (avec photos, favoris, notes) ; ne touche à rien d'autre ;
   *  - « remplacer » : remplace tout (recettes, photos, menu, courses) par le contenu de la sauvegarde. Une copie de
   *    sécurité de l'état actuel est faite avant (dossier sauvegardes/ des données).
   * `apercu` : décrit ce qui se passerait, sans rien écrire.
   */
  async function restore(readable, { mode = 'completer', apercu = false } = {}) {
    if (!['completer', 'remplacer'].includes(mode)) throw bad('mode : completer ou remplacer.');
    const stage = apercu ? null : fs.mkdtempSync(path.join(dataDir, '.restauration-'));
    try {
      const arc = await readArchive(readable, stage);
      const meta = arc.json['sauvegarde.json'];
      if (!meta || typeof meta.format !== 'string' || !meta.format.startsWith('recetteur-sauvegarde/')) throw bad('Ce fichier n’est pas une sauvegarde Recetteur (sauvegarde.json absent).');
      if (meta.format !== FORMAT_SAUVEGARDE) throw bad(`Sauvegarde d’un format plus récent (${meta.format}) : mettez Recetteur à jour.`);
      const brut = arc.json['recettes.json']?.recettes;
      if (!brut || typeof brut !== 'object') throw bad('Cette sauvegarde ne contient pas de recettes.');

      const nowIso = now().toISOString();
      const incoming = new Map();
      const invalides = [];
      for (const [id, raw] of Object.entries(brut)) {
        const c = cleanEntry(id, raw, arc.photos, nowIso);
        if (c.ok) incoming.set(id, c.entry);
        else invalides.push(c.titre);
      }
      const present = (id) => Object.hasOwn(recettes.data.recettes, id);
      const ajoutees = [...incoming.keys()].filter((id) => mode === 'remplacer' || !present(id));
      const avertissements = [];
      if (invalides.length) avertissements.push(`${invalides.length} recette(s) invalide(s) ignorée(s) : ${invalides.slice(0, 5).join(', ')}${invalides.length > 5 ? '…' : ''}.`);
      if (arc.photosRefusees) avertissements.push(`${arc.photosRefusees} photo(s) ignorée(s) (ce ne sont pas des images valides).`);

      const rapport = {
        apercu, mode,
        sauvegarde: { cree_le: stamp(meta.cree_le, null), version_app: String(meta.version_app ?? ''), recettes: incoming.size, photos: [...arc.photos.values()].filter((p) => p.full).length, repas: Array.isArray(arc.json['menu.json']?.repas) ? arc.json['menu.json'].repas.length : 0 },
        actuel: counts(),
        nouvelles: [...incoming.keys()].filter((id) => !present(id)).length,
        existantes: [...incoming.keys()].filter(present).length,
        ajoutees: ajoutees.length,
        invalides: invalides.length,
        avertissements,
      };
      if (apercu) return rapport;

      if (mode === 'remplacer') {
        // Copie de sécurité de l'état actuel, avant d'y toucher.
        const name = `avant-restauration-${localStamp(now())}.tar.gz`;
        await writeFile(path.join(safetyDir, name));
        prune(safetyDir, SECURITY_FILE, 3);
        rapport.copie_de_securite = name;
      }

      // Photos d'abord (un fichier orphelin est inoffensif ; une fiche sans fichier serait montrée sans photo).
      fs.mkdirSync(photosDir, { recursive: true });
      if (mode === 'remplacer') for (const f of fs.readdirSync(photosDir)) if (PHOTO_FILE.test(f)) fs.rmSync(path.join(photosDir, f), { force: true });
      for (const id of ajoutees) {
        for (const kind of ['full', 'thumb']) {
          const ext = incoming.get(id).photo?.[kind];
          if (!ext) continue;
          const file = `${id}.${kind}.${ext}`;
          for (const old of fs.readdirSync(photosDir)) if (old.startsWith(`${id}.${kind}.`)) fs.rmSync(path.join(photosDir, old), { force: true });
          fs.renameSync(path.join(stage, file), path.join(photosDir, file));
        }
      }

      if (mode === 'remplacer') {
        const ids = new Set(incoming.keys());
        const newMenu = cleanMenu(arc.json['menu.json'], (id) => ids.has(id));
        const newEtat = cleanEtat(arc.json['etat.json']);
        recettes.update((d) => { d.recettes = Object.fromEntries(incoming); });
        menu.update((d) => { d.repas = newMenu.repas; d.suivant = newMenu.suivant; });
        etat.update((d) => { d.courses = newEtat.courses; d.stock = newEtat.stock; }); // minuteurs en cours conservés
        rapport.sauvegarde.repas = newMenu.repas.length;
      } else if (ajoutees.length) {
        recettes.update((d) => { for (const id of ajoutees) d.recettes[id] = incoming.get(id); });
      }
      log.info(`Sauvegarde restaurée (${mode}) : ${ajoutees.length} recette(s).`);
      return rapport;
    } finally {
      if (stage) fs.rmSync(stage, { recursive: true, force: true });
    }
  }

  // ---- copie automatique

  const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
  const writeState = (s) => { try { fs.writeFileSync(stateFile, JSON.stringify(s)); } catch (e) { log.error(`${path.basename(stateFile)} : ${e.message}`); } };

  function signature() {
    const h = crypto.createHash('sha1');
    h.update(JSON.stringify([recettes.data, menu.data, etatSansMinuteurs()]));
    for (const f of photoFiles()) {
      const st = fs.statSync(path.join(photosDir, f));
      h.update(`${f}:${st.size}:${Math.round(st.mtimeMs)};`);
    }
    return h.digest('hex');
  }

  /**
   * Écrit une copie dans le dossier configuré si quelque chose a changé depuis la dernière et qu'elle a plus d'un jour
   * (`force` : toujours). Ne lève jamais : l'échec est consigné et visible dans l'état.
   */
  async function runAuto({ force = false } = {}) {
    if (!dossier) return null;
    if (running) return null;
    running = true;
    const st = readState();
    try {
      const sig = signature();
      const exists = st.fichier && fs.existsSync(path.join(dossier, st.fichier));
      if (!force && exists && (st.signature === sig || Date.now() - (st.at ?? 0) < INTERVALLE_AUTO_MS)) return null;
      const fichier = `recetteur-${localStamp(now())}.tar.gz`;
      const taille = await writeFile(path.join(dossier, fichier));
      prune(dossier, AUTO_FILE, keep);
      writeState({ signature: sig, at: Date.now(), fichier, taille });
      log.info(`Copie de sauvegarde : ${path.join(dossier, fichier)} (${Math.round(taille / 1024)} Ko).`);
      return { fichier, taille };
    } catch (e) {
      if (st.erreur !== e.message) log.error(`Copie de sauvegarde impossible dans ${dossier} : ${e.message}`); // une fois par cause, pas toutes les 30 min
      writeState({ ...st, erreur: e.message, erreur_le: now().toISOString() });
      return null;
    } finally {
      running = false;
    }
  }

  function status() {
    const st = readState();
    const derniere = st.fichier && fs.existsSync(path.join(dossier || '.', st.fichier)) ? { fichier: st.fichier, le: new Date(st.at).toISOString(), taille: st.taille } : null;
    return { contenu: counts(), auto: { actif: !!dossier, dossier: dossier || null, conserver: keep, derniere, erreur: st.erreur && (!st.at || st.erreur_le > new Date(st.at).toISOString()) ? st.erreur : null } };
  }

  function start() {
    if (!dossier || timers.length) return;
    const tick = () => runAuto();
    timers = [setTimeout(tick, 60_000), setInterval(tick, 30 * 60_000)];
    for (const t of timers) t.unref?.();
  }
  function stop() {
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    timers = [];
  }

  return { writeTo, downloadName, restore, runAuto, status, start, stop, pack, counts };
}
