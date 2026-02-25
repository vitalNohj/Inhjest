#!/usr/bin/env node
'use strict';

const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const dotenv = require('dotenv');

dotenv.config();

const SERVER_URL = process.env.INJEST_SERVER_URL || 'https://nohj.dev';
const MASTER_TOKEN = process.env.INJEST_MASTER_TOKEN || process.env.MASTER_TOKEN;
const CLIENT_NAME = process.env.INJEST_CLIENT_NAME || os.hostname();
const API_KEY_PATH = process.env.INJEST_API_KEY_PATH || path.join(__dirname, '.injest-client.json');
const PING_INTERVAL_MS = parseInt(process.env.INJEST_PING_INTERVAL_MS || '60000', 10);
const MAX_CMD_BYTES = 25_000;
const CMD_TIMEOUT_MS = 1500;

const fetchFn =
  global.fetch ||
  ((...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args)));

function isRoot() {
  return typeof process.getuid === 'function' ? process.getuid() === 0 : false;
}

async function hasSudo() {
  if (isRoot()) return true;
  try {
    await runCmd('sudo', ['-n', 'true']);
    return true;
  } catch (_) {
    return false;
  }
}

function runCmd(cmd, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let finished = false;

    const onError = (err) => {
      if (finished) return;
      finished = true;
      reject(err);
    };

    child.stdout.on('data', (d) => {
      if (stdout.length + d.length > MAX_CMD_BYTES) {
        child.kill();
        return onError(new Error('Output too large'));
      }
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stderr.length + d.length > MAX_CMD_BYTES) {
        child.kill();
        return onError(new Error('Error output too large'));
      }
      stderr += d.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      onError(new Error('Command timeout'));
    }, CMD_TIMEOUT_MS);

    child.on('error', onError);
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === 0) return resolve(stdout.trim());
      reject(new Error(stderr.trim() || `Command failed: ${cmd}`));
    });
  });
}

async function getTopProcesses() {
  const result = { topCpu: [], topMem: [] };
  // Top CPU
  try {
    const out = await runCmd('ps', ['-eo', 'pid,comm,pcpu,pmem', '--sort=-pcpu']);
    result.topCpu = parsePs(out, 5);
  } catch (_) {
    result.topCpu = [];
  }
  // Top Mem
  try {
    const out = await runCmd('ps', ['-eo', 'pid,comm,pcpu,pmem', '--sort=-pmem']);
    result.topMem = parsePs(out, 5);
  } catch (_) {
    result.topMem = result.topMem || [];
  }
  return result;
}

function parsePs(output, limit) {
  const lines = output.split('\n').slice(1).filter(Boolean);
  return lines.slice(0, limit).map((line) => {
    const parts = line.trim().split(/\s+/);
    const [pid, command, pcpu, pmem] = parts;
    return {
      pid: Number(pid) || pid,
      command,
      cpu: Number(pcpu) || 0,
      mem: Number(pmem) || 0,
    };
  });
}

async function collectStats() {
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const memUsed = memTotal - memFree;
  const cpus = os.cpus() || [];
  const netIfaces = os.networkInterfaces();
  const net = Object.keys(netIfaces || {}).map((name) => ({
    name,
    addresses: (netIfaces?.[name] || [])
      .filter((n) => !n.internal)
      .map((n) => ({ address: n.address, family: n.family })),
  }));

  const stats = {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    uptime: os.uptime(),
    loadavg: os.loadavg(),
    memory: {
      total: memTotal,
      free: memFree,
      used: memUsed,
      usedPercent: memTotal ? Math.round((memUsed / memTotal) * 100) : null,
    },
    cpu: {
      cores: cpus.length,
      model: cpus[0]?.model,
      speed: cpus[0]?.speed,
    },
    network: net,
    privileges: {
      isRoot: isRoot(),
      hasSudo: await hasSudo(),
    },
    timestamp: new Date().toISOString(),
  };

  try {
    const top = await getTopProcesses();
    stats.processes = top;
  } catch (_) {
    // ignore
  }

  return stats;
}

async function loadApiKey() {
  try {
    const raw = await fsp.readFile(API_KEY_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed.api_key || parsed.apiKey || null;
  } catch (err) {
    return null;
  }
}

async function saveApiKey(apiKey) {
  await fsp.writeFile(API_KEY_PATH, JSON.stringify({ api_key: apiKey }, null, 2), 'utf8');
}

async function registerClient() {
  if (!MASTER_TOKEN) {
    throw new Error('INJEST_MASTER_TOKEN is not set; cannot register.');
  }
  const res = await fetchFn(`${SERVER_URL}/api/injest/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Master-Token': MASTER_TOKEN,
    },
    body: JSON.stringify({ serverName: CLIENT_NAME }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Register failed (${res.status}): ${text}`);
  }
  const data = await res.json();
  if (!data.api_key) {
    throw new Error('Register response missing api_key.');
  }
  await saveApiKey(data.api_key);
  console.log(`Registered client. api_key saved to ${API_KEY_PATH}`);
  return data.api_key;
}

async function sendPing(apiKey) {
  const payload = { serverName: CLIENT_NAME };
  try {
    payload.stats = await collectStats();
  } catch (err) {
    console.error('Failed to collect stats:', err.message || err);
  }
  const res = await fetchFn(`${SERVER_URL}/api/injest/ping`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': apiKey,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Ping failed (${res.status}): ${text}`);
  }
  const data = await res.json();
  console.log(`Ping ok: ip=${data.ip || 'n/a'} last_seen=${data.last_seen || 'n/a'}`);
}

async function ensureApiKey() {
  const existing = await loadApiKey();
  if (existing) return existing;
  return registerClient();
}

async function loop() {
  let apiKey = null;
  try {
    apiKey = await ensureApiKey();
  } catch (err) {
    console.error(err.message || err);
    process.exitCode = 1;
    return;
  }

  const tick = async () => {
    try {
      await sendPing(apiKey);
    } catch (err) {
      console.error(err.message || err);
      if (String(err).includes('Unknown api_key')) {
        console.log('Re-registering because api_key was not recognized.');
        try {
          apiKey = await registerClient();
        } catch (regErr) {
          console.error(regErr.message || regErr);
        }
      }
    }
  };

  await tick();
  setInterval(tick, PING_INTERVAL_MS);
}

if (require.main === module) {
  loop();
}
