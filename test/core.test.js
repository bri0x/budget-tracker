import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spendType, coreSplit, SPEND_TYPES, firstSharedMonth, withoutTransfers, monthTotal } from "../pb_public/js/lib.js";

const TYPES = {
  Housing: { Mortgage: "core", "Mortgage Share": "transfer" },
  Food: { Groceries: "core", "Dining Out": "nice" },
  Loans: { Student: "separate" }
};
const t = (user, date, category, subcategory, amount) => ({ user, date, category, subcategory, amount });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

describe("spendType", () => {
  test("reads the saved type", () => {
    assert.equal(spendType(TYPES, "Housing", "Mortgage"), "core");
    assert.equal(spendType(TYPES, "Loans", "Student"), "separate");
  });
  test("anything unset or unknown counts as nice-to-have", () => {
    assert.equal(spendType(TYPES, "Housing", "Pool"), "nice");
    assert.equal(spendType(TYPES, "Nope", "Nope"), "nice");
    assert.equal(spendType({ A: { B: "bogus" } }, "A", "B"), "nice");
    assert.equal(spendType(undefined, "A", "B"), "nice");
  });
  test("has the four types", () => assert.deepEqual(SPEND_TYPES, ["core", "nice", "separate", "transfer"]));
});

describe("coreSplit", () => {
  // Alex pays the 1600 rent; Sam sends 1000 of it, which Alex logs as income.
  const tx = [
    t("alex", "2026-11-02", "Housing", "Mortgage", 1600),
    t("alex", "2026-11-05", "Food", "Groceries", 400),
    t("alex", "2026-11-06", "Food", "Dining Out", 200),
    t("alex", "2026-11-07", "Loans", "Student", 300),
    t("sam", "2026-11-01", "Housing", "Mortgage Share", 1000),
    t("sam", "2026-11-03", "Food", "Groceries", 200),
    t("sam", "2026-11-04", "Food", "Dining Out", 800),
    t("sam", "2026-10-30", "Food", "Groceries", 999) // other month: ignored
  ];
  const income = [
    { user: "alex", date: "2026-11-15", amount: 5000 },
    { user: "alex", date: "2026-11-01", amount: 1000 }, // Sam's transfer
    { user: "sam", date: "2026-11-15", amount: 5000 }
  ];
  const s = coreSplit(tx, income, TYPES, "2026-11", ["alex", "sam"]);

  test("a transfer counts as the sender's core and comes off the receiver's", () => {
    close(s.users.alex.netCore, 1600 + 400 - 1000);
    close(s.users.sam.netCore, 200 + 1000);
    close(s.users.alex.transferIn, 1000);
    close(s.users.sam.transferOut, 1000);
  });
  test("each person's spending and core % of it", () => {
    close(s.users.alex.spend, 1000 + 200 + 300);
    close(s.users.alex.corePct, 1000 / 1500);
    close(s.users.sam.spend, 1200 + 800);
    close(s.users.sam.corePct, 1200 / 2000);
  });
  test("shares of household core and income", () => {
    close(s.users.alex.coreShare, 1000 / 2200);
    close(s.users.sam.coreShare, 1200 / 2200);
    close(s.users.alex.ownIncome, 5000);
    close(s.users.alex.incomeShare, 0.5);
  });
  test("household totals leave transfers out", () => {
    close(s.household.core, 2200);
    close(s.household.spend, 2200 + 1000 + 300);
    close(s.household.corePct, 2200 / 3500);
    close(s.household.income, 10000);
    close(s.users.alex.netCore + s.users.sam.netCore, s.household.core);
  });
  test("no spending gives null percentages, not NaN", () => {
    const empty = coreSplit([], [], TYPES, "2026-01", ["alex", "sam"]);
    assert.equal(empty.users.alex.corePct, null);
    assert.equal(empty.users.alex.coreShare, null);
    assert.equal(empty.household.corePct, null);
  });
  test("one person: transfers have nowhere to go, so they stay their core", () => {
    const one = coreSplit(tx, income, TYPES, "2026-11", ["sam"]);
    close(one.users.sam.netCore, 1200);
    close(one.users.sam.coreShare, 1);
  });
  test("records for people not asked about are ignored", () => {
    const only = coreSplit([...tx, t("zed", "2026-11-01", "Food", "Groceries", 50)], income, TYPES, "2026-11", ["alex", "sam"]);
    close(only.household.core, 2200);
  });
});

import { generateDemoData, DEMO_CATEGORIES, DEMO_TYPES } from "../pb_public/js/demo-data.js";
describe("demo types", () => {
  test("only name real demo subcategories and real types", () => {
    for (const [cat, subs] of Object.entries(DEMO_TYPES)) {
      for (const [sub, type] of Object.entries(subs)) {
        assert.ok(DEMO_CATEGORIES[cat]?.includes(sub), `${cat}/${sub}`);
        assert.ok(SPEND_TYPES.includes(type), type);
      }
    }
  });
  test("demo month has both core and nice-to-have spending", () => {
    const now = new Date(2026, 9, 24, 12, 0);
    const d = generateDemoData(now);
    const types = Object.fromEntries(d.category_data.map(c => [c.name, c.types]));
    const s = coreSplit(d.transactions, d.income, types, "2026-09", ["alex", "sam"]);
    assert.ok(s.household.core > 0 && s.household.nice > 0);
  });
});

describe("firstSharedMonth", () => {
  const rows = [
    t("alex", "2025-09-03", "Food", "Groceries", 1),
    t("sam", "2026-06-01", "Food", "Groceries", 1),
    t("sam", "2026-07-01", "Food", "Groceries", 1)
  ];
  test("is the latest of everyone's first month", () => {
    assert.equal(firstSharedMonth(rows, ["alex", "sam"]), "2026-06");
    assert.equal(firstSharedMonth(rows, ["alex"]), "2025-09");
  });
  test("is null when someone has no records", () => {
    assert.equal(firstSharedMonth(rows, ["alex", "zed"]), null);
    assert.equal(firstSharedMonth([], ["alex"]), null);
  });
});

describe("withoutTransfers (household totals)", () => {
  const tx = [
    { user: "sam", date: "2026-05-03", category: "Housing", subcategory: "Mortgage Share", amount: 1000 },
    { user: "sam", date: "2026-06-03", category: "Housing", subcategory: "Mortgage Share", amount: 1000 },
    { user: "alex", date: "2026-06-02", category: "Housing", subcategory: "Mortgage", amount: 1600 },
    { user: "sam", date: "2026-06-09", category: "Food", subcategory: "Dining Out", amount: 40 }
  ];
  const inc = [
    { user: "alex", date: "2026-06-01", source: "Salary", amount: 5000 },
    { user: "alex", date: "2026-06-03", source: "Sam", amount: 1000 },
    { user: "sam", date: "2026-06-01", source: "Salary", amount: 5200 }
  ];
  const v = withoutTransfers(tx, inc, TYPES, "2026-06");

  test("drops the transfer from spending and income, leaving the net unchanged", () => {
    assert.equal(monthTotal(v.transactions, "2026-06"), 1640);
    assert.equal(monthTotal(v.income, "2026-06"), 10200);
    const before = monthTotal(inc, "2026-06") - monthTotal(tx, "2026-06");
    assert.equal(monthTotal(v.income, "2026-06") - monthTotal(v.transactions, "2026-06"), before);
  });

  test("leaves months before fromMonth alone", () => {
    assert.equal(monthTotal(v.transactions, "2026-05"), 1000);
    assert.equal(monthTotal(v.income, "2026-05"), 0);
  });

  test("marks offsets and does nothing without a start month", () => {
    assert.ok(v.income.filter(i => i.transferOffset).every(i => i.amount < 0));
    const none = withoutTransfers(tx, inc, TYPES, null);
    assert.equal(none.transactions.length, tx.length);
    assert.equal(none.income, inc);
  });
});
