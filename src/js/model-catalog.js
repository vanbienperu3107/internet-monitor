'use strict';

const ModelCatalogView = (() => {
  const el = id => document.getElementById('models-' + id);
  const number = new Intl.NumberFormat('vi-VN');
  const format = value => Number.isSafeInteger(value) && value > 0 ? number.format(value) : '—';
  let models = [];
  let editable = false;
  let revision = null;
  let snapshot = null;
  let adding = false;

  const pageSize = 20;
  let page = 1;

  function counterStatus(item) {
    if (item.reference) return 'Tham khảo';
    if (!item.enabled) return 'Đã tắt';
    if (item.count_method === 'anthropic' && item.tokenizer_ready) return 'Anthropic · CLIProxy';
    if (item.count_method === 'qwen' && item.tokenizer_ready) return 'Qwen3-8B · Ước lượng';
    if (item.count_method === 'openai' && item.tokenizer_ready) return 'OpenAI · Ước lượng';
    if (item.count_method === 'utf8' && item.tokenizer_ready) return 'Ước lượng UTF-8';
    if (item.tokenizer_ready) return item.model === 'Qwen/Qwen3-8B' || item.name === 'Qwen/Qwen3-8B' ? 'Qwen · Ước lượng' : 'OpenAI · Ước lượng';
    if (item.context_tokens) return 'Chưa có bộ đếm';
    if (item.name.includes('/') && models.some(row => row.name === item.name.split('/').pop())) {
      return 'Cần ánh xạ';
    }
    return 'Chưa có thông tin';
  }

  function draw() {
    const term = el('search').value.trim().toLowerCase();
    const matches = models.filter(item => [item.name, item.model].some(
      value => value && value.toLowerCase().includes(term)));
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    page = Math.min(page, pages);
    const start = (page - 1) * pageSize;
    el('pager').hidden = pages === 1;
    el('prev').disabled = page === 1;
    el('next').disabled = page === pages;
    el('range').textContent = `${start + 1}–${Math.min(start + pageSize, matches.length)} / ${matches.length}`;
    const rows = matches.slice(start, start + pageSize).map(item => {
      const row = document.createElement('tr');
      const state = counterStatus(item);
      const name = row.insertCell();
      if (editable) {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'model-name';
        link.textContent = item.name;
        link.addEventListener('click', () => edit(item));
        name.append(link);
      } else {
        name.textContent = item.name;
      }
      for (const value of [item.model || '—', format(item.context_tokens) + (item.context_tokens && !item.window_limit ? " (nhập tay)" : ""),
                           format(item.max_output_tokens), state]) {
        row.insertCell().textContent = value;
      }
      const action = row.insertCell();
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-outline btn-sm';
      button.textContent = item.configured ? 'Sửa' : 'Cấu hình';
      button.disabled = !editable;
      button.addEventListener('click', () => edit(item));
      action.append(button);
      return row;
    });
    el('body').replaceChildren(...rows);
    const empty = term ? 'Không tìm thấy model phù hợp.' : 'Chưa có model.';
    el('status').textContent = models.some(item => item.reference)
      ? 'Chưa kết nối gateway. Bảng chỉ hiển thị giới hạn công bố, chưa xác nhận model trên CLIProxy.'
      : rows.length ? '' : empty;
    if (snapshot) {
      const time = new Date(snapshot).toLocaleString('vi-VN');
      el('status').textContent = 'Bản chụp chỉ đọc · ' + time + ' · ' + matches.length + '/' + models.length + ' model';
    }
    el('add').disabled = !editable;
  }

  async function show() {
    const button = el('refresh');
    if (button.disabled) return;
    page = 1;
    el('pager').hidden = true;
    models = [];
    snapshot = null;
    editable = false;
    el('body').replaceChildren();
    el('add').disabled = true;
    if (DataSource.isSimulated()) {
      el('status').textContent = 'Cần kết nối gateway để xem danh sách model.';
      return;
    }
    button.disabled = true;
    el('status').textContent = 'Đang tải…';
    try {
      const data = await DataSource.fetchJSON('api/v1/model-catalog', { timeout: 12000 });
      models = data.models;
      snapshot = data.snapshot_at || null;
      revision = data.revision;
      editable = !snapshot && data.editable === true && typeof revision === 'string';
      draw();
    } catch (error) {
      if (error.status === 503) {
        // Only published limits are available without a configured gateway.
        models = [
          ['gpt-5.6-terra', 1050000, 128000],
          ['gpt-5-2025-08-07', 400000, 128000],
          ['gpt-4.1-2025-04-14', 1047576, 32768],
          ['Qwen/Qwen3-8B', 32768, null],
        ].map(([name, context_tokens, max_output_tokens]) =>
          ({name, context_tokens, max_output_tokens, reference: true, enabled: true}));
        draw();
      } else {
        el('status').textContent = error.message || 'Không tải được danh sách model.';
      }
    } finally {
      button.disabled = false;
    }
  }

  function updateFields() {
    const item = models.find(row => row.name === el('name').value.trim());
    const target = el('target');
    const locked = Boolean(item && !item.model && (item.window_limit || item.configured));
    const selected = item?.model || '';
    const targets = models.filter(row => row.context_tokens && !row.model && row !== item);
    target.replaceChildren(new Option('Chọn model đích', ''),
      ...targets.map(row => new Option(row.name, row.name)));
    target.value = selected;
    if (target.selectedIndex === -1) target.value = '';
    el('alias-label').hidden = !item || locked || Boolean(item.model);
    el('alias').checked = Boolean(item?.model);
    toggleAlias();
    const labels = {
      openai: 'OpenAI / ChatGPT (o200k_base)',
      anthropic: 'Anthropic / Claude (qua CLIProxy)',
      qwen: 'Qwen3-8B (tokenizer cục bộ)',
      utf8: 'Ước lượng UTF-8 (2 byte/token)',
      off: 'Tắt đếm'
    };
    const options = item?.count_options || [];
    const method = el('method');
    method.replaceChildren(...options.filter(key => Object.hasOwn(labels, key))
      .map(key => new Option(labels[key], key)));
    const selectedMethod = item?.enabled === false ? 'off' : item?.count_method;
    method.value = selectedMethod === 'auto' && item.tokenizer_ready
      ? (item.name === 'Qwen/Qwen3-8B' ? 'qwen' : 'openai') : selectedMethod;
    if (method.selectedIndex === -1) {
      method.prepend(new Option('Chọn cách đếm token', ''));
      method.value = '';
    }
    el('window').max = item?.window_limit || 2000000;
    el('window').value = item?.model ? '' : item?.context_tokens || '';
    el('window').placeholder = '1 – ' + format(Number(el('window').max));
  }

  function toggleAlias() {
    const alias = el('alias').checked;
    el('target').closest('label').hidden = !alias;
    el('target').required = alias;
    el('target').disabled = !alias;
    if (!alias) el('target').value = '';
    el('window-label').hidden = alias;
    el('window').disabled = alias;
    el('method-label').hidden = alias;
    el('method').disabled = alias;
    el('error').textContent = '';
  }

  function edit(item) {
    adding = !item || !item.configured;
    el('title').textContent = adding ? 'Thêm cấu hình' : 'Sửa cấu hình';
    el('name').value = item?.name || '';
    el('name').readOnly = Boolean(item);
    el('names').replaceChildren(...models.filter(row => !row.configured).map(row => new Option(row.name)));
    el('error').textContent = '';
    updateFields();
    el('editor').showModal();
    if (item) (item.model ? el('target') : el('window')).focus();
  }

  async function save(event) {
    event.preventDefault();
    const name = el('name').value.trim();
    const target = el('target').value;
    const item = models.find(row => row.name === name);
    if (adding && item?.configured) {
      el('error').textContent = 'Đã có cấu hình cho tên này. Chọn Sửa để cập nhật.';
      return;
    }
    if (!item) {
      el('error').textContent = 'Chọn tên có trong danh sách CLIProxy.';
      return;
    }
    const data = { name, revision, model: target || null,
      context_tokens: target ? null : Number(el('window').value),
      enabled: Boolean(target) || el('method').value !== 'off',
      count_method: !target && ['openai', 'utf8', 'anthropic', 'qwen'].includes(el('method').value)
        ? el('method').value : 'auto' };
    el('save').disabled = true;
    try {
      await DataSource.saveModel(data);
      el('editor').close();
      el('search').value = '';
      await show();
      if (models.length) el('status').textContent = 'Đã lưu cấu hình.';
    } catch (error) {
      el('error').textContent = error.message || 'Chưa lưu được cấu hình.';
    } finally {
      el('save').disabled = false;
    }
  }

  function init() {
    const alias = document.createElement('label');
    alias.id = 'models-alias-label';
    alias.innerHTML = '<input type="checkbox" id="models-alias"> Dùng cấu hình của model khác';
    el('target').closest('label').before(alias);
    const method = document.createElement('label');
    method.id = 'models-method-label';
    method.innerHTML = `Cách đếm token
      <select class="input-sm" id="models-method" required></select>`;
    el('enabled-label').replaceWith(method);
    el('refresh').addEventListener('click', show);
    const pager = document.createElement('nav');
    pager.id = 'models-pager';
    pager.hidden = true;
    pager.setAttribute('aria-label', 'Phân trang model');
    pager.innerHTML = `<div class="card-actions">
      <button type="button" class="btn btn-outline btn-sm" id="models-prev">Trước</button>
      <span id="models-range" aria-live="polite"></span>
      <button type="button" class="btn btn-outline btn-sm" id="models-next">Sau</button>
    </div>`;
    el('body').closest('.table-wrapper').after(pager);
    el('prev').addEventListener('click', () => { page -= 1; draw(); });
    el('next').addEventListener('click', () => { page += 1; draw(); });
    el('search').addEventListener('input', () => { page = 1; draw(); });
    el('add').addEventListener('click', () => edit(null));
    el('name').addEventListener('change', updateFields);
    el('alias').addEventListener('change', toggleAlias);
    el('form').addEventListener('submit', save);
    el('cancel').addEventListener('click', () => el('editor').close());
  }

  return { init, show };
})();
