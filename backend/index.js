require('dotenv').config();

// On Render, skip env validation at module load time — do it at startup instead
// This prevents the entire app from crashing if env vars are missing before server listens
// if (process.env.NODE_ENV !== 'test') {
//   const requiredEnvVars = [
//     'DATABASE_URL',
//     'JWT_SECRET',
//     'NODE_ENV',
//     'MAILJET_API_KEY',
//     'MAILJET_SECRET_KEY',
//   ];
//   const missingEnvVars = requiredEnvVars.filter(envVar => !process.env[envVar]);
//   if (missingEnvVars.length > 0) {
//     console.error('FATAL: Missing required environment variables:', missingEnvVars);
//     process.exit(1);
//   }
// }

const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN) {
  try {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.NODE_ENV || 'production',
      tracesSampleRate: 0.2,
    });
  } catch (err) {
    console.warn('[Sentry] Init failed (non-blocking):', err.message);
  }
}

const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
// Q125: Compression brotli (natif Node.js zlib) + gzip pour mobile
const compression = require('compression');
const zlib = require('zlib');

const authRoutes = require('./routes/auth');
const auth2FARoutes = require('./routes/auth-2fa');
const userRoutes = require('./routes/users');
const verificationRoutes = require('./routes/verification');
const subscriptionRoutes = require('./routes/subscriptions');
const projectRoutes = require('./routes/projects');
const professionalRoutes = require('./routes/professionals');
const quoteRoutes = require('./routes/quotes');
const messageRoutes = require('./routes/messages');
const companiesRoutes = require('./routes/companies');
const financesRoutes = require('./routes/finances');
const bookingsRoutes = require('./routes/bookings');
const reviewRoutes = require('./routes/reviews');
const paymentRoutes = require('./routes/payments');
const adminRoutes = require('./routes/admin');
const rolePermissionsRoutes = require('./routes/role-permissions');
const notificationRoutes = require('./routes/notifications');
const supportRoutes = require('./routes/support');
const portfolioProjectsRoutes = require('./routes/portfolio-projects');
const reportsRoutes = require('./routes/reports');
const disputeRoutes = require('./routes/disputes');
const availabilityRoutes = require('./routes/availability');
const packageRoutes = require('./routes/packages');
const searchRoutes = require('./routes/search');
const searchGlobalRoutes = require('./routes/search-global');
const badgeRoutes = require('./routes/badges');
const badgeAdminRoutes = require('./routes/badges-admin');
const referralRoutes = require('./routes/referrals');
const referralAdminRoutes = require('./routes/referrals-admin');
const kpisAdminRoutes = require('./routes/kpis-admin');
const analyticsRoutes = require('./routes/analytics');
const videoCallRoutes = require('./routes/videoCalls');
const healthRoutes = require('./routes/health');
const webhooksAdminRoutes = require('./routes/webhooks-admin');
const queuesAdminRoutes = require('./routes/queues-admin');
const backupsAdminRoutes = require('./routes/admin-backups');
const notificationTemplatesRoutes = require('./routes/notification-templates');
const notificationPreferencesRoutes = require('./routes/notification-preferences');
const docsRoutes = require('./routes/docs');
const webhooksGeniuspayRoutes = require('./routes/webhooks-geniuspay');
const paymentsRetryRoutes = require('./routes/payments-retry');
const searchFacetsRoutes = require('./routes/search-facets');
const analyticsDistributionRoutes = require('./routes/analytics-distribution');
const configVersionsRoutes = require('./routes/config-versions');
const adminFeatureFlagsRoutes = require('./routes/admin-feature-flags');
const adminExperimentsRoutes = require('./routes/admin-experiments');
const analyticsEventsRoutes = require('./routes/analytics-events');
const analyticsFunnelsRoutes = require('./routes/analytics-funnels');
const analyticsRetentionRoutes = require('./routes/analytics-retention');
const adminCostsRoutes = require('./routes/admin-costs');
const adminSlaRoutes = require('./routes/admin-sla');
const adminAlertsRoutes = require('./routes/admin-alerts');
const adminOncallRoutes = require('./routes/admin-oncall');
const adminDataRetentionRoutes = require('./routes/admin-data-retention');
const adminGdprRoutes = require('./routes/admin-gdpr');
const adminAnonymizationRoutes = require('./routes/admin-anonymization');
const adminDataInventoryRoutes = require('./routes/admin-data-inventory');
const mobileRoutes = require('./routes/mobile');
const bullStatusRoutes = require('./routes/bull-status');
const i18nMiddleware = require('./middleware/i18n');
const { mobileContextMiddleware } = require('./middleware/mobile-context');
const logger = require('./utils/logger');

// Firebase initialization
const { initializeFirebase, getMessaging } = require('./config/firebase-admin');
const { setMessaging } = require('./config/pushNotifications');

// Redis initialization for caching
const redis = require('./config/redis');
const { cacheGet, cacheInvalidate } = require('./middleware/cacheMiddleware');

// Q69: Response size limit middleware
const { responseSizeLimitMiddleware, setResponseLimitHeaders, validatePaginationMiddleware } = require('./middleware/response-size-limit');

const helmet = require('helmet');

const cookieParser = require('cookie-parser');

const app = express();
const server = http.createServer(app);
app.use(cookieParser());

// ERROR #16: Restrict private IPs in production
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
  : ['http://localhost:8081', 'http://localhost:19006'];

// En dev, accepter aussi les IPs locales et Expo Go
// En prod, restreindre strictement aux origines explicites
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push(
    'http://localhost:19000',
    'http://localhost:19001',
    /^exp:\/\//,
    /^http:\/\/192\.168\..*/,
    /^http:\/\/10\..*/
  );
} else {
  // Production: never allow private IPs
  logger.info('[CORS] Production mode: private IPs restricted', { publicOrigins: process.env.CORS_ORIGINS || 'localhost only' });
}

app.set('trust proxy', 1);
app.disable('x-powered-by');

// Helmet : CSP désactivée sur le panel admin (onclick inline + scripts CDN)
// Routes API : CSP restrictive + headers sécurité complets (corrige ZAP alerts)
const ADMIN_PANEL_PATH_EARLY = process.env.ADMIN_PANEL_PATH || '/admin';
app.use((req, res, next) => {
  if (req.path.startsWith(ADMIN_PANEL_PATH_EARLY) || req.path.startsWith('/admin')) {
    return helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "https://unpkg.com"],
          scriptSrcAttr: ["'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://unpkg.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:", "https://res.cloudinary.com", "https://*.openstreetmap.org", "https://unpkg.com", "https://*.tile.openstreetmap.org"],
          connectSrc: ["'self'", "https://api.ipify.org", "https://unpkg.com"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'"],
          baseUri: ["'self'"],
        },
      },
      frameguard: { action: 'deny' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })(req, res, next);
  }
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'none'"],
        styleSrc: ["'none'"],
        imgSrc: ["'none'"],
        connectSrc: ["'none'"],
        fontSrc: ["'none'"],
        objectSrc: ["'none'"],
        mediaSrc: ["'none'"],
        frameSrc: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    },
    frameguard: { action: 'deny' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })(req, res, next);
});

// Cache-Control: no-store sur les routes API sensibles (corrige ZAP alert)
// req.originalUrl contient le chemin complet (/api/v1/auth/login), pas req.path (/login)
const SENSITIVE_API_PATHS = ['/api/v1/auth', '/api/v1/payments', '/api/v1/users', '/api/v1/admin', '/api/v1/verification', '/api/v1/subscriptions'];
app.use((req, res, next) => {
  if (SENSITIVE_API_PATHS.some(p => req.originalUrl.startsWith(p))) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

app.use(cors({ origin: allowedOrigins, credentials: true }));

// Compression HTTP via le middleware éprouvé `compression` (gzip/deflate).
// Ne pas réécrire res.write/res.end ici : cela casse certains flux, les réponses
// sans corps et peut entrer en conflit avec la négociation Content-Encoding.
app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  },
}));
logger.info('[Compression] Compression HTTP gzip/deflate activée');

// Q69: Response size limit middleware - check Content-Length < 5MB
app.use(setResponseLimitHeaders);
app.use(responseSizeLimitMiddleware);
logger.info('[Q69] Response size limit middleware registered (5MB max)');

// Initialize Firebase
let firebaseApp = null;
try {
  firebaseApp = initializeFirebase();
  if (firebaseApp) {
    try {
      const messaging = getMessaging();
      setMessaging(messaging);
      logger.info('[Server] Firebase Cloud Messaging initialized');
    } catch (err) {
      logger.error('[Server] Firebase messaging initialization failed', { error: err.message });
    }
  }
} catch (err) {
  logger.error('[Server] Firebase init error', { error: err.message });
}

const io = new Server(server, {
  cors: { origin: allowedOrigins },
});

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes, réessayez dans quelques minutes' },
});
app.use(globalLimiter);

// ERROR #13: Add rate limiter to /uploads
const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 100,
  keyGenerator: (req) => req.user?.id || req.ip,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes de téléchargement, réessayez dans une heure' },
});

// API Versioning middleware
const { versioningHeadersMiddleware, apiRedirectMiddleware, versionValidationMiddleware } = require('./middleware/versioningMiddleware');

// Q59: API Timeout middleware for third-party endpoints
const { paymentTimeoutMiddleware, subscriptionTimeoutMiddleware } = require('./middleware/api-timeout');

// Serve favicon
app.use('/favicon.png', express.static(require('path').join(__dirname, '../public/favicon.png')));
app.use('/uploads', uploadLimiter, express.static(require('path').join(__dirname, '../uploads')));
app.use('/admin', express.static(require('path').join(__dirname, '../public/admin')));

// Q55 + Q56: Middleware de vérification de signature webhook
const { captureRawBody, webhookSignatureVerification } = require('./middleware/webhook-signature-verification');

// Q55: Capturer le body brut AVANT JSON parsing (pour signature verification)
app.use(captureRawBody);

// JSON parsing avec gestion spéciale des webhooks
app.use((req, res, next) => {
  // Skip JSON parsing for webhook endpoints (both old and new paths)
  if (req.originalUrl === '/api/payments/webhooks/geniuspay' ||
      req.originalUrl === '/api/payments/notify' ||
      req.originalUrl === '/api/subscriptions/notify' ||
      req.originalUrl === '/api/v1/webhooks/geniuspay' ||
      req.originalUrl === '/api/v1/payments/notify' ||
      req.originalUrl === '/api/v1/subscriptions/notify') {
    return next();
  }
  express.json({ limit: '1mb' })(req, res, next);
});

// Documentation routes (must be before /api routes)
app.use('/docs', docsRoutes);

// IMPORTANT: API Versioning Support
// Apply versioning middleware to all responses
app.use(versioningHeadersMiddleware);

// Q101/Q102: i18n — injecte req.locale et req.t() sur chaque requête
app.use(i18nMiddleware);

// Q127/Q128: Mobile context — détecte X-Battery-Saver et X-Network-Quality
app.use(mobileContextMiddleware);

// Redirect middleware: /api/* → /api/v1/* (for backwards compatibility)
// This must come before individual route handlers but after /api is established
const apiV0Redirect = (req, res, next) => {
  // Only redirect if the request path starts with /api/ but NOT /api/v1/
  if (req.path.match(/^\/api\/(?!v[0-9])/) && req.method !== 'OPTIONS') {
    const targetPath = `/api/v1${req.path.substring(4)}`;
    const fullUrl = targetPath + (req.url.includes('?') ? '?' + req.url.split('?')[1] : '');
    return res.redirect(308, fullUrl);
  }
  next();
};

// Injecte le cookie httpOnly adminToken comme Bearer header
// Appliqué sur /api/v1/quotes ET /api/v1/admin pour permettre l'accès depuis le back-office
const injectAdminCookie = (req, res, next) => {
  const cookieToken = req.cookies?.adminToken;
  if (cookieToken && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${cookieToken}`;
  }
  next();
};

// ============================================================
// API v1 Routes (New versioned structure)
// ============================================================
const apiV1Router = express.Router();

apiV1Router.use('/health', healthRoutes);
apiV1Router.use('/internal', bullStatusRoutes);
apiV1Router.use('/auth', authRoutes);
apiV1Router.use('/auth/2fa', auth2FARoutes);
apiV1Router.use('/users', userRoutes);
apiV1Router.use('/verification', verificationRoutes);
// Q59: Apply 30s timeout middleware to subscriptions routes
apiV1Router.use('/subscriptions', subscriptionTimeoutMiddleware, subscriptionRoutes);
apiV1Router.use('/projects', projectRoutes);
apiV1Router.use('/professionals', professionalRoutes);
apiV1Router.use('/quotes', injectAdminCookie, quoteRoutes);
apiV1Router.use('/messages', messageRoutes);
apiV1Router.use('/messaging', messageRoutes);
apiV1Router.use('/companies', companiesRoutes);
apiV1Router.use('/finances', financesRoutes);
apiV1Router.use('/bookings', bookingsRoutes);
apiV1Router.use('/reviews', reviewRoutes);
// Q59: Apply 30s timeout middleware to payment routes
apiV1Router.use('/payments', paymentTimeoutMiddleware, paymentRoutes);
// Q53: Payment retry routes
apiV1Router.use('/payments', paymentTimeoutMiddleware, paymentsRetryRoutes);
apiV1Router.use('/payment-stats', paymentRoutes);
apiV1Router.use('/admin', injectAdminCookie, adminRoutes);
apiV1Router.use('/admin/badges', injectAdminCookie, badgeAdminRoutes);
apiV1Router.use('/admin/referrals', injectAdminCookie, referralAdminRoutes);
apiV1Router.use('/admin/kpis', injectAdminCookie, kpisAdminRoutes);
apiV1Router.use('/admin/webhooks', injectAdminCookie, webhooksAdminRoutes);
apiV1Router.use('/admin/queues', injectAdminCookie, queuesAdminRoutes);
apiV1Router.use('/admin/backups', injectAdminCookie, backupsAdminRoutes);
// Q77 + Q78: Configuration versioning & rollback
apiV1Router.use('/admin/config/versions', injectAdminCookie, configVersionsRoutes);
// Q71: Feature flags management
apiV1Router.use('/admin/feature-flags', injectAdminCookie, adminFeatureFlagsRoutes);
// Q72: A/B testing experiments
apiV1Router.use('/admin/experiments', injectAdminCookie, adminExperimentsRoutes);
// Q87: Cost tracking
apiV1Router.use('/admin/costs', injectAdminCookie, adminCostsRoutes);
// Q88: SLA targets
apiV1Router.use('/admin/sla', injectAdminCookie, adminSlaRoutes);
// Q89: Alert events (history, acknowledge, silence)
apiV1Router.use('/admin/alerts', injectAdminCookie, adminAlertsRoutes);
// Q90: On-call rotation
apiV1Router.use('/admin/oncall', injectAdminCookie, adminOncallRoutes);
// Q91/Q92: Data retention & archival
apiV1Router.use('/admin/data-retention', injectAdminCookie, adminDataRetentionRoutes);
// Q93/Q94: GDPR deletion & soft delete management
apiV1Router.use('/admin/gdpr', injectAdminCookie, adminGdprRoutes);
// Q95/Q96: Anonymization & privacy aggregation
apiV1Router.use('/admin/anonymization', injectAdminCookie, adminAnonymizationRoutes);
// Q97/Q98: Personal data inventory & classification
apiV1Router.use('/admin/data-inventory', injectAdminCookie, adminDataInventoryRoutes);
apiV1Router.use('/role-permissions', injectAdminCookie, rolePermissionsRoutes);
apiV1Router.use('/support', supportRoutes);
apiV1Router.use('/portfolio-projects', portfolioProjectsRoutes);
apiV1Router.use('/notifications', notificationRoutes);
apiV1Router.use('/admin/notification-templates', injectAdminCookie, notificationTemplatesRoutes);
apiV1Router.use('/users/notification-preferences', notificationPreferencesRoutes);
apiV1Router.use('/reports', reportsRoutes);
apiV1Router.use('/moderation', reportsRoutes);
apiV1Router.use('/disputes', disputeRoutes);
apiV1Router.use('/availability', availabilityRoutes);
apiV1Router.use('/packages', packageRoutes);
apiV1Router.use('/search', searchRoutes);
apiV1Router.use('/search', searchFacetsRoutes);
apiV1Router.use('/search/global', searchGlobalRoutes);
apiV1Router.use('/badges', badgeRoutes);
apiV1Router.use('/referrals', referralRoutes);
apiV1Router.use('/analytics', analyticsRoutes);
apiV1Router.use('/analytics', analyticsDistributionRoutes);
// Q79-Q81: custom metrics, event tracking, user journey
apiV1Router.use('/analytics', analyticsEventsRoutes);
// Q82-Q83: funnel analysis, cohort analysis
apiV1Router.use('/analytics', analyticsFunnelsRoutes);
// Q84-Q86: retention, churn prediction, revenue
apiV1Router.use('/analytics', analyticsRetentionRoutes);
apiV1Router.use('/video-calls', videoCallRoutes);
apiV1Router.use('/webhooks/geniuspay', webhooksGeniuspayRoutes);
// Q120-Q124: Mobile-specific endpoints, offline support, sync, conflict resolution, delta sync
apiV1Router.use('/mobile', mobileRoutes);

// Mount versioned API routes
app.use('/api/v1', apiV1Router);

// Apply redirect middleware AFTER v1 routes to catch old /api/* paths
app.use(apiV0Redirect);

// Panel d'administration
const prismaForIPGuard = require('./config/db');
const fs = require('fs');
const adminPanelDir = require('path').join(__dirname, '../backoffice');

// Cache-busting : hash MD5 de dashboard.js calculé au démarrage
let dashboardHash = 'v1';
try {
  const content = fs.readFileSync(require('path').join(adminPanelDir, 'dashboard.js'));
  dashboardHash = require('crypto').createHash('md5').update(content).digest('hex').slice(0, 8);
} catch {}

// Restriction IP : lit la liste en DB (AppConfig key=admin_allowed_ips)
const adminIPGuard = async (req, res, next) => {
  try {
    const row = await prismaForIPGuard.appConfig.findUnique({ where: { key: 'admin_allowed_ips' } });
    let allowedIPs = [];
    if (row) { try { allowedIPs = JSON.parse(row.value).map(e => e.ip); } catch {} }
    if (allowedIPs.length === 0) return next();
    const clientIP = (req.ip || '').replace(/^::ffff:/, '').replace(/^::1$/, '127.0.0.1');
    if (allowedIPs.includes(clientIP)) return next();
    logger.warn('[AdminPanel] IP refusée', { clientIP });
    return res.status(403).send('Accès interdit');
  } catch { return res.status(503).send('Accès temporairement indisponible'); }
};

// Auth cookie : login.html, login.js et les assets statiques (.js/.css) sont publics
const adminPanelAuth = (req, res, next) => {
  if (req.path === '/login.html' || req.path === '/login.js') return next();
  if (req.path.match(/\.(js|css|png|jpg|ico|svg|woff2?)(\?.*)?$/)) return next();
  const token = req.cookies?.adminToken;
  if (!token) return res.redirect('/admin/login.html');
  try {
    const decoded = jwt.verify(
