// admin.routes.js - JSON API ONLY (used by apiRouter)
const express = require('express');
const bcrypt = require('bcrypt');
const router  = express.Router();
const path    = require('path');
const fs      = require('fs');
const pool    = require('../../config/database');
const crypto = require('crypto');
const { resolveWalkInDownPayment } = require('../../shared/utils/walkin-down-payment');
const { getNextQueueNumber } = require('../../shared/utils/queue-number');
const { logAudit } = require('../../shared/utils/audit');

const PUBLIC_DIR  = path.join(__dirname, '..', '..', '..', 'public');
const UPLOADS_DIR = path.join(PUBLIC_DIR, 'uploads', 'services');

// Safely create uploads folder
try {
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    console.log('[admin] Created uploads dir:', UPLOADS_DIR);
  }
} catch (e) {
  console.warn('[admin] Could not create uploads dir:', e.message);
}

// Delete old service image (local disk or Cloudinary)
async function deleteOldImage(imageUrl) {
  if (!imageUrl) return;
  try {
    if (imageUrl.startsWith('/uploads/services/')) {
      const oldPath = path.join(PUBLIC_DIR, imageUrl);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    } else if (imageUrl.includes('res.cloudinary.com') && imageUrl.includes('/herco-services/')) {
      const match = imageUrl.match(/\/upload\/(?:v\d+\/)?(herco-services\/[^.]+)\.[a-z]+$/i);
      if (match) {
        const cloudinary = require('../../config/cloudinary');
        await cloudinary.uploader.destroy(match[1]);
      }
    }
  } catch (e) {
    console.warn('[admin] deleteOldImage error:', e.message);
  }
}

//  Save base64 image (Cloudinary sa production, disk sa local)
async function saveBase64Image(base64String, oldImageUrl) {
  try {
    const matches = base64String.match(/^data:(.+);base64,(.+)$/);
    if (!matches) return null;

    const mimeType = matches[1];
    const data     = matches[2];

    // Validation - image files lang
    const allowedMimeTypes = ['image/jpeg', 'image/jpg', 'image/png'];
    if (!allowedMimeTypes.includes(mimeType)) {
      throw new Error(`Invalid file type: ${mimeType}. Images only (JPEG, PNG,).`);
    }

    let newUrl;
    if (process.env.NODE_ENV === 'production') {
      const cloudinary = require('../../config/cloudinary');
      const uploaded = await cloudinary.uploader.upload(base64String, {
        folder: 'herco-services',
        public_id: `svc_${Date.now()}`,
      });
      newUrl = uploaded.secure_url;
    } else {
      const ext      = mimeType.split('/')[1].replace('jpeg', 'jpg');
      const filename = `svc_${Date.now()}.${ext}`;
      fs.writeFileSync(path.join(UPLOADS_DIR, filename), Buffer.from(data, 'base64'));
      newUrl = `/uploads/services/${filename}`;
    }

    await deleteOldImage(oldImageUrl);
    return newUrl;
  } catch (e) {
    console.error('[admin] saveBase64Image error:', e.message);
    throw e; // ← importante - i-throw para ma-catch ng route
  }
}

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
    res.status(500).json({ success: false, message: err.message });
  }
});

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
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/bookings/pickup-pending
router.get('/bookings/pickup-pending', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT b.id, b.reference_code, b.guest_name, b.status,
             s.name AS service_name, p.is_fully_paid, p.remaining_balance
      FROM bookings b
      LEFT JOIN services s ON s.id = b.service_id
      LEFT JOIN payments p ON p.booking_id = b.id
      WHERE b.status = 'done' AND b.booking_status = 'confirmed'
      ORDER BY b.updated_at DESC
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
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
    res.status(500).json({ success: false, message: err.message });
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
        } = require('../../shared/utils/email');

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
    res.status(500).json({ success: false, message: err.message });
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
    res.status(500).json({ success: false, message: err.message });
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
    res.status(500).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// POST /api/admin/bookings/walkin
router.post('/bookings/walkin', async (req, res) => {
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
      'SELECT price FROM service_variants WHERE id = $1', [variant_id]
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
         is_walkin
       ) VALUES (
         $1, $2, $3, $4,
         'pending', 'confirmed',
         $5,
         $6, $7, $8,
         $9, $10, $11, $12,
         $13,
         true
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

    await client.query('COMMIT');

    const booking = insertResult.rows[0];

    // Audit log 
    const staffId = req.session?.user?.id || null;
    if (staffId) {
      pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Walk-in booking created', 'bookings', $2, $3)`,
        [staffId, booking.id, `Walk-in Ref: ${booking.reference_code}`]
      ).catch(e => console.error('Audit log error:', e));
    }

    //  Optional: confirmation email 
    if (guest_email) {
      try {
        const { sendEmail } = require('../../config/email');
        const dateDisp = new Date(booking_date + 'T00:00:00')
          .toLocaleDateString('en-PH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

        await sendEmail({
          to:      guest_email,
          subject: `Walk-in Booking Confirmed - Ref ${booking.reference_code}`,
          html: `
            <div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:24px;">
              <h2 style="color:#dc2626;">Herco Detailing Garage</h2>
              <p>Hi <strong>${guest_name}</strong>,</p>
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
      message:        'Walk-in booking confirmed.',
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /bookings/walkin error:', err);
    res.status(500).json({ success: false, message: err.message });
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
      const { sendEmail } = require('../../config/email');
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
                <p>Hi <strong>${b.guest_name}</strong>,</p>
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
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/services
router.get('/services', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT s.id, s.name, s.description, s.price, s.down_payment_amount, s.duration_hours, s.is_active, s.image_url,
             json_agg(
               json_build_object('id',sv.id,'name',sv.name,'price',sv.price)
               ORDER BY sv.price ASC
             ) FILTER (WHERE sv.id IS NOT NULL) AS variants
      FROM services s
      LEFT JOIN service_variants sv ON sv.service_id=s.id AND sv.is_active=true
      WHERE s.is_active=true
      GROUP BY s.id ORDER BY s.created_at ASC
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('Get services error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/services
router.post('/services', async (req, res) => {
  try {
    const { name, description, price, down_payment_amount, duration_hours, image_base64 } = req.body;

    if (!name || !price) {
      return res.status(400).json({ success: false, message: 'Name and price are required' });
    }
    if (isNaN(parseFloat(price)) || parseFloat(price) < 0) {
      return res.status(400).json({ success: false, message: 'Price must be a valid positive number' });
    }

    const downPayment = parseFloat(down_payment_amount);
    if (isNaN(downPayment) || downPayment <= 0) {
      return res.status(400).json({ success: false, message: 'Down payment must be greater than 0' });
    }
    if (downPayment > parseFloat(price)) {
      return res.status(400).json({ success: false, message: 'Down payment cannot be higher than the service price' });
    }

    let finalImageUrl = null;
    if (image_base64 && image_base64.startsWith('data:')) {
  try {
    finalImageUrl = await saveBase64Image(image_base64, null);
  } catch (imgErr) {
    return res.status(400).json({ success: false, message: imgErr.message });
  }
    }

    const result = await pool.query(
      `INSERT INTO services (name,description,price,down_payment_amount,duration_hours,image_url,is_active)
       VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id,name,description,price,down_payment_amount,duration_hours,image_url`,
      [name.trim(), description?.trim()||null, parseFloat(price),
       downPayment, duration_hours ? parseInt(duration_hours) : null, finalImageUrl]
    );

    const service = result.rows[0];
    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id,action,target_table,target_id,details) VALUES ($1,'Created service','services',$2,$3)`,
        [staffId, service.id, `Service "${name}" created`]
      );
    }

    res.status(201).json({ success: true, data: service, message: 'Service created successfully' });
  } catch (err) {
    console.error('Create service error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT /api/admin/services/:id
router.put('/services/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, price, down_payment_amount, duration_hours, image_base64, clear_image } = req.body;

    if (!name || !price) {
      return res.status(400).json({ success: false, message: 'Name and price are required' });
    }

    const downPayment = parseFloat(down_payment_amount);
    if (isNaN(downPayment) || downPayment <= 0) {
      return res.status(400).json({ success: false, message: 'Down payment must be greater than 0' });
    }
    const cheapest = await pool.query(
      'SELECT MIN(price) AS min_price FROM service_variants WHERE service_id=$1 AND is_active=true', [id]
    );
    const lowestPrice = Math.min(parseFloat(price), parseFloat(cheapest.rows[0].min_price ?? price));
    if (downPayment > lowestPrice) {
      return res.status(400).json({ success: false, message: `Down payment cannot be higher than the cheapest price (₱${lowestPrice})` });
    }

    const oldResult   = await pool.query('SELECT image_url FROM services WHERE id=$1', [id]);
    const oldImageUrl = oldResult.rows[0]?.image_url || null;

    let finalImageUrl = oldImageUrl;
    if (clear_image) {
      finalImageUrl = null;
      await deleteOldImage(oldImageUrl);
    } else if (image_base64 && image_base64.startsWith('data:')) {
  try {
    finalImageUrl = await saveBase64Image(image_base64, oldImageUrl);
  } catch (imgErr) {
    return res.status(400).json({ success: false, message: imgErr.message });
  }
    }

    const result = await pool.query(
      `UPDATE services SET name=$1,description=$2,price=$3,down_payment_amount=$4,duration_hours=$5,image_url=$6
       WHERE id=$7 AND is_active=true
       RETURNING id,name,description,price,down_payment_amount,duration_hours,image_url`,
      [name.trim(), description?.trim()||null, parseFloat(price),
       downPayment, duration_hours ? parseInt(duration_hours) : null, finalImageUrl, id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id,action,target_table,target_id,details) VALUES ($1,'Updated service','services',$2,$3)`,
        [staffId, id, `Service "${name}" updated`]
      );
    }

    res.json({ success: true, data: result.rows[0], message: 'Service updated successfully' });
  } catch (err) {
    console.error('Update service error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});
// DELETE /api/admin/services/:id
router.delete('/services/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE services SET is_active=false WHERE id=$1 RETURNING name`, [id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }
    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id,action,target_table,target_id,details) VALUES ($1,'Deleted service','services',$2,$3)`,
        [staffId, id, `Service "${result.rows[0].name}" soft-deleted`]
      );
    }
    res.json({ success: true, message: 'Service deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/services/:id/variants
router.get('/services/:id/variants', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id,name,price,duration_hours,is_active FROM service_variants
       WHERE service_id=$1 AND is_active=true ORDER BY price ASC`, [req.params.id]
    );
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/services/:id/variants
router.post('/services/:id/variants', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, price, duration_hours, force } = req.body;
    if (!name || !price) {
      return res.status(400).json({ success: false, message: 'Name and price are required' });
    }

    const downPaymentResult = await pool.query(
      'SELECT down_payment_amount FROM services WHERE id = $1', [id]
    );
    const servicePayment = downPaymentResult.rows[0]?.down_payment_amount;
    if (servicePayment && parseFloat(price) < parseFloat(servicePayment)) {
      return res.status(400).json({ success: false, message: `Variant price cannot be lower than the service down payment (₱${servicePayment})` });
    }

    // WARN: variant duration exceeds base service duration
    if (!force && duration_hours) {
      const svcResult = await pool.query(
        `SELECT duration_hours FROM services WHERE id = $1`, [id]
      );
      const baseDuration = svcResult.rows[0]?.duration_hours;
      if (baseDuration && parseInt(duration_hours) > baseDuration) {
        return res.status(200).json({
          success: false,
          code: 'VARIANT_DURATION_EXCEEDS',
          warning: true,
          message: `This variant's duration (${duration_hours}h) exceeds the base service duration (${baseDuration}h). Proceed anyway?`
        });
      }
    }

    const result = await pool.query(
      `INSERT INTO service_variants (service_id,name,price,duration_hours,is_active)
       VALUES ($1,$2,$3,$4,true) RETURNING id,name,price,duration_hours`,
      [id, name.trim(), parseFloat(price), duration_hours ? parseInt(duration_hours) : null]
    );

    await logAudit(req, 'Added variant', 'service_variants', result.rows[0].id,
      `Variant "${result.rows[0].name}" ₱${result.rows[0].price}`);

    res.status(201).json({ success: true, data: result.rows[0], message: 'Variant added successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT /api/admin/services/:serviceId/variants/:variantId
router.put('/services/:serviceId/variants/:variantId', async (req, res) => {
  try {
    const { serviceId, variantId } = req.params;
    const { name, price, duration_hours, force } = req.body;

    if (!name || !price) {
      return res.status(400).json({ success: false, message: 'Name and price are required' });
    }
    if (isNaN(parseFloat(price)) || parseFloat(price) < 0) {
      return res.status(400).json({ success: false, message: 'Enter a valid price' });
    }

    const svcResult = await pool.query(
      'SELECT down_payment_amount, duration_hours FROM services WHERE id = $1 AND is_active = true',
      [serviceId]
    );
    if (!svcResult.rows.length) {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }
    const { down_payment_amount, duration_hours: baseDuration } = svcResult.rows[0];

    if (down_payment_amount && parseFloat(price) < parseFloat(down_payment_amount)) {
      return res.status(400).json({
        success: false,
        message: `Variant price cannot be lower than the service down payment (₱${down_payment_amount})`
      });
    }

    if (!force && duration_hours && baseDuration && parseInt(duration_hours) > baseDuration) {
      return res.status(200).json({
        success: false,
        code: 'VARIANT_DURATION_EXCEEDS',
        warning: true,
        message: `This variant's duration (${duration_hours}h) exceeds the base service duration (${baseDuration}h). Proceed anyway?`
      });
    }

    const result = await pool.query(
      `UPDATE service_variants
          SET name = $1, price = $2, duration_hours = $3
        WHERE id = $4 AND service_id = $5 AND is_active = true
        RETURNING id, name, price, duration_hours`,
      [name.trim(), parseFloat(price), duration_hours ? parseInt(duration_hours) : null, variantId, serviceId]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Variant not found' });
    }

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Updated variant', 'service_variants', $2, $3)`,
        [staffId, variantId, `Variant "${name}" updated`]
      );
    }

    res.json({ success: true, data: result.rows[0], message: 'Variant updated successfully' });
  } catch (err) {
    console.error('Update variant error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/admin/services/:serviceId/variants/:variantId
router.delete('/services/:serviceId/variants/:variantId', async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE service_variants SET is_active=false
       WHERE id=$1 AND service_id=$2 AND is_active=true
       RETURNING id, name`,
      [req.params.variantId, req.params.serviceId]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Variant not found or already removed' });
    }

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Deleted variant', 'service_variants', $2, $3)`,
        [staffId, req.params.variantId, `Variant "${result.rows[0].name}" removed`]
      );
    }

    res.json({ success: true, message: 'Variant removed' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/availability
router.get('/availability', async (req, res) => {
  try {
    const { date } = req.query;
    let query = `
      SELECT a.id, a.service_id, a.date, a.capacity, a.is_open, s.name AS service_name,
             COUNT(b.id) FILTER (WHERE b.booking_status IN ('locked','confirmed')) AS bookings_count
      FROM availability a
      LEFT JOIN services s ON s.id=a.service_id
      LEFT JOIN bookings b ON b.availability_id=a.id
    `;
    const params = [];
    if (date) { params.push(date); query += ` WHERE a.date=$1`; }
    else       { query += ` WHERE a.date>=CURRENT_DATE`; }
    query += ` GROUP BY a.id,a.service_id,a.date,a.capacity,a.is_open,s.name ORDER BY a.date ASC LIMIT 60`;
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/admin/closed-dates
router.get('/closed-dates', async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM closed_dates ORDER BY created_at DESC`);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/accounts
router.post('/accounts', async (req, res) => {
  try {
    const { name, email, role, password } = req.body;

    if (!name || !email || !role || !password) {
      return res
        .status(400)
        .json({ success: false, message: 'All fields are required' });
    }

    if (!['admin', 'staff'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid role' });
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters',
      });
    }

    const normalizedEmail = email.toLowerCase();

    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [
      normalizedEmail,
    ]);
    if (existing.rows.length > 0) {
      return res
        .status(400)
        .json({ success: false, message: 'Email already in use' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await pool.query(
      `INSERT INTO users (name, email, password, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, role`,
      [name, normalizedEmail, hashedPassword, role]
    );

    await logAudit(req, 'Created account', 'users', result.rows[0].id,
      `Account "${result.rows[0].name}" (${result.rows[0].role})`);

    res.json({
      success: true,
      message: 'Account created successfully',
      user: result.rows[0],
    });
  } catch (err) {
    console.error('Create account error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/accounts
router.get('/accounts', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id,name,email,role,created_at FROM users WHERE role IN ('admin','staff') ORDER BY created_at DESC`
    );
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// I-paste ito sa admin.routes.js, sa ilalim ng `router.get('/accounts', ...)`
// (hindi kailangan ng bagong require, gamit na ang pool at bcrypt)

// PUT /api/admin/accounts/:id
router.put('/accounts/:id', async (req, res) => {
  try {
    if (req.session?.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only admins can edit accounts.' });
    }

    const { id } = req.params;
    const { name, email, role, password } = req.body;

    const cleanName = (name || '').trim();
    const normalizedEmail = (email || '').trim().toLowerCase();

    if (!cleanName || !normalizedEmail || !role) {
      return res.status(400).json({ success: false, message: 'Name, email, and role are required' });
    }
    if (cleanName.length < 2 || cleanName.length > 255) {
      return res.status(400).json({ success: false, message: 'Name must be 2 to 255 characters' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }
    if (!['admin', 'staff'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid role' });
    }
    if (password && password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }

    const existing = await pool.query(
      `SELECT id, name, email, role FROM users WHERE id = $1 AND role IN ('admin','staff')`,
      [id]
    );
    if (!existing.rows.length) {
      return res.status(404).json({ success: false, message: 'Account not found' });
    }
    const old = existing.rows[0];

    // Bawal baguhin ang sariling role (para hindi ma-lock out ang admin)
    if (req.session.user.id === id && role !== old.role) {
      return res.status(400).json({ success: false, message: 'You cannot change your own role.' });
    }

    // Email dapat unique
    const dup = await pool.query(
      'SELECT id FROM users WHERE email = $1 AND id <> $2',
      [normalizedEmail, id]
    );
    if (dup.rows.length) {
      return res.status(400).json({ success: false, message: 'Email already in use' });
    }

    let result;
    if (password) {
      const hashed = await bcrypt.hash(password, 10);
      result = await pool.query(
        `UPDATE users SET name = $1, email = $2, role = $3, password = $4
         WHERE id = $5 RETURNING id, name, email, role`,
        [cleanName, normalizedEmail, role, hashed, id]
      );
    } else {
      result = await pool.query(
        `UPDATE users SET name = $1, email = $2, role = $3
         WHERE id = $4 RETURNING id, name, email, role`,
        [cleanName, normalizedEmail, role, id]
      );
    }

    // Audit log: ilista kung ano ang nabago (walang password na ilalagay)
    const changes = [];
    if (old.name !== cleanName)            changes.push(`name: "${old.name}" → "${cleanName}"`);
    if (old.email !== normalizedEmail)     changes.push(`email: ${old.email} → ${normalizedEmail}`);
    if (old.role !== role)                 changes.push(`role: ${old.role} → ${role}`);
    if (password)                          changes.push('password reset');

    await pool.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, 'Updated account', 'users', $2, $3)`,
      [
        req.session.user.id,
        id,
        `Account "${old.name}": ${changes.length ? changes.join(', ') : 'no changes'}`,
      ]
    );

    res.json({ success: true, message: 'Account updated successfully', user: result.rows[0] });
  } catch (err) {
    console.error('Update account error:', err);
    if (err.code === '23505') {
      return res.status(400).json({ success: false, message: 'Email already in use' });
    }
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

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

// GET /api/admin/audit-logs
router.get('/audit-logs', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT al.id,al.action,al.target_table,al.target_id,al.details,al.created_at,u.name AS user_name
      FROM audit_logs al LEFT JOIN users u ON u.id=al.user_id
      ORDER BY al.created_at DESC LIMIT 500
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/availability
router.post('/availability', async (req, res) => {
  try {
    const { service_id, date, capacity, is_open, force } = req.body;

    if (!service_id || !date || !capacity) {
      return res.status(400).json({ success: false, message: 'service_id, date, and capacity are required' });
    }

    const cap = parseInt(capacity);

    //  BLOCK: capacity 0 
    if (cap < 1) {
      return res.status(400).json({
        success: false,
        code: 'CAPACITY_ZERO',
        message: 'Capacity cannot be set to 0. Use the Closed Dates feature to block a date instead.'
      });
    }

    //  BLOCK: past date
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const targetDate = new Date(date + 'T00:00:00');
    if (targetDate < today) {
      return res.status(400).json({
        success: false,
        code: 'PAST_DATE',
        message: 'Cannot set availability for a past date.'
      });
    }

    // WARN: no staff accounts (unless forced)
    if (!force) {
      const staffCount = await pool.query(
        `SELECT COUNT(*) AS count FROM users WHERE role IN ('admin','staff')`
      );
      if (parseInt(staffCount.rows[0].count) === 0) {
        return res.status(200).json({
          success: false,
          code: 'NO_STAFF',
          warning: true,
          message: 'No staff accounts exist. Are you sure you want to set availability with no staff to handle bookings?'
        });
      }

      // WARN: only 1 active staff 
      if (parseInt(staffCount.rows[0].count) === 1 && cap > 3) {
        return res.status(200).json({
          success: false,
          code: 'LOW_STAFF',
          warning: true,
          message: `Only 1 staff account exists. A capacity of ${cap} may be difficult for one person to handle. Proceed anyway?`
        });
      }
    }

    // WARN: capacity × service duration exceeds 9 working hours
    if (!force) {
      const svcResult = await pool.query(
        `SELECT duration_hours FROM services WHERE id = $1`, [service_id]
      );
      const baseDuration = svcResult.rows[0]?.duration_hours || 0;
      if (baseDuration > 0 && cap * baseDuration > 9) {
        return res.status(200).json({
          success: false,
          code: 'EXCEEDS_HOURS',
          warning: true,
          message: `Setting capacity to ${cap} with a ${baseDuration}h service duration totals ${cap * baseDuration} hours - exceeding the 9-hour workday. Proceed anyway?`
        });
      }
    }

    // WARN: setting capacity on today's date 
    const isToday = targetDate.getTime() === today.getTime();
    if (!force && isToday) {
      return res.status(200).json({
        success: false,
        code: 'TODAY_DATE',
        warning: true,
        message: 'You are setting availability for today. This may affect active operations. Proceed anyway?'
      });
    }

    // SAVE 
    const result = await pool.query(
      `INSERT INTO availability (service_id, date, capacity, is_open)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (service_id, date)
       DO UPDATE SET capacity = $3, is_open = $4
       RETURNING id, date, capacity, is_open`,
      [service_id, date, cap, is_open !== false]
    );

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Set availability capacity', 'availability', $2, $3)`,
        [staffId, result.rows[0].id, `Capacity ${cap} set for date ${date}`]
      );
    }

    res.status(201).json({ success: true, data: result.rows[0], message: 'Capacity saved successfully' });
  } catch (err) {
    console.error('Create availability error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT /api/admin/availability/:id
router.put('/availability/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { capacity, is_open, date, force } = req.body;

    const cap = parseInt(capacity);

    // BLOCK: capacity 0 
    if (!capacity || cap < 1) {
      return res.status(400).json({
        success: false,
        code: 'CAPACITY_ZERO',
        message: 'Capacity cannot be set to 0. Use the Closed Dates feature to block a date instead.'
      });
    }

    // Fetch existing row for checks
    // TIMEZONE FIX: to_char para string na 'YYYY-MM-DD' ang avail_date (hindi Date object)
    const existing = await pool.query(
      `SELECT a.*, s.duration_hours AS service_duration,
              to_char(a.date, 'YYYY-MM-DD') AS avail_date
       FROM availability a
       LEFT JOIN services s ON s.id = a.service_id
       WHERE a.id = $1`, [id]
    );

    if (!existing.rows.length) {
      return res.status(404).json({ success: false, message: 'Availability entry not found' });
    }

    const row = existing.rows[0];
    // TIMEZONE FIX: huwag nang gumamit ng toISOString() (UTC) dito
    const targetDateStr = date || row.avail_date;
    const targetDate = new Date(targetDateStr + 'T00:00:00');
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // BLOCK: past date 
    if (targetDate < today) {
      return res.status(400).json({
        success: false,
        code: 'PAST_DATE',
        message: 'Cannot modify availability for a past date.'
      });
    }

    // BLOCK: reducing below confirmed bookings
    const bookedResult = await pool.query(
      `SELECT COUNT(*) AS count FROM bookings
       WHERE availability_id = $1 AND booking_status = 'confirmed'`, [id]
    );
    const confirmedCount = parseInt(bookedResult.rows[0].count);
    if (cap < confirmedCount) {
      return res.status(400).json({
        success: false,
        code: 'BELOW_CONFIRMED',
        message: `Cannot reduce capacity to ${cap}. There are already ${confirmedCount} confirmed booking(s) for this date/service.`
      });
    }

    if (!force) {
      // WARN: exceeds working hours
      const baseDuration = row.service_duration || 0;
      if (baseDuration > 0 && cap * baseDuration > 9) {
        return res.status(200).json({
          success: false,
          code: 'EXCEEDS_HOURS',
          warning: true,
          message: `Setting capacity to ${cap} with a ${baseDuration}h service duration totals ${cap * baseDuration} hours - exceeding the 9-hour workday. Proceed anyway?`
        });
      }

      // WARN: today's date 
      const isToday = targetDate.getTime() === today.getTime();
      if (isToday) {
        return res.status(200).json({
          success: false,
          code: 'TODAY_DATE',
          warning: true,
          message: 'You are modifying capacity for today. This may affect active operations. Proceed anyway?'
        });
      }
    }

    // SAVE 
    const result = await pool.query(
      `UPDATE availability
       SET capacity = $1, is_open = $2, date = COALESCE($3, date)
       WHERE id = $4
       RETURNING id, date, capacity, is_open`,
      [cap, is_open !== false, date || null, id]
    );

    await logAudit(req, 'Updated availability', 'availability', id,
      `Date: ${targetDateStr}, capacity: ${row.capacity} → ${cap}`);

    res.json({ success: true, data: result.rows[0], message: 'Capacity updated successfully' });
  } catch (err) {
    console.error('Update availability error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Palitan ang buong `router.delete('/availability/:id', ...)` sa admin.routes.js ng code na ito

// DELETE /api/admin/availability/:id
router.delete('/availability/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Bawal i-delete kung may booking na naka-link (kahit cancelled/expired, kasi history yun)
    const linked = await pool.query(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE booking_status IN ('locked','confirmed')) AS active
       FROM bookings
       WHERE availability_id = $1`,
      [id]
    );
    const total  = parseInt(linked.rows[0].total);
    const active = parseInt(linked.rows[0].active);

    if (total > 0) {
      return res.status(400).json({
        success: false,
        code: 'HAS_BOOKINGS',
        message: active > 0
          ? `Cannot delete: ${active} active booking(s) are scheduled on this date. Reschedule or cancel them first, or use Edit to close this slot instead.`
          : `Cannot delete: this date has ${total} past booking record(s). Use Edit and set the status to Closed instead.`,
      });
    }

    const result = await pool.query(
      `DELETE FROM availability WHERE id = $1 RETURNING id, to_char(date, 'YYYY-MM-DD') AS date`,
      [id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Availability entry not found' });
    }

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Deleted availability', 'availability', $2, $3)`,
        [staffId, id, `Availability entry for ${result.rows[0].date} deleted`]
      ).catch(e => console.error('Audit log error:', e));
    }

    res.json({ success: true, message: 'Availability entry deleted' });
  } catch (err) {
    console.error('Delete availability error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});


// POST /api/admin/closed-dates
router.post('/closed-dates', async (req, res) => {
  try {
    const { type, day_of_week, date, reason } = req.body;

    if (!type || !['recurring', 'specific'].includes(type)) {
      return res.status(400).json({ success: false, message: 'Type must be recurring or specific' });
    }
    if (type === 'recurring' && day_of_week === undefined) {
      return res.status(400).json({ success: false, message: 'day_of_week is required for recurring closure' });
    }
    if (type === 'specific' && !date) {
      return res.status(400).json({ success: false, message: 'date is required for specific closure' });
    }

    const result = await pool.query(
      `INSERT INTO closed_dates (type, day_of_week, date, reason)
       VALUES ($1, $2, $3, $4)
       RETURNING id, type, day_of_week, date, reason`,
      [type, type === 'recurring' ? parseInt(day_of_week) : null, type === 'specific' ? date : null, reason || null]
    );

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Added closed date', 'closed_dates', $2, $3)`,
        [staffId, result.rows[0].id, `Closure: ${type}, ${reason || 'no reason'}`]
      );
    }

    res.status(201).json({ success: true, data: result.rows[0], message: 'Closure added successfully' });
  } catch (err) {
    console.error('Create closed date error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/admin/closed-dates/:id
router.delete('/closed-dates/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `DELETE FROM closed_dates WHERE id = $1
       RETURNING id, type, to_char(date, 'YYYY-MM-DD') AS date, reason`,
      [id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Closed date not found' });
    }

    const cd = result.rows[0];
    await logAudit(req, 'Deleted closed date', 'closed_dates', cd.id,
      `Closure: ${cd.type}${cd.date ? ' ' + cd.date : ''}, ${cd.reason || 'no reason'}`);

    res.json({ success: true, message: 'Closure deleted successfully' });
  } catch (err) {
    console.error('Delete closed date error:', err);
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

router.delete('/accounts/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Prevent self-deletion
    if (req.session?.user?.id === id) {
      return res.status(400).json({ success: false, message: 'You cannot remove your own account.' });
    }

    const result = await pool.query(
      `DELETE FROM users WHERE id = $1 AND role IN ('admin','staff') RETURNING id, name`,
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }

    const staffId = req.session?.user?.id || null;
    if (staffId) {
      await pool.query(
        `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
         VALUES ($1, 'Deleted staff account', 'users', $2, $3)`,
        [staffId, id, `Account "${result.rows[0].name}" deleted`]
      );
    }

    res.json({ success: true, message: 'Account removed successfully.' });
  } catch (err) {
    console.error('Delete staff error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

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
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;