AdminLayout.init({ activePage: 'reports', breadcrumb: 'Export Reports' });

const typeEl  = document.getElementById('reportType');
const fromEl  = document.getElementById('dateFrom');
const toEl    = document.getElementById('dateTo');
const errorEl = document.getElementById('exportError');
const buttons = document.querySelectorAll('[data-format]');

// default: huling 30 araw (Manila time)
const todayStr = (daysAgo = 0) =>
  new Date(Date.now() - daysAgo * 86400000).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Manila',
  });

fromEl.value = todayStr(29);
toEl.value = todayStr(0);

function setBusy(busy, activeBtn) {
  buttons.forEach((b) => {
    b.disabled = busy;
    if (b === activeBtn) {
      b.dataset.label = b.dataset.label || b.innerHTML;
      b.innerHTML = busy
        ? '<i class="fas fa-spinner fa-spin"></i> Exporting...'
        : b.dataset.label;
    }
  });
}

async function exportReport(format, btn) {
  errorEl.textContent = '';

  if (!fromEl.value || !toEl.value) {
    errorEl.textContent = 'Pick a start and end date.';
    return;
  }
  if (fromEl.value > toEl.value) {
    errorEl.textContent = '"From" must be before or equal to "To".';
    return;
  }

  const qs = new URLSearchParams({
    type: typeEl.value,
    format,
    from: fromEl.value,
    to: toEl.value,
  });

  setBusy(true, btn);
  try {
    const res = await fetch(`/api/admin/reports/export?${qs}`);

    if (!res.ok) {
      let msg = 'Export failed. Please try again.';
      try { msg = (await res.json()).message || msg; } catch (e) { /* hindi JSON */ }
      errorEl.textContent = msg;
      return;
    }

    // kunin ang filename galing sa server
    const cd = res.headers.get('Content-Disposition') || '';
    const match = cd.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : `report.${format}`;

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    errorEl.textContent = 'Network error. Please try again.';
  } finally {
    setBusy(false, btn);
  }
}

buttons.forEach((btn) =>
  btn.addEventListener('click', () => exportReport(btn.dataset.format, btn))
);


// ---------- Revenue per service ----------
const revenueBody = document.getElementById('revenueBody');
const revenueSummary = document.getElementById('revenueSummary');
const revenueNote = revenueSummary.textContent.trim();

function revEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadRevenue() {
  if (!fromEl.value || !toEl.value || fromEl.value > toEl.value) return;

  revenueBody.innerHTML = AdminLayout.skeletonTableRows(6, 4);
  try {
    const qs = new URLSearchParams({ from: fromEl.value, to: toEl.value });
    const res = await fetch(`/api/admin/reports/revenue-by-service?${qs}`);
    const data = await res.json();

    if (!data.success) {
      revenueBody.innerHTML = `<tr><td colspan="6"><div class="empty-state"><i class="fas fa-exclamation-triangle"></i><p>${revEscape(data.message || 'Failed to load revenue')}</p></div></td></tr>`;
      return;
    }

    const { services, total_revenue, total_bookings, total_estimated, total_balance } = data.data;
    revenueSummary.textContent =
      `${AdminLayout.formatCurrency(total_revenue)} collected of ${AdminLayout.formatCurrency(total_estimated)} est. total from ${total_bookings} booking${total_bookings === 1 ? '' : 's'}, ${AdminLayout.formatCurrency(total_balance)} still unpaid. ${revenueNote}`;

    if (!services.length) {
      revenueBody.innerHTML = `<tr><td colspan="6"><div class="empty-state"><i class="fas fa-chart-pie"></i><p>No collected payments in this date range</p></div></td></tr>`;
      return;
    }

    revenueBody.innerHTML = services.map((s) => `
      <tr>
        <td><strong>${revEscape(s.service_name)}</strong></td>
        <td>${s.bookings}</td>
        <td>${AdminLayout.formatCurrency(s.estimated_total)}</td>
        <td><strong style="color:#10b981">${AdminLayout.formatCurrency(s.revenue)}</strong></td>
        <td>${s.balance > 0
          ? `<strong style="color:var(--color-admin-warning)">${AdminLayout.formatCurrency(s.balance)}</strong>`
          : '-'}</td>
        <td>
          <div style="display:flex;align-items:center;gap:8px;">
            <div style="flex:1;height:6px;border-radius:3px;background:var(--color-admin-dark-3);">
              <div style="width:${s.share}%;height:100%;border-radius:3px;background:#10b981;"></div>
            </div>
            <span style="font-size:12px;min-width:44px;text-align:right;">${s.share}%</span>
          </div>
        </td>
      </tr>`).join('');
  } catch (err) {
    console.error('Load revenue error:', err);
    revenueBody.innerHTML = `<tr><td colspan="6"><div class="empty-state"><i class="fas fa-exclamation-triangle"></i><p>Failed to load revenue</p></div></td></tr>`;
  }
}

fromEl.addEventListener('change', loadRevenue);
toEl.addEventListener('change', loadRevenue);
loadRevenue();