const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

const PAGE_SIZE = 20;

// GET /api/admin/payments?page=1
router.get('/payments', async (req, res) => {
  try {
    const page   = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const offset = (page - 1) * PAGE_SIZE;

    // totals para sa LAHAT ng payments, hindi lang sa current page
    const totalsResult = await pool.query(`
      SELECT
        COUNT(*)::int AS total_rows,
        COALESCE(SUM(p.amount_paid) FILTER (WHERE p.status = 'paid'), 0) AS total_paid,
        COALESCE(SUM(p.remaining_balance)
                 FILTER (WHERE COALESCE(b.booking_status, '') <> 'cancelled'), 0) AS total_balance
      FROM payments p
      LEFT JOIN bookings b ON b.id = p.booking_id
    `);

    const result = await pool.query(
      `SELECT p.id, p.amount, p.amount_paid, p.remaining_balance,
              p.is_fully_paid, p.status, p.paid_at, p.refunded_at,
              b.reference_code, b.guest_name, b.booking_status,
              u.name AS user_name
       FROM payments p
       LEFT JOIN bookings b ON b.id = p.booking_id
       LEFT JOIN users u ON u.id = b.user_id
       ORDER BY p.created_at DESC
       LIMIT $1 OFFSET $2`,
      [PAGE_SIZE, offset]
    );

    const t = totalsResult.rows[0];
    res.json({
      success: true,
      data: result.rows,
      totals: {
        paid: Number(t.total_paid),
        balance: Number(t.total_balance),
      },
      pagination: {
        page,
        pageSize: PAGE_SIZE,
        totalRows: t.total_rows,
        totalPages: Math.max(Math.ceil(t.total_rows / PAGE_SIZE), 1),
      },
    });
  } catch (err) {
    console.error('GET /payments error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
