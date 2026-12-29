import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  toCSVField, toCSVNumberField, transactionsToCSV, parseAmountToCents,
  isValidPersonColor, safePersonColor, MAX_AMOUNT
} from "../pb_public/js/lib.js";
import {
  buildBackupV1, validateImport, executeImport,
  exportTransactionsCSV, exportIncomeCSV, exportBudgetsCSV, buildErrorReportCSV,
  checkImportFileSize, canUnlockReplaceAfterBackup, importResultFailed,
  MAX_IMPORT_BYTES, MAX_IMPORT_ROWS
} from "../pb_public/js/import-export.js";
import { createMemoryApi, createPocketBaseApi } from "../pb_public/js/api.js";
import { hasShader, resolveInitialShader, DEFAULT_SHADER } from "../pb_public/js/theme.js";

const SEED = {
  people: [
    { id: "p1", key: "alex", label: "Alex", color: "#36a2eb" },
    { id: "p2", key: "sam", label: "Sam", color: "#e44d7b" }
  ],
  category_data: [{ id: "c1", name: "Food", subcategories: ["Groceries"] }],
  income: [{ id: "i1", user: "alex", date: "2026-12-01", source: "Salary", amount: 5000 }],
  transactions: [
    { id: "t1", user: "alex", date: "2026-12-05", category: "Food", subcategory: "Groceries", description: "Corner Market", amount: 87.25, recurring: false },
    { id: "t2", user: "sam", date: "2025-01-05", category: "Food", subcategory: "Groceries", description: "Old Corner Grocer", amount: 20, recurring: false }
  ],
  standard_budgets: [{ id: "sb1", user: "alex", category: "Food", amount: 800 }],
  monthly_budgets: []
};

function backupJson(collections) {
  return JSON.stringify(buildBackupV1({ collections }));
}

function planFor(collections, existing = SEED) {
  return validateImport({ filename: "b.json", text: backupJson(collections), existingData: existing });
}

/** Wraps an api and fails the Nth call of a method (1-based). */
function failingApi(base, method, failOnCall) {
  let calls = 0;
  return new Proxy(base, {
    get(target, prop) {
      const v = target[prop];
      if (prop !== method) return typeof v === "function" ? v.bind(target) : v;
      return async (...args) => {
        calls++;
        if (calls === failOnCall) throw new Error(`simulated ${method} failure #${calls}`);
        return v.apply(target, args);
      };
    }
  });
}

const snapshot = async api => {
  const out = {};
  for (const c of Object.keys(SEED)) out[c] = (await api.list(c)).map(({ updated, ...r }) => r).sort((a, b) => a.id.localeCompare(b.id));
  return out;
};

describe("P1 #1 Replace All: create-first with rollback", () => {
  const incoming = {
    transactions: [
      { user: "alex", date: "2026-12-20", category: "Food", subcategory: "Groceries", description: "New A", amount: 10, recurring: false },
      { user: "alex", date: "2026-12-21", category: "Food", subcategory: "Groceries", description: "New B", amount: 11, recurring: false },
      { user: "sam", date: "2026-12-22", category: "Food", subcategory: "Groceries", description: "New C", amount: 12, recurring: false }
    ]
  };

  it("successful replace writes new rows first, then removes only the old rows of present collections", async () => {
    const api = createMemoryApi(SEED);
    const plan = planFor(incoming);
    assert.equal(plan.unresolvedErrors, 0);
    const res = await executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(res.ok, true);
    const tx = await api.list("transactions");
    assert.deepEqual(tx.map(t => t.description).sort(), ["New A", "New B", "New C"]);
    // A v1 backup lists all 6 collections, so all are replaced (empty income in file -> income cleared).
    assert.equal((await api.list("income")).length, 0);

    const csvPlan = validateImport({
      filename: "t.csv",
      text: "date,person,category,subcategory,description,amount,recurring\n2026-12-20,alex,Food,Groceries,CSV Only,10.00,no",
      existingData: SEED
    });
    const api2 = createMemoryApi(SEED);
    const res2 = await executeImport({ api: api2, plan: csvPlan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(res2.ok, true);
    assert.equal((await api2.list("income")).length, 1, "collections not in file are untouched");
    assert.deepEqual((await api2.list("transactions")).map(x => x.description), ["CSV Only"]);
  });

  it("a create failure mid-replace rolls back new rows and leaves every original record intact", async () => {
    const base = createMemoryApi(SEED);
    const before = await snapshot(base);
    const api = failingApi(base, "create", 2); // second create fails
    const plan = planFor(incoming);
    const res = await executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.equal(res.rolledBack, true);
    assert.equal(res.created.length, 0);
    assert.match(res.message, /rolled back/);
    assert.equal(importResultFailed(res), true);
    assert.deepEqual(await snapshot(base), before);
  });

  it("never deletes before creating: originals still exist at the moment the first create runs", async () => {
    const base = createMemoryApi(SEED);
    let originalsAtFirstCreate = null;
    const api = new Proxy(base, {
      get(t, p) {
        if (p !== "create") return typeof t[p] === "function" ? t[p].bind(t) : t[p];
        return async (...a) => {
          if (originalsAtFirstCreate === null) originalsAtFirstCreate = (await t.list("transactions")).map(r => r.id).sort();
          return t.create(...a);
        };
      }
    });
    await executeImport({ api, plan: planFor(incoming), mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.deepEqual(originalsAtFirstCreate, ["t1", "t2"]);
  });

  it("people: matching keys are updated in place, new keys created, obsolete people removed", async () => {
    const api = createMemoryApi(SEED);
    const plan = planFor({ people: [
      { key: "alex", label: "Alexandra", color: "#111111" },
      { key: "jordan", label: "Jordan", color: "#9966ff" }
    ] });
    assert.equal(plan.unresolvedErrors, 0);
    const res = await executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(res.ok, true);
    const people = await api.list("people");
    assert.deepEqual(people.map(p => p.key).sort(), ["alex", "jordan"]);
    const alex = people.find(p => p.key === "alex");
    assert.equal(alex.id, "p1", "existing key keeps its record id (updated in place, no unique-key collision)");
    assert.equal(alex.label, "Alexandra");
  });

  it("people: failure after an in-place update restores previous person fields and removes created people", async () => {
    const base = createMemoryApi(SEED);
    const before = await snapshot(base);
    const api = failingApi(base, "create", 1); // jordan create fails after alex updated in place
    const plan = planFor({ people: [
      { key: "alex", label: "Alexandra", color: "#111111" },
      { key: "jordan", label: "Jordan", color: "#9966ff" }
    ] });
    const res = await executeImport({ api, plan, mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.deepEqual(await snapshot(base), before);
  });

  it("reports partial failure (not success) when deleting old records fails after writes", async () => {
    const base = createMemoryApi(SEED);
    const api = failingApi(base, "remove", 1);
    const res = await executeImport({ api, plan: planFor(incoming), mode: "replace", confirmText: "REPLACE", safetyBackupDownloaded: true });
    assert.equal(res.ok, false);
    assert.equal(res.partial, true);
    assert.equal(importResultFailed(res), true);
    assert.match(res.message, /could not be deleted/);
  });
});

describe("P1 #2 pre-replace safety backup requires full history", () => {
  it("unlocks only when backup succeeded AND full history is loaded", () => {
    assert.equal(canUnlockReplaceAfterBackup({ backupOk: true, fullHistoryLoaded: true }), true);
    assert.equal(canUnlockReplaceAfterBackup({ backupOk: true, fullHistoryLoaded: false }), false);
    assert.equal(canUnlockReplaceAfterBackup({ backupOk: false, fullHistoryLoaded: true }), false);
    assert.equal(canUnlockReplaceAfterBackup({ backupOk: undefined, fullHistoryLoaded: undefined }), false);
  });

  it("app.js refuses to download a truncated backup and keeps Replace locked on failure", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("../pb_public/js/app.js", import.meta.url), "utf8");
    assert.match(src, /async function downloadFullBackupV1[\s\S]*?ensureFullHistory\(\)[\s\S]*?if \(!hist\.ok \|\| state\.fullHistoryLoaded !== true\)[\s\S]*?return \{ ok: false/);
    assert.match(src, /canUnlockReplaceAfterBackup\(\{ backupOk: backup\.ok, fullHistoryLoaded: state\.fullHistoryLoaded \}\)/);
    assert.match(src, /state\.importState\.safetyBackupDownloaded = false;\s*showToast\("Safety backup NOT downloaded/);
    assert.match(src, /return \{ ok: false, error: err \};/);
  });
});

describe("P2 #1 CSV formula-injection neutralization", () => {
  it("prefixes text cells starting with = + - @ TAB or CR", () => {
    assert.equal(toCSVField("=SUM(A1:A2)"), "'=SUM(A1:A2)");
    assert.equal(toCSVField("+1+1"), "'+1+1");
    assert.equal(toCSVField("-2+3"), "'-2+3");
    assert.equal(toCSVField("@cmd"), "'@cmd");
    assert.equal(toCSVField("\tTabbed"), "'\tTabbed");
    assert.equal(toCSVField("\rReturn"), '"\'\rReturn"');
    assert.equal(toCSVField('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.equal(toCSVField("Corner Market"), "Corner Market");
  });

  it("leaves numeric amount cells untouched, including negatives", () => {
    assert.equal(toCSVNumberField("-12.34"), "-12.34");
    assert.equal(toCSVField("-12.34", { numeric: true }), "-12.34");
    assert.equal(toCSVNumberField("123.45"), "123.45");
  });

  it("exports neutralize descriptions/sources but not amounts", () => {
    const tx = exportTransactionsCSV([{ date: "2026-12-01", user: "alex", category: "Food", subcategory: "", description: "=1+1", amount: -12.34, recurring: false }]);
    assert.equal(tx.split("\n")[1], "2026-12-01,alex,Food,,'=1+1,-12.34,no");
    const legacy = transactionsToCSV([{ date: "2026-12-01", user: "@alex", category: "Food", subcategory: "", description: "+evil", amount: -5, recurring: false }]);
    assert.equal(legacy.split("\n")[1], "2026-12-01,Food,,'+evil,-5.00,No,'@alex");
    const inc = exportIncomeCSV([{ date: "2026-12-01", user: "alex", source: "-Bonus", amount: -3 }]);
    assert.equal(inc.split("\n")[1], "2026-12-01,alex,'-Bonus,-3.00");
    const bud = exportBudgetsCSV([{ user: "=x", category: "Food", amount: -1 }], []);
    assert.equal(bud.split("\n")[1], "'=x,Food,-1.00,");
    const err = buildErrorReportCSV([{ rowNum: 3, collection: "transactions", error: "=bad", raw: { a: 1 } }]);
    assert.match(err.split("\n")[1], /^3,transactions,'=bad,/);
  });
});

describe("P2 #2 strict person color validation", () => {
  it("accepts only #RRGGBB", () => {
    assert.equal(isValidPersonColor("#36a2eb"), true);
    assert.equal(isValidPersonColor("#ABCDEF"), true);
    assert.equal(isValidPersonColor("url(https://evil.example/x)"), false);
    assert.equal(isValidPersonColor("#fff"), false);
    assert.equal(isValidPersonColor("red"), false);
    assert.equal(isValidPersonColor("#36a2eb;background:url(x)"), false);
    assert.equal(safePersonColor("url(https://evil.example/x)"), "#36a2eb");
    assert.equal(safePersonColor("#e44d7b"), "#e44d7b");
  });

  it("sanitizes invalid colors on import and notes it", () => {
    const plan = planFor({ people: [{ key: "jordan", label: "Jordan", color: "url(https://evil.example/x)" }] });
    const row = plan.rows.find(r => r.collection === "people");
    assert.equal(row.normalized.color, "#36a2eb");
    assert.match(row.notes.join(" "), /invalid color/);
  });

  it("app.js never injects raw person colors into style attributes", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("../pb_public/js/app.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /background:\$\{esc\(p\.color/);
  });
});

describe("P2 #3 theme prototype-lookup guard", () => {
  const themes = { warmind: { name: "Warmind" }, chatterwhite: { name: "Chatterwhite" } };
  it("rejects prototype keys", () => {
    for (const k of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      assert.equal(hasShader(themes, k), false, k);
    }
    assert.equal(hasShader(themes, "warmind"), true);
  });

  it("?theme=__proto__ and stored constructor fall back to WARMIND", () => {
    const origWindow = globalThis.window;
    const origStorage = globalThis.localStorage;
    try {
      globalThis.window = { location: { search: "?theme=__proto__" } };
      globalThis.localStorage = { getItem: () => null };
      assert.equal(resolveInitialShader(themes), DEFAULT_SHADER);
      globalThis.window = { location: { search: "" } };
      globalThis.localStorage = { getItem: () => "constructor" };
      assert.equal(resolveInitialShader(themes), DEFAULT_SHADER);
      globalThis.localStorage = { getItem: () => "chatterwhite" };
      assert.equal(resolveInitialShader(themes), "chatterwhite");
    } finally {
      globalThis.window = origWindow;
      globalThis.localStorage = origStorage;
    }
  });
});

describe("P2 #4 import size / row caps and amount upper bound", () => {
  it("rejects files over 10 MB", () => {
    assert.equal(checkImportFileSize(1024), null);
    assert.match(checkImportFileSize(MAX_IMPORT_BYTES + 1), /too large/);
  });

  it("rejects imports over the row cap", () => {
    const lines = ["date,person,category,subcategory,description,amount,recurring"];
    for (let i = 0; i <= MAX_IMPORT_ROWS; i++) lines.push("2026-12-01,alex,Food,Groceries,x,1.00,no");
    const plan = validateImport({ filename: "big.csv", text: lines.join("\n"), existingData: SEED });
    assert.equal(plan.ok, false);
    assert.match(plan.error, /row limit/);
  });

  it("flags oversized amounts as errors", () => {
    assert.equal(parseAmountToCents("99999999999999999999").ok, false);
    assert.equal(parseAmountToCents(1e21).ok, false);
    assert.equal(parseAmountToCents(MAX_AMOUNT).ok, true);
    assert.equal(parseAmountToCents(MAX_AMOUNT + 0.01).ok, false);
    const plan = validateImport({
      filename: "t.csv",
      text: "date,person,category,subcategory,description,amount,recurring\n2026-12-01,alex,Food,Groceries,Huge,99999999999999999999,no",
      existingData: SEED
    });
    assert.equal(plan.rows[0].status, "error");
    assert.match(plan.rows[0].reasons.join(" "), /too large/);
  });
});

describe("P2 #5 encodeURIComponent on API paths + CSP", () => {
  it("encodes collection names and record ids in request URLs", async () => {
    const urls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ items: [], totalPages: 1 }), text: async () => "" };
    };
    try {
      const api = createPocketBaseApi("");
      await api.list("trans actions");
      await api.getOne("transactions", "a/b?c");
      await api.create("transactions", {});
      await api.update("transactions", "x#y", {});
      await api.remove("transactions", "../people");
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.ok(urls[0].includes("/api/collections/trans%20actions/records?"), urls[0]);
    assert.ok(urls[1].endsWith("/api/collections/transactions/records/a%2Fb%3Fc"), urls[1]);
    assert.ok(urls[2].endsWith("/api/collections/transactions/records"), urls[2]);
    assert.ok(urls[3].endsWith("/api/collections/transactions/records/x%23y"), urls[3]);
    assert.ok(urls[4].endsWith("/api/collections/transactions/records/..%2Fpeople"), urls[4]);
  });

  it("index.html ships a strict self-only CSP and no inline event handlers", async () => {
    const fs = await import("node:fs");
    const html = fs.readFileSync(new URL("../pb_public/index.html", import.meta.url), "utf8");
    assert.match(html, /http-equiv="Content-Security-Policy"/);
    assert.match(html, /default-src 'self'/);
    assert.match(html, /script-src 'self'/);
    assert.match(html, /object-src 'none'/);
    assert.doesNotMatch(html, /\son[a-z]+="/i);
  });
});
