'use strict';
const $ = (id) => document.getElementById(id);
const make = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};
const svg = (tag, attributes = {}) => {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attributes)) e.setAttribute(k, v);
  return e;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const names = ['Ada', 'Linus', 'Grace', 'Alan', 'Edsger', 'Barbara', 'Donald', 'Margaret', 'Ken', 'Radia'];
const inserts = (from, to) => {
  const rows = [];
  for (let i = from; i <= to; i++) rows.push(`(${i}, '${names[i % 10]}', ${(i * 37) % 101})`);
  return `INSERT INTO people VALUES ${rows.join(', ')};`;
};
const table = 'CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT, score INTEGER);';

const lessons = [
  { title: 'Split a page', setup: [table, inserts(1, 10)], sql: inserts(11, 13),
    text: 'All ten rows fit in one page. Press Run to add three more: the page overflows, splits in two, and a new root appears above them.' },
  { title: 'Index or full scan', setup: [table, inserts(1, 300)],
    sql: 'SELECT * FROM people WHERE score = 42;\nCREATE INDEX by_score ON people (score);\nSELECT * FROM people WHERE score = 42;',
    text: 'Press Run. The same query runs before and after creating an index. Compare how many pages each one reads.' },
  { title: 'Change your mind', setup: [table, inserts(1, 40)], sql: 'BEGIN;\nDELETE FROM people WHERE id < 20;',
    text: 'Press Run. The changed pages turn yellow: they exist only in memory. Then run ROLLBACK; or COMMIT; and watch the colors.' },
  { title: 'Cut the power', setup: [table, inserts(1, 20), "INSERT INTO people VALUES (99, 'You', 100);"], sql: 'SELECT * FROM people WHERE id = 99;',
    text: 'Row 99 was just committed. Below, move the plug a step to the left, so the power fails just before the log is synced, and pull it. Then query row 99 again.' },
];

let engine, state, chosenTree = null, chosenPage = null, lastReads = [], knownPages = new Set();
const labels = new Map(); // statement number -> SQL

const call = (name, argument = '') =>
  JSON.parse(engine.ccall('minidb_call', 'string', ['string', 'string'], [name, String(argument)]));

function split(text) {
  const parts = [];
  let current = '', quoted = false;
  for (const c of text) {
    current += c;
    if (c === "'") quoted = !quoted;
    if (c === ';' && !quoted) { parts.push(current); current = ''; }
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.replace(/;/g, '').trim());
}

const short = (sql, length = 60) => (sql.length > length ? sql.slice(0, length - 1) + '…' : sql);
const labelOf = (statement) => (labels.has(statement) ? `“${short(labels.get(statement))}”` : 'the empty database');

function execute(sql) {
  const r = call('exec', sql);
  labels.set(r.statement, sql);
  return r;
}

function grid(columns, rows) {
  const t = make('table');
  t.append(make('tr', {}, ...columns.map((c) => make('th', { textContent: c }))));
  for (const row of rows) t.append(make('tr', {}, ...row.map((v) => make('td', { textContent: v ?? 'NULL' }))));
  return t;
}

function show(sql, r) {
  const entry = make('div', { className: 'entry' }, make('code', { textContent: short(sql, 200) }));
  const pages = plural(new Set(r.reads).size, 'page');
  if (r.error) entry.append(make('p', { className: 'error', textContent: r.error }));
  else if (r.columns.length) {
    entry.append(grid(r.columns, r.rows.slice(0, 50)));
    entry.append(make('p', { textContent: `${plural(r.count, 'row')}${r.count > 50 ? ', first 50 shown' : ''}, ${pages} read` }));
  } else entry.append(make('p', { textContent: r.affected === undefined ? 'OK' : `${plural(r.affected, 'row')} affected` }));
  $('output').prepend(entry);
}

function run() {
  const statements = split($('sql').value);
  lastReads = [];
  for (const sql of statements) {
    const r = execute(sql);
    show(sql, r);
    lastReads = r.reads;
    if (r.error) break; // later statements could run outside a rolled-back transaction
    const owner = call('state').trees.find((t) => t.pages.some((p) => p.id === r.reads.at(-1)));
    if (owner && !/^\s*(select|explain)/i.test(sql)) chosenTree = owner.name;
  }
  refresh();
}

function refresh({ keepCut = false } = {}) {
  const cut = keepCut ? Number($('cut').value) : Infinity;
  state = call('state');
  if (!state.trees.some((t) => t.name === chosenTree)) chosenTree = state.trees[0]?.name ?? null;
  drawTabs();
  drawTree();
  drawTimeline(Math.min(cut, state.firstOperation + state.operations.length));
}

function drawTabs() {
  $('tabs').replaceChildren(...state.trees.map((t) => {
    const b = make('button', { textContent: t.of ? `${t.name} (index)` : t.name });
    b.setAttribute('aria-pressed', t.name === chosenTree);
    b.onclick = () => { chosenTree = t.name; chosenPage = null; drawTabs(); drawTree(); };
    return b;
  }));
}

function drawTree() {
  const tree = state.trees.find((t) => t.name === chosenTree);
  $('inspector').replaceChildren();
  if (!tree) {
    $('tree').replaceChildren(make('p', { className: 'hint', textContent: 'No tables yet. Create one, or pick an experiment above.' }));
    $('reads').textContent = '';
    return;
  }
  const pages = new Map(tree.pages.map((p) => [p.id, p]));
  const order = [...new Set(lastReads)].filter((id) => pages.has(id));
  $('reads').textContent = order.length ? `Last query read ${order.length} of ${pages.size} pages` : plural(pages.size, 'page');

  // Leaves sit side by side; every parent is centred above its children.
  const width = 104, height = 48, gapX = 14, gapY = 46;
  const place = new Map();
  let nextX = 4, deepest = 0;
  (function put(id, depth) {
    const page = pages.get(id);
    deepest = Math.max(deepest, depth);
    let x;
    if (page.leaf) { x = nextX; nextX += width + gapX; }
    else {
      page.children.forEach((c) => put(c, depth + 1));
      x = (place.get(page.children[0]).x + place.get(page.children.at(-1)).x) / 2;
    }
    place.set(id, { x, y: 4 + depth * (height + gapY) });
  })(tree.root, 0);

  const w = nextX, h = (deepest + 1) * (height + gapY) - gapY + 12;
  const picture = svg('svg', { width: w, height: h, role: 'group', 'aria-label': `Tree ${tree.name}` });
  const hits = new Set(order);
  for (const page of tree.pages) {
    const from = place.get(page.id);
    for (const child of page.children) {
      const to = place.get(child), x1 = from.x + width / 2, y1 = from.y + height, x2 = to.x + width / 2;
      const middle = (y1 + to.y) / 2;
      picture.append(svg('path', { d: `M${x1} ${y1}C${x1} ${middle} ${x2} ${middle} ${x2} ${to.y}`, class: hits.has(page.id) && hits.has(child) ? 'hit' : '' }));
    }
    if (page.next) picture.append(svg('path', { d: `M${from.x + width} ${from.y + height / 2}h${gapX}`, class: 'next' }));
  }
  for (const page of tree.pages) {
    const { x, y } = place.get(page.id);
    const g = svg('g', { transform: `translate(${x} ${y})`, tabindex: 0, role: 'button',
      class: `page s${page.state}${hits.has(page.id) ? ' hit' : ''}${knownPages.has(page.id) ? '' : ' new'}${chosenPage === page.id ? ' chosen' : ''}`,
      style: `--delay:${Math.min(order.indexOf(page.id), 40) * 60}ms` });
    const range = !page.keys.length ? 'empty' : page.leaf ? `${page.keys[0]} … ${page.keys.at(-1)}` : `split at ${page.keys[0]}${page.keys.length > 1 ? ' …' : ''}`;
    g.setAttribute('aria-label', `Page ${page.id}, ${page.leaf ? 'leaf' : 'interior'}, ${plural(page.keys.length, 'key')}, ${range}`);
    const id = svg('text', { x: 7, y: 16, class: 'id' });
    id.textContent = `page ${page.id}`;
    const text = svg('text', { x: 7, y: 33 });
    text.textContent = short(range, 13);
    g.append(svg('rect', { class: 'box', width, height, rx: 5 }), id, text,
      svg('rect', { class: 'fill', x: 7, y: 39, width: (width - 14) * page.used / state.pageSize, height: 3 }));
    const choose = () => { chosenPage = page.id; drawTree(); $('tree').querySelector('.chosen')?.focus({ preventScroll: true }); };
    g.onclick = choose;
    g.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } };
    picture.append(g);
  }
  const { scrollLeft, scrollTop } = $('tree');
  $('tree').replaceChildren(picture);
  $('tree').scrollTo(scrollLeft, scrollTop);
  if (order.length && chosenPage === null) $('tree').scrollLeft = place.get(order.at(-1)).x - $('tree').clientWidth / 2;
  knownPages = new Set(state.trees.flatMap((t) => t.pages.map((p) => p.id)));

  const page = pages.get(chosenPage);
  if (!page) return;
  $('inspector').append(make('h3', { textContent: `Page ${page.id}: ${page.leaf ? 'leaf' : 'interior'}, ${page.used} of ${state.pageSize} bytes used` }));
  if (!page.leaf) {
    $('inspector').append(grid(['keys', 'go to page'], page.children.map((c, i) => [
      i === 0 ? (page.keys.length ? `below ${page.keys[0]}` : 'all') : `from ${page.keys[i - 1]}`, c])));
  } else if (tree.of) $('inspector').append(grid(['value', 'row'], page.keys.map((k, i) => [k, page.rows[i][0]])));
  else $('inspector').append(grid(['key', ...tree.columns], page.keys.map((k, i) => [k, ...page.rows[i]])));
}

const step = 16, laneWidth = 80;
function drawTimeline(cut) {
  const { operations, firstOperation } = state;
  const last = firstOperation + operations.length;
  const line = $('timeline');
  line.style.width = `${laneWidth + operations.length * step + 12}px`;
  const lanes = make('div', { className: 'lanes' }, make('span', { className: 'lane', textContent: 'log' }), make('span', { className: 'lane', textContent: 'data file' }));
  line.replaceChildren(lanes, ...operations.map((op, i) => {
    const e = make('div', { className: `op ${op.file} ${op.kind}`, title: describe(op) });
    e.style.left = `${laneWidth + i * step}px`;
    e.onclick = () => setCut(firstOperation + i + 1);
    return e;
  }), make('div', { className: 'knife' }));
  $('cut').style.width = `${operations.length * step + 16}px`; // the thumb is 16px wide, so it lines up with the red line
  $('cut').min = firstOperation;
  $('cut').max = last;
  setCut(cut, true);
}

function describe(op) {
  const file = op.file === 'wal' ? 'log' : 'data file';
  const pages = Math.floor(op.length / state.pageSize);
  if (op.kind === 'sync') return `sync the ${file}: everything written to it so far is now safe`;
  if (op.kind === 'truncate') return op.file === 'wal' ? 'clear the log' : 'shorten the data file';
  return op.file === 'wal' ? `write ${plural(pages, 'page')} and a commit record to the log` : `write page ${op.offset / state.pageSize} to the data file`;
}

function setCut(value, follow = false) {
  const { operations, firstOperation, saved } = state;
  $('cut').value = value;
  const index = value - firstOperation;
  const line = $('timeline');
  line.querySelectorAll('.op').forEach((e, i) => e.classList.toggle('after', i >= index));
  const knife = line.querySelector('.knife');
  knife.style.left = `${laneWidth + index * step - 3}px`;
  const scroll = $('timeline-scroll');
  const x = laneWidth + index * step;
  if (follow || x < scroll.scrollLeft + laneWidth || x > scroll.scrollLeft + scroll.clientWidth - 20) scroll.scrollLeft = x - scroll.clientWidth * 0.7;
  const before = operations[index - 1], after = operations[index];
  const safe = saved.filter((s) => s.operation <= value).at(-1) ?? saved[0];
  $('moment').textContent = (before ? `The power fails right after: ${describe(before)}. ` : 'The power fails before all of these. ')
    + (after ? `Never happens: ${describe(after)}. ` : 'Nothing was left to do. ')
    + `Last statement the database confirmed: ${labelOf(safe.statement)}.`;
}

function crash() {
  const cut = Number($('cut').value);
  const open = state.transaction;
  const r = call('crash', `${cut} ${$('mode').value} ${Math.floor(Math.random() * 2 ** 31)}`);
  const good = !r.error && r.recovered !== -1;
  const box = $('recovery');
  box.hidden = false;
  box.classList.toggle('bad', !good);
  const applied = r.wal.filter((w) => w.applied).length;
  const records = make('div', { className: 'records' }, ...r.wal.map((w) => make('span', {
    className: `${w.commit ? 'commit' : ''} ${w.applied ? '' : 'ignored'}`, textContent: w.commit ? 'commit' : `page ${w.page}`,
    title: w.applied ? 'applied' : w.valid ? 'ignored: no commit record follows' : 'ignored: checksum does not match' })));
  box.replaceChildren(
    make('h2', { id: 'recovery-title', textContent: good ? 'Power is back. Everything confirmed survived.' : 'Recovery failed. You found a bug!' }),
    make('h3', { textContent: '1. What the power cut did' }),
    make('p', { textContent: `Memory was wiped${open ? ', including the open transaction' : ''}. ${plural(r.lost, 'unsynced operation')} never reached the disk${r.torn ? ` and ${plural(r.torn, 'write')} arrived with sectors missing` : ''}.` }),
    make('h3', { textContent: '2. What the engine found in its log' }),
    r.wal.length ? records : make('p', { textContent: 'The log was empty, so the data file was already complete.' }),
    make('p', { textContent: r.wal.length ? `${applied} of ${plural(r.wal.length, 'record')} applied to the data file.${applied < r.wal.length ? ' Crossed-out records belong to a transaction without an intact commit record, so they were ignored.' : ''}` : '' }),
    make('h3', { textContent: '3. Where that leaves you' }),
    make('p', { textContent: good
      ? `The database is exactly as it was after ${labelOf(r.recovered)}. ` + (r.recovered === r.expected
        ? 'Everything it had confirmed is there, and nothing half-finished is.'
        : 'That statement was never confirmed, but its commit record had already reached the disk.')
      : `${r.error || 'The recovered content matches no committed state.'} Please report this on GitHub.` }));
  lastReads = [];
  knownPages = new Set();
  refresh();
  box.focus();
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function startLesson(lesson) {
  call('reset');
  labels.clear();
  knownPages = new Set();
  lastReads = [];
  chosenPage = chosenTree = null;
  $('output').replaceChildren();
  $('recovery').hidden = true;
  if (lesson) {
    lesson.setup.forEach(execute);
    $('sql').value = lesson.sql;
  }
  $('lesson-text').textContent = lesson?.text ?? 'An empty database. Write your own SQL, or pick an experiment.';
  document.querySelectorAll('#lessons button').forEach((b, i) => b.setAttribute('aria-pressed', lessons[i] === lesson));
  refresh();
}

createEngine().then((loaded) => {
  engine = loaded;
  $('lessons').append(...lessons.map((l) => {
    const b = make('button', { textContent: l.title });
    b.onclick = () => startLesson(l);
    return b;
  }));
  $('run').onclick = run;
  $('sql').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); } };
  $('reset').onclick = () => startLesson(null);
  $('checkpoint').onclick = () => {
    if (state.transaction) { $('moment').textContent = 'A checkpoint has to wait until the open transaction ends. Run COMMIT; or ROLLBACK; first.'; return; }
    call('checkpoint');
    refresh();
  };
  $('cut').oninput = (e) => setCut(Number(e.target.value));
  $('plug').onclick = crash;
  $('share').onclick = async () => {
    const url = `${location.origin}${location.pathname}#sql=${encodeURIComponent($('sql').value)}`;
    history.replaceState(null, '', url);
    try { await navigator.clipboard.writeText(url); $('share').textContent = 'Link copied'; }
    catch { $('share').textContent = 'Link is in the address bar'; }
    setTimeout(() => { $('share').textContent = 'Copy link'; }, 2000);
  };
  const shared = location.hash.startsWith('#sql=');
  startLesson(shared ? null : lessons[0]);
  if (shared) {
    try { $('sql').value = decodeURIComponent(location.hash.slice(5)); } catch { /* damaged link: start empty */ }
    $('lesson-text').textContent = 'Someone shared this SQL with you. Read it, then press Run.';
  }
}).catch((e) => { $('lesson-text').textContent = `The database engine could not start: ${e.message ?? e}`; });
