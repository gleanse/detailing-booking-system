const { sendServerError } = require('../../../shared/utils/http-error');
const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

const TZ = 'Asia/Manila';
const MAX_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const manilaDate = (daysAgo = 0) =>
  new Date(Date.now() - daysAgo * 86400000).toLocaleDateString('en-CA', { timeZone: TZ });

// GET /api/admin/reports/revenue-by-service?from=YYYY-MM-DD&to=YYYY-MM-DD
// collected = nakolektang bayad (payments.status = 'paid'), tugma sa Payments page.
// estimated_total = kabuuang presyo ng mga bookings na yun (payments.amount, napapalitan kapag may final price)
// balance = natitirang babayaran pa
// Hindi kasama ang cancelled bookings (refund na ang perang yun).
router.get('/reports/revenue-by-service', async (req, res) => {
  const from = req.query.from || manilaDate(29);
  const to = req.query.to || manilaDate(0);

  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return res.status(400).json({ success: false, message: 'Invalid date format.' });
  }
  if (from > to) {
    return res.status(400).json({ success: false, message: '"From" must be before or equal to "To".' });
  }
  const spanDays = (new Date(to) - new Date(from)) / 86400000 + 1;
  if (spanDays > MAX_DAYS) {
    return res.status(400).json({ success: false, message: `Date range is limited to ${MAX_DAYS} days.` });
  }

  try {
    const result = await pool.query(
      `SELECT s.id AS service_id,
              s.name AS service_name,
              COUNT(DISTINCT b.id)::int AS bookings,
              COALESCE(SUM(p.amount_paid), 0) AS revenue,
              COALESCE(SUM(p.amount), 0) AS estimated_total,
              COALESCE(SUM(p.remaining_balance), 0) AS balance
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       JOIN services s ON s.id = b.service_id
       WHERE p.status = 'paid'
         AND COALESCE(b.booking_status, '') <> 'cancelled'
         AND b.status <> 'cancelled'
         AND (p.paid_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
       GROUP BY s.id, s.name
       ORDER BY revenue DESC, s.name ASC`,
      [from, to]
    );

    const rows = result.rows.map((r) => ({
      service_id: r.service_id,
      service_name: r.service_name,
      bookings: r.bookings,
      revenue: Number(r.revenue),
      estimated_total: Number(r.estimated_total),
      balance: Number(r.balance),
    }));
    const totalRevenue = rows.reduce((sum, r) => sum + r.revenue, 0);
    const totalBookings = rows.reduce((sum, r) => sum + r.bookings, 0);
    const totalEstimated = rows.reduce((sum, r) => sum + r.estimated_total, 0);
    const totalBalance = rows.reduce((sum, r) => sum + r.balance, 0);

    res.json({
      success: true,
      data: {
        from,
        to,
        total_revenue: totalRevenue,
        total_bookings: totalBookings,
        total_estimated: totalEstimated,
        total_balance: totalBalance,
        services: rows.map((r) => ({
          ...r,
          share: totalRevenue > 0 ? Math.round((r.revenue / totalRevenue) * 1000) / 10 : 0,
        })),
      },
    });
  } catch (err) {
    console.error('GET /reports/revenue-by-service error:', err);
    return sendServerError(res, err);
  }
});

module.exports = router;