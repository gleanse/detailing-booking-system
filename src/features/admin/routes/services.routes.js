const { sendServerError } = require('../../../shared/utils/http-error');
const { toText, toMoney, toInt } = require('../../../shared/utils/validate');
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const pool = require('../../../config/database');
const { logAudit } = require('../../../shared/utils/audit');
const PUBLIC_DIR = path.join(__dirname, '..', '..', '..', '..', 'public');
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
        const cloudinary = require('../../../config/cloudinary');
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
      const cloudinary = require('../../../config/cloudinary');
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

// iisang check para sa service at variant: pangalan, presyo, at oras
function checkItem({ name, price, duration_hours, description }) {
  if (toText(name, 100) === null) return 'Name must be 1 to 100 characters';
  if (toMoney(price) === null) return 'Price must be a number greater than 0';
  const noDuration = duration_hours === undefined || duration_hours === null || duration_hours === '';
  if (!noDuration && toInt(duration_hours, 1, 24) === null) {
  return 'Duration must be a whole number from 1 to 24 hours';
}
  if (description && toText(description, 2000, 0) === null) {
    return 'Description must be 2000 characters or less';
  }
  return null;
}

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
    return sendServerError(res, err);
  }
});

// POST /api/admin/services
router.post('/services', async (req, res) => {
  try {
    const invalid = checkItem(req.body);
    if (invalid) return res.status(400).json({ success: false, message: invalid });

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
    return sendServerError(res, err);
  }
});

// PUT /api/admin/services/:id
router.put('/services/:id', async (req, res) => {
  try {
    const invalid = checkItem(req.body);
    if (invalid) return res.status(400).json({ success: false, message: invalid });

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
    return sendServerError(res, err);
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
    return sendServerError(res, err);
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
    return sendServerError(res, err);
  }
});

// POST /api/admin/services/:id/variants
router.post('/services/:id/variants', async (req, res) => {
  try {
    const invalid = checkItem(req.body);
    if (invalid) return res.status(400).json({ success: false, message: invalid });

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
    return sendServerError(res, err);
  }
});

// PUT /api/admin/services/:serviceId/variants/:variantId
router.put('/services/:serviceId/variants/:variantId', async (req, res) => {
  try {
    const invalid = checkItem(req.body);
    if (invalid) return res.status(400).json({ success: false, message: invalid });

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
    return sendServerError(res, err);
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
    return sendServerError(res, err);
  }
});

module.exports = router;
