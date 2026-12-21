# doimus-enphase

Local Doimus solar telemetry for **Enphase Envoy** gateways. It reads the
gateway's local production endpoints on your LAN and publishes an **Enphase
Solar** intelligence card and a hidden production meter for the hub's energy
role.

It adds no cloud account and no vendor app.

## What it does

- Reads Envoy production locally:
  - legacy `production.json` (`inverters` / `eim` production readings), and
  - newer `/api/v1/production` (`wattsNow`, `wattHoursToday`,
    `wattHoursLifetime`) when an Enphase access token is configured.
- Publishes an **Enphase Solar** card in Intelligence with:
  - plain-language status (producing / not producing / unreachable),
  - live solar power,
  - today's production and lifetime production,
  - an expandable details block.
- Publishes a hidden virtual **Solar production** meter
  (`enphase-<host>`) with `metadata.energy_role = "production"`.
- State keys for automations: `on`, `status_text`, `pv_power`,
  `today_production_kwh`, `total_production_kwh`, `details`.
- The master switch state is stored in `$DOIMUS_DATA/doimus-enphase.json`.

## Setup

1. Find the Envoy gateway's LAN address (for example `192.168.1.60` or
   `envoy.local`; the local web UI is usually at `http://<address>`).
2. Install the plugin and enter **Envoy IP address or hostname**.
3. If the gateway runs newer firmware that rejects `production.json`, also
   enter an **Enphase access token**.
4. Tap **Test connection**, then open **Intelligence → Enphase Solar** and
   switch it on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Envoy IP address or hostname | — | LAN address of the Envoy gateway. |
| Enphase access token | — | Optional bearer token for `/api/v1/production`. |
| Poll interval (s) | 60 | How often the Envoy is read. |

## Limits

- Only production is read; consumption CTs and battery storage are not
  exposed yet.
- Legacy `production.json` energy values are converted from Wh to kWh.
- Newer firmware may require an Enphase access token; the plugin does not
  perform the Enlighten cloud login for you.

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
