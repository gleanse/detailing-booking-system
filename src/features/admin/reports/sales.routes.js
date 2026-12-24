const { sendServerError } = require('../../../shared/utils/http-error');
const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

const TZ = 'Asia/Manila';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const manilaDate = (daysAgo = 0) =>
  new Date(Date.now() - daysAgo * 86400000).toLocaleDateString('en-CA', { timeZone: TZ });

// GET /api/admin/reports/sales?from=YYYY-MM-DD&to=YYYY-MM-DD&group=day|month
router.get('/reports/sales', async (req, res) => {
  const from = String(req.query.from || manilaDate(29));
  const to = String(req.query.to || manilaDate(0));
  const group = req.query.group === 'month' ? 'month' : 'day';
  const span = (new Date(to) - new Date(from)) / 86400000;

  if (!DATE_RE.test(from) || !DATE_RE.test(to) || !(span >= 0 && span < 366)) {
    return res.status(400).json({ success: false, message: 'Invalid date range (max 366 days).' });
  }

  const format = group === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';

  try {
    const trend = await pool.query(
      `WITH periods AS (
         SELECT DISTINCT TO_CHAR(d, '${format}') AS period
         FROM generate_series($1::date, $2::date, INTERVAL '1 day') d
       ),
       sales AS (
         SELECT TO_CHAR(p.paid_at AT TIME ZONE '${TZ}', '${format}') AS period,
                SUM(p.amount_paid) AS total
         FROM payments p
         JOIN bookings b ON b.id = p.booking_id
         WHERE p.status = 'paid'
           AND b.booking_status <> 'cancelled'
           AND (p.paid_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
         GROUP BY 1
       )
       SELECT periods.period, COALESCE(sales.total, 0) AS total
       FROM periods LEFT JOIN sales USING (period)
       ORDER BY periods.period`,
      [from, to]
    );

    // cancelled at no-show: ayon sa araw na na-update; refunded: ayon sa araw ng refund
    const lost = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE b.booking_status = 'cancelled' AND u.day)::int AS cancelled_count,
         COALESCE(SUM(p.amount_paid) FILTER (WHERE b.booking_status = 'cancelled' AND p.status = 'paid' AND u.day), 0) AS cancelled_amount,
         COUNT(*) FILTER (WHERE b.status = 'no_show' AND u.day)::int AS no_show_count,
         COALESCE(SUM(p.amount_paid) FILTER (WHERE b.status = 'no_show' AND p.status = 'paid' AND u.day), 0) AS no_show_amount,
         COUNT(*) FILTER (WHERE p.status = 'refunded' AND r.day)::int AS refunded_count,
         COALESCE(SUM(p.amount_paid) FILTER (WHERE p.status = 'refunded' AND r.day), 0) AS refunded_amount
       FROM bookings b
       LEFT JOIN payments p ON p.booking_id = b.id
       CROSS JOIN LATERAL (SELECT (b.updated_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date AS day) u
       CROSS JOIN LATERAL (SELECT (p.refunded_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date AS day) r`,
      [from, to]
    );

    const s = lost.rows[0];
    const pair = (name) => ({ count: s[`${name}_count`], amount: Number(s[`${name}_amount`]) });

    res.json({
      success: true,
      data: {
        trend: trend.rows.map((r) => ({ period: r.period, total: Number(r.total) })),
        cancelled: pair('cancelled'),
        no_show: pair('no_show'),
        refunded: pair('refunded'),
      },
    });
  } catch (err) {
    console.error('GET /reports/sales error:', err);
    return sendServerError(res, err);
  }
});

module.exports = router;