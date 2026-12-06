'use strict';

/* =========================================================
   Supabase 동기화
   - 로컬(IndexedDB)이 화면의 기준, Supabase가 기기 간 원본
   - 바뀐 것은 대기열에 쌓았다가 한꺼번에 올림 (오프라인이어도 안전)
   - 앱으로 돌아올 때마다 원격에서 새로 받아옴
   ========================================================= */

const CFG = window.MIND_CONFIG || {};

const Sync = {
  client: null,
  user: null,
  enabled: false,
  q: null,
  timer: null,
  retry: null,
  busy: false,
  again: false,

  async init() {
    if (!CFG.url || !CFG.key || !CFG.email) return;   // 로컬 모드
    if (!window.supabase) { toast('동기화를 불러오지 못했습니다'); return; }
    this.client = window.supabase.createClient(CFG.url, CFG.key, {
      auth: { persistSession: true, autoRefreshToken: true },
    });
    let { data: { session } } = await this.client.auth.getSession();
    if (!session) session = await showGate(this.client);
    this.user = session.user;
    this.enabled = true;

    const q = await DB.get('meta', 'queue').catch(() => null);
    this.q = {};
    for (const k of ['cards', 'links', 'delCards', 'delLinks', 'delFiles']) this.q[k] = new Set(q?.[k] || []);

    this.client.auth.onAuthStateChange(ev => { if (ev === 'SIGNED_OUT') location.reload(); });
    $('[data-cmd="lock"]').hidden = false;
  },

  // 로컬 데이터를 화면에 올린 뒤 호출
  async start() {
    if (!this.enabled) return;
    const key = 'migrated:' + this.user.id;
    if (!(await DB.get('meta', key).catch(() => false))) {
      S.cards.forEach(c => this.q.cards.add(c.id));
      S.links.forEach(l => this.q.links.add(l.id));
      await this.saveQ();
      await DB.put('meta', true, key);
    }
    await this.flush();
    await this.pull();
    addEventListener('online', () => this.flush());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.flush().then(() => this.pull());
    });
  },

  saveQ() {
    const o = {};
    for (const k in this.q) o[k] = [...this.q[k]];
    return DB.put('meta', o, 'queue').catch(() => {});
  },

  dirty(kind, id) {
    if (!this.enabled) return;
    this.q[kind].add(id);
    this.q[kind === 'cards' ? 'delCards' : 'delLinks'].delete(id);
    this.saveQ();
    this.schedule();
  },

  dirtyMany(kind, ids) {
    if (!this.enabled || !ids.length) return;
    for (const id of ids) { this.q[kind].add(id); this.q[kind === 'cards' ? 'delCards' : 'delLinks'].delete(id); }
    this.saveQ();
    this.schedule();
  },

  removed(kind, id) {
    if (!this.enabled) return;
    this.q[kind].delete(id);
    this.q[kind === 'cards' ? 'delCards' : 'delLinks'].add(id);
    this.saveQ();
    this.schedule();
  },

  trashFile(path) {
    if (!this.enabled || !path) return;
    this.q.delFiles.add(path);
    this.saveQ();
    this.schedule();
  },

  pending() {
    return this.enabled && Object.values(this.q).some(s => s.size);
  },

  schedule() {
    setSyncState('pending');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 800);
  },

  async flush() {
    if (!this.enabled) return;
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    clearTimeout(this.retry);
    const sb = this.client;
    try {
      // 1. 새 사진 올리기
      for (const id of this.q.cards) {
        const c = S.cards.get(id);
        if (!c || !c.image || c.imagePath) continue;
        const blob = await (await fetch(c.image)).blob();
        const path = `${this.user.id}/${c.id}-${Date.now()}.jpg`;
        const { error } = await sb.storage.from('photos').upload(path, blob, { contentType: 'image/jpeg' });
        if (error) throw error;
        c.imagePath = path;
        await DB.put('cards', serialize(c));
      }

      // 2. 카드 올리기
      const cardIds = [...this.q.cards];
      const rows = cardIds.map(id => S.cards.get(id)).filter(Boolean).map(c => ({
        id: c.id,
        text: c.text || '',
        image_path: c.image ? c.imagePath : null,
        x: c.x, y: c.y,
        created_at: new Date(c.created).toISOString(),
        updated_at: new Date(c.updated).toISOString(),
      }));
      if (rows.length) {
        const { error } = await sb.from('cards').upsert(rows);
        if (error) throw error;
      }
      cardIds.forEach(id => this.q.cards.delete(id));

      // 3. 선 올리기 / 지우기
      const linkIds = [...this.q.links];
      const lrows = linkIds.map(id => S.links.get(id))
        .filter(l => l && S.cards.has(l.a) && S.cards.has(l.b))
        .map(l => ({ id: l.id, a: l.a, b: l.b, created_at: new Date(l.created).toISOString() }));
      if (lrows.length) {
        const { error } = await sb.from('links').upsert(lrows);
        if (error) throw error;
      }
      linkIds.forEach(id => this.q.links.delete(id));

      if (this.q.delLinks.size) {
        const ids = [...this.q.delLinks];
        const { error } = await sb.from('links').delete().in('id', ids);
        if (error) throw error;
        ids.forEach(id => this.q.delLinks.delete(id));
      }

      // 4. 카드 지우기 (이어진 선은 DB에서 함께 지워짐)
      if (this.q.delCards.size) {
        const ids = [...this.q.delCards];
        const { error } = await sb.from('cards').delete().in('id', ids);
        if (error) throw error;
        ids.forEach(id => this.q.delCards.delete(id));
      }

      // 5. 쓰지 않는 사진 지우기
      if (this.q.delFiles.size) {
        const paths = [...this.q.delFiles];
        const { error } = await sb.storage.from('photos').remove(paths);
        if (error) throw error;
        paths.forEach(p => this.q.delFiles.delete(p));
      }
      setSyncState(this.pending() ? 'pending' : 'ok');
    } catch (e) {
      console.warn('sync', e);
      setSyncState('offline');
      this.retry = setTimeout(() => this.flush(), 15000);
    } finally {
      await this.saveQ();
      this.busy = false;
      if (this.again) { this.again = false; this.flush(); }
    }
  },

  async pull() {
    if (!this.enabled) return;
    const sb = this.client;
    const [rc, rl] = await Promise.all([
      sb.from('cards').select('id,text,image_path,x,y,created_at,updated_at'),
      sb.from('links').select('id,a,b,created_at'),
    ]);
    if (rc.error || rl.error) { setSyncState('offline'); return; }

    const dragging = g?.type === 'card' ? g.card.id : null;
    const seen = new Set();
    const needImage = [];

    for (const r of rc.data) {
      seen.add(r.id);
      if (this.q.cards.has(r.id) || this.q.delCards.has(r.id) || r.id === dragging) continue;
      if (Physics.running && S.cards.has(r.id) && S.cards.get(r.id).text === (r.text || '') && S.cards.get(r.id).imagePath === r.image_path) continue;
      const next = {
        id: r.id, text: r.text || '', imagePath: r.image_path, x: r.x, y: r.y,
        created: Date.parse(r.created_at), updated: Date.parse(r.updated_at),
      };
      let c = S.cards.get(r.id);
      if (c && c.updated === next.updated && c.imagePath === next.imagePath && c.x === next.x && c.y === next.y && c.text === next.text) continue;
      const image = c && c.imagePath === next.imagePath ? c.image : null;
      if (!c) { c = { ...next }; S.cards.set(c.id, c); } else Object.assign(c, next);
      c.image = image;
      if (c.imagePath && !c.image) needImage.push(c);
      renderCard(c);
      DB.put('cards', serialize(c)).catch(() => {});
    }
    // 다른 기기에서 지운 카드
    for (const c of [...S.cards.values()]) {
      if (!seen.has(c.id) && !this.q.cards.has(c.id)) {
        S.cards.delete(c.id); removeCardEl(c); DB.del('cards', c.id).catch(() => {});
      }
    }

    const lseen = new Set();
    for (const r of rl.data) {
      lseen.add(r.id);
      if (this.q.delLinks.has(r.id) || S.links.has(r.id)) continue;
      const l = { id: r.id, a: r.a, b: r.b, created: Date.parse(r.created_at) };
      S.links.set(l.id, l);
      DB.put('links', l).catch(() => {});
    }
    for (const l of [...S.links.values()]) {
      if (!lseen.has(l.id) && !this.q.links.has(l.id)) { S.links.delete(l.id); DB.del('links', l.id).catch(() => {}); }
    }

    S.cards.forEach(applyQuery);
    markLinkTargets();
    drawEdges();
    updateEmpty();
    Physics.relax();
    scheduleCull();
    if (!this.pending()) setSyncState('ok');

    for (const c of needImage) {
      const { data, error } = await sb.storage.from('photos').download(c.imagePath);
      if (error || !S.cards.has(c.id)) continue;
      c.image = await blobToDataURL(data);
      renderCard(c);
      DB.put('cards', serialize(c)).catch(() => {});
    }
  },

  async lock() {
    if (!this.enabled) return;
    await this.flush();
    if (this.pending() && !navigator.onLine) { toast('아직 올리지 못한 생각이 있습니다'); return; }
    await DB.close();
    await new Promise(res => { const r = indexedDB.deleteDatabase('mind'); r.onsuccess = r.onerror = r.onblocked = res; });
    await this.client.auth.signOut();
    location.reload();
  },
};

function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

function setSyncState(s) {
  const m = document.querySelector('.mark');
  if (m) m.dataset.sync = s;
}

/* 비밀번호 화면 */
function showGate(client) {
  const gate = $('#gate');
  const form = $('form', gate);
  const pw = $('#pw');
  const err = $('.err', gate);
  $('#gate-user').value = CFG.email || '';
  gate.hidden = false;
  setTimeout(() => pw.focus(), 50);
  return new Promise(resolve => {
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (!pw.value) return;
      err.textContent = '';
      form.classList.add('busy');
      const { data, error } = await client.auth.signInWithPassword({ email: CFG.email, password: pw.value });
      form.classList.remove('busy');
      if (error) {
        err.textContent = navigator.onLine ? '비밀번호가 맞지 않습니다' : '인터넷에 연결되어 있지 않습니다';
        pw.select();
        form.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }], { duration: 240 });
        return;
      }
      pw.value = '';
      gate.classList.add('leaving');
      setTimeout(() => { gate.hidden = true; gate.classList.remove('leaving'); }, 400);
      resolve(data.session);
    });
  });
}
