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

  function draw() {
    const term = el('search').value.trim().toLowerCase();
    const matches = models.filter(item => [item.name, item.model].some(
      value => value && value.toLowerCase().includes(term)));
    const rows = matches.map(item => {
      const row = document.createElement('tr');
      const state = item.reference ? 'Tham khảo' : !item.enabled ? 'Đã tắt' : item.tokenizer_ready ? 'Ước lượng' : 'Chưa hỗ trợ';
      for (const value of [item.name, item.model || '—', format(item.context_tokens),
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
    const alias = Boolean(el('target').value);
    el('window-label').hidden = alias;
    el('enabled-label').hidden = alias;
    el('window').disabled = alias;
    el('window').max = item?.window_limit || 2000000;
    el('window').value = item?.context_tokens || '';
    el('enabled').checked = item?.enabled !== false;
  }

  function edit(item) {
    adding = !item || !item.configured;
    el('title').textContent = adding ? 'Thêm cấu hình' : 'Sửa cấu hình';
    el('name').value = item?.name || '';
    el('name').readOnly = Boolean(item);
    el('names').replaceChildren(...models.filter(row => !row.configured).map(row => new Option(row.name)));
    const targets = models.filter(row => row.window_limit && !row.model);
    el('target').replaceChildren(new Option('Dùng model này', ''),
      ...targets.map(row => new Option(row.name, row.name)));
    el('target').value = item?.model || '';
    el('target').disabled = Boolean(item?.window_limit && !item?.model);
    el('error').textContent = '';
    updateFields();
    el('editor').showModal();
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
    if (!target && !item?.window_limit) {
      el('error').textContent = 'Chọn model đích cho alias hoặc chọn model đã hỗ trợ.';
      return;
    }
    const data = { name, revision, model: target || null,
      context_tokens: target ? null : Number(el('window').value),
      enabled: target || el('enabled').checked ? true : false };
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
    el('refresh').addEventListener('click', show);
    el('search').addEventListener('input', draw);
    el('add').addEventListener('click', () => edit(null));
    el('name').addEventListener('change', updateFields);
    el('target').addEventListener('change', updateFields);
    el('form').addEventListener('submit', save);
    el('cancel').addEventListener('click', () => el('editor').close());
  }

  return { init, show };
})();
