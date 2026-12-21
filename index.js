"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-enphase — local Enphase Envoy production telemetry. Reads the
// gateway's local production endpoints and publishes an Enphase Solar card and
// a hidden production meter for the hub's energy role.

const STATUS_ID = "doimus-enphase";
const DATA_FILE = "doimus-enphase.json";

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "pv_power", label: "Solar", unit: "W" },
        { type: "value", key: "today_production_kwh", label: "Produced today", unit: "kWh" },
        { type: "value", key: "total_production_kwh", label: "Total produced", unit: "kWh" },
        { type: "value", key: "details", label: "Details", format: "long_text" },
      ],
    },
  ],
};

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Enphase] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n, places) {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function formatW(watts) {
  const n = Math.abs(Number(watts) || 0);
  return n >= 1000 ? `${round(n / 1000, 1)} kW` : `${Math.round(n)} W`;
}

function normalizeBase(host) {
  let raw = String(host || "").trim();
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) raw = "http://" + raw;
  return raw.replace(/\/+$/, "");
}

function hostSlug(host) {
  return (
    String(host || "envoy")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "envoy"
  );
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    host: String(cfg.host || "").trim(),
    token: String(cfg.token || "").trim(),
    pollMs: Math.round(clamp(num(cfg.poll_seconds, 60), 10, 3600) * 1000),
  };
}

function parseProductionJson(payload) {
  const list = Array.isArray(payload && payload.production) ? payload.production : [];
  if (!list.length) throw new Error("production.json has no production readings");
  const entry =
    list.find((item) => item && item.type === "inverters") ||
    list.find((item) => item && item.measurementType === "production") ||
    list[0];
  const reading = (entry && entry.reading) || {};
  const power = num(reading.power, null);
  const todayWh = num(reading.energyToday, null);
  const totalWh = num(reading.energyLifetime, null);
  if (power === null && todayWh === null && totalWh === null) {
    throw new Error("production.json reading has no power or energy values");
  }
  return {
    pv_power_w: round(Math.max(0, power ?? 0), 0),
    today_production_kwh: round(Math.max(0, todayWh ?? 0) / 1000, 2),
    total_production_kwh: round(Math.max(0, totalWh ?? 0) / 1000, 2),
  };
}

function parseProductionV1(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("/api/v1/production returned an unexpected payload");
  }
  const power = num(payload.wattsNow, null);
  const todayWh = num(payload.wattHoursToday, null);
  const totalWh = num(payload.wattHoursLifetime, null);
  if (power === null && todayWh === null && totalWh === null) {
    throw new Error("/api/v1/production has no wattsNow or watt-hours values");
  }
  return {
    pv_power_w: round(Math.max(0, power ?? 0), 0),
    today_production_kwh: round(Math.max(0, todayWh ?? 0) / 1000, 2),
    total_production_kwh: round(Math.max(0, totalWh ?? 0) / 1000, 2),
  };
}

async function getJson(url, headers = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    if (error && error.name === "TimeoutError") throw new Error("timeout waiting for the Envoy");
    throw new Error(`request failed: ${error.message || error}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

async function readProduction(cfg) {
  const base = normalizeBase(cfg.host);
  if (!base) throw new Error("Set the Envoy IP address or hostname first.");
  const attempts = [];
  if (cfg.token) {
    attempts.push({
      url: `${base}/api/v1/production`,
      headers: { Authorization: `Bearer ${cfg.token}` },
      parse: parseProductionV1,
      source: "api",
    });
  }
  attempts.push({
    url: `${base}/production.json`,
    headers: {},
    parse: parseProductionJson,
    source: "production.json",
  });
  if (!cfg.token) {
    attempts.push({
      url: `${base}/api/v1/production`,
      headers: {},
      parse: parseProductionV1,
      source: "api",
    });
  }

  let lastError = null;
  for (const attempt of attempts) {
    try {
      const data = await getJson(attempt.url, attempt.headers);
      return {
        ...attempt.parse(data),
        source: attempt.source,
        last_update: new Date().toISOString(),
      };
    } catch (error) {
      lastError = error;
    }
  }
  const message = lastError && lastError.message ? lastError.message : "no production endpoint answered";
  throw new Error(`${message} — check the Envoy address and access token`);
}

function statusText(current, reading, error) {
  if (!current.configured) return "Setup required — enter the Envoy IP address";
  if (!current.enabled) return "Paused — Enphase monitoring is off";
  if (error) return reading ? "Envoy unreachable — showing last reading" : "Envoy unreachable";
  if (!reading) return "Waiting for Envoy data";
  if (reading.pv_power_w >= 10) return `Producing ${formatW(reading.pv_power_w)}`;
  return "Not producing";
}

function detailsFor(reading) {
  return [
    `Solar: ${formatW(reading.pv_power_w)}`,
    `Produced today: ${reading.today_production_kwh} kWh`,
    `Total produced: ${reading.total_production_kwh} kWh`,
    `Source: ${reading.source === "api" ? "/api/v1/production" : "production.json"}`,
  ].join("\n");
}

function cardPatch(current, reading, error) {
  let details;
  if (!current.configured) {
    details = "Set the Envoy IP address or hostname in the plugin settings.";
  } else if (error && !reading) {
    details = `Could not read the Envoy: ${error}`;
  } else if (!reading) {
    details = "Waiting for the first reading from the Envoy.";
  } else {
    details = detailsFor(reading);
  }
  if (error && reading) details = `${details}\nLast error: ${error}`;
  return {
    on: current.enabled,
    status_text: statusText(current, reading, error),
    pv_power: reading ? round(reading.pv_power_w, 0) : "",
    today_production_kwh: reading ? round(reading.today_production_kwh, 2) : "",
    total_production_kwh: reading ? round(reading.total_production_kwh, 2) : "",
    details,
  };
}

function statusDevice(patch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Enphase Solar",
    type: "sensor",
    capabilities: Object.keys(patch),
    state: patch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "energy",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function meterDevice(current, reading) {
  const statePatch = {
    power: round(reading.pv_power_w, 0),
    energy: round(reading.total_production_kwh, 2),
    pv_power: round(reading.pv_power_w, 0),
    today_production_kwh: round(reading.today_production_kwh, 2),
    total_production_kwh: round(reading.total_production_kwh, 2),
    updated_at: reading.last_update,
  };
  return {
    id: `enphase-${hostSlug(current.cfg.host)}`,
    name: "Solar production",
    type: "meter",
    capabilities: Object.keys(statePatch),
    state: statePatch,
    metadata: {
      virtual: true,
      hidden: true,
      icon: "energy",
      energy_role: "production",
      source: "enphase",
    },
  };
}

function publishCard(current, reading = current.lastReading, error = current.lastError) {
  const patch = cardPatch(current, reading, error);
  const subtitle = patch.status_text;
  if (!current.cardRegistered) {
    current.api.registerDevice(statusDevice(patch, subtitle));
    current.cardRegistered = true;
  } else {
    current.api.updateDeviceState(STATUS_ID, patch);
    if (subtitle !== current.subtitle) {
      current.api.registerDevice(statusDevice(patch, subtitle));
    }
  }
  current.subtitle = subtitle;
}

function publishMeter(current, reading) {
  const device = meterDevice(current, reading);
  if (!current.meterRegistered) {
    current.api.registerDevice(device);
    current.meterRegistered = true;
  } else {
    current.api.updateDeviceState(device.id, device.state);
  }
}

async function pollCurrent(current) {
  if (!current || current.stopped || current.polling) return null;
  if (!current.configured || !current.enabled) return null;
  current.polling = true;
  try {
    const reading = await readProduction(current.cfg);
    if (current.stopped) return null;
    current.lastReading = reading;
    current.lastError = null;
    publishMeter(current, reading);
    publishCard(current, reading, null);
    log("debug", `Solar ${Math.round(reading.pv_power_w)} W, today ${reading.today_production_kwh} kWh`);
    return reading;
  } catch (error) {
    if (!current.stopped) {
      current.lastError = error.message || String(error);
      publishCard(current, current.lastReading, current.lastError);
      log("warn", `read failed: ${current.lastError}`);
    }
    return null;
  } finally {
    if (!current.stopped) current.polling = false;
  }
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  state = {
    api,
    cfg,
    configured: Boolean(cfg.host),
    enabled: readEnabled(),
    lastReading: null,
    lastError: null,
    cardRegistered: false,
    meterRegistered: false,
    subtitle: null,
    polling: false,
    timer: null,
    disposers: [],
    stopped: false,
  };
  const current = state;

  publishCard(current, null, null);

  current.disposers.push(
    api.onCommand((id, key, value) => {
      if (!state || state.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      publishCard(current, current.lastReading, current.lastError);
      if (current.enabled) pollCurrent(current);
      log("info", current.enabled ? "Enphase monitoring enabled from the app" : "Enphase monitoring paused from the app");
    }),
  );

  current.disposers.push(
    api.onAction(async (action) => {
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current.configured) {
        return { ok: false, message: "Set the Envoy IP address or hostname first." };
      }
      try {
        const reading = await readProduction(current.cfg);
        return {
          ok: true,
          message: `Connected — ${formatW(reading.pv_power_w)} solar, ${reading.today_production_kwh} kWh today.`,
        };
      } catch (error) {
        return { ok: false, message: `Could not reach the Envoy: ${error.message || error}` };
      }
    }),
  );

  current.timer = setInterval(() => pollCurrent(current), cfg.pollMs);
  current.timer.unref();
  if (current.configured && current.enabled) pollCurrent(current);
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  state = null;
}

function __poll() {
  return pollCurrent(state);
}

function __status() {
  if (!state) return null;
  return {
    configured: state.configured,
    enabled: state.enabled,
    polling: state.polling,
    hasReading: Boolean(state.lastReading),
    meterRegistered: state.meterRegistered,
  };
}

module.exports = {
  start,
  setConfig,
  stop,
  __poll,
  __status,
  __protocol: {
    parseProductionJson,
    parseProductionV1,
    readProduction,
  },
};
