# Changelog

Notable changes to this project. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [2.1.0] - 2026-12-28

A redesign by Zak Cook (originally #3), brought up to date with 1.2's core vs nice-to-have report.

### Added
- **New layout:** 6 tabs (Overview, Ledger, Income, Budgets, Reports, Settings) in place of one long page, a mobile bottom bar, and 30 color themes (`WARMIND` by default).
- **Slide-over editor** for any record, including from the household view, with *Save & Add Another* (`Ctrl/⌘+Enter`) and a two-step delete.
- **Edit conflicts:** if someone else changed a record while you were editing it, you're asked whether to reload theirs or keep yours. Only the fields you changed are saved.
- **Import / Export:** full-household JSON backups, CSV exports, and an importer that checks everything before saving, skips duplicates, and guards *Replace All* with a safety backup. Imports keep the core / nice-to-have types. See `docs/IMPORT-EXPORT.md`.
- **Offline handling:** requests time out instead of hanging, and an `OFFLINE · READ-ONLY` banner shows when the server can't be reached.
- The **Core vs Nice-to-have** report and the type picker now live in the Reports and Settings tabs.
- New migration adding `created` and `updated` timestamps to every collection (needed for edit-conflict checks). Restart PocketBase after updating.

### Fixed
- In the all-people view, money one person sends another (a Transfer-type subcategory) was counted twice: as the sender's spending and as the receiver's income. Household totals, budgets, the cashflow chart and the savings tracker now leave it out of both. Left over is unchanged. Each person's own view still shows it, and it's still listed in the Ledger.

### Changed
- The app is now called **Hearth**. Download names start with `hearth-`.
- Money math uses whole cents, so totals don't drift. Amounts are still stored in dollars.
- On startup the app loads the last 12 months; older history loads when you go back further.
- Chart.js 4.5.1 and the fonts are bundled, so the app makes no outside requests. Font licenses are in `pb_public/vendor/fonts/`.
- A Content-Security-Policy limits the page to its own server.
- CSV exports neutralize spreadsheet formulas (cells starting with `=`, `+`, `-`, `@`).

## [1.2.0] - 2026-12-28

### Added
- **Core vs Nice-to-have** report: each subcategory gets a type (Core, Nice-to-have, Separate or Transfer), set under *Manage Categories*. The report shows each person's core and nice-to-have spending by month, core as a % of spending (per person and household), and each person's share of household core costs next to their share of income. It always uses everyone's records, whichever user is selected.
- **Transfer** type for money one person sends another (for example, a share of the mortgage). It counts as the sender's core cost and comes off the receiver's core and income, so household totals don't count it twice.
- The report starts no earlier than the first month everyone has records, so a person who started tracking later isn't compared against empty months.
- New `types` field on `category_data`, added by a migration. Restart PocketBase after updating. Until types are set, everything counts as nice-to-have.

## [1.1.0] - 2026-10-24

### Added
- **Manage Users**: add, rename, recolor and remove people in the app instead of editing `config.js`. Removing someone shows exactly what will be deleted (their transactions, income and budgets) first. Works in demo mode too.
- People are stored in a new `people` collection. On first load it's filled from `config.js` (plus anyone who already owns records), so existing data keeps its owner. After that, `config.js` users are ignored. Restart PocketBase after updating so it creates the collection.

### Fixed
- The category and subcategory boxes in the "add transaction" row started out blank.

## [1.0.0] - 2026-10-24

First public release.

### Added
- Transactions and income with inline add/edit, search, month filter, and recurring entries ("Apply Recurring").
- Standard budgets per category with per-month overrides, and spent/remaining progress bars.
- Charts: budget vs. spent, spending breakdown, income vs. spending, 6-month trend, cumulative savings.
- Category breakdown reports (3/6/12 months) and the top subcategories for the month.
- Multiple users plus a combined "All" view, configured in `pb_public/config.js`.
- **Demo mode**: open the app with `?demo` to explore a made-up household kept in memory.
- Starter categories on fresh installs. Existing databases are left untouched.
- `setup.sh` / `setup.ps1`: download PocketBase v0.39.4, verify its SHA-256 checksum, and create `config.js`.
- Launchers for Windows and Linux/macOS, plus an example hardened systemd unit.
- Test suite (`npm test`): month math in 7 time zones, budgets, savings, recurring, CSV export, category removal, and demo data.
- JSON and CSV export, and dark mode.

### Fixed
- Month calculations used UTC instead of local time. That opened the wrong month on the evening of a month's last day, started the savings tracker a month early, and shifted trend charts east of UTC.
- Removing a category only deleted the current user's transactions, but removed the category for everyone, which left other users' transactions orphaned. It now shows exactly what will be deleted for every user, including budgets, before deleting it.
- Subcategory names in the "Top 5" table could inject HTML.

[Unreleased]: https://github.com/bri0x/budget-tracker/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/bri0x/budget-tracker/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/bri0x/budget-tracker/releases/tag/v1.0.0
