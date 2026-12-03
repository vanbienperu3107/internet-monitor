/**
 * oraclemcp.js — Oracle MCP section
 *
 * View / add / edit / delete the Oracle MCP connections and TNS aliases, reload
 * the MCP, and run read-only SQL through it. Talks to /api/v1/oraclemcp/*, which
 * the server forwards to the oracle-mcp-admin agent on CT104.
 *
 * Passwords are never part of the list data: a password is fetched only when
 * its eye button is clicked, shown for REVEAL_MS, then removed from the page.
 */

'use strict';

const OracleMcpView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/oraclemcp/';
  const REVEAL_MS = 30000;
  const MASK = '••••••••';
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';

  let _conns = [];
  let _tns = [];
  let _editing = null;      // connection name being edited, null = adding
  let _editingTns = null;   // alias being edited, null = adding
  let _tnsMode = 'builder';
  let _nameAuto = false;  // name follows the db_user rule until the user types their own
  let _loaded = false;
  const _hideTimers = {};

  /* ── HTTP ─────────────────────────────────────────────────── */
  function post(path, body, timeout = 20000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    return fetch(API + path, {
      method: 'POST', cache: 'no-store', signal: ctrl.signal,
      headers: { 'X-Internet-Monitor': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(async res => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }).catch(err => { throw err.name === 'AbortError' ? new Error('request timed out') : err; })
      .finally(() => clearTimeout(timer));
  }
  const get = path => DataSource.fetchJSON(API + path, { timeout: 15000 });

  /* ── Status / reload ──────────────────────────────────────── */
  function fmtTime(epoch) {
    return epoch ? new Date(epoch * 1000).toLocaleString() : 'unknown';
  }

  async function refreshStatus() {
    try {
      const s = await get('status');
      el('ora-status').innerHTML = `<strong>oracle-db-mcp:</strong> ${escapeHTML(s.active_state)} (${escapeHTML(s.sub_state)})`
        + ` · MCP port ${s.port_open ? 'open' : '<span class="warn-text">closed</span>'}`
        + ` · ${s.connections} connection(s) · ${s.tns_aliases} TNS alias(es) · started ${escapeHTML(fmtTime(s.started_at))}`;
      el('ora-pending').hidden = !s.pending_reload;
      const w = s.warnings || [];
      el('ora-warnings').hidden = !w.length;
      el('ora-warnings').textContent = w.length ? 'Warnings: ' + w.join(' · ') : '';
    } catch (err) {
      el('ora-status').textContent = 'Oracle MCP admin unavailable: ' + err.message;
    }
  }

  async function reload() {
    if (!confirm('Restart oracle-db-mcp now?\nAI queries running right now will fail; the MCP is back in a few seconds.')) return;
    const b = el('ora-reload');
    b.disabled = true;
    el('ora-status').textContent = 'Reloading oracle-db-mcp…';
    try {
      const r = await post('reload', {}, 50000);
      Toast.success('Oracle MCP', `Reloaded · ${r.verified_keys} password(s) verified in the running process`);
      if ((r.warnings || []).length) Toast.warning('Oracle MCP warnings', r.warnings.join(' · '));
    } catch (err) {
      Toast.error('Reload failed', err.message);
    } finally {
      b.disabled = false;
      refreshAll();
    }
  }

  /* ── Connections ──────────────────────────────────────────── */
  function eyeButton(name) {
    return `<button type="button" class="eye-btn" data-act="reveal" data-name="${escapeHTML(name)}" aria-label="Show password of ${escapeHTML(name)}" title="Show password">${EYE}</button>`;
  }

  function pwCell(c) {
    if (!c.password_set) return '<span class="warn-text">not set</span>';
    return `<span class="ora-pw"><span class="mono" data-pw-for="${escapeHTML(c.name)}">${MASK}</span>${eyeButton(c.name)}</span>`;
  }

  function renderConns() {
    el('ora-conn-tbody').innerHTML = _conns.length ? _conns.map(c => `
      <tr>
        <td><button type="button" class="link" data-act="view" data-name="${escapeHTML(c.name)}"><strong>${escapeHTML(c.name)}</strong></button></td>
        <td class="mono">${escapeHTML(c.alias)}${c.alias_exists ? '' : ' <span class="warn-text">(missing)</span>'}</td>
        <td class="mono">${escapeHTML(c.username) || '<span class="warn-text">none</span>'}</td>
        <td>${pwCell(c)}</td>
        <td>${escapeHTML(c.mode)}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="test" data-name="${escapeHTML(c.name)}">Test</button>
          <button type="button" class="btn btn-sm btn-outline" data-act="edit" data-name="${escapeHTML(c.name)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-name="${escapeHTML(c.name)}">Delete</button>
        </td>
      </tr>`).join('') : '<tr><td colspan="6" class="empty-state">No connections</td></tr>';
    const opts = _conns.map(c => `<option value="${escapeHTML(c.name)}">${escapeHTML(c.name)} (${escapeHTML(c.username)}@${escapeHTML(c.alias)})</option>`).join('');
    const sel = el('ora-sql-conn');
    const keep = sel.value;
    sel.innerHTML = opts;
    if (_conns.some(c => c.name === keep)) sel.value = keep;
  }

  function hidePassword(name) {
    clearTimeout(_hideTimers[name]);
    delete _hideTimers[name];
    document.querySelectorAll(`#section-oraclemcp [data-pw-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = MASK; });
    document.querySelectorAll(`#section-oraclemcp button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
      b.innerHTML = EYE; b.classList.remove('on'); b.title = 'Show password';
    });
  }

  async function togglePassword(name) {
    if (_hideTimers[name]) return hidePassword(name);
    try {
      const r = await post('connections/reveal', { name });
      document.querySelectorAll(`#section-oraclemcp [data-pw-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = r.password; });
      document.querySelectorAll(`#section-oraclemcp button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
        b.innerHTML = EYE_OFF; b.classList.add('on'); b.title = 'Hide password';
      });
      _hideTimers[name] = setTimeout(() => hidePassword(name), REVEAL_MS);
    } catch (err) {
      Toast.error('Cannot show password', err.message);
    }
  }

  function showDetail(name) {
    const c = _conns.find(x => x.name === name);
    if (!c) return;
    const t = _tns.find(a => a.alias === c.alias);
    const addrs = t ? t.address_groups.map((g, i) => `${i ? 'failover' : 'primary'}: ${g.map(a => `${a.host}:${a.port}`).join(', ')}`).join(' | ') : 'alias missing';
    const row = (k, v) => `<div class="info-row"><span class="info-key">${k}</span><span class="info-val">${v}</span></div>`;
    el('ora-conn-detail-title').textContent = `Connection: ${c.name}`;
    el('ora-conn-detail-body').innerHTML = [
      row('Name (connection)', `<span class="mono">${escapeHTML(c.name)}</span>`),
      row('TNS alias', `<span class="mono">${escapeHTML(c.alias)}</span>`),
      row('Service', escapeHTML(t ? (t.service_name || t.sid || '') : '')),
      row('Addresses', `<span class="mono">${escapeHTML(addrs)}</span>`),
      row('Oracle user', `<span class="mono">${escapeHTML(c.username)}</span>`),
      row('Password', pwCell(c)),
      row('Password variable', `<span class="mono">${escapeHTML(c.password_env)}</span>`),
      row('Mode', escapeHTML(c.mode)),
      row('Use from AI', `<span class="mono">oracle__execute_query { "connection": "${escapeHTML(c.name)}", "sql": "SELECT …" }</span>`),
    ].join('');
    el('ora-conn-test-out').hidden = true;
    el('ora-conn-detail').hidden = false;
    el('ora-conn-detail').dataset.name = c.name;
  }

  async function testConn(name) {
    Toast.info('Oracle MCP', `Testing ${name}… (uses the running MCP; reload first if you just changed it)`);
    try {
      const r = await post('connections/test', { name }, 75000);
      if (r.ok) Toast.success(`Test ${name}`, 'Connection OK');
      else Toast.error(`Test ${name}`, 'Connection failed');
      showDetail(name);
      el('ora-conn-test-out').textContent = r.text;
      el('ora-conn-test-out').hidden = false;
    } catch (err) {
      Toast.error(`Test ${name} failed`, err.message);
    }
  }

  function openConnForm(name) {
    const c = name ? _conns.find(x => x.name === name) : null;
    _editing = c ? c.name : null;
    const f = el('ora-conn-form');
    f.reset();
    el('ora-conn-alias').innerHTML = _tns.map(a => `<option value="${escapeHTML(a.alias)}">${escapeHTML(a.alias)} — ${escapeHTML(a.service_name || a.sid || '')}</option>`).join('');
    el('ora-conn-form-title').textContent = c ? `Edit connection: ${c.name}` : 'Add connection';
    f.name.value = c ? c.name : '';
    f.username.value = c ? c.username : '';
    if (c) f.alias.value = c.alias;
    f.password.required = !c;
    el('ora-pw-hint').textContent = c ? 'Leave empty to keep the current password.' : 'Required for a new connection.';
    _nameAuto = !c;  // new: generate the name; edit: keep it, but offer the rule's name
    updateNameSuggestion();
    setInputEye('ora-conn-password', false);
    el('ora-conn-form-card').hidden = false;
    f.name.focus();
  }

  /** Rule: <db>_<user>, db = TNS service name (or SID / alias), lowercase, [a-z][a-z0-9_]{0,39}. */
  function suggestName() {
    const f = el('ora-conn-form');
    const a = _tns.find(x => x.alias === f.alias.value);
    const db = (a && (a.service_name || a.sid)) || f.alias.value || '';
    const user = f.username.value.trim();
    if (!db || !user) return '';
    return `${db}_${user}`.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_')
      .replace(/^[^a-z]+/, '').slice(0, 40).replace(/_+$/, '');
  }

  function updateNameSuggestion(fill = true) {
    const f = el('ora-conn-form');
    const s = suggestName();
    if (_nameAuto && fill) f.name.value = s;
    const differs = !!s && s !== f.name.value;
    el('ora-name-hint').textContent = _nameAuto
      ? 'Auto: TNS service + Oracle user (db_user). Type here to use your own name.'
      : (differs ? 'Custom name. The rule would give:' : 'Used by the AI as connection. Rule: db_user.');
    const btn = el('ora-name-suggest');
    btn.hidden = !differs;
    btn.textContent = `Use ${s}`;
  }

  async function saveConn(e) {
    e.preventDefault();
    const f = el('ora-conn-form');
    const body = { name: f.name.value.trim(), alias: f.alias.value, username: f.username.value.trim(), mode: 'readonly' };
    if (f.password.value) body.password = f.password.value;
    if (_editing) body.original_name = _editing;
    try {
      await post('connections/save', body);
      f.password.value = '';
      el('ora-conn-form-card').hidden = true;
      Toast.success('Saved', `${body.name} saved — click Reload MCP to apply`);
      refreshAll();
    } catch (err) {
      Toast.error('Save failed', err.message);
    }
  }

  async function deleteConn(name) {
    if (!confirm(`Delete connection "${name}" and its stored password?\nThe AI can no longer use it after the next reload.`)) return;
    try {
      await post('connections/delete', { name });
      Toast.success('Deleted', `${name} deleted — click Reload MCP to apply`);
      if (el('ora-conn-detail').dataset.name === name) el('ora-conn-detail').hidden = true;
      refreshAll();
    } catch (err) {
      Toast.error('Delete failed', err.message);
    }
  }

  /* ── TNS aliases ──────────────────────────────────────────── */
  function renderTns() {
    el('ora-tns-tbody').innerHTML = _tns.length ? _tns.map(a => `
      <tr>
        <td><button type="button" class="link" data-act="view" data-alias="${escapeHTML(a.alias)}"><strong class="mono">${escapeHTML(a.alias)}</strong></button></td>
        <td class="mono">${escapeHTML(a.service_name || (a.sid ? 'SID ' + a.sid : ''))}</td>
        <td class="mono small">${a.address_groups.map((g, i) => `${i ? 'failover' : 'primary'}: ${g.map(x => escapeHTML(`${x.host}:${x.port}`)).join(', ')}`).join('<br>')}</td>
        <td>${a.used_by.length ? a.used_by.map(escapeHTML).join(', ') : '<span class="muted">—</span>'}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="edit" data-alias="${escapeHTML(a.alias)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-alias="${escapeHTML(a.alias)}"${a.used_by.length ? ' disabled title="Used by a connection"' : ''}>Delete</button>
        </td>
      </tr>`).join('') : '<tr><td colspan="5" class="empty-state">No TNS aliases</td></tr>';
  }

  function setTnsMode(mode) {
    _tnsMode = mode;
    document.querySelectorAll('[data-tns-mode]').forEach(b => b.classList.toggle('active', b.dataset.tnsMode === mode));
    document.querySelectorAll('#ora-tns-form .ora-builder').forEach(x => { x.hidden = mode !== 'builder'; });
    document.querySelectorAll('#ora-tns-form .ora-raw').forEach(x => { x.hidden = mode !== 'raw'; });
  }

  function parseAddrs(text, label) {
    return text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(line => {
      const m = /^([A-Za-z0-9.-]+)[:\s]+(\d{1,5})$/.exec(line);
      if (!m || +m[2] < 1 || +m[2] > 65535) throw new Error(`${label}: "${line}" is not host:port`);
      return { host: m[1], port: +m[2] };
    });
  }

  /** Same shape as the existing aliases: DESCRIPTION_LIST, primary group load-balanced, optional failover group. */
  function buildDescriptor(service, primary, failover) {
    const group = addrs => [
      '  (DESCRIPTION =',
      '    (LOAD_BALANCE = ON)',
      ...addrs.map(a => `    (ADDRESS = (PROTOCOL = TCP)(HOST = ${a.host})(PORT = ${a.port}))`),
      '    (CONNECT_DATA =',
      '      (SERVER = DEDICATED)',
      `      (SERVICE_NAME = ${service})`,
      '    )',
      '  )',
    ];
    return ['(DESCRIPTION_LIST =', '  (LOAD_BALANCE = OFF)', '  (FAILOVER = ON)',
      ...group(primary), ...(failover.length ? group(failover) : []), ')'].join('\n');
  }

  function openTnsForm(alias) {
    const a = alias ? _tns.find(x => x.alias === alias) : null;
    _editingTns = a ? a.alias : null;
    const f = el('ora-tns-form');
    f.reset();
    el('ora-tns-form-title').textContent = a ? `Edit TNS alias: ${a.alias}` : 'Add TNS alias';
    f.alias.value = a ? a.alias : '';
    f.descriptor.value = a ? a.descriptor : '';
    if (a) {  // prefill the builder too, but edit raw by default so no option is lost
      f.service.value = a.service_name || '';
      f.primary.value = (a.address_groups[0] || []).map(x => `${x.host}:${x.port}`).join('\n');
      f.failover.value = (a.address_groups[1] || []).map(x => `${x.host}:${x.port}`).join('\n');
    }
    setTnsMode(a ? 'raw' : 'builder');
    el('ora-tns-form-card').hidden = false;
    f.alias.focus();
  }

  async function saveTns(e) {
    e.preventDefault();
    const f = el('ora-tns-form');
    let descriptor;
    try {
      if (_tnsMode === 'builder') {
        const service = f.service.value.trim();
        if (!/^[A-Za-z0-9_.$#-]+$/.test(service)) throw new Error('Service name is required');
        const primary = parseAddrs(f.primary.value, 'Primary');
        if (!primary.length) throw new Error('At least one primary address is required');
        descriptor = buildDescriptor(service, primary, parseAddrs(f.failover.value, 'Failover'));
      } else {
        descriptor = f.descriptor.value;
      }
    } catch (err) {
      return Toast.error('Invalid TNS alias', err.message);
    }
    const body = { alias: f.alias.value.trim().toUpperCase(), descriptor };
    if (_editingTns) body.original_alias = _editingTns;
    try {
      await post('tns/save', body);
      el('ora-tns-form-card').hidden = true;
      Toast.success('Saved', `${body.alias} saved — click Reload MCP to apply`);
      refreshAll();
    } catch (err) {
      Toast.error('Save failed', err.message);
    }
  }

  async function deleteTns(alias) {
    if (!confirm(`Delete TNS alias "${alias}"?`)) return;
    try {
      await post('tns/delete', { alias });
      Toast.success('Deleted', `${alias} deleted — click Reload MCP to apply`);
      refreshAll();
    } catch (err) {
      Toast.error('Delete failed', err.message);
    }
  }

  function showTns(alias) {
    const a = _tns.find(x => x.alias === alias);
    if (!a) return;
    el('ora-tns-detail-title').textContent = `TNS alias: ${a.alias}`;
    el('ora-tns-detail-body').textContent = `${a.alias} =\n${a.descriptor.split('\n').map(l => '  ' + l).join('\n')}`;
    el('ora-tns-detail').hidden = false;
  }

  /* ── SQL ──────────────────────────────────────────────────── */
  async function runSql() {
    const sql = el('ora-sql-text').value.trim();
    const connection = el('ora-sql-conn').value;
    const max_rows = Math.min(1000, Math.max(1, parseInt(el('ora-sql-max').value, 10) || 100));
    if (!sql || !connection) return;
    const btn = el('ora-sql-run');
    btn.disabled = true;
    el('ora-sql-msg').textContent = `Running on ${connection}…`;
    el('ora-sql-thead').innerHTML = '';
    el('ora-sql-tbody').innerHTML = '';
    const started = performance.now();
    try {
      const r = await post('query', { connection, sql, max_rows }, 135000);
      const secs = ((performance.now() - started) / 1000).toFixed(2);
      if (!r.success) {
        el('ora-sql-msg').innerHTML = `<span class="warn-text">${escapeHTML(r.message || 'Query failed')}</span>`;
        return;
      }
      const cols = r.columns || [];
      const rows = r.rows || [];
      el('ora-sql-thead').innerHTML = cols.length ? `<tr>${cols.map(c => `<th scope="col">${escapeHTML(c)}</th>`).join('')}</tr>` : '';
      el('ora-sql-tbody').innerHTML = rows.length
        ? rows.map(row => `<tr>${cols.map(c => `<td class="mono">${row[c] === null || row[c] === undefined ? '<span class="muted">NULL</span>' : escapeHTML(typeof row[c] === 'object' ? JSON.stringify(row[c]) : String(row[c]))}</td>`).join('')}</tr>`).join('')
        : `<tr><td colspan="${Math.max(cols.length, 1)}" class="empty-state">No rows</td></tr>`;
      el('ora-sql-msg').textContent = `${rows.length} row(s) in ${secs}s${rows.length >= max_rows ? ` — limited to ${max_rows}` : ''} · ${r.message || ''}`;
    } catch (err) {
      el('ora-sql-msg').innerHTML = `<span class="warn-text">${escapeHTML(err.message)}</span>`;
    } finally {
      btn.disabled = false;
    }
  }

  /* ── Shared ───────────────────────────────────────────────── */
  function setInputEye(inputId, show) {
    const input = el(inputId);
    const btn = document.querySelector(`[data-eye-input="${inputId}"]`);
    input.type = show ? 'text' : 'password';
    btn.innerHTML = show ? EYE_OFF : EYE;
    btn.classList.toggle('on', show);
    btn.title = show ? 'Hide password' : 'Show password';
  }

  function switchTab(tab) {
    document.querySelectorAll('[data-ora-tab]').forEach(b => {
      const on = b.dataset.oraTab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    ['conns', 'tns', 'sql'].forEach(t => { el(`ora-panel-${t}`).hidden = t !== tab; });
  }

  async function refreshAll() {
    Object.keys(_hideTimers).forEach(hidePassword);  // never keep a revealed password across re-renders
    refreshStatus();
    try {
      const [c, t] = await Promise.all([get('connections'), get('tns')]);
      _conns = c.connections || [];
      _tns = t.aliases || [];
      renderConns();
      renderTns();
      _loaded = true;
    } catch (err) {
      el('ora-conn-tbody').innerHTML = `<tr><td colspan="6" class="empty-state">Unavailable: ${escapeHTML(err.message)}</td></tr>`;
      el('ora-tns-tbody').innerHTML = `<tr><td colspan="5" class="empty-state">Unavailable: ${escapeHTML(err.message)}</td></tr>`;
    }
  }

  function show() {
    refreshAll();
  }

  async function init() {
    if (DataSource.mode() !== 'live') return;
    try {
      await get('status');  // configured on this host?
    } catch (_) {
      return;  // nav item stays hidden
    }
    el('nav-oraclemcp').hidden = false;
    document.querySelectorAll('[data-ora-tab]').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.oraTab)));
    el('ora-refresh').addEventListener('click', refreshAll);
    el('ora-reload').addEventListener('click', reload);
    el('ora-conn-add').addEventListener('click', () => openConnForm(null));
    el('ora-conn-cancel').addEventListener('click', () => { el('ora-conn-form').reset(); el('ora-conn-form-card').hidden = true; });
    el('ora-conn-form').addEventListener('submit', saveConn);
    el('ora-conn-form').name.addEventListener('input', e => {  // names are lowercase; fix as the user types
      const v = e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_');
      if (v !== e.target.value) e.target.value = v;
      _nameAuto = !_editing && v === '';  // typing switches auto off; clearing a new name switches it back on
      updateNameSuggestion(false);       // but never refill the field the user is typing in
    });
    el('ora-conn-form').alias.addEventListener('change', () => updateNameSuggestion());
    el('ora-conn-form').username.addEventListener('input', () => updateNameSuggestion());
    el('ora-name-suggest').addEventListener('click', () => {
      el('ora-conn-form').name.value = suggestName();
      _nameAuto = !_editing;
      updateNameSuggestion();
    });
    el('ora-conn-detail-close').addEventListener('click', () => { el('ora-conn-detail').hidden = true; });
    document.querySelector('[data-eye-input="ora-conn-password"]').addEventListener('click', () =>
      setInputEye('ora-conn-password', el('ora-conn-password').type === 'password'));
    setInputEye('ora-conn-password', false);
    const connClicks = e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const n = b.dataset.name;
      if (b.dataset.act === 'reveal') togglePassword(n);
      else if (b.dataset.act === 'view') showDetail(n);
      else if (b.dataset.act === 'test') testConn(n);
      else if (b.dataset.act === 'edit') openConnForm(n);
      else if (b.dataset.act === 'delete') deleteConn(n);
    };
    el('ora-conn-tbody').addEventListener('click', connClicks);
    el('ora-conn-detail-body').addEventListener('click', connClicks);
    el('ora-tns-add').addEventListener('click', () => openTnsForm(null));
    el('ora-tns-cancel').addEventListener('click', () => { el('ora-tns-form-card').hidden = true; });
    el('ora-tns-form').addEventListener('submit', saveTns);
    el('ora-tns-detail-close').addEventListener('click', () => { el('ora-tns-detail').hidden = true; });
    document.querySelectorAll('[data-tns-mode]').forEach(b => b.addEventListener('click', () => setTnsMode(b.dataset.tnsMode)));
    el('ora-tns-tbody').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      if (b.dataset.act === 'view') showTns(b.dataset.alias);
      else if (b.dataset.act === 'edit') openTnsForm(b.dataset.alias);
      else if (b.dataset.act === 'delete') deleteTns(b.dataset.alias);
    });
    el('ora-sql-run').addEventListener('click', runSql);
    el('ora-sql-text').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runSql(); });
    if (State.currentSection === 'oraclemcp' && !_loaded) refreshAll();
  }

  return { init, show };
})();
