const pool = require('../../config/database');

// get all active services with their variants
const getAllServices = async () => {
  const result = await pool.query(`
    SELECT 
      s.id,
      s.name,
      s.description,
      s.price,
      s.down_payment_amount,
      s.duration_hours,
      s.image_url,
      json_agg(
        json_build_object(
          'id', sv.id,
          'name', sv.name,
          'price', sv.price,
          'duration_hours', sv.duration_hours
        ) ORDER BY sv.price ASC
      ) AS variants
    FROM services s
    LEFT JOIN service_variants sv ON sv.service_id = s.id AND sv.is_active = true
    WHERE s.is_active = true
    GROUP BY s.id
    ORDER BY s.created_at ASC
  `);
  return result.rows;
};

// every future open date with the slots left per service
const getAvailabilityCalendar = async () => {
  const result = await pool.query(`
    SELECT
      TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
      a.service_id,
      (a.capacity - COUNT(b.id) FILTER (
        WHERE b.booking_status IN ('locked', 'confirmed')
      ))::int AS remaining
    FROM availability a
    JOIN services s ON s.id = a.service_id AND s.is_active = true
    LEFT JOIN bookings b ON b.availability_id = a.id
    WHERE
      a.is_open = true
      AND a.date > (NOW() AT TIME ZONE 'Asia/Manila')::date
      AND NOT EXISTS (
        SELECT 1 FROM closed_dates cd
        WHERE
          (cd.type = 'specific' AND cd.date = a.date)
          OR (cd.type = 'recurring' AND cd.day_of_week = EXTRACT(DOW FROM a.date))
      )
    GROUP BY a.id, a.date, a.service_id, a.capacity
    HAVING a.capacity - COUNT(b.id) FILTER (
      WHERE b.booking_status IN ('locked', 'confirmed')
    ) > 0
    ORDER BY a.date ASC, a.service_id ASC
  `);
  return result.rows;
};

module.exports = { getAllServices, getAvailabilityCalendar };
