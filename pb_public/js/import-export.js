// Budget Tracker — Import / Export System (Design Brief §7)
// Pure logic (no DOM). Tested in test/import-export.test.js.

import {
  toCents, fromCents, normalizeText, isValidISODate, isValidMonth,
  parseAmountToCents, parseRecurringFlag, toCSVField, toCSVNumberField,
  safePersonColor, isValidPersonColor, SPEND_TYPES
} from "./lib.js?v=2.1.0";

export const SCHEMA_VERSION = 1;
export const APP_ID = "budget-tracker";
export const APP_VERSION = "2.1.0";

/** Import limits (Stage 5 hardening): refuse oversized files/rows before they exhaust memory. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_IMPORT_ROWS = 25_000;

/** Returns an error string when a file exceeds the import size cap, otherwise null. */
export function checkImportFileSize(sizeBytes) {
  const n = Number(sizeBytes);
  if (Number.isFinite(n) && n > MAX_IMPORT_BYTES) {
    return `File is too large (${(n / 1024 / 1024).toFixed(1)} MB). The maximum import size is ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`;
  }
  return null;
}

export const ALL_COLLECTIONS = [
  "people",
  "category_data",
  "income",
  "transactions",
  "standard_budgets",
  "monthly_budgets"
];

export const KNOWN_FIELDS = {
  people: new Set(["id", "created", "updated", "collectionId", "collectionName", "key", "label", "color"]),
  category_data: new Set(["id", "created", "updated", "collectionId", "collectionName", "name", "subcategories", "types"]),
  income: new Set(["id", "created", "updated", "collectionId", "collectionName", "user", "date", "source", "amount"]),
  transactions: new Set(["id", "created", "updated", "collectionId", "collectionName", "user", "date", "category", "subcategory", "description", "amount", "recurring"]),
  standard_budgets: new Set(["id", "created", "updated", "collectionId", "collectionName", "user", "category", "amount"]),
  monthly_budgets: new Set(["id", "created", "updated", "collectionId", "collectionName", "user", "month", "category", "amount"])
};

const SYSTEM_FIELDS = new Set(["id", "created", "updated", "collectionId", "collectionName"]);

// ===== Local ISO timestamp with offset =====
export function localIsoTimestamp(d = new Date()) {
  const pad = n => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const oh = pad(Math.floor(Math.abs(off) / 60));
  const om = pad(Math.abs(off) % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${oh}:${om}`;
}

// ===== JSON v1 Export =====
export function buildBackupV1({ collections = {}, appVersion = APP_VERSION, exportedAt = localIsoTimestamp() } = {}) {
  const out = {};
  for (const col of ALL_COLLECTIONS) {
    out[col] = Array.isArray(collections[col])
      ? collections[col].map(r => JSON.parse(JSON.stringify(r)))
      : [];
  }
  // Preserve any unknown future collections if present
  for (const [k, v] of Object.entries(collections)) {
    if (!(k in out) && Array.isArray(v)) {
      out[k] = v.map(r => JSON.parse(JSON.stringify(r)));
    }
  }
  return {
    schema_version: SCHEMA_VERSION,
    app: APP_ID,
    app_version: appVersion,
    exported_at: exportedAt,
    scope: "all",
    collections: out
  };
}

// ===== Scoped CSV Exports =====
export function filterByDateScope(records, dateScope = "all_time", selectedMonth = "") {
  if (!Array.isArray(records)) return [];
  if (dateScope === "all_time" || !selectedMonth) return [...records];
  const year = selectedMonth.slice(0, 4);
  if (dateScope === "current_month") {
    return records.filter(r => {
      if (r.date) return r.date.startsWith(selectedMonth);
      if (r.month) return r.month === selectedMonth;
      return true; // standard budgets apply to every month
    });
  }
  if (dateScope === "full_year") {
    return records.filter(r => {
      if (r.date) return r.date.startsWith(year);
      if (r.month) return r.month.startsWith(year);
      return true;
    });
  }
  return [...records];
}

export function exportTransactionsCSV(transactions) {
  const headers = ["date", "person", "category", "subcategory", "description", "amount", "recurring"];
  const rows = transactions.map(t => [
    t.date || "",
    t.user || "",
    t.category || "",
    t.subcategory || "",
    t.description || "",
    fromCents(toCents(t.amount)).toFixed(2),
    t.recurring ? "yes" : "no"
  ].map((v, i) => (i === 5 ? toCSVNumberField(v) : toCSVField(v))).join(","));
  return [headers.join(","), ...rows].join("\n");
}

export function exportIncomeCSV(income) {
  const headers = ["date", "person", "source", "amount"];
  const rows = income.map(r => [
    r.date || "",
    r.user || "",
    r.source || "",
    fromCents(toCents(r.amount)).toFixed(2)
  ].map((v, i) => (i === 3 ? toCSVNumberField(v) : toCSVField(v))).join(","));
  return [headers.join(","), ...rows].join("\n");
}

export function exportBudgetsCSV(standardBudgets = [], monthlyBudgets = []) {
  const headers = ["person", "category", "amount", "month"];
  const rows = [
    ...standardBudgets.map(b => [
      b.user || "",
      b.category || "",
      fromCents(toCents(b.amount)).toFixed(2),
      ""
    ]),
    ...monthlyBudgets.map(b => [
      b.user || "",
      b.category || "",
      fromCents(toCents(b.amount)).toFixed(2),
      b.month || ""
    ])
  ].map(cols => cols.map((v, i) => (i === 2 ? toCSVNumberField(v) : toCSVField(v))).join(","));
  return [headers.join(","), ...rows].join("\n");
}

// ===== RFC 4180 CSV Parser =====
export function parseCSV(text) {
  if (typeof text !== "string") return [];
  const src = text.replace(/^\uFEFF/, ""); // strip UTF-8 BOM
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        if (src[i + 1] === "\n") i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Drop trailing completely empty rows
  return rows.filter(r => r.some(cell => cell.trim() !== ""));
}

// ===== Deterministic Duplicate Keys (§7.3) =====
export function recordDedupeKey(collection, r) {
  switch (collection) {
    case "transactions":
      return [
        normalizeText(r.user),
        String(r.date || "").trim(),
        normalizeText(r.category),
        normalizeText(r.subcategory),
        normalizeText(r.description),
        String(toCents(r.amount)),
        String(Boolean(r.recurring))
      ].join("|");
    case "income":
      return [
        normalizeText(r.user),
        String(r.date || "").trim(),
        normalizeText(r.source),
        String(toCents(r.amount))
      ].join("|");
    case "standard_budgets":
      return [normalizeText(r.user), normalizeText(r.category)].join("|");
    case "monthly_budgets":
      return [normalizeText(r.user), String(r.month || "").trim(), normalizeText(r.category)].join("|");
    case "people":
      return normalizeText(r.key);
    case "category_data":
      return normalizeText(r.name);
    default:
      return JSON.stringify(r);
  }
}

// ===== Format Detection =====
export function detectImportFormat(filename = "", text = "") {
  const trimmed = String(text ?? "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { kind: "invalid", error: "File is empty" };

  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[") || /\.json$/i.test(filename);
  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if ("schema_version" in parsed) {
          if (Number(parsed.schema_version) > SCHEMA_VERSION) {
            return {
              kind: "unsupported_version",
              version: parsed.schema_version,
              error: `Unsupported backup schema_version ${parsed.schema_version}. This version of Budget Tracker supports up to schema_version ${SCHEMA_VERSION}.`
            };
          }
          if (parsed.collections && typeof parsed.collections === "object") {
            return { kind: "json_v1", data: parsed };
          }
        }
        // Legacy v1.1.0 budget_data.json detection
        if ("incomeTransactions" in parsed || "categoryData" in parsed || "standardBudgets" in parsed || "monthlyBudgets" in parsed || Array.isArray(parsed.transactions)) {
          return { kind: "json_legacy", data: parsed };
        }
      }
      return { kind: "invalid", error: "Unrecognized JSON structure (expected a v1 backup or legacy v1.1.0 budget_data.json)" };
    } catch (e) {
      return { kind: "invalid", error: `Invalid JSON: ${e.message}` };
    }
  }

  // CSV detection via header row
  const rows = parseCSV(trimmed);
  if (rows.length < 1) return { kind: "invalid", error: "CSV has no header row" };
  const headers = rows[0].map(h => normalizeText(h));
  const has = name => headers.includes(name);
  const hasPerson = has("person") || has("user");

  if (has("date") && has("category") && has("amount")) {
    const isLegacyCsv = headers.includes("user") && !headers.includes("person");
    return { kind: "csv_transactions", isLegacyCsv, headers, rows: rows.slice(1) };
  }
  if (has("date") && has("source") && has("amount") && hasPerson) {
    return { kind: "csv_income", headers, rows: rows.slice(1) };
  }
  if (has("category") && has("amount") && hasPerson && (has("month") || !has("date"))) {
    return { kind: "csv_budgets", headers, rows: rows.slice(1) };
  }
  return {
    kind: "invalid",
    error: `Unrecognized CSV headers: [${rows[0].join(", ")}]. Expected Transactions, Income, or Category Budgets CSV.`
  };
}

// ===== Helpers for Person & Category Resolution =====
function buildPersonLookup(people = [], incomingPeople = []) {
  const byKey = new Map();
  const byLabel = new Map();
  for (const p of [...people, ...incomingPeople]) {
    if (!p) continue;
    if (p.key) byKey.set(normalizeText(p.key), p.key);
    if (p.label) byLabel.set(normalizeText(p.label), p.key);
  }
  return {
    resolve(raw, mapOverrides = {}) {
      const s = String(raw ?? "").trim();
      if (!s) return null;
      if (mapOverrides[s]) return mapOverrides[s];
      const norm = normalizeText(s);
      if (mapOverrides[norm]) return mapOverrides[norm];
      return byKey.get(norm) || byLabel.get(norm) || null;
    }
  };
}

function buildCategoryLookup(categories = [], incomingCategories = []) {
  const byName = new Map();
  for (const c of [...categories, ...incomingCategories]) {
    if (!c || !c.name) continue;
    const subs = Array.isArray(c.subcategories) ? c.subcategories : [];
    byName.set(normalizeText(c.name), { name: c.name, subcategories: subs });
  }
  return {
    resolve(raw, mapOverrides = {}) {
      const s = String(raw ?? "").trim();
      if (!s) return null;
      if (mapOverrides[s]) {
        const mapped = byName.get(normalizeText(mapOverrides[s]));
        return mapped ? mapped.name : mapOverrides[s];
      }
      const norm = normalizeText(s);
      if (mapOverrides[norm]) {
        const mapped = byName.get(normalizeText(mapOverrides[norm]));
        return mapped ? mapped.name : mapOverrides[norm];
      }
      const hit = byName.get(norm);
      return hit ? hit.name : null;
    }
  };
}

function collectUnknownFields(collection, record) {
  const known = KNOWN_FIELDS[collection];
  if (!known || !record || typeof record !== "object") return [];
  return Object.keys(record).filter(k => !known.has(k));
}

function stripSystemFields(collection, record) {
  const known = KNOWN_FIELDS[collection];
  const out = {};
  for (const [k, v] of Object.entries(record)) {
    if (SYSTEM_FIELDS.has(k)) continue;
    if (known && !known.has(k)) continue;
    out[k] = v;
  }
  return out;
}

// ===== Dry-Run Validator =====
export function validateImport({
  filename = "",
  text = "",
  existingData = {},
  mappings = {},
  confirmIntraFileDuplicates = false
} = {}) {
  const personMap = mappings.people || {};
  const categoryMap = mappings.categories || {};
  const skipRows = new Set(mappings.skipRows || []);

  const sizeError = checkImportFileSize(typeof text === "string" ? new TextEncoder().encode(text).length : 0);
  if (sizeError) {
    return {
      ok: false, format: "too_large", isLegacy: false, error: sizeError, warnings: [],
      collectionsPresent: [], rows: [],
      counts: { total: 0, ready: 0, duplicate: 0, possibleDuplicate: 0, error: 1, skippedByUser: 0 },
      unresolvedErrors: 1
    };
  }

  const detected = detectImportFormat(filename, text);
  if (detected.kind === "invalid" || detected.kind === "unsupported_version") {
    return {
      ok: false,
      format: detected.kind,
      isLegacy: false,
      error: detected.error,
      warnings: [],
      collectionsPresent: [],
      rows: [],
      counts: { total: 0, ready: 0, duplicate: 0, possibleDuplicate: 0, error: 1, skippedByUser: 0 },
      unresolvedErrors: 1
    };
  }

  const existingPeople = existingData.people || [];
  const existingCategories = existingData.category_data || [];

  // Build existing dedupe sets per collection
  const existingKeys = {};
  const existingIds = {};
  for (const col of ALL_COLLECTIONS) {
    existingKeys[col] = new Set((existingData[col] || []).map(r => recordDedupeKey(col, r)));
    existingIds[col] = new Set((existingData[col] || []).filter(r => r.id).map(r => r.id));
  }

  const warnings = [];
  const rows = [];
  let isLegacy = false;
  let collectionsPresent = [];
  let incomingPeople = [];
  let incomingCategories = [];

  // Gather candidate records by collection
  const rawItems = []; // { rowNum, collection, raw }

  if (detected.kind === "json_v1") {
    const cols = detected.data.collections || {};
    for (const [col, list] of Object.entries(cols)) {
      if (!ALL_COLLECTIONS.includes(col)) {
        warnings.push(`Ignored unknown collection "${col}" from backup file.`);
        continue;
      }
      if (!Array.isArray(list)) continue;
      collectionsPresent.push(col);
      if (col === "people") incomingPeople = list;
      if (col === "category_data") incomingCategories = list;
      list.forEach((rec, idx) => rawItems.push({ rowNum: rawItems.length + 1, collection: col, raw: rec, idx }));
    }
  } else if (detected.kind === "json_legacy") {
    isLegacy = true;
    const d = detected.data;
    warnings.push("Legacy v1.1.0 budget_data.json detected — Merge & Skip Duplicates mode only (missing people collection is preserved).");

    if (d.categoryData && typeof d.categoryData === "object" && !Array.isArray(d.categoryData)) {
      collectionsPresent.push("category_data");
      const cats = Object.entries(d.categoryData).map(([name, subcategories]) => ({
        name,
        subcategories: Array.isArray(subcategories) ? subcategories : []
      }));
      incomingCategories = cats;
      cats.forEach(rec => rawItems.push({ rowNum: rawItems.length + 1, collection: "category_data", raw: rec }));
    }
    const legacyPairs = [
      ["incomeTransactions", "income"],
      ["transactions", "transactions"],
      ["standardBudgets", "standard_budgets"],
      ["monthlyBudgets", "monthly_budgets"]
    ];
    const distinctUsers = new Set();
    for (const [legacyKey, col] of legacyPairs) {
      if (Array.isArray(d[legacyKey])) {
        collectionsPresent.push(col);
        for (const rec of d[legacyKey]) {
          if (rec.user) distinctUsers.add(rec.user);
          rawItems.push({ rowNum: rawItems.length + 1, collection: col, raw: rec });
        }
      }
    }
    if (distinctUsers.size === 1) {
      const onlyUser = [...distinctUsers][0];
      warnings.push(`Single-person legacy export detected (only "${onlyUser}"). Other household members' records will not be touched.`);
    }
  } else if (detected.kind === "csv_transactions") {
    collectionsPresent = ["transactions"];
    if (detected.isLegacyCsv) {
      warnings.push("Legacy v1.1.0 CSV headers detected (User -> person).");
    }
    const idx = name => detected.headers.indexOf(name);
    const pIdx = idx("person") >= 0 ? idx("person") : idx("user");
    detected.rows.forEach((cols, i) => {
      const get = n => { const j = idx(n); return j >= 0 ? (cols[j] ?? "").trim() : ""; };
      rawItems.push({
        rowNum: i + 2,
        collection: "transactions",
        raw: {
          date: get("date"),
          user: pIdx >= 0 ? (cols[pIdx] ?? "").trim() : "",
          category: get("category"),
          subcategory: get("subcategory"),
          description: get("description"),
          amount: get("amount"),
          recurring: get("recurring")
        }
      });
    });
  } else if (detected.kind === "csv_income") {
    collectionsPresent = ["income"];
    const idx = name => detected.headers.indexOf(name);
    const pIdx = idx("person") >= 0 ? idx("person") : idx("user");
    detected.rows.forEach((cols, i) => {
      const get = n => { const j = idx(n); return j >= 0 ? (cols[j] ?? "").trim() : ""; };
      rawItems.push({
        rowNum: i + 2,
        collection: "income",
        raw: {
          date: get("date"),
          user: pIdx >= 0 ? (cols[pIdx] ?? "").trim() : "",
          source: get("source"),
          amount: get("amount")
        }
      });
    });
  } else if (detected.kind === "csv_budgets") {
    const idx = name => detected.headers.indexOf(name);
    const pIdx = idx("person") >= 0 ? idx("person") : idx("user");
    const colsSet = new Set();
    detected.rows.forEach((cols, i) => {
      const get = n => { const j = idx(n); return j >= 0 ? (cols[j] ?? "").trim() : ""; };
      const month = get("month");
      const collection = month ? "monthly_budgets" : "standard_budgets";
      colsSet.add(collection);
      rawItems.push({
        rowNum: i + 2,
        collection,
        raw: {
          user: pIdx >= 0 ? (cols[pIdx] ?? "").trim() : "",
          category: get("category"),
          amount: get("amount"),
          ...(month ? { month } : {})
        }
      });
    });
    collectionsPresent = [...colsSet];
  }

  if (rawItems.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      format: detected.kind,
      isLegacy,
      error: `Import has ${rawItems.length.toLocaleString("en-US")} rows, which exceeds the ${MAX_IMPORT_ROWS.toLocaleString("en-US")}-row limit. Split the file into smaller parts.`,
      warnings,
      collectionsPresent: [],
      rows: [],
      counts: { total: 0, ready: 0, duplicate: 0, possibleDuplicate: 0, error: 1, skippedByUser: 0 },
      unresolvedErrors: 1
    };
  }

  const personLookup = buildPersonLookup(existingPeople, incomingPeople);
  const categoryLookup = buildCategoryLookup(existingCategories, incomingCategories);
  const seenKeysInFile = {};
  for (const col of ALL_COLLECTIONS) seenKeysInFile[col] = new Set();

  for (const item of rawItems) {
    const { rowNum, collection, raw } = item;
    const reasons = [];
    const notes = [];
    let needsMapping = null;
    const unknownFields = collectUnknownFields(collection, raw);
    if (unknownFields.length > 0) {
      notes.push(`ignored (unknown field: ${unknownFields.join(", ")})`);
    }

    if (skipRows.has(rowNum)) {
      rows.push({
        rowNum, collection, status: "skipped", reasons: ["Skipped by user"], notes,
        unknownFields, raw, normalized: null, needsMapping: null
      });
      continue;
    }

    let normalized = null;

    if (collection === "people") {
      const key = String(raw.key ?? "").trim();
      const label = String(raw.label ?? "").trim();
      if (!key) reasons.push("Missing person key");
      if (!label) reasons.push("Missing person label");
      const rawColor = raw.color === undefined || raw.color === null || raw.color === "" ? "" : String(raw.color);
      if (rawColor && !isValidPersonColor(rawColor)) {
        notes.push(`invalid color "${rawColor.slice(0, 40)}" replaced with ${safePersonColor(rawColor)}`);
      }
      normalized = { key, label, color: safePersonColor(rawColor) };
    } else if (collection === "category_data") {
      const name = String(raw.name ?? "").trim();
      if (!name) reasons.push("Missing category name");
      const subcategories = Array.isArray(raw.subcategories) ? raw.subcategories.map(String) : [];
      normalized = { name, subcategories };
      // Core / nice-to-have types: keep only valid entries, so a restore doesn't lose them.
      if (raw.types && typeof raw.types === "object" && !Array.isArray(raw.types)) {
        const types = {};
        for (const [sub, t] of Object.entries(raw.types)) {
          if (SPEND_TYPES.includes(t)) types[String(sub)] = t;
          else notes.push(`unknown type "${String(t).slice(0, 20)}" for "${String(sub).slice(0, 40)}" dropped`);
        }
        normalized.types = types;
      }
    } else if (collection === "transactions") {
      const date = String(raw.date ?? "").trim();
      if (!isValidISODate(date)) reasons.push(`Invalid date "${date}" (expected YYYY-MM-DD)`);

      const resolvedUser = personLookup.resolve(raw.user, personMap);
      if (!resolvedUser) {
        reasons.push(`Unknown person "${raw.user || "(blank)"}" — map or skip`);
        needsMapping = { field: "person", value: String(raw.user ?? "").trim() };
      }

      const resolvedCategory = categoryLookup.resolve(raw.category, categoryMap);
      if (!resolvedCategory) {
        reasons.push(`Unknown category "${raw.category || "(blank)"}" — map or skip`);
        if (!needsMapping) needsMapping = { field: "category", value: String(raw.category ?? "").trim() };
      }

      const amt = parseAmountToCents(raw.amount);
      if (!amt.ok) {
        reasons.push(amt.error);
      } else if (amt.negative) {
        reasons.push(`Negative amount (${raw.amount}) flagged for review`);
      }

      const recFlag = parseRecurringFlag(raw.recurring);
      if (!recFlag.ok) reasons.push(recFlag.error);

      normalized = {
        user: resolvedUser || String(raw.user ?? "").trim(),
        date,
        category: resolvedCategory || String(raw.category ?? "").trim(),
        subcategory: String(raw.subcategory ?? "").trim(),
        description: String(raw.description ?? "").trim(),
        amount: amt.ok ? amt.amount : 0,
        recurring: recFlag.ok ? recFlag.value : false
      };
    } else if (collection === "income") {
      const date = String(raw.date ?? "").trim();
      if (!isValidISODate(date)) reasons.push(`Invalid date "${date}" (expected YYYY-MM-DD)`);

      const resolvedUser = personLookup.resolve(raw.user, personMap);
      if (!resolvedUser) {
        reasons.push(`Unknown person "${raw.user || "(blank)"}" — map or skip`);
        needsMapping = { field: "person", value: String(raw.user ?? "").trim() };
      }

      const source = String(raw.source ?? "").trim();
      if (!source) reasons.push("Missing income source");

      const amt = parseAmountToCents(raw.amount);
      if (!amt.ok) reasons.push(amt.error);
      else if (amt.negative) reasons.push(`Negative amount (${raw.amount}) flagged for review`);

      normalized = {
        user: resolvedUser || String(raw.user ?? "").trim(),
        date,
        source,
        amount: amt.ok ? amt.amount : 0
      };
    } else if (collection === "standard_budgets" || collection === "monthly_budgets") {
      const resolvedUser = personLookup.resolve(raw.user, personMap);
      if (!resolvedUser) {
        reasons.push(`Unknown person "${raw.user || "(blank)"}" — map or skip`);
        needsMapping = { field: "person", value: String(raw.user ?? "").trim() };
      }

      const resolvedCategory = categoryLookup.resolve(raw.category, categoryMap);
      if (!resolvedCategory) {
        reasons.push(`Unknown category "${raw.category || "(blank)"}" — map or skip`);
        if (!needsMapping) needsMapping = { field: "category", value: String(raw.category ?? "").trim() };
      }

      if (collection === "monthly_budgets" && !isValidMonth(String(raw.month ?? "").trim())) {
        reasons.push(`Invalid month "${raw.month}" (expected YYYY-MM)`);
      }

      const amt = parseAmountToCents(raw.amount);
      if (!amt.ok) reasons.push(amt.error);
      else if (amt.negative) reasons.push(`Negative amount (${raw.amount}) flagged for review`);

      normalized = {
        user: resolvedUser || String(raw.user ?? "").trim(),
        category: resolvedCategory || String(raw.category ?? "").trim(),
        amount: amt.ok ? amt.amount : 0,
        ...(collection === "monthly_budgets" ? { month: String(raw.month ?? "").trim() } : {})
      };
    }

    let status = "ready";
    if (reasons.length > 0) {
      status = "error";
    } else {
      const key = recordDedupeKey(collection, normalized);
      const idMatch = raw.id && existingIds[collection]?.has(raw.id);
      if (idMatch || existingKeys[collection]?.has(key)) {
        status = "duplicate";
        reasons.push("Already exists in database");
      } else if (seenKeysInFile[collection].has(key)) {
        status = confirmIntraFileDuplicates ? "ready" : "possible_duplicate";
        reasons.push("Possible duplicate within import file");
      } else {
        seenKeysInFile[collection].add(key);
      }
    }

    rows.push({
      rowNum,
      collection,
      status,
      reasons,
      notes,
      unknownFields,
      raw,
      normalized: normalized ? stripSystemFields(collection, normalized) : null,
      needsMapping
    });
  }

  const counts = {
    total: rows.length,
    ready: rows.filter(r => r.status === "ready").length,
    duplicate: rows.filter(r => r.status === "duplicate").length,
    possibleDuplicate: rows.filter(r => r.status === "possible_duplicate").length,
    error: rows.filter(r => r.status === "error").length,
    skippedByUser: rows.filter(r => r.status === "skipped").length
  };

  return {
    ok: true,
    format: detected.kind,
    isLegacy,
    warnings,
    collectionsPresent,
    rows,
    counts,
    unresolvedErrors: counts.error
  };
}

// ===== Commit Executor (§7.4) =====

/**
 * Replace All Data with create-first / rollback semantics (Stage 5 P1 #1).
 *
 * 1. Snapshot every existing record (ids + fields) of each collection present in the file.
 * 2. Write the new records FIRST:
 *      - normal collections: create, tracking created ids.
 *      - people (unique `key`): a key that already exists is updated in place (previous
 *        fields snapshotted for rollback); brand-new keys are created (ids tracked).
 *    If ANY write fails, abort immediately and roll back: delete every record created in
 *    this run and restore every person updated in place. Original records are never
 *    deleted before all new records are safely written.
 * 3. Only after every write succeeded, delete the snapshotted old records (for people,
 *    only those whose key is not in the imported set, since matching keys were updated).
 *    If an old-record delete fails, the result is reported as a partial failure.
 */
async function executeReplace(api, plan, onProgress) {
  const present = ALL_COLLECTIONS.filter(c => plan.collectionsPresent.includes(c));
  const toWrite = plan.rows.filter(r => (r.status === "ready" || r.status === "duplicate") && r.normalized);

  const snapshots = {};
  for (const col of present) snapshots[col] = await api.list(col);

  const created = [];
  const createdIds = [];      // [{ collection, id }]
  const updatedPeople = [];   // [{ id, previous: { key, label, color } }]
  const failed = [];
  const rollbackErrors = [];
  const keptPeopleIds = new Set();

  let done = 0;
  for (const row of toWrite) {
    try {
      if (row.collection === "people") {
        const key = normalizeText(row.normalized.key);
        const existing = (snapshots.people || []).find(p => normalizeText(p.key) === key);
        if (existing) {
          if (!keptPeopleIds.has(existing.id)) {
            updatedPeople.push({
              id: existing.id,
              previous: { key: existing.key, label: existing.label, color: existing.color }
            });
            keptPeopleIds.add(existing.id);
          }
          await api.update("people", existing.id, row.normalized);
          created.push({ rowNum: row.rowNum, collection: "people", id: existing.id, updatedInPlace: true });
        } else {
          const res = await api.create("people", row.normalized);
          createdIds.push({ collection: "people", id: res.id });
          created.push({ rowNum: row.rowNum, collection: "people", id: res.id });
        }
      } else {
        const res = await api.create(row.collection, row.normalized);
        createdIds.push({ collection: row.collection, id: res.id });
        created.push({ rowNum: row.rowNum, collection: row.collection, id: res.id });
      }
    } catch (err) {
      failed.push({ rowNum: row.rowNum, collection: row.collection, error: err?.message || String(err), raw: row.raw });
      // Roll back everything written in this run; originals stay untouched.
      for (const c of [...createdIds].reverse()) {
        try { await api.remove(c.collection, c.id); }
        catch (rbErr) { rollbackErrors.push({ collection: c.collection, id: c.id, error: rbErr?.message || String(rbErr) }); }
      }
      for (const u of updatedPeople) {
        try { await api.update("people", u.id, u.previous); }
        catch (rbErr) { rollbackErrors.push({ collection: "people", id: u.id, error: rbErr?.message || String(rbErr) }); }
      }
      const rolledBack = rollbackErrors.length === 0;
      return {
        mode: "replace",
        ok: false,
        aborted: true,
        rolledBack,
        partial: !rolledBack,
        created: [],
        skipped: [],
        failed,
        rollbackErrors,
        deletedOld: 0,
        message: rolledBack
          ? `Replace aborted at row ${row.rowNum} (${row.collection}): ${err?.message || err}. All ${createdIds.length + updatedPeople.length} change(s) from this import were rolled back; your existing data is unchanged.`
          : `Replace aborted at row ${row.rowNum} (${row.collection}): ${err?.message || err}. Rollback could not undo ${rollbackErrors.length} change(s). Restore the pre-replace safety backup to recover.`
      };
    }
    done++;
    onProgress(done, toWrite.length);
  }

  // All new records written: now remove the old ones.
  let deletedOld = 0;
  const deleteFailures = [];
  for (const col of present) {
    for (const rec of snapshots[col]) {
      if (col === "people" && keptPeopleIds.has(rec.id)) continue;
      try {
        await api.remove(col, rec.id);
        deletedOld++;
      } catch (err) {
        deleteFailures.push({ rowNum: "", collection: col, id: rec.id, error: `Could not delete old record ${rec.id}: ${err?.message || err}`, raw: rec });
      }
    }
  }

  if (deleteFailures.length > 0) {
    return {
      mode: "replace",
      ok: false,
      aborted: false,
      rolledBack: false,
      partial: true,
      created,
      skipped: [],
      failed: deleteFailures,
      rollbackErrors: [],
      deletedOld,
      message: `New records were written, but ${deleteFailures.length} old record(s) could not be deleted. Some old records may remain alongside the imported ones. Restore the pre-replace safety backup if needed.`
    };
  }

  return {
    mode: "replace",
    ok: true,
    aborted: false,
    rolledBack: false,
    partial: false,
    created,
    skipped: [],
    failed: [],
    rollbackErrors: [],
    deletedOld,
    message: `Replaced ${present.join(", ")}: ${created.length} record(s) written, ${deletedOld} old record(s) removed.`
  };
}

export async function executeImport({
  api,
  plan,
  mode = "merge",
  confirmText = "",
  safetyBackupDownloaded = false,
  onProgress = () => {}
}) {
  if (!plan || !plan.ok) throw new Error("Cannot commit an invalid import plan.");
  if (plan.unresolvedErrors > 0) {
    throw new Error(`Cannot import: ${plan.unresolvedErrors} unresolved error row(s) remain.`);
  }

  if (mode === "replace") {
    if (plan.isLegacy) {
      throw new Error("Legacy v1.1.0 files can only be imported in Merge & Skip Duplicates mode.");
    }
    if (confirmText !== "REPLACE") {
      throw new Error('Replace All Data requires typing "REPLACE" to confirm.');
    }
    if (!safetyBackupDownloaded) {
      throw new Error("Replace All Data is blocked until the mandatory pre-replace safety backup has been downloaded.");
    }
    return executeReplace(api, plan, onProgress);
  }

  const created = [];
  const skipped = [];
  const failed = [];

  // Merge & Skip Duplicates: re-fetch fresh data per collection so mid-batch retries are 100% idempotent
  const freshKeys = {};
  for (const col of plan.collectionsPresent) {
    const fresh = await api.list(col);
    freshKeys[col] = new Set(fresh.map(r => recordDedupeKey(col, r)));
  }

  const candidates = plan.rows.filter(r => r.status === "ready");
  let done = 0;
  for (const row of candidates) {
    const key = recordDedupeKey(row.collection, row.normalized);
    if (freshKeys[row.collection]?.has(key)) {
      skipped.push({ rowNum: row.rowNum, collection: row.collection, reason: "Already present on fresh check" });
    } else {
      try {
        const res = await api.create(row.collection, row.normalized);
        freshKeys[row.collection]?.add(key);
        created.push({ rowNum: row.rowNum, collection: row.collection, id: res.id });
      } catch (err) {
        failed.push({ rowNum: row.rowNum, collection: row.collection, error: err.message, raw: row.raw });
      }
    }
    done++;
    onProgress(done, candidates.length);
  }

  for (const row of plan.rows) {
    if (row.status === "duplicate" || row.status === "skipped" || row.status === "possible_duplicate") {
      skipped.push({ rowNum: row.rowNum, collection: row.collection, reason: row.reasons[0] || row.status });
    }
  }

  return {
    mode,
    ok: failed.length === 0,
    aborted: false,
    rolledBack: false,
    partial: failed.length > 0 && created.length > 0,
    created,
    skipped,
    failed,
    message: failed.length
      ? `Merge finished with ${failed.length} failed row(s): ${created.length} created, ${skipped.length} skipped.`
      : `Merged ${created.length} record(s), ${skipped.length} skipped.`
  };
}

// ===== Error Report CSV =====
export function buildErrorReportCSV(failedRows = []) {
  const headers = ["row_number", "collection", "error", "raw_json"];
  const rows = failedRows.map(f => [
    String(f.rowNum ?? ""),
    f.collection || "",
    f.error || "",
    JSON.stringify(f.raw ?? {})
  ].map((v, i) => (i === 0 ? toCSVNumberField(v) : toCSVField(v))).join(","));
  return [headers.join(","), ...rows].join("\n");
}

// ===== Stage 5 guards (pure, unit-tested) =====

/** Replace may only be unlocked when the safety backup was produced from fully loaded history. */
export function canUnlockReplaceAfterBackup({ backupOk, fullHistoryLoaded } = {}) {
  return backupOk === true && fullHistoryLoaded === true;
}

/** True when an import result is a failure, abort, rollback, partial write, or has failed rows. */
export function importResultFailed(res) {
  if (!res) return false;
  return res.ok === false || res.aborted === true || res.rolledBack === true || res.partial === true || (res.failed?.length || 0) > 0;
}
