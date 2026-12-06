const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

// GET /api/admin/stats/today
router.get('/stats/today', async (req, res) => {
  try {
    const result = await pool.query(`
  SELECT
    COUNT(*) FILTER (WHERE b.booking_status = 'confirmed') AS total,
    COUNT(*) FILTER (WHERE b.status = 'pending' AND b.booking_status = 'confirmed') AS pending,
    COUNT(*) FILTER (WHERE b.status = 'in_progress') AS in_progress,
    COUNT(*) FILTER (WHERE b.status IN ('done', 'picked_up')) AS done
  FROM bookings b
  LEFT JOIN availability a ON a.id = b.availability_id
  WHERE b.booking_status = 'confirmed'
    AND (
      DATE(a.date) = CURRENT_DATE
      OR (b.availability_id IS NULL AND DATE(b.created_at) = CURRENT_DATE)
    )
`);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/notifications/count
router.get('/notifications/count', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT COUNT(*) AS count
      FROM bookings b
      LEFT JOIN availability a ON a.id = b.availability_id
      WHERE b.booking_status = 'confirmed'
        AND b.status IN ('pending', 'done')
        AND (
          DATE(a.date) = CURRENT_DATE
          OR (b.availability_id IS NULL AND DATE(b.created_at) = CURRENT_DATE)
        )
    `);
    res.json({ success: true, count: parseInt(result.rows[0].count) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/notifications/list
router.get('/notifications/list', async (req, res) => {
  try {
    // New bookings today (confirmed today)
    const newRes = await pool.query(`
      SELECT b.id, b.reference_code, b.guest_name, b.status,
             s.name AS service_name, sv.name AS variant_name
      FROM bookings b
      LEFT JOIN availability a      ON a.id  = b.availability_id
      LEFT JOIN services s          ON s.id  = b.service_id
      LEFT JOIN service_variants sv ON sv.id = b.variant_id
      WHERE b.booking_status = 'confirmed'
        AND DATE(b.created_at) = CURRENT_DATE
      ORDER BY b.created_at DESC
    `);

    // Pending bookings (confirmed but not yet in_progress) - today
    const pendingRes = await pool.query(`
      SELECT b.id, b.reference_code, b.guest_name, b.status,
             s.name AS service_name
      FROM bookings b
      LEFT JOIN availability a ON a.id = b.availability_id
      LEFT JOIN services s     ON s.id = b.service_id
      WHERE b.booking_status = 'confirmed'
        AND b.status = 'pending'
        AND (
          DATE(a.date) = CURRENT_DATE
          OR (b.availability_id IS NULL AND DATE(b.created_at) = CURRENT_DATE)
        )
      ORDER BY b.created_at ASC
    `);

    // Done - waiting for pickup
    const pickupRes = await pool.query(`
      SELECT b.id, b.reference_code, b.guest_name, b.status,
             s.name AS service_name
      FROM bookings b
      LEFT JOIN services s ON s.id = b.service_id
      WHERE b.booking_status = 'confirmed'
        AND b.status = 'done'
      ORDER BY b.updated_at DESC
    `);

    // Expired bookings today
    const expiredRes = await pool.query(`
      SELECT b.id, b.reference_code, b.guest_name, b.status,
             s.name AS service_name
      FROM bookings b
      LEFT JOIN services s ON s.id = b.service_id
      WHERE b.booking_status = 'expired'
        AND DATE(b.created_at) = CURRENT_DATE
      ORDER BY b.created_at DESC
    `);

    res.json({
      success: true,
      data: {
        newBookings: newRes.rows,
        pending:     pendingRes.rows,
        pickup:      pickupRes.rows,
        expired:     expiredRes.rows,
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
