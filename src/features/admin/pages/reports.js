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