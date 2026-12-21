AdminLayout.init({ activePage: 'customers', breadcrumb: 'Customers' });

const { statusBadge, formatCurrency, formatDateTime, skeletonTableRows } = AdminLayout;

let currentPage = 1;
let totalPages = 1;
let searchTerm = '';
let searchTimer = null;
let customers = [];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
    const res = await fetch(`/api/admin/customers?${qs}`);
    const data = await res.json();
    cancelSkeleton();

    if (!data.success || !data.data.length) {
      customers = [];
      tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><i class="fas fa-address-book"></i><p>${
        searchTerm ? 'No customers match your search' : 'No customers yet'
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
document.getElementById('customerSearch').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTerm = e.target.value.trim();
    loadCustomers(1);
  }, 300);
});

loadCustomers(1);