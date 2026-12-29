import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildBackupV1, exportTransactionsCSV, exportIncomeCSV, exportBudgetsCSV,
  filterByDateScope, parseCSV, validateImport, executeImport,
  recordDedupeKey, buildErrorReportCSV
} from "../pb_public/js/import-export.js";
import { createMemoryApi } from "../pb_public/js/api.js";

const BASE_EXISTING = {
  people: [
    { id: "p1", key: "alex", label: "Alex", color: "#36a2eb" },
    { id: "p2", key: "sam", label: "Sam", color: "#e44d7b" },
    { id: "p3", key: "bills_acct", label: "Bills Acct", color: "#4caf50" }
  ],
  category_data: [
    { id: "c1", name: "Food", subcategories: ["Groceries", "Dining"] },
    { id: "c2", name: "Bills", subcategories: ["Electric", "Internet"] }
  ],
  income: [
    { id: "i1", user: "alex", date: "2026-12-01", source: "Salary", amount: 5000 }
  ],
  transactions: [
    { id: "t1", user: "alex", date: "2026-12-05", category: "Food", subcategory: "Groceries", description: "Corner Market", amount: 87.25, recurring: false }
  ],
  standard_budgets: [
    { id: "sb1", user: "alex", category: "Food", amount: 800 }
  ],
  monthly_budgets: []
};

describe("JSON v1 backup & round-trip (Brief §7.2)", () => {
  it("exports schema_version 1 with all 6 collections and preserves unknown fields", () => {
    const withFuture = {
      ...BASE_EXISTING,
      transactions: [{ ...BASE_EXISTING.transactions[0], autopay: true, due_day: 5 }]
    };
    const snap = buildBackupV1({ collections: withFuture });
    assert.equal(snap.schema_version, 1);
    assert.equal(snap.app, "budget-tracker");
    assert.equal(snap.scope, "all");
    assert.equal(snap.collections.transactions[0].autopay, true);

    const plan = validateImport({
      filename: "backup.json",
      text: JSON.stringify(snap),
      existingData: { people: [], category_data: [], income: [], transactions: [], standard_budgets: [], monthly_budgets: [] }
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.counts.error, 0);
    const txRow = plan.rows.find(r => r.collection === "transactions");
    assert.deepEqual(txRow.unknownFields.sort(), ["autopay", "due_day"]);
    assert.match(txRow.notes[0], /ignored \(unknown field/);
  });

  it("refuses schema_version higher than supported", () => {
    const future = { schema_version: 99, collections: {} };
    const plan = validateImport({ filename: "v99.json", text: JSON.stringify(future), existingData: BASE_EXISTING });
    assert.equal(plan.ok, false);
    assert.equal(plan.format, "unsupported_version");
    assert.match(plan.error, /Unsupported backup schema_version 99/);
  });
});

describe("Legacy v1.1.0 budget_data.json compatibility (Brief §7.2)", () => {
  it("detects legacy format, warns on single-person scope, and blocks Replace All", async () => {
    const legacy = {
      transactions: [
        { user: "alex", date: "2026-12-10", category: "Food", subcategory: "Dining", description: "Ramen", amount: 45, recurring: false }
      ],
      incomeTransactions: [
        { user: "alex", date: "2026-12-15", source: "Bonus", amount: 1000 }
      ],
      standardBudgets: [],
      monthlyBudgets: [],
      categoryData: { Food: ["Groceries", "Dining"] }
    };
    const plan = validateImport({ filename: "budget_data.json", text: JSON.stringify(legacy), existingData: BASE_EXISTING });
    assert.equal(plan.ok, true);
    assert.equal(plan.isLegacy, true);
    assert.ok(plan.warnings.some(w => /Single-person legacy export/.test(w)));
    assert.equal(plan.counts.ready, 2); // 1 new tx + 1 new income; Food category is duplicate

    const api = createMemoryApi(BASE_EXISTING);
    await assert.rejects(
      executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true }),
      /Merge & Skip Duplicates/
    );
  });
});

describe("CSV export, RFC 4180 parser & import validation (Brief §7.3)", () => {
  it("round-trips quoted commas, quotes, and newlines via RFC 4180", () => {
    const txs = [
      { date: "2026-12-12", user: "sam", category: "Food", subcategory: "Dining", description: 'Joe\'s "Best", Pizza', amount: 38.75, recurring: false }
    ];
    const csv = exportTransactionsCSV(txs);
    const parsed = parseCSV("\uFEFF" + csv.replace(/\n/g, "\r\n"));
    assert.equal(parsed.length, 2);
    assert.equal(parsed[1][4], 'Joe\'s "Best", Pizza');
  });

  it("accepts legacy v1.1.0 CSV headers, strips $, detects duplicates & unknown categories", () => {
    const legacyCsv = [
      "Date,Category,Subcategory,Description,Amount,Recurring,User",
      '2026-12-05,Food,Groceries,Corner Market,"$87.25",No,alex',
      '2026-12-19,Travel,Flights,Example Air,"$420.00",No,Sam',
      '2026-12-20,Bills,Internet,Example Telecom,"$89.99",Yes,Bills Acct'
    ].join("\n");

    const plan = validateImport({ filename: "legacy.csv", text: legacyCsv, existingData: BASE_EXISTING });
    assert.equal(plan.ok, true);
    assert.equal(plan.counts.duplicate, 1); // Corner Market matches existing t1
    assert.equal(plan.counts.error, 1);     // Travel unknown category
    assert.equal(plan.counts.ready, 1);     // Example Telecom matched by label "Bills Acct" -> bills_acct
    assert.equal(plan.rows[1].needsMapping.field, "category");
    assert.equal(plan.rows[1].needsMapping.value, "Travel");

    // Resolve by mapping Travel -> Bills
    const resolved = validateImport({
      filename: "legacy.csv",
      text: legacyCsv,
      existingData: BASE_EXISTING,
      mappings: { categories: { Travel: "Bills" } }
    });
    assert.equal(resolved.unresolvedErrors, 0);
    assert.equal(resolved.counts.ready, 2);
  });

  it("flags intra-file duplicates as possible_duplicate until confirmed", () => {
    const csv = [
      "date,person,category,subcategory,description,amount,recurring",
      "2026-12-21,alex,Food,Dining,Coffee,6.50,no",
      "2026-12-21,alex,Food,Dining,Coffee,6.50,no"
    ].join("\n");
    const p1 = validateImport({ filename: "tx.csv", text: csv, existingData: BASE_EXISTING });
    assert.equal(p1.counts.ready, 1);
    assert.equal(p1.counts.possibleDuplicate, 1);

    const p2 = validateImport({ filename: "tx.csv", text: csv, existingData: BASE_EXISTING, confirmIntraFileDuplicates: true });
    assert.equal(p2.counts.ready, 2);
    assert.equal(p2.counts.possibleDuplicate, 0);
  });

  it("exports Income & Budgets CSV and filters by date scope", () => {
    const incCsv = exportIncomeCSV(BASE_EXISTING.income);
    assert.match(incCsv, /^date,person,source,amount\n2026-12-01,alex,Salary,5000\.00$/);
    const budCsv = exportBudgetsCSV(BASE_EXISTING.standard_budgets, [{ user: "alex", category: "Food", amount: 950, month: "2026-12" }]);
    assert.match(budCsv, /alex,Food,800\.00,\n/);
    assert.match(budCsv, /alex,Food,950\.00,2026-12/);

    const scoped = filterByDateScope(
      [{ date: "2025-11-01" }, { date: "2026-06-01" }, { date: "2026-12-05" }],
      "current_month",
      "2026-12"
    );
    assert.equal(scoped.length, 1);
  });
});

describe("Merge & Replace All safety guards (Brief §7.4)", () => {
  it("blocks Replace All without typed REPLACE or safety backup, then replaces only present collections", async () => {
    const api = createMemoryApi(BASE_EXISTING);
    const csv = "date,person,category,subcategory,description,amount,recurring\n2026-12-22,alex,Food,Groceries,Neighborhood Market,95.00,no";
    const plan = validateImport({ filename: "tx.csv", text: csv, existingData: BASE_EXISTING });

    await assert.rejects(
      executeImport({ api, plan, mode: "replace", confirmText: "WRONG", safetyBackupDownloaded: true }),
      /typing "REPLACE"/
    );
    await assert.rejects(
      executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: false }),
      /safety backup/
    );

    const result = await executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(result.created.length, 1);
    assert.equal((await api.list("transactions")).length, 1);
    // Income was NOT in the CSV, so it remains intact!
    assert.equal((await api.list("income")).length, 1);
  });

  it("Merge mode is idempotent when run twice", async () => {
    const api = createMemoryApi(BASE_EXISTING);
    const csv = "date,person,category,subcategory,description,amount,recurring\n2026-12-22,alex,Food,Groceries,Corner Grocer,64.20,no";
    const plan = validateImport({ filename: "tx.csv", text: csv, existingData: BASE_EXISTING });
    const r1 = await executeImport({ api, plan, mode: "merge" });
    assert.equal(r1.created.length, 1);
    const r2 = await executeImport({ api, plan, mode: "merge" });
    assert.equal(r2.created.length, 0);
    assert.equal((await api.list("transactions")).length, 2);
  });

  it("builds downloadable error report CSV", () => {
    const csv = buildErrorReportCSV([{ rowNum: 4, collection: "transactions", error: "500 boom", raw: { amount: 10 } }]);
    assert.match(csv, /^row_number,collection,error,raw_json\n4,transactions,500 boom,/);
  });
});

describe("core / nice-to-have types survive a backup round-trip", () => {
  it("keeps valid types and drops unknown ones", () => {
    const withTypes = {
      ...BASE_EXISTING,
      category_data: [
        { id: "c1", name: "Food", subcategories: ["Groceries", "Dining"], types: { Groceries: "core", Dining: "nice" } },
        { id: "c2", name: "Bills", subcategories: ["Electric"], types: { Electric: "core", Internet: "bogus" } }
      ]
    };
    const snap = buildBackupV1({ collections: withTypes });
    assert.deepEqual(snap.collections.category_data[0].types, { Groceries: "core", Dining: "nice" });
    const plan = validateImport({
      filename: "backup.json",
      text: JSON.stringify(snap),
      existingData: { people: [], category_data: [], income: [], transactions: [], standard_budgets: [], monthly_budgets: [] }
    });
    assert.equal(plan.ok, true);
    const food = plan.rows.find(r => r.collection === "category_data" && r.normalized?.name === "Food");
    const bills = plan.rows.find(r => r.collection === "category_data" && r.normalized?.name === "Bills");
    assert.deepEqual(food.normalized.types, { Groceries: "core", Dining: "nice" });
    assert.deepEqual(bills.normalized.types, { Electric: "core" });
    assert.ok(bills.notes.some(n => /unknown type "bogus"/.test(n)));
    assert.equal(food.unknownFields.length, 0);
  });
});
