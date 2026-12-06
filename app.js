'use strict';

/* =========================================================
   mind — 생각을 카드로 놓고, 선으로 잇는다.
   저장: 브라우저 IndexedDB (기기 안에만 저장됨)
   ========================================================= */

const $ = (s, r = document) => r.querySelector(s);
const viewport = $('#viewport');
const world = $('#world');
const edges = $('#edges');

const S = {
  cards: new Map(),   // id -> { id, text, image, x, y, created, updated }
  links: new Map(),   // id -> { id, a, b, created }
  view: { x: 0, y: 0, k: 1 },
  linkFrom: null,     // 잇기 모드에서 출발 카드 id
  editing: null,      // 시트에서 편집 중인 카드 id (null = 새 카드)
  pendingPos: null,   // 빈 곳 두 번 탭한 위치
  draftImage: null,
  hot: null,          // 마우스가 올라간 카드 id
  query: '',
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const linkId = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const excerpt = (c, n = 28) => {
  const t = (c.text || '').replace(/\s+/g, ' ').trim();
  return t ? (t.length > n ? t.slice(0, n) + '…' : t) : '사진';
};

/* ---------------- storage ---------------- */
const DB = {
  _p: null,
  open() {
    return (this._p ??= new Promise((res, rej) => {
      const r = indexedDB.open('mind', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('cards', { keyPath: 'id' });
        d.createObjectStore('links', { keyPath: 'id' });
        d.createObjectStore('meta');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  async run(store, mode, fn) {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = t.onabort = () => rej(t.error);
    });
  },
  all(s) { return this.run(s, 'readonly', st => st.getAll()); },
  get(s, k) { return this.run(s, 'readonly', st => st.get(k)); },
  put(s, v, k) { return this.run(s, 'readwrite', st => (k === undefined ? st.put(v) : st.put(v, k))); },
  del(s, k) { return this.run(s, 'readwrite', st => st.delete(k)); },
  async close() { if (this._p) { (await this._p).close(); this._p = null; } },
};

const serialize = c => ({ id: c.id, text: c.text, image: c.image, imagePath: c.imagePath || null, x: c.x, y: c.y, created: c.created, updated: c.updated });
const saveCard = c => { Sync.dirty('cards', c.id); return DB.put('cards', serialize(c)).catch(fail); };
const saveCards = cs => {
  Sync.dirtyMany('cards', cs.map(c => c.id));
  return DB.run('cards', 'readwrite', st => { for (const c of cs) st.put(serialize(c)); }).catch(fail);
};
const saveLink = l => { Sync.dirty('links', l.id); return DB.put('links', l).catch(fail); };
let viewTimer;
const saveView = () => { clearTimeout(viewTimer); viewTimer = setTimeout(() => DB.put('meta', { ...S.view }, 'view').catch(() => {}), 300); };
function fail(e) { console.error(e); toast('저장하지 못했습니다'); }

/* ---------------- render ---------------- */
function applyView() {
  const { x, y, k } = S.view;
  world.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
  scheduleCull();
}

/* 화면 밖 카드는 숨겨서 그리지 않는다 (카드가 많아도 메모리·그리기 부담이 화면 안 카드만큼만) */
let cullQueued = false;
function scheduleCull() {
  if (cullQueued) return;
  cullQueued = true;
  requestAnimationFrame(() => { cullQueued = false; cull(); });
}
function cull() {
  const { x, y, k } = S.view, m = 160 / k;
  const x0 = -x / k - m, x1 = (innerWidth - x) / k + m;
  const y0 = -y / k - m, y1 = (innerHeight - y) / k + m;
  for (const c of S.cards.values()) {
    if (!c.el) continue;
    const hw = (c._w || 216) / 2, hh = (c._h || 80) / 2;
    const off = c.x + hw < x0 || c.x - hw > x1 || c.y + hh < y0 || c.y - hh > y1;
    if (off !== c._off) { c._off = off; c.el.classList.toggle('off', off); }
  }
}

function renderCard(c) {
  let el = c.el;
  if (!el) {
    el = document.createElement('article');
    el.className = 'card';
    el.dataset.id = c.id;
    el.addEventListener('pointerenter', () => { S.hot = c.id; drawEdges(); });
    el.addEventListener('pointerleave', () => { if (S.hot === c.id) { S.hot = null; drawEdges(); } });
    world.appendChild(el);
    c.el = el;
  }
  el.replaceChildren();
  if (c.image) {
    const img = new Image();
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.onload = () => measure(c);
    img.src = c.image;
    el.appendChild(img);
  }
  if (c.text) {
    const p = document.createElement('p');
    p.textContent = c.text;
    el.appendChild(p);
  }
  el.classList.toggle('photo-only', !c.text);
  placeCard(c);
  applyQuery(c);
  measure(c);
}

function measure(c) {
  if (!c.el) return;
  const w = c.el.offsetWidth || 216, h = c.el.offsetHeight || 80;
  const changed = c._w && (Math.abs(c._w - w) > 1 || Math.abs(c._h - h) > 1);
  c._w = w; c._h = h;
  if (changed && typeof Physics !== 'undefined') Physics.reheat(0.15);
}

function placeCard(c) {
  if (c._px === c.x && c._py === c.y) return;
  c._px = c.x; c._py = c.y;
  c.el.style.transform = `translate(${c.x}px, ${c.y}px) translate(-50%, -50%)`;
}

function removeCardEl(c) { c.el?.remove(); c.el = null; }

/* 선은 한 번 만들어 두고 좌표와 상태만 바꾼다 (매 프레임 다시 만들지 않음) */
const edgeEls = new Map();   // link id -> <line>
const SVGNS = 'http://www.w3.org/2000/svg';
function drawEdges() {
  for (const [id, el] of edgeEls) if (!S.links.has(id)) { el.remove(); edgeEls.delete(id); }
  for (const l of S.links.values()) {
    const a = S.cards.get(l.a), b = S.cards.get(l.b);
    let el = edgeEls.get(l.id);
    if (!a || !b) { if (el) { el.remove(); edgeEls.delete(l.id); } continue; }
    if (!el) { el = document.createElementNS(SVGNS, 'line'); edges.appendChild(el); edgeEls.set(l.id, el); el._k = ''; }
    if (el._x1 !== a.x || el._y1 !== a.y || el._x2 !== b.x || el._y2 !== b.y) {
      el.setAttribute('x1', el._x1 = a.x); el.setAttribute('y1', el._y1 = a.y);
      el.setAttribute('x2', el._x2 = b.x); el.setAttribute('y2', el._y2 = b.y);
    }
    const hot = (S.hot && (l.a === S.hot || l.b === S.hot)) || (S.linkFrom && (l.a === S.linkFrom || l.b === S.linkFrom));
    const dim = S.query && !(matches(a) && matches(b));
    const k = (hot ? 'hot' : '') + (dim ? ' dim' : '');
    if (el._k !== k) { el._k = k; el.setAttribute('class', k); }
  }
}

function updateEmpty() { $('#empty').hidden = S.cards.size > 0; }

/* ---------------- search ---------------- */
const matches = c => !S.query || (c.text || '').toLowerCase().includes(S.query);
function applyQuery(c) { c.el?.classList.toggle('dim', !!S.query && !matches(c)); }

$('#q').addEventListener('input', e => {
  S.query = e.target.value.trim().toLowerCase();
  S.cards.forEach(applyQuery);
  drawEdges();
});
$('#q').addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    const hit = [...S.cards.values()].find(c => S.query && matches(c));
    if (hit) { flyTo(hit); flash(hit); }
    e.target.blur();
  }
  if (e.key === 'Escape') { e.target.value = ''; e.target.dispatchEvent(new Event('input')); e.target.blur(); }
});

/* ---------------- coordinates & camera ---------------- */
const toWorld = (sx, sy) => ({ x: (sx - S.view.x) / S.view.k, y: (sy - S.view.y) / S.view.k });

function zoomAt(sx, sy, k) {
  k = clamp(k, 0.08, 3);
  const w = toWorld(sx, sy);
  S.view.k = k;
  S.view.x = sx - w.x * k;
  S.view.y = sy - w.y * k;
  applyView();
  saveView();
}

let anim;
function animateView(to, ms = 480) {
  cancelAnimationFrame(anim);
  const from = { ...S.view };
  const t0 = performance.now();
  const ease = t => 1 - Math.pow(1 - t, 3);
  const step = now => {
    const t = Math.min(1, (now - t0) / ms), e = ease(t);
    S.view.x = from.x + (to.x - from.x) * e;
    S.view.y = from.y + (to.y - from.y) * e;
    S.view.k = from.k + (to.k - from.k) * e;
    applyView();
    if (t < 1) anim = requestAnimationFrame(step); else saveView();
  };
  anim = requestAnimationFrame(step);
}

function flyTo(c, k = Math.max(S.view.k, 0.9)) {
  animateView({ k, x: innerWidth / 2 - c.x * k, y: innerHeight / 2 - c.y * k });
}

function fitAll(instant) {
  if (!S.cards.size) {
    const to = { k: 1, x: innerWidth / 2, y: innerHeight / 2 };
    instant ? (Object.assign(S.view, to), applyView()) : animateView(to);
    return;
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of S.cards.values()) {
    const w = (c.el?.offsetWidth || 216) / 2, h = (c.el?.offsetHeight || 120) / 2;
    x0 = Math.min(x0, c.x - w); x1 = Math.max(x1, c.x + w);
    y0 = Math.min(y0, c.y - h); y1 = Math.max(y1, c.y + h);
  }
  const pad = innerWidth < 600 ? 40 : 100;
  const k = clamp(Math.min((innerWidth - pad * 2) / (x1 - x0), (innerHeight - pad * 2 - 80) / (y1 - y0)), 0.08, 1.1);
  const to = { k, x: innerWidth / 2 - ((x0 + x1) / 2) * k, y: innerHeight / 2 - ((y0 + y1) / 2) * k };
  instant ? (Object.assign(S.view, to), applyView(), saveView()) : animateView(to);
}

function flash(c) {
  c.el.classList.remove('flash');
  void c.el.offsetWidth;
  c.el.classList.add('flash');
}

/* ---------------- gestures ---------------- */
const pointers = new Map();
let g = null;            // 현재 제스처
let lastTap = { t: 0, x: 0, y: 0 };

viewport.addEventListener('pointerdown', e => {
  if (e.button > 0) return;
  cancelAnimationFrame(anim);
  closeMenu();
  viewport.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    if (g?.type === 'card') { stopHold(g); g.el.classList.remove('dragging'); if (g.moved) Physics.release(g.card); }
    const [p, q] = [...pointers.values()];
    g = { type: 'pinch', d0: Math.hypot(p.x - q.x, p.y - q.y), k0: S.view.k, w0: toWorld((p.x + q.x) / 2, (p.y + q.y) / 2) };
    return;
  }
  if (pointers.size > 2) return;

  const el = e.target.closest('.card');
  if (el) {
    const card = S.cards.get(el.dataset.id);
    g = { type: 'card', card, el, sx: e.clientX, sy: e.clientY, ox: card.x, oy: card.y, moved: false };
    startHold(g);
  } else {
    g = { type: 'pan', sx: e.clientX, sy: e.clientY, vx: S.view.x, vy: S.view.y, moved: false };
  }
});

viewport.addEventListener('pointermove', e => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!g) return;

  if (g.type === 'pinch' && pointers.size >= 2) {
    const [p, q] = [...pointers.values()];
    const k = clamp(g.k0 * Math.hypot(p.x - q.x, p.y - q.y) / g.d0, 0.08, 3);
    const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
    S.view.k = k; S.view.x = mx - g.w0.x * k; S.view.y = my - g.w0.y * k;
    applyView();
    return;
  }

  const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
  if (!g.moved && Math.hypot(dx, dy) < 5) return;
  if (!g.moved) {
    g.moved = true;
    stopHold(g);
    if (g.type === 'card') { g.el.classList.add('dragging'); Physics.grab(g.card); }
    if (g.type === 'pan') viewport.classList.add('panning');
  }
  if (g.type === 'card') {
    g.card.x = g.ox + dx / S.view.k;
    g.card.y = g.oy + dy / S.view.k;
    placeCard(g.card);
    drawEdges();
  } else if (g.type === 'pan') {
    S.view.x = g.vx + dx; S.view.y = g.vy + dy;
    applyView();
  }
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (!g) return;

  if (g.type === 'pinch') {
    saveView();
    if (pointers.size === 1) {
      const [p] = [...pointers.values()];
      g = { type: 'pan', sx: p.x, sy: p.y, vx: S.view.x, vy: S.view.y, moved: true };
    } else g = null;
    return;
  }
  if (pointers.size) return;
  viewport.classList.remove('panning');

  if (g.type === 'card') {
    stopHold(g);
    g.el.classList.remove('dragging');
    if (g.moved) Physics.release(g.card);
    else if (e.type === 'pointerup' && !g.fired) onCardTap(g.card);
  } else if (g.type === 'pan') {
    if (g.moved) saveView();
    else if (e.type === 'pointerup') {
      const now = Date.now();
      if (now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24) {
        lastTap.t = 0;
        if (!S.linkFrom) { S.pendingPos = toWorld(e.clientX, e.clientY); openSheet(null); }
      } else lastTap = { t: now, x: e.clientX, y: e.clientY };
    }
  }
  g = null;
}
viewport.addEventListener('pointerup', endPointer);
viewport.addEventListener('contextmenu', e => e.preventDefault());

/* 길게 누르기 → 뉴런 점화. 누르고 있는 동안 계속 신호를 보냄 */
function startHold(gs) {
  gs.hold = setTimeout(() => {
    if (g !== gs || gs.moved) return;
    gs.fired = true;
    Neuro.fire(gs.card);
    gs.repeat = setInterval(() => { if (g === gs && !gs.moved) Neuro.fire(gs.card, true); }, 1700);
  }, 420);
}
function stopHold(gs) { clearTimeout(gs.hold); clearInterval(gs.repeat); }
viewport.addEventListener('pointercancel', endPointer);

viewport.addEventListener('wheel', e => {
  e.preventDefault();
  cancelAnimationFrame(anim);
  const mouseWheel = e.deltaMode === 1 || (e.deltaX === 0 && Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50);
  if (e.ctrlKey || e.metaKey || mouseWheel) {
    const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
    zoomAt(e.clientX, e.clientY, S.view.k * f);
  } else {
    S.view.x -= e.deltaX; S.view.y -= e.deltaY;
    applyView(); saveView();
  }
}, { passive: false });

// Safari 트랙패드 핀치
let gs0 = 1;
viewport.addEventListener('gesturestart', e => { e.preventDefault(); gs0 = S.view.k; });
viewport.addEventListener('gesturechange', e => { e.preventDefault(); zoomAt(e.clientX, e.clientY, gs0 * e.scale); });

/* ---------------- cards ---------------- */
function onCardTap(c) {
  if (S.linkFrom) {
    if (c.id === S.linkFrom) return endLinkMode();
    toggleLink(S.linkFrom, c.id);
    return;
  }
  openSheet(c);
}

function createCard({ text, image, x, y }) {
  const now = Date.now();
  const c = { id: uid(), text, image, x, y, created: now, updated: now };
  S.cards.set(c.id, c);
  renderCard(c);
  saveCard(c);
  updateEmpty();
  scheduleCull();
  Physics.reheat(0.3);
  return c;
}

async function deleteCard(c) {
  for (const l of [...S.links.values()]) {
    if (l.a === c.id || l.b === c.id) { S.links.delete(l.id); Sync.removed('links', l.id); DB.del('links', l.id).catch(fail); }
  }
  Sync.trashFile(c.imagePath);
  Sync.removed('cards', c.id);
  S.cards.delete(c.id);
  removeCardEl(c);
  DB.del('cards', c.id).catch(fail);
  drawEdges();
  updateEmpty();
  Physics.reheat(0.2);
}

function newCardPosition() {
  if (S.pendingPos) { const p = S.pendingPos; S.pendingPos = null; return p; }
  const center = toWorld(innerWidth / 2, innerHeight / 2);
  // 화면 중앙 근처에서 겹치지 않는 자리를 찾는다
  for (let i = 0; i < 40; i++) {
    const r = i === 0 ? 0 : 140 + i * 12, a = i * 2.4;
    const p = { x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r * 0.7 };
    let ok = true;
    for (const c of S.cards.values()) if (Math.abs(c.x - p.x) < 230 && Math.abs(c.y - p.y) < 150) { ok = false; break; }
    if (ok) return p;
  }
  return { x: center.x + (Math.random() - .5) * 200, y: center.y + (Math.random() - .5) * 200 };
}

/* ---------------- links ---------------- */
function neighbors(id) {
  const out = [];
  for (const l of S.links.values()) {
    if (l.a === id) out.push(l.b); else if (l.b === id) out.push(l.a);
  }
  return out;
}

function toggleLink(a, b) {
  const id = linkId(a, b);
  if (S.links.has(id)) {
    S.links.delete(id);
    Sync.removed('links', id);
    DB.del('links', id).catch(fail);
    toast('선을 끊었습니다');
  } else {
    const [x, y] = a < b ? [a, b] : [b, a];
    const l = { id, a: x, b: y, created: Date.now() };
    S.links.set(id, l);
    saveLink(l);
  }
  markLinkTargets();
  drawEdges();
  Physics.reheat(0.5);
}

function startLinkMode(id) {
  S.linkFrom = id;
  S.cards.get(id)?.el.classList.add('source');
  markLinkTargets();
  $('#linkbar').hidden = false;
  $('#add').hidden = true;
  drawEdges();
}

function markLinkTargets() {
  const ns = S.linkFrom ? new Set(neighbors(S.linkFrom)) : new Set();
  S.cards.forEach(c => c.el?.classList.toggle('linked', ns.has(c.id)));
}

function endLinkMode() {
  S.cards.get(S.linkFrom)?.el?.classList.remove('source');
  S.linkFrom = null;
  markLinkTargets();
  $('#linkbar').hidden = true;
  $('#add').hidden = false;
  drawEdges();
}
$('#link-done').addEventListener('click', endLinkMode);

/* ---------------- sheet ---------------- */
const sheet = $('#sheet');
const form = $('.sheet-panel', sheet);
const textEl = $('#text');
const photoBox = $('.sheet-photo', sheet);
const linksBox = $('.sheet-links', sheet);
const delBtn = $('[data-act="delete"]', sheet);

function openSheet(c) {
  S.editing = c ? c.id : null;
  S.draftImage = c?.image || null;
  textEl.value = c?.text || '';
  showDraftPhoto();
  renderSheetLinks();
  delBtn.hidden = !c;
  disarm();
  sheet.hidden = false;
  requestAnimationFrame(() => sheet.classList.add('open'));
  if (!c || matchMedia('(hover: hover)').matches) setTimeout(() => textEl.focus({ preventScroll: true }), 60);
  autoGrow();
}

function closeSheet() {
  sheet.classList.remove('open');
  S.pendingPos = null;
  setTimeout(() => { if (!sheet.classList.contains('open')) sheet.hidden = true; }, 260);
  textEl.blur();
}

function showDraftPhoto() {
  photoBox.hidden = !S.draftImage;
  $('img', photoBox).src = S.draftImage || '';
}

function renderSheetLinks() {
  linksBox.replaceChildren();
  const ns = S.editing ? neighbors(S.editing) : [];
  linksBox.hidden = !ns.length;
  if (!ns.length) return;
  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = `이어진 생각 ${ns.length}`;
  linksBox.appendChild(label);
  for (const nid of ns) {
    const n = S.cards.get(nid);
    if (!n) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = excerpt(n);
    const x = document.createElement('span');
    x.className = 'x';
    x.textContent = '×';
    x.setAttribute('aria-label', '선 끊기');
    chip.append(t, x);
    chip.addEventListener('click', ev => {
      if (ev.target === x) { toggleLink(S.editing, nid); renderSheetLinks(); return; }
      closeSheet();
      flyTo(n); flash(n);
    });
    linksBox.appendChild(chip);
  }
}

function commitSheet() {
  const text = textEl.value.trim();
  const image = S.draftImage;
  let c = S.editing ? S.cards.get(S.editing) : null;
  if (!text && !image) { closeSheet(); return null; }
  if (c) {
    if (c.text !== text || c.image !== image) {
      if (c.image !== image && c.imagePath) { Sync.trashFile(c.imagePath); c.imagePath = null; }
      c.text = text; c.image = image; c.updated = Date.now();
      renderCard(c); saveCard(c);
    }
  } else {
    c = createCard({ text, image, ...newCardPosition() });
    flash(c);
  }
  drawEdges();
  return c;
}

form.addEventListener('submit', e => { e.preventDefault(); commitSheet(); closeSheet(); });
sheet.addEventListener('click', e => { if (e.target.hasAttribute('data-close')) { commitSheet(); closeSheet(); } });
textEl.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); }
});
function autoGrow() { textEl.style.height = 'auto'; textEl.style.height = Math.min(textEl.scrollHeight, innerHeight * .4) + 'px'; }
textEl.addEventListener('input', autoGrow);

$('#photo').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  try { S.draftImage = await compressImage(f); showDraftPhoto(); }
  catch { toast('사진을 읽지 못했습니다'); }
});
$('.photo-remove', sheet).addEventListener('click', () => { S.draftImage = null; showDraftPhoto(); });

$('[data-act="link"]', sheet).addEventListener('click', () => {
  const c = commitSheet();
  closeSheet();
  if (c) startLinkMode(c.id);
  else toast('먼저 생각을 적어 주세요');
});

let armTimer;
function disarm() { delBtn.classList.remove('armed'); delBtn.textContent = '지우기'; clearTimeout(armTimer); }
delBtn.addEventListener('click', () => {
  if (!delBtn.classList.contains('armed')) {
    delBtn.classList.add('armed'); delBtn.textContent = '한 번 더 누르면 지웁니다';
    armTimer = setTimeout(disarm, 3000);
    return;
  }
  const c = S.cards.get(S.editing);
  S.editing = null;
  closeSheet();
  if (c) deleteCard(c);
});

function compressImage(file, max = 1600, q = 0.85) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.naturalWidth * s);
      cv.height = Math.round(img.naturalHeight * s);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      res(cv.toDataURL('image/jpeg', q));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('image')); };
    img.src = url;
  });
}

/* ---------------- neuro (뉴런 점화) ----------------
   누른 카드가 켜지고, 빛이 선을 타고 이웃 카드로 번진다.
   한 단계 건널 때마다 조금씩 약해지고, 한 번의 파동에서 카드는 한 번만 켜진다.
   ------------------------------------------------------ */
const pulseLayer = $('#pulse-layer');
const glowBlur = $('#glow feGaussianBlur');
const Neuro = {
  pulses: [],
  incoming: [],
  raf: 0,
  MAX_DEPTH: 6,
  DECAY: 0.8,
  SPEED: 0.75,         // px / ms (월드 좌표)
  reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
  rgb: '',

  color() {
    return (this.rgb = getComputedStyle(document.documentElement).getPropertyValue('--glow').trim() || '255,176,72');
  },

  fire(src, again) {
    this.color();
    const wave = new Map([[src.id, 1]]);
    this.light(src, 1, true);
    this.spread(src, 1, 0, wave);
    if (!again) navigator.vibrate?.(10);
  },

  spread(node, intensity, depth, wave) {
    if (depth >= this.MAX_DEPTH) return;
    const next = intensity * this.DECAY;
    if (next < 0.2) return;
    const now = performance.now();
    for (const nid of neighbors(node.id)) {
      if (wave.has(nid)) continue;
      const to = S.cards.get(nid);
      if (!to) continue;
      const d = Math.hypot(to.x - node.x, to.y - node.y);
      const dur = clamp(d / this.SPEED, 280, 1000);
      if (this.reduced) {
        setTimeout(() => this.arrive({ to, i: next, depth: depth + 1, wave }), 220);
        continue;
      }
      this.incoming.push({ from: node, to, t0: now + 110, dur, i: next, depth: depth + 1, wave, arrived: false });
    }
    if (!this.raf && this.incoming.length) this.raf = requestAnimationFrame(t => this.frame(t));
  },

  arrive(p) {
    if (p.wave.has(p.to.id) || !S.cards.has(p.to.id)) return;
    p.wave.set(p.to.id, p.i);
    this.light(p.to, p.i);
    this.spread(p.to, p.i, p.depth, p.wave);
  },

  light(c, i, source) {
    if (!c.el) return;
    const g = this.rgb;
    c.el.animate([
      {
        offset: source ? 0.1 : 0.18,
        borderColor: `rgba(${g},${(0.95 * i).toFixed(2)})`,
        boxShadow: `0 0 0 1px rgba(${g},${(0.85 * i).toFixed(2)}), 0 0 ${Math.round(14 + 30 * i)}px ${Math.round(2 + 8 * i)}px rgba(${g},${(0.5 * i).toFixed(2)})`,
      },
    ], { duration: source ? 1600 : 1300, easing: 'cubic-bezier(.2,.7,.3,1)' });
  },

  frame(now) {
    this.pulses.push(...this.incoming);
    this.incoming = [];
    const k = S.view.k;
    let h = '';
    this.pulses = this.pulses.filter(p => {
      const t = (now - p.t0) / p.dur;
      if (t < 0) return true;
      const a = p.from, b = p.to;
      if (!S.cards.has(a.id) || !S.cards.has(b.id)) return false;
      if (t >= 1 && !p.arrived) { p.arrived = true; this.arrive(p); }
      const fade = t < 1 ? 1 : 1 - (now - p.t0 - p.dur) / 520;
      if (fade <= 0) return false;
      const e = Math.min(1, t);
      const ease = e < .5 ? 2 * e * e : 1 - Math.pow(-2 * e + 2, 2) / 2;
      const hx = a.x + (b.x - a.x) * ease, hy = a.y + (b.y - a.y) * ease;
      const tail = Math.max(0, ease - 0.28);
      const tx = a.x + (b.x - a.x) * tail, ty = a.y + (b.y - a.y) * tail;
      const o = p.i * fade;
      h += `<line class="lit" x1="${a.x}" y1="${a.y}" x2="${hx}" y2="${hy}" style="opacity:${(o * 0.5).toFixed(3)}"/>`;
      if (t < 1) {
        h += `<g class="head" style="opacity:${o.toFixed(3)}"><line class="comet" x1="${tx}" y1="${ty}" x2="${hx}" y2="${hy}"/>`
          + `<circle class="spark" cx="${hx}" cy="${hy}" r="${(3.6 / k).toFixed(2)}"/></g>`;
      }
      return true;
    });
    pulseLayer.innerHTML = h;
    glowBlur.setAttribute('stdDeviation', (3 / k).toFixed(2));
    if (this.pulses.length || this.incoming.length) this.raf = requestAnimationFrame(t => this.frame(t));
    else { this.raf = 0; pulseLayer.innerHTML = ''; }
  },
};

/* ---------------- physics (옵시디언식 그래프) ----------------
   - 모든 카드는 같은 높이에 놓이고 절대 겹치지 않는다 (사각형 충돌을 위치로 바로 풀어줌)
   - 모든 카드는 서로 살짝 밀어낸다
   - 이어진 카드는 용수철로 당겨 조금 더 가깝게. 선 길이는 카드 크기에 맞춰 정해진다
   - x 좌표로 정렬해 가까운 쌍만 계산 (카드가 많아도 가볍게)
   - 끌면 다시 살아나고, 잠잠해지면 멈추고 자리를 한 번에 저장
   ------------------------------------------------------------ */
const Physics = {
  alpha: 0,
  target: 0,
  running: false,
  start: null,
  fitAfter: false,
  reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,

  GAP: 30,          // 카드 사이 최소 여백
  REPEL: 900,       // 서로 밀어내는 힘 (이어진 카드끼리는 약하게)
  REPEL_RANGE: 460,
  LINK_EXTRA: 70,   // 이어진 카드: 서로 닿는 거리 + 이만큼
  LINK_K: 0.06,
  GRAVITY: 0.006,
  DECAY: 0.6,

  nodes: [], order: [], pairs: [], linked: new Set(), sig: '',

  build() {
    const sig = S.cards.size + ':' + S.links.size;
    if (sig === this.sig && this.nodes.length === S.cards.size) return;
    this.sig = sig;
    this.nodes = [...S.cards.values()];
    const idx = new Map(this.nodes.map((c, i) => [c.id, i]));
    const n = this.nodes.length;
    this.pairs = [];
    this.linked = new Set();
    for (const l of S.links.values()) {
      const i = idx.get(l.a), j = idx.get(l.b);
      if (i === undefined || j === undefined) continue;
      this.pairs.push(i, j);
      this.linked.add(i < j ? i * n + j : j * n + i);
    }
    this.order = this.nodes.map((_, i) => i);
    for (const c of this.nodes) { c.vx ??= 0; c.vy ??= 0; c._w ||= 216; c._h ||= 80; }
  },

  reheat(a = 0.3, fit = false) {
    if (S.cards.size < 2) { if (fit) fitAll(); return; }
    this.alpha = Math.max(this.alpha, a);
    if (fit) this.fitAfter = true;
    if (!this.running) {
      this.running = true;
      this.start = new Map([...S.cards.values()].map(c => [c.id, { x: c.x, y: c.y }]));
      requestAnimationFrame(() => this.loop());
    }
  },

  grab(c) { c.pinned = true; this.target = 0.2; this.reheat(0.2); },
  release(c) { c.pinned = false; c.vx = c.vy = 0; this.target = 0; },

  loop() {
    if (!this.running) return;
    const steps = this.reduced ? 400 : 1;
    for (let i = 0; i < steps && this.running; i++) this.tick();
    for (const c of S.cards.values()) if (c.el) placeCard(c);
    drawEdges();
    cull();
    if (this.running) requestAnimationFrame(() => this.loop());
  },

  // x 순서로 정렬 (거의 정렬된 상태라 삽입 정렬이 빠름)
  sortX() {
    const o = this.order, N = this.nodes;
    for (let i = 1; i < o.length; i++) {
      const v = o[i], x = N[v].x;
      let j = i - 1;
      while (j >= 0 && N[o[j]].x > x) { o[j + 1] = o[j]; j--; }
      o[j + 1] = v;
    }
  },

  tick() {
    this.build();
    const N = this.nodes, n = N.length, o = this.order, alpha = this.alpha;
    if (n < 2) { this.settle(); return; }
    this.sortX();

    // 1) 서로 살짝 밀어내기 (가까운 쌍만)
    const R = this.REPEL_RANGE;
    for (let p = 0; p < n; p++) {
      const i = o[p], a = N[i];
      for (let q = p + 1; q < n; q++) {
        const j = o[q], b = N[j];
        const dx = b.x - a.x;
        if (dx > R) break;
        const dy = b.y - a.y;
        if (dy > R || dy < -R) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 > R * R) continue;
        const d = Math.sqrt(d2) || 0.01;
        const isLinked = this.linked.has(i < j ? i * n + j : j * n + i);
        const f = (isLinked ? 0.3 : 1) * this.REPEL * alpha / Math.max(d, 80) / d;
        const fx = dx * f, fy = dy * f;
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
      }
    }

    // 2) 이어진 카드: 카드 크기에 맞춘 길이의 용수철
    const P = this.pairs;
    for (let k = 0; k < P.length; k += 2) {
      const a = N[P[k]], b = N[P[k + 1]];
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
      // 이 방향으로 두 카드가 닿는 거리
      const ux = Math.abs(dx) / d, uy = Math.abs(dy) / d;
      const hw = (a._w + b._w) / 2 + this.GAP, hh = (a._h + b._h) / 2 + this.GAP;
      const touch = Math.min(ux > 1e-3 ? hw / ux : Infinity, uy > 1e-3 ? hh / uy : Infinity);
      const rest = touch + this.LINK_EXTRA;
      const f = (d - rest) / d * this.LINK_K * alpha * 6 * 0.5;
      a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
    }

    // 3) 중심으로 아주 약하게, 움직이기
    let cx = 0, cy = 0;
    for (const c of N) { cx += c.x; cy += c.y; }
    cx /= n; cy /= n;
    let moving = 0;
    for (const c of N) {
      c.vx = (c.vx + (cx - c.x) * this.GRAVITY * alpha) * this.DECAY;
      c.vy = (c.vy + (cy - c.y) * this.GRAVITY * alpha) * this.DECAY;
      if (c.pinned) { c.vx = c.vy = 0; continue; }
      c.x += clamp(c.vx, -40, 40);
      c.y += clamp(c.vy, -40, 40);
      moving = Math.max(moving, Math.abs(c.vx) + Math.abs(c.vy));
    }

    // 4) 겹침은 위치로 바로 풀기 — 어떤 카드도 다른 카드 위에 올라가지 않는다
    this.separate(2);

    this.alpha += (this.target - this.alpha) * 0.03;
    if (this.target === 0 && (this.alpha < 0.005 || (this.alpha < 0.06 && moving < 0.04))) this.settle();
  },

  // 겹친 쌍을 덜 움직이는 축으로 밀어낸다. 겹침이 남아 있으면 true
  separate(passes) {
    const N = this.nodes, n = N.length, o = this.order, G = this.GAP;
    let any = false;
    let maxW = 0;
    for (const c of N) if (c._w > maxW) maxW = c._w;
    for (let pass = 0; pass < passes; pass++) {
      this.sortX();
      let found = false;
      for (let p = 0; p < n; p++) {
        const a = N[o[p]];
        for (let q = p + 1; q < n; q++) {
          const b = N[o[q]];
          const dx = b.x - a.x;
          if (dx >= maxW + G) break;
          const ox = (a._w + b._w) / 2 + G - Math.abs(dx);
          if (ox <= 0) continue;
          const dy = b.y - a.y;
          const oy = (a._h + b._h) / 2 + G - Math.abs(dy);
          if (oy <= 0) continue;
          found = true;
          const wa = a.pinned ? 0 : b.pinned ? 1 : 0.5, wb = 1 - wa;
          if (ox < oy) {
            const s = dx === 0 ? (p % 2 ? 1 : -1) : Math.sign(dx);
            a.x -= s * ox * wa; b.x += s * ox * wb;
          } else {
            const s = dy === 0 ? (q % 2 ? 1 : -1) : Math.sign(dy);
            a.y -= s * oy * wa; b.y += s * oy * wb;
          }
        }
      }
      if (!found) break;
      any = true;
    }
    return any;
  },

  // 애니메이션 없이 겹침만 바로 정리 (앱을 열 때, 다른 기기에서 받아올 때)
  relax() {
    if (S.cards.size < 2 || this.running) return;
    this.build();
    const before = new Map(this.nodes.map(c => [c, c.x * 1e6 + c.y]));
    let changed = false;
    for (let k = 0; k < 150 && this.separate(1); k++) changed = true;
    if (!changed) return;
    const moved = this.nodes.filter(c => before.get(c) !== c.x * 1e6 + c.y);
    for (const c of moved) if (c.el) placeCard(c);
    drawEdges();
    if (moved.length) saveCards(moved);
  },

  settle() {
    this.build();
    for (let k = 0; k < 80 && this.separate(1); k++);   // 남은 겹침을 끝까지 정리
    this.running = false;
    this.alpha = 0;
    for (const c of S.cards.values()) { if (c.el) placeCard(c); }
    drawEdges();
    const moved = [];
    for (const c of S.cards.values()) {
      const p = this.start?.get(c.id);
      c.vx = c.vy = 0;
      if (!p || Math.abs(p.x - c.x) > 1 || Math.abs(p.y - c.y) > 1) moved.push(c);
    }
    this.start = null;
    if (moved.length) saveCards(moved);
    if (this.fitAfter) { this.fitAfter = false; fitAll(); }
  },
};

function tidy() { Physics.reheat(1, true); }

/* ---------------- menu ---------------- */
const menu = $('#menu');
const menuBtn = $('#menu-btn');
function closeMenu() { menu.hidden = true; menuBtn.setAttribute('aria-expanded', 'false'); }
menuBtn.addEventListener('click', e => {
  e.stopPropagation();
  menu.hidden = !menu.hidden;
  menuBtn.setAttribute('aria-expanded', String(!menu.hidden));
});
document.addEventListener('click', e => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });

menu.addEventListener('click', async e => {
  const cmd = e.target.closest('button')?.dataset.cmd;
  if (!cmd) return;
  closeMenu();
  if (cmd === 'fit') fitAll();
  if (cmd === 'tidy') tidy();
  if (cmd === 'copy') copyAll();
  if (cmd === 'export') exportJSON();
  if (cmd === 'import') $('#import-file').click();
  if (cmd === 'lock') Sync.lock();
});

async function copyAll() {
  const cards = [...S.cards.values()].sort((a, b) => a.created - b.created);
  if (!cards.length) return toast('아직 생각이 없습니다');
  const lines = cards.map(c => '· ' + (c.text || '(사진)').replace(/\n+/g, ' '));
  const ls = [...S.links.values()].map(l => {
    const a = S.cards.get(l.a), b = S.cards.get(l.b);
    return a && b ? `${excerpt(a, 40)}  —  ${excerpt(b, 40)}` : null;
  }).filter(Boolean);
  const text = lines.join('\n') + (ls.length ? '\n\n연결\n' + ls.join('\n') : '');
  try { await navigator.clipboard.writeText(text); toast('복사했습니다'); }
  catch { toast('복사하지 못했습니다'); }
}

function exportJSON() {
  const data = {
    app: 'mind', version: 1, exported: new Date().toISOString(),
    cards: [...S.cards.values()].map(serialize),
    links: [...S.links.values()],
  };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `mind-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('#import-file').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.cards)) throw new Error('format');
    let n = 0;
    for (const raw of data.cards) {
      if (!raw?.id || typeof raw.x !== 'number' || typeof raw.y !== 'number') continue;
      const c = { id: String(raw.id), text: String(raw.text || ''), image: typeof raw.image === 'string' && raw.image.startsWith('data:image/') ? raw.image : null,
        x: raw.x, y: raw.y, created: raw.created || Date.now(), updated: raw.updated || Date.now() };
      const old = S.cards.get(c.id);
      if (old) { if (old.imagePath && old.image !== c.image) { Sync.trashFile(old.imagePath); old.imagePath = null; } Object.assign(old, c); renderCard(old); saveCard(old); }
      else { S.cards.set(c.id, c); renderCard(c); saveCard(c); }
      n++;
    }
    for (const l of data.links || []) {
      if (!S.cards.has(l?.a) || !S.cards.has(l?.b) || l.a === l.b) continue;
      const id = linkId(l.a, l.b);
      const [a, b] = l.a < l.b ? [l.a, l.b] : [l.b, l.a];
      const link = { id, a, b, created: l.created || Date.now() };
      S.links.set(id, link); saveLink(link);
    }
    drawEdges(); updateEmpty(); Physics.reheat(1, true);
    toast(`생각 ${n}개를 가져왔습니다`);
  } catch { toast('가져올 수 없는 파일입니다'); }
});

/* ---------------- misc ---------------- */
$('#add').addEventListener('click', () => { S.pendingPos = null; openSheet(null); });

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!sheet.hidden) { commitSheet(); closeSheet(); }
    else if (S.linkFrom) endLinkMode();
    else closeMenu();
  }
  const typing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName);
  if (!typing && sheet.hidden && e.key === 'n' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); openSheet(null); }
  if (!typing && sheet.hidden && e.key === '/') { e.preventDefault(); $('#q').focus(); }
});

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

/* ---------------- boot ---------------- */
(async function boot() {
  try {
    await Sync.init();
    const [cards, links, view] = await Promise.all([DB.all('cards'), DB.all('links'), DB.get('meta', 'view')]);
    cards.forEach(c => S.cards.set(c.id, c));
    links.forEach(l => S.links.set(l.id, l));
    S.cards.forEach(renderCard);
    if (view && Number.isFinite(view.k)) { S.view = view; applyView(); }
    else fitAll(true);
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  } catch (e) {
    console.error(e);
    fitAll(true);
    toast('이 브라우저에서는 저장할 수 없습니다');
  }
  Physics.relax();
  drawEdges();
  updateEmpty();
  scheduleCull();
  Sync.start().catch(e => { console.warn(e); setSyncState('offline'); });
})();
