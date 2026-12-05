import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.js';
import { exemples } from './helpers.js';

const silent = { info() {}, error() {} };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from('JFIF-fausse-photo-pour-test'), Buffer.from([0xff, 0xd9])]);
const tmp = (p = 'recetteur-sauv-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const GZ = { 'Content-Type': 'application/gzip' };

async function boot({ dir = tmp(), options = {} } = {}) {
  const app = createApp({ dataDir: dir, log: silent, options });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const json = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const download = async () => Buffer.from(await (await fetch(`${base}/api/sauvegarde`)).arrayBuffer());
  const restore = async (buf, qs = '', headers = GZ) => {
    const res = await fetch(`${base}/api/sauvegarde/restaurer${qs}`, { method: 'POST', headers, body: buf });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { app, base, json, dir, download, restore, close: () => new Promise((r) => app.server.close(r)) };
}

/** Une installation avec 2 recettes, une photo, un favori, une note, un repas et une case de courses cochée. */
async function garnie(opts) {
  const t = await boot(opts);
  await t.json('POST', '/api/import', [exemples[0], exemples[1]]);
  const [a, b] = Object.keys(t.app.stores.recettes.data.recettes);
  await t.json('PATCH', `/api/recettes/${a}`, { favori: true, etoiles: 4, memo: 'Moins de sel' });
  await fetch(`${t.base}/api/recettes/${a}/photo`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: JPEG });
  await fetch(`${t.base}/api/recettes/${a}/photo?t=vignette`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: JPEG });
  await t.json('POST', '/api/menu', { date: '2026-12-07', slot: 'soir', recipeId: a, servings: 6 });
  await t.json('PUT', '/api/courses/2026-12-07', { coches: ['lait'], manuels: [{ id: 'x1', texte: 'Piles', coche: false }] });
  await t.json('PUT', '/api/stock', ['sel', 'poivre']);
  return { ...t, a, b };
}

// ---- construction d'archives « à la main » pour les cas hostiles
function tarEntry(name, data, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.fill(0x20, 148, 156);
  h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const x of h) sum += x;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
const archive = (entries) => zlib.gzipSync(Buffer.concat([...entries.map(([n, d, t]) => tarEntry(n, Buffer.from(d), t)), Buffer.alloc(1024)]));
const META = JSON.stringify({ format: 'recetteur-sauvegarde/v1', cree_le: '2026-12-01T10:00:00Z', version_app: 'test' });

test('la sauvegarde est une archive .tar.gz lisible par un outil standard', async () => {
  const t = await garnie();
  const res = await fetch(`${t.base}/api/sauvegarde`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /gzip/);
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="recetteur-\d{4}-\d{2}-\d{2}_\d{4}\.tar\.gz"$/);
  const file = path.join(t.dir, 'out.tar.gz');
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const names = execFileSync('tar', ['-tzf', file]).toString().trim().split('\n').sort();
  assert.deepEqual(names, ['etat.json', 'menu.json', `photos/${t.a}.full.jpg`, `photos/${t.a}.thumb.jpg`, 'recettes.json', 'sauvegarde.json']);
  const out = tmp();
  execFileSync('tar', ['-xzf', file, '-C', out]);
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'sauvegarde.json'), 'utf8'));
  assert.deepEqual([meta.format, meta.recettes, meta.photos, meta.repas], ['recetteur-sauvegarde/v1', 2, 1, 1]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'recettes.json'), 'utf8')).recettes[t.a].memo, 'Moins de sel');
  assert.deepEqual(fs.readFileSync(path.join(out, 'photos', `${t.a}.full.jpg`)), JPEG);
  await t.close();
});

test('aller-retour : tout est retrouvé sur une installation vide (mode remplacer)', async () => {
  const src = await garnie();
  const archiveBuf = await src.download();
  await src.close();

  const dst = await boot();
  const apercu = await dst.restore(archiveBuf, '?mode=remplacer&apercu=1');
  assert.equal(apercu.status, 200);
  assert.deepEqual([apercu.body.apercu, apercu.body.sauvegarde.recettes, apercu.body.sauvegarde.photos, apercu.body.sauvegarde.repas, apercu.body.nouvelles, apercu.body.actuel.recettes], [true, 2, 1, 1, 2, 0]);
  assert.equal(Object.keys(dst.app.stores.recettes.data.recettes).length, 0, 'un aperçu n’écrit rien');
  assert.equal(fs.existsSync(path.join(dst.dir, 'photos')), false);

  const r = await dst.restore(archiveBuf, '?mode=remplacer');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ajoutees, 2);
  const e = (await dst.json('GET', `/api/recettes/${src.a}`)).body;
  assert.equal(e.favori, true);
  assert.equal(e.etoiles, 4);
  assert.equal(e.memo, 'Moins de sel');
  assert.equal(e.recette.titre, src.app.stores.recettes.data.recettes[src.a].recette.titre);
  assert.ok(e.photo?.full && e.photo?.thumb);
  const photo = await fetch(`${dst.base}/api/recettes/${src.a}/photo`);
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), JPEG);
  const menu = (await dst.json('GET', '/api/menu')).body;
  assert.deepEqual(menu.map((m) => [m.date, m.slot, m.recipeId, m.servings]), [['2026-12-07', 'soir', src.a, 6]]);
  assert.deepEqual((await dst.json('GET', '/api/courses/2026-12-07')).body.manuels.map((m) => m.texte), ['Piles']);
  assert.deepEqual((await dst.json('GET', '/api/stock')).body, ['sel', 'poivre']);
  assert.ok(!fs.readdirSync(dst.dir).some((f) => f.startsWith('.restauration')), 'le dossier de travail est nettoyé');
  // Les données sont bien sur le disque (pas seulement en mémoire).
  assert.ok(JSON.parse(fs.readFileSync(path.join(dst.dir, 'recettes.json'), 'utf8')).recettes[src.a]);
  // Un nouveau repas ne réutilise pas un identifiant existant.
  const next = (await dst.json('POST', '/api/menu', { date: '2026-12-08', slot: 'midi', recipeId: src.b, servings: 2 })).body;
  assert.ok(next.id > menu[0].id);
  await dst.close();
});

test('mode remplacer : copie de sécurité de l’état actuel, minuteurs conservés, anciennes photos supprimées', async () => {
  const src = await garnie();
  const buf = await src.download();
  await src.close();

  const dst = await garnie();
  await dst.json('POST', '/api/recettes', { ...exemples[2] });
  const autre = Object.keys(dst.app.stores.recettes.data.recettes).find((id) => id !== dst.a && id !== dst.b);
  await fetch(`${dst.base}/api/recettes/${autre}/photo`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: JPEG });
  const timer = (await dst.json('POST', '/api/minuteurs', { secondes: 600, libelle: 'Pâtes' })).body;
  const r = await dst.restore(buf, '?mode=remplacer');
  assert.equal(r.status, 200);
  assert.match(r.body.copie_de_securite, /^avant-restauration-.*\.tar\.gz$/);
  const safety = path.join(dst.dir, 'sauvegardes', r.body.copie_de_securite);
  assert.ok(fs.statSync(safety).size > 0);
  assert.ok(execFileSync('tar', ['-tzf', safety]).toString().includes(`photos/${autre}.full.jpg`), 'la copie de sécurité contient l’ancien état');
  assert.equal(dst.app.stores.recettes.data.recettes[autre], undefined, 'la recette absente de la sauvegarde disparaît');
  assert.equal(fs.existsSync(path.join(dst.dir, 'photos', `${autre}.full.jpg`)), false);
  assert.deepEqual((await dst.json('GET', '/api/minuteurs')).body.minuteurs.map((m) => m.id), [timer.id]);
  await dst.close();
});

test('mode compléter : ajoute seulement les recettes absentes, sans écraser ni toucher au menu', async () => {
  const src = await garnie();
  const buf = await src.download();
  await src.close();

  const dst = await boot();
  await dst.json('POST', '/api/import', exemples[0]); // la même recette que `a`, déjà modifiée ici
  const id = Object.keys(dst.app.stores.recettes.data.recettes)[0];
  await dst.json('PATCH', `/api/recettes/${id}`, { memo: 'Version d’ici' });
  const r = await dst.restore(buf, '?mode=completer');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.nouvelles, r.body.existantes, r.body.ajoutees], [1, 1, 1]);
  assert.equal(r.body.copie_de_securite, undefined);
  assert.equal(dst.app.stores.recettes.data.recettes[id].memo, 'Version d’ici', 'l’existante n’est pas écrasée');
  assert.equal(Object.keys(dst.app.stores.recettes.data.recettes).length, 2);
  assert.equal((await dst.json('GET', '/api/menu')).body.length, 0, 'le menu actuel n’est pas touché');
  await dst.close();
});

test('refus : mauvais en-tête, requête inter-sites, fichier quelconque, archive tronquée ou d’un autre format', async () => {
  const t = await garnie();
  const good = await t.download();
  const before = JSON.stringify(t.app.stores.recettes.data);
  assert.equal((await t.restore(good, '?mode=remplacer', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await t.restore(good, '?mode=remplacer', { ...GZ, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await t.restore(good, '?mode=écraser')).status, 400);
  const garbage = await t.restore(Buffer.from('ceci n’est pas une archive'));
  assert.equal(garbage.status, 400);
  assert.match(garbage.body.erreur, /illisible/);
  const cut = await t.restore(good.subarray(0, Math.floor(good.length / 2)), '?mode=remplacer');
  assert.equal(cut.status, 400, JSON.stringify(cut.body));
  const autre = await t.restore(archive([['sauvegarde.json', JSON.stringify({ format: 'recetteur-sauvegarde/v9' })], ['recettes.json', '{"recettes":{}}']]), '?mode=remplacer');
  assert.equal(autre.status, 400);
  assert.match(autre.body.erreur, /plus récent/);
  const sansMeta = await t.restore(archive([['recettes.json', '{"recettes":{}}']]), '?mode=remplacer');
  assert.equal(sansMeta.status, 400);
  assert.equal(JSON.stringify(t.app.stores.recettes.data), before, 'aucun refus ne modifie les données');
  assert.equal(fs.existsSync(path.join(t.dir, 'sauvegardes')), false, 'pas de copie de sécurité pour une restauration refusée');
  await t.close();
});

test('archive hostile : chemins, fausses photos, recettes invalides, menu truqué', async () => {
  const t = await boot();
  const ok = exemples[0];
  const entries = [
    ['sauvegarde.json', META],
    ['recettes.json', JSON.stringify({ recettes: {
      bonne: { recette: ok, favori: true, etoiles: 99, memo: 'x'.repeat(9000) },
      cassee: { recette: { titre: '' } },
      '../evasion': { recette: ok },
      __proto__: { recette: ok },
      constructor: { recette: ok },
    } })],
    ['menu.json', JSON.stringify({ suivant: 1, repas: [
      { id: 1, date: '2026-12-07', slot: 'soir', recipeId: 'bonne', servings: 4 },
      { id: 2, date: '2026-12-07', slot: 'soir', recipeId: 'inconnue', servings: 4 },
      { id: 3, date: 'demain', slot: 'soir', recipeId: 'bonne', servings: 4 },
      { id: 4, date: '2026-12-07', slot: 'brunch', recipeId: 'bonne', servings: 4 },
      { id: 5, date: '2026-12-08', slot: 'midi', recipeId: 'bonne', servings: 9999 },
    ] })],
    ['etat.json', JSON.stringify({ courses: { '2026-12-07': { coches: ['a'], manuels: [{ id: 1, texte: 'y'.repeat(500) }] }, 'pas-une-date': {} }, stock: ['sel', 'sel', 42], minuteurs: [{ id: 'pirate' }] })],
    ['photos/bonne.full.jpg', JPEG],
    ['photos/cassee.full.jpg', JPEG],
    ['photos/constructor.full.png', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['photos/../../evasion.jpg', JPEG],
    ['../../evasion.json', '{}'],
    ['/etc/passwd', 'root'],
    ['photos/Bad Name.jpg', JPEG],
    ['lien', '', '2'], // lien symbolique : ignoré
  ];
  const r = await t.restore(archive(entries), '?mode=remplacer');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rec = t.app.stores.recettes.data.recettes;
  assert.deepEqual(Object.keys(rec).sort(), ['bonne', 'constructor']);
  assert.equal(rec.bonne.etoiles, 5);
  assert.equal(rec.bonne.memo.length, 5000);
  assert.deepEqual(Object.keys(rec.bonne.photo).sort(), ['full', 'v']);
  assert.equal(rec.constructor.photo, null, 'une fausse image n’est pas conservée');
  assert.equal(r.body.invalides, 2); // « cassee » et « ../evasion »
  assert.match(r.body.avertissements.join(' '), /photo\(s\) ignorée/);
  assert.deepEqual(t.app.stores.menu.data.repas.map((m) => [m.id, m.servings]), [[1, 4], [5, 100]]);
  assert.equal(t.app.stores.menu.data.suivant, 6);
  assert.deepEqual(Object.keys(t.app.stores.etat.data.courses), ['2026-12-07']);
  assert.equal(t.app.stores.etat.data.courses['2026-12-07'].manuels[0].texte.length, 200);
  assert.deepEqual(t.app.stores.etat.data.stock, ['sel', '42']);
  assert.deepEqual(t.app.stores.etat.data.minuteurs, [], 'les minuteurs d’une archive ne sont jamais repris');
  assert.deepEqual(fs.readdirSync(path.join(t.dir, 'photos')), ['bonne.full.jpg']);
  const dehors = [path.join(t.dir, '..', 'evasion.jpg'), path.join(t.dir, '..', '..', 'evasion.json'), '/evasion.json'];
  assert.ok(dehors.every((f) => !fs.existsSync(f)));
  await t.close();
});

test('archive trop grosse une fois décompressée : refusée sans tout charger', async () => {
  const t = await boot();
  // 200 Mo de zéros se compressent en ~200 Ko : plus grand que la limite d'un fichier json (128 Mo).
  const big = Buffer.alloc(200 * 1024 * 1024);
  const r = await t.restore(archive([['sauvegarde.json', META], ['recettes.json', big]]), '?mode=remplacer');
  assert.equal(r.status, 400);
  assert.match(r.body.erreur, /trop volumineux/);
  await t.close();
});

test('copie automatique : écrite une fois, pas de doublon si rien n’a changé, rotation, état', async () => {
  const dossier = tmp('recetteur-auto-');
  const t = await garnie({ options: { sauvegarde_dossier: dossier, sauvegarde_conserver: 2 } });
  assert.equal((await t.json('GET', '/api/sauvegarde/etat')).body.auto.derniere, null);
  const first = await t.app.backups.runAuto();
  assert.match(first.fichier, /^recetteur-\d{4}-\d{2}-\d{2}_\d{4}\.tar\.gz$/);
  assert.ok(fs.existsSync(path.join(dossier, first.fichier)));
  assert.equal(await t.app.backups.runAuto(), null, 'rien de neuf : pas de nouvelle copie');
  await t.json('PATCH', `/api/recettes/${t.b}`, { favori: true });
  assert.equal(await t.app.backups.runAuto(), null, 'changement mais copie de moins d’un jour : on attend');
  const etat = (await t.json('GET', '/api/sauvegarde/etat')).body;
  assert.equal(etat.auto.actif, true);
  assert.equal(etat.auto.derniere.fichier, first.fichier);
  assert.deepEqual(etat.contenu, { recettes: 2, photos: 1, repas: 1 });
  // « Copier maintenant » force une copie ; la rotation garde `sauvegarde_conserver` fichiers.
  for (const stamp of ['2026-01-01_0100', '2026-01-02_0100']) fs.writeFileSync(path.join(dossier, `recetteur-${stamp}.tar.gz`), 'ancien');
  const forced = await t.json('POST', '/api/sauvegarde/auto');
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  const files = fs.readdirSync(dossier).filter((f) => f.endsWith('.tar.gz')).sort();
  assert.equal(files.length, 2);
  assert.ok(!files.includes('recetteur-2026-01-01_0100.tar.gz'));
  assert.deepEqual(fs.readdirSync(dossier).filter((f) => f.endsWith('.tmp')), []);
  // Et la copie se restaure.
  const vide = await boot();
  try {
    const r = await vide.restore(fs.readFileSync(path.join(dossier, forced.body.fichier)), '?mode=remplacer&apercu=1');
    assert.equal(r.body.sauvegarde.recettes, 2);
  } finally {
    await vide.close();
    await t.close();
  }
});

test('copie automatique : dossier inutilisable → erreur visible, rien ne plante ; sans dossier → désactivée', async () => {
  const bloc = path.join(tmp(), 'fichier');
  fs.writeFileSync(bloc, 'x');
  const t = await garnie({ options: { sauvegarde_dossier: path.join(bloc, 'sous-dossier') } });
  assert.equal(await t.app.backups.runAuto(), null);
  const etat = (await t.json('GET', '/api/sauvegarde/etat')).body;
  assert.ok(etat.auto.erreur);
  const forced = await t.json('POST', '/api/sauvegarde/auto');
  assert.equal(forced.status, 500);
  await t.close();

  const off = await boot({ options: { sauvegarde_dossier: 'relatif/pas-absolu' } });
  assert.equal(off.app.config.sauvegarde_dossier, '');
  assert.equal((await off.json('GET', '/api/sauvegarde/etat')).body.auto.actif, false);
  assert.equal((await off.json('POST', '/api/sauvegarde/auto')).status, 400);
  await off.close();
});

test('la sauvegarde ne passe pas par le serveur MCP (routes en flux ignorées par dispatch)', async () => {
  const t = await garnie();
  assert.equal((await t.app.dispatch('GET', '/api/sauvegarde')).status, 404);
  assert.equal((await t.app.dispatch('POST', '/api/sauvegarde/restaurer', {})).status, 404);
  await t.close();
});
