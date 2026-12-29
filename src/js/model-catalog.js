'use strict';

const ModelCatalogView = (() => {
  const number = new Intl.NumberFormat('vi-VN');
  const format = value => Number.isSafeInteger(value) && value > 0 ? number.format(value) : '—';

  async function show() {
    const button = document.getElementById('models-refresh');
    const status = document.getElementById('models-status');
    const body = document.getElementById('models-body');
    if (button.disabled) return;
    body.replaceChildren();
    if (DataSource.isSimulated()) {
      status.textContent = 'Cần kết nối gateway để xem danh sách model.';
      return;
    }
    button.disabled = true;
    status.textContent = 'Đang tải…';
    try {
      const { models } = await DataSource.fetchJSON('api/v1/model-catalog', { timeout: 12000 });
      const rows = models.map(model => {
        const row = document.createElement('tr');
        const state = !model.enabled ? 'Đã tắt' : model.tokenizer_ready ? 'Ước lượng' : 'Chưa hỗ trợ';
        for (const value of [model.name, model.model || '—', format(model.context_tokens),
                             format(model.max_output_tokens), state]) {
          row.insertCell().textContent = value;
        }
        return row;
      });
      body.replaceChildren(...rows);
      status.textContent = rows.length ? '' : 'CLIProxy chưa trả về model nào.';
    } catch (error) {
      status.textContent = error.message || 'Không tải được danh sách model.';
    } finally {
      button.disabled = false;
    }
  }

  function init() {
    document.getElementById('models-refresh').addEventListener('click', show);
  }

  return { init, show };
})();
