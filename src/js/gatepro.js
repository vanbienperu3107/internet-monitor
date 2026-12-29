/**
 * gatepro.js — GatePro section
 *
 * Set the password of the mailbox GatePro reads its OTP from. Talks to
 * /api/v1/gatepro/*, which the server forwards to the gatepro-mail-admin agent on
 * vpn4. The agent saves a password only if the mail server accepts it; a saved
 * password is never sent back to this page.
 */

'use strict';

const GateProView = (() => {
  const el = id => document.getElementById(id);
  const API = 'api/v1/gatepro/';

  function post(path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 55000);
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
  const get = path => DataSource.fetchJSON(API + path, { timeout: 27000 });
  const time = iso => iso ? new Date(iso).toLocaleString() : '—';

  function loginCell(l) {
    if (!l) return '—';
    if (l.result === 'ok') return `OK · ${escapeHTML(time(l.at))}`;
    return `<span class="warn-text">Failed</span> · ${escapeHTML(time(l.at))}<br><span class="muted small">${escapeHTML(l.error || '')}</span>`;
  }

  function render(s) {
    el('gp-server').textContent = `Mail server: ${s.mail_server}`;
    const users = s.users.filter(u => u.enabled);
    el('gp-tbody').innerHTML = users.length ? users.map(u => `
      <tr>
        <td class="mono">${escapeHTML(u.username)}</td>
        <td class="mono">${escapeHTML(u.mail_username || '—')}</td>
        <td>${u.has_mail_password ? 'Set' : '<span class="warn-text">Not set</span>'}</td>
        <td class="small">${escapeHTML(time(u.updated_at))}</td>
        <td class="small">${loginCell(u.last_login)}</td>
        <td class="ora-actions">
          <button type="button" class="btn btn-sm btn-primary" data-act="edit" data-user="${escapeHTML(u.username)}" data-mail="${escapeHTML(u.mail_username || '')}">Set mail password</button>
          <button type="button" class="btn btn-sm btn-outline" data-act="test" data-user="${escapeHTML(u.username)}">Test saved</button>
        </td>
      </tr>`).join('') : '<tr><td colspan="6" class="empty-state">No enabled GatePro user</td></tr>';
    renderConnections(users.flatMap(u => u.connections || []));
  }

  function renderConnections(conns) {
    // a failed renewal keeps the policy "open" in GatePro's table: only the expiry time tells the truth
    const isOpen = c => c.expires_at && new Date(c.expires_at) > new Date();
    const open = conns.filter(isOpen).length;
    el('gp-conn-summary').innerHTML = open === conns.length ? `${open}/${conns.length} open`
      : `<span class="warn-text">${open}/${conns.length} open</span>`;
    el('gp-conn-tbody').innerHTML = conns.length ? conns.map(c => `
      <tr>
        <td class="mono">${escapeHTML(c.node_code)}</td>
        <td class="mono">${escapeHTML(c.node_ip || '—')}</td>
        <td>${isOpen(c) ? 'Open' : '<span class="warn-text">Expired</span>'}</td>
        <td class="small">${escapeHTML(time(c.expires_at))}</td>
        <td class="small">${escapeHTML(c.last_error || '—')}</td>
      </tr>`).join('') : '<tr><td colspan="5" class="empty-state">No connections</td></tr>';
  }

  async function refresh() {
    try {
      render(await get('status'));
    } catch (err) {
      el('gp-tbody').innerHTML = `<tr><td colspan="6" class="empty-state">Unavailable: ${escapeHTML(err.message)}</td></tr>`;
    }
  }

  function closeForm() {
    el('gp-form').reset();  // never keep the typed password in the page
    el('gp-form-card').hidden = true;
  }

  function openForm(username, mail) {
    const f = el('gp-form');
    f.reset();
    f.username.value = username;
    f.mail_username.value = mail;
    el('gp-form-title').textContent = `Mail password for ${username}`;
    el('gp-form-card').hidden = false;
    f.mail_password.focus();
  }

  async function busy(btn, label, fn) {
    const text = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    try { await fn(); } finally { btn.disabled = false; btn.textContent = text; }
  }

  function save(e) {
    e.preventDefault();
    const f = el('gp-form');
    const body = { username: f.username.value, mail_username: f.mail_username.value.trim(), mail_password: f.mail_password.value };
    busy(el('gp-save'), 'Checking with mail server…', async () => {
      try {
        await post('mail/save', body);
        closeForm();
        Toast.success('Saved', 'The mail server accepted the password. GatePro logs in again within 15 minutes.');
        refresh();
      } catch (err) {
        Toast.error('Not saved', err.message);
      }
    });
  }

  function test(btn) {
    busy(btn, 'Testing…', async () => {
      try {
        await post('mail/test', { username: btn.dataset.user });
        Toast.success('Mailbox OK', 'The mail server accepts the saved password.');
      } catch (err) {
        Toast.error('Mailbox test failed', err.message);
      }
    });
  }

  async function init() {
    if (DataSource.mode() !== 'live') return;
    try {
      await get('status');  // configured on this host?
    } catch (err) {
      if (/INTERNET_MONITOR_GATEPRO_URL/.test(err.message)) return;  // nav item stays hidden; other errors are shown in the tab
    }
    el('nav-gatepro').hidden = false;
    el('gp-refresh').addEventListener('click', refresh);
    el('gp-cancel').addEventListener('click', closeForm);
    el('gp-form').addEventListener('submit', save);
    el('gp-tbody').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      if (b.dataset.act === 'edit') openForm(b.dataset.user, b.dataset.mail);
      else test(b);
    });
    if (State.currentSection === 'gatepro') refresh();
  }

  return { init, show: refresh };
})();
