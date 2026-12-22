function safeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

(() => {
  const originalFetch = window.fetch;
  let redirecting = false;

  window.fetch = async (...args) => {
    const res = await originalFetch(...args);
    if (
      res.status === 401 &&
      !redirecting &&
      !window.location.pathname.startsWith('/auth/login')
    ) {
      redirecting = true;
      window.location.href = '/auth/login';
    }
    return res;
  };
})();

const AdminLayout = (() => {

  const NAV_SECTIONS = [
    {
      label: 'Overview',
      items: [
        { page: 'dashboard',    icon: 'fas fa-th-large',       label: 'Dashboard' },
        { page: 'bookings',     icon: 'fas fa-calendar-check', label: 'Bookings', badge: true },
        { page: 'walkins',      icon: 'fas fa-walking',        label: 'Walk-ins' },
      ]
    },
    {
      label: 'Manage',
      items: [
        { page: 'services',     icon: 'fas fa-spray-can',      label: 'Services' },
        { page: 'availability', icon: 'fas fa-calendar-alt',   label: 'Availability' },
        { page: 'customers',    icon: 'fas fa-address-book',   label: 'Customers' },
        { page: 'staff',        icon: 'fas fa-users',          label: 'User' },
        { page: 'reschedule', icon: 'fas fa-calendar-alt', label: 'Reschedule' },
      ]
    },
    {
      label: 'Reports',
      items: [
        { page: 'payments',     icon: 'fas fa-money-bill-wave', label: 'Payments' },
        { page: 'audit',        icon: 'fas fa-clipboard-list',  label: 'Audit Logs' },
      { page: 'reports',      icon: 'fas fa-file-export',     label: 'Export Reports' }, 
      ]
    },
  ];

  function buildSidebar(activePage) {
    const navHTML = NAV_SECTIONS.map(section => `
      <div class="nav-section">
        <span class="nav-label">${section.label}</span>
        ${section.items.map(item => `
          <a href="/admin/${item.page}" class="nav-item ${item.page === activePage ? 'active' : ''}">
            <i class="${item.icon}"></i>
            <span>${item.label}</span>
            ${item.badge ? `<span class="nav-badge" id="pendingBadge">0</span>` : ''}
          </a>
        `).join('')}
      </div>
    `).join('');

    return `
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-header">
          <div class="sidebar-logo"><img src="/Images/herco-logo.jpeg" alt="Herco logo"></div>
          <div class="sidebar-brand">
            <span class="sidebar-brand-name">HERCO</span>
            <span class="sidebar-brand-sub">Admin Panel</span>
          </div>
        </div>
        <nav class="sidebar-nav">${navHTML}</nav>
        <div class="sidebar-footer">
          <div class="user-info">
            <div class="user-avatar" id="userAvatar">A</div>
            <div class="user-details">
              <span class="user-name" id="userName">Admin</span>
              <span class="user-role" id="userRole">Administrator</span>
            </div>
            <button class="logout-btn" id="logoutBtn" title="Logout">
              <i class="fas fa-sign-out-alt"></i>
            </button>
          </div>
        </div>
      </aside>
    `;
  }

  function buildTopbar(breadcrumb) {
    return `
      <header class="topbar">
        <div class="topbar-left">
          <button class="menu-toggle" id="menuToggle"><i class="fas fa-bars"></i></button>
          <div class="breadcrumb">${breadcrumb}</div>
        </div>
        <div class="topbar-right">
          <div class="topbar-date" id="topbarDate"></div>

          <!-- Notification Button -->
          <div class="notif-wrap" id="notifWrap">
            <button class="topbar-btn" id="notifBtn" title="Notifications">
              <i class="fas fa-bell"></i>
              <span class="notif-dot hidden" id="notifDot"></span>
            </button>

            <!-- Dropdown Panel -->
            <div class="notif-panel hidden" id="notifPanel">
              <div class="notif-panel-header">
                <span class="notif-panel-title"><i class="fas fa-bell"></i> Notifications</span>
                <button class="notif-refresh-btn" id="notifRefresh" title="Refresh">
                  <i class="fas fa-sync-alt"></i>
                </button>
              </div>
              <div class="notif-list" id="notifList">
                <div class="notif-loading">
                  <i class="fas fa-spinner fa-spin"></i> Loading...
                </div>
              </div>
              <div class="notif-panel-footer">
                <a href="/admin/bookings" class="notif-view-all">View all bookings <i class="fas fa-arrow-right"></i></a>
              </div>
            </div>
          </div>

        </div>
      </header>
    `;
  }

  function initDateTime() {
    function update() {
      const now = new Date();
      const dateEl = document.getElementById('topbarDate');
      if (dateEl) dateEl.textContent = now.toLocaleDateString('en-PH', {
     timeZone: 'Asia/Manila',
     weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
     });
    }
    update();
    setInterval(update, 60000);
  }

  async function initUserInfo() {
    try {
      const res  = await fetch('/api/auth/me');
      const data = await res.json();
      if (data.success && data.user) {
        const u = data.user;
        const el = (id) => document.getElementById(id);
        if (el('userName'))   el('userName').textContent   = u.name || 'Admin';
        if (el('userRole'))   el('userRole').textContent   = u.role || 'Administrator';
        if (el('userAvatar')) el('userAvatar').textContent = (u.name || 'A')[0].toUpperCase();
        if (el('greetingName')) el('greetingName').textContent = (u.name || 'Admin').split(' ')[0];
      }
    } catch (err) {
      console.warn('Could not load user info:', err.message);
    }
  }

    function initLogout() {
    const btn = document.getElementById('logoutBtn');
    if (!btn) return;

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay hidden';
    overlay.id = 'logoutModal';
    overlay.innerHTML = `
      <div class="logout-modal">
        <h4>Log out?</h4>
        <p>Are you sure you want to log out of your account?</p>
        <div class="logout-actions">
          <button class="lm-btn lm-cancel" id="logoutCancel">Cancel</button>
          <button class="lm-btn lm-confirm" id="logoutConfirm">Logout</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const open  = () => overlay.classList.remove('hidden');
    const close = () => overlay.classList.add('hidden');

    btn.addEventListener('click', open);
    overlay.querySelector('#logoutCancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

    overlay.querySelector('#logoutConfirm').addEventListener('click', async (e) => {
      const confirmBtn = e.currentTarget;
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Logging out...';
      try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (_) {}
      window.location.href = '/auth/login';
    });
  }

  function initMobileMenu() {
    const sidebar    = document.getElementById('sidebar');
    const menuToggle = document.getElementById('menuToggle');
    menuToggle?.addEventListener('click', () => sidebar.classList.toggle('open'));
    document.addEventListener('click', (e) => {
      if (window.innerWidth <= 768 && sidebar.classList.contains('open')) {
        if (!sidebar.contains(e.target) && !menuToggle.contains(e.target)) {
          sidebar.classList.remove('open');
        }
      }
    });
  }

  async function initPendingBadge() {
    try {
      const res  = await fetch('/api/admin/stats/today');
      const data = await res.json();
      const badge = document.getElementById('pendingBadge');
      if (badge && data.success) badge.textContent = data.data.pending || 0;
    } catch (_) {}
  }

  //  NOTIFICATIONS 
  function initNotifications() {
    const btn      = document.getElementById('notifBtn');
    const panel    = document.getElementById('notifPanel');
    const dot      = document.getElementById('notifDot');
    const refresh  = document.getElementById('notifRefresh');
    const notifWrap = document.getElementById('notifWrap');

    if (!btn || !panel) return;

    // Toggle panel
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = panel.classList.contains('hidden');
      if (isHidden) {
        panel.classList.remove('hidden');
        loadNotifications();
      } else {
        panel.classList.add('hidden');
      }
    });

    // Refresh button
    refresh?.addEventListener('click', (e) => {
      e.stopPropagation();
      refresh.classList.add('spinning');
      loadNotifications().finally(() => {
        setTimeout(() => refresh.classList.remove('spinning'), 400);
      });
    });

    // Close when clicking outside
    document.addEventListener('click', (e) => {
      if (!notifWrap.contains(e.target)) {
        panel.classList.add('hidden');
      }
    });

    // Auto-load count on init (for the dot indicator)
    loadNotificationCount();

    // Refresh count every 60 seconds
    setInterval(loadNotificationCount, 60000);
  }

  async function loadNotificationCount() {
    try {
      const res  = await fetch('/api/admin/notifications/count');
      const data = await res.json();
      const dot  = document.getElementById('notifDot');
      if (dot && data.success) {
        if (data.count > 0) {
          dot.classList.remove('hidden');
        } else {
          dot.classList.add('hidden');
        }
      }
    } catch (_) {}
  }

    async function loadNotifications() {
    const list = document.getElementById('notifList');
    if (!list) return;

    list.innerHTML = `<div class="notif-loading"><i class="fas fa-spinner fa-spin"></i> Loading...</div>`;

    try {
      const res  = await fetch('/api/admin/notifications/list');
      const data = await res.json();

      if (!data.success) {
        list.innerHTML = `<div class="notif-empty"><i class="fas fa-exclamation-triangle"></i><p>Failed to load notifications</p></div>`;
        return;
      }

      const { pending, pickup, newBookings, expired } = data.data;
      const total = (pending?.length || 0) + (pickup?.length || 0) + (newBookings?.length || 0) + (expired?.length || 0);

      // Update dot
      const dot = document.getElementById('notifDot');
      if (dot) {
        if (total > 0) dot.classList.remove('hidden');
        else           dot.classList.add('hidden');
      }

      if (total === 0) {
        list.innerHTML = `<div class="notif-empty"><i class="fas fa-check-circle"></i><p>All caught up!<br>No pending actions.</p></div>`;
        return;
      }

      const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[c]));

      const notifItem = (b, iconClass, icon, line) => {
        const ref = b.reference_code || '';
        const href = ref
          ? `/admin/bookings?ref=${encodeURIComponent(ref)}`
          : '/admin/bookings';
        return `
          <a href="${href}" class="notif-item notif-link">
            <div class="notif-icon ${iconClass}"><i class="${icon}"></i></div>
            <div class="notif-content">
              <strong>${esc(b.guest_name || 'Guest')}</strong>
              <p>${line}</p>
              <span class="notif-ref">${esc(ref)}</span>
            </div>
          </a>`;
      };

      let html = '';

      // New bookings today
      if (newBookings?.length) {
        html += `<div class="notif-section-label"><i class="fas fa-calendar-plus" style="margin-right:5px;color:#10b981"></i> New Today <span class="notif-count-badge">${newBookings.length}</span></div>`;
        html += newBookings.map(b => notifItem(
          b, 'new-booking', 'fas fa-calendar-check',
          `${esc(b.service_name || '-')} ${b.variant_name ? `(${esc(b.variant_name)})` : ''}`
        )).join('');
      }

      // Pending bookings (not yet started)
      if (pending?.length) {
        html += `<div class="notif-section-label"><i class="fas fa-clock" style="margin-right:5px;color:#f59e0b"></i> Pending Action <span class="notif-count-badge" style="background:#f59e0b">${pending.length}</span></div>`;
        html += pending.map(b => notifItem(
          b, 'pending', 'fas fa-clock',
          'Waiting to be marked In Progress'
        )).join('');
      }

      // Done - waiting for pickup
      if (pickup?.length) {
        html += `<div class="notif-section-label"><i class="fas fa-motorcycle" style="margin-right:5px;color:#3b82f6"></i> Ready for Pickup <span class="notif-count-badge" style="background:#3b82f6">${pickup.length}</span></div>`;
        html += pickup.map(b => notifItem(
          b, 'pickup', 'fas fa-motorcycle',
          `${esc(b.service_name || '-')} - Done, awaiting pickup`
        )).join('');
      }

      // Expired bookings today
      if (expired?.length) {
        html += `<div class="notif-section-label"><i class="fas fa-times-circle" style="margin-right:5px;color:#ef4444"></i> Expired Today <span class="notif-count-badge">${expired.length}</span></div>`;
        html += expired.map(b => notifItem(
          b, 'expired', 'fas fa-times-circle',
          'Booking expired without payment'
        )).join('');
      }

      list.innerHTML = html;

    } catch (err) {
      console.error('Load notifications error:', err);
      list.innerHTML = `<div class="notif-empty"><i class="fas fa-exclamation-triangle"></i><p>Failed to load</p></div>`;
    }
  }

  function initFavicon() {
    let link = document.querySelector("link[rel~='icon']");
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    link.href = '/Images/herco-logo.jpeg';
  }
  
  function init({ activePage, breadcrumb }) {
    const app = document.getElementById('app');
    const wrapper = document.createElement('div');
    wrapper.className = 'layout-wrapper';
    wrapper.innerHTML = buildSidebar(activePage) + `
      <div class="main-wrap">
        ${buildTopbar(breadcrumb)}
        <main class="content" id="mainContent"></main>
      </div>
    `;

    document.body.insertBefore(wrapper, app);
    document.getElementById('mainContent').appendChild(app);

    initDateTime();
    initFavicon();    
    initUserInfo();
    initLogout();
    initMobileMenu();
    initPendingBadge();
    setInterval(initPendingBadge, 30000);
    initNotifications();
  }

  // Shared helpers
  function statusBadge(status) {
    const icons = {
      pending:     'fas fa-clock',
      in_progress: 'fas fa-tools',
      done:        'fas fa-check-circle',
      picked_up:   'fas fa-motorcycle',
      confirmed:   'fas fa-check',
      expired:     'fas fa-times-circle',
      locked:      'fas fa-lock',
      paid:        'fas fa-check-circle',
      unpaid:      'fas fa-times-circle',
      failed:      'fas fa-ban',
      admin:       'fas fa-user-shield',
      staff:       'fas fa-user-cog',
      cancelled:   'fas fa-ban',
      no_show:     'fas fa-user-slash',
      refunded:    'fas fa-undo',
    };
    const icon = icons[status] || 'fas fa-circle';
    return `<span class="status-badge status-${status}"><i class="${icon}"></i>${status.replace('_', ' ')}</span>`;
  }

  function formatCurrency(amount) {
    return '₱' + Number(amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 });
  }

  function formatDate(dateStr) {
    if (!dateStr) return '-';
    return new Date(dateStr).toLocaleDateString('en-PH', {
  timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric'
});
  }

  function formatDateTime(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
return d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })
  + ' ' + d.toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' });
  }

  // SKELETON HELPERS
function skeletonTableRows(colCount, rowCount = 5) {
  const cell = (w) => `<td><div class="skeleton skeleton-text" style="width:${w}"></div></td>`;
  const widths = ['70%', '90%', '60%', '50%', '40%', '55%', '65%', '30%'];
  let rows = '';
  for (let i = 0; i < rowCount; i++) {
    rows += `<tr class="skeleton-row">${
      Array.from({ length: colCount }, (_, c) => cell(widths[c % widths.length])).join('')
    }</tr>`;
  }
  return rows;
}

function skeletonCards(count = 3) {
  let cards = '';
  for (let i = 0; i < count; i++) {
    cards += `
      <div class="service-card skeleton-card">
        <div class="service-card-header">
          <div class="skeleton skeleton-text" style="width:50%;height:18px;"></div>
        </div>
        <div class="service-card-body">
          <div class="skeleton skeleton-text" style="width:90%"></div>
          <div class="skeleton skeleton-text" style="width:75%"></div>
        </div>
      </div>`;
  }
  return cards;
}

function skeletonListItems(count = 3) {
  let items = '';
  for (let i = 0; i < count; i++) {
    items += `
      <div class="rs-bk-item" style="pointer-events:none;">
        <div class="skeleton" style="width:18px;height:18px;border-radius:4px;flex-shrink:0;"></div>
        <div class="rs-bk-info" style="flex:1;">
          <div class="skeleton skeleton-text" style="width:60%;height:14px;"></div>
          <div class="skeleton skeleton-text" style="width:80%;height:12px;margin-top:6px;"></div>
        </div>
      </div>`;
  }
  return items;
}

function skeletonStats(count = 4) {
  let stats = '';
  for (let i = 0; i < count; i++) {
    stats += `
      <div class="stat-card">
        <div class="skeleton" style="width:40px;height:40px;border-radius:10px;"></div>
        <div class="stat-info">
          <div class="skeleton skeleton-text" style="width:50px;height:24px;"></div>
          <div class="skeleton skeleton-text" style="width:80px;margin-top:6px;"></div>
        </div>
      </div>`;
  }
  return stats;
}

function delayedSkeleton(renderSkeletonFn, delay = 200) {
  const timer = setTimeout(renderSkeletonFn, delay);
  return () => clearTimeout(timer);
}

  // babala kapag hindi ngayon ang araw ng booking
  function dateWarning(bookingDate) {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    if (!bookingDate || bookingDate === today) return '';
    const note = bookingDate > today
      ? "It is not this booking's day yet."
      : "This booking's day has already passed.";
    return `${note} Booking date is ${formatDate(bookingDate)} but today is ${formatDate(today)}. Confirm status changes carefully.`;
  }

  function showDateWarning(bookingDate) {
    const banner = document.getElementById('dateWarn');
    if (!banner) return;
    const message = dateWarning(bookingDate);
    banner.querySelector('p').textContent = message;
    banner.classList.toggle('visible', Boolean(message));
  }
  
  return { showDateWarning, init, refreshBadge: initPendingBadge, statusBadge, formatCurrency, formatDate, formatDateTime, skeletonTableRows, skeletonCards, skeletonStats, skeletonListItems, delayedSkeleton };
})();