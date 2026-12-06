const pool = require('../../config/database');
const { sendBookingReminderEmail } = require('../../shared/utils/email');

// Oras (Manila, naka-set ang TZ sa server.js) na pwede nang magpadala ng reminders
const REMINDER_START_HOUR = 7;

// Email reminder sa mga customer na ngayong araw ang booking
async function sendBookingReminders() {
  if (new Date().getHours() < REMINDER_START_HOUR) return { sent: 0, failed: 0 };

  const { rows } = await pool.query(
    `SELECT b.id, b.reference_code, b.queue_number,
            COALESCE(b.guest_email, u.email) AS email,
            COALESCE(b.guest_name, u.name)   AS name,
            s.name  AS service_name,
            sv.name AS variant_name
     FROM bookings b
     JOIN availability a           ON a.id = b.availability_id
     LEFT JOIN users u             ON u.id = b.user_id
     LEFT JOIN services s          ON s.id = b.service_id
     LEFT JOIN service_variants sv ON sv.id = b.variant_id
     WHERE a.date = CURRENT_DATE
       AND b.booking_status = 'confirmed'
       AND b.status = 'pending'
       AND b.is_walkin IS NOT TRUE
       AND b.reminder_sent_at IS NULL
       AND b.created_at::date < CURRENT_DATE
       AND COALESCE(b.guest_email, u.email) IS NOT NULL`,
  );

  let sent = 0;
  let failed = 0;

  for (const b of rows) {
    // i-claim muna para hindi madoble ang padala kahit may overlap na run
    const claim = await pool.query(
      `UPDATE bookings SET reminder_sent_at = NOW()
       WHERE id = $1 AND reminder_sent_at IS NULL
       RETURNING id`,
      [b.id],
    );
    if (!claim.rows.length) continue;

    try {
      await sendBookingReminderEmail({
        email: b.email,
        name: b.name,
        referenceCode: b.reference_code,
        queueNumber: b.queue_number,
        serviceName: b.service_name,
        variantName: b.variant_name,
      });
      sent++;
    } catch (err) {
      // ibalik sa null para ma-retry sa susunod na run
      await pool.query(
        `UPDATE bookings SET reminder_sent_at = NULL WHERE id = $1`,
        [b.id],
      );
      failed++;
      console.error(`[REMINDER] ${b.reference_code} failed:`, err.message);
    }
  }

  return { sent, failed };
}

module.exports = { sendBookingReminders };