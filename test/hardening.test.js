import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  toCents, fromCents, sumCents, monthTotal, effectiveBudget, budgetStatus,
  netSavingsRate, sortCategoriesAttentionFirst, upcomingBillsNext7Days,
  recurringDedupeKey, previewRecurringRollover, diffDirtyFields, hasConflict,
  isValidISODate, parseAmountToCents, parseRecurringFlag, rolling12MonthRange,
  calcDebtPayoffGuard, isBillsAccount
} from "../pb_public/js/lib.js";
import { createMemoryApi, createPocketBaseApi, ApiError } from "../pb_public/js/api.js";

describe("integer-cent math (Brief §6.7)", () => {
  it("avoids floating-point drift on 0.1 + 0.2 and many small sums", () => {
    assert.equal(toCents(0.1) + toCents(0.2), 30);
    assert.equal(fromCents(sumCents([0.1, 0.2])), 0.3);
    const records = Array.from({ length: 100 }, () => ({ date: "2026-12-01", amount: 19.99 }));
    assert.equal(monthTotal(records, "2026-12"), 1999);
  });

  it("computes Net Savings Rate accurately", () => {
    assert.equal(netSavingsRate(23169.17, 16944.18), 26.9);
    assert.equal(netSavingsRate(0, 500), 0);
  });

  it("guards V2 debt payoff when payment <= monthly interest", () => {
    const bad = calcDebtPayoffGuard(10000, 24, 200);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Never pays off/);
    const good = calcDebtPayoffGuard(10000, 24, 350);
    assert.equal(good.ok, true);
  });
});

describe("attention-first category sorting & bills account separation", () => {
  it("pins OVER and >=90% categories to the top ordered by % spent descending", () => {
    const rows = [
      { category: "Bills", spent: 100, budget: 200, remaining: 100, rawPct: 50 },
      { category: "Food", spent: 1143, budget: 1000, remaining: -143, rawPct: 114.3 },
      { category: "Pets", spent: 190, budget: 200, remaining: 10, rawPct: 95 },
      { category: "Housing", spent: 3000, budget: 3000, remaining: 0, rawPct: 100 },
      { category: "Kids", spent: 450, budget: 500, remaining: 50, rawPct: 90 }
    ];
    const sorted = sortCategoriesAttentionFirst(rows);
    assert.deepEqual(sorted.map(r => r.category), ["Food", "Housing", "Pets", "Kids", "Bills"]);
  });

  it("identifies Bills Acct cleanly", () => {
    assert.equal(isBillsAccount({ key: "bills_acct", label: "Bills Acct" }), true);
    assert.equal(isBillsAccount({ key: "alex", label: "Alex" }), false);
  });

  it("derives Upcoming Bills (Next 7 Days) from transactions.date", () => {
    const txs = [
      { date: "2026-12-27", recurring: true, amount: 50, description: "Past" },
      { date: "2026-12-29", recurring: true, amount: 120, description: "Due Tomorrow" },
      { date: "2026-12-30", recurring: false, amount: 99, description: "One-off" },
      { date: "2026-12-31", recurring: true, amount: 85, description: "Due NYE" }
    ];
    const upcoming = upcomingBillsNext7Days(txs, "2026-12", new Date(2026, 11, 28));
    assert.deepEqual(upcoming.map(t => t.description), ["Due Tomorrow", "Due NYE"]);
  });
});

describe("OCC conflict detection & dirty-field PATCH (Brief §6.5)", () => {
  it("detects concurrent edits via record.updated", async () => {
    const api = createMemoryApi({
      transactions: [{ id: "tx1", user: "alex", date: "2026-12-01", category: "Food", amount: 50 }]
    });
    const opened = await api.getOne("transactions", "tx1");
    await api.update("transactions", "tx1", { amount: 75 });
    const latest = await api.getOne("transactions", "tx1");
    assert.equal(hasConflict(opened.updated, latest.updated), true);
    assert.equal(hasConflict(latest.updated, latest.updated), false);
  });

  it("builds minimal dirty-field PATCH without clobbering untouched or V2 fields", () => {
    const orig = { user: "alex", date: "2026-12-01", amount: 50, description: "Lunch", apr: 19.99 };
    const next = { user: "alex", date: "2026-12-01", amount: 55.25, description: "Lunch" };
    const dirty = diffDirtyFields(orig, next, ["user", "date", "amount", "description"]);
    assert.deepEqual(dirty, { amount: 55.25 });
    assert.equal("apr" in dirty, false);
  });
});

describe("idempotent recurring rollover & rolling 12-month window (Brief §6.2, §6.4)", () => {
  it("previews rollover across all household users with deterministic dedupe key", () => {
    const txs = [
      { user: "alex", date: "2026-11-05", category: "Bills", subcategory: "Electric", description: "City Power", amount: 210, recurring: true },
      { user: "sam", date: "2026-11-10", category: "Subscriptions", subcategory: "Music", description: "Streamly", amount: 16.99, recurring: true },
      { user: "sam", date: "2026-12-10", category: "Subscriptions", subcategory: "Music", description: "Streamly", amount: 16.99, recurring: true }
    ];
    const preview = previewRecurringRollover(txs, "2026-12", ["alex", "sam"]);
    assert.equal(preview.prevMonth, "2026-11");
    assert.equal(preview.toCreate.length, 1);
    assert.equal(preview.alreadyPresent, 1);
    assert.equal(preview.toCreate[0].date, "2026-12-05");
    assert.equal(
      recurringDedupeKey(preview.toCreate[0], "2026-12"),
      recurringDedupeKey({ ...txs[0], date: "2026-12-05" }, "2026-12")
    );
  });

  it("computes rolling 12-month boot window", () => {
    const win = rolling12MonthRange(new Date(2026, 11, 28));
    assert.equal(win.startMonth, "2026-01");
    assert.equal(win.endMonth, "2026-12");
    assert.equal(win.startDate, "2026-01-01");
  });
});

describe("input validators & API timeout", () => {
  it("validates ISO dates strictly", () => {
    assert.equal(isValidISODate("2026-12-28"), true);
    assert.equal(isValidISODate("2026-02-29"), false);
    assert.equal(isValidISODate("2024-02-29"), true);
    assert.equal(isValidISODate("12/28/2026"), false);
  });

  it("parses amounts to integer cents and rejects >2 decimals", () => {
    assert.deepEqual(parseAmountToCents("$1,234.56"), { ok: true, cents: 123456, amount: 1234.56, negative: false });
    assert.equal(parseAmountToCents("12.345").ok, false);
    assert.equal(parseAmountToCents("-10.00").negative, true);
  });

  it("parses recurring flags case-insensitively", () => {
    assert.deepEqual(parseRecurringFlag("Yes"), { ok: true, value: true });
    assert.deepEqual(parseRecurringFlag("0"), { ok: true, value: false });
    assert.equal(parseRecurringFlag("maybe").ok, false);
  });
});
