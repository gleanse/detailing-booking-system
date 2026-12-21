const { sendServerError } = require('../../../shared/utils/http-error');
const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');
const { logAudit } = require('../../../shared/utils/audit');

const PAGE_SIZE = 20;

// Customer + stats. Hiwalay ang booking counts at spent para hindi
// madoble ang bilang kung may maraming payment rows ang isang booking.
const CUSTOMER_SELECT = `
  SELECT u.id, u.name, u.email, u.phone, u.created_at,
         u.is_blocked, u.blocked_reason, u.blocked_at,
         COALESCE(bs.total_bookings, 0)::int AS total_bookings,
         COALESCE(bs.completed, 0)::int      AS completed,
         COALESCE(bs.cancelled, 0)::int      AS cancelled,
         COALESCE(bs.no_shows, 0)::int       AS no_shows,
         bs.last_booked,
         COALESCE(ps.total_spent, 0)         AS total_spent
  FROM users u
  LEFT JOIN (
    SELECT b.user_id,
           COUNT(*) FILTER (WHERE b.booking_status IN ('confirmed', 'cancelled')) AS total_bookings,
           COUNT(*) FILTER (WHERE b.status IN ('done', 'picked_up'))              AS completed,
           COUNT(*) FILTER (WHERE b.booking_status = 'cancelled'
                               OR b.status = 'cancelled')                         AS cancelled,
           COUNT(*) FILTER (WHERE b.status = 'no_show')                           AS no_shows,
           MAX(b.created_at) FILTER (WHERE b.booking_status IN ('confirmed', 'cancelled')) AS last_booked
    FROM bookings b
    WHERE b.user_id IS NOT NULL
    GROUP BY b.user_id
  ) bs ON bs.user_id = u.id
  LEFT JOIN (
    SELECT b.user_id, SUM(p.amount_paid) AS total_spent
    FROM payments p
    JOIN bookings b ON b.id = p.booking_id
    WHERE p.status = 'paid'
      AND COALESCE(b.booking_status, '') <> 'cancelled'
      AND b.user_id IS NOT NULL
    GROUP BY b.user_id
  ) ps ON ps.user_id = u.id
`;

const mapCustomer = (r) => ({
  id: r.id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  created_at: r.created_at,
  is_blocked: r.is_blocked,
  blocked_reason: r.blocked_reason,
  blocked_at: r.blocked_at,
  total_bookings: r.total_bookings,
  completed: r.completed,
  cancelled: r.cancelled,
  no_shows: r.no_shows,
  last_booked: r.last_booked,
  total_spent: Number(r.total_spent),
});

// GET /api/admin/customers?search=&filter=&page=1
router.get('/customers', async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const offset = (page - 1) * PAGE_SIZE;
    const search = String(req.query.search || '').trim().slice(0, 100);
    // i-escape ang % _ \ para literal ang hanap ng user
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;

    // filter: blocked = na-block ng admin, no_show = 2 o higit pang no-show
    const filter = String(req.query.filter || '');

    const params = [];
    let where = `WHERE u.role = 'customer'`;
    if (search) {
      params.push(like);
      where += ` AND (u.name ILIKE $1 OR u.email ILIKE $1 OR u.phone ILIKE $1)`;
    }
    if (filter === 'blocked') where += ` AND u.is_blocked = true`;
    if (filter === 'no_show') where += ` AND COALESCE(bs.no_shows, 0) >= 2`;

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM (${CUSTOMER_SELECT} ${where}) t`,
      params
    );
    const totalRows = countResult.rows[0].total;

    const limitIdx = params.length + 1;
    const result = await pool.query(
      `${CUSTOMER_SELECT}
       ${where}
       ORDER BY bs.last_booked DESC NULLS LAST, u.created_at DESC
       LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
      [...params, PAGE_SIZE, offset]
    );

    res.json({
      success: true,
      data: result.rows.map(mapCustomer),
      pagination: {
        page,
        pageSize: PAGE_SIZE,
        totalRows,
        totalPages: Math.max(Math.ceil(totalRows / PAGE_SIZE), 1),
      },
    });
  } catch (err) {
    console.error('GET /customers error:', err);
    return sendServerError(res, err);
  }
});

// GET /api/admin/customers/:id  (profile + huling 50 bookings)
router.get('/customers/:id', async (req, res) => {
  try {
    const found = await pool.query(
      `${CUSTOMER_SELECT} WHERE u.role = 'customer' AND u.id = $1`,
      [req.params.id]
    );
    if (!found.rows.length) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    const bookings = await pool.query(
      `SELECT b.id, b.reference_code, b.status, b.booking_status,
              b.motorcycle_plate, b.motorcycle_model,
              s.name  AS service_name,
              sv.name AS variant_name,
              TO_CHAR(COALESCE(a.date, b.created_at::date), 'YYYY-MM-DD') AS booking_date,
              p.amount_paid, p.status AS payment_status
       FROM bookings b
       LEFT JOIN services s          ON s.id  = b.service_id
       LEFT JOIN service_variants sv ON sv.id = b.variant_id
       LEFT JOIN availability a      ON a.id  = b.availability_id
       LEFT JOIN LATERAL (
         SELECT amount_paid, status FROM payments
         WHERE booking_id = b.id
         ORDER BY created_at DESC LIMIT 1
       ) p ON true
       WHERE b.user_id = $1
         AND b.booking_status IN ('confirmed', 'cancelled')
       ORDER BY b.created_at DESC
       LIMIT 50`,
      [req.params.id]
    );

    res.json({
      success: true,
      data: {
        ...mapCustomer(found.rows[0]),
        bookings: bookings.rows.map((b) => ({
          ...b,
          amount_paid: Number(b.amount_paid || 0),
        })),
      },
    });
  } catch (err) {
    console.error('GET /customers/:id error:', err);
    return sendServerError(res, err);
  }
});

// PATCH /api/admin/customers/:id/block   body: { blocked: true|false, reason }
// Naka-block = hindi na makaka-book online hanggang i-unblock ng admin.
router.patch('/customers/:id/block', async (req, res) => {
  try {
    const { blocked } = req.body || {};
    if (typeof blocked !== 'boolean') {
      return res.status(400).json({ success: false, message: '"blocked" must be true or false.' });
    }
    const reason = String((req.body || {}).reason || '').trim().slice(0, 255);
    if (blocked && reason.length < 3) {
      return res.status(400).json({ success: false, message: 'Please enter a reason (at least 3 characters).' });
    }

    const result = await pool.query(
      `UPDATE users
          SET is_blocked     = $2::boolean,
              blocked_reason = CASE WHEN $2::boolean THEN $3 ELSE NULL END,
              blocked_at     = CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
              blocked_by     = CASE WHEN $2::boolean THEN $4::uuid ELSE NULL END
        WHERE id = $1 AND role = 'customer'
        RETURNING id, name, email, is_blocked`,
      [req.params.id, blocked, reason, req.session.user.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    const c = result.rows[0];
    await logAudit(
      req,
      blocked ? 'Blocked customer' : 'Unblocked customer',
      'users',
      c.id,
      `${c.name} (${c.email})${blocked ? ` - ${reason}` : ''}`
    );

    res.json({
      success: true,
      message: blocked ? 'Customer blocked from booking.' : 'Customer unblocked.',
    });
  } catch (err) {
    console.error('PATCH /customers/:id/block error:', err);
    return sendServerError(res, err);
  }
});

module.exports = router;