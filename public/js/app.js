'use strict';

// ---------- tiny DOM helpers (textContent only — no HTML injection) ----------

const $ = (sel) => document.querySelector(sel);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------- state ----------

const state = {
  projects: [],
  tags: [], // [{name, color, count}]
  categories: [], // [{name, color, count}]
  statuses: [], // [{key, label, color, position, kind}] ordered by position
  view: 'table',
  category: '',
  search: '',
  showPast: false,
  editingId: null, // null = drawer closed, 0 = new project, >0 = project id
  drawerTags: [], // working copy of the open project's tags
  managerTab: 'tags',
};

// Must match TAG_COLORS + hash in server/db.js so unsaved tags/types render
// the same color they'll get once persisted.
const TAG_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];

function hashColor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

function tagColor(name) {
  return state.tags.find((t) => t.name === name)?.color ?? hashColor(name);
}

function tagPill(name, onRemove) {
  const pill = el('span', `tag-pill tagc-${tagColor(name)}`, name);
  if (onRemove) {
    const x = el('button', 'tag-x', '✕');
    x.type = 'button';
    x.addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });
    pill.append(x);
  }
  return pill;
}

// Label/import endpoints respond with fresh full state.
function applyState(data) {
  if (data.projects) state.projects = data.projects;
  if (data.tags) state.tags = data.tags;
  if (data.categories) state.categories = data.categories;
  if (data.statuses) state.statuses = data.statuses;
}

const PRIO_LABEL = ['Low', '', 'High', 'Urgent'];

// ---------- dynamic statuses & categories ----------

function statusOf(key) {
  return state.statuses.find((s) => s.key === key)
    || { key, label: key, color: 'gray', kind: 'open', position: 999 };
}
const isDoneStatus = (key) => statusOf(key).kind === 'done';
const isArchivedStatus = (key) => statusOf(key).kind === 'archived';
const doneStatusKey = () => state.statuses.find((s) => s.kind === 'done')?.key ?? 'done';
const firstOpenKey = () => state.statuses.find((s) => s.kind === 'open')?.key ?? 'idea';
const boardStatuses = () => state.statuses.filter((s) => s.kind !== 'archived');

function categoryColor(name) {
  return state.categories.find((c) => c.name === name)?.color ?? hashColor(name);
}

function categoryNames() {
  return [...new Set([
    ...state.categories.map((c) => c.name),
    ...state.projects.map((p) => p.category),
  ])].sort((a, b) => a.localeCompare(b));
}

// ---------- api ----------

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      'X-Milestone-Client': '1',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON response */ }

  if (res.status === 401 && !path.startsWith('/login')) {
    showGate('login');
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.code = data?.error;
    err.status = res.status;
    throw err;
  }
  return data;
}

// Opening a project: single click on desktop, double-tap on touch devices
// (a single tap while scrolling or exploring shouldn't launch the editor).
const touchDevice = matchMedia('(hover: none)').matches;
function openOnTap(node, fn) {
  if (!touchDevice) {
    node.addEventListener('click', fn);
    return;
  }
  let lastTap = 0;
  node.addEventListener('click', (e) => {
    const now = Date.now();
    if (now - lastTap < 350) { lastTap = 0; fn(e); } else { lastTap = now; }
  });
}

async function patchProject(id, patch) {
  const { project } = await api('PATCH', `/projects/${id}`, patch);
  replaceProject(project);
  return project;
}

// ---------- toasts ----------

function toast(message, isError = false) {
  const node = el('div', `toast${isError ? ' toast-error' : ''}`, message);
  $('#toasts').append(node);
  setTimeout(() => node.remove(), 3200);
}

// ---------- view switching ----------

function showGate(which) {
  $('#view-login').classList.toggle('hidden', which !== 'login');
  $('#view-setup').classList.toggle('hidden', which !== 'setup');
  $('#view-app').classList.toggle('hidden', which !== 'app');
  if (which === 'login') setTimeout(() => $('#login-password').focus(), 0);
}

// ---------- popup menu ----------

let popupNode = null;

function closePopup() {
  popupNode?.remove();
  popupNode = null;
}

// Low-level: place an arbitrary node as a popup anchored to an element.
function openPopup(anchor, node) {
  closePopup();
  popupNode = node;
  popupNode.classList.add('popmenu');
  document.body.append(popupNode);
  const r = anchor.getBoundingClientRect();
  const pw = popupNode.offsetWidth, ph = popupNode.offsetHeight;
  popupNode.style.left = `${Math.min(r.left, window.innerWidth - pw - 8)}px`;
  popupNode.style.top = `${r.bottom + ph + 8 > window.innerHeight ? Math.max(8, r.top - ph - 4) : r.bottom + 4}px`;
}

function popup(anchor, items) {
  const node = el('div', '');
  for (const item of items) {
    if (item.note) { node.append(el('div', 'pm-note', item.note)); continue; }
    const btn = el('button', '');
    if (item.pill) {
      const pill = el('span', `pill ${item.pill}`);
      pill.append(el('span', 'dot'), el('span', '', item.label));
      btn.append(pill);
    } else {
      btn.textContent = item.label;
    }
    btn.addEventListener('click', () => { closePopup(); item.onPick(); });
    node.append(btn);
  }
  openPopup(anchor, node);
}

// Grid of color swatches.
function colorPickerPopup(anchor, selected, onPick) {
  const node = el('div', '');
  const row = el('div', 'swatch-row');
  for (const c of TAG_COLORS) {
    const sw = el('button', `swatch tagc-${c}${c === selected ? ' sel' : ''}`);
    sw.type = 'button';
    sw.title = c;
    sw.addEventListener('click', () => { closePopup(); onPick(c); });
    row.append(sw);
  }
  node.append(row);
  openPopup(anchor, node);
}

// Search-or-create tag picker (Notion-style).
function tagPickerPopup(anchor, exclude, onPick) {
  const node = el('div', 'tag-picker');
  const input = document.createElement('input');
  input.placeholder = 'Search or create…';
  input.maxLength = 40;
  input.dir = 'auto';
  const list = el('div', '');
  node.append(input, list);

  const refresh = () => {
    list.textContent = '';
    const q = input.value.trim().toLowerCase();
    const matches = state.tags.filter((t) => !exclude.includes(t.name) && (!q || t.name.includes(q)));
    for (const t of matches.slice(0, 12)) {
      const btn = el('button', '');
      btn.append(tagPill(t.name));
      btn.addEventListener('click', () => { closePopup(); onPick(t.name); });
      list.append(btn);
    }
    if (q && !state.tags.some((t) => t.name === q) && !exclude.includes(q)) {
      const btn = el('button', '');
      btn.append(document.createTextNode('Create '), tagPill(q));
      btn.addEventListener('click', () => { closePopup(); onPick(q); });
      list.append(btn);
    }
    if (!list.childNodes.length) list.append(el('div', 'pm-empty', 'Type to create a tag'));
  };
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const q = input.value.trim().toLowerCase();
    if (q && !exclude.includes(q)) { closePopup(); onPick(q); }
    else list.querySelector('button')?.click();
  });
  refresh();
  openPopup(anchor, node);
  input.focus();
}

document.addEventListener('click', (e) => {
  if (popupNode && !popupNode.contains(e.target)) closePopup();
}, true);

// ---------- filtering ----------

function visibleProjects() {
  const q = state.search.trim().toLowerCase();
  return state.projects.filter((p) => {
    if (state.category && p.category !== state.category) return false;
    if (q && !(
      p.title.toLowerCase().includes(q) ||
      p.notes.toLowerCase().includes(q) ||
      p.category.toLowerCase().includes(q) ||
      p.tags.some((t) => t.includes(q)) ||
      p.tasks.some((t) => t.title.toLowerCase().includes(q))
    )) return false;
    return true;
  });
}

// ---------- category filter chips ----------

function renderCategoryChips() {
  const wrap = $('#category-filter');
  wrap.textContent = '';
  const cats = categoryNames();
  if (state.category && !cats.includes(state.category)) state.category = '';

  const all = el('button', `chip${state.category === '' ? ' active' : ''}`, 'All');
  all.dataset.category = '';
  wrap.append(all);
  for (const c of cats) {
    const chip = el('button', `chip${state.category === c ? ' active' : ''}`, c);
    chip.dataset.category = c;
    wrap.append(chip);
  }

  const dl = $('#category-options');
  dl.textContent = '';
  for (const c of cats) {
    const opt = document.createElement('option');
    opt.value = c;
    dl.append(opt);
  }
}

// ---------- pills ----------

function statusPill(p) {
  const s = statusOf(p.status);
  const pill = el('button', `pill tagc-${s.color}`);
  pill.append(el('span', 'dot'), el('span', '', s.label));
  pill.addEventListener('click', (e) => {
    e.stopPropagation();
    popup(pill, state.statuses.map((st) => ({
      label: st.label,
      pill: `tagc-${st.color}`,
      onPick: async () => {
        try { await patchProject(p.id, { status: st.key }); render(); }
        catch (err) { toast(err.message, true); }
      },
    })));
  });
  return pill;
}

function categoryPill(p) {
  const pill = el('button', `pill tagc-${categoryColor(p.category)}`);
  pill.append(el('span', 'dot'), el('span', '', p.category));
  pill.addEventListener('click', (e) => {
    e.stopPropagation();
    const items = categoryNames().map((c) => ({
      label: c,
      pill: `tagc-${categoryColor(c)}`,
      onPick: async () => {
        try { await patchProject(p.id, { category: c }); render(); }
        catch (err) { toast(err.message, true); }
      },
    }));
    items.push({
      label: '＋ New type…',
      onPick: async () => {
        const c = prompt('New type name:');
        if (!c || !c.trim()) return;
        try { await patchProject(p.id, { category: c.trim() }); render(); }
        catch (err) { toast(err.message, true); }
      },
    });
    popup(pill, items);
  });
  return pill;
}

// ---------- table view (Notion-style) ----------

// Done or archived => lives in the collapsed "Past" section at the bottom.
const isPast = (p) => {
  const kind = statusOf(p.status).kind;
  return kind === 'done' || kind === 'archived';
};

// ---------- table sorting (primary + secondary; view-only preference) ----------

const SORT_OPTIONS = {
  manual: { label: 'Manual', cmp: null }, // server sort_order (drag & drop)
  status: { label: 'Status', cmp: (a, b) => statusOf(a.status).position - statusOf(b.status).position },
  type: { label: 'Type', cmp: (a, b) => a.category.localeCompare(b.category) },
  priority: { label: 'Priority', cmp: (a, b) => b.priority - a.priority },
  updated: { label: 'Updated', cmp: (a, b) => b.updated_at - a.updated_at },
  name: { label: 'Name', cmp: (a, b) => a.title.localeCompare(b.title) },
};

// ---------- table columns (view-only preference, per device) ----------

// Key order matches the physical column order (after the drag handle + Name).
const TABLE_COLUMNS = {
  type: 'Type',
  done: 'Done',
  status: 'Status',
  desc: 'Description',
  money: '💸 Money',
  created: 'Created',
  updated: 'Modified',
};

const colPrefs = (() => {
  // Small screens start without the wide columns; the drawer still has both.
  // `compact` strips pill text (colored dots only) to save width.
  const small = matchMedia('(max-width: 640px)').matches;
  // The timestamp columns stay hidden until asked for (they mostly feed
  // future graphs); the data is always present on every project row.
  const defaults = {
    type: true, done: true, status: true, desc: !small, money: !small,
    created: false, updated: false, compact: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem('milestone-columns') || '{}');
    for (const k of Object.keys(defaults)) if (typeof saved[k] === 'boolean') defaults[k] = saved[k];
  } catch { /* keep defaults */ }
  return defaults;
})();

function saveColPrefs() {
  localStorage.setItem('milestone-columns', JSON.stringify(colPrefs));
}

function applyColPrefs(table) {
  for (const k of Object.keys(TABLE_COLUMNS)) table.classList.toggle(`hide-${k}`, !colPrefs[k]);
  table.classList.toggle('pills-compact', colPrefs.compact);
}

const sortPrefs = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem('milestone-sort') || '{}');
    return {
      by: saved.by in SORT_OPTIONS ? saved.by : 'manual',
      then: saved.then in SORT_OPTIONS ? saved.then : 'manual',
    };
  } catch { return { by: 'manual', then: 'manual' }; }
})();

function saveSortPrefs() {
  localStorage.setItem('milestone-sort', JSON.stringify(sortPrefs));
}

// Stable sort: primary key, then secondary, ties keep manual (drag) order.
function sortProjects(list) {
  const primary = SORT_OPTIONS[sortPrefs.by].cmp;
  if (!primary) return list;
  const secondary = sortPrefs.then !== sortPrefs.by ? SORT_OPTIONS[sortPrefs.then].cmp : null;
  return [...list].sort((a, b) => primary(a, b) || (secondary ? secondary(a, b) : 0));
}

function sortButton(prefix, key, onPick) {
  const btn = el('button', 'sort-btn', `${prefix}: ${SORT_OPTIONS[key].label} ▾`);
  btn.type = 'button';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    popup(btn, Object.entries(SORT_OPTIONS).map(([k, o]) => ({
      label: `${k === key ? '✓ ' : '   '}${o.label}`,
      onPick: () => onPick(k),
    })));
  });
  return btn;
}

// ---------- manual row ordering (drag & drop) ----------

let dragRowId = null;

function clearDropMarks() {
  document.querySelectorAll('.ntable tr.drop-above, .ntable tr.drop-below')
    .forEach((r) => r.classList.remove('drop-above', 'drop-below'));
}

// Rows become draggable only while the mouse is on the handle; a plain click
// releases that here so text selection elsewhere keeps working.
document.addEventListener('mouseup', () => {
  document.querySelectorAll('.ntable tr[draggable="true"]').forEach((r) => { r.draggable = false; });
});

async function reorderRows(sourceId, targetId, above) {
  const ids = state.projects.map((p) => p.id).filter((id) => id !== sourceId);
  let idx = ids.indexOf(targetId);
  if (idx === -1) return;
  if (!above) idx += 1;
  ids.splice(idx, 0, sourceId);
  try {
    applyState(await api('POST', '/projects/reorder', { ids }));
    render();
  } catch (err) { toast(err.message, true); }
}

function renderTable() {
  const wrap = $('#table');
  wrap.textContent = '';
  wrap.append(el('h1', 'page-title', 'Projects'));

  const filtered = visibleProjects();
  const current = sortProjects(filtered.filter((p) => !isPast(p)));
  const past = sortProjects(filtered.filter(isPast));

  const controls = el('div', 'table-controls');
  controls.append(el('span', '', `${current.length} current${past.length ? ` · ${past.length} past` : ''}`));

  const sortWrap = el('span', 'sort-wrap');
  sortWrap.append(sortButton('⇅ sort', sortPrefs.by, (k) => {
    sortPrefs.by = k;
    saveSortPrefs();
    render();
  }));
  if (sortPrefs.by !== 'manual') {
    sortWrap.append(sortButton('then', sortPrefs.then, (k) => {
      sortPrefs.then = k;
      saveSortPrefs();
      render();
    }));
  }
  controls.append(sortWrap);
  wrap.append(controls);

  const scroll = el('div', 'table-scroll');
  const table = el('table', 'ntable');
  applyColPrefs(table);

  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['', 'Name', 'Type', 'Done', 'Status', 'Description', '💸 problem?', 'Created', 'Modified']) {
    hr.append(el('th', '', h));
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const p of current) tbody.append(renderTableRow(p, false));

  // "+ New" row: type a name, press Enter.
  const newRow = el('tr', 'new-row');
  const newCell = document.createElement('td');
  newCell.colSpan = 9;
  const newInput = document.createElement('input');
  newInput.id = 'new-row-input';
  newInput.placeholder = '＋ New project';
  newInput.dir = 'auto';
  newInput.maxLength = 300;
  newInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || !newInput.value.trim()) return;
    try {
      const { project } = await api('POST', '/projects', {
        title: newInput.value.trim(),
        category: state.category || 'General',
      });
      replaceProject(project);
      render();
      $('#new-row-input')?.focus();
    } catch (err) { toast(err.message, true); }
  });
  newCell.append(newInput);
  newRow.append(newCell);
  tbody.append(newRow);

  // Collapsed past section.
  if (past.length) {
    const toggleRow = el('tr', 'past-toggle');
    const td = document.createElement('td');
    td.colSpan = 9;
    const btn = el('button', '', `${state.showPast ? '▾' : '▸'} past · ${past.length}`);
    btn.type = 'button';
    btn.addEventListener('click', () => { state.showPast = !state.showPast; render(); });
    td.append(btn);
    toggleRow.append(td);
    tbody.append(toggleRow);

    if (state.showPast) for (const p of past) tbody.append(renderTableRow(p, true));
  }

  table.append(tbody);
  scroll.append(table);
  wrap.append(scroll);
}

function renderTableRow(p, pastRow) {
  const tr = el('tr', pastRow ? 'archived' : '');

  // Drag reordering only makes sense in manual sort mode.
  const canDrag = !pastRow && sortPrefs.by === 'manual';
  const handle = el('td', 'row-handle', canDrag ? '⠿' : '');
  if (canDrag) {
    handle.title = 'Drag to reorder';
    handle.addEventListener('mousedown', () => { tr.draggable = true; });
    // Touch: iOS/Android synthesize mouse events too late for drag to start,
    // so arm the row on touchstart (long-press then begins the native drag).
    handle.addEventListener('touchstart', () => { tr.draggable = true; }, { passive: true });
    tr.addEventListener('dragstart', (e) => {
      dragRowId = p.id;
      tr.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    tr.addEventListener('dragend', () => {
      tr.draggable = false;
      dragRowId = null;
      tr.classList.remove('dragging');
      clearDropMarks();
    });
    tr.addEventListener('dragover', (e) => {
      if (dragRowId === null || dragRowId === p.id) return;
      e.preventDefault();
      const r = tr.getBoundingClientRect();
      clearDropMarks();
      tr.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-above' : 'drop-below');
    });
    tr.addEventListener('drop', (e) => {
      if (dragRowId === null || dragRowId === p.id) return;
      e.preventDefault();
      const r = tr.getBoundingClientRect();
      const src = dragRowId;
      dragRowId = null;
      clearDropMarks();
      reorderRows(src, p.id, e.clientY < r.top + r.height / 2);
    });
  }
  tr.append(handle);

  // Name — opens the project drawer (like opening a page in Notion).
  const doneTasks = p.tasks.filter((t) => t.done).length;
  const suffix = p.tasks.length ? `  ✓${doneTasks}/${p.tasks.length}` : '';
  const name = el('td', 'td-name', p.title + suffix);
  openOnTap(name, () => openDrawer(p.id));
  tr.append(name);

  const type = document.createElement('td');
  type.append(categoryPill(p));
  tr.append(type);

  // Done checkbox: checking marks the project done, unchecking resumes it.
  const doneCell = el('td', 'td-check');
  const doneCb = document.createElement('input');
  doneCb.type = 'checkbox';
  doneCb.checked = isDoneStatus(p.status);
  doneCb.addEventListener('change', async () => {
    try {
      const toDone = doneCb.checked;
      await patchProject(p.id, { status: toDone ? doneStatusKey() : firstOpenKey() });
      render();
      if (toDone && !state.showPast) toast('Done ✓ — moved to past');
    } catch (err) { toast(err.message, true); }
  });
  doneCell.append(doneCb);
  tr.append(doneCell);

  const status = document.createElement('td');
  status.append(statusPill(p));
  tr.append(status);

  // Description — click to edit inline (single-line notes only).
  const firstLine = p.notes.split('\n')[0];
  const desc = el('td', 'td-desc', firstLine || 'Empty');
  if (!firstLine) desc.classList.add('placeholder');
  desc.addEventListener('click', () => {
    if (p.notes.includes('\n')) { openDrawer(p.id); return; } // multiline → full editor
    const input = document.createElement('input');
    input.value = p.notes;
    input.dir = 'auto';
    desc.textContent = '';
    desc.append(input);
    input.focus();
    let finished = false;
    const save = async () => {
      if (finished) return;
      finished = true;
      if (input.value === p.notes) { render(); return; }
      try { await patchProject(p.id, { notes: input.value }); }
      catch (err) { toast(err.message, true); }
      render();
    };
    input.addEventListener('blur', save);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') { finished = true; render(); }
    });
  });
  tr.append(desc);

  const money = el('td', 'td-check');
  const moneyCb = document.createElement('input');
  moneyCb.type = 'checkbox';
  moneyCb.checked = p.money;
  moneyCb.addEventListener('change', async () => {
    try { await patchProject(p.id, { money: moneyCb.checked }); render(); }
    catch (err) { toast(err.message, true); }
  });
  money.append(moneyCb);
  tr.append(money);

  for (const ts of [p.created_at, p.updated_at]) {
    const cell = el('td', 'td-date', new Date(ts).toLocaleDateString());
    cell.title = new Date(ts).toLocaleString();
    tr.append(cell);
  }

  return tr;
}

// ---------- board ----------

function renderBoard() {
  const board = $('#board');
  board.textContent = '';
  const projects = visibleProjects();

  for (const st of boardStatuses()) {
    const items = projects.filter((p) => p.status === st.key);

    const col = el('section', 'col');
    col.dataset.status = st.key;

    const head = el('div', 'col-head', st.label);
    head.append(el('span', 'col-count', String(items.length)));
    col.append(head);

    const cards = el('div', 'col-cards');
    if (!items.length) cards.append(el('div', 'empty-note', 'Nothing here'));
    for (const p of items) cards.append(renderCard(p));
    col.append(cards);

    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('drag-over'); });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const id = Number(e.dataTransfer.getData('text/plain'));
      const project = state.projects.find((p) => p.id === id);
      if (!project || project.status === st.key) return;
      try { await patchProject(id, { status: st.key }); render(); }
      catch (err) { toast(err.message, true); }
    });

    board.append(col);
  }
}

function renderCard(p) {
  const card = el('article', 'card');
  card.draggable = true;
  card.dataset.id = p.id;

  const top = el('div', 'card-top');
  top.append(el('div', 'card-title', p.title));
  top.append(el('span', `badge tagc-${categoryColor(p.category)}`, p.category));
  card.append(top);

  const meta = el('div', 'card-meta');
  if (p.priority !== 1) meta.append(el('span', `prio prio-${p.priority}`, PRIO_LABEL[p.priority]));
  if (p.money) meta.append(el('span', 'money-flag', '💸'));
  for (const t of p.tags.slice(0, 4)) meta.append(tagPill(t));
  if (meta.childNodes.length) card.append(meta);

  if (p.tasks.length) {
    const done = p.tasks.filter((t) => t.done).length;
    const progress = el('div', 'progress');
    const bar = el('div', 'progress-bar');
    const fill = el('div', 'progress-fill');
    fill.style.width = `${Math.round((done / p.tasks.length) * 100)}%`;
    bar.append(fill);
    progress.append(bar, el('span', '', `${done}/${p.tasks.length}`));
    card.append(progress);
  }

  openOnTap(card, () => openDrawer(p.id));
  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', String(p.id));
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  card.addEventListener('dragend', () => card.classList.remove('dragging'));
  return card;
}

// ---------- render root ----------

function render() {
  closePopup();
  renderCategoryChips();
  // Mobile view-toggle icon shows the view a tap switches TO.
  const toBoard = state.view === 'table';
  $('#btn-view').textContent = toBoard ? '▦' : '▤';
  $('#btn-view').setAttribute('aria-label', toBoard ? 'Switch to board view' : 'Switch to table view');
  $('#table').classList.toggle('hidden', state.view !== 'table');
  $('#board').classList.toggle('hidden', state.view !== 'board');
  if (state.view === 'table') renderTable(); else renderBoard();
}

function replaceProject(updated) {
  const i = state.projects.findIndex((p) => p.id === updated.id);
  if (i === -1) state.projects.unshift(updated);
  else state.projects[i] = updated;
}

// ---------- drawer ----------

function openDrawer(id) {
  state.editingId = id;
  const isNew = id === 0;
  const p = isNew
    ? { title: '', category: state.category || 'General', status: 'idea', priority: 1, money: false, tags: [], notes: '', tasks: [] }
    : state.projects.find((x) => x.id === id);
  if (!p) return;

  $('#d-title').value = p.title;
  $('#d-category').value = p.category;
  const statusSel = $('#d-status');
  statusSel.textContent = '';
  for (const s of state.statuses) {
    const opt = document.createElement('option');
    opt.value = s.key;
    opt.textContent = s.label;
    statusSel.append(opt);
  }
  statusSel.value = p.status;
  $('#d-priority').value = String(p.priority);
  $('#d-money').checked = p.money;
  state.drawerTags = [...p.tags];
  renderDrawerTags();
  $('#d-notes').value = p.notes;
  $('#d-delete').classList.toggle('hidden', isNew);
  $('#d-tasks-wrap').classList.toggle('hidden', isNew);
  $('#d-meta').textContent = isNew ? '' :
    `Created ${new Date(p.created_at).toLocaleDateString()} · Updated ${new Date(p.updated_at).toLocaleString()}`;

  renderTasks(p);
  $('#drawer').classList.remove('hidden');
  $('#drawer-backdrop').classList.remove('hidden');
  // Focus the title only when creating on a desktop — on touch devices an
  // auto-focused input pops the keyboard over the freshly opened editor.
  if (isNew && matchMedia('(hover: hover)').matches) $('#d-title').focus();
}

function closeDrawer() {
  state.editingId = null;
  $('#drawer').classList.add('hidden');
  $('#drawer-backdrop').classList.add('hidden');
}

function renderTasks(p) {
  const ul = $('#d-tasks');
  ul.textContent = '';
  for (const t of p.tasks) {
    const li = el('li', `task${t.done ? ' done' : ''}`);
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = t.done;
    cb.addEventListener('change', async () => {
      try {
        const { project } = await api('PATCH', `/tasks/${t.id}`, { done: cb.checked });
        replaceProject(project);
        renderTasks(project);
        render();
      } catch (err) { toast(err.message, true); }
    });
    const del = el('button', 'task-del', '✕');
    del.type = 'button';
    del.addEventListener('click', async () => {
      try {
        const { project } = await api('DELETE', `/tasks/${t.id}`);
        replaceProject(project);
        renderTasks(project);
        render();
      } catch (err) { toast(err.message, true); }
    });
    li.append(cb, el('span', 'task-title', t.title), del);
    ul.append(li);
  }
  if (!p.tasks.length) ul.append(el('li', 'empty-note', 'No steps yet.'));
}

function renderDrawerTags() {
  const box = $('#d-tags-box');
  box.textContent = '';
  for (const name of state.drawerTags) {
    box.append(tagPill(name, () => {
      state.drawerTags = state.drawerTags.filter((t) => t !== name);
      renderDrawerTags();
    }));
  }
  const add = el('button', 'tag-add', '＋ Tag');
  add.type = 'button';
  add.addEventListener('click', (e) => {
    e.stopPropagation();
    tagPickerPopup(add, state.drawerTags, (name) => {
      if (!state.drawerTags.includes(name)) state.drawerTags.push(name);
      renderDrawerTags();
    });
  });
  box.append(add);
}

function drawerPayload() {
  return {
    title: $('#d-title').value.trim(),
    category: $('#d-category').value.trim() || 'General',
    status: $('#d-status').value,
    priority: Number($('#d-priority').value),
    money: $('#d-money').checked,
    tags: state.drawerTags,
    notes: $('#d-notes').value,
  };
}

async function saveDrawer() {
  const payload = drawerPayload();
  if (!payload.title) { toast('Title is required', true); return; }
  try {
    if (state.editingId === 0) {
      const { project } = await api('POST', '/projects', payload);
      replaceProject(project);
      toast('Project created');
    } else {
      await patchProject(state.editingId, payload);
      toast('Saved');
    }
    closeDrawer();
    render();
  } catch (err) { toast(err.message, true); }
}

// ---------- boot & events ----------

async function loadAll() {
  applyState(await api('GET', '/projects'));
  render();
  showGate('app');
  refreshNotionButton();
}

// Show the Sync-to-Notion menu item only when the server has Notion configured.
async function refreshNotionButton() {
  try {
    const { configured } = await api('GET', '/notion/status');
    $('#menu-notion').classList.toggle('hidden', !configured);
  } catch { /* leave hidden */ }
}

async function boot() {
  try {
    await api('GET', '/me');
    await loadAll();
  } catch (err) {
    if (err.status === 503) showGate('setup');
    else if (err.message !== 'unauthorized') { showGate('login'); }
    // 401 case: api() already switched to the login gate
  }
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = $('#login-error');
  errBox.classList.add('hidden');
  try {
    await api('POST', '/login', { password: $('#login-password').value });
    $('#login-password').value = '';
    await loadAll();
  } catch (err) {
    errBox.textContent = err.code === 'too_many_attempts'
      ? 'Too many attempts — try again in a few minutes.'
      : 'Wrong password.';
    errBox.classList.remove('hidden');
  }
});

$('#view-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  state.view = btn.dataset.view;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
  render();
});

$('#category-filter').addEventListener('click', (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  state.category = btn.dataset.category;
  render();
});

$('#search').addEventListener('input', (e) => {
  state.search = e.target.value;
  render();
});

// The logo is a home button: back to the table view with all filtering
// (search, type chip, expanded Past section) reset. Persisted preferences
// (sort, columns) are left alone.
$('.topbar .logo').addEventListener('click', () => {
  state.view = 'table';
  state.category = '';
  state.search = '';
  state.showPast = false;
  $('#search').value = '';
  document.querySelector('.topbar').classList.remove('search-open');
  document.querySelectorAll('#view-tabs .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === 'table');
  });
  render();
});

// Mobile: the Table/Board slider collapses into one toggle icon by the logo.
$('#btn-view').addEventListener('click', () => {
  state.view = state.view === 'table' ? 'board' : 'table';
  document.querySelectorAll('#view-tabs .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === state.view);
  });
  render();
});

// Ultra-minimal chrome: there is no "+ New" button. A new project starts
// from the type-a-name table row, or by double-clicking (desktop) /
// double-tapping (touch) empty space anywhere in the table or board area.
function wantsNewProject(target) {
  if ($('#view-app').classList.contains('hidden')) return false;
  if (!$('#drawer').classList.contains('hidden')) return false;
  if (target.closest('.topbar, .drawer, .modal, .popmenu, .menu, .backdrop, .gate, .toasts')) return false;
  return !target.closest('button, input, textarea, select, a, label, .td-name, .card, .pill, .task');
}
let lastTapAt = 0;
document.addEventListener('dblclick', (e) => {
  if (wantsNewProject(e.target)) openDrawer(0);
});
document.addEventListener('touchend', (e) => {
  if (!wantsNewProject(e.target)) return;
  const now = Date.now();
  if (now - lastTapAt < 350) {
    e.preventDefault(); // swallow the double-tap zoom / synthetic click
    openDrawer(0);
  }
  lastTapAt = now;
});
$('#d-close').addEventListener('click', closeDrawer);
$('#drawer-backdrop').addEventListener('click', closeDrawer);
$('#d-save').addEventListener('click', saveDrawer);

$('#d-delete').addEventListener('click', async () => {
  if (!confirm('Delete this project and all its steps?')) return;
  try {
    await api('DELETE', `/projects/${state.editingId}`);
    state.projects = state.projects.filter((p) => p.id !== state.editingId);
    closeDrawer();
    render();
    toast('Deleted');
  } catch (err) { toast(err.message, true); }
});

$('#d-task-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#d-task-input');
  const title = input.value.trim();
  if (!title || !state.editingId) return;
  try {
    const { project } = await api('POST', `/projects/${state.editingId}/tasks`, { title });
    replaceProject(project);
    input.value = '';
    renderTasks(project);
    render();
  } catch (err) { toast(err.message, true); }
});

// Mobile: search collapses to an icon that expands its own topbar row.
$('#btn-search').addEventListener('click', () => {
  const bar = document.querySelector('.topbar');
  bar.classList.toggle('search-open');
  if (bar.classList.contains('search-open')) $('#search').focus();
});

// Mobile: sort and type filter live in the menu (the chip row and the
// table's sort buttons are hidden on small screens).
function refreshMobileMenuItems() {
  $('#menu-filter').textContent = `Type: ${state.category || 'All'}`;
  $('#menu-sort').textContent = `Sort: ${SORT_OPTIONS[sortPrefs.by].label}`;
  const then = $('#menu-sort-then');
  then.textContent = `Then: ${SORT_OPTIONS[sortPrefs.then].label}`;
  then.classList.toggle('hidden', sortPrefs.by === 'manual');
}

$('#menu-filter').addEventListener('click', () => {
  $('#menu').classList.add('hidden');
  const pick = (c) => () => { state.category = c; render(); };
  popup($('#btn-menu'), [
    { label: `${state.category === '' ? '✓ ' : '   '}All`, onPick: pick('') },
    ...categoryNames().map((c) => ({
      label: `${state.category === c ? '✓ ' : '   '}${c}`,
      onPick: pick(c),
    })),
  ]);
});

// Column chooser: a popup of checkboxes. render() closes any open popup,
// so after each toggle the picker is rebuilt in place to stay open while
// several columns are flipped in one visit.
function openColumnsPopup() {
  const node = el('div', '');
  for (const [key, label] of Object.entries(TABLE_COLUMNS)) {
    const line = el('label', 'pm-check');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = colPrefs[key];
    box.addEventListener('change', () => {
      colPrefs[key] = box.checked;
      saveColPrefs();
      render();
      openColumnsPopup();
    });
    line.append(box, el('span', '', label));
    node.append(line);
  }

  // Space saver, mostly for phones: pills lose their text, dots stay.
  node.append(el('div', 'pm-sep'));
  const compactLine = el('label', 'pm-check');
  const compactBox = document.createElement('input');
  compactBox.type = 'checkbox';
  compactBox.checked = colPrefs.compact;
  compactBox.addEventListener('change', () => {
    colPrefs.compact = compactBox.checked;
    saveColPrefs();
    render();
    openColumnsPopup();
  });
  compactLine.append(compactBox, el('span', '', 'Compact pills (dots only)'));
  node.append(compactLine);

  openPopup($('#btn-menu'), node);
}

$('#menu-columns').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#menu').classList.add('hidden');
  openColumnsPopup();
});

$('#menu-sort').addEventListener('click', () => {
  $('#menu').classList.add('hidden');
  popup($('#btn-menu'), Object.entries(SORT_OPTIONS).map(([k, o]) => ({
    label: `${k === sortPrefs.by ? '✓ ' : '   '}${o.label}`,
    onPick: () => { sortPrefs.by = k; saveSortPrefs(); render(); },
  })));
});

$('#menu-sort-then').addEventListener('click', () => {
  $('#menu').classList.add('hidden');
  popup($('#btn-menu'), Object.entries(SORT_OPTIONS).map(([k, o]) => ({
    label: `${k === sortPrefs.then ? '✓ ' : '   '}${o.label}`,
    onPick: () => { sortPrefs.then = k; saveSortPrefs(); render(); },
  })));
});

// menu
$('#btn-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  refreshMobileMenuItems();
  $('#menu').classList.toggle('hidden');
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-wrap')) $('#menu').classList.add('hidden');
});

$('#menu-export').addEventListener('click', async () => {
  $('#menu').classList.add('hidden');
  try {
    const data = await api('GET', '/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `milestone-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (err) { toast(err.message, true); }
});

$('#menu-notion').addEventListener('click', async () => {
  $('#menu').classList.add('hidden');
  const btn = $('#menu-notion');
  if (btn.dataset.busy) return;
  btn.dataset.busy = '1';
  toast('Syncing to Notion…');
  try {
    const r = await api('POST', '/notion/sync');
    toast(`Notion synced ✓ ${r.created} new · ${r.updated} updated` + (r.archived ? ` · ${r.archived} archived` : ''));
  } catch (err) {
    toast(err.message || 'Notion sync failed', true);
  } finally {
    delete btn.dataset.busy;
  }
});

$('#menu-logout').addEventListener('click', async () => {
  $('#menu').classList.add('hidden');
  try { await api('POST', '/logout'); } catch { /* session may already be gone */ }
  state.projects = [];
  showGate('login');
});

// ---------- label manager (Tags / Types / Statuses tabs) ----------

let newLabelColor = 'gray';

// Per-tab behavior. Each item is normalized to {id, display, color, count}.
const MANAGER_TABS = {
  tags: {
    placeholder: 'New tag name…',
    empty: 'No tags yet — create one above or add tags to a project.',
    items: () => state.tags.map((t) => ({ id: t.name, display: t.name, color: t.color, count: t.count })),
    pill: (item) => tagPill(item.id),
    create: (name, color) => labelOp('/tags', { name: name.toLowerCase(), color }),
    recolor: (item, color) => labelOp('/tags/update', { name: item.id, color }),
    rename: (item, value) => {
      const newName = value.toLowerCase();
      if (state.tags.some((x) => x.name === newName) &&
          !confirm(`"${newName}" already exists — merge "${item.id}" into it?`)) return null;
      return labelOp('/tags/update', { name: item.id, newName });
    },
    deleteConfirm: (item) =>
      `Delete tag "${item.id}"?${item.count ? ` It will be removed from ${item.count} project${item.count === 1 ? '' : 's'}.` : ''}`,
    delete: (item) => labelOp('/tags/delete', { name: item.id }),
  },
  types: {
    placeholder: 'New type name…',
    empty: 'No types yet.',
    items: () => state.categories.map((c) => ({ id: c.name, display: c.name, color: c.color, count: c.count })),
    pill: (item) => {
      const pill = el('span', `pill tagc-${item.color}`);
      pill.append(el('span', 'dot'), el('span', '', item.display));
      return pill;
    },
    create: (name, color) => labelOp('/categories', { name, color }),
    recolor: (item, color) => labelOp('/categories/update', { name: item.id, color }),
    rename: (item, value) => {
      if (state.categories.some((x) => x.name === value) &&
          !confirm(`"${value}" already exists — merge "${item.id}" into it?`)) return null;
      return labelOp('/categories/update', { name: item.id, newName: value });
    },
    deleteConfirm: (item) =>
      `Delete type "${item.id}"?${item.count ? ` ${item.count} project${item.count === 1 ? '' : 's'} will move to "General".` : ''}`,
    delete: (item) => labelOp('/categories/delete', { name: item.id }),
    canDelete: (item) => item.id !== 'General',
  },
  statuses: {
    placeholder: 'New status label…',
    empty: 'No statuses.',
    items: () => state.statuses.map((s) => ({ id: s.key, display: s.label, color: s.color, count: s.count, kind: s.kind })),
    pill: (item) => {
      const pill = el('span', `pill tagc-${item.color}`);
      pill.append(el('span', 'dot'), el('span', '', item.display));
      return pill;
    },
    create: (label, color) => labelOp('/statuses', { label, color }),
    recolor: (item, color) => labelOp('/statuses/update', { key: item.id, color }),
    rename: (item, value) => labelOp('/statuses/update', { key: item.id, label: value }),
    deleteConfirm: (item) => {
      const fallback = state.statuses.find((s) => s.kind === 'open' && s.key !== item.id);
      return `Delete status "${item.display}"?` +
        (item.count ? ` ${item.count} project${item.count === 1 ? '' : 's'} will move to "${fallback?.label}".` : '');
    },
    delete: (item) => labelOp('/statuses/delete', { key: item.id }),
    // Done/Archived are anchors: rename/recolor only.
    canDelete: (item) => item.kind === 'open' && state.statuses.filter((s) => s.kind === 'open').length > 1,
    movable: (item) => item.kind === 'open',
    move: (item, dir) => labelOp('/statuses/update', { key: item.id, move: dir }),
  },
};

function openManager(tab = state.managerTab) {
  $('#menu').classList.add('hidden');
  state.managerTab = tab;
  $('#tag-new-name').value = '';
  setNewLabelColor('gray');
  renderManager();
  $('#tags-modal').classList.remove('hidden');
  $('#tags-backdrop').classList.remove('hidden');
  $('#tag-new-name').focus();
}

function closeTagManager() {
  $('#tags-modal').classList.add('hidden');
  $('#tags-backdrop').classList.add('hidden');
}

function setNewLabelColor(color) {
  newLabelColor = color;
  $('#tag-new-color').className = `swatch tagc-${color}`;
}

async function labelOp(path, body) {
  try {
    applyState(await api('POST', path, body));
    renderManager();
    render();
  } catch (err) { toast(err.message, true); }
}

function renderManager() {
  const cfg = MANAGER_TABS[state.managerTab];
  document.querySelectorAll('#manager-tabs .tab').forEach((t) =>
    t.classList.toggle('active', t.dataset.mtab === state.managerTab));
  $('#tag-new-name').placeholder = cfg.placeholder;

  const list = $('#tag-list');
  list.textContent = '';
  const items = cfg.items();
  if (!items.length) {
    list.append(el('div', 'tag-mgr-empty', cfg.empty));
    return;
  }

  for (const item of items) {
    const row = el('div', 'tag-row');

    const sw = el('button', `swatch tagc-${item.color}`);
    sw.type = 'button';
    sw.title = 'Change color';
    sw.addEventListener('click', (e) => {
      e.stopPropagation();
      colorPickerPopup(sw, item.color, (c) => cfg.recolor(item, c));
    });
    row.append(sw);

    const name = el('div', 'tag-name');
    name.append(cfg.pill(item));
    row.append(name);

    row.append(el('span', 'tag-count', `${item.count} project${item.count === 1 ? '' : 's'}`));

    if (cfg.movable?.(item)) {
      for (const [arrow, dir] of [['▲', 'up'], ['▼', 'down']]) {
        const mv = el('button', 'btn btn-ghost', arrow);
        mv.type = 'button';
        mv.title = `Move ${dir}`;
        mv.addEventListener('click', () => cfg.move(item, dir));
        row.append(mv);
      }
    }

    const rename = el('button', 'btn btn-ghost', 'Rename');
    rename.type = 'button';
    rename.addEventListener('click', () => {
      const input = document.createElement('input');
      input.value = item.display;
      input.maxLength = 40;
      input.dir = 'auto';
      name.textContent = '';
      name.append(input);
      input.focus();
      input.select();
      let finished = false;
      const commit = async () => {
        if (finished) return;
        finished = true;
        const value = input.value.trim();
        if (!value || value === item.display) { renderManager(); return; }
        const op = cfg.rename(item, value);
        if (op === null) renderManager(); // user declined a merge
        else await op;
      };
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') { finished = true; renderManager(); }
      });
    });
    row.append(rename);

    if (!cfg.canDelete || cfg.canDelete(item)) {
      const del = el('button', 'btn btn-ghost', '✕');
      del.type = 'button';
      del.title = 'Delete';
      del.addEventListener('click', () => {
        if (confirm(cfg.deleteConfirm(item))) cfg.delete(item);
      });
      row.append(del);
    }

    list.append(row);
  }
}

$('#menu-tags').addEventListener('click', () => openManager());
$('#tags-close').addEventListener('click', closeTagManager);
$('#tags-backdrop').addEventListener('click', closeTagManager);
$('#manager-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  state.managerTab = btn.dataset.mtab;
  renderManager();
});
$('#tag-new-color').addEventListener('click', (e) => {
  e.stopPropagation();
  colorPickerPopup(e.currentTarget, newLabelColor, setNewLabelColor);
});
$('#tag-create').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#tag-new-name').value.trim();
  if (!name) return;
  await MANAGER_TABS[state.managerTab].create(name, newLabelColor);
  $('#tag-new-name').value = '';
  $('#tag-new-name').focus();
});

// ---------- import ----------

$('#menu-import').addEventListener('click', () => {
  $('#menu').classList.add('hidden');
  $('#import-file').click();
});
$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = await file.text();
    const format = file.name.toLowerCase().endsWith('.json') || data.trimStart().startsWith('{') ? 'json' : 'csv';
    const result = await api('POST', '/import', { format, data });
    applyState(result);
    render();
    toast(`Imported ${result.imported} project${result.imported === 1 ? '' : 's'}` +
          (result.skipped ? `, skipped ${result.skipped} already present` : ''));
  } catch (err) { toast(err.message, true); }
});

// change password
$('#menu-password').addEventListener('click', () => {
  $('#menu').classList.add('hidden');
  $('#pw-form').reset();
  $('#pw-modal').classList.remove('hidden');
  $('#pw-backdrop').classList.remove('hidden');
  $('#pw-current').focus();
});
function closePwModal() {
  $('#pw-modal').classList.add('hidden');
  $('#pw-backdrop').classList.add('hidden');
}
$('#pw-cancel').addEventListener('click', closePwModal);
$('#pw-backdrop').addEventListener('click', closePwModal);
$('#pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/change-password', {
      current: $('#pw-current').value,
      next: $('#pw-next').value,
    });
    closePwModal();
    toast('Password changed — other devices were logged out.');
  } catch (err) {
    toast(err.status === 401 ? 'Current password is wrong.' : err.message, true);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (popupNode) { closePopup(); return; }
    if (!$('#pw-modal').classList.contains('hidden')) closePwModal();
    else if (!$('#tags-modal').classList.contains('hidden')) closeTagManager();
    else if (state.editingId !== null) closeDrawer();
    $('#menu').classList.add('hidden');
  }
});

boot();
