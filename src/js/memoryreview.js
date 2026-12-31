/**
 * memoryreview.js — Duyệt ghi chú
 *
 * The user decides about the notes that a model took out of his conversations. Talks to
 * /api/v1/memory-review/*, which the server forwards to the Context Gateway. Everything in a
 * note is untrusted text: it is only ever inserted escaped.
 */

'use strict';

const MemoryReviewView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/memory-review/';
  const MASK = /\[REDACTED:([A-Z0-9_]{1,32})\]/g;
  const MARKS = /^(?:\[(?:unconfirmed, may change an earlier note|verbatim quote[^\]]{0,60})\] )+/;
  const CATEGORIES = { decision: 'Quyết định', constraint: 'Quy tắc', objective: 'Mục tiêu', blocker: 'Vướng mắc', next_step: 'Việc tiếp theo',
    progress: 'Tiến độ', file: 'File', error: 'Lỗi', fact: 'Thông tin' };
  const REASONS = {
    failed: 'Không qua bước kiểm tra: lời ghi có thể sai so với hội thoại',
    consent: 'Không rõ anh có đồng ý điều này không',
    withheld: 'Lượt này không gửi cho model vì nghi có dữ liệu cá nhân',
    masked: 'Có chỗ bị che vì nghi là mật khẩu',
    lost: 'Anh có nói điều quan trọng nhưng model không ghi lại được',
    conflict: 'Có vẻ trái với ghi chú cũ',
    later: 'Lời nói sau của anh, có thể thay ghi chú cũ',
    either: 'Có thể thay ghi chú cũ, không rõ câu nào nói sau',
    done: 'Có thể đã giải quyết xong ghi chú cũ',
  };
  const EMPTY = { needed: 'Không có ghi chú nào cần anh duyệt.', passed: 'Chưa có ghi chú nào.', approved: 'Anh chưa duyệt ghi chú nào.', rejected: 'Anh chưa bỏ ghi chú nào.' };

  let _state = 'needed';
  let _items = [];
  let _next = null;
  let _load = 0;       // number of the latest request: a slow older answer must not replace a newer one

  /* ── Pure parts (unit tested) ─────────────────────────────── */
  const masked = text => text.search(MASK) >= 0;
  // these only say that something is missing, so there is nothing to approve as it stands
  const needsText = n => n.reasons.includes('withheld') || n.reasons.includes('lost') || n.text.startsWith('[words not kept]');
  const hidden = n => ['failed', 'consent', 'withheld'].some(r => n.reasons.includes(r));       // the Gateway sends these to no agent
  const startText = n => (needsText(n) ? '' : n.text.replace(MARKS, ''));
  const showText = text => escapeHTML(text).replace(MASK, '<mark class="mr-mask" title="Bị che vì nghi là bí mật">đã che</mark>');

  /** What is sent for "approve". Text and category only if he changed them. */
  function decision(n, form) {
    const text = form.text.trim();
    const d = { task_id: n.task_id, memory_id: n.memory_id, action: 'approve' };
    if (text !== startText(n)) d.text = text;
    if (form.category !== n.category) d.category = form.category;
    if (form.pin) d.pin = true;
    if (form.replaces.length) d.replaces = form.replaces;
    if (masked(text)) d.masked_ok = true;   // the button says so
    return d;
  }

  function who(n) {
    if (n.reasons.includes('withheld')) return '';
    if (n.kind === 'reflection') return 'Model tự kết luận';
    return n.said_by.includes('user') ? (n.said_by.length > 1 ? 'Từ lời anh và trợ lý' : 'Từ lời anh') : 'Từ lời trợ lý, không phải anh';
  }

  function card(n) {
    const id = escapeHTML(n.memory_id);
    const open = _state !== 'rejected';
    const turns = n.source_seqs.length ? ` · lượt ${n.source_seqs.slice(0, 8).join(', ')}` : '';
    const about = n.about.map(o => `<li><span class="mr-kind">${escapeHTML(CATEGORIES[o.category] || o.category)}</span> ${showText(o.text)}`
      + (open && o.status === 'active' ? `<label class="mr-check"><input type="checkbox" data-replaces="${escapeHTML(o.memory_id)}" /> Bỏ ghi chú cũ này khi duyệt</label>` : ' <span class="small">(không còn dùng)</span>')
      + '</li>').join('');
    return `<article class="card mr-note" data-id="${id}">
      <p class="mr-meta">${escapeHTML([who(n), n.objective].filter(Boolean).join(' · '))}${turns}${n.pinned ? ' · đã ghim' : ''}</p>
      ${_state === 'needed' ? n.reasons.map(r => `<p class="mr-why">${escapeHTML(REASONS[r] || r)}</p>`).join('') + `<p class="mr-meta">${hidden(n) ? 'Agent chưa thấy ghi chú này' : 'Agent đang thấy ghi chú này'}</p>` : ''}
      ${needsText(n) ? '' : `<p class="mr-text">${showText(startText(n))}</p>`}
      ${about ? `<div class="mr-about">Ghi chú cũ liên quan<ul>${about}</ul></div>` : ''}
      ${open ? `<div class="mr-edit" ${needsText(n) ? '' : 'hidden'}>
        <label>Nội dung <textarea class="ora-textarea ora-textarea-sm" maxlength="2000" data-f="text" placeholder="Viết điều cần nhớ">${escapeHTML(startText(n))}</textarea></label>
        <label>Loại <select class="input-sm" data-f="category">${Object.entries(CATEGORIES).map(([k, v]) => `<option value="${k}"${k === n.category ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      <div class="mr-actions">
        <button type="button" class="btn btn-sm btn-primary" data-act="approve">${label(n, startText(n))}</button>
        ${needsText(n) ? '' : '<button type="button" class="btn btn-sm btn-outline" data-act="edit">Sửa</button>'}
        <button type="button" class="btn btn-sm btn-outline" data-act="reject">Bỏ</button>
        <label class="mr-check"><input type="checkbox" data-f="pin"${n.pinned ? ' checked' : ''} /> Ghim</label>
      </div>` : ''}
    </article>`;
  }

  function label(n, text) {
    if (_state === 'approved') return 'Lưu';
    return masked(text) ? 'Duyệt, giữ phần che' : 'Duyệt';
  }

  /* ── HTTP ─────────────────────────────────────────────────── */
  async function post(body) {
    const res = await fetch(API + 'decide', {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(20000),
      headers: { 'X-Internet-Monitor': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function counts(c) {
    document.querySelectorAll('#mr-tabs [data-state]').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.state === _state));
      b.querySelector('span').textContent = c[b.dataset.state];
    });
    el('mr-badge').textContent = c.needed;
    el('mr-badge').dataset.count = c.needed;
  }

  function render() {
    el('mr-list').innerHTML = _items.map(card).join('') || `<p class="card empty-state">${EMPTY[_state]}</p>`;
    el('mr-more').hidden = !_next;
  }

  async function load(more = false) {
    const mine = ++_load;
    try {
      const r = await DataSource.fetchJSON(`${API}notes?state=${_state}${more && _next ? '&before=' + _next : ''}`, { timeout: 20000 });
      if (mine !== _load) return;
      _items = more ? _items.concat(r.items) : r.items;
      _next = r.next_before;
      counts(r.counts);
      render();
    } catch (err) {
      if (mine === _load) el('mr-list').innerHTML = `<p class="card empty-state">Không tải được: ${escapeHTML(err.message)}</p>`;
    }
  }

  async function act(button) {
    const box = button.closest('.mr-note');
    const n = _items.find(x => x.memory_id === box.dataset.id);
    const f = name => box.querySelector(`[data-f="${name}"]`);
    if (button.dataset.act === 'edit') {
      box.querySelector('.mr-edit').hidden = false;
      return f('text').focus();
    }
    const approve = button.dataset.act === 'approve';
    if (approve && !f('text').value.trim()) return Toast.error('Chưa có nội dung', 'Hãy viết điều cần nhớ, hoặc bấm Bỏ.');
    const body = approve
      ? decision(n, { text: f('text').value, category: f('category').value, pin: f('pin').checked, replaces: [...box.querySelectorAll('[data-replaces]:checked')].map(x => x.dataset.replaces) })
      : { task_id: n.task_id, memory_id: n.memory_id, action: 'reject' };
    box.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try {
      await post(body);
      Toast.success(approve ? 'Đã duyệt' : 'Đã bỏ', '');
      await load();
    } catch (err) {
      box.querySelectorAll('button').forEach(b => { b.disabled = false; });      // what he typed stays
      Toast.error('Chưa lưu được', err.message);
    }
  }

  function show() { load(); }

  async function init() {
    if (DataSource.mode() !== 'live') return;
    try {
      counts((await DataSource.fetchJSON(API + 'notes?state=needed', { timeout: 20000 })).counts);  // configured on this host?
    } catch (_) {
      return;  // nav item stays hidden
    }
    el('nav-memoryreview').hidden = false;
    el('mr-tabs').addEventListener('click', e => {
      const b = e.target.closest('[data-state]');
      if (b) { _state = b.dataset.state; load(); }
    });
    el('mr-refresh').addEventListener('click', () => load());
    el('mr-more').addEventListener('click', () => load(true));
    el('mr-list').addEventListener('click', e => { const b = e.target.closest('button[data-act]'); if (b) act(b); });
    el('mr-list').addEventListener('input', e => {
      if (e.target.dataset.f !== 'text') return;
      const box = e.target.closest('.mr-note');
      box.querySelector('[data-act="approve"]').textContent = label(null, e.target.value);
    });
    if (State.currentSection === 'memoryreview') load();
  }

  return { init, show, decision, card, needsText, showText };
})();
