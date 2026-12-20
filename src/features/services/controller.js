const { sendServerError } = require('../../shared/utils/http-error');
const { getAllServices, getAvailabilityCalendar } = require('./queries');

const getServices = async (req, res) => {
  try {
    const services = await getAllServices();
    res.json({ success: true, data: services });
  } catch (error) {
    console.error('Get services error:', error);
    return sendServerError(res, error);
  }
};

// open dates grouped as { 'YYYY-MM-DD': [{ service_id, remaining }] }
const getAvailabilityByDate = async (req, res) => {
  try {
    const rows = await getAvailabilityCalendar();
    const data = {};
    for (const row of rows) {
      (data[row.date] ||= []).push({
        service_id: row.service_id,
        remaining: row.remaining,
      });
    }
    res.json({ success: true, data });
  } catch (error) {
    console.error('Get availability calendar error:', error);
    res
      .status(500)
      .json({ success: false, message: 'Could not load availability' });
  }
};

module.exports = { getServices, getAvailabilityByDate };
