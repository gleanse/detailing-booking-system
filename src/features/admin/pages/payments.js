AdminLayout.init({ activePage: 'payments', breadcrumb: 'Payments' });

const { statusBadge, formatCurrency, formatDateTime, skeletonTableRows } = AdminLayout;
const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };

let currentPage = 1;
let totalPages  = 1;

function renderPager(pagination) {
  const wrap = document.getElementById('paymentsPager');
  if (!wrap) return;
  totalPages = pagination.totalPages;
  currentPage = pagination.page;
  wrap.style.display = pagination.totalRows > pagination.pageSize ? 'flex' : 'none';
  setText('pagerInfo', `Page ${currentPage} of ${totalPages} (${pagination.totalRows} records)`);
  document.getElementById('pagerPrev').disabled = currentPage <= 1;
  document.getElementById('pagerNext').disabled = currentPage >= totalPages;
}

async function loadPayments(page = 1) {
  const tbody = document.getElementById('paymentsTableBody');

  const cancelSkeleton = AdminLayout.delayedSkeleton(() => {
    tbody.innerHTML = skeletonTableRows(8, 6);
  });

  try {
    const res  = await fetch(`/api/admin/payments?page=${page}`);
    const data = await res.json();
    cancelSkeleton();
    if (!data.success || !data.data.length) {
      tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><i class="fas fa-receipt"></i><p>No payment records</p></div></td></tr>`;
      renderPager(data.pagination || { page: 1, pageSize: 20, totalRows: 0, totalPages: 1 });
      return;
    }

    tbody.innerHTML = data.data.map(p => {
      const cancelled = p.booking_status === 'cancelled';

      const statusCell = (cancelled && p.status === 'paid')
        ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">${statusBadge(p.status)}<span class="status-badge status-pending">Needs refund</span></div>`
        : statusBadge(p.status);

      return `
        <tr>
          <td><strong>${p.reference_code || '-'}</strong></td>
         <td>${safeHtml(p.guest_name || p.user_name || '-')}</td>
          <td>${formatCurrency(p.amount)}</td>
          <td><strong style="color:#10b981">${formatCurrency(p.amount_paid)}</strong></td>
          <td>${!cancelled && p.remaining_balance > 0
            ? `<strong style="color:var(--color-admin-warning)">${formatCurrency(p.remaining_balance)}</strong>`
            : '-'}</td>
          <td>${p.is_fully_paid
            ? '<span class="status-badge status-confirmed">Paid in full</span>'
            : (p.status === 'paid' && Number(p.amount_paid) > 0)
              ? '<span class="status-badge status-pending">Down Payment</span>'
              : '-'}</td>
          <td>${statusCell}</td>
          <td>${formatDateTime(p.paid_at)}</td>
        </tr>`;
    }).join('');

    // totals galing sa server (lahat ng records, hindi lang sa page na ito)
    setText('statPaidTotal',   formatCurrency(data.totals.paid));
    setText('statUnpaidTotal', formatCurrency(data.totals.balance));
    setText('statPaidToday',   formatCurrency(data.totals.today));
    setText('statPaidMonth',   formatCurrency(data.totals.month));
    renderPager(data.pagination);
  } catch (err) {
    cancelSkeleton();
    console.error('Load payments error:', err);
    tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><i class="fas fa-exclamation-triangle"></i><p>Failed to load payments</p></div></td></tr>`;
  }
}

document.getElementById('pagerPrev')?.addEventListener('click', () => {
  if (currentPage > 1) loadPayments(currentPage - 1);
});
document.getElementById('pagerNext')?.addEventListener('click', () => {
  if (currentPage < totalPages) loadPayments(currentPage + 1);
});

loadPayments();
