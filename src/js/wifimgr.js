/**
 * wifimgr.js — Wi-Fi Manager card (Network Scanner section)
 *
 * Connect to a nearby network or a saved one, and forget saved networks.
 * Talks to /api/v1/wifi/{saved,connect,forget}; the server rolls back to the
 * previous network if the new one does not reach the Internet.
 */

'use strict';

const WifiManagerView = (() => {
  const el = id => document.getElementById(id);
  let _busy = false;
  let _uplinkBusy = false;
  const UPLINK_REFRESH_MS = 10000;

  function post(path, body, timeout = 90000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    return fetch(path, {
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

  function setBusy(on, text) {
    _busy = on;
    el('btn-wifi-connect').disabled = on;
    document.querySelectorAll('#wifi-saved-tbody button').forEach(b => { b.disabled = on; });
    el('wifi-mgr-msg').textContent = text || '';
  }

  /** Offer SSIDs from the last scan in the SSID box. */
  function fillSuggestions() {
    const seen = new Set();
    el('wifi-ssid-list').innerHTML = (NetworkScanner.getNetworks() || [])
      .filter(n => n.ssid && !seen.has(n.ssid) && seen.add(n.ssid))
      .map(n => `<option value="${escapeHTML(n.ssid)}">${escapeHTML(n.security || 'Open')}</option>`).join('');
  }

  async function refresh() {
    fillSuggestions();
    try {
      const s = await DataSource.fetchJSON('api/v1/wifi/saved');
      el('wifi-mgr-current').textContent = s.ssid
        ? `Connected to ${s.ssid} (${s.ip_address || 'no IP'}) on ${s.interface}`
        : `Not connected (${s.state || 'unknown'}) on ${s.interface}`;
      el('wifi-saved-tbody').innerHTML = s.networks.length ? s.networks.map(n => `
        <tr>
          <td><strong>${escapeHTML(n.ssid)}</strong>${n.current ? '<span class="quality-pill quality-excellent conn-badge">Connected</span>' : ''}</td>
          <td class="mono">${escapeHTML(n.priority)}</td>
          <td>
            ${n.current ? '' : `<button type="button" class="btn btn-sm btn-outline" data-act="use" data-ssid="${escapeHTML(n.ssid)}">Connect</button>
            <button type="button" class="btn btn-sm btn-danger" data-act="forget" data-ssid="${escapeHTML(n.ssid)}">Forget</button>`}
          </td>
        </tr>`).join('') : '<tr><td colspan="3" class="empty-state">No saved networks</td></tr>';
    } catch (err) {
      el('wifi-mgr-current').textContent = 'Wi-Fi manager unavailable: ' + err.message;
    }
  }

  /* ── Primary / backup uplink switch ─────────────────────────── */
  const route = r => (r ? `${r.dev} via ${r.gateway} · metric ${r.metric}${r.linkdown ? ' · LINK DOWN' : ''}` : 'none');

  function renderUplink(u) {
    const sw = el('uplink-backup');
    sw.checked = !!u.using_backup;
    sw.disabled = _uplinkBusy || (!u.backup && !u.using_backup);
    const warn = [
      u.want_backup && !u.using_backup ? 'backup wanted but not active' : null,
      u.keeper_error,
    ].filter(Boolean).map(t => ` · <span class="uplink-warn">${escapeHTML(t)}</span>`).join('');
    el('uplink-info').innerHTML = `<strong>Primary:</strong> ${escapeHTML(route(u.primary))}<br>`
      + `<strong>Backup:</strong> ${escapeHTML(route(u.backup))}<br>`
      + `<strong>Internet now via:</strong> ${escapeHTML(u.active_dev || 'no default route')}`
      + `${u.using_backup ? ' (backup)' : ' (primary)'}${warn}`;
  }

  async function refreshUplink() {
    if (_uplinkBusy) return;
    try {
      renderUplink(await DataSource.fetchJSON('api/v1/uplink'));
    } catch (err) {
      el('uplink-info').textContent = 'Uplink status unavailable: ' + err.message;
      el('uplink-backup').disabled = true;
    }
  }

  async function switchUplink(on) {
    const sw = el('uplink-backup');
    const ask = on
      ? 'Route all Internet traffic through the backup Wi-Fi?\nIt stays on backup until you switch back (no automatic fallback). The dashboard may pause a few seconds.'
      : 'Switch Internet back to the primary connection?';
    if (!confirm(ask)) { sw.checked = !on; return; }
    _uplinkBusy = true;
    sw.disabled = true;
    try {
      renderUplink(await post('api/v1/uplink', { backup: on }, 20000));
      Toast.success('Uplink', on ? 'Internet now goes through the backup Wi-Fi' : 'Back on the primary connection');
    } catch (err) {
      Toast.error('Uplink switch failed', err.message);
    } finally {
      _uplinkBusy = false;
      refreshUplink();
    }
  }

  async function connect(ssid, password) {
    if (_busy || !ssid) return;
    setBusy(true, `Connecting to ${ssid}… (up to a minute; the dashboard may pause)`);
    try {
      const r = await post('api/v1/wifi/connect', { ssid, password });
      Toast.success('Wi-Fi', r.message);
      el('wifi-password').value = '';
    } catch (err) {
      Toast.error('Wi-Fi connect failed', err.message);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  async function forget(ssid) {
    if (_busy || !confirm(`Forget saved network "${ssid}"?`)) return;
    setBusy(true, `Forgetting ${ssid}…`);
    try {
      Toast.success('Wi-Fi', (await post('api/v1/wifi/forget', { ssid })).message);
    } catch (err) {
      Toast.error('Forget failed', err.message);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  function init() {
    const live = DataSource.mode() === 'live';
    el('wifi-mgr-card').hidden = !live;
    if (!live) return;
    el('btn-wifi-connect').addEventListener('click', () =>
      connect(el('wifi-ssid').value.trim(), el('wifi-password').value));
    el('wifi-saved-tbody').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      if (b.dataset.act === 'forget') forget(b.dataset.ssid);
      else connect(b.dataset.ssid, '');
    });
    el('wifi-ssid').addEventListener('focus', fillSuggestions);
    el('uplink-backup').addEventListener('change', e => switchUplink(e.target.checked));
    refresh();
    refreshUplink();
    setInterval(refreshUplink, UPLINK_REFRESH_MS);
  }

  return { init, refresh };
})();
