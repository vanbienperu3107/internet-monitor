/**
 * mysqlmcp.js — MySQL MCP section
 *
 * View / add / edit / delete the connections of the multi-connection MySQL MCP,
 * reload it, test a connection and run SQL through it. Talks to /api/v1/mysqlmcp/*,
 * which the server forwards to the mysql-mcp-admin agent on CT104.
 * Same behaviour as the Oracle MCP section (oraclemcp.js).
 *
 * Passwords are never part of the list data: a password is fetched only when
 * its eye button is clicked, shown for REVEAL_MS, then removed from the page.
 */

'use strict';

const MysqlMcpView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/mysqlmcp/';
  const REVEAL_MS = 30000;
  const MASK = '••••••••';
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';

  let _conns = [];
  let _editing = null;      // connection name being edited, null = adding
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
      el('my-status').innerHTML = `<strong>mysql-mcp:</strong> ${escapeHTML(s.active_state)} (${escapeHTML(s.sub_state)})`
        + ` · MCP port ${s.port_open ? 'open' : '<span class="warn-text">closed</span>'}`
        + ` · ${s.connections} connection(s) · started ${escapeHTML(fmtTime(s.started_at))}`;
      el('my-pending').hidden = !s.pending_reload;
      const w = s.warnings || [];
      el('my-warnings').hidden = !w.length;
      el('my-warnings').textContent = w.length ? 'Warnings: ' + w.join(' · ') : '';
    } catch (err) {
      el('my-status').textContent = 'MySQL MCP admin unavailable: ' + err.message;
    }
  }

  async function reload() {
    if (!confirm('Restart mysql-mcp now?\nAI queries running right now will fail; the MCP is back in a few seconds.')) return;
    const b = el('my-reload');
    b.disabled = true;
    el('my-status').textContent = 'Reloading mysql-mcp…';
    try {
      const r = await post('reload', {}, 50000);
      Toast.success('MySQL MCP', `Reloaded · ${r.verified_keys} password(s) verified in the running process`);
      if ((r.warnings || []).length) Toast.warning('MySQL MCP warnings', r.warnings.join(' · '));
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

  const hostPort = c => `${c.host}:${c.port}`;
  const modeCell = m => m === 'readonly' ? 'readonly' : `<span class="warn-text">${escapeHTML(m)}</span>`;

  function renderConns() {
    el('my-conn-tbody').innerHTML = _conns.length ? _conns.map(c => `
      <tr>
        <td><button type="button" class="link" data-act="view" data-name="${escapeHTML(c.name)}"><strong>${escapeHTML(c.name)}</strong></button></td>
        <td class="mono">${escapeHTML(hostPort(c))}</td>
        <td class="mono">${escapeHTML(c.database) || '<span class="muted">—</span>'}</td>
        <td class="mono">${escapeHTML(c.username) || '<span class="warn-text">none</span>'}</td>
        <td>${pwCell(c)}</td>
        <td>${modeCell(c.mode)}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="test" data-name="${escapeHTML(c.name)}">Test</button>
          <button type="button" class="btn btn-sm btn-outline" data-act="edit" data-name="${escapeHTML(c.name)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-name="${escapeHTML(c.name)}">Delete</button>
        </td>
      </tr>`).join('') : '<tr><td colspan="7" class="empty-state">No connections</td></tr>';
    const opts = _conns.map(c => `<option value="${escapeHTML(c.name)}">${escapeHTML(c.name)} (${escapeHTML(c.username)}@${escapeHTML(hostPort(c))}/${escapeHTML(c.database)}, ${escapeHTML(c.mode)})</option>`).join('');
    const sel = el('my-sql-conn');
    const keep = sel.value;
    sel.innerHTML = opts;
    if (_conns.some(c => c.name === keep)) sel.value = keep;
  }

  function hidePassword(name) {
    clearTimeout(_hideTimers[name]);
    delete _hideTimers[name];
    document.querySelectorAll(`#section-mysqlmcp [data-pw-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = MASK; });
    document.querySelectorAll(`#section-mysqlmcp button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
      b.innerHTML = EYE; b.classList.remove('on'); b.title = 'Show password';
    });
  }

  async function togglePassword(name) {
    if (_hideTimers[name]) return hidePassword(name);
    try {
      const r = await post('connections/reveal', { name });
      document.querySelectorAll(`#section-mysqlmcp [data-pw-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = r.password; });
      document.querySelectorAll(`#section-mysqlmcp button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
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
    const row = (k, v) => `<div class="info-row"><span class="info-key">${k}</span><span class="info-val">${v}</span></div>`;
    el('my-conn-detail-title').textContent = `Connection: ${c.name}`;
    el('my-conn-detail-body').innerHTML = [
      row('Name (connection)', `<span class="mono">${escapeHTML(c.name)}</span>`),
      row('Host : port', `<span class="mono">${escapeHTML(hostPort(c))}</span>`),
      row('Database', `<span class="mono">${escapeHTML(c.database)}</span>`),
      row('MySQL user', `<span class="mono">${escapeHTML(c.username)}</span>`),
      row('Password', pwCell(c)),
      row('Password variable', `<span class="mono">${escapeHTML(c.password_env)}</span>`),
      row('Mode', modeCell(c.mode)),
      row('Use from AI', `<span class="mono">mysql__execute_query { "connection": "${escapeHTML(c.name)}", "sql": "SELECT …" }</span>`),
    ].join('');
    el('my-conn-test-out').hidden = true;
    el('my-conn-detail').hidden = false;
    el('my-conn-detail').dataset.name = c.name;
  }

  async function testConn(name) {
    Toast.info('MySQL MCP', `Testing ${name}… (uses the running MCP; reload first if you just changed it)`);
    try {
      const r = await post('connections/test', { name }, 75000);
      if (r.ok) Toast.success(`Test ${name}`, 'Connection OK');
      else Toast.error(`Test ${name}`, 'Connection failed');
      showDetail(name);
      el('my-conn-test-out').textContent = r.text;
      el('my-conn-test-out').hidden = false;
    } catch (err) {
      Toast.error(`Test ${name} failed`, err.message);
    }
  }

  function openConnForm(name) {
    const c = name ? _conns.find(x => x.name === name) : null;
    _editing = c ? c.name : null;
    const f = el('my-conn-form');
    f.reset();
    el('my-conn-form-title').textContent = c ? `Edit connection: ${c.name}` : 'Add connection';
    f.name.value = c ? c.name : '';
    f.host.value = c ? c.host : '';
    f.port.value = c ? c.port : 3306;
    f.database.value = c ? c.database : '';
    f.username.value = c ? c.username : '';
    f.mode.value = c ? c.mode : 'readonly';
    f.password.required = !c;
    el('my-pw-hint').textContent = c ? 'Leave empty to keep the current password.' : 'Required for a new connection.';
    setInputEye('my-conn-password', false);
    el('my-conn-form-card').hidden = false;
    f.name.focus();
  }

  async function saveConn(e) {
    e.preventDefault();
    const f = el('my-conn-form');
    const body = {
      name: f.name.value.trim(), host: f.host.value.trim(), port: parseInt(f.port.value, 10),
      database: f.database.value.trim(), username: f.username.value.trim(), mode: f.mode.value,
    };
    if (body.mode === 'testbed' && !confirm(`Mode "testbed" lets the AI run INSERT / REPLACE / CREATE / ALTER / GRANT on ${body.host}.\nOnly use it for a test database. Continue?`)) return;
    if (f.password.value) body.password = f.password.value;
    if (_editing) body.original_name = _editing;
    try {
      await post('connections/save', body);
      f.password.value = '';
      el('my-conn-form-card').hidden = true;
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
      if (el('my-conn-detail').dataset.name === name) el('my-conn-detail').hidden = true;
      refreshAll();
    } catch (err) {
      Toast.error('Delete failed', err.message);
    }
  }

  /* ── SQL ──────────────────────────────────────────────────── */
  function cell(v) {
    if (v === null || v === undefined) return '<span class="muted">NULL</span>';
    return escapeHTML(typeof v === 'object' ? JSON.stringify(v) : String(v));
  }

  async function runSql() {
    const sql = el('my-sql-text').value.trim();
    const connection = el('my-sql-conn').value;
    const max_rows = Math.min(1000, Math.max(1, parseInt(el('my-sql-max').value, 10) || 100));
    if (!sql || !connection) return;
    const btn = el('my-sql-run');
    btn.disabled = true;
    el('my-sql-msg').textContent = `Running on ${connection}…`;
    el('my-sql-thead').innerHTML = '';
    el('my-sql-tbody').innerHTML = '';
    const started = performance.now();
    try {
      const r = await post('query', { connection, sql, max_rows }, 145000);
      const secs = ((performance.now() - started) / 1000).toFixed(2);
      if (!r.success) {
        el('my-sql-msg').innerHTML = `<span class="warn-text">${escapeHTML(r.message || 'Query failed')}</span>`;
        return;
      }
      const warn = (r.warnings || []).length ? ` · <span class="warn-text">${escapeHTML(r.warnings.join(' · '))}</span>` : '';
      if (r.affected_rows !== undefined) {  // INSERT etc. on a testbed connection
        el('my-sql-msg').innerHTML = `${escapeHTML(String(r.affected_rows))} row(s) affected in ${secs}s · ${escapeHTML(r.message || '')}${warn}`;
        return;
      }
      const cols = r.columns || [];
      const rows = r.rows || [];
      el('my-sql-thead').innerHTML = cols.length ? `<tr>${cols.map(c => `<th scope="col">${escapeHTML(c)}</th>`).join('')}</tr>` : '';
      el('my-sql-tbody').innerHTML = rows.length
        ? rows.map(row => `<tr>${cols.map(c => `<td class="mono">${cell(row[c])}</td>`).join('')}</tr>`).join('')
        : `<tr><td colspan="${Math.max(cols.length, 1)}" class="empty-state">No rows</td></tr>`;
      el('my-sql-msg').innerHTML = `${rows.length} row(s) in ${secs}s${r.truncated ? ` — limited to ${max_rows}` : ''}${warn}`;
    } catch (err) {
      el('my-sql-msg').innerHTML = `<span class="warn-text">${escapeHTML(err.message)}</span>`;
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
    document.querySelectorAll('[data-my-tab]').forEach(b => {
      const on = b.dataset.myTab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    ['conns', 'sql'].forEach(t => { el(`my-panel-${t}`).hidden = t !== tab; });
  }

  async function refreshAll() {
    Object.keys(_hideTimers).forEach(hidePassword);  // never keep a revealed password across re-renders
    refreshStatus();
    try {
      const c = await get('connections');
      _conns = c.connections || [];
      renderConns();
      _loaded = true;
    } catch (err) {
      el('my-conn-tbody').innerHTML = `<tr><td colspan="7" class="empty-state">Unavailable: ${escapeHTML(err.message)}</td></tr>`;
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
    el('nav-mysqlmcp').hidden = false;
    document.querySelectorAll('[data-my-tab]').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.myTab)));
    el('my-refresh').addEventListener('click', refreshAll);
    el('my-reload').addEventListener('click', reload);
    el('my-conn-add').addEventListener('click', () => openConnForm(null));
    el('my-conn-cancel').addEventListener('click', () => { el('my-conn-form').reset(); el('my-conn-form-card').hidden = true; });
    el('my-conn-form').addEventListener('submit', saveConn);
    el('my-conn-form').name.addEventListener('input', e => {  // names are lowercase; fix as the user types
      const v = e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_');
      if (v !== e.target.value) e.target.value = v;
    });
    el('my-conn-detail-close').addEventListener('click', () => { el('my-conn-detail').hidden = true; });
    document.querySelector('[data-eye-input="my-conn-password"]').addEventListener('click', () =>
      setInputEye('my-conn-password', el('my-conn-password').type === 'password'));
    setInputEye('my-conn-password', false);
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
    el('my-conn-tbody').addEventListener('click', connClicks);
    el('my-conn-detail-body').addEventListener('click', connClicks);
    el('my-sql-run').addEventListener('click', runSql);
    el('my-sql-text').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runSql(); });
    if (State.currentSection === 'mysqlmcp' && !_loaded) refreshAll();
  }

  return { init, show };
})();
