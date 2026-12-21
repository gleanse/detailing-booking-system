AdminLayout.init({ activePage: 'customers', breadcrumb: 'Customers' });

const { statusBadge, formatCurrency, formatDateTime, skeletonTableRows } = AdminLayout;

let currentPage = 1;
let totalPages = 1;
let searchTerm = '';
let filterValue = '';
let openCustomerId = null;
let openCustomerBlocked = false;
let searchTimer = null;
let customers = [];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function customerBadges(c) {
  const badges = [];
  if (c.is_blocked) {
    badges.push('<span class="status-badge status-cancelled"><i class="fas fa-ban"></i>Blocked</span>');
  }
  if (c.no_shows >= 2) {
    badges.push('<span class="status-badge status-pending"><i class="fas fa-user-slash"></i>Repeat no-show</span>');
  }
  return badges.length
    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">${badges.join('')}</div>`
    : '';
}

function renderPager(p) {
  const wrap = document.getElementById('customersPager');
  totalPages = p.totalPages;
  currentPage = p.page;
  wrap.style.display = p.totalRows > p.pageSize ? 'flex' : 'none';
  document.getElementById('pagerInfo').textContent =
    `Page ${currentPage} of ${totalPages} (${p.totalRows} customers)`;
  document.getElementById('pagerPrev').disabled = currentPage <= 1;
  document.getElementById('pagerNext').disabled = currentPage >= totalPages;
}

async function loadCustomers(page = 1) {
  const tbody = document.getElementById('customersTableBody');
  const cancelSkeleton = AdminLayout.delayedSkeleton(() => {
    tbody.innerHTML = skeletonTableRows(8, 6);
  });

  try {
    const qs = new URLSearchParams({ page });
    if (searchTerm) qs.set('search', searchTerm);
    if (filterValue) qs.set('filter', filterValue);
    const res = await fetch(`/api/admin/customers?${qs}`);
    const data = await res.json();
    cancelSkeleton();

    if (!data.success || !data.data.length) {
      customers = [];
      tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><i class="fas fa-address-book"></i><p>${
        searchTerm || filterValue ? 'No customers match your search' : 'No customers yet'
      }</p></div></td></tr>`;
      renderPager(data.pagination || { page: 1, pageSize: 20, totalRows: 0, totalPages: 1 });
      return;
    }

    customers = data.data;
    tbody.innerHTML = customers.map((c, i) => `
      <tr class="customer-row" data-index="${i}" style="cursor:pointer;">
        <td>
          <strong>${escapeHtml(c.name)}</strong><br>
          <span style="font-size:12px;color:var(--color-admin-muted);">${escapeHtml(c.email)}</span>
          ${customerBadges(c)}
        </td>
        <td>${escapeHtml(c.phone || '-')}</td>
        <td>${c.total_bookings}</td>
        <td>${c.completed}</td>
        <td>${c.cancelled}</td>
        <td>${c.no_shows > 0
          ? `<strong style="color:var(--color-admin-warning)">${c.no_shows}</strong>`
          : '0'}</td>
        <td><strong style="color:#10b981">${formatCurrency(c.total_spent)}</strong></td>
        <td>${c.last_booked ? formatDateTime(c.last_booked) : '-'}</td>
      </tr>`).join('');
    renderPager(data.pagination);
  } catch (err) {
    cancelSkeleton();
    console.error('Load customers error:', err);
    tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><i class="fas fa-exclamation-triangle"></i><p>Failed to load customers</p></div></td></tr>`;
  }
}

async function openCustomer(id) {
  const modal = document.getElementById('customerModal');
  const body = document.getElementById('customerBookings');
  openCustomerId = id;
  resetBlockUi();
  document.getElementById('customerModalTitle').textContent = 'Customer';
  document.getElementById('customerModalInfo').textContent = '';
  document.getElementById('customerModalNote').textContent = '';
  body.innerHTML = `<tr><td colspan="5"><div class="empty-state"><i class="fas fa-spinner fa-spin"></i><p>Loading...</p></div></td></tr>`;
  modal.style.display = 'flex';

  try {
    const res = await fetch(`/api/admin/customers/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!data.success) {
      body.innerHTML = `<tr><td colspan="5"><div class="empty-state"><i class="fas fa-exclamation-triangle"></i><p>${escapeHtml(data.message || 'Failed to load customer')}</p></div></td></tr>`;
      return;
    }
    const c = data.data;
    document.getElementById('customerModalTitle').textContent = c.name;
    document.getElementById('customerModalInfo').textContent =
      `${c.email}${c.phone ? ' • ' + c.phone : ''} • ${c.total_bookings} bookings • ${c.no_shows} no-shows • ${formatCurrency(c.total_spent)} spent`;

    renderBlockUi(c);

    if (!c.bookings.length) {
      body.innerHTML = `<tr><td colspan="5"><div class="empty-state"><i class="fas fa-calendar-times"></i><p>No bookings yet</p></div></td></tr>`;
      return;
    }
    body.innerHTML = c.bookings.map((b) => `
      <tr>
        <td><strong>${escapeHtml(b.reference_code || '-')}</strong></td>
        <td>${escapeHtml(b.service_name || '-')}${b.variant_name ? `<br><span style="font-size:12px;color:var(--color-admin-muted);">${escapeHtml(b.variant_name)}</span>` : ''}</td>
        <td>${escapeHtml(b.booking_date || '-')}</td>
        <td>${statusBadge(b.booking_status === 'cancelled' ? 'cancelled' : b.status)}</td>
        <td>${formatCurrency(b.amount_paid)}</td>
      </tr>`).join('');
    if (c.total_bookings > c.bookings.length) {
      document.getElementById('customerModalNote').textContent =
        `Showing the latest ${c.bookings.length} bookings.`;
    }
  } catch (err) {
    console.error('Load customer error:', err);
    body.innerHTML = `<tr><td colspan="5"><div class="empty-state"><i class="fas fa-exclamation-triangle"></i><p>Failed to load customer</p></div></td></tr>`;
  }
}

function resetBlockUi() {
  openCustomerBlocked = false;
  document.getElementById('customerBlockBtn').style.display = 'none';
  document.getElementById('customerBlockInfo').style.display = 'none';
  document.getElementById('blockForm').style.display = 'none';
  document.getElementById('blockReason').value = '';
  document.getElementById('blockError').textContent = '';
}

function renderBlockUi(c) {
  openCustomerBlocked = c.is_blocked;
  const btn = document.getElementById('customerBlockBtn');
  const info = document.getElementById('customerBlockInfo');
  document.getElementById('blockForm').style.display = 'none';
  btn.style.display = '';
  btn.innerHTML = c.is_blocked
    ? '<i class="fas fa-unlock"></i> Unblock customer'
    : '<i class="fas fa-ban"></i> Block customer';
  if (c.is_blocked) {
    info.style.display = '';
    info.textContent = `Blocked from online booking${c.blocked_at ? ' since ' + formatDateTime(c.blocked_at) : ''}. Reason: ${c.blocked_reason || '-'}`;
  } else {
    info.style.display = 'none';
  }
}

async function setBlocked(blocked, reason) {
  const errorEl = document.getElementById('blockError');
  const confirmBtn = document.getElementById('blockConfirm');
  const blockBtn = document.getElementById('customerBlockBtn');
  errorEl.textContent = '';
  confirmBtn.disabled = true;
  blockBtn.disabled = true;
  try {
    const res = await fetch(`/api/admin/customers/${encodeURIComponent(openCustomerId)}/block`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked, reason }),
    });
    const data = await res.json();
    if (!data.success) {
      errorEl.textContent = data.message || 'Failed. Please try again.';
      if (!blocked) alert(data.message || 'Failed. Please try again.');
      return;
    }
    await openCustomer(openCustomerId);
    loadCustomers(currentPage);
  } catch (err) {
    console.error('Block customer error:', err);
    errorEl.textContent = 'Network error. Please try again.';
  } finally {
    confirmBtn.disabled = false;
    blockBtn.disabled = false;
  }
}

document.getElementById('customerBlockBtn').addEventListener('click', () => {
  if (openCustomerBlocked) {
    setBlocked(false, '');
  } else {
    document.getElementById('blockForm').style.display = 'block';
    document.getElementById('customerBlockBtn').style.display = 'none';
    document.getElementById('blockReason').focus();
  }
});
document.getElementById('blockCancel').addEventListener('click', () => {
  document.getElementById('blockForm').style.display = 'none';
  document.getElementById('blockError').textContent = '';
  document.getElementById('customerBlockBtn').style.display = '';
});
document.getElementById('blockConfirm').addEventListener('click', () => {
  const reason = document.getElementById('blockReason').value.trim();
  if (reason.length < 3) {
    document.getElementById('blockError').textContent = 'Please enter a reason (at least 3 characters).';
    return;
  }
  setBlocked(true, reason);
});

function closeCustomerModal() {
  document.getElementById('customerModal').style.display = 'none';
}

document.getElementById('customersTableBody').addEventListener('click', (e) => {
  const row = e.target.closest('tr.customer-row');
  if (row && customers[row.dataset.index]) openCustomer(customers[row.dataset.index].id);
});
document.getElementById('customerModalClose').addEventListener('click', closeCustomerModal);
document.getElementById('customerModalDone').addEventListener('click', closeCustomerModal);
document.getElementById('customerModal').addEventListener('click', (e) => {
  if (e.target.id === 'customerModal') closeCustomerModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeCustomerModal();
});
document.getElementById('pagerPrev').addEventListener('click', () => {
  if (currentPage > 1) loadCustomers(currentPage - 1);
});
document.getElementById('pagerNext').addEventListener('click', () => {
  if (currentPage < totalPages) loadCustomers(currentPage + 1);
});
document.getElementById('customerFilter').addEventListener('change', (e) => {
  filterValue = e.target.value;
  loadCustomers(1);
});
document.getElementById('customerSearch').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTerm = e.target.value.trim();
    loadCustomers(1);
  }, 300);
});

loadCustomers(1);