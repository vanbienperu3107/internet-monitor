/**
 * bridgerules.js — Rules > Bridge Rules
 *
 * Command rules (block / allow) of bridge-mcp. Edits change only the draft in the DB;
 * "Reload" applies it to the running bridge without a restart. Talks to
 * /api/v1/bridgerules/*, which the server forwards to bridge-rules-admin on CT104.
 */

'use strict';

const BridgeRulesView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/bridgerules/';
  const KIND = { blacklist: 'Deny', whitelist: 'Allow' };
  let _d = null;        // {mode, rules, diff}
  let _status = null;
  let _editing = null;  // rule id being edited, null = adding
  let _busy = false;
  let _versions = [];
  let _cases = [];
  let _results = null;   // id -> {got, ok, why} of the last test run, null = the draft changed since
  let _caseEditing = null;
  let _denied = [];
  let _open = null;      // {command, picks: [fragment]} behind the "add" button
  let _kind = 'blacklist';  // rule list on screen (Deny / Allow)
  let _tab = 'blacklist';   // tab on screen: a rule kind, 'tests' or 'history'

  const PAGE = 10;
  const _page = { rules: 0, versions: 0, cases: 0, denied: 0 };

  // At most PAGE rows on screen; the pager appears only when there are more.
  function paged(key, rows) {
    const pages = Math.max(1, Math.ceil(rows.length / PAGE));
    const p = _page[key] = Math.min(_page[key], pages - 1);
    const box = el(`br-pager-${key}`);
    box.hidden = pages < 2;
    box.innerHTML = `<button type="button" class="btn btn-sm btn-outline" data-page="${p - 1}" ${p ? '' : 'disabled'}>Trước</button>
      <span class="small">${p * PAGE + 1}–${Math.min(rows.length, (p + 1) * PAGE)} trong ${rows.length}</span>
      <button type="button" class="btn btn-sm btn-outline" data-page="${p + 1}" ${p < pages - 1 ? '' : 'disabled'}>Sau</button>`;
    return rows.slice(p * PAGE, (p + 1) * PAGE);
  }

  const when = iso => new Date(iso).toLocaleString('vi-VN', { hour12: false });

  function post(path, body, timeout = 20000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    return fetch(API + path, {
      method: 'POST', cache: 'no-store', signal: ctrl.signal,
      headers: { 'X-Internet-Monitor': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(async res => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
      return data;
    }).catch(err => { throw err.name === 'AbortError' ? new Error('hết thời gian chờ') : err; })
      .finally(() => clearTimeout(timer));
  }
  const get = path => DataSource.fetchJSON(API + path, { timeout: 15000 });

  /* ── Status ───────────────────────────────────────────────── */
  function renderStatus() {
    const s = _status;
    const parts = [`<strong>${escapeHTML(s.bridge_version)}</strong>`,
      `đang áp dụng ${s.active.blacklist} rule chặn, ${s.active.whitelist} rule cho phép, mode ${escapeHTML(s.mode)}`];
    if (s.last_version) parts.push(`lần áp dụng gần nhất: #${s.last_version.id} lúc ${escapeHTML(when(s.last_version.applied_at))}`);
    let html = parts.join(' · ');
    if (!s.live_reload) html += '<br><span class="warn-text">Bridge đang chạy bản thiếu bản vá Reload. Sửa rule vẫn lưu được nhưng chưa áp dụng được.</span>';
    if (s.live_reload && !s.exceptions) html += '<br><span class="warn-text">Bridge đang chạy bản chưa hỗ trợ ngoại lệ: rule Allow chưa có tác dụng ở mode permissive.</span>';
    if (s.drift) html += '<br><span class="warn-text">File cấu hình bridge đã bị sửa ngoài tab này. Bấm "Lấy lại từ bridge" để nhận thay đổi đó, hoặc Reload để ghi đè.</span>';
    el('br-status').innerHTML = html;
    const warn = !s.live_reload || !s.exceptions || s.drift;
    el('br-n-bridge').textContent = warn ? '!' : '';
    el('br-n-bridge').className = warn ? 'br-badge' : '';
    el('br-n-bridge').title = warn ? 'Có cảnh báo' : '';
  }

  /* ── Pending changes ──────────────────────────────────────── */
  function renderDiff() {
    const d = _d.diff;
    const line = (sign, cls, kind, p) => `<div class="br-line ${cls}"><span>${sign} ${KIND[kind]}</span><code>${escapeHTML(p)}</code></div>`;
    let html = d.mode ? `<div class="br-line"><span>Mode</span><code>${escapeHTML(d.mode.from)} → ${escapeHTML(d.mode.to)}</code></div>` : '';
    for (const k of Object.keys(KIND)) {
      html += d[k].added.map(p => line('+', 'br-add', k, p)).join('') + d[k].removed.map(p => line('−', 'br-del', k, p)).join('');
    }
    el('br-diff').innerHTML = html || '<p class="small muted">Không có thay đổi chờ áp dụng.</p>';
    const n = (d.mode ? 1 : 0) + Object.keys(KIND).reduce((t, k) => t + d[k].added.length + d[k].removed.length, 0);
    el('br-n-pending').textContent = n || '';
    el('br-n-pending').className = n ? 'br-badge' : '';
    el('br-discard').hidden = !d.changed && !_status?.drift;
    el('br-reload').disabled = _busy || !_status?.live_reload;
    if (!d.loosens.length) hideCode();
  }

  function hideCode() {
    el('br-code-row').hidden = true;
    el('br-code').value = '';
  }

  /* ── Rules ────────────────────────────────────────────────── */
  // Text in the pattern or note, or a command the pattern matches (JS regex: a search aid, not a verdict).
  function matcher(raw) {
    const q = raw.trim().toLowerCase();
    if (!q) return () => 'text';
    return r => {
      if (`${r.pattern}\n${r.note}`.toLowerCase().includes(q)) return 'text';
      try {
        const ci = r.pattern.startsWith('(?i)');
        return new RegExp(ci ? r.pattern.slice(4) : r.pattern, ci ? 'i' : '').test(raw.trim()) ? 'command' : '';
      } catch (_) {
        return '';
      }
    };
  }

  function mark(text, raw) {
    const q = raw.trim(), at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
    return at < 0 ? escapeHTML(text)
      : `${escapeHTML(text.slice(0, at))}<mark>${escapeHTML(text.slice(at, at + q.length))}</mark>${escapeHTML(text.slice(at + q.length))}`;
  }

  function renderRules() {
    const raw = el('br-filter').value, state = el('br-state-filter').value, hit = matcher(raw);
    const found = _d.rules.map(r => ({ r, how: hit(r) })).filter(x => x.how && (!state || x.r.enabled === (state === 'on')));
    const filtering = Boolean(raw.trim() || state);
    for (const k of Object.keys(KIND)) {
      const n = found.filter(x => x.r.kind === k).length, all = _d.rules.filter(r => r.kind === k).length;
      el(`br-n-${k}`).textContent = filtering ? `${n}/${all}` : all;
    }
    const rows = found.filter(x => x.r.kind === _kind), other = found.length - rows.length;
    const note = el('br-search-note');
    note.hidden = !filtering || !other;
    note.textContent = `Tab ${_kind === 'blacklist' ? 'Allow' : 'Deny'} cũng có ${other} rule khớp.`;
    el('br-tbody').innerHTML = rows.length ? paged('rules', rows).map(({ r, how }) => `
      <tr class="${r.enabled ? '' : 'br-off'}">
        <td><label class="toggle" title="Bật/tắt rule"><input type="checkbox" data-act="toggle" data-id="${r.id}" aria-label="Bật/tắt rule ${escapeHTML(r.pattern)}" ${r.enabled ? 'checked' : ''} /><span class="toggle-slider"></span></label></td>
        <td class="mono br-pattern">${mark(r.pattern, raw)}${how === 'command' ? '<span class="br-match">khớp lệnh đang tìm</span>' : ''}</td>
        <td>${mark(r.note, raw)}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="edit" data-id="${r.id}">Sửa</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-id="${r.id}">Xóa</button>
        </td>
      </tr>`).join('') : `<tr><td colspan="4" class="empty-state">${filtering ? 'Không có rule khớp trong tab này' : 'Chưa có rule nào'}</td></tr>`;
    if (!rows.length) el('br-pager-rules').hidden = true;
    el('br-mode').value = _d.mode;
  }

  const TABS = ['blacklist', 'whitelist', 'open', 'tests', 'pending', 'history', 'bridge'];

  function selectTab(tab, focus) {
    _tab = tab;
    if (KIND[tab]) {
      if (_kind !== tab) _page.rules = 0;
      _kind = tab;
      renderRules();
      el('br-panel-rules').setAttribute('aria-labelledby', `br-tab-${tab}`);
    } else {
      el('br-form-card').hidden = true;
    }
    for (const t of TABS) {
      const b = el(`br-tab-${t}`);
      b.setAttribute('aria-selected', String(t === tab));
      b.tabIndex = t === tab ? 0 : -1;
    }
    el('br-panel-rules').hidden = !KIND[tab];
    for (const t of TABS.slice(2)) el(`br-panel-${t}`).hidden = t !== tab;
    if (tab === 'open') loadDenied();
    if (focus) el(`br-tab-${tab}`).focus();
  }

  function openForm(id) {
    const r = id ? _d.rules.find(x => x.id === id) : null;
    _editing = r ? r.id : null;
    const f = el('br-form');
    f.reset();
    el('br-form-title').textContent = r ? 'Sửa rule' : 'Thêm rule';
    f.kind.value = _kind;  // a new rule goes to the tab on screen
    if (r) { f.kind.value = r.kind; f.pattern.value = r.pattern; f.note.value = r.note; }
    el('br-form-card').hidden = false;
    f.pattern.focus();
  }

  async function act(fn, done, fail) {
    try {
      await fn();
      if (done) Toast.success('Đã lưu', done);
    } catch (err) {
      Toast.error(fail || 'Không lưu được', err.message);
      if (fail === undefined) await load();  // puts switches back to the stored value
      return false;
    }
    await load();
    return true;
  }

  async function save(e) {
    e.preventDefault();
    const f = el('br-form');
    const cur = _editing ? _d.rules.find(x => x.id === _editing) : null;
    const body = { kind: f.kind.value, pattern: f.pattern.value, note: f.note.value.trim(), enabled: cur ? cur.enabled : true };
    if (_editing) body.id = _editing;
    if (await act(() => post('rules/save', body, 50000), 'Bấm Reload ở tab Chờ áp dụng', 'Rule không hợp lệ')) {
      el('br-form-card').hidden = true;
      selectTab(body.kind);  // show where the rule went
    }
  }

  /* ── Try a command ────────────────────────────────────────── */
  function verdict(title, r) {
    const m = [...r.matches.blacklist, ...r.matches.whitelist];
    return `<div class="br-verdict"><strong>${title}: <span class="${r.allowed ? 'br-ok' : 'br-no'}">${r.allowed ? 'ĐƯỢC CHẠY' : 'BỊ CHẶN'}</span></strong>
      <span class="small">${escapeHTML(r.reason)}</span>${m.map(p => `<code>${escapeHTML(p)}</code>`).join('')}</div>`;
  }

  async function tryCommand(e) {
    e.preventDefault();
    try {
      const r = await post('test', { command: el('br-command').value });
      el('br-test-result').innerHTML = verdict('Đang áp dụng', r.active) + (_d?.diff.changed ? verdict('Sau khi Reload', r.draft) : '');
    } catch (err) {
      el('br-test-result').innerHTML = `<p class="small warn-text">${escapeHTML(err.message)}</p>`;
    }
  }

  /* ── Open a command ───────────────────────────────────────── */
  async function loadDenied() {
    try {
      _denied = (await get('open/denied')).commands || [];
    } catch (_) {
      _denied = [];
    }
    renderDenied();
  }

  function renderDenied() {
    el('br-denied').innerHTML = _denied.length ? paged('denied', _denied).map(d => `
      <tr><td class="small">${escapeHTML(when(d.at))}<br><span class="muted">${escapeHTML(d.host)}</span></td>
        <td class="mono br-pattern">${escapeHTML(d.command.slice(0, 200))}${d.command.length > 200 ? '…' : ''}</td><td>${escapeHTML(d.why)}</td>
        <td><button type="button" class="btn btn-sm btn-outline" data-open="${_denied.indexOf(d)}">Mở</button></td></tr>`).join('')
      : '<tr><td colspan="4" class="empty-state">Chưa có lệnh nào bị chặn</td></tr>';
    if (!_denied.length) el('br-pager-denied').hidden = true;
  }

  const unsupported = '<p class="small warn-text">Bridge đang chạy chưa hỗ trợ ngoại lệ nên chưa thêm được. Cần bản build có bản vá allow-exceptions.</p>';
  const technical = c => `<details class="small"><summary>Cấu hình sẽ thêm</summary><code>${escapeHTML(c.pattern)}</code></details>`;
  const HINT = { exact: 'An toàn nhất.', flex: '{num} là số, {name} là một từ, {path} là đường dẫn.', word: 'Rộng nhất: mở với mọi tham số.' };
  const addButton = '<button type="button" class="btn btn-primary btn-sm" id="br-open-add">Thêm vào Chờ áp dụng</button>';

  function showAnalysis(r) {
    const box = el('br-open-result');
    _open = null;
    if (r.allowed) {
      box.innerHTML = '<p class="br-ok"><strong>Lệnh này đã chạy được, không cần mở gì.</strong></p>';
      return;
    }
    if (!r.hits.length || r.hits.some(h => !h.choices.length)) {
      box.innerHTML = '<p class="warn-text">Lệnh bị chặn nhưng không tách được đoạn hẹp để mở. Hãy bấm Nhờ AI, hoặc rút ngắn lệnh.</p>';
      return;
    }
    _open = { command: r.command, hits: r.hits };
    box.innerHTML = `<p><strong class="br-no">Bị chặn vì ${r.hits.length} chỗ.</strong> Chọn mức mở cho từng chỗ:</p>` + r.hits.map((h, i) => `
      <fieldset class="br-hit"><legend><code>${escapeHTML(h.word)}</code></legend>
        <p class="small">${escapeHTML(h.why)}.</p>
        ${h.choices.map((c, j) => `<label class="br-choice"><input type="radio" name="br-hit-${i}" value="${j}" ${j ? '' : 'checked'} />
          <span><strong>${escapeHTML(c.label)}</strong> <span class="small muted">${HINT[c.kind]}</span><code>${escapeHTML(c.fragment)}</code>${technical(c)}</span></label>`).join('')}
      </fieldset>`).join('') + (r.supported ? addButton : unsupported);
  }

  const RISK = { low: ['Rủi ro thấp', 'br-ok'], medium: ['Rủi ro vừa', 'warn-text'], high: ['Rủi ro cao', 'br-no'] };

  function showSuggestion(r) {
    const need = r.proposals.filter(p => !p.already);
    _open = { proposals: r.proposals };
    el('br-open-result').innerHTML = `<p><strong class="${RISK[r.risk][1]}">${RISK[r.risk][0]}.</strong> ${escapeHTML(r.summary)}</p>`
      + (r.proposals.length ? r.proposals.map((p, i) => `<label class="br-choice"><input type="checkbox" value="${i}" ${p.already ? 'disabled' : 'checked'} />
          <span><code>${escapeHTML(p.fragment)}</code><span class="small">${escapeHTML(p.why)}</span>${p.already ? '<span class="small br-ok">Đã chạy được, không cần mở.</span>' : technical(p)}</span></label>`).join('')
        : '<p class="warn-text">Không có đoạn nào cần mở theo mô tả này. Nếu lệnh vẫn bị chặn, hãy dán nguyên lệnh đó vào.</p>')
      + (need.length ? '<p class="small muted">AI có thể sai. Đọc kỹ từng đoạn trước khi thêm.</p>' + (r.supported ? addButton : unsupported) : '');
  }

  async function openAsk(path, body, show, button, busy) {
    const b = el(button), text = b.textContent;
    for (const x of ['br-open-check', 'br-open-ai']) el(x).disabled = true;
    b.textContent = busy;
    try {
      show(await post(path, body, 90000));
    } catch (err) {
      _open = null;
      el('br-open-result').innerHTML = `<p class="warn-text">${escapeHTML(err.message)}</p>`;
    } finally {
      for (const x of ['br-open-check', 'br-open-ai']) el(x).disabled = false;
      b.textContent = text;
    }
  }
  const analyze = () => openAsk('open/analyze', { command: el('br-open-text').value }, showAnalysis, 'br-open-check', 'Đang tìm…');

  async function openAdd() {
    const box = el('br-open-result');
    let body;
    if (_open.hits) {
      body = { command: _open.command, fragments: _open.hits.map((h, i) => h.choices[Number(box.querySelector(`[name="br-hit-${i}"]:checked`).value)].fragment) };
    } else {
      body = { fragments: [...box.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)')].map(x => _open.proposals[Number(x.value)].fragment) };
      if (!body.fragments.length) return Toast.error('Chưa chọn', 'Chọn ít nhất một đoạn cần mở');
    }
    const b = el('br-open-add');
    b.disabled = true;
    b.textContent = 'Đang kiểm tra…';
    try {
      const r = await post('open/add', body, 95000);
      box.innerHTML = '';
      el('br-open-text').value = '';
      _open = null;
      Toast.success(`Đã thêm ${r.added} ngoại lệ`, 'Bấm Reload để áp dụng, mã sẽ gửi qua Telegram');
      await load();
      selectTab('pending');
    } catch (err) {
      Toast.error('Chưa thêm được', err.message);
      b.disabled = false;
      b.textContent = 'Thêm vào Chờ áp dụng';
    }
  }

  /* ── Test cases ───────────────────────────────────────────── */
  const EXPECT = { deny: 'Bị chặn', allow: 'Được chạy', error: 'Lỗi' };

  function clearResults() {
    _results = null;
    el('br-check-result').innerHTML = '';
  }

  function renderCases() {
    const rows = [..._cases];
    if (_results) rows.sort((a, b) => (_results[a.id]?.ok === false ? 0 : 1) - (_results[b.id]?.ok === false ? 0 : 1));  // failures first
    const got = c => {
      const g = _results?.[c.id];
      if (!g) return '<span class="muted">chưa chạy</span>';
      return `<span class="${g.ok ? 'br-ok' : 'br-no'}" title="${escapeHTML(g.why || '')}">${g.ok ? 'Đạt' : 'Không đạt: ' + EXPECT[g.got].toLowerCase()}</span>`;
    };
    el('br-cases').innerHTML = rows.length ? paged('cases', rows).map(c => `
      <tr><td class="mono br-pattern">${escapeHTML(c.command)}</td><td>${EXPECT[c.expect]}</td><td>${got(c)}</td><td>${escapeHTML(c.note)}</td>
        <td class="ora-actions"><button type="button" class="btn btn-sm btn-outline" data-case="edit" data-id="${c.id}">Sửa</button>
        <button type="button" class="btn btn-sm btn-danger" data-case="delete" data-id="${c.id}">Xóa</button></td></tr>`).join('')
      : '<tr><td colspan="5" class="empty-state">Chưa có lệnh test</td></tr>';
    if (!rows.length) el('br-pager-cases').hidden = true;
    const bad = _results ? _cases.filter(c => _results[c.id]?.ok === false).length : 0;
    el('br-n-tests').textContent = bad ? `${bad} lỗi` : _cases.length;
    el('br-n-tests').className = bad ? 'br-no' : '';
  }

  function openCase(c) {
    const f = el('br-case-form');
    _caseEditing = c?.id || null;
    f.reset();
    if (c) { f.command.value = c.command; f.expect.value = c.expect; f.note.value = c.note; }
    f.hidden = false;
    f.command.focus();
  }

  async function saveCase(e) {
    e.preventDefault();
    const f = el('br-case-form');
    const body = { command: f.command.value, expect: f.expect.value, note: f.note.value.trim() };
    if (_caseEditing) body.id = _caseEditing;
    if (await act(() => post('cases/save', body), 'Đã lưu lệnh test', 'Không lưu được')) { f.hidden = true; clearResults(); renderCases(); }
  }

  async function runCheck() {
    const b = el('br-check');
    b.disabled = true;
    b.textContent = 'Đang chạy…';
    try {
      const r = await post('check', {}, 95000);
      _results = Object.fromEntries(r.cases.map(c => [c.id, c]));
      _page.cases = 0;
      const im = r.impact;
      let html = r.failed ? `<strong class="br-no">${r.failed}/${r.cases.length} test không đạt. Reload sẽ không áp dụng.</strong>`
        : `<strong class="br-ok">Đạt cả ${r.cases.length} test.</strong>`;
      if (im.checked) {
        html += im.blocked ? `<div class="warn-text mt-4">Rule mới sẽ chặn ${im.blocked}/${im.checked} lệnh đã chạy thành công gần đây:</div>`
            + im.examples.slice(0, PAGE).map(x => `<div class="br-line"><code>${escapeHTML(x.command)}</code></div>`).join('')
          : `<div>Không chặn lệnh nào trong ${im.checked} lệnh đã chạy thành công gần đây.</div>`;
      }
      el('br-check-result').innerHTML = html;
      renderCases();
      return r;
    } catch (err) {
      Toast.error('Không chạy được test', err.message);
      return null;
    } finally {
      b.disabled = false;
      b.textContent = 'Chạy bộ test';
    }
  }

  /* ── Reload ───────────────────────────────────────────────── */
  async function requestCode() {
    try {
      await post('code', {}, 30000);
      el('br-code-row').hidden = false;
      el('br-code').value = '';
      el('br-code').focus();
      Toast.info('Đã gửi mã', 'Xem mã trong Telegram, hiệu lực 5 phút');
    } catch (err) {
      Toast.error('Không gửi được mã', err.message);
    }
  }

  async function reload() {
    if (_busy) return;
    _busy = true;
    const b = el('br-reload');
    b.disabled = true;
    b.textContent = 'Đang kiểm tra…';
    const stop = () => { _busy = false; b.disabled = false; b.textContent = 'Reload'; };
    const waiting = !el('br-code-row').hidden;  // already checked before the code was sent
    if (!waiting) {
      const r = await runCheck();
      if (!r) return stop();
      if (r.failed) {
        Toast.error('Chưa áp dụng', `${r.failed} test không đạt, xem tab Bộ test`);
        selectTab('tests');
        el('br-main').scrollIntoView({ behavior: 'smooth', block: 'start' });
        return stop();
      }
      if (r.impact.blocked && !confirm(`Rule mới sẽ chặn ${r.impact.blocked} lệnh từng chạy thành công trong 14 ngày qua, ví dụ:\n\n${r.impact.examples.slice(0, 5).map(x => x.command.slice(0, 120)).join('\n')}\n\nVẫn áp dụng?`)) return stop();
    }
    if (_d.diff.loosens.length && !waiting) { await requestCode(); return stop(); }
    b.textContent = 'Đang áp dụng…';
    try {
      const r = await post('reload', { note: el('br-note').value.trim(), code: el('br-code').value.trim() }, 95000);
      hideCode();
      el('br-note').value = '';
      el('br-test-result').innerHTML = '';
      Toast.success(`Đã áp dụng phiên bản #${r.version}`, `${r.blacklist} rule chặn. ${r.verified}.`);
    } catch (err) {
      Toast.error('Chưa áp dụng', err.message);
    } finally {
      _busy = false;
      b.textContent = 'Reload';
      load();
    }
  }

  /* ── History ──────────────────────────────────────────────── */
  function renderVersions() {
    const vs = _versions;
    el('br-n-history').textContent = vs.length;
    const n = (c, s) => (c.blacklist?.[s]?.length || 0) + (c.whitelist?.[s]?.length || 0);
    el('br-versions').innerHTML = vs.length ? paged('versions', vs).map(v => `
      <tr><td>#${v.id}</td><td class="small">${escapeHTML(when(v.applied_at))}</td><td>${escapeHTML(v.note)}</td>
        <td class="small">+${n(v.change, 'added')} / −${n(v.change, 'removed')} · ${v.blacklist} deny · ${escapeHTML(v.mode)}</td>
        <td>${v !== vs[0] ? `<button type="button" class="btn btn-sm btn-outline" data-restore="${v.id}">Lấy lại bản này</button>` : '<span class="small muted">mới nhất</span>'}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty-state">Chưa có phiên bản</td></tr>';
  }

  async function load() {
    try {
      const [s, d, v, c] = await Promise.all([get('status'), get('rules'), get('versions'), get('cases')]);
      if (_d && JSON.stringify(_d.diff) !== JSON.stringify(d.diff)) clearResults();
      _status = s; _d = d; _versions = v.versions || []; _cases = c.cases || [];
      renderStatus(); renderRules(); renderDiff(); renderVersions(); renderCases();
    } catch (err) {
      el('br-status').textContent = 'Không đọc được: ' + err.message;
    }
  }

  /* ── Menu group "Rules" ───────────────────────────────────── */
  function openMenu(open, remember) {
    el('nav-rules').setAttribute('aria-expanded', String(open));
    el('nav-rules-sub').hidden = !open;
    if (remember) try { localStorage.setItem('im-nav-rules', open ? '1' : '0'); } catch (_) { /* private mode */ }
  }

  function initMenu() {
    let saved = '1';
    try { saved = localStorage.getItem('im-nav-rules') || '1'; } catch (_) { /* private mode */ }
    openMenu(saved === '1' || location.hash === '#bridgerules');
    el('nav-group-rules').hidden = false;
    el('nav-rules').addEventListener('click', () => openMenu(el('nav-rules').getAttribute('aria-expanded') !== 'true', true));
  }

  async function init() {
    if (DataSource.mode() !== 'live') return;
    try {
      await get('status');  // configured on this host?
    } catch (_) {
      return;  // nav item stays hidden
    }
    initMenu();
    if (location.hash === '#rules') navigateTo('bridgerules');  // address of the previous layout
    el('br-refresh').addEventListener('click', load);
    el('br-filter').addEventListener('input', () => { _page.rules = 0; renderRules(); });
    el('br-state-filter').addEventListener('change', () => { _page.rules = 0; renderRules(); });
    document.querySelectorAll('#section-bridgerules .br-tab[data-kind]').forEach(t => {
      t.addEventListener('click', () => selectTab(t.dataset.kind));
      t.addEventListener('keydown', e => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (step) selectTab(TABS[(TABS.indexOf(_tab) + step + TABS.length) % TABS.length], true);
      });
    });
    el('br-add').addEventListener('click', () => openForm(null));
    el('br-cancel').addEventListener('click', () => { el('br-form-card').hidden = true; });
    el('br-form').addEventListener('submit', save);
    el('br-test-form').addEventListener('submit', tryCommand);
    el('br-open-form').addEventListener('submit', e => { e.preventDefault(); analyze(); });
    el('br-open-ai').addEventListener('click', () => {
      if (el('br-open-form').reportValidity()) openAsk('open/suggest', { text: el('br-open-text').value }, showSuggestion, 'br-open-ai', 'AI đang xem…');
    });
    el('br-open-result').addEventListener('click', e => { if (e.target.id === 'br-open-add') openAdd(); });
    el('br-denied').addEventListener('click', e => {
      const b = e.target.closest('button[data-open]');
      if (!b) return;
      el('br-open-text').value = _denied[Number(b.dataset.open)].command;
      el('br-main').scrollIntoView({ behavior: 'smooth', block: 'start' });
      analyze();
    });
    el('br-check').addEventListener('click', runCheck);
    el('br-case-add').addEventListener('click', () => openCase({ command: el('br-command').value, expect: 'deny', note: '' }));
    el('br-case-cancel').addEventListener('click', () => { el('br-case-form').hidden = true; });
    el('br-case-form').addEventListener('submit', saveCase);
    el('br-cases').addEventListener('click', e => {
      const b = e.target.closest('button[data-case]');
      if (!b) return;
      const c = _cases.find(x => x.id === Number(b.dataset.id));
      if (b.dataset.case === 'edit') openCase(c);
      else if (confirm(`Xóa lệnh test này?\n${c.command}`)) act(() => post('cases/delete', { id: c.id }), 'Đã xóa lệnh test');
    });
    for (const [key, draw] of [['rules', renderRules], ['versions', renderVersions], ['cases', renderCases], ['denied', renderDenied]]) {
      el(`br-pager-${key}`).addEventListener('click', e => {
        const b = e.target.closest('button[data-page]');
        if (b) { _page[key] = Number(b.dataset.page); draw(); }
      });
    }
    el('br-reload').addEventListener('click', reload);
    el('br-resend').addEventListener('click', requestCode);
    el('br-discard').addEventListener('click', () => {
      if (confirm('Bỏ mọi thay đổi chưa áp dụng và lấy lại đúng rule bridge đang chạy?')) act(() => post('import'), 'Đã lấy lại từ bridge');
    });
    el('br-mode').addEventListener('change', e => act(() => post('mode', { mode: e.target.value }), 'Bấm Reload ở tab Chờ áp dụng'));
    el('br-tbody').addEventListener('change', e => {
      const t = e.target.closest('[data-act="toggle"]');
      if (t) act(() => post('rules/toggle', { id: Number(t.dataset.id), enabled: t.checked }), 'Bấm Reload ở tab Chờ áp dụng');
    });
    el('br-tbody').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const id = Number(b.dataset.id);
      if (b.dataset.act === 'edit') openForm(id);
      else if (confirm(`Xóa rule này?\n${_d.rules.find(r => r.id === id)?.pattern}`)) act(() => post('rules/delete', { id }), 'Bấm Reload ở tab Chờ áp dụng');
    });
    el('br-versions').addEventListener('click', e => {
      const b = e.target.closest('button[data-restore]');
      if (b && confirm(`Đưa rule về phiên bản #${b.dataset.restore}? Vẫn cần bấm Reload để áp dụng.`)) act(() => post('versions/restore', { id: Number(b.dataset.restore) }), 'Bấm Reload ở tab Chờ áp dụng');
    });
    if (State.currentSection === 'bridgerules') load();
  }

  return { init, show: () => { openMenu(true); load(); } };
})();
