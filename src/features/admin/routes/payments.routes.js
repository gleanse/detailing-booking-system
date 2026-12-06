const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

// GET /api/admin/payments
router.get('/payments', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id,p.amount,p.amount_paid,p.remaining_balance,
             p.is_fully_paid,p.status,p.paid_at,p.refunded_at,
             b.reference_code,b.guest_name,b.booking_status
      FROM payments p LEFT JOIN bookings b ON b.id=p.booking_id
      ORDER BY p.created_at DESC LIMIT 100
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
