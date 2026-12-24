(() => {
  const from = document.getElementById('dateFrom');
  const to = document.getElementById('dateTo');
  let chart;

  document.getElementById('app').insertAdjacentHTML('beforeend', `
    <div class="card mt-6">
      <div class="card-header">
        <div class="card-title"><i class="fas fa-chart-line"></i> Sales</div>
        <select id="salesGroup">
          <option value="day">Daily</option>
          <option value="month">Monthly</option>
        </select>
      </div>
      <p id="salesTotal" style="padding:0 20px;font-size:13px;color:var(--color-admin-muted);"></p>
      <div style="position:relative;height:260px;padding:0 20px 20px;"><canvas id="salesChart"></canvas></div>
    </div>
    <div class="card mt-6">
      <div class="card-header">
        <div class="card-title"><i class="fas fa-ban"></i> Cancelled, No-show, Refunded</div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Type</th><th>Count</th><th>Amount</th></tr></thead>
          <tbody id="lostBody"></tbody>
        </table>
      </div>
    </div>`);

  const group = document.getElementById('salesGroup');

  async function loadSales() {
    const params = new URLSearchParams({ group: group.value });
    if (from.value) params.set('from', from.value);
    if (to.value) params.set('to', to.value);

    const totalEl = document.getElementById('salesTotal');
    const body = document.getElementById('lostBody');
    try {
      const res = await fetch('/api/admin/reports/sales?' + params);
      const json = await res.json();
      if (!json.success) throw new Error(json.message);
      const { trend, cancelled, no_show, refunded } = json.data;
      const peso = AdminLayout.formatCurrency;

      totalEl.textContent = 'Total sales: ' + peso(trend.reduce((sum, r) => sum + r.total, 0));
      body.innerHTML = [
        ['Cancelled (hindi pa na-refund)', cancelled],
        ['No-show (down payment na naiwan)', no_show],
        ['Refunded', refunded],
      ].map(([label, v]) => `<tr><td>${label}</td><td>${v.count}</td><td>${peso(v.amount)}</td></tr>`).join('');

      chart?.destroy();
      chart = new Chart(document.getElementById('salesChart'), {
        type: 'bar',
        data: {
          labels: trend.map((r) => r.period),
          datasets: [{ data: trend.map((r) => r.total), backgroundColor: '#dc2626', borderRadius: 4 }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: { x: { ticks: { maxTicksLimit: 8 } }, y: { beginAtZero: true } },
        },
      });
    } catch (err) {
      totalEl.textContent = err.message || 'Failed to load sales.';
      body.innerHTML = '';
    }
  }

  [from, to, group].forEach((el) => el.addEventListener('change', loadSales));
  loadSales();
})();