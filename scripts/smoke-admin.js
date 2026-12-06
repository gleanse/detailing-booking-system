// Gamit: ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/smoke-admin.js
// GET lang ang tinatawag nito (walang binabago sa data). Naka-force login ito,
// kaya mala-log out ang admin session mo sa browser.
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD first.');
  process.exit(1);
}

let cookie = '';

async function call(path, options = {}) {
  const res = await fetch(BASE + path, {
    ...options,
    headers: { 'Content-Type': 'application/json', cookie, ...(options.headers || {}) },
    redirect: 'manual',
  });
  const set = res.headers.getSetCookie?.() || [];
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  return res;
}

(async () => {
  const login = await call('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD, force: true, remember: false }),
  });
  if (!login.ok) {
    console.error('Login failed:', login.status, await login.text());
    process.exit(1);
  }

  // kumuha ng service id para sa variants route
  let serviceId = '';
  try {
    const s = await (await call('/api/admin/services')).json();
    serviceId = s.data?.[0]?.id || '';
  } catch (e) { /* tuloy lang */ }

  // [path, expected status]
  const checks = [
    ['/api/admin/stats/today', 200],
    ['/api/admin/bookings/today', 200],
    ['/api/admin/bookings/pickup-pending', 200],
    ['/api/admin/bookings', 200],
    ['/api/admin/bookings/by-date', 400], // walang params, 400 ang tama
    ['/api/admin/services', 200],
    [`/api/admin/services/${serviceId}/variants`, 200],
    ['/api/admin/availability', 200],
    ['/api/admin/closed-dates', 200],
    ['/api/admin/accounts', 200],
    ['/api/admin/payments', 200],
    ['/api/admin/audit-logs', 200],
    ['/api/admin/notifications/count', 200],
    ['/api/admin/notifications/list', 200],
    ['/api/admin/reports/summary?days=7', 200],
    ['/api/admin/reports/export?type=bookings&format=csv', 200],
    ['/api/admin/reports/export?type=payments&format=csv', 200],
  ];

  let bad = 0;
  for (const [path, expected] of checks) {
    const res = await call(path);
    const ok = res.status === expected;
    if (!ok) bad++;
    console.log(ok ? 'PASS' : 'FAIL', res.status, path);
  }
  console.log(bad ? `\n${bad} failed` : '\nAll good');
  process.exit(bad ? 1 : 0);
})();
