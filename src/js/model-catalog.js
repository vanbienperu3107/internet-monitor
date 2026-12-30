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
  let generation = 0;
  let polling = false;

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
    const body = el('body');
    const existing = new Map(Array.from(body.rows, row => [row.dataset.name, row]));
    const rows = matches.slice(start, start + pageSize).map(item => {
      const state = counterStatus(item);
      const signature = JSON.stringify([editable, state, item]);
      const old = existing.get(item.name);
      if (old?.dataset.signature === signature) return old;
      const row = old || document.createElement('tr');
      row.dataset.name = item.name;
      row.dataset.signature = signature;
      const openEditor = () => edit(models.find(model => model.name === row.dataset.name));
      while (row.cells.length < 6) row.insertCell();
      const name = row.cells[0];
      if (editable && !name.firstElementChild) {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'model-name';
        link.textContent = item.name;
        link.addEventListener('click', openEditor);
        name.replaceChildren(link);
      } else if (!editable) {
        name.textContent = item.name;
      }
      const values = [item.model || '—',
        format(item.context_tokens) + (item.context_tokens && !item.window_limit ? ' (nhập tay)' : ''),
        format(item.max_output_tokens), state];
      values.forEach((value, index) => {
        const cell = row.cells[index + 1];
        if (cell.textContent !== value) cell.textContent = value;
      });
      let button = row.cells[5].firstElementChild;
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-outline btn-sm';
        button.addEventListener('click', openEditor);
        row.cells[5].append(button);
      }
      const label = item.configured ? 'Sửa' : 'Cấu hình';
      if (button.textContent !== label) button.textContent = label;
      button.disabled = !editable;
      return row;
    });
    const retained = new Set(rows);
    for (const row of existing.values()) if (!retained.has(row)) row.remove();
    rows.forEach((row, index) => {
      if (body.rows[index] !== row) body.insertBefore(row, body.rows[index] || null);
    });
    const empty = term ? 'Không tìm thấy model phù hợp.' : 'Chưa có model.';
    el('status').textContent = models.some(item => item.reference)
      ? 'Chưa kết nối gateway. Bảng chỉ hiển thị giới hạn công bố, chưa xác nhận model trên CLIProxy.'
      : rows.length ? (term ? matches.length + '/' + models.length : models.length) + ' model' : empty;
    if (snapshot) {
      const time = new Date(snapshot).toLocaleString('vi-VN');
      el('status').textContent = 'Bản chụp chỉ đọc · ' + time + ' · ' + matches.length + '/' + models.length + ' model';
    }
    el('add').disabled = !editable;
  }

  const fetchCatalog = () => DataSource.fetchJSON('api/v1/model-catalog', { timeout: 12000 });

  function applyCatalog(data) {
    models = data.models;
    snapshot = data.snapshot_at || null;
    revision = data.revision;
    editable = !snapshot && data.editable === true && typeof revision === 'string';
    draw();
  }

  function canPoll() {
    return !document.hidden && document.getElementById('section-models')?.getClientRects().length
      && !el('save').disabled && !el('editor').open && !el('refresh').disabled && !DataSource.isSimulated();
  }

  async function syncVisible() {
    if (polling || !canPoll()) return;
    const version = generation;
    polling = true;
    try {
      const data = await fetchCatalog();
      if (version === generation && canPoll()) applyCatalog(data);
    } catch {
      if (version === generation && canPoll()) {
        editable = false;
        draw();
        el('status').textContent = 'Chưa đồng bộ được. Đang hiển thị danh sách lần tải trước.';
      }
    } finally {
      polling = false;
    }
  }

  async function show() {
    const button = el('refresh');
    if (button.disabled) return;
    generation += 1;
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
      applyCatalog(await fetchCatalog());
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

  let question = 0;
  function resetAnswer() {
    question += 1;
    el('ask').disabled = false;
    el('answer').hidden = true;
    el('answer').textContent = '';
  }

  async function askAI() {
    const name = el('name').value.trim();
    const message = el('answer');
    message.hidden = false;
    if (!models.some(row => row.name === name)) {
      message.textContent = 'Chọn model có trong danh sách trước khi hỏi AI.';
      return;
    }
    const id = ++question;
    el('ask').disabled = true;
    message.textContent = 'AI đang tra thông tin model…';
    try {
      const response = await fetch('api/v1/model-catalog', {
        method: 'POST', headers: {'X-Internet-Monitor': '1', 'Content-Type': 'application/json'},
        body: JSON.stringify({ask_model: name}), signal: AbortSignal.timeout(58000), redirect: 'error'
      });
      const data = await response.json();
      if (id !== question || name !== el('name').value.trim() || !el('editor').open) return;
      if (!response.ok || typeof data.answer !== 'string') throw new Error(data.error || 'AI chưa trả lời được.');
      const filled = [];
      if (!el('alias').checked) {
        for (const [field, value, label] of [['window', data.context_tokens, 'context'], ['output', data.max_output_tokens, 'đầu ra']]) {
          const input = el(field);
          if (input.value || !Number.isSafeInteger(value) || value < 1 || value > Number(input.max)) continue;
          input.value = value;
          input.dispatchEvent(new Event('input'));
          filled.push(label);
        }
      }
      message.textContent = 'AI: ' + data.answer + (filled.length ? ' Đã điền ' + filled.join(' và ') + '. Kiểm tra trước khi lưu.' : '');
    } catch (error) {
      if (id === question) message.textContent = error.message || 'AI chưa trả lời được.';
    } finally {
      if (id === question) el('ask').disabled = false;
    }
  }

  function updateFields() {
    resetAnswer();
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
    el('output').dataset.manual = item?.output_override != null ? '1' : '';
    el('output').value = item?.output_override ?? '';
    updateOutput();
  }

  function updateOutput() {
    const alias = el('alias').checked;
    const item = models.find(row => row.name === (alias ? el('target').value : el('name').value.trim()));
    const input = el('output');
    input.readOnly = alias;
    const windowSize = Number(el('window').value) || Number(el('window').max);
    const ceiling = Math.min(windowSize || 2000000, item?.provider_max_output_tokens || 2000000);
    input.max = alias ? 2000000 : ceiling;
    if (alias) input.value = item?.max_output_tokens ?? '';
    else if (!input.dataset.manual) {
      input.value = item?.provider_max_output_tokens ? ceiling : '';
    }
    input.placeholder = item?.provider_max_output_tokens ? 'Dùng giới hạn mặc định' : 'Chưa có thông tin';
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
    updateOutput();
    el('error').textContent = '';
  }

  function edit(item) {
    generation += 1;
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
    if (!target) {
      const output = el('output');
      data.max_output_tokens = output.dataset.manual && output.value ? Number(output.value) : null;
    }
    el('save').disabled = true;
    try {
      const receipt = await DataSource.saveModel(data);
      el('editor').close();
      if (Array.isArray(receipt?.changed) && Array.isArray(receipt.removed) && receipt.revision) {
        const next = new Map(models.map(row => [row.name, row]));
        for (const key of receipt.removed) next.delete(key);
        for (const row of receipt.changed) next.set(row.name, row);
        models = Array.from(next.values()).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        revision = receipt.revision;
        draw();
        el('status').textContent += ' · Đã lưu cấu hình.';
      } else {
        editable = false;
        draw();
        el('status').textContent = 'Đã lưu. Đang chờ đồng bộ danh sách.';
      }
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
    window.setInterval(syncVisible, 30000);
    document.addEventListener('visibilitychange', syncVisible);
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
    el('alias').addEventListener('change', () => {
      const item = models.find(row => row.name === el('name').value.trim());
      el('output').dataset.manual = item?.output_override != null ? '1' : '';
      el('output').value = item?.output_override ?? '';
      toggleAlias();
    });
    el('target').addEventListener('change', updateOutput);
    el('window').addEventListener('input', updateOutput);
    el('output').addEventListener('input', () => { el('output').dataset.manual = '1'; });
    el('ask').addEventListener('click', askAI);
    el('editor').addEventListener('close', resetAnswer);
    el('alias').addEventListener('change', resetAnswer);
    el('target').addEventListener('change', resetAnswer);
    el('form').addEventListener('submit', save);
    el('cancel').addEventListener('click', () => el('editor').close());
  }

  return { init, show };
})();
