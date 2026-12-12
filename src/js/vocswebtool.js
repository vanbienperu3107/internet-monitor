/**
 * vocswebtool.js — vOCS WebTool section
 *
 * Logins (vOAM, WebTool) used by the vocs-webtool MCP on CT104 to handle AER_OBJECT_SIZE_OVERMAX
 * alarms without a human typing passwords. Talks to /api/v1/vocswebtool/*, which the server
 * forwards to the vocs-webtool-admin agent on CT104 (logins encrypted in DB aissh).
 * Same behaviour as the MySQL MCP section (mysqlmcp.js).
 *
 * Passwords are never part of the list data: a password is fetched only when its eye
 * button is clicked, shown for REVEAL_MS, then removed from the page.
 */

'use strict';

const VocsWebtoolView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/vocswebtool/';
  const REVEAL_MS = 30000;
  const MASK = '••••••••';
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';

  let _creds = [];
  let _editing = null;      // name of the login being edited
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

  /* ── Status / SOCKS ───────────────────────────────────────── */
  function renderStatus(s) {
    const k = s.socks || {};
    el('vw-status').innerHTML = `<strong>SOCKS relay</strong> ${escapeHTML(s.socks_address || '')}: `
      + `${escapeHTML(k.active_state || 'unknown')} (${escapeHTML(k.sub_state || '')})`
      + ` · port ${k.port_open ? 'open' : '<span class="warn-text">closed</span>'}`
      + ` · logins set ${s.credentials_set}/${s.credentials_total}`;
    const w = s.warnings || [];
    el('vw-warnings').hidden = !w.length;
    el('vw-warnings').textContent = w.length ? 'Warnings: ' + w.join(' · ') : '';
  }

  async function refreshStatus() {
    try {
      renderStatus(await get('status'));
    } catch (err) {
      el('vw-status').textContent = 'vOCS WebTool admin unavailable: ' + err.message;
    }
  }

  async function restartSocks() {
    if (!confirm('Restart the SOCKS relay (vocs-webtool-socks)?\nA job running right now will lose its connection.')) return;
    const b = el('vw-socks-restart');
    b.disabled = true;
    el('vw-status').textContent = 'Restarting SOCKS relay…';
    try {
      renderStatus(await post('socks/restart', {}, 50000));
      Toast.success('vOCS WebTool', 'SOCKS relay restarted');
    } catch (err) {
      Toast.error('Restart failed', err.message);
      refreshStatus();
    } finally {
      b.disabled = false;
    }
  }

  /* ── Logins ───────────────────────────────────────────────── */
  function pwCell(c) {
    if (!c.password_set) return '<span class="warn-text">not set</span>';
    return `<span class="ora-pw"><span class="mono" data-pw-for="${escapeHTML(c.name)}">${MASK}</span>`
      + `<button type="button" class="eye-btn" data-act="reveal" data-name="${escapeHTML(c.name)}" aria-label="Show password of ${escapeHTML(c.label)}" title="Show password">${EYE}</button></span>`;
  }

  function renderCreds() {
    el('vw-cred-tbody').innerHTML = _creds.map(c => `
      <tr>
        <td><strong>${escapeHTML(c.label)}</strong></td>
        <td class="mono small">${escapeHTML(c.url)}</td>
        <td class="mono">${escapeHTML(c.username) || '<span class="warn-text">none</span>'}</td>
        <td>${pwCell(c)}</td>
        <td class="small">${c.updated_at ? escapeHTML(new Date(c.updated_at).toLocaleString()) : '<span class="muted">—</span>'}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="test" data-name="${escapeHTML(c.name)}">Test</button>
          <button type="button" class="btn btn-sm btn-primary" data-act="edit" data-name="${escapeHTML(c.name)}">${c.password_set ? 'Edit' : 'Set login'}</button>
        </td>
      </tr>`).join('') || '<tr><td colspan="6" class="empty-state">No logins</td></tr>';
  }

  function hidePassword(name) {
    clearTimeout(_hideTimers[name]);
    delete _hideTimers[name];
    document.querySelectorAll(`#section-vocswebtool [data-pw-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = MASK; });
    document.querySelectorAll(`#section-vocswebtool button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
      b.innerHTML = EYE; b.classList.remove('on'); b.title = 'Show password';
    });
  }

  async function togglePassword(name) {
    if (_hideTimers[name]) return hidePassword(name);
    try {
      const r = await post('credentials/reveal', { name });
      document.querySelectorAll(`#section-vocswebtool [data-pw-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = r.password; });
      document.querySelectorAll(`#section-vocswebtool button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
        b.innerHTML = EYE_OFF; b.classList.add('on'); b.title = 'Hide password';
      });
      _hideTimers[name] = setTimeout(() => hidePassword(name), REVEAL_MS);
    } catch (err) {
      Toast.error('Cannot show password', err.message);
    }
  }

  async function testCred(name) {
    const c = _creds.find(x => x.name === name);
    const out = el('vw-test-out');
    out.hidden = false;
    out.textContent = `Testing ${c ? c.label : name} through the SOCKS relay…`;
    try {
      const r = await post('credentials/test', { name }, 45000);
      out.textContent = r.text;
      (r.ok ? Toast.success : Toast.error)(`${c ? c.label : name}`, r.ok ? `reachable (HTTP ${r.http_code})` : `not reachable (HTTP ${r.http_code})`);
    } catch (err) {
      out.textContent = 'Test failed: ' + err.message;
    }
  }

  function openForm(name) {
    const c = _creds.find(x => x.name === name);
    if (!c) return;
    _editing = name;
    const f = el('vw-form');
    f.reset();
    f.username.value = c.username || '';
    el('vw-form-title').textContent = `${c.label} login`;
    el('vw-pw-hint').textContent = c.password_set ? 'Leave empty to keep the current password.' : 'Required.';
    f.password.required = !c.password_set;
    setInputEye('vw-password', false);
    el('vw-form-card').hidden = false;
    f.username.focus();
  }

  async function saveForm(e) {
    e.preventDefault();
    const f = el('vw-form');
    const btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await post('credentials/save', { name: _editing, username: f.username.value.trim(), password: f.password.value });
      f.reset();
      el('vw-form-card').hidden = true;
      Toast.success('vOCS WebTool', 'Login saved (encrypted on CT104)');
      refreshAll();
    } catch (err) {
      Toast.error('Save failed', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function setInputEye(inputId, show) {
    const input = el(inputId);
    const btn = document.querySelector(`[data-eye-input="${inputId}"]`);
    input.type = show ? 'text' : 'password';
    btn.innerHTML = show ? EYE_OFF : EYE;
    btn.classList.toggle('on', show);
    btn.title = show ? 'Hide password' : 'Show password';
  }

  async function refreshAll() {
    Object.keys(_hideTimers).forEach(hidePassword);  // never keep a revealed password across re-renders
    refreshStatus();
    try {
      _creds = (await get('credentials')).credentials || [];
      renderCreds();
    } catch (err) {
      el('vw-cred-tbody').innerHTML = `<tr><td colspan="6" class="empty-state">Unavailable: ${escapeHTML(err.message)}</td></tr>`;
    }
  }

  async function init() {
    if (DataSource.mode() !== 'live') return;
    try {
      await get('status');  // configured on this host?
    } catch (_) {
      return;  // nav item stays hidden
    }
    el('nav-vocswebtool').hidden = false;
    el('vw-refresh').addEventListener('click', refreshAll);
    el('vw-socks-restart').addEventListener('click', restartSocks);
    el('vw-cancel').addEventListener('click', () => { el('vw-form').reset(); el('vw-form-card').hidden = true; });
    el('vw-form').addEventListener('submit', saveForm);
    document.querySelector('[data-eye-input="vw-password"]').addEventListener('click', () =>
      setInputEye('vw-password', el('vw-password').type === 'password'));
    el('vw-cred-tbody').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const n = b.dataset.name;
      if (b.dataset.act === 'reveal') togglePassword(n);
      else if (b.dataset.act === 'test') testCred(n);
      else if (b.dataset.act === 'edit') openForm(n);
    });
  }

  function show() {
    refreshAll();
  }

  return { init, show };
})();
