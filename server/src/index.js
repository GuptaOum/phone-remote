require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const db = require('./services/db');
const { setupSignaling, presence } = require('./services/signaling');
const { setupAuthRoutes } = require('./routes/auth');
const { setupFileRoutes } = require('./routes/files');
const { setupOAuthRoutes } = require('./routes/oauth');
const { setupMcpRoutes } = require('./routes/mcp');
const { startDraining, waitForIdle } = require('./services/transferLimits');
const { errorHandler } = require('./middleware/errorHandler');
const { logger } = require('./middleware/logger');

const PORT = process.env.PORT || 3000;

async function main() {
  await db.init();

  const app = express();
  const server = http.createServer(app);
  // ws accepts 100 MB messages by default; the largest real one (a long file
  // listing or a screenshot) is a few MB.
  const wss = new WebSocket.Server({ server, maxPayload: 16 * 1024 * 1024 });

  app.set('trust proxy', 1); // nginx terminates TLS — needed so req.protocol reports https
  app.use(cors());
  // No page of ours may be shown inside another site (clickjacking on the
  // OAuth approval page would hand out a token), and HTTPS only.
  app.use((req, res, next) => {
    res.set({
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      // OpenStreetMap's tile servers refuse requests with no Referer, so send the site name only.
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Strict-Transport-Security': 'max-age=31536000',
    });
    next();
  });
  // Small bodies only. /mcp is skipped: it parses its own larger body (base64
  // files) after checking the caller's token.
  const smallJson = express.json({ limit: '100kb' });
  app.use((req, res, next) => (/^\/mcp\/?$/i.test(req.path) ? next() : smallJson(req, res, next)));
  app.use(express.urlencoded({ extended: false })); // OAuth token exchange uses form-encoded bodies
  app.use(logger);

  // The web UI is the React app (client/). server/public only holds the
  // OAuth consent page used by the MCP connector, plus its stylesheet.
  const clientCandidates = [
    path.join(__dirname, '../../client/dist'),
    path.join(__dirname, '../dist'),
    path.join(__dirname, '../client/dist'),
  ];
  const CLIENT_DIST = clientCandidates.find((p) => fs.existsSync(path.join(p, 'index.html')));
  const PUBLIC = path.join(__dirname, '../public');

  if (CLIENT_DIST) {
    console.log(`🚀 Serving React + Vite SPA from: ${CLIENT_DIST}`);
    app.use(express.static(CLIENT_DIST));
  }
  app.use(express.static(PUBLIC));
  // Large downloads (the Android APK) live in a mounted folder, not the image:
  // replacing the APK is a file copy, no rebuild. Served at the site root.
  const DOWNLOADS = process.env.DOWNLOADS_DIR;
  if (DOWNLOADS && fs.existsSync(DOWNLOADS)) app.use(express.static(DOWNLOADS));

  // Page routes
  if (CLIENT_DIST) {
    const spaIndex = path.join(CLIENT_DIST, 'index.html');
    app.get(['/', '/login', '/dashboard', '/mirror', '/camera', '/files', '/location', '/mcp-test'], (_, res) => {
      res.sendFile(spaIndex);
    });
  } else {
    console.warn('⚠️  React client not built (client/dist missing) — run `npm run build` in client/ or use the Docker image.');
    app.get(['/', '/login', '/dashboard', '/mirror', '/camera', '/files', '/location', '/mcp-test'], (_, res) => {
      res.status(503).send('Web UI not built. Build client/ (npm run build) or run the Docker image.');
    });
  }

  // Deploys and Docker go by the status code: 503 keeps a new copy that cannot
  // read the database from going live. The reason goes to the log only, since
  // anyone can call this.
  app.get('/health', async (_, res) => {
    try {
      await db.ping();
      res.json({ ok: true });
    } catch (e) {
      console.error('Health check failed:', e.message);
      res.status(503).json({ ok: false });
    }
  });

  // Unauthenticated, so bad input must get an answer rather than throw.
  app.get('/qr', async (req, res) => {
    const url = req.query.url || `http://localhost:${PORT}`;
    if (typeof url !== 'string' || url.length > 2000) return res.status(400).json({ error: 'Invalid url' });
    try {
      res.json({ qr: await QRCode.toDataURL(url) });
    } catch (_) {
      res.status(400).json({ error: 'Invalid url' });
    }
  });

  setupAuthRoutes(app, presence);
  setupFileRoutes(app);
  setupSignaling(wss, app);
  setupOAuthRoutes(app);
  setupMcpRoutes(app);

  // SPA fallback for client-side routing on page refresh
  if (CLIENT_DIST) {
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/mcp') || req.path.startsWith('/oauth') || req.path.startsWith('/ws')) {
        return next();
      }
      res.sendFile(path.join(CLIENT_DIST, 'index.html'));
    });
  }

  app.use(errorHandler);

  server.listen(PORT, () => {
    console.log('\n📱 Phone Remote — multi-account server');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`📡 Listening: http://0.0.0.0:${PORT}`);
    console.log(`🔐 Login:     http://localhost:${PORT}/login`);
  });

  // Blue-green deploys stop the old instance with SIGTERM once the new one is
  // live. Close every socket right away (1012 = service restart) so phones and
  // browsers reconnect at once — through nginx, to the new instance.
  let stopping = false;
  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    // Let transfers that are already running finish first (new ones are
    // refused). The deploy gives this container 15 s to stop, so the wait stays
    // short: 6 s here, then at most 7 s below.
    startDraining();
    const idle = await waitForIdle(6000);
    console.log(`👋 ${sig}: ${idle ? 'transfers finished' : 'transfers still running'}, closing ${wss.clients.size} socket(s), shutting down`);
    server.close(() => process.exit(0));
    wss.clients.forEach((ws) => {
      try { ws.close(1012, 'server restart'); } catch { /* already gone */ }
    });
    setTimeout(() => wss.clients.forEach((ws) => ws.terminate()), 2000).unref();
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 7000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Express 4 does not catch a rejected async handler, and Node exits on an
// unhandled rejection: one failed request must not stop everyone's server.
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e?.message || e));

main().catch((e) => {
  console.error('Fatal startup error:', e);
  process.exit(1);
});
