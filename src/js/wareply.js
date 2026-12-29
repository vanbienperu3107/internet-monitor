/**
 * wareply.js — Tự trả lời (WhatsApp auto reply) section
 *
 * Master switch plus the people / groups the bot may answer. Talks to
 * /api/v1/wareply/*, which the server forwards to the wa-autoreply-admin agent on
 * CT104. n8n reads that list, so a change takes effect on its next poll (5 s).
 */

'use strict';

const WaReplyView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/wareply/';
  const STYLES = { than: 'Thân mật (a – em/chú)', lichsu: 'Lịch sự (em – anh/chị)', trungtinh: 'Trung tính (mình – bạn)' };
  const MODES = { question: 'Chỉ khi hỏi', all: 'Mọi tin' };  // people only; groups always need a tag
  const KINDS = { person: { tbody: 'war-person-tbody', results: 'war-person-results', input: 'war-person-q', style: 'lichsu', empty: 'Chưa có ai' },
                  group: { tbody: 'war-group-tbody', results: 'war-group-results', input: 'war-group-q', style: 'trungtinh', empty: 'Chưa có nhóm nào' } };
  let _s = null;

  function post(path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    return fetch(API + path, {
      method: 'POST', cache: 'no-store', signal: ctrl.signal,
      headers: { 'X-Internet-Monitor': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(async res => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }).catch(err => { throw err.name === 'AbortError' ? new Error('hết thời gian chờ') : err; })
      .finally(() => clearTimeout(timer));
  }

  const toggle = (on, attrs, label) => `<label class="toggle" title="${escapeHTML(label)}"><input type="checkbox" ${attrs} aria-label="${escapeHTML(label)}" ${on ? 'checked' : ''} /><span class="toggle-slider"></span></label>`;
  const options = (map, cur) => Object.entries(map).map(([v, t]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${t}</option>`).join('');
  const phone = id => id.split('@')[0];

  function render() {
    el('war-master').checked = _s.enabled;
    const on = _s.chats.filter(c => c.enabled).length;
    const age = _s.last_feed_age;
    const alive = age !== null && age <= 30;
    el('war-status').innerHTML = (_s.enabled ? `<strong>Đang bật</strong> · ${on} chat được tự trả lời` : '<strong>Đang tắt</strong> · bot không trả lời chat nào')
      + (alive ? ` · n8n vừa đọc danh sách ${age} giây trước` : ' · <span class="warn-text">n8n không đọc danh sách, bot đang không chạy</span>');
    for (const [kind, k] of Object.entries(KINDS)) {
      const rows = _s.chats.filter(c => c.kind === kind);
      el(k.tbody).innerHTML = rows.length ? rows.map(c => {
        const id = escapeHTML(c.id), name = escapeHTML(c.name);
        return `<tr>
          <td>${toggle(c.enabled, `data-act="toggle" data-id="${id}"`, `Tự trả lời ${c.name}`)}</td>
          <td>${name}</td>
          ${kind === 'person' ? `<td class="mono small">${escapeHTML(phone(c.id))}</td>` : ''}
          ${kind === 'person' ? `<td><select class="input-sm war-mode" data-act="mode" data-id="${id}" aria-label="Trả lời khi ${name}">${options(MODES, c.mode)}</select></td>` : ''}
          <td><select class="input-sm" data-act="style" data-id="${id}" aria-label="Giọng trả lời ${name}">${options(STYLES, c.style)}</select></td>
          <td class="ora-actions"><button type="button" class="btn btn-sm btn-danger" data-act="delete" data-id="${id}">Xóa</button></td>
        </tr>`;
      }).join('') : `<tr><td colspan="6" class="empty-state">${k.empty}</td></tr>`;
    }
  }

  async function change(path, body, done) {
    try {
      _s = await post(path, body);
      if (done) Toast.success('Đã lưu', done);
    } catch (err) {
      Toast.error('Không lưu được', err.message);
    }
    if (_s) render();  // on error this puts the switch back to the stored value
  }

  // Empty box = whole phone book / all groups, most recent chats first; typing narrows it.
  const _seq = { person: 0, group: 0 };
  async function search(kind) {
    const k = KINDS[kind], box = el(k.results), seq = ++_seq[kind];
    box.hidden = false;
    if (!box.innerHTML) box.innerHTML = '<div class="war-item muted">Đang tìm…</div>';
    try {
      const r = (await post('search', { kind, q: el(k.input).value.trim() })).results;
      if (seq !== _seq[kind]) return;  // a newer search is on its way
      box.innerHTML = r.length ? r.map(x => `<div class="war-item"><span>${escapeHTML(x.name)}${kind === 'person' ? `<small>${escapeHTML(phone(x.id))}${x.saved ? '' : ' · chưa lưu danh bạ'}</small>` : ''}</span>`
        + (x.added ? '<span class="small muted">Đã thêm</span>' : `<button type="button" class="btn btn-sm btn-primary" data-act="add" data-id="${escapeHTML(x.id)}" aria-label="Thêm ${escapeHTML(x.name)}">Thêm</button>`) + '</div>').join('')
        : '<div class="war-item muted">Không tìm thấy</div>';
    } catch (err) {
      if (seq === _seq[kind]) box.innerHTML = `<div class="war-item warn-text">Không tìm được: ${escapeHTML(err.message)}</div>`;
    }
  }

  async function refresh() {
    try {
      _s = await DataSource.fetchJSON(API + 'status', { timeout: 15000 });
      render();
    } catch (err) {
      el('war-status').textContent = 'Không đọc được danh sách: ' + err.message;
    }
  }

  async function init() {
    if (DataSource.mode() !== 'live') return;
    try {
      await DataSource.fetchJSON(API + 'status', { timeout: 15000 });  // configured on this host?
    } catch (_) {
      return;  // nav item stays hidden
    }
    el('nav-wareply').hidden = false;
    el('war-refresh').addEventListener('click', refresh);
    el('war-master').addEventListener('change', e => change('master', { enabled: e.target.checked }, e.target.checked ? 'Đã bật tự trả lời' : 'Đã tắt tự trả lời'));
    for (const [kind, k] of Object.entries(KINDS)) {
      let timer;
      el(k.input).addEventListener('focus', () => { if (el(k.results).hidden) search(kind); });
      el(k.input).addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => search(kind), 250); });
      el(k.input).addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.value = ''; el(k.results).hidden = true; } });
      document.addEventListener('click', e => {  // composedPath: the clicked button may already be re-rendered
        if (!e.composedPath().includes(el(k.results).parentElement)) el(k.results).hidden = true;
      });
      el(k.results).addEventListener('click', async e => {
        const b = e.target.closest('button[data-act="add"]');
        if (!b) return;
        b.disabled = true;
        await change('chats/add', { id: b.dataset.id, enabled: false, style: k.style }, 'Đã thêm, gạt công tắc để bật');
        search(kind);
      });
      el(k.tbody).addEventListener('change', e => {
        const d = e.target.dataset;
        if (d.act === 'toggle') change('chats/save', { id: d.id, enabled: e.target.checked });
        else if (d.act === 'style') change('chats/save', { id: d.id, style: e.target.value }, 'Đã đổi giọng');
        else if (d.act === 'mode') change('chats/save', { id: d.id, mode: e.target.value }, e.target.value === 'all' ? 'Bot sẽ trả lời mọi tin' : 'Bot chỉ trả lời khi được hỏi');
      });
      el(k.tbody).addEventListener('click', e => {
        const b = e.target.closest('button[data-act="delete"]');
        const c = b && _s.chats.find(x => x.id === b.dataset.id);
        if (c && confirm(`Xóa "${c.name}" khỏi danh sách?`)) change('chats/delete', { id: c.id }, `Đã xóa ${c.name}`);
      });
    }
    if (State.currentSection === 'wareply') refresh();
  }

  return { init, show: refresh };
})();
