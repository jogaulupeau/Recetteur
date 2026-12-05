import { h, icon, toast, fill, confirmDialog } from '../dom.js';
import { api, apiUrl } from '../api.js';
import { reloadRecettes } from '../state.js';

const plural = (n, un, plus = `${un}s`) => `${n} ${n > 1 ? plus : un}`;
const when = (iso) => { try { return new Date(iso).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' }); } catch { return iso; } };
const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} Mo` : `${Math.max(1, Math.round(n / 1024))} Ko`);

export async function render({ root }) {
  const info = await api.get('sauvegarde/etat');
  const { contenu, auto } = info;
  const resume = (c) => `${plural(c.recettes, 'recette')}, ${plural(c.photos, 'photo')}, ${plural(c.repas, 'repas planifié')}`;

  // ---- copie automatique
  const autoBox = h('div', { class: 'stack' });
  function drawAuto(a) {
    fill(autoBox,
      a.actif
        ? h('p', { style: { margin: 0 } }, `Une copie est enregistrée chaque jour (si quelque chose a changé) dans ${a.dossier} ; les ${a.conserver} dernières sont conservées. Ce dossier est accessible par le partage « share » de Home Assistant (Samba…) : pensez à en recopier une de temps en temps ailleurs que sur ce serveur.`)
        : h('p', { class: 'muted', style: { margin: 0 } }, 'Les copies automatiques sont désactivées (option « sauvegarde_dossier » de l’app, vide).'),
      a.derniere ? h('p', { class: 'small', style: { margin: 0 } }, `Dernière copie : ${when(a.derniere.le)} — ${a.derniere.fichier} (${size(a.derniere.taille)}).`) : (a.actif ? h('p', { class: 'small muted', style: { margin: 0 } }, 'Aucune copie pour l’instant : la première est faite dans la minute qui suit le démarrage de l’app.') : null),
      a.erreur ? h('div', { class: 'status bad' }, h('strong', {}, 'Dernière copie impossible'), h('span', {}, a.erreur)) : null,
      a.actif ? h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: copyNow }, icon('refresh', 16), 'Faire une copie maintenant')) : null);
  }
  async function copyNow(ev) {
    ev.currentTarget.disabled = true;
    try {
      const r = await api.post('sauvegarde/auto');
      toast(`Copie enregistrée (${size(r.taille)}).`, { type: 'ok' });
    } catch (e) {
      toast(e.message, { type: 'error', ms: 6000 });
    }
    drawAuto((await api.get('sauvegarde/etat')).auto);
  }
  drawAuto(auto);

  // ---- restauration
  const out = h('div', { class: 'stack' });
  const picker = h('input', { type: 'file', accept: '.gz,.tgz,application/gzip,application/x-gzip', class: 'sr-only', id: 'file-restore' });
  const drop = h('label', { class: 'dropzone', for: 'file-restore' }, icon('upload', 22), h('div', {}, 'Déposez une sauvegarde (.tar.gz) ici, ou cliquez pour la choisir'));
  let file = null;

  async function analyse(f) {
    file = f;
    fill(out);
    if (!f) return;
    try {
      drawPreview(await api.postRaw('sauvegarde/restaurer?apercu=1&mode=completer', f, 'application/gzip'));
    } catch (e) {
      fill(out, h('div', { class: 'status bad' }, h('strong', {}, 'Lecture impossible'), h('span', {}, e.message)));
    }
  }
  function drawPreview(p) {
    const s = p.sauvegarde;
    fill(out,
      h('h3', { style: { margin: 0 } }, 'Contenu de la sauvegarde'),
      h('div', { class: 'status' },
        h('strong', {}, s.cree_le ? `Faite le ${when(s.cree_le)}` : 'Date inconnue'),
        h('span', {}, resume(s)),
        h('span', { class: 'small muted' }, `Dans l’app en ce moment : ${resume(p.actuel)}.`)),
      p.avertissements.map((w) => h('div', { class: 'status' }, h('span', { class: 'warn' }, w))),
      h('div', { class: 'stack' },
        h('div', { class: 'stack' },
          h('button', { class: 'btn primary', disabled: !p.nouvelles, onclick: () => run('completer', p) }, icon('plus', 18), p.nouvelles ? `Ajouter les ${plural(p.nouvelles, 'recette manquante', 'recettes manquantes')}` : 'Aucune recette manquante'),
          h('span', { class: 'small muted' }, `Recommandé. Les ${plural(p.existantes, 'recette')} déjà présente${p.existantes > 1 ? 's' : ''} ne sont pas modifiées, ni le menu ni les courses.`)),
        h('div', { class: 'stack' },
          h('button', { class: 'btn danger', onclick: () => run('remplacer', p) }, icon('refresh', 18), 'Tout remplacer par cette sauvegarde'),
          h('span', { class: 'small muted' }, 'Recettes, photos, menu et courses reviennent à l’état de la sauvegarde. Une copie de l’état actuel est faite juste avant.'))));
  }
  async function run(mode, p) {
    if (mode === 'remplacer' && !(await confirmDialog(`Remplacer les ${plural(p.actuel.recettes, 'recette')} actuelles par les ${plural(p.sauvegarde.recettes, 'recette')} de la sauvegarde ? Le menu et les courses seront aussi remplacés. Une copie de l’état actuel est faite avant.`, { ok: 'Remplacer', danger: true, title: 'Tout remplacer' }))) return;
    try {
      const r = await api.postRaw(`sauvegarde/restaurer?mode=${mode}`, file, 'application/gzip');
      await reloadRecettes();
      toast(mode === 'remplacer' ? `Sauvegarde restaurée (${plural(r.ajoutees, 'recette')}).` : `${plural(r.ajoutees, 'recette ajoutée', 'recettes ajoutées')}.`, { type: 'ok' });
      location.hash = '#/recettes';
    } catch (e) {
      toast(e.message, { type: 'error', ms: 7000 });
    }
  }
  picker.addEventListener('change', () => analyse(picker.files[0]));
  drop.addEventListener('dragover', (e) => (e.preventDefault(), drop.classList.add('over')));
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); analyse(e.dataTransfer.files[0]); });

  root.append(
    h('a', { class: 'btn ghost sm', href: '#/recettes' }, icon('left', 16), 'Recettes'),
    h('div', { class: 'page-head' }, h('h1', {}, 'Sauvegarde')),
    h('div', { class: 'stack' },
      h('section', { class: 'card stack' },
        h('h2', { style: { margin: 0 } }, 'Télécharger une sauvegarde'),
        h('p', { style: { margin: 0 } }, `Un seul fichier avec tout : ${resume(contenu)}, plus vos favoris, notes, courses et stock. Gardez-le hors de Home Assistant (ordinateur, cloud) : c’est lui qui vous sauve si le serveur est perdu.`),
        h('div', { class: 'row' },
          h('a', { class: 'btn primary', href: apiUrl('sauvegarde'), download: '' }, icon('upload', 18), 'Télécharger la sauvegarde'),
          h('a', { class: 'btn sm', href: apiUrl('export'), download: 'recetteur-recettes.json' }, 'Recettes seules (JSON)')),
        h('p', { class: 'small muted', style: { margin: 0 } }, 'Le fichier .tar.gz s’ouvre avec n’importe quel outil d’archive. « Recettes seules » donne le texte des recettes, sans photos ni menu, réimportable depuis « Importer des recettes ».')),
      h('section', { class: 'card stack' }, h('h2', { style: { margin: 0 } }, 'Copie automatique'), autoBox),
      h('section', { class: 'card stack' },
        h('h2', { style: { margin: 0 } }, 'Restaurer une sauvegarde'),
        h('p', { class: 'muted', style: { margin: 0 } }, 'Choisissez un fichier téléchargé plus tôt (ou une copie du dossier automatique) : vous verrez ce qu’il contient avant que quoi que ce soit ne change.'),
        drop, picker, out)));
}
