const { sendServerError } = require('../../../shared/utils/http-error');
const { toText, toInt, isDate } = require('../../../shared/utils/validate');
const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');
const { logAudit } = require('../../../shared/utils/audit');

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
    return sendServerError(res, err);
  }
});

// GET /api/admin/closed-dates
router.get('/closed-dates', async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM closed_dates ORDER BY created_at DESC`);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

// POST /api/admin/availability
router.post('/availability', async (req, res) => {
  try {
    if (req.body.capacity && toInt(req.body.capacity, 0, 50) === null) {
      return res.status(400).json({ success: false, message: 'Capacity must be a whole number from 1 to 50' });
    }
    if (req.body.date && !isDate(req.body.date)) {
      return res.status(400).json({ success: false, message: 'Enter a valid date' });
    }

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
    return sendServerError(res, err);
  }
});

// PUT /api/admin/availability/:id
router.put('/availability/:id', async (req, res) => {
  try {
    if (req.body.capacity && toInt(req.body.capacity, 0, 50) === null) {
      return res.status(400).json({ success: false, message: 'Capacity must be a whole number from 1 to 50' });
    }
    if (req.body.date && !isDate(req.body.date)) {
      return res.status(400).json({ success: false, message: 'Enter a valid date' });
    }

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
    return sendServerError(res, err);
  }
});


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
    return sendServerError(res, err);
  }
});

// POST /api/admin/closed-dates
router.post('/closed-dates', async (req, res) => {
  try {
    const { type: kind, day_of_week: dow, date: day, reason: why } = req.body;
    if (kind === 'recurring' && toInt(dow, 0, 6) === null) {
      return res.status(400).json({ success: false, message: 'Invalid day of week' });
    }
    if (kind === 'specific' && !isDate(day)) {
      return res.status(400).json({ success: false, message: 'Enter a valid date' });
    }
    if (why && toText(why, 200, 0) === null) {
      return res.status(400).json({ success: false, message: 'Reason must be 200 characters or less' });
    }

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
    return sendServerError(res, err);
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
    return sendServerError(res, err);
  }
});

module.exports = router;
