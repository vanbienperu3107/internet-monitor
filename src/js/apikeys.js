/**
 * apikeys.js — KEY section
 *
 * Add / edit / delete the shared API keys. Talks to /api/v1/apikeys/*, which the
 * server forwards to the api-key-admin agent on CT104 (keys are AES-256-GCM
 * encrypted there before they reach the DB).
 *
 * Values are never part of the list data (only the last 4 characters): a value is
 * fetched only when its eye button is clicked, shown for REVEAL_MS, then removed.
 */

'use strict';

const ApiKeysView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/apikeys/';
  const REVEAL_MS = 30000;
  const MASK = '••••••••';
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';

  let _keys = [];
  let _editing = null;  // key name being edited, null = adding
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

  /* ── Status ───────────────────────────────────────────────── */
  async function refreshStatus() {
    try {
      const s = await get('status');
      el('key-status').innerHTML = `<strong>api-key-admin:</strong> ${s.keys} key(s) · DB ${s.db_ok ? 'reachable' : '<span class="warn-text">unreachable</span>'}`
        + ` · read clients: <span class="mono">${escapeHTML((s.read_clients || []).join(', ') || 'none')}</span>`;
      el('key-usage').textContent = [
        '# From an allowed host (read token in /etc/api-key-client/token, root 600):',
        `curl -fsS -H "X-Read-Token: $(cat /etc/api-key-client/token)" '${s.read_url}?name=DEEPINFRA_API_KEY'`,
        '# -> {"name": "DEEPINFRA_API_KEY", "value": "..."}   (404 = no key with that name)',
        '',
        '# On CT104 (root):',
        '/opt/api-key-admin/venv/bin/python /opt/api-key-admin/api_key_admin.py --get DEEPINFRA_API_KEY',
      ].join('\n');
    } catch (err) {
      el('key-status').textContent = 'API key admin unavailable: ' + err.message;
    }
  }

  /* ── Keys ─────────────────────────────────────────────────── */
  function valueCell(k) {
    const n = escapeHTML(k.name);
    return `<span class="ora-pw"><span class="mono" data-val-for="${n}">${MASK}${escapeHTML(k.last4 || '')}</span>`
      + `<button type="button" class="eye-btn" data-act="reveal" data-name="${n}" aria-label="Show value of ${n}" title="Show value">${EYE}</button></span>`;
  }

  function render() {
    el('key-tbody').innerHTML = _keys.length ? _keys.map(k => `
      <tr>
        <td class="mono"><strong>${escapeHTML(k.name)}</strong></td>
        <td>${escapeHTML(k.description || '')}</td>
        <td>${valueCell(k)}</td>
        <td class="small">${escapeHTML(k.updated_at || '')}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="edit" data-name="${escapeHTML(k.name)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-name="${escapeHTML(k.name)}">Delete</button>
        </td>
      </tr>`).join('') : '<tr><td colspan="5" class="empty-state">No keys</td></tr>';
  }

  function maskedText(name) {
    const k = _keys.find(x => x.name === name);
    return MASK + ((k && k.last4) || '');
  }

  function hideValue(name) {
    clearTimeout(_hideTimers[name]);
    delete _hideTimers[name];
    document.querySelectorAll(`#section-apikeys [data-val-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = maskedText(name); });
    document.querySelectorAll(`#section-apikeys button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
      b.innerHTML = EYE; b.classList.remove('on'); b.title = 'Show value';
    });
  }

  async function toggleValue(name) {
    if (_hideTimers[name]) return hideValue(name);
    try {
      const r = await post('keys/reveal', { name });
      document.querySelectorAll(`#section-apikeys [data-val-for="${CSS.escape(name)}"]`).forEach(s => { s.textContent = r.value; });
      document.querySelectorAll(`#section-apikeys button[data-act="reveal"][data-name="${CSS.escape(name)}"]`).forEach(b => {
        b.innerHTML = EYE_OFF; b.classList.add('on'); b.title = 'Hide value';
      });
      _hideTimers[name] = setTimeout(() => hideValue(name), REVEAL_MS);
    } catch (err) {
      Toast.error('Cannot show value', err.message);
    }
  }

  function setInputEye(show) {
    const btn = document.querySelector('[data-eye-input="key-value"]');
    el('key-value').type = show ? 'text' : 'password';
    btn.innerHTML = show ? EYE_OFF : EYE;
    btn.classList.toggle('on', show);
    btn.title = show ? 'Hide value' : 'Show value';
  }

  function openForm(name) {
    const k = name ? _keys.find(x => x.name === name) : null;
    _editing = k ? k.name : null;
    const f = el('key-form');
    f.reset();
    el('key-form-title').textContent = k ? `Edit key: ${k.name}` : 'Add key';
    f.name.value = k ? k.name : '';
    f.description.value = k ? (k.description || '') : '';
    f.value.required = !k;
    el('key-value-hint').textContent = k ? 'Leave empty to keep the current value.' : 'Required for a new key.';
    setInputEye(false);
    el('key-form-card').hidden = false;
    f.name.focus();
  }

  async function save(e) {
    e.preventDefault();
    const f = el('key-form');
    const body = { name: f.name.value.trim(), description: f.description.value.trim() };
    if (f.value.value) body.value = f.value.value;
    if (_editing) body.original_name = _editing;
    try {
      await post('keys/save', body);
      f.reset();  // never keep the typed value in the page
      setInputEye(false);
      el('key-form-card').hidden = true;
      Toast.success('Saved', `${body.name} saved`);
      refreshAll();
    } catch (err) {
      Toast.error('Save failed', err.message);
    }
  }

  async function remove(name) {
    if (!confirm(`Delete key "${name}"?\nSystems that fetch it by name will get 404 from now on.`)) return;
    try {
      await post('keys/delete', { name });
      Toast.success('Deleted', `${name} deleted`);
      refreshAll();
    } catch (err) {
      Toast.error('Delete failed', err.message);
    }
  }

  async function refreshAll() {
    Object.keys(_hideTimers).forEach(hideValue);  // never keep a revealed value across re-renders
    refreshStatus();
    try {
      _keys = (await get('keys')).keys || [];
      render();
    } catch (err) {
      el('key-tbody').innerHTML = `<tr><td colspan="5" class="empty-state">Unavailable: ${escapeHTML(err.message)}</td></tr>`;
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
    el('nav-apikeys').hidden = false;
    el('key-refresh').addEventListener('click', refreshAll);
    el('key-add').addEventListener('click', () => openForm(null));
    el('key-cancel').addEventListener('click', () => { el('key-form').reset(); setInputEye(false); el('key-form-card').hidden = true; });
    el('key-form').addEventListener('submit', save);
    el('key-form').name.addEventListener('input', e => {  // names are env-var style; fix as the user types
      const v = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      if (v !== e.target.value) e.target.value = v;
    });
    document.querySelector('[data-eye-input="key-value"]').addEventListener('click', () => setInputEye(el('key-value').type === 'password'));
    setInputEye(false);
    el('key-tbody').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      if (b.dataset.act === 'reveal') toggleValue(b.dataset.name);
      else if (b.dataset.act === 'edit') openForm(b.dataset.name);
      else if (b.dataset.act === 'delete') remove(b.dataset.name);
    });
    if (State.currentSection === 'apikeys') refreshAll();
  }

  return { init, show };
})();
