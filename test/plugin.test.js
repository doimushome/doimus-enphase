"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");
const proto = plugin.__protocol;
const STATUS_ID = "doimus-enphase";

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
const servers = [];

after(() => {
  plugin.stop();
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  for (const server of servers) server.close();
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enphase-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

const LEGACY = {
  production: [
    { type: "inverters", activeCount: 12, reading: { power: 2400, energyToday: 15250, energyLifetime: 10450000 } },
    { type: "eim", measurementType: "production", reading: { power: 2380, energyToday: 15000, energyLifetime: 10400000 } },
  ],
  consumption: [],
};

const V1 = {
  wattsNow: 3100,
  wattHoursToday: 18400,
  wattHoursSevenDays: 90000,
  wattHoursLifetime: 12345678,
};

function startEnvoy(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function waitFor(predicate, timeoutMs = 2500) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const step = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(step, 15);
    };
    step();
  });
}

function harness(config) {
  const h = { registered: [], updates: [], logs: [], handlers: {} };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) h.handlers[name] = null;
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.meter = () => h.registered.find((d) => d.id.startsWith("enphase-"));
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop()?.state;
  return h;
}

describe("Enphase production parsers", () => {
  test("parses legacy production.json (Wh to kWh)", () => {
    assert.deepStrictEqual(proto.parseProductionJson(LEGACY), {
      pv_power_w: 2400,
      today_production_kwh: 15.25,
      total_production_kwh: 10450,
    });
  });

  test("falls back to eim reading when inverters are absent", () => {
    const payload = { production: [{ type: "eim", measurementType: "production", reading: { power: 500, energyToday: 1200, energyLifetime: 5000 } }] };
    assert.deepStrictEqual(proto.parseProductionJson(payload), {
      pv_power_w: 500,
      today_production_kwh: 1.2,
      total_production_kwh: 5,
    });
  });

  test("parses /api/v1/production (watt-hours to kWh)", () => {
    assert.deepStrictEqual(proto.parseProductionV1(V1), {
      pv_power_w: 3100,
      today_production_kwh: 18.4,
      total_production_kwh: 12345.68,
    });
    assert.throws(() => proto.parseProductionV1({}), /no wattsNow/);
  });
});

describe("Enphase Envoy transport", () => {
  test("reads legacy production.json over local HTTP", async () => {
    const { port } = await startEnvoy((req, res) => {
      if (req.url === "/production.json") return json(res, 200, LEGACY);
      json(res, 404, { error: "not found" });
    });
    const reading = await proto.readProduction({ host: `127.0.0.1:${port}`, token: "" });
    assert.strictEqual(reading.pv_power_w, 2400);
    assert.strictEqual(reading.today_production_kwh, 15.25);
    assert.strictEqual(reading.source, "production.json");
  });

  test("uses /api/v1/production with the bearer token", async () => {
    const { port } = await startEnvoy((req, res) => {
      if (req.url === "/api/v1/production") {
        if (req.headers.authorization !== "Bearer secret-token") return json(res, 401, { error: "unauthorized" });
        return json(res, 200, V1);
      }
      json(res, 404, { error: "not found" });
    });
    const reading = await proto.readProduction({ host: `http://127.0.0.1:${port}`, token: "secret-token" });
    assert.strictEqual(reading.pv_power_w, 3100);
    assert.strictEqual(reading.today_production_kwh, 18.4);
    assert.strictEqual(reading.source, "api");

    await assert.rejects(
      () => proto.readProduction({ host: `127.0.0.1:${port}`, token: "wrong-token" }),
      /HTTP (401|404)/,
    );
  });
});

describe("Enphase plugin", () => {
  test("publishes card and production meter, toggles and reports errors", async () => {
    freshDataDir();
    const { server, port } = await startEnvoy((req, res) => {
      if (req.url === "/production.json") return json(res, 200, LEGACY);
      if (req.url === "/api/v1/production" && req.headers.authorization === "Bearer tok") return json(res, 200, V1);
      json(res, 404, { error: "not found" });
    });
    const config = { host: `127.0.0.1:${port}`, token: "tok", poll_seconds: 60 };
    const h = harness(config);
    plugin.start(config, h.api);

    await waitFor(() => h.status() && h.status().pv_power === 3100);
    const card = h.card();
    assert.strictEqual(card.name, "Enphase Solar");
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "energy");
    assert.strictEqual(card.metadata.ui.sections[0].rows.length, 5);
    assert.strictEqual(card.state.status_text, "Producing 3.1 kW");
    assert.match(card.state.details, /Produced today: 18\.4 kWh/);
    assert.match(card.state.details, /Source: \/api\/v1\/production/);

    const meter = h.meter();
    assert.strictEqual(meter.id, `enphase-127-0-0-1-${port}`);
    assert.strictEqual(meter.type, "meter");
    assert.strictEqual(meter.metadata.virtual, true);
    assert.strictEqual(meter.metadata.hidden, true);
    assert.strictEqual(meter.metadata.icon, "energy");
    assert.strictEqual(meter.metadata.energy_role, "production");
    assert.strictEqual(meter.state.power, 3100);
    assert.strictEqual(meter.state.energy, 12345.68);

    const testResult = await h.action("testConfig");
    assert.strictEqual(testResult.ok, true);
    assert.match(testResult.message, /Connected — 3\.1 kW solar/);

    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.status().status_text, "Paused — Enphase monitoring is off");
    assert.strictEqual(await plugin.__poll(), null);

    h.command(STATUS_ID, "on", true);
    await waitFor(() => h.status() && h.status().on === true);
    await waitFor(() => h.status() && h.status().pv_power === 3100);

    server.close();
    servers.pop();
    await plugin.__poll();
    await waitFor(() => h.status() && /unreachable/i.test(h.status().status_text));
    assert.match(h.status().details, /Could not read the Envoy|Last error/);
    plugin.stop();
  });

  test("shows setup guidance when host is missing", () => {
    freshDataDir();
    const config = { host: "", token: "" };
    const h = harness(config);
    plugin.start(config, h.api);
    const card = h.card();
    assert.match(card.state.status_text, /Setup required/);
    assert.match(card.state.details, /Envoy IP address/);
    assert.strictEqual(plugin.__status().configured, false);
    plugin.stop();
  });
});
