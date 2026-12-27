// APP JAVASCRIPT
process.env.TZ = 'Asia/Manila';
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const pool = require('./config/database');
const redis = require('./config/redis');
const { apiRouter, pagesRouter } = require('./routes/index');

const app = express();

// MIDDLEWARE
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// IMPORTANT!!!!!
// trust proxy counts the proxies in front of the app: cloudflare, then render's proxy, then the app
// recheck this number if the host, domain or cdn setup changes, or guest strikes and holds will track the wrong address
app.set('trust proxy', 3);
// custom session store using ioredis
class RedisSessionStore extends session.Store {
  async get(sid, cb) {
    try {
      const data = await redis.get(`sess:${sid}`);
      if (!data) return cb(null, null);
      cb(null, typeof data === 'string' ? JSON.parse(data) : data);
    } catch (err) {
      cb(err);
    }
  }

  async set(sid, sessionData, cb) {
    try {
      const ttl = sessionData.cookie?.maxAge
        ? Math.floor(sessionData.cookie.maxAge / 1000)
        : 60 * 60 * 8;
      await redis.set(`sess:${sid}`, JSON.stringify(sessionData), 'EX', ttl);
      cb(null);
    } catch (err) {
      cb(err);
    }
  }

  async destroy(sid, cb) {
    try {
      await redis.del(`sess:${sid}`);
      cb(null);
    } catch (err) {
      cb(err);
    }
  }
}

// SESSION
app.use(
  session({
    store: new RedisSessionStore(),
    secret: process.env.SESSION_SECRET || 'herco-secret-key-change-this',
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 1000 * 60 * 60 * 8,
    },
  }),
);

app.use(express.static(path.join(__dirname, '../public')));
app.use('/styles', express.static(path.join(__dirname, './styles')));
app.use(
  '/phosphor',
  express.static(
    path.join(__dirname, '../node_modules/@phosphor-icons/web/src'),
  ),
);
app.use(
  '/fontawesome',
  express.static(path.join(__dirname, '../node_modules/@fortawesome/fontawesome-free')),
);
app.use(
  '/chartjs',
  express.static(path.join(__dirname, '../node_modules/chart.js/dist')),
);
app.use(
  '/fonts/dm-sans',
  express.static(path.join(__dirname, '../node_modules/@fontsource/dm-sans')),
);
app.use(
  '/fonts/bebas-neue',
  express.static(path.join(__dirname, '../node_modules/@fontsource/bebas-neue')),
);app.use(
  '/gsap',
  express.static(path.join(__dirname, '../node_modules/gsap/dist')),
);
app.use(
  '/jsqr',
  express.static(path.join(__dirname, '../node_modules/jsqr/dist')),
);
app.use(
  '/fonts/big-shoulders',
  express.static(
    path.join(__dirname, '../node_modules/@fontsource/big-shoulders-display'),
  ),
);

// DATABASE test
pool.query('SELECT NOW()', (err, res) => {
  if (err) {
    console.error('Database connection failed:', err.message);
  } else {
    console.log('Database connected at:', res.rows[0].now);
  }
});

const singleSession = require('./shared/middlewares/singleSession');

const demoNotice = require('./shared/middlewares/demoNotice');

// single-session check (admin/staff pages at API, hindi /api/auth)
app.use(['/admin', '/staff', '/api/admin', '/api/staff'], singleSession);

// PAGE routes
app.use(demoNotice);
app.use('/', pagesRouter);


// API routes
app.use('/api', apiRouter);

module.exports = app;
