'use strict';

// The page of `gx ready`: one file, nothing from outside. What comes from GitHub gets into it only as
// text (textContent), never as HTML.

const crypto = require('node:crypto');

const TEXTS = {
  en: {
    title: 'What can go in?',
    loading: 'Asking GitHub…',
    asOf: 'As of {time}. Refreshes every 30 seconds.',
    ready: 'Can go in',
    waiting: 'Not yet',
    done: 'Merged here',
    noReady: 'Nothing can go in right now.',
    empty: 'There is no open pull request.',
    into: 'into',
    old: 'No connection to GitHub. What you see is from {time}. Merging is off until it answers again.',
    never: 'GitHub does not answer. There is nothing to show yet.',
    stopped: 'gx ready is not running any more. What you see is from {time}. Merging is off.',
    denied: 'This address is not valid (any more). Open the one that gx ready printed last.',
    merge: 'Merge',
    ask: 'Merge #{number}?',
    yes: 'Yes, merge',
    cancel: 'Cancel',
    merging: 'Merging…',
    merged: 'Merged.',
    notMerged: 'Not merged.',
    states: {
      ready: 'All checks passed on the newest commit.',
      running: 'The checks are still running.',
      none: 'There is no check result yet.',
      red: 'The checks failed.',
      draft: 'It is a draft: its author is not finished.',
      conflict: 'It conflicts with the base branch and must be updated first.',
      hold: 'It is on hold: somebody asked not to merge it.',
      older: 'The checks passed, but on an older commit. The newest one has no result yet.',
      computing: 'The checks passed. GitHub is still working out whether it fits the base branch.'
    },
    reasons: {
      moved: 'It got a newer commit since the page showed it.',
      base: 'It goes into another branch now than the page showed.',
      already: 'It was merged already.',
      others: 'It was merged, but with other commits than the page showed. Look at it on GitHub.',
      closed: 'It was closed.',
      unread: 'GitHub did not answer.',
      refused: 'GitHub refused it.',
      unknown:
        'GitHub did not say whether it was merged. Look at it on GitHub before you try again.'
    }
  },
  hu: {
    title: 'Mi mehet be?',
    loading: 'A GitHub kérdezése…',
    asOf: 'Állapot: {time}. 30 másodpercenként frissül.',
    ready: 'Bemehet',
    waiting: 'Még nem',
    done: 'Itt beolvasztva',
    noReady: 'Most semmi sem mehet be.',
    empty: 'Nincs nyitott pull request.',
    into: 'ide:',
    old: 'Nincs kapcsolat a GitHubbal. Amit látsz, ekkori: {time}. Amíg nem válaszol, nem lehet beolvasztani.',
    never: 'A GitHub nem válaszol. Még nincs mit mutatni.',
    stopped: 'A gx ready már nem fut. Amit látsz, ekkori: {time}. Beolvasztani nem lehet.',
    denied:
      'Ez a cím nem (vagy már nem) érvényes. Nyisd meg azt, amelyet a gx ready utoljára kiírt.',
    merge: 'Beolvasztás',
    ask: 'Beolvasszam: #{number}?',
    yes: 'Igen, mehet',
    cancel: 'Mégse',
    merging: 'Beolvasztás folyamatban…',
    merged: 'Beolvasztva.',
    notMerged: 'Nem lett beolvasztva.',
    states: {
      ready: 'A legújabb commiton minden ellenőrzés sikerült.',
      running: 'Az ellenőrzések még futnak.',
      none: 'Még nincs ellenőrzési eredmény.',
      red: 'Az ellenőrzések hibát találtak.',
      draft: 'Vázlat: a szerzője még nem készült el vele.',
      conflict: 'Ütközik a célággal, előbb frissíteni kell.',
      hold: 'Fel van tartva: valaki azt kérte, hogy ne olvasszák be.',
      older: 'Az ellenőrzés sikerült, de egy régebbi commiton. A legújabbnak még nincs eredménye.',
      computing: 'Az ellenőrzések sikerültek. A GitHub még számolja, hogy illeszkedik-e a célághoz.'
    },
    reasons: {
      moved: 'Újabb commit került bele, mióta az oldal mutatta.',
      base: 'Már másik ágba menne, mint amit az oldal mutatott.',
      already: 'Már korábban beolvasztották.',
      others: 'Beolvasztva, de más commitokkal, mint amit az oldal mutatott. Nézd meg a GitHubon.',
      closed: 'Lezárták.',
      unread: 'A GitHub nem válaszolt.',
      refused: 'A GitHub visszautasította.',
      unknown:
        'A GitHub nem mondta meg, hogy sikerült-e. Nézd meg a GitHubon, mielőtt újra próbálod.'
    }
  }
};

/** Runs in the browser: only its own text goes there, so it uses nothing from this file. */
function client(texts) {
  const root = document.documentElement;
  const lang = root.dataset.lang || (/^hu\b/i.test(navigator.language || '') ? 'hu' : 'en');
  const t = texts[lang];
  const token = location.hash.slice(1);
  const at = (id) => document.getElementById(id);
  const order = [
    'ready',
    'computing',
    'running',
    'none',
    'older',
    'red',
    'conflict',
    'draft',
    'hold'
  ];
  const merged = new Map(); // Stay on the page after GitHub no longer lists them.
  const notes = new Map(); // Why a click did not merge.
  let data = null;
  let trouble = ''; // '', 'stopped' or 'denied'
  let asking = null;
  let busy = null;
  let drawn = '';
  let loading = false;

  const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  const time = (iso) =>
    new Date(iso).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' });
  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }
  function put(id, text) {
    if (at(id).textContent !== text) at(id).textContent = text; // Read aloud only when it changed.
    at(id).hidden = !text;
  }

  function button(id, text, disabled, onclick, className = '') {
    return el('button', { id, type: 'button', textContent: text, disabled, onclick, className });
  }

  function actions(pr) {
    if (busy === pr.key) return [el('p', { className: 'ask', textContent: t.merging })];
    if (asking?.key !== pr.key) {
      const start = button(`merge ${pr.key}`, t.merge, pr.stale || !!busy, () => {
        asking = pr;
        notes.delete(pr.key);
        draw(`no ${pr.key}`);
      });
      start.setAttribute('aria-label', `${t.merge} #${pr.number}: ${pr.title}`);
      return [start];
    }
    const cancel = () => {
      asking = null;
      draw(`merge ${pr.key}`);
    };
    const question = fill(t.ask, { number: pr.number });
    const box = el(
      'div',
      { className: 'ask', onkeydown: (event) => event.key === 'Escape' && cancel() },
      el('p', { textContent: question }),
      button(`no ${pr.key}`, t.cancel, false, cancel, 'plain'),
      button(`yes ${pr.key}`, t.yes, pr.stale || !!busy, () => merge(asking))
    );
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', question);
    return [box];
  }

  function row(pr) {
    const done = merged.has(pr.key);
    const title = el('h3', {}, el('a', { href: pr.url, target: '_blank', rel: 'noreferrer' }));
    title.children[0].append(`#${pr.number} `, el('bdi', { textContent: pr.title }));
    const where = el('p', { className: 'where' });
    if (data.repos.length > 1) where.append(`${pr.slug} · `);
    where.append(el('bdi', { textContent: pr.branch }), ` ${t.into} `);
    where.append(el('bdi', { textContent: pr.base }));
    const item = el('li', { id: `row ${pr.key}`, tabIndex: -1 }, title, where);
    item.className = done ? 'done' : pr.state;
    const said = done ? merged.get(pr.key).said : t.states[pr.state];
    item.append(el('p', { className: 'state', textContent: said }));
    if (pr.description && !done)
      item.append(el('p', { className: 'proof', dir: 'auto', textContent: pr.description }));
    if (notes.has(pr.key) && !done)
      item.append(el('p', { className: 'note', textContent: notes.get(pr.key) }));
    if (pr.state === 'ready' && !done) item.append(...actions(pr));
    return item;
  }

  function group(name, prs, otherwise) {
    const nodes = [el('h2', { textContent: `${t[name]} (${prs.length})` })];
    // Safari takes the list role away with the bullets.
    if (prs.length) {
      const list = el('ul', {}, ...prs.map(row));
      list.setAttribute('role', 'list');
      nodes.push(list);
    } else nodes.push(el('p', { textContent: otherwise }));
    return el('section', {}, ...nodes);
  }

  function warning() {
    if (trouble === 'denied') return t.denied;
    if (!data) return trouble ? t.never : '';
    const many = data.repos.length > 1;
    return data.repos
      .filter((repo) => trouble || repo.error)
      .map((repo) => {
        const text = repo.at ? (trouble ? t.stopped : t.old) : t.never;
        const said = fill(text, { time: repo.at && time(repo.at) });
        return `${many ? `${repo.slug}: ` : ''}${said}${repo.error ? ` (${repo.error})` : ''}`;
      })
      .join('\n');
  }

  function draw(focus) {
    put('warning', warning());
    if (!data) return put('as-of', trouble ? '' : t.loading);
    const times = data.repos.map((repo) => repo.at).filter(Boolean);
    const current = times.length && !at('warning').textContent;
    put('as-of', current ? fill(t.asOf, { time: time(times.sort()[0]) }) : '');
    const all = data.repos.flatMap((repo) =>
      repo.prs.map((pr) => ({
        ...pr,
        slug: repo.slug,
        key: `${repo.slug}#${pr.number}`,
        stale: !!(trouble || repo.error)
      }))
    );
    const open = all.filter((pr) => !merged.has(pr.key));
    // A question about something that changed meanwhile is not asked any more.
    const same = (pr) =>
      pr.key === asking.key && pr.head === asking.head && pr.base === asking.base;
    if (asking && !open.some((pr) => same(pr) && pr.state === 'ready')) asking = null;
    const state = [open, [...merged.keys()], [...notes], asking?.key, busy, times.length];
    if (JSON.stringify(state) === drawn) return;
    drawn = JSON.stringify(state);
    const now = open.filter((pr) => pr.state === 'ready');
    const later = open.filter((pr) => pr.state !== 'ready');
    later.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
    const sections = [];
    if (open.length) sections.push(group('ready', now, t.noReady));
    else if (times.length) sections.push(el('p', { textContent: t.empty }));
    if (later.length) sections.push(group('waiting', later));
    if (merged.size) sections.push(group('done', [...merged.values()]));
    const wanted = focus || document.activeElement?.id;
    at('list').replaceChildren(...sections);
    if (wanted) {
      const again = at(wanted);
      const target = again && !again.disabled ? again : at(`row ${wanted.replace(/^\w+ /, '')}`);
      if (target) target.focus();
    }
  }

  async function ask(route, options) {
    const headers = { 'x-gx-token': token, ...(options && { 'content-type': 'application/json' }) };
    const answer = await fetch(route, { ...options, headers });
    if (answer.status === 403) trouble = 'denied';
    return { ok: answer.ok, body: await answer.json() };
  }

  async function load() {
    if (loading || trouble === 'denied') return;
    loading = true;
    try {
      const { ok, body } = await ask('/data', undefined);
      if (ok) {
        data = body;
        trouble = '';
      } else trouble = trouble || 'stopped';
    } catch {
      trouble = 'stopped';
    }
    loading = false;
    draw();
  }

  async function merge(pr) {
    busy = pr.key;
    asking = null;
    draw(`row ${pr.key}`);
    let body = { merged: false, reason: 'unknown' };
    try {
      const { slug, number, head, base } = pr;
      const sent = JSON.stringify({ slug, number, head, base });
      const answer = await ask('/merge', { method: 'POST', body: sent });
      if (trouble === 'denied') body = { merged: false };
      else if ('merged' in answer.body) body = answer.body;
    } catch {
      // Cut off in the middle: it may be merged.
    }
    busy = null;
    const said = body.merged ? t.merged : body.reason === 'others' ? t.reasons.others : '';
    if (said) merged.set(pr.key, { ...pr, said });
    else {
      const why = t.reasons[body.reason] || t.states[body.reason] || '';
      const start = body.reason === 'unknown' ? '' : t.notMerged;
      notes.set(pr.key, [start, why, body.detail].filter(Boolean).join(' '));
    }
    at('said').textContent = `#${pr.number}: ${said || notes.get(pr.key)}`;
    draw(`row ${pr.key}`);
    load();
  }

  root.lang = lang;
  document.title = t.title;
  put('title', t.title);
  draw();
  load();
  setInterval(() => document.hidden || load(), 30000);
  document.addEventListener('visibilitychange', () => document.hidden || load());
  // Another address of this page in the same tab: only the part behind the # differs.
  addEventListener('hashchange', () => location.reload());
}

const STYLE = `
:root{color-scheme:light dark;--back:#f5f6f8;--card:#fff;--text:#1b2026;--soft:#56606b;--line:#d5dae0;--go:#1a7f37;--good:#176f30;--bad:#b3261e;--wait:#7a5200;--warn:#fff3d6}
@media(prefers-color-scheme:dark){:root{--back:#101418;--card:#1a2027;--text:#e8ebee;--soft:#a4aeb9;--line:#343d47;--go:#23803a;--good:#63d47c;--bad:#ff9a90;--wait:#e6b84f;--warn:#3a2d0c}}
*{box-sizing:border-box}
body{margin:0;background:var(--back);color:var(--text);font:16px/1.5 system-ui,sans-serif}
main{max-width:46rem;margin:0 auto;padding:1.5rem 1rem 3rem;overflow-wrap:anywhere}
h1{font-size:1.6rem;line-height:1.2;margin:0 0 .25rem}
h2{font-size:1.05rem;margin:2rem 0 .75rem}
h3{font-size:1rem;margin:0}
p{margin:.25rem 0}
a{color:inherit;display:inline-block;padding:.6rem 0;text-underline-offset:.2em}
ul{list-style:none;margin:0;padding:0;display:grid;gap:.75rem}
li{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:.5rem 1rem 1rem}
#as-of,.where,.proof{color:var(--soft)}
.where{font-size:.875rem;margin-top:0}
.state{font-weight:600;color:var(--wait)}
.ready .state,.done .state{color:var(--good)}
.red .state,.conflict .state,.note{color:var(--bad)}
.draft .state,.hold .state{color:var(--soft)}
#warning{background:var(--warn);border:1px solid var(--wait);border-radius:10px;padding:.75rem 1rem;margin:1rem 0;white-space:pre-line}
button{font:inherit;font-weight:600;min-height:44px;min-width:44px;padding:.5rem 1.25rem;margin:.5rem .5rem 0 0;border:1px solid transparent;border-radius:8px;background:var(--go);color:#fff;cursor:pointer}
button.plain{background:transparent;border-color:var(--soft);color:var(--text)}
button:disabled{background:transparent;border-color:var(--line);color:var(--soft);cursor:not-allowed}
.ask p,p.ask{font-weight:600;margin-top:.75rem}
:focus-visible{outline:3px solid var(--good);outline-offset:2px}
.away{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
[hidden]{display:none}
`;

const SCRIPT = `(${client})(${JSON.stringify(TEXTS)})`;
const hash = (text) => `'sha256-${crypto.createHash('sha256').update(text).digest('base64')}'`;

/** The page and the policy that lets exactly its own script and style run. `lang` '' is the browser's. */
function page(lang) {
  const csp = [
    "default-src 'none'",
    `script-src ${hash(SCRIPT)}`,
    `style-src ${hash(STYLE)}`,
    'img-src data:', // The empty icon, so that the browser does not ask for one.
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; ');
  const html = `<!doctype html>
<html lang="${lang || 'en'}" data-lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,">
<title>gx ready</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1 id="title">gx ready</h1>
<p id="as-of"></p>
<p id="warning" role="status" hidden></p>
<p id="said" class="away" role="status"></p>
<div id="list"></div>
</main>
<script>${SCRIPT}</script>
</body>
</html>`;
  return { html, csp };
}

module.exports = { page };
