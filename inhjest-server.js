#!/usr/bin/env node
'use strict';

const path = require('path');
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
app.set('trust proxy', true);

const PORT = parseInt(process.env.PORT, 10) || 4000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'injest.db');
const MASTER_TOKEN = process.env.MASTER_TOKEN || process.env.INJEST_MASTER_TOKEN;
const GLOBAL_WINDOW_MS = parseInt(process.env.GLOBAL_WINDOW_MS || '', 10) || 15 * 60 * 1000;
const GLOBAL_MAX = parseInt(process.env.GLOBAL_MAX || '', 10) || 500;
const STATS_MAX_BYTES = parseInt(process.env.STATS_MAX_BYTES || '', 10) || 60 * 1024;

if (!MASTER_TOKEN) {
  // Warn early if master token is missing; endpoints will still reject requests.
  console.warn('Warning: MASTER_TOKEN is not set. Set MASTER_TOKEN in the environment or .env.');
}

app.use(express.json({ limit: '1mb' }));
app.use(cors({ origin: '*', methods: ['GET', 'POST'], allowedHeaders: ['Content-Type', 'X-Master-Token', 'X-Api-Key'] }));
app.use(morgan('combined'));
app.use(
  rateLimit({
    windowMs: GLOBAL_WINDOW_MS,
    max: GLOBAL_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please slow down.' },
  }),
);

const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('Failed to open database', err);
    process.exit(1);
  }
  db.serialize(() => {
    db.run(
      `CREATE TABLE IF NOT EXISTS clients (
        api_key TEXT PRIMARY KEY,
        name TEXT,
        ip TEXT,
        last_seen TEXT,
        created_at TEXT,
        stats TEXT
      );`,
    );
    db.run(`CREATE INDEX IF NOT EXISTS idx_clients_last_seen ON clients(last_seen);`);
    // Best-effort migration if stats column is missing.
    db.get(`PRAGMA table_info(clients);`, [], (infoErr, row) => {
      if (infoErr) {
        console.error('PRAGMA table_info failed', infoErr);
        return;
      }
      // Quick check: if stats column missing, attempt to add.
      db.all(`PRAGMA table_info(clients);`, [], (err2, rows) => {
        if (err2) {
          console.error('PRAGMA table_info failed', err2);
          return;
        }
        const hasStats = Array.isArray(rows) && rows.some((r) => r.name === 'stats');
        if (!hasStats) {
          db.run(`ALTER TABLE clients ADD COLUMN stats TEXT;`, (alterErr) => {
            if (alterErr) {
              console.error('Failed to add stats column (may already exist)', alterErr.message);
            }
          });
        }
      });
    });
  });
});

function getRequestIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return String(forwarded).split(',')[0].trim();
  }
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

function requireMasterToken(req, res, next) {
  const token = req.headers['x-master-token'];
  if (!MASTER_TOKEN) {
    return res.status(500).json({ error: 'Server master token not configured.' });
  }
  if (!token || token !== MASTER_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

function requireApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) {
    return res.status(401).json({ error: 'API key missing' });
  }
  req.apiKey = apiKey;
  return next();
}

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many registration attempts. Try later.' },
});

const pingLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many ping requests. Slow down.' },
});

app.get('/api/injest/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/injest/register', registerLimiter, requireMasterToken, (req, res) => {
  const { serverName } = req.body || {};
  if (serverName && typeof serverName !== 'string') {
    return res.status(400).json({ error: 'serverName must be a string' });
  }

  const ip = getRequestIp(req);
  const apiKey = uuidv4().replace(/-/g, '');
  const now = new Date().toISOString();

  db.run(
    `INSERT INTO clients (api_key, name, ip, last_seen, created_at) VALUES (?, ?, ?, ?, ?);`,
    [apiKey, serverName || null, ip, now, now],
    (err) => {
      if (err) {
        console.error('Failed to register client', err);
        return res.status(500).json({ error: 'Failed to register client' });
      }
      return res.json({ api_key: apiKey, ip, serverName: serverName || null });
    },
  );
});

app.post('/api/injest/ping', pingLimiter, requireApiKey, (req, res) => {
  const apiKey = req.apiKey;
  const { serverName, stats } = req.body || {};
  if (serverName && typeof serverName !== 'string') {
    return res.status(400).json({ error: 'serverName must be a string' });
  }

  let statsJson = null;
  if (stats !== undefined) {
    if (typeof stats !== 'object' || stats === null || Array.isArray(stats)) {
      return res.status(400).json({ error: 'stats must be an object' });
    }
    try {
      statsJson = JSON.stringify(stats);
    } catch (err) {
      return res.status(400).json({ error: 'stats could not be serialized' });
    }
    if (Buffer.byteLength(statsJson, 'utf8') > STATS_MAX_BYTES) {
      return res.status(400).json({ error: 'stats payload too large' });
    }
  }

  const ip = getRequestIp(req);
  const now = new Date().toISOString();

  db.get(`SELECT api_key FROM clients WHERE api_key = ?`, [apiKey], (err, row) => {
    if (err) {
      console.error('Failed to read client', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!row) {
      return res.status(401).json({ error: 'Unknown api_key' });
    }
    db.run(
      `UPDATE clients SET last_seen = ?, ip = ?, name = COALESCE(?, name), stats = COALESCE(?, stats) WHERE api_key = ?;`,
      [now, ip, serverName || null, statsJson || null, apiKey],
      (updateErr) => {
        if (updateErr) {
          console.error('Failed to update client', updateErr);
          return res.status(500).json({ error: 'Failed to update client' });
        }
        return res.json({ status: 'ok', ip, last_seen: now });
      },
    );
  });
});

app.get('/api/injest/servers', requireMasterToken, (req, res) => {
  db.all(
    `SELECT api_key, name, ip, last_seen, created_at, stats
     FROM clients
     ORDER BY last_seen IS NULL, last_seen DESC, created_at DESC;`,
    [],
    (err, rows) => {
      if (err) {
        console.error('Failed to list clients', err);
        return res.status(500).json({ error: 'Failed to list clients' });
      }
      const servers = (rows || []).map((r) => ({
        ...r,
        stats: parseStats(r.stats),
      }));
      return res.json({ servers });
    },
  );
});

app.get('/api/injest/servers/:apiKey', requireMasterToken, (req, res) => {
  const { apiKey } = req.params;
  db.get(
    `SELECT api_key, name, ip, last_seen, created_at, stats FROM clients WHERE api_key = ?;`,
    [apiKey],
    (err, row) => {
      if (err) {
        console.error('Failed to fetch client', err);
        return res.status(500).json({ error: 'Failed to fetch client' });
      }
      if (!row) {
        return res.status(404).json({ error: 'Not found' });
      }
      return res.json({ server: { ...row, stats: parseStats(row.stats) } });
    },
  );
});

app.get('/api/injest/stats', requireMasterToken, (req, res) => {
  db.all(
    `SELECT api_key, name, ip, last_seen, created_at, stats
     FROM clients
     ORDER BY last_seen IS NULL, last_seen DESC, created_at DESC;`,
    [],
    (err, rows) => {
      if (err) {
        console.error('Failed to fetch stats', err);
        return res.status(500).json({ error: 'Failed to fetch stats' });
      }
      const servers = (rows || []).map((r) => ({
        ...r,
        stats: parseStats(r.stats),
      }));
      res.json({ servers });
    },
  );
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  console.error('Unhandled error', err);
  res.status(500).json({ error: 'Internal server error' });
});

function parseStats(statsText) {
  if (!statsText) return null;
  try {
    return JSON.parse(statsText);
  } catch (_err) {
    return null;
  }
}

const server = app.listen(PORT, () => {
  console.log(`Injest server listening on port ${PORT}`);
});

process.on('SIGTERM', () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
});
