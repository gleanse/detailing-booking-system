const { sendServerError } = require('../../../shared/utils/http-error');
const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

// GET /api/admin/reports/summary?days=7|30
router.get('/reports/summary', async (req, res) => {
  const days = Number(req.query.days) === 30 ? 30 : 7;
  const span = days - 1;

  try {
    // 1) Bookings trend (confirmed lang, kasama ang walk-ins na walang availability)
    const trendQ = await pool.query(
      `SELECT TO_CHAR(COALESCE(a.date, b.created_at::date), 'YYYY-MM-DD') AS date,
              COUNT(*) AS count
       FROM bookings b
       LEFT JOIN availability a ON a.id = b.availability_id
       WHERE b.booking_status = 'confirmed'
         AND COALESCE(a.date, b.created_at::date)
             BETWEEN CURRENT_DATE - $1::int AND CURRENT_DATE
       GROUP BY 1
       ORDER BY 1`,
      [span]
    );

    // Punan ang mga araw na walang booking para tuloy-tuloy ang line
    // TIMEZONE FIX: explicit Asia/Manila para tugma sa SQL CURRENT_DATE
    const trendMap = new Map(trendQ.rows.map(r => [r.date, Number(r.count)]));
    const trend = [];
    for (let i = span; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }); // YYYY-MM-DD
      trend.push({ date: key, count: trendMap.get(key) || 0 });
    }

    // 2) Status breakdown (confirmed + expired, hindi kasama ang locked)
    const statusQ = await pool.query(
      `SELECT CASE WHEN b.booking_status = 'expired' THEN 'expired' ELSE b.status END AS status,
              COUNT(*) AS count
       FROM bookings b
       LEFT JOIN availability a ON a.id = b.availability_id
       WHERE b.booking_status IN ('confirmed', 'expired')
         AND COALESCE(a.date, b.created_at::date)
             BETWEEN CURRENT_DATE - $1::int AND CURRENT_DATE
       GROUP BY 1
       ORDER BY COUNT(*) DESC`,
      [span]
    );

    // 3) Top 5 services (confirmed, hindi cancelled)
    const servicesQ = await pool.query(
      `SELECT s.name AS service_name, COUNT(*) AS count
       FROM bookings b
       JOIN services s ON s.id = b.service_id
       LEFT JOIN availability a ON a.id = b.availability_id
       WHERE b.booking_status = 'confirmed'
         AND b.status <> 'cancelled'
         AND COALESCE(a.date, b.created_at::date)
             BETWEEN CURRENT_DATE - $1::int AND CURRENT_DATE
       GROUP BY s.id, s.name
       ORDER BY COUNT(*) DESC
       LIMIT 5`,
      [span]
    );

    res.json({
      success: true,
      data: {
        trend,
        status:   statusQ.rows.map(r => ({ status: r.status, count: Number(r.count) })),
        services: servicesQ.rows.map(r => ({ service_name: r.service_name, count: Number(r.count) })),
      },
    });
  } catch (err) {
    console.error('GET /reports/summary error:', err);
    return sendServerError(res, err);
  }
});

module.exports = router;
