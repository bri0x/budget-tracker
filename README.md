# Hearth

A household budget tracker.

A self-hosted household budget tracker built as a zero-build static web app on top of [PocketBase](https://pocketbase.io) `0.39.4`. Designed with the Foundry **Warmind HUD** visual geometry and **30 Foundry shaders** (defaulting to `WARMIND`), running **100% offline/air-gapped** with self-hosted Chart.js and WOFF2 fonts — zero external CDN requests.

## Features

- **6-Tab Household HUD:** `OVERVIEW`, `LEDGER`, `INCOME`, `BUDGETS`, `REPORTS`, and `SETTINGS`, plus a thumb-reachable 5-slot mobile bottom bar with a raised diamond `+` FAB.
- **Household & Shared Account Scope:** Switch between `ALL HOUSEHOLD`, individual people, and `BILLS ACCT` (visually separated, with a partial-scope notice when viewing a single person).
- **Attention-First Category Budgets:** All categories displayed with `OVER` and `≥90%` pinned to the top and 16-segment telemetry meters.
- **Fast Paginated Ledger & Slide-Over Inspector:** 25/50/ALL pagination, `ALL / RECURRING / ONE-OFF` filters, search, sort, single-tap edit even in `ALL` scope, **Save & Add Another** (`⌘↵` / `Ctrl+Enter`), and 5-second two-step delete confirmation.
- **Resilient Sync:** Rolling 12-month boot window, integer-cent money math, pessimistic saves with `record.updated` Optimistic Concurrency Control (OCC) and dirty-field `PATCH`, 10s/15s `AbortController` timeouts, `OFFLINE · READ-ONLY` masthead banner, and idempotent **Preview & Confirm** recurring rollover.
- **30-Shader Foundry Switcher:** Consumes `pb_public/vendor/themes.json` (`foundry_theme` localStorage + `?theme=` URL parameter) with strictly decoupled WCAG AA semantic status colors across dark and light shaders (including `CHATTERWHITE`).
- **Import & Export System:** Full household `schema_version: 1` JSON backups, scoped CSV exports (Transactions, Income, Category Budgets), downloadable blank CSV template, and a dry-run validating importer supporting **Merge & Skip Duplicates**, guarded **Replace All Data** (typed `REPLACE` + mandatory pre-replace backup), and legacy `v1.1.0` compatibility. See **[docs/IMPORT-EXPORT.md](docs/IMPORT-EXPORT.md)**.

## Quick start

```sh
./setup.sh                                          # macOS / Linux
powershell -ExecutionPolicy Bypass -File setup.ps1  # Windows
```

Start the app:

| | |
|---|---|
| **Windows** | double-click `Launch Budget Tracker.bat` |
| **macOS / Linux** | `./launch.sh` |

Open <http://127.0.0.1:8090> (or <http://127.0.0.1:8090/?demo=1> for an in-memory demo household that never touches your database).

Running on a Linux server or Kubernetes/k3s? See **[docs/linux-server.md](docs/linux-server.md)**.

## Self-Hosted Vendor Assets

All runtime assets are vendored locally in `pb_public/vendor/`:
- `pb_public/vendor/chart.umd.min.js` (Chart.js `4.5.1`)
- `pb_public/vendor/themes.json` (30 Foundry shaders)
- `pb_public/vendor/fonts/` (`Saira SemiCondensed`, `IBM Plex Sans`, `IBM Plex Mono` WOFF2)

## Backups & Import/Export

Use **SETTINGS → Export Center** to download a **Full Household Backup (`.json`)** covering all 6 PocketBase collections across the entire household (note: older `v1.1.0` JSON/CSV exports only included the currently selected person). Full format specifications and recovery steps are documented in **[docs/IMPORT-EXPORT.md](docs/IMPORT-EXPORT.md)**.

## Tests

```sh
npm test
```

Runs the Node.js built-in test runner (`node --test`) with zero `npm install` required — covering integer-cent math, time-zone month math, OCC/dirty-field patching, idempotent recurring rollover, and JSON/CSV import/export validation.

## Docs

[Import & Export Guide](docs/IMPORT-EXPORT.md) · [Architecture](docs/architecture.md) · [Operations & troubleshooting](docs/operations.md) · [Linux server](docs/linux-server.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). PocketBase is distributed separately under its own MIT license.
