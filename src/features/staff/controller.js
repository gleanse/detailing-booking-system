const { sendServerError } = require('../../shared/utils/http-error');
const { toText, toMoney, isDate, isEmail } = require('../../shared/utils/validate');
//CONTROLLER
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const redis = require('../../config/redis');
const { sendEmailVerificationEmail } = require('../../shared/utils/email');
const {
  getPasswordHash,
  updateStaffPassword,
  findEmailOwner,
  updateStaffEmail,
  updateStaffDetails,
} = require('./queries');
const { saveBookingQr, getBookingQrBuffer } = require('../../shared/utils/qr');
const PDFDocument = require('pdfkit');
const {
  getUpcomingBookings,
  getBookingsForDate,
  getCarriedOverBookings,
  getBookingByReferenceCode,
  getBookingById,
  getInProgressStaff,
  getMyInProgressBookings,
  updateBookingStatus,
  logBookingStatus,
  updateVariant,
  updateFinalPrice,
  markFullyPaid,
  getAvailabilityForDate,
  getNextQueueNumber,
  getAllActiveServices,
  createWalkInBooking,
  getVariantPrice,
  logAudit,
  getDoneNotPickedUp,
  getVariantsForService,
} = require('./queries');
const {
  sendBookingInProgressEmail,
  sendBookingDoneEmail,
  sendBookingPickedUpEmail,
} = require('../../shared/utils/email');
const {
  resolveWalkInDownPayment,
} = require('../../shared/utils/walkin-down-payment');
const { todayInManila } = require('../../shared/utils/date');

const getDashboardPage = (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'dashboard.html'));
};

const getWalkinPage = (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'walkin.html'));
};

const getScanPage = (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'scan.html'));
};

const getMe = (req, res) => {
  if (!req.session?.user) {
    return res
      .status(401)
      .json({ success: false, message: 'Not authenticated' });
  }
  res.json({ success: true, user: req.session.user });
};

const logout = (req, res) => {
  const userId = req.session?.user?.id;
  if (userId) redis.del(`online:${userId}`).catch(() => {});
  req.session.destroy((err) => {
    if (err) {
      return res.status(500).json({ success: false, message: 'Logout failed' });
    }
    res.json({ success: true, redirect: '/auth/login' });
  });
};

const getBookingsToday = async (req, res) => {
  try {
    const today = todayInManila();
    const date = req.query.date || today;
    const result = await getBookingsForDate(date);
    const carriedOver =
      date === today ? await getCarriedOverBookings(today) : [];

    res.json({
      success: true,
      date,
      bookings: result.bookings,
      carriedOver,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
    });
  } catch (err) {
    console.error('Get bookings today error:', err);
    return sendServerError(res, err);
  }
};

const getUpcoming = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const date = req.query.date || null;
    const result = await getUpcomingBookings({ page, limit: 5, date });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Get upcoming bookings error:', err);
    return sendServerError(res, err);
  }
};

const searchBooking = async (req, res) => {
  try {
    const { ref } = req.params;
    const booking = await getBookingByReferenceCode(ref);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    }
    res.json({ success: true, booking });
  } catch (err) {
    console.error('Search booking error:', err);
    return sendServerError(res, err);
  }
};

const patchStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const staffId = req.session.user.id;

    const allowed = ['in_progress', 'done', 'picked_up'];
    if (!allowed.includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid status' });
    }

    const booking = await getBookingById(id);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    }

    const validTransitions = {
      pending: ['in_progress'],
      in_progress: ['done'],
      done: ['picked_up'],
    };

    if (!validTransitions[booking.status]?.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot transition from ${booking.status} to ${status}`,
      });
    }

    const updated = await updateBookingStatus(id, status, staffId);
    await logBookingStatus(id, status, staffId);

    await logAudit({
      userId: staffId,
      action: `status_changed_to_${status}`,
      targetTable: 'bookings',
      targetId: id,
      details: `Booking ${booking.reference_code} marked as ${status}`,
    });

    const emailAddress = booking.guest_email || booking.customer_email;
    const emailName = booking.guest_name || booking.customer_name;
    const emailPayload = {
      email: emailAddress,
      name: emailName,
      referenceCode: booking.reference_code,
      queueNumber: booking.queue_number,
      serviceName: booking.service_name,
      variantName: booking.variant_name,
    };

    if (emailAddress) {
      try {
        if (status === 'in_progress')
          await sendBookingInProgressEmail(emailPayload);
        else if (status === 'done') await sendBookingDoneEmail(emailPayload);
        else if (status === 'picked_up')
          await sendBookingPickedUpEmail(emailPayload);
      } catch (emailErr) {
        console.error(`${status} email send failed:`, emailErr);
      }
    }

    res.json({ success: true, booking: updated });
  } catch (err) {
    console.error('Patch status error:', err);
    return sendServerError(res, err);
  }
};

// check at linis ng walk-in input; error message ang ibabalik kung may mali
const checkWalkIn = (body) => {
  const name = toText(body.guestName, 100, 2);
  // letters (kasama ñ), space, tuldok, apostrophe, at gitling lang
  if (name === null || !/^\p{L}[\p{L}\p{M} .'’-]*$/u.test(name)) {
    return 'Enter a valid name (letters only, 2 to 100 characters)';
  }
  body.guestName = name;

  if (body.guestPhone) {
    const phone = toText(body.guestPhone, 11, 11);
    if (phone === null || !/^09\d{9}$/.test(phone)) {
      return 'Enter a valid mobile number (11 digits, starts with 09)';
    }
    body.guestPhone = phone;
  }

  if (body.guestEmail) {
    const email = toText(body.guestEmail, 255);
    if (email === null || !isEmail(email)) return 'Enter a valid email address';
    body.guestEmail = email.toLowerCase();
  }

  const plate = toText(body.motorcyclePlate, 20);
  if (plate === null) return 'Plate number must be 1 to 20 characters';
  body.motorcyclePlate = plate;

  const optional = [
    ['motorcycleColor', 'Color', 50],
    ['motorcycleModel', 'Model', 50],
    ['motorcycleDescription', 'Description', 500],
  ];
  for (const [key, label, max] of optional) {
    if (!body[key]) continue;
    const text = toText(body[key], max, 0);
    if (text === null) return `${label} must be ${max} characters or less`;
    body[key] = text;
  }

  if (!isDate(body.date)) return 'Enter a valid date';
  if (body.date < todayInManila()) return 'Booking date cannot be in the past';

  const dp = body.downPayment;
  if (dp !== undefined && dp !== null && dp !== '' && toMoney(dp) === null) {
    return 'Down payment must be a number greater than 0, or leave it empty';
  }
  return null;
};

const patchVariant = async (req, res) => {
  try {
    const { id } = req.params;
    const { variantId } = req.body;
    const staffId = req.session.user.id;

    const booking = await getBookingById(id);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    }

    if (booking.booking_status === 'cancelled') {
      return res
        .status(400)
        .json({ success: false, message: 'This booking is cancelled' });
    }
    if (booking.status === 'picked_up' || booking.is_fully_paid) {
      return res.status(400).json({
        success: false,
        message: 'This booking is already settled, the variant can no longer be changed',
      });
    }
    // dapat sa service ng booking ang variant
    if ((await getVariantPrice(variantId, booking.service_id)) === null) {
      return res
        .status(400)
        .json({ success: false, message: 'Variant not found' });
    }

    const result = await updateVariant(id, variantId, staffId);
    if (!result) {
      return res
        .status(400)
        .json({ success: false, message: 'Variant not found' });
    }

    await logAudit({
      userId: staffId,
      action: 'variant_updated',
      targetTable: 'bookings',
      targetId: id,
      details: `Variant changed on booking ${booking.reference_code}. Old price: ${booking.amount}, New price: ${result.newPrice}, Remaining: ${result.remaining}`,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Patch variant error:', err);
    return sendServerError(res, err);
  }
};

const patchFinalPrice = async (req, res) => {
  try {
    const { id } = req.params;
    const { price, reason } = req.body;
    const staffId = req.session.user.id;
    const newPrice = parseFloat(price);
    const note = (reason || '').trim();

    if (isNaN(newPrice) || newPrice <= 0) {
      return res
        .status(400)
        .json({ success: false, message: 'Enter a valid price' });
    }
    if (note.length < 3 || note.length > 200) {
      return res.status(400).json({
        success: false,
        message: 'A reason of 3 to 200 characters is required',
      });
    }

    const booking = await getBookingById(id);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    }
    if (booking.status === 'picked_up' || booking.is_fully_paid) {
      return res.status(400).json({
        success: false,
        message:
          'This booking is already settled, the price can no longer be changed',
      });
    }

    const result = await updateFinalPrice(id, newPrice, staffId);
    if (!result) {
      return res
        .status(400)
        .json({ success: false, message: 'Payment record not found' });
    }
    if (result.belowPaid) {
      return res.status(400).json({
        success: false,
        message: `The new price is lower than the down payment already paid (${result.amountPaid}). Ask admin to handle the refund first.`,
      });
    }

    await logAudit({
      userId: staffId,
      action: 'price_adjusted',
      targetTable: 'bookings',
      targetId: id,
      details: `Final price changed on booking ${booking.reference_code}: ${result.oldPrice} to ${result.newPrice}. Reason: ${note}`,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Patch final price error:', err);
    return sendServerError(res, err);
  }
};

const patchFullyPaid = async (req, res) => {
  try {
    const { id } = req.params;
    const staffId = req.session.user.id;

    const booking = await getBookingById(id);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    }

    await markFullyPaid(id, staffId);

    await logAudit({
      userId: staffId,
      action: 'marked_fully_paid',
      targetTable: 'bookings',
      targetId: id,
      details: `Remaining balance collected for booking ${booking.reference_code}`,
    });

    res.json({ success: true, message: 'Booking marked as fully paid' });
  } catch (err) {
    console.error('Patch fully paid error:', err);
    return sendServerError(res, err);
  }
};

const getServices = async (req, res) => {
  try {
    const services = await getAllActiveServices();
    res.json({ success: true, services });
  } catch (err) {
    console.error('Get services error:', err);
    return sendServerError(res, err);
  }
};

const getVariants = async (req, res) => {
  try {
    const { serviceId } = req.params;
    const variants = await getVariantsForService(serviceId);
    res.json({ success: true, variants });
  } catch (err) {
    console.error('Get variants error:', err);
    return sendServerError(res, err);
  }
};

const getDateAvailability = async (req, res) => {
  try {
    const { serviceId } = req.params;
    const { date } = req.query;
    if (!serviceId || !date) {
      return res
        .status(400)
        .json({ success: false, message: 'serviceId and date are required' });
    }
    const availability = await getAvailabilityForDate(serviceId, date);
    if (!availability || !availability.is_open) {
      return res.json({
        success: true,
        available: false,
        full: false,
        noSlot: true,
      });
    }
    const confirmed = parseInt(availability.confirmed_count);
    const remaining = availability.capacity - confirmed;
    return res.json({
      success: true,
      available: true,
      full: remaining <= 0,
      remaining,
      capacity: availability.capacity,
      confirmed,
    });
  } catch (err) {
    console.error('Get date availability error:', err);
    return sendServerError(res, err);
  }
};

// returns bookings this staff personally marked as in_progress that are still in_progress
const getMyInProgress = async (req, res) => {
  try {
    const staffId = req.session.user.id;
    const bookings = await getMyInProgressBookings(staffId);
    res.json({ success: true, bookings });
  } catch (err) {
    console.error('Get my in progress error:', err);
    return sendServerError(res, err);
  }
};

// returns who marked a booking as in_progress - used by frontend to show ownership warning
const getStartedBy = async (req, res) => {
  try {
    const { id } = req.params;
    const staff = await getInProgressStaff(id);
    res.json({ success: true, startedBy: staff || null });
  } catch (err) {
    console.error('Get started by error:', err);
    return sendServerError(res, err);
  }
};

const postWalkIn = async (req, res) => {
  try {
    const required = ['serviceId', 'variantId', 'date', 'guestName', 'motorcyclePlate'];
    if (required.every((key) => req.body[key])) {
      const invalid = checkWalkIn(req.body);
      if (invalid) return res.status(400).json({ success: false, message: invalid });
    }

    const {
      serviceId,
      variantId,
      date,
      guestName,
      guestEmail,
      guestPhone,
      motorcyclePlate,
      motorcycleModel,
      motorcycleColor,
      motorcycleDescription,
    } = req.body;

    const staffId = req.session.user.id;

    if (!serviceId || !variantId || !date || !guestName || !motorcyclePlate) {
      return res.status(400).json({
        success: false,
        message: 'Service, variant, date, name, and plate are required',
      });
    }

    const availability = await getAvailabilityForDate(serviceId, date);
    if (!availability || !availability.is_open) {
      return res.status(400).json({
        success: false,
        message: 'No availability for this service on that date',
      });
    }

    const confirmed = parseInt(availability.confirmed_count);
    const todayStr = todayInManila();
    if (confirmed >= availability.capacity && date === todayStr) {
      return res.status(400).json({
        success: false,
        message: 'Date is at full capacity',
        full: true,
      });
    }

    const totalPrice = await getVariantPrice(variantId, serviceId);
    if (totalPrice === null) {
      return res
        .status(400)
        .json({ success: false, message: 'Variant not found' });
    }
    const payment = resolveWalkInDownPayment({
      bookingDate: date,
      downPayment: req.body.downPayment,
      totalPrice,
    });
    if (payment.error) {
      return res.status(400).json({ success: false, message: payment.error });
    }

    const queueNumber = await getNextQueueNumber(availability.id);
    const referenceCode =
      'HRC-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const qrUrl = await saveBookingQr(referenceCode);

    const booking = await createWalkInBooking({
      amountPaid: payment.amountPaid,
      serviceId,
      variantId,
      availabilityId: availability.id,
      guestName,
      guestEmail,
      guestPhone,
      motorcyclePlate,
      motorcycleModel,
      motorcycleColor,
      motorcycleDescription,
      queueNumber,
      referenceCode,
      qrCode: qrUrl,
      staffId,
    });

    await logAudit({
      userId: staffId,
      action: 'walkin_created',
      targetTable: 'bookings',
      targetId: booking.id,
      details: `Walk-in booking created: ${referenceCode} for ${guestName}`,
    });

    res.json({
      success: true,
      message: 'Walk-in booking created',
      booking: {
        ...booking,
        referenceCode,
        queueNumber,
        qrCode: qrUrl,
      },
    });
  } catch (err) {
    console.error('Walk-in create error:', err);
    return sendServerError(res, err);
  }
};

const downloadSlip = async (req, res) => {
  try {
    const { id } = req.params;
    const booking = await getBookingById(id);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    }

    const qrBuffer = await getBookingQrBuffer(booking.reference_code);
    const doc = new PDFDocument({ size: 'A5', margin: 40 });
    const filename = `slip-${booking.reference_code}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    doc.pipe(res);

    doc
      .fontSize(18)
      .font('Helvetica-Bold')
      .text('HERCO DETAILING GARAGE', { align: 'center' });
    doc
      .fontSize(10)
      .font('Helvetica')
      .fillColor('#666')
      .text('Booking Reference Slip', { align: 'center' });
    doc.moveDown(0.5);
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke('#ccc');
    doc.moveDown(0.5);

    doc.fillColor('#000');
    doc
      .fontSize(13)
      .font('Helvetica-Bold')
      .text(`Reference: ${booking.reference_code}`, { align: 'center' });
    doc
      .fontSize(11)
      .font('Helvetica')
      .text(`Queue No: ${booking.queue_number ?? '-'}`, { align: 'center' });
    doc.moveDown(0.5);
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke('#eee');
    doc.moveDown(0.5);

    const qrTopY = doc.y;
    doc.image(qrBuffer, 295, qrTopY, { width: 84 });
    doc.y = qrTopY;

    const field = (label, value) => {
      doc
        .fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#555')
        .text(label.toUpperCase(), { continued: false });
      doc
        .fontSize(10)
        .font('Helvetica')
        .fillColor('#000')
        .text(value || '-', { width: 245 });
      doc.moveDown(0.3);
    };

    field('Customer Name', booking.guest_name || booking.customer_name);
    field('Phone', booking.guest_phone || booking.customer_phone || '-');
    field('Service', booking.service_name);
    field('Variant', booking.variant_name);
    field(
      'Date',
      booking.booking_date
        ? new Date(booking.booking_date + 'T00:00:00').toDateString()
        : '-',
    );
    field('Motorcycle Plate', booking.motorcycle_plate);
    field('Motorcycle Model', booking.motorcycle_model);
    field('Color', booking.motorcycle_color);

    doc.moveDown(0.3);
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke('#eee');
    doc.moveDown(0.5);

    field('Amount', `PHP ${parseFloat(booking.amount || 0).toFixed(2)}`);
    field(
      'Amount Paid',
      `PHP ${parseFloat(booking.amount_paid || 0).toFixed(2)}`,
    );
    field(
      'Remaining Balance',
      `PHP ${parseFloat(booking.remaining_balance || 0).toFixed(2)}`,
    );
    field('Payment Method', booking.payment_method?.toUpperCase());

    doc.moveDown(1);
    doc
      .fontSize(8)
      .fillColor('#999')
      .text(
        'This slip serves as proof of booking. Present upon drop-off and pickup.',
        { align: 'center' },
      );

    doc.end();
  } catch (err) {
    console.error('Download slip error:', err);
    return sendServerError(res, err);
  }
};

const getBookingByIdHandler = async (req, res) => {
  try {
    const booking = await getBookingById(req.params.id);
    if (!booking)
      return res
        .status(404)
        .json({ success: false, message: 'Booking not found' });
    res.json({ success: true, booking });
  } catch (err) {
    console.error('Get booking by id error:', err);
    return sendServerError(res, err);
  }
};

const getDoneList = async (req, res) => {
  try {
    const bookings = await getDoneNotPickedUp();
    res.json({ success: true, bookings });
  } catch (err) {
    console.error('Get done list error:', err);
    return sendServerError(res, err);
  }
};

const OTP_MAX_ATTEMPTS = 5;
const otpKey = (userId) => `staff_email_otp:${userId}`;

const changeStaffPassword = async (req, res) => {
  try {
    const userId = req.session.user.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res
        .status(400)
        .json({ success: false, message: 'All fields are required.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters.',
      });
    }

    const user = await getPasswordHash(userId);
    if (!user?.password) {
      return res.status(400).json({
        success: false,
        message: 'Password change is not available for this account.',
      });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res
        .status(400)
        .json({ success: false, message: 'Current password is incorrect.' });
    }

    await updateStaffPassword(userId, await bcrypt.hash(newPassword, 10));
    res.json({ success: true, message: 'Password updated.' });
  } catch (err) {
    console.error('Change staff password error:', err);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
};

const requestStaffEmailChange = async (req, res) => {
  try {
    const userId = req.session.user.id;
    const normalized = (req.body.email || '').trim().toLowerCase();

    if (!normalized) {
      return res
        .status(400)
        .json({ success: false, message: 'Email is required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      return res
        .status(400)
        .json({ success: false, message: 'Enter a valid email address.' });
    }
    if (normalized === req.session.user.email.toLowerCase()) {
      return res.status(400).json({
        success: false,
        message: 'This is already your current email.',
      });
    }
    if (await findEmailOwner(normalized, userId)) {
      return res
        .status(400)
        .json({ success: false, message: 'Email is already in use.' });
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    await redis.set(
      otpKey(userId),
      JSON.stringify({ otp, newEmail: normalized, attempts: 0 }),
      'EX',
      600,
    );
    await sendEmailVerificationEmail({
      email: normalized,
      name: req.session.user.name,
      otp,
    });

    res.json({
      success: true,
      message: 'Verification code sent to your new email.',
    });
  } catch (err) {
    console.error('Request staff email change error:', err);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
};

const verifyStaffEmailChange = async (req, res) => {
  try {
    const userId = req.session.user.id;
    const otp = (req.body.otp || '').trim();

    if (!otp) {
      return res
        .status(400)
        .json({ success: false, message: 'Verification code is required.' });
    }

    const key = otpKey(userId);
    const stored = await redis.get(key);
    if (!stored) {
      return res.status(400).json({
        success: false,
        message: 'Verification code expired or not found. Request a new one.',
      });
    }

    const data = JSON.parse(stored);
    if (otp !== data.otp) {
      data.attempts += 1;
      if (data.attempts >= OTP_MAX_ATTEMPTS) {
        await redis.del(key);
        return res.status(429).json({
          success: false,
          message: 'Too many wrong codes. Request a new one.',
        });
      }
      const ttl = await redis.ttl(key);
      await redis.set(key, JSON.stringify(data), 'EX', ttl > 0 ? ttl : 600);
      return res
        .status(400)
        .json({ success: false, message: 'Invalid verification code.' });
    }

    const user = await updateStaffEmail(userId, data.newEmail);
    await redis.del(key);
    req.session.user = { ...req.session.user, email: user.email };
    res.json({ success: true, message: 'Email updated.', user });
  } catch (err) {
    if (err.code === '23505') {
      return res
        .status(400)
        .json({ success: false, message: 'Email is already in use.' });
    }
    console.error('Verify staff email change error:', err);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
};

const updateStaffProfile = async (req, res) => {
  try {
    const userId = req.session.user.id;
    const name = (req.body.name || '').trim();
    const phone = (req.body.phone || '').trim();

    if (!name) {
      return res
        .status(400)
        .json({ success: false, message: 'Name is required.' });
    }
    if (name.length > 255) {
      return res
        .status(400)
        .json({ success: false, message: 'Name is too long.' });
    }
    if (phone && !/^\+?[0-9]{7,20}$/.test(phone)) {
      return res
        .status(400)
        .json({ success: false, message: 'Enter a valid phone number.' });
    }

    const user = await updateStaffDetails(userId, name, phone || null);
    req.session.user = { ...req.session.user, name: user.name };
    res.json({ success: true, message: 'Profile updated.', user });
  } catch (err) {
    console.error('Update staff profile error:', err);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
};

module.exports = {
  updateStaffProfile,
  changeStaffPassword,
  requestStaffEmailChange,
  verifyStaffEmailChange,
  getDashboardPage,
  getWalkinPage,
  getScanPage,
  getMe,
  logout,
  getBookingsToday,
  getUpcoming,
  searchBooking,
  patchStatus,
  patchVariant,
  patchFinalPrice,
  patchFullyPaid,
  getServices,
  getVariants,
  getDateAvailability,
  getMyInProgress,
  getStartedBy,
  getBookingByIdHandler,
  postWalkIn,
  downloadSlip,
  getDoneList,
};
