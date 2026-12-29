const { sendServerError } = require('../../../shared/utils/http-error');
const escapeHtml = require('../../../shared/utils/escape-html');
const { toText, toMoney, isDate, isEmail } = require('../../../shared/utils/validate');
const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const pool = require('../../../config/database');
const crypto = require('crypto');
const { resolveWalkInDownPayment } = require('../../../shared/utils/walkin-down-payment');
const { getNextQueueNumber } = require('../../../shared/utils/queue-number');
const { saveBookingQr } = require('../../../shared/utils/qr');
const { logAudit } = require('../../../shared/utils/audit');

router.get('/bookings/by-date', async (req, res) => {
  try {
    const { date, service_id } = req.query;
    if (!date || !service_id) {
      return res.status(400).json({ success: false, message: 'date and service_id are required' });
    }

    const result = await pool.query(
      `SELECT
         b.id, b.reference_code, b.status, b.booking_status, b.queue_number,
         b.guest_name, b.guest_email, b.guest_phone,
         a.date AS booking_date,
         s.name  AS service_name,
         sv.name AS variant_name
       FROM bookings b
       LEFT JOIN availability a      ON a.id  = b.availability_id
       LEFT JOIN services s          ON s.id  = b.service_id
       LEFT JOIN service_variants sv ON sv.id = b.variant_id
       WHERE a.date       = $1
         AND b.service_id = $2
         AND b.booking_status = 'confirmed'
         AND b.status NOT IN ('cancelled', 'picked_up')
       ORDER BY b.queue_number ASC NULLS LAST`,
      [date, service_id]
    );

    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('GET /bookings/by-date error:', err);
    return sendServerError(res, err);
  }
});

// GET /api/admin/bookings/today
router.get('/bookings/today', async (req, res) => {
  try {
    const result = await pool.query(`
  SELECT b.id, b.reference_code, b.guest_name, b.guest_email,
         b.status, b.booking_status, b.payment_method, b.is_walkin,
         a.date AS booking_date, s.name AS service_name, sv.name AS variant_name
  FROM bookings b
  LEFT JOIN availability a      ON a.id  = b.availability_id
  LEFT JOIN services s          ON s.id  = b.service_id
  LEFT JOIN service_variants sv ON sv.id = b.variant_id
  WHERE b.booking_status = 'confirmed'
    AND (
      DATE(a.date) = CURRENT_DATE
      OR (b.availability_id IS NULL AND DATE(b.created_at) = CURRENT_DATE)
    )
  ORDER BY b.created_at DESC
`);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

// GET /api/admin/bookings/pickup-pending
router.get('/bookings/pickup-pending', async (req, res) => {
  try {
        const result = await pool.query(`
      SELECT b.id, b.reference_code, b.guest_name, b.status,
             s.name AS service_name, p.is_fully_paid, p.remaining_balance,
             a.date AS booking_date
      FROM bookings b
      LEFT JOIN availability a ON a.id = b.availability_id
      LEFT JOIN services s ON s.id = b.service_id
      LEFT JOIN payments p ON p.booking_id = b.id
      WHERE b.status = 'done' AND b.booking_status = 'confirmed'
      ORDER BY b.updated_at DESC
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

// GET /api/admin/bookings
router.get('/bookings', async (req, res) => {
  try {
    const { status, search } = req.query;
    let query = `
      SELECT b.id, b.reference_code, b.guest_name, b.guest_email,
             b.status, b.booking_status, b.payment_method, b.is_walkin,
             a.date AS booking_date, s.name AS service_name,
             sv.name AS variant_name, sv.price AS variant_price,
             p.amount_paid, p.status AS payment_status,
             (b.booking_status = 'confirmed' AND b.status = 'pending'
              AND a.date > CURRENT_DATE) AS can_cancel,
                           (b.booking_status = 'confirmed' AND b.status = 'pending'
              AND a.date < CURRENT_DATE) AS can_no_show,
             (b.booking_status = 'cancelled' AND p.status = 'paid'
              AND COALESCE(p.amount_paid, 0) > 0) AS can_refund
      FROM bookings b
      LEFT JOIN availability a      ON a.id  = b.availability_id
      LEFT JOIN services s          ON s.id  = b.service_id
      LEFT JOIN service_variants sv ON sv.id = b.variant_id
      LEFT JOIN LATERAL (
        SELECT amount_paid, status FROM payments
        WHERE booking_id = b.id
        ORDER BY created_at DESC LIMIT 1
      ) p ON true
      WHERE b.booking_status IN ('confirmed', 'cancelled')
    `;
    const params = [];
    if (status) { params.push(status); query += ` AND b.status = $${params.length}`; }
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (b.reference_code ILIKE $${params.length} OR b.guest_name ILIKE $${params.length} OR b.guest_email ILIKE $${params.length})`;
    }
    query += ` ORDER BY b.created_at DESC LIMIT 100`;
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

// PATCH /api/admin/bookings/:id/status
router.patch('/bookings/:id/status', async (req, res) => {
  try {
    const { id }     = req.params;
    const { status } = req.body;

    const allowed = ['confirmed', 'in_progress', 'done', 'picked_up'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ success: false, message: `Invalid status: ${status}` });
    }

    const current = await pool.query(
      `SELECT b.id, b.status, b.reference_code,
              b.guest_name, b.guest_email, b.queue_number,
              u.name AS customer_name, u.email AS customer_email,
              s.name AS service_name, sv.name AS variant_name
       FROM bookings b
       LEFT JOIN users u ON u.id = b.user_id
       LEFT JOIN services s ON s.id = b.service_id
       LEFT JOIN service_variants sv ON sv.id = b.variant_id
       WHERE b.id = $1`,
      [id]
    );

    if (!current.rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const booking = current.rows[0];

        // pag picked up na, bayad na ang balance (gaya ng staff markFullyPaid)
    if (status === 'picked_up') {
      await pool.query(
        `UPDATE payments
         SET amount_paid       = COALESCE(amount_paid, 0) + remaining_balance,
             remaining_balance = 0,
             is_fully_paid     = true,
             status            = 'paid',
             paid_at           = COALESCE(paid_at, NOW())
         WHERE booking_id = $1
           AND status <> 'refunded'
           AND remaining_balance > 0`,
        [id]
      );
    }

    await pool.query(
      `UPDATE bookings SET status = $1, updated_at = NOW() WHERE id = $2`,
      [status, id]
    );

    await pool.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, $2, 'bookings', $3, $4)`,
      [
        req.session?.user?.id || null,
        `Status updated: ${booking.status} → ${status}`,
        id,
        `Ref: ${booking.reference_code}`,
      ]
    );

    // Email notification (same templates as staff)
    const emailAddress = booking.guest_email || booking.customer_email;
    if (emailAddress) {
      try {
        const {
          sendBookingInProgressEmail,
          sendBookingDoneEmail,
          sendBookingPickedUpEmail,
        } = require('../../../shared/utils/email');

        const emailPayload = {
          email: emailAddress,
          name: booking.guest_name || booking.customer_name,
          referenceCode: booking.reference_code,
          queueNumber: booking.queue_number,
          serviceName: booking.service_name,
          variantName: booking.variant_name,
        };

        if (status === 'in_progress') await sendBookingInProgressEmail(emailPayload);
        else if (status === 'done') await sendBookingDoneEmail(emailPayload);
        else if (status === 'picked_up') await sendBookingPickedUpEmail(emailPayload);
      } catch (emailErr) {
        console.error(`${status} email notification error:`, emailErr);
      }
    }

    res.json({ success: true, message: `Status updated to ${status}.` });
  } catch (err) {
    console.error('PATCH /bookings/:id/status error:', err);
    return sendServerError(res, err);
  }
});

// POST /api/admin/bookings/:id/cancel
router.post('/bookings/:id/cancel', async (req, res) => {
  if (req.session?.user?.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Only admins can cancel bookings.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const found = await client.query(
      `SELECT b.id, b.status, b.booking_status, b.reference_code,
              (a.date > CURRENT_DATE) AS is_future
       FROM bookings b
       LEFT JOIN availability a ON a.id = b.availability_id
       WHERE b.id = $1
       FOR UPDATE OF b`,
      [req.params.id]
    );

    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const b = found.rows[0];

    if (b.booking_status !== 'confirmed' || b.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Only pending, confirmed bookings can be cancelled.' });
    }

    if (!b.is_future) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Only bookings scheduled for a future date can be cancelled.' });
    }

    await client.query(
      `UPDATE bookings
          SET status = 'cancelled', booking_status = 'cancelled',
              updated_by = $2, updated_at = NOW()
        WHERE id = $1`,
      [b.id, req.session.user.id]
    );

    await client.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, 'Booking cancelled', 'bookings', $2, $3)`,
      [req.session.user.id, b.id, `Ref: ${b.reference_code}`]
    );

    await client.query('COMMIT');
    res.json({ success: true, message: 'Booking cancelled.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /bookings/:id/cancel error:', err);
    return sendServerError(res, err);
  } finally {
    client.release();
  }
});

// POST /api/admin/bookings/:id/refund (record lang, manual ang refund sa Xendit)
router.post('/bookings/:id/refund', async (req, res) => {
  if (req.session?.user?.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Only admins can mark refunds.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const found = await client.query(
      `SELECT id, booking_status, reference_code FROM bookings WHERE id = $1 FOR UPDATE`,
      [req.params.id]
    );

    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const b = found.rows[0];

    if (b.booking_status !== 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Only cancelled bookings can be refunded.' });
    }

    const refunded = await client.query(
      `UPDATE payments
          SET status = 'refunded', refunded_at = NOW(), refunded_by = $2
        WHERE booking_id = $1 AND status = 'paid'
        RETURNING amount_paid`,
      [b.id, req.session.user.id]
    );

    if (!refunded.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'No paid down payment to refund (maybe already refunded).' });
    }

    const total = refunded.rows.reduce((sum, r) => sum + Number(r.amount_paid), 0);

    await client.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, 'Marked as refunded', 'bookings', $2, $3)`,
      [
        req.session.user.id,
        b.id,
        `Ref: ${b.reference_code} | ₱${total.toFixed(2)} (recorded only, manual refund in Xendit)`,
      ]
    );

    await client.query('COMMIT');
    res.json({
      success: true,
      message: `Marked as refunded (₱${total.toFixed(2)}). Don't forget to send the actual refund in Xendit.`,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /bookings/:id/refund error:', err);
    return sendServerError(res, err);
  } finally {
    client.release();
  }
});

// POST /api/admin/bookings/:id/no-show (pending pa rin pero lumipas na ang araw)
router.post('/bookings/:id/no-show', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const found = await client.query(
      `SELECT b.id, b.status, b.booking_status, b.reference_code,
              (a.date < CURRENT_DATE) AS is_past
       FROM bookings b
       LEFT JOIN availability a ON a.id = b.availability_id
       WHERE b.id = $1
       FOR UPDATE OF b`,
      [req.params.id]
    );

    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const b = found.rows[0];

    if (b.booking_status !== 'confirmed' || b.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Only pending, confirmed bookings can be marked as no-show.' });
    }

    if (!b.is_past) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Only bookings whose date has already passed can be marked as no-show.' });
    }

    await client.query(
      `UPDATE bookings
          SET status = 'no_show', updated_by = $2, updated_at = NOW()
        WHERE id = $1`,
      [b.id, req.session.user.id]
    );

    await client.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, 'Marked as no-show', 'bookings', $2, $3)`,
      [req.session.user.id, b.id, `Ref: ${b.reference_code}`]
    );

    await client.query('COMMIT');
    res.json({ success: true, message: 'Booking marked as no-show.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /bookings/:id/no-show error:', err);
    return sendServerError(res, err);
  } finally {
    client.release();
  }
});

// POST /api/admin/bookings/walkin
// check at linis ng walk-in input; error message ang ibabalik kung may mali
function checkWalkIn(body) {
  const name = toText(body.guest_name, 100, 2);
  // letters (kasama ñ), space, tuldok, apostrophe, at gitling lang
  if (name === null || !/^\p{L}[\p{L}\p{M} .'’-]*$/u.test(name)) {
    return 'Enter a valid name (letters only, 2 to 100 characters)';
  }
  const phone = toText(body.guest_phone, 11, 11);
  if (phone === null || !/^09\d{9}$/.test(phone)) {
    return 'Enter a valid mobile number (11 digits, starts with 09)';
  }
  body.guest_name = name;
  body.guest_phone = phone;

  if (body.guest_email) {
    const email = toText(body.guest_email, 255);
    if (email === null || !isEmail(email)) return 'Enter a valid email address';
    body.guest_email = email.toLowerCase();
  }

  const optional = [
    ['motorcycle_plate', 'Plate number', 20],
    ['motorcycle_color', 'Color', 50],
    ['motorcycle_model', 'Model', 50],
    ['motorcycle_description', 'Description', 500],
  ];
  for (const [key, label, max] of optional) {
    if (!body[key]) continue;
    const text = toText(body[key], max, 0);
    if (text === null) return `${label} must be ${max} characters or less`;
    body[key] = text;
  }

  if (!isDate(body.booking_date)) return 'Invalid booking date.';
  const dp = body.down_payment;
  if (dp !== undefined && dp !== null && dp !== '' && toMoney(dp) === null) {
    return 'Down payment must be a number greater than 0, or leave it empty';
  }
  return null;
}

router.post('/bookings/walkin', async (req, res) => {
  const { guest_name: n, guest_phone: p, service_id: s, variant_id: v, booking_date: d } = req.body;
  if (!n || !p || !s || !v || !d) {
    return res.status(400).json({ success: false, message: 'Missing required fields.' });
  }
  const invalid = checkWalkIn(req.body);
  if (invalid) return res.status(400).json({ success: false, message: invalid });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const {
      guest_name, guest_email, guest_phone,
      service_id, variant_id,
      booking_date,         // "YYYY-MM-DD" - galing sa frontend
      motorcycle_plate, motorcycle_color, motorcycle_model, motorcycle_description,
      payment_method = 'cash',
      down_payment,
      is_future_date = false,
    } = req.body;

    if (!guest_name || !guest_phone || !service_id || !variant_id || !booking_date) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Missing required fields.' });
    }
    // BLOCK: past date (PH time, sunod sa DB session timezone)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(booking_date)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Invalid booking date.' });
    }
    const dateCheck = await client.query(
      `SELECT ($1::date < CURRENT_DATE) AS is_past`, [booking_date]
    );
    if (dateCheck.rows[0].is_past) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Booking date cannot be in the past.' });
    }
    // Find availability row for this date + service 
    // Ginagamit ang `availability` table (hindi availability_calendar)
    const avResult = await client.query(
      `SELECT a.id, a.capacity, a.is_open,
              COUNT(b.id) FILTER (WHERE b.booking_status IN ('locked','confirmed')) AS booked
       FROM availability a
       LEFT JOIN bookings b ON b.availability_id = a.id
       WHERE a.date = $1 AND a.service_id = $2 AND a.is_open = true
       GROUP BY a.id, a.capacity, a.is_open`,
      [booking_date, service_id]
    );

    if (!avResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'No availability slot configured for this date and service.',
      });
    }

    const av        = avResult.rows[0];
    const booked    = parseInt(av.booked);
    const remaining = av.capacity - booked;

    if (remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: `This date is at full capacity (${booked}/${av.capacity}). Please select a future date.`,
      });
    }

    //  Next queue number for this availability slot 
    const queue_number = await getNextQueueNumber(client, av.id);

    const variantResult = await client.query(
      'SELECT price FROM service_variants WHERE id = $1 AND service_id = $2 AND is_active = true',
      [variant_id, service_id]
    );
    if (!variantResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Variant not found.' });
    }
    const totalPrice = parseFloat(variantResult.rows[0].price);
    const payment = resolveWalkInDownPayment({
      bookingDate: booking_date, downPayment: down_payment, totalPrice,
    });
    if (payment.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: payment.error });
    }

    // Generate reference code 
    const refCode = 'HRC-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const qrUrl = await saveBookingQr(refCode);
    const staffId = req.session?.user?.id || null;

    //  Insert booking 
    // Ginagamit ang availability_id, at ang columns na nasa actual schema
    const insertResult = await client.query(
      `INSERT INTO bookings (
         reference_code,
         availability_id,
         service_id, variant_id,
         status, booking_status,
         queue_number,
         guest_name, guest_email, guest_phone,
         motorcycle_plate, motorcycle_color, motorcycle_model, motorcycle_description,
         payment_method,
         is_walkin,
         qr_code,
         updated_by, updated_at
       ) VALUES (
         $1, $2, $3, $4,
         'pending', 'confirmed',
         $5,
         $6, $7, $8,
         $9, $10, $11, $12,
         $13,
         true,
         $14,
         $15, NOW()
       ) RETURNING id, reference_code, queue_number`,
      [
        refCode,
        av.id,
        service_id, variant_id,
        queue_number,
        guest_name, guest_email || null, guest_phone,
        motorcycle_plate || null, motorcycle_color || null,
        motorcycle_model || null, motorcycle_description || null,
        payment_method,
        qrUrl,
        staffId,
      ]
    );

    const amountPaid = payment.amountPaid;
    await client.query(
      `INSERT INTO payments (booking_id, amount, amount_paid, remaining_balance, is_fully_paid, status, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        insertResult.rows[0].id, totalPrice, amountPaid, totalPrice - amountPaid,
        totalPrice - amountPaid === 0, amountPaid > 0 ? 'paid' : 'unpaid',
        amountPaid > 0 ? new Date() : null,
      ]
    );

    // Tracking timeline: "confirmed" entry (gaya ng staff walk-in)
    await client.query(
      `INSERT INTO booking_status_logs (booking_id, status, changed_by)
       VALUES ($1, 'confirmed', $2)`,
      [insertResult.rows[0].id, staffId]
    );

    await client.query('COMMIT');

    const booking = insertResult.rows[0];

    // Audit log (pareho ng action name at details ng staff walk-in)
    await logAudit(req, 'walkin_created', 'bookings', booking.id,
      `Walk-in booking created: ${booking.reference_code} for ${guest_name}`);

    //  Optional: confirmation email 
    if (guest_email) {
      try {
        const { sendEmail } = require('../../../config/email');
        const dateDisp = new Date(booking_date + 'T00:00:00')
          .toLocaleDateString('en-PH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

        await sendEmail({
          to:      guest_email,
          subject: `Walk-in Booking Confirmed - Ref ${booking.reference_code}`,
          html: `
            <div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:24px;">
              <h2 style="color:#dc2626;">Herco Detailing Garage</h2>
              <p>Hi <strong>${escapeHtml(guest_name)}</strong>,</p>
              <p>Your walk-in booking has been confirmed${is_future_date ? ' for a future date' : ''}.</p>
              <table style="width:100%;border-collapse:collapse;margin:16px 0;">
                <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Reference</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;font-weight:700;">${booking.reference_code}</td></tr>
                <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Queue #</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;font-weight:700;">${booking.queue_number}</td></tr>
                <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Date</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;">${dateDisp}</td></tr>
              </table>
              <p style="color:#6b7280;font-size:13px;">Please bring this reference number when you arrive.</p>
              <p style="color:#6b7280;font-size:13px;">- Herco Detailing Garage Team</p>
            </div>`,
        });
      } catch (emailErr) {
        console.error('Walk-in email error:', emailErr);
        // Hindi i-fail ang booking kahit may email error
      }
    }

    res.json({
      success:        true,
      booking_id:     booking.id,
      reference_code: booking.reference_code,
      queue_number:   booking.queue_number,
      qr_code:        qrUrl,
      message:        'Walk-in booking confirmed.',
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /bookings/walkin error:', err);
    return sendServerError(res, err);
  } finally {
    client.release();
  }
});

router.post('/bookings/reschedule', async (req, res) => {
  try {
    //  Admin-only 
    if (req.session?.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only admins can reschedule bookings.' });
    }

    const { booking_ids, new_date, from_date, service_id, password } = req.body;

    if (!booking_ids?.length || !new_date || !password) {
      return res.status(400).json({
        success: false,
        message: 'booking_ids, new_date, and password are required.',
      });
    }

    //  Verify admin password 
    const userResult = await pool.query(
  `SELECT password FROM users WHERE id = $1`,
  [req.session.user.id]
);
    if (!userResult.rows.length) {
      return res.status(401).json({ success: false, message: 'Session invalid. Please log in again.' });
    }
    const passwordMatch = await bcrypt.compare(password, userResult.rows[0].password);
    if (!passwordMatch) {
      return res.status(401).json({ success: false, message: 'Incorrect password.' });
    }

    //  Find availability row for new_date + service 
    const avResult = await pool.query(
      `SELECT a.id, a.capacity, a.is_open,
              COUNT(b.id) FILTER (WHERE b.booking_status IN ('locked','confirmed')) AS booked
       FROM availability a
       LEFT JOIN bookings b ON b.availability_id = a.id
       WHERE a.date = $1 AND a.service_id = $2 AND a.is_open = true
       GROUP BY a.id, a.capacity, a.is_open`,
      [new_date, service_id]
    );

    if (!avResult.rows.length) {
      return res.status(400).json({
        success: false,
        message: 'No availability slot configured for the new date and service.',
      });
    }

    const av        = avResult.rows[0];
    const booked    = parseInt(av.booked);
    const available = av.capacity - booked;

    if (available < booking_ids.length) {
      return res.status(400).json({
        success: false,
        message: `New date only has ${available} slot(s) available, but ${booking_ids.length} booking(s) selected.`,
      });
    }

    //  Fetch the actual bookings (verify booking_status = confirmed) 
    const bkResult = await pool.query(
      `SELECT b.id, b.reference_code, b.guest_name, b.guest_email,
              s.name AS service_name
       FROM bookings b
       LEFT JOIN services s ON s.id = b.service_id
       WHERE b.id = ANY($1::uuid[])
         AND b.booking_status = 'confirmed'
         AND b.status NOT IN ('cancelled', 'picked_up')`,
      [booking_ids]
    );

    if (!bkResult.rows.length) {
      return res.status(400).json({
        success: false,
        message: 'No valid confirmed bookings found with the given IDs.',
      });
    }

    const bookings = bkResult.rows;

    //  Move bookings: update availability_id to new slot 
    await pool.query(
      `UPDATE bookings b
       SET availability_id = $1,
           queue_number = (base.max_q + r.rn)::int,
           updated_at = NOW()
       FROM (
         SELECT id, ROW_NUMBER() OVER (ORDER BY queue_number NULLS LAST, created_at) AS rn
         FROM bookings
         WHERE id = ANY($2::uuid[])
       ) r,
       (
         SELECT COALESCE(MAX(queue_number), 0) AS max_q
         FROM bookings
         WHERE availability_id = $1
       ) base
       WHERE b.id = r.id`,
      [av.id, bookings.map((x) => x.id)]
    );

    //  Audit log 
    await pool.query(
      `INSERT INTO audit_logs (user_id, action, target_table, details)
       VALUES ($1, 'Bulk reschedule', 'bookings', $2)`,
      [
        req.session.user.id,
        `Moved ${bookings.length} booking(s) from ${from_date} to ${new_date}`,
      ]
    );

    // Email affected customers
    let notified = 0;
    try {
      const { sendEmail } = require('../../../config/email');
      const oldDateDisp = new Date(from_date + 'T00:00:00')
        .toLocaleDateString('en-PH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      const newDateDisp = new Date(new_date + 'T00:00:00')
        .toLocaleDateString('en-PH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

      for (const b of bookings) {
        if (!b.guest_email) continue;
        try {
          await sendEmail({
            to:      b.guest_email,
            subject: `Your Booking Has Been Rescheduled - Ref ${b.reference_code}`,
            html: `
              <div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:24px;">
                <h2 style="color:#dc2626;">Herco Detailing Garage</h2>
                <p>Hi <strong>${escapeHtml(b.guest_name)}</strong>,</p>
                <p>Your booking has been rescheduled by our team.</p>
                <table style="width:100%;border-collapse:collapse;margin:16px 0;">
                  <tr>
                    <td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Reference</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;font-weight:700;">${b.reference_code}</td>
                  </tr>
                  <tr>
                    <td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Service</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;">${b.service_name}</td>
                  </tr>
                  <tr>
                    <td style="padding:8px;border:1px solid #e5e7eb;color:#ef4444;text-decoration:line-through;">Previous Date</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;color:#ef4444;text-decoration:line-through;">${oldDateDisp}</td>
                  </tr>
                  <tr>
                    <td style="padding:8px;border:1px solid #e5e7eb;color:#16a34a;font-weight:700;">New Date</td>
                    <td style="padding:8px;border:1px solid #e5e7eb;color:#16a34a;font-weight:700;">${newDateDisp}</td>
                  </tr>
                </table>
                <p>If you have any questions, please contact us directly.</p>
                <p style="color:#6b7280;font-size:13px;">- Herco Detailing Garage Team</p>
              </div>`,
          });
          notified++;
        } catch (emailErr) {
          console.error(`Reschedule email error for ${b.guest_email}:`, emailErr);
        }
      }
    } catch (emailModuleErr) {
      console.error('Email module load error:', emailModuleErr);
    }

    res.json({
      success:     true,
      rescheduled: bookings.length,
      notified,
      message:     `${bookings.length} booking(s) rescheduled. ${notified} customer(s) notified.`,
    });

  } catch (err) {
    console.error('POST /bookings/reschedule error:', err);
    return sendServerError(res, err);
  }
});

module.exports = router;
