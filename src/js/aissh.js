/**
 * aissh.js — SSH Credentials section
 *
 * Hosts, per-user passwords, optional login keys and the jump (10.121.13.186) password used by
 * ai-ssh on CT104. Talks to /api/v1/aissh/*, which the server forwards to the ai-ssh-admin agent.
 * Same behaviour as the Oracle / MySQL MCP sections.
 *
 * Passwords are never part of the list data: one is fetched only when its eye button is clicked,
 * shown for REVEAL_MS, then removed from the page. Private keys never leave CT104.
 */

'use strict';

const AiSshView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/aissh/';
  const REVEAL_MS = 30000;
  const MASK = '••••••••';
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';
  const JUMP_KEY = '__jump__';
  const SOURCE = { '1password': 'from 1Password', manual: 'typed here', migrated: 'migrated from file' };

  let _hosts = [];
  let _jump = null;
  let _editingHost = null;   // alias being edited, null = adding
  let _editingUser = null;   // {alias, user} being edited, null = adding
  let _scan = null;          // last host key scan
  let _op = null;            // last 1Password lookup {ip, alias, suggested_alias, logins}
  let _loaded = false;
  const _pager = { host: { page: 1, size: Pager.SIZES[0] }, user: { page: 1, size: Pager.SIZES[0] } };
  const _hideTimers = {};
  let _hostQuery = '';       // Hosts table: filter by IP
  let _userQuery = '';       // Users table: filter by the host's IP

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
  const get = path => DataSource.fetchJSON(API + path, { timeout: 30000 });

  const esc = v => escapeHTML(v === null || v === undefined ? '' : String(v));
  const pwKey = (alias, user) => `${alias}/${user}`;
  const stateCell = (state, open) => state === 'active' && open !== false
    ? 'active' : `<span class="warn-text">${esc(state || 'no tunnel')}${open === false ? ' · port closed' : ''}</span>`;

  function showOut(text) {
    el('ssh-out').textContent = text;
    el('ssh-out').hidden = false;
  }

  /* ── Status ───────────────────────────────────────────────── */
  async function refreshStatus() {
    try {
      const s = await get('status');
      el('ssh-status').innerHTML = `<strong>Jump:</strong> <span class="mono">${esc(s.jump)}</span>`
        + ` · ${s.hosts} host(s) · ${s.users} user(s) · tunnels ${s.tunnels_active}/${s.tunnels} active`
        + ` · passwords: ${s.storage === 'ERROR' ? '<span class="warn-text">DB error</span>' : esc(s.storage || '')}`;
      el('ssh-op-state').textContent = s.onepassword ? '1Password connected' : '1Password not configured';
      el('ssh-op-get').disabled = !s.onepassword;
      const w = s.warnings || [];
      el('ssh-warnings').hidden = !w.length;
      el('ssh-warnings').textContent = w.length ? 'Warnings: ' + w.join(' · ') : '';
    } catch (err) {
      el('ssh-status').textContent = 'SSH admin unavailable: ' + err.message;
    }
  }

  /* ── Passwords (shared reveal logic for users and jump) ───── */
  function pwCell(key, set) {
    if (!set) return '<span class="warn-text">not set</span>';
    return `<span class="ora-pw"><span class="mono" data-pw-for="${esc(key)}">${MASK}</span>`
      + `<button type="button" class="eye-btn" data-act="reveal" data-key="${esc(key)}" aria-label="Show password" title="Show password">${EYE}</button></span>`;
  }

  function hidePassword(key) {
    clearTimeout(_hideTimers[key]);
    delete _hideTimers[key];
    document.querySelectorAll(`#section-aissh [data-pw-for="${CSS.escape(key)}"]`).forEach(s => { s.textContent = MASK; });
    document.querySelectorAll(`#section-aissh button[data-act="reveal"][data-key="${CSS.escape(key)}"]`).forEach(b => {
      b.innerHTML = EYE; b.classList.remove('on'); b.title = 'Show password';
    });
  }

  async function togglePassword(key) {
    if (_hideTimers[key]) return hidePassword(key);
    try {
      let r;
      if (key === JUMP_KEY) r = await post('jump/reveal', {});
      else {
        const [alias, user] = key.split('/');
        r = await post('users/reveal', { alias, user });
      }
      document.querySelectorAll(`#section-aissh [data-pw-for="${CSS.escape(key)}"]`).forEach(s => { s.textContent = r.password; });
      document.querySelectorAll(`#section-aissh button[data-act="reveal"][data-key="${CSS.escape(key)}"]`).forEach(b => {
        b.innerHTML = EYE_OFF; b.classList.add('on'); b.title = 'Hide password';
      });
      _hideTimers[key] = setTimeout(() => hidePassword(key), REVEAL_MS);
    } catch (err) {
      Toast.error('Cannot show password', err.message);
    }
  }

  /* ── Hosts ────────────────────────────────────────────────── */
  function renderHosts() {
    const view = Pager.slice(filterHostsByIp(_hosts, _hostQuery), _pager.host.page, _pager.host.size);
    el('ssh-host-tbody').innerHTML = view.total ? view.items.map(h => `
      <tr>
        <td><strong class="mono">${esc(h.alias)}</strong></td>
        <td class="mono">${esc(h.ip)}${h.ssh_port && h.ssh_port !== 22 ? ':' + esc(h.ssh_port) : ''}</td>
        <td class="mono">127.0.0.1:${esc(h.local_port)} · ${esc(h.tunnel || '—')}${h.managed ? '' : ' <span class="muted">(fixed)</span>'}</td>
        <td>${stateCell(h.tunnel_state, h.port_open)}${(h.warnings || []).map(w => `<br><span class="warn-text small">${esc(w)}</span>`).join('')}</td>
        <td>${h.hostkey_known ? 'trusted' : '<span class="warn-text">not trusted</span>'}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="hostkey" data-alias="${esc(h.alias)}">Host key</button>
          <button type="button" class="btn btn-sm btn-outline" data-act="edit-host" data-alias="${esc(h.alias)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete-host" data-alias="${esc(h.alias)}">Delete</button>
        </td>
      </tr>`).join('') : `<tr><td colspan="6" class="empty-state">${_hosts.length ? 'No host IP matches "' + esc(_hostQuery) + '"' : 'No hosts'}</td></tr>`;
    renderPager('host', view);
    const sel = el('ssh-user-host');
    const keep = sel.value;
    sel.innerHTML = _hosts.map(h => `<option value="${esc(h.alias)}">${esc(h.alias)} (${esc(h.ip)})</option>`).join('');
    if (_hosts.some(h => h.alias === keep)) sel.value = keep;
  }

  function openHostForm(alias) {
    const h = alias ? _hosts.find(x => x.alias === alias) : null;
    _editingHost = h ? h.alias : null;
    const f = el('ssh-host-form');
    f.reset();
    el('ssh-host-form-title').textContent = h ? `Edit host: ${h.alias}` : 'Add host';
    f.alias.value = h ? h.alias : '';
    f.ip.value = h ? h.ip : '';
    f.ssh_port.value = h && h.ssh_port ? h.ssh_port : 22;
    f.local_port.value = h ? h.local_port : '';
    const fixed = h && !h.managed && h.tunnel;
    [f.ip, f.ssh_port, f.local_port].forEach(i => { i.disabled = !!fixed; });
    el('ssh-host-hint').textContent = fixed
      ? `${h.tunnel} was not created here: only the alias can change.`
      : 'Empty = first free port from 13313. A new host gets its own tunnel aissh-<alias>-jump.service.';
    el('ssh-host-form-card').hidden = false;
    f.alias.focus();
  }

  async function saveHost(e) {
    e.preventDefault();
    const f = el('ssh-host-form');
    const body = { alias: f.alias.value.trim(), ip: f.ip.value.trim(), ssh_port: parseInt(f.ssh_port.value, 10) || 22 };
    if (f.local_port.value) body.local_port = parseInt(f.local_port.value, 10);
    if (_editingHost) body.original_alias = _editingHost;
    else if (!confirm(`Create a new tunnel to ${body.ip} through the jump and add host "${body.alias}"?`)) return;
    try {
      const r = await post('hosts/save', body, 35000);
      el('ssh-host-form-card').hidden = true;
      Toast.success('Saved', [body.alias, ...(r.notes || [])].join(' — '));
      await refreshAll();
      if (!_editingHost || (r.notes || []).length) scanHostKey(body.alias);  // new route: trust its key next
    } catch (err) {
      Toast.error('Save failed', err.message);
    }
  }

  async function deleteHost(alias) {
    const h = _hosts.find(x => x.alias === alias);
    const extra = h && h.managed ? `\nIts tunnel ${h.tunnel} is stopped and removed.` : '';
    if (!confirm(`Delete host "${alias}" and all its stored passwords and login keys?${extra}`)) return;
    try {
      const r = await post('hosts/delete', { alias }, 35000);
      Toast.success('Deleted', [alias, ...(r.notes || [])].join(' — '));
      refreshAll();
    } catch (err) {
      Toast.error('Delete failed', err.message);
    }
  }

  async function scanHostKey(alias) {
    el('ssh-hostkey-title').textContent = `Host key: ${alias}`;
    el('ssh-hostkey-body').innerHTML = '<p class="small">Scanning through the tunnel…</p>';
    el('ssh-hostkey-card').hidden = false;
    el('ssh-hostkey-trust').hidden = true;
    try {
      _scan = await post('hosts/hostkey', { alias }, 35000);
      const row = (k, v) => `<div class="info-row"><span class="info-key">${k}</span><span class="info-val">${v}</span></div>`;
      const keys = _scan.keys.map(k => `<span class="mono">${esc(k.type)} ${esc(k.fingerprint)}</span>`).join('<br>') || '<span class="warn-text">no key received (tunnel down?)</span>';
      const known = _scan.known_fingerprints.length ? _scan.known_fingerprints.map(esc).join('<br>') : '<span class="muted">none</span>';
      let verdict = 'Not trusted yet — compare with the server (ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub) before trusting.';
      if (_scan.matches_known) verdict = 'Already trusted — matches.';
      else if (_scan.known_fingerprints.length) verdict = '<span class="warn-text">DIFFERENT from the trusted key — the server was reinstalled or this is not the right host.</span>';
      el('ssh-hostkey-body').innerHTML = [
        row('Target', `<span class="mono">${esc(_scan.ip)} via 127.0.0.1:${esc(_scan.local_port)}</span>`),
        row('Presented keys', keys), row('Trusted keys', known), row('Verdict', verdict)].join('');
      el('ssh-hostkey-trust').hidden = !_scan.keys.length || _scan.matches_known;
    } catch (err) {
      el('ssh-hostkey-body').innerHTML = `<p class="small warn-text">${esc(err.message)}</p>`;
    }
  }

  async function trustHostKey() {
    if (!_scan) return;
    const replace = _scan.known_fingerprints.length > 0;
    const msg = (replace ? 'REPLACE the trusted key with:\n' : 'Trust these host keys?\n') + _scan.keys.map(k => k.fingerprint).join('\n');
    if (!confirm(msg)) return;
    try {
      await post('hosts/trust', { alias: _scan.alias, fingerprints: _scan.keys.map(k => k.fingerprint), replace });
      Toast.success('Host key', `${_scan.alias} trusted`);
      el('ssh-hostkey-card').hidden = true;
      refreshAll();
    } catch (err) {
      Toast.error('Trust failed', err.message);
    }
  }

  /* ── Users ────────────────────────────────────────────────── */
  function keyCell(h, u) {
    if (!u.key) return `<button type="button" class="btn btn-sm btn-outline" data-act="key-push" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}" title="Create a key and add it to the server with this password">Create &amp; push</button>`;
    return `<span class="mono small" title="${esc(u.key.public_key)}">ssh ${esc(u.key.ssh_alias)}</span><br>`
      + `<span class="muted small mono">${esc(u.key.type)} ${esc(u.key.fingerprint)}</span><br>`
      + `<button type="button" class="btn btn-sm btn-outline" data-act="key-test" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}">Test key</button> `
      + `<button type="button" class="btn btn-sm btn-outline" data-act="key-copy" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}">Copy pub</button> `
      + `<button type="button" class="btn btn-sm btn-danger" data-act="key-remove" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}">Remove</button>`;
  }

  function renderUsers() {
    const pairs = [];
    filterHostsByIp(_hosts, _userQuery).forEach(h => (h.users || []).forEach(u => pairs.push({ h, u })));
    const view = Pager.slice(pairs, _pager.user.page, _pager.user.size);
    const rows = view.items.map(({ h, u }) => `
      <tr>
        <td class="mono">${esc(h.alias)}</td>
        <td><strong class="mono">${esc(u.user)}</strong><br><span class="muted small">${esc(SOURCE[u.source] || u.source || '')}</span></td>
        <td>${pwCell(pwKey(h.alias, u.user), u.password_set)}</td>
        <td>${keyCell(h, u)}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-outline" data-act="test-user" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}">Test</button>
          <button type="button" class="btn btn-sm btn-outline" data-act="edit-user" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-act="delete-user" data-alias="${esc(h.alias)}" data-user="${esc(u.user)}">Delete</button>
        </td>
      </tr>`);
    el('ssh-user-tbody').innerHTML = rows.join('') || `<tr><td colspan="5" class="empty-state">${_userQuery.trim() ? 'No user on a host IP matching "' + esc(_userQuery) + '"' : 'No users'}</td></tr>`;
    renderPager('user', view);
  }

  /* ── Paging (Hosts / Users) ────────────────────────────────────── */
  function renderPager(kind, view) {
    _pager[kind].page = view.page;  // keep the clamped page (e.g. after a delete)
    const size = _pager[kind].size;
    el(`ssh-${kind}-pager`).innerHTML = view.total ? `
      <span class="muted small">${view.from}–${view.to} of ${view.total}</span>
      <label class="small">Rows per page
        <select class="select-sm" data-page-size="${kind}">${Pager.SIZES.map(n => `<option value="${n}"${n === size ? ' selected' : ''}>${n}</option>`).join('')}</select>
      </label>
      <button type="button" class="btn btn-sm btn-outline" data-act="page" data-kind="${kind}" data-page="${view.page - 1}"${view.page <= 1 ? ' disabled' : ''} aria-label="Previous page">‹ Prev</button>
      <span class="small">Page ${view.page} / ${view.pages}</span>
      <button type="button" class="btn btn-sm btn-outline" data-act="page" data-kind="${kind}" data-page="${view.page + 1}"${view.page >= view.pages ? ' disabled' : ''} aria-label="Next page">Next ›</button>` : '';
  }

  function rerenderPaged(kind) {
    if (kind === 'user') {
      Object.keys(_hideTimers).forEach(hidePassword);  // a revealed password never survives a re-render
      renderUsers();
    } else renderHosts();
  }

  function onPageSize(e) {
    const s = e.target.closest('select[data-page-size]');
    if (!s) return;
    const kind = s.dataset.pageSize;
    _pager[kind] = { page: 1, size: Number(s.value) };
    rerenderPaged(kind);
  }

  function openUserForm(alias, user) {
    _editingUser = user ? { alias, user } : null;
    const f = el('ssh-user-form');
    f.reset();
    el('ssh-user-form-title').textContent = user ? `Edit user: ${user}@${alias}` : 'Add user';
    if (alias) f.alias.value = alias;
    f.alias.disabled = !!user;
    f.user.value = user || '';
    f.password.required = !user;
    el('ssh-user-pw-hint').textContent = user ? 'Leave empty to keep the current password.' : 'Required for a new user.';
    setInputEye('ssh-user-password', false);
    el('ssh-user-form-card').hidden = false;
    (user ? f.password : f.user).focus();
  }

  async function saveUser(e) {
    e.preventDefault();
    const f = el('ssh-user-form');
    const body = { alias: _editingUser ? _editingUser.alias : f.alias.value, user: f.user.value.trim() };
    if (f.password.value) body.password = f.password.value;
    if (_editingUser) body.original_user = _editingUser.user;
    try {
      await post('users/save', body);
      f.password.value = '';
      el('ssh-user-form-card').hidden = true;
      Toast.success('Saved', `${body.user}@${body.alias} — active now (Test to check the login)`);
      refreshAll();
    } catch (err) {
      Toast.error('Save failed', err.message);
    }
  }

  async function deleteUser(alias, user) {
    if (!confirm(`Delete the stored password of ${user}@${alias}?\nIts local login key (if any) is deleted too; the key line stays on the server.`)) return;
    try {
      const r = await post('users/delete', { alias, user });
      Toast.success('Deleted', [`${user}@${alias}`, ...(r.notes || [])].join(' — '));
      refreshAll();
    } catch (err) {
      Toast.error('Delete failed', err.message);
    }
  }

  async function runTest(path, alias, user, label) {
    Toast.info('SSH', `${label} ${user}@${alias}…`);
    try {
      const r = await post(path, { alias, user }, 75000);
      if (r.ok) Toast.success(`${label} ${user}@${alias}`, 'Login OK');
      else Toast.error(`${label} ${user}@${alias}`, `Login failed (exit ${r.exit_code})`);
      showOut(`$ ${path === 'keys/test' ? 'ssh ' + r.ssh_alias : `ai-ssh ${alias} ${user}`} 'id -un; hostname'\n${r.output}`);
    } catch (err) {
      Toast.error(`${label} failed`, err.message);
    }
  }

  async function pushKey(alias, user) {
    const type = confirm('Key type: OK = RSA 4096 (works on old servers), Cancel = ed25519') ? 'rsa' : 'ed25519';
    if (!confirm(`Log in to ${alias} as ${user} with the stored password and add a new ${type} key to ~/.ssh/authorized_keys?\n`
      + 'The key has no comment, is limited to logins from the jump (from="10.121.13.186"),\n'
      + `and root/devops on CT104 can then use: ssh ai-${alias}-${user}`)) return;
    Toast.info('SSH key', `Creating and pushing the key for ${user}@${alias}…`);
    try {
      const r = await post('keys/push', { alias, user, key_type: type }, 150000);
      Toast.success('SSH key', `${user}@${alias}: key login OK — ssh ${r.key.ssh_alias}`);
      showOut(`Key ${r.created ? 'created' : 'reused'}: ${r.key.type} ${r.key.fingerprint}\n$ ssh ${r.key.ssh_alias} 'id -un; hostname'\n${r.test.output}`);
      refreshAll();
    } catch (err) {
      Toast.error('Key push failed', err.message);
    }
  }

  async function removeKey(alias, user) {
    if (!confirm(`Remove the login key of ${user}@${alias}?`)) return;
    const revoke = confirm('Also remove it from the server\'s authorized_keys (logs in with the stored password)?\nOK = yes, Cancel = only delete it on CT104');
    try {
      const r = await post('keys/remove', { alias, user, revoke_remote: revoke }, 75000);
      Toast.success('SSH key', (r.notes || []).join(' — '));
      refreshAll();
    } catch (err) {
      Toast.error('Remove failed', err.message);
    }
  }

  function copyPub(alias, user) {
    const h = _hosts.find(x => x.alias === alias);
    const u = h && h.users.find(x => x.user === user);
    if (!u || !u.key) return;
    navigator.clipboard.writeText(u.key.public_key).then(
      () => Toast.success('Copied', 'Public key copied'),
      () => showOut(u.key.public_key));
  }

  /* ── 1Password ─────────────────────────────────────────────── */
  async function opLookup(e) {
    e.preventDefault();
    const ip = el('ssh-op-form').ip.value.trim();
    const btn = el('ssh-op-get');
    btn.disabled = true;
    el('ssh-op-result').hidden = true;
    try {
      _op = await post('op/lookup', { ip }, 70000);
      el('ssh-op-host').innerHTML = _op.alias
        ? `Host already configured as <strong class="mono">${esc(_op.alias)}</strong> — the chosen logins are added to it (or updated).`
        : `New host: a tunnel to <span class="mono">${esc(_op.ip)}</span> is created with the alias below.`;
      el('ssh-op-alias-wrap').hidden = !!_op.alias;
      el('ssh-op-alias').value = _op.suggested_alias || '';
      el('ssh-op-tbody').innerHTML = _op.logins.length ? _op.logins.map((l, i) => `
        <tr>
          <td><input type="checkbox" name="ssh-op-pick" value="${i}" ${l.valid_user ? '' : 'disabled'} aria-label="Choose ${esc(l.username)}" /></td>
          <td class="mono">${esc(l.username)}${l.valid_user ? '' : ' <span class="warn-text small">not usable as a login name</span>'}</td>
          <td>${esc(l.item)}</td><td>${esc(l.vault)}</td><td>${esc(l.section || '—')}</td>
          <td class="small">${esc((l.updated_at || '').slice(0, 10))}</td>
        </tr>`).join('') : `<tr><td colspan="6" class="empty-state">No 1Password login mentions ${esc(_op.ip)}</td></tr>`;
      const usable = _op.logins.map((l, i) => l.valid_user ? i : -1).filter(i => i >= 0);
      if (usable.length === 1) document.querySelector(`input[name="ssh-op-pick"][value="${usable[0]}"]`).checked = true;
      opPickChanged();
      el('ssh-op-result').hidden = false;
    } catch (err) {
      Toast.error('1Password lookup failed', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  // A username is stored once per host, so two ticked rows with the same username would overwrite each other.
  function opDuplicateUsers(logins) {
    const seen = {};
    logins.forEach(l => { (seen[l.username] = seen[l.username] || []).push(l.item); });
    return Object.keys(seen).filter(u => seen[u].length > 1).map(u => `${u} (${seen[u].join(', ')})`);
  }

  function opPicked() {
    return [...document.querySelectorAll('input[name="ssh-op-pick"]:checked')].map(c => _op.logins[Number(c.value)]);
  }

  function opPickChanged() {
    const n = _op ? opPicked().length : 0;
    const btn = el('ssh-op-import');
    btn.disabled = n === 0;
    btn.textContent = n > 1 ? `Import ${n} selected & test` : 'Import selected & test';
  }

  async function opImport() {
    if (!_op) return;
    const picked = opPicked();
    if (!picked.length) return;
    const dup = opDuplicateUsers(picked);
    if (dup.length) {
      Toast.error('Same username ticked twice', `Keep one row for: ${dup.join('; ')}`);
      return;
    }
    const alias = _op.alias || el('ssh-op-alias').value.trim();
    const what = _op.alias ? `host ${_op.alias}` : `NEW host ${alias} (${_op.ip}, new tunnel)`;
    const list = picked.map(l => `  ${l.username}  ← "${l.item}"`).join('\n');
    if (!confirm(`Import ${picked.length} login(s) into ${what}?\n${list}\nPasswords are stored encrypted, then each login is tested.`)) return;
    const btn = el('ssh-op-import');
    btn.disabled = true;
    const out = [], failed = [], testFailed = [];
    // One at a time: the first import may create the host and its tunnel, the next ones reuse it.
    for (const [i, login] of picked.entries()) {
      Toast.info('1Password', `Importing ${login.username}@${alias} (${i + 1}/${picked.length})…`);
      try {
        const r = await post('op/import', { ip: _op.ip, ref: login.ref, alias }, 150000);
        const t = r.test || {};
        if (!t.ok) testFailed.push(`${r.user}@${r.alias}`);
        out.push(`## ${r.user}@${r.alias} — ${t.ok ? 'login OK' : 'login test FAILED'}`, ...(r.notes || []), t.output || '', '');
      } catch (err) {
        failed.push(`${login.username}: ${err.message}`);
        out.push(`## ${login.username} — import FAILED: ${err.message}`, '');
      }
    }
    const ok = picked.length - failed.length - testFailed.length;
    if (failed.length) Toast.error(`Import failed for ${failed.length} of ${picked.length}`, failed.join('; '));
    if (testFailed.length) Toast.warning('Imported, but the login test failed', testFailed.join(', '));
    if (ok) Toast.success('Imported', `${ok} of ${picked.length} login(s) OK`);
    showOut(out.join('\n'));
    if (!failed.length) {
      el('ssh-op-result').hidden = true;
      el('ssh-op-form').reset();
      _op = null;
    }
    opPickChanged();
    refreshAll();
  }

  /* ── Jump & tunnels ───────────────────────────────────────── */
  function renderJump() {
    const j = _jump;
    const row = (k, v) => `<div class="info-row"><span class="info-key">${k}</span><span class="info-val">${v}</span></div>`;
    const files = j.password_files.map(f => `<span class="mono">${esc(f.path)}</span>${f.set ? '' : ' <span class="warn-text">empty</span>'}`
      + (f.units.length ? ` <span class="muted small">(${f.units.map(esc).join(', ')})</span>` : '')).join('<br>');
    el('ssh-jump-body').innerHTML = [
      row('Login', `<span class="mono">${esc(j.user)}@${esc(j.host)}</span>`),
      row('Password', pwCell(JUMP_KEY, j.password_files.some(f => f.set))),
      row('Copies', files),
      row('Copies in sync', j.in_sync ? 'yes' : '<span class="warn-text">no — saving a new password fixes it</span>'),
    ].join('');
    el('ssh-tunnel-tbody').innerHTML = j.tunnels.length ? j.tunnels.map(t => `
      <tr>
        <td><span class="mono">${esc(t.unit)}</span><br><span class="muted small">${esc(t.description)}</span></td>
        <td class="mono">${t.forwards.map(f => `127.0.0.1:${esc(f.local_port)} → ${esc(f.dest_host)}:${esc(f.dest_port)}`).join('<br>')}</td>
        <td class="mono small">${esc(t.password_file || '—')}</td>
        <td>${stateCell(t.active_state, t.ports_open)}</td>
        <td class="ora-actions"><button type="button" class="btn btn-sm btn-outline" data-act="restart" data-unit="${esc(t.unit)}">Restart</button></td>
      </tr>`).join('') : '<tr><td colspan="5" class="empty-state">No tunnels</td></tr>';
  }

  async function testJump() {
    const pw = el('ssh-jump-password').value;
    try {
      const r = await post('jump/test', pw ? { password: pw } : {}, 40000);
      const msg = `${pw ? 'New' : 'Current'} password: ${r.message}`;
      if (r.ok) Toast.success('Jump login', msg);  // not (cond ? Toast.success : Toast.error)(): that drops `this`
      else Toast.error('Jump login', msg);
    } catch (err) {
      Toast.error('Jump test failed', err.message);
    }
  }

  async function saveJump(e) {
    e.preventDefault();
    const units = _jump ? _jump.tunnels.map(t => t.unit) : [];
    if (!confirm(`Change the jump password and restart ${units.length} tunnel(s)?\n${units.join('\n')}\n\nAI SSH and the MySQL MCPs pause for a few seconds.`)) return;
    try {
      const r = await post('jump/save', { password: el('ssh-jump-password').value }, 90000);
      el('ssh-jump-form').reset();
      const bad = r.restarted.filter(x => !x.ok).map(x => x.unit);
      if (bad.length) Toast.warning('Jump password saved', `Restart failed: ${bad.join(', ')}`);
      else Toast.success('Jump password saved', `${r.files} file(s) written, ${r.restarted.length} tunnel(s) restarted`);
      refreshAll();
    } catch (err) {
      Toast.error('Not saved', err.message);
    }
  }

  async function restartTunnel(unit) {
    if (!confirm(`Restart ${unit}?`)) return;
    try {
      await post('tunnels/restart', { unit }, 40000);
      Toast.success('Tunnel', `${unit} restarted`);
      setTimeout(refreshAll, 3000);
    } catch (err) {
      Toast.error('Restart failed', err.message);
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
    document.querySelectorAll('[data-ssh-tab]').forEach(b => {
      const on = b.dataset.sshTab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    ['hosts', 'jump'].forEach(t => { el(`ssh-panel-${t}`).hidden = t !== tab; });
  }

  async function refreshAll() {
    Object.keys(_hideTimers).forEach(hidePassword);  // never keep a revealed password across re-renders
    refreshStatus();
    try {
      const [h, j] = await Promise.all([get('hosts'), get('jump')]);
      _hosts = h.hosts || [];
      _jump = j;
      renderHosts();
      renderUsers();
      renderJump();
      _loaded = true;
    } catch (err) {
      el('ssh-host-tbody').innerHTML = `<tr><td colspan="6" class="empty-state">Unavailable: ${esc(err.message)}</td></tr>`;
    }
  }

  function onClick(e) {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const { act, alias, user, key, unit, kind, page } = b.dataset;
    if (act === 'page') { _pager[kind].page = Number(page); rerenderPaged(kind); }
    else if (act === 'reveal') togglePassword(key);
    else if (act === 'hostkey') scanHostKey(alias);
    else if (act === 'edit-host') openHostForm(alias);
    else if (act === 'delete-host') deleteHost(alias);
    else if (act === 'test-user') runTest('users/test', alias, user, 'Password login');
    else if (act === 'edit-user') openUserForm(alias, user);
    else if (act === 'delete-user') deleteUser(alias, user);
    else if (act === 'key-push') pushKey(alias, user);
    else if (act === 'key-test') runTest('keys/test', alias, user, 'Key login');
    else if (act === 'key-copy') copyPub(alias, user);
    else if (act === 'key-remove') removeKey(alias, user);
    else if (act === 'restart') restartTunnel(unit);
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
    el('nav-aissh').hidden = false;
    document.querySelectorAll('[data-ssh-tab]').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.sshTab)));
    el('ssh-refresh').addEventListener('click', refreshAll);
    el('ssh-host-add').addEventListener('click', () => openHostForm(null));
    el('ssh-host-search').addEventListener('input', e => { _hostQuery = e.target.value; _pager.host.page = 1; renderHosts(); });
    el('ssh-host-cancel').addEventListener('click', () => { el('ssh-host-form').reset(); el('ssh-host-form-card').hidden = true; });
    el('ssh-host-form').addEventListener('submit', saveHost);
    el('ssh-hostkey-trust').addEventListener('click', trustHostKey);
    el('ssh-hostkey-close').addEventListener('click', () => { el('ssh-hostkey-card').hidden = true; });
    el('ssh-op-form').addEventListener('submit', opLookup);
    el('ssh-op-import').addEventListener('click', opImport);
    el('ssh-op-tbody').addEventListener('change', opPickChanged);
    el('ssh-user-search').addEventListener('input', e => { _userQuery = e.target.value; _pager.user.page = 1; rerenderPaged('user'); });
    el('ssh-user-add').addEventListener('click', () => openUserForm(el('ssh-user-host').value, null));
    el('ssh-user-cancel').addEventListener('click', () => { el('ssh-user-form').reset(); el('ssh-user-form-card').hidden = true; });
    el('ssh-user-form').addEventListener('submit', saveUser);
    el('ssh-jump-form').addEventListener('submit', saveJump);
    el('ssh-jump-test').addEventListener('click', testJump);
    ['ssh-user-password', 'ssh-jump-password'].forEach(id => {
      document.querySelector(`[data-eye-input="${id}"]`).addEventListener('click', () => setInputEye(id, el(id).type === 'password'));
      setInputEye(id, false);
    });
    el('section-aissh').addEventListener('click', onClick);
    el('section-aissh').addEventListener('change', onPageSize);
    if (State.currentSection === 'aissh' && !_loaded) refreshAll();
  }

  return { init, show };
})();
