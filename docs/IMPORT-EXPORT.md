# Import & Export Guide — Triad Budget Tracker

Triad Budget Tracker supports full household JSON backups, scoped CSV exports, and a client-side dry-run importer with duplicate detection and destructive-action guards. All parsing and validation happen in your browser before anything is written to PocketBase.

---

## 1. Export Center (`SETTINGS → Export Center`)

### Full Household Backup (`.json`, `schema_version: 1`)
Downloads a complete snapshot of **all 6 PocketBase collections** for the **entire household** (`scope: "all"`), regardless of which person is currently selected in the scope bar:

```json
{
  "schema_version": 1,
  "app": "triad-budget-tracker",
  "app_version": "2.0.0",
  "exported_at": "2026-12-28T15:46:00-05:00",
  "scope": "all",
  "collections": {
    "people": [],
    "category_data": [],
    "income": [],
    "transactions": [],
    "standard_budgets": [],
    "monthly_budgets": []
  }
}
```

- **Forward compatibility:** Unknown top-level keys, unknown collection keys, and unknown fields on records are preserved on export. On import, fields that the current schema does not yet recognize are reported in the dry-run preview as `ignored (unknown field: ...)` rather than silently dropped. Backups with a `schema_version` higher than this app supports are refused with a clear error message.

### Scoped CSV Exports
Choose a date range (**Current Month**, **Full Year**, or **All Time**) and respect the active person scope (or **All Household**):

| Export | Columns (UTF-8, RFC 4180) |
|---|---|
| **Transactions CSV** | `date,person,category,subcategory,description,amount,recurring` |
| **Income CSV** | `date,person,source,amount` |
| **Category Budgets CSV** | `person,category,amount,month` (`month` blank = standard budget; `YYYY-MM` = monthly override) |
| **Blank Template** | `pb_public/templates/transactions-template.csv` — header row for Transactions CSV |

---

## 2. CSV Formatting & Validation Rules

- **Encoding & RFC 4180:** UTF-8 (optional BOM automatically stripped), comma separator, quoted fields for commas/quotes/newlines, doubled inner quotes (`""`), LF or CRLF line endings.
- **Header matching:** Case-insensitive and order-independent. `person` and legacy `User` are both accepted.
- **Dates:** Strict `YYYY-MM-DD` only (impossible dates like `2026-02-29` are rejected as row errors).
- **Months (Budgets CSV):** Blank for standard monthly budgets, or strict `YYYY-MM` for a monthly override.
- **Amounts:** Parsed to integer cents (`Math.round(n * 100)`). Optional leading `$` and thousands commas inside quotes (e.g. `"$1,234.56"`) are accepted. More than 2 decimal places is a row error. Negative amounts are flagged for review.
- **Recurring:** Accepts `yes`/`no`, `true`/`false`, `1`/`0` (case-insensitive; blank defaults to `no`).
- **Person resolution:** Matched by `people.key` or `people.label` (case-insensitive). Unknown people are flagged as row errors with an inline **Map to existing person** or **Skip** control.
- **Category resolution:** Must match an existing category in `category_data`. Unknown categories are flagged as row errors with an inline **Map to existing category** or **Skip** control (for example: `Row 19 · Unknown category "Travel" — map or skip`).

### Worked CSV Example
```csv
date,person,category,subcategory,description,amount,recurring
2026-12-05,alex,Food,Groceries,"Corner Market, Example City",$87.25,no
2026-12-10,Bills Acct,Bills,Internet,Example Fiber,89.99,yes
```

---

## 3. Legacy `v1.1.0` Compatibility

Older exports from `v1.1.0` are supported on import:
- **Legacy `budget_data.json`:** Automatically detected when `schema_version` is absent and keys like `incomeTransactions`, `standardBudgets`, `monthlyBudgets`, or object-shaped `categoryData` are present.
  - Imported in **Merge & Skip Duplicates** mode only (**Replace All Data** is disabled).
  - Missing collections (such as `people`) are never treated as deletions.
  - If the legacy export only contains records for a single person, the dry-run preview displays a notice confirming other household members' records will not be touched.
- **Legacy CSV (`Date, Category, Subcategory, Description, Amount, Recurring, User`):** Automatically recognized and mapped to the new Transactions importer.

---

## 4. Deterministic Duplicate Detection

Before anything is written, every row is compared against a fresh PocketBase read using deterministic normalized keys (trimmed, collapsed whitespace, case-folded text, integer-cent amounts):

- **Transactions:** `person | date | category | subcategory | description | amount_cents | recurring`
- **Income:** `person | date | source | amount_cents`
- **Standard budgets:** `person | category`
- **Monthly budgets:** `person | month | category`
- **People:** `key`
- **Categories:** `name`

If two identical rows appear **inside the same import file**, the second row is marked **POSSIBLE DUPLICATE** so real repeated purchases (e.g., two identical coffee runs on the same day) are not silently dropped — check the confirmation box in the preview to include them.

---

## 5. Safe Import Workflow (Merge vs. Replace All)

1. **Drop or pick a `.json` or `.csv` file.** Nothing is sent to PocketBase yet.
2. **Review the Dry-Run Preview:** Check the **READY**, **DUPLICATES**, **POSSIBLE DUPS**, and **ERRORS** badges. Resolve any error rows by mapping unknown people/categories or clicking **SKIP**.
3. **Choose Mode:**
   - **Merge & Skip Duplicates (Default):** Inserts new records only. Never updates or deletes existing records. Safe to retry if the network drops mid-batch because it re-fetches fresh records before writing.
   - **Replace All Data (Crimson / Destructive):** Replaces **only the collections present in the import file** (listed explicitly in the preview). Blocked until you:
     1. Click **1. Download Safety Backup (.json)** to save a full `schema_version: 1` pre-replace snapshot, AND
     2. Type `REPLACE` in the confirmation box.
4. **Commit:** Click **IMPORT N VALID ROWS**. Sequential batch writes display live progress and confirm pessimistically only after PocketBase returns `2xx`. If any writes fail, download the **Error CSV** report directly from the summary bar.

> **Demo Mode (`?demo=1`):** Imports and exports run purely against the in-memory sample household and reset on reload.
