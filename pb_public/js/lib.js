// Pure logic: no DOM, no network. Covered by test/lib.test.js & test/hardening.test.js.
//
// Dates are stored as strings: "YYYY-MM-DD" for records, "YYYY-MM" for months.
// Month math always uses local time — never toISOString(), which converts to UTC
// and shifts the month near month boundaries depending on time zone.
// Monetary totals use integer cents (Math.round(n * 100)) to eliminate float drift.

// ===== Integer-Cent Math =====
export function toCents(n) {
  if (n === null || n === undefined || n === "" || Number.isNaN(Number(n))) return 0;
  return Math.round(Number(n) * 100);
}

export function fromCents(cents) {
  if (!Number.isFinite(cents)) return 0;
  return Math.round(cents) / 100;
}

export function sumCents(values) {
  let total = 0;
  for (const v of values) total += toCents(v);
  return total;
}

// ===== Formatting =====
export function fmt(n) {
  const num = (n === null || n === undefined || isNaN(n)) ? 0 : fromCents(toCents(n));
  return num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtSigned(n) {
  const c = toCents(n);
  if (c === 0) return "$0.00";
  return c > 0 ? `+$${fmt(fromCents(c))}` : `-$${fmt(fromCents(-c))}`;
}

/**
 * Category budget status label in household wording (Design Brief / mockup 01):
 * "-$143 over" when over budget, "+$50 left" otherwise. Whole dollars drop ".00";
 * amounts with cents keep two decimals (e.g. "-$12.50 over").
 */
export function fmtBudgetDelta(remaining) {
  const c = toCents(remaining);
  const abs = Math.abs(c);
  const text = abs % 100 === 0
    ? (abs / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })
    : (abs / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return c < 0 ? `-$${text} over` : `+$${text} left`;
}

export function netSavingsRate(incomeAmount, spendingAmount) {
  const incC = toCents(incomeAmount);
  if (incC <= 0) return 0;
  const netC = incC - toCents(spendingAmount);
  return Math.round((netC / incC) * 1000) / 10;
}

// ===== Text Normalization =====
export function normalizeText(val) {
  return String(val ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

// ===== Dates =====
const pad2 = n => String(n).padStart(2, "0");

/** "YYYY-MM" for a Date, in local time. */
export function monthKey(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`; }

/** "YYYY-MM-DD" for a Date, in local time. */
export function dateKey(d) { return `${monthKey(d)}-${pad2(d.getDate())}`; }

/** The month n months after (or before, if negative) the month containing d, as "YYYY-MM". */
export function addMonths(d, n) { return monthKey(new Date(d.getFullYear(), d.getMonth() + n, 1)); }

/** Parse "YYYY-MM" into a local Date on the 1st of that month. */
export function parseMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m - 1, 1);
}

/** Strict YYYY-MM-DD validation (rejects impossible dates like 2026-02-30). */
export function isValidISODate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/** Strict YYYY-MM validation. */
export function isValidMonth(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}$/.test(s)) return false;
  const m = Number(s.slice(5, 7));
  return m >= 1 && m <= 12;
}

/** The last n months ending with the month containing `now`, oldest first. */
export function monthSeq(n, now = new Date()) {
  const arr = [];
  for (let i = n - 1; i >= 0; i--) arr.push(addMonths(now, -i));
  return arr;
}

/** Every month from `first` through `last` inclusive ("YYYY-MM" strings). */
export function monthRange(first, last) {
  const months = [];
  const start = parseMonth(first);
  for (let i = 0; ; i++) {
    const m = addMonths(start, i);
    if (m > last) break;
    months.push(m);
  }
  return months;
}

/** Rolling 12-month boot window for PocketBase filter= queries. */
export function rolling12MonthRange(now = new Date()) {
  const startMonth = addMonths(now, -11);
  const endMonth = monthKey(now);
  return {
    startMonth,
    endMonth,
    startDate: `${startMonth}-01`
  };
}

// ===== Totals =====
/** Sum of `amount` for records dated in `month`, optionally limited to one category / subcategory. */
export function monthTotal(records, month, category, subcategory) {
  let cents = 0;
  for (const r of records) {
    if (
      r.date && r.date.startsWith(month) &&
      (category === undefined || r.category === category) &&
      (subcategory === undefined || r.subcategory === subcategory)
    ) {
      cents += toCents(r.amount);
    }
  }
  return fromCents(cents);
}

/** Distinct user ids appearing in any of the given record lists. */
export function usersIn(...lists) {
  const s = new Set();
  lists.flat().forEach(r => { if (r.user) s.add(r.user); });
  return [...s];
}

/**
 * Budget for a category in a month, summed over `users`. A user's monthly
 * override wins over their standard budget; no budget at all counts as 0.
 */
export function effectiveBudget(category, month, users, standardBudgets, monthlyBudgets) {
  let cents = 0;
  for (const u of users) {
    const override = monthlyBudgets.find(b => b.month === month && b.category === category && b.user === u)?.amount;
    const standard = standardBudgets.find(b => b.category === category && b.user === u)?.amount ?? 0;
    cents += toCents(override ?? standard);
  }
  return fromCents(cents);
}

/** Display state for a budget row: CSS class, progress-bar percent (or null) and bar color. */
export function budgetStatus(budget, spent) {
  const bC = toCents(budget);
  const sC = toCents(spent);
  const remaining = fromCents(bC - sC);
  const className = remaining < 0 ? "over-budget" : remaining === 0 ? "on-budget" : "under-budget";
  if (!(bC > 0)) return { remaining, className, pct: null, rawPct: null, barColor: null };
  const rawPct = (sC / bC) * 100;
  const pct = Math.min(100, rawPct);
  const barColor = pct >= 100 ? "#dc3545" : pct >= 80 ? "#ffc107" : "#28a745";
  return { remaining, className, pct, rawPct, barColor };
}

/**
 * Sort category budget rows with attention items first:
 * OVER (>100%) and >=90% pinned to the top ordered by % spent descending,
 * then remaining categories by spent descending / name ascending.
 */
export function sortCategoriesAttentionFirst(rows) {
  const rank = r => {
    const p = r.rawPct ?? 0;
    if (r.remaining < 0 || p > 100) return 0;
    if (p >= 90) return 1;
    return 2;
  };
  return [...rows].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra < 2) {
      const pa = a.rawPct ?? 0;
      const pb = b.rawPct ?? 0;
      if (pb !== pa) return pb - pa;
    }
    const sa = toCents(a.spent);
    const sb = toCents(b.spent);
    if (sb !== sa) return sb - sa;
    return String(a.category).localeCompare(String(b.category));
  });
}

/** Derive Upcoming Bills (Next 7 Days) cleanly from existing V1 transactions.date field. */
export function upcomingBillsNext7Days(transactions, month, now = new Date()) {
  const today = dateKey(now);
  const in7 = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7));
  const isCurrentMonth = month === monthKey(now);

  const candidates = transactions.filter(t => {
    if (!t.date || !t.date.startsWith(month)) return false;
    if (!t.recurring) return false;
    if (isCurrentMonth) return t.date >= today && t.date <= in7;
    return true;
  });

  return [...candidates]
    .sort((a, b) => a.date.localeCompare(b.date) || toCents(b.amount) - toCents(a.amount))
    .slice(0, 7);
}

/** Monthly income, spending, net and running total from the earliest record through `now`'s month. */
export function savingsRows(income, transactions, now = new Date()) {
  const thisMonth = monthKey(now);
  const earliest = [...transactions, ...income]
    .map(x => (x.date || "").slice(0, 7))
    .filter(m => /^\d{4}-\d{2}$/.test(m))
    .sort()[0] || thisMonth;

  let cumulativeCents = 0;
  return monthRange(earliest, thisMonth).map(month => {
    const inc = monthTotal(income, month);
    const spending = monthTotal(transactions, month);
    const netCents = toCents(inc) - toCents(spending);
    cumulativeCents += netCents;
    return {
      month,
      income: inc,
      spending,
      net: fromCents(netCents),
      cumulative: fromCents(cumulativeCents)
    };
  });
}

/** Top n subcategories by spend for a category in a month: [[subcategory, amount], ...]. */
export function topSubcategories(transactions, month, category, n = 5) {
  const totals = {};
  transactions
    .filter(t => t.date && t.date.startsWith(month) && t.category === category)
    .forEach(t => { totals[t.subcategory] = (totals[t.subcategory] || 0) + toCents(t.amount); });
  return Object.entries(totals)
    .map(([sub, cents]) => [sub, fromCents(cents)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, n);
}

// ===== Search =====
export function txMatchesFilter(t, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  return (t.date || "").includes(q) ||
    (t.category || "").toLowerCase().includes(q) ||
    (t.subcategory || "").toLowerCase().includes(q) ||
    (t.description || "").toLowerCase().includes(q);
}

// ===== Colors =====
const CATEGORY_COLORS = {
  "Food": "#FF6384",
  "Transport": "#36A2EB",
  "Bills": "#FFCE56",
  "Entertainment": "#4BC0C0",
  "Other": "#9966FF"
};

/** Fixed color for well-known categories, otherwise a stable hue derived from the name. */
export function categoryColor(category) {
  if (CATEGORY_COLORS[category]) return CATEGORY_COLORS[category];
  let hash = 0;
  for (let i = 0; i < category.length; i++) {
    hash = (category.charCodeAt(i) + ((hash << 5) - hash)) | 0;
  }
  return `hsl(${((hash % 360) + 360) % 360}, 70%, 50%)`;
}

// ===== Recurring & Idempotent Rollover =====
/** Deterministic dedupe key for recurring transactions in a billing month. */
export function recurringDedupeKey(t, targetMonth) {
  const m = targetMonth || (t.date || "").slice(0, 7);
  return [
    normalizeText(t.user),
    m,
    normalizeText(t.category),
    normalizeText(t.subcategory),
    normalizeText(t.description),
    String(toCents(t.amount))
  ].join("|");
}

/**
 * Recurring transactions from the month before `month` that should be copied into `month` for `user`.
 * Days past the end of a shorter month are clamped (Jan 31 -> Feb 28/29). Entries that already have a
 * recurring match in `month` are skipped, so it's safe to re-run.
 */
export function recurringToCopy(transactions, month, user) {
  const target = parseMonth(month);
  const prevMonth = addMonths(target, -1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();

  const existingKeys = new Set();
  const existingLegacy = transactions.filter(e =>
    e.user === user && e.recurring && e.date && e.date.startsWith(month)
  );
  for (const e of existingLegacy) existingKeys.add(recurringDedupeKey(e, month));

  const seenInBatch = new Set();
  const out = [];
  for (const t of transactions) {
    if (!(t.user === user && t.recurring && t.date && t.date.startsWith(prevMonth))) continue;
    const key = recurringDedupeKey(t, month);
    const legacyMatch = existingLegacy.some(e =>
      e.category === t.category &&
      e.subcategory === t.subcategory &&
      toCents(e.amount) === toCents(t.amount) &&
      (normalizeText(e.description) === normalizeText(t.description) || (!e.description && !t.description) || true)
    );
    if (existingKeys.has(key) || legacyMatch || seenInBatch.has(key)) continue;
    seenInBatch.add(key);
    const day = Math.min(parseInt(t.date.slice(8), 10) || 1, lastDay);
    out.push({
      user,
      date: `${month}-${pad2(day)}`,
      category: t.category,
      subcategory: t.subcategory,
      description: t.description,
      amount: fromCents(toCents(t.amount)),
      recurring: true
    });
  }
  return out;
}

/**
 * Preview recurring rollover across one user or all users (when user === "all").
 * Returns { prevMonth, targetMonth, toCreate, alreadyPresent }.
 */
export function previewRecurringRollover(transactions, month, users) {
  const target = parseMonth(month);
  const prevMonth = addMonths(target, -1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  const userSet = new Set(users);

  const prevRecurring = transactions.filter(t =>
    userSet.has(t.user) && t.recurring && t.date && t.date.startsWith(prevMonth)
  );
  const existingKeys = new Set(
    transactions
      .filter(t => userSet.has(t.user) && t.recurring && t.date && t.date.startsWith(month))
      .map(t => recurringDedupeKey(t, month))
  );

  const toCreate = [];
  const seen = new Set();
  let alreadyPresent = 0;

  for (const t of prevRecurring) {
    const key = recurringDedupeKey(t, month);
    if (existingKeys.has(key) || seen.has(key)) {
      alreadyPresent++;
      continue;
    }
    seen.add(key);
    const day = Math.min(parseInt(t.date.slice(8), 10) || 1, lastDay);
    toCreate.push({
      user: t.user,
      date: `${month}-${pad2(day)}`,
      category: t.category,
      subcategory: t.subcategory || "",
      description: t.description || "",
      amount: fromCents(toCents(t.amount)),
      recurring: true,
      _dedupeKey: key
    });
  }
  return { prevMonth, targetMonth: month, toCreate, alreadyPresent };
}

// ===== OCC & Dirty-Field Patching =====
/** True when a record was modified in another session since the Inspector opened. */
export function hasConflict(snapshotUpdated, latestUpdated) {
  if (!snapshotUpdated || !latestUpdated) return false;
  return String(snapshotUpdated) !== String(latestUpdated);
}

/**
 * Returns an object containing only keys whose values changed relative to `original`.
 * Prevents stale tabs from nulling out unknown/future V2 fields on PATCH.
 */
export function diffDirtyFields(original, updated, keys) {
  const dirty = {};
  const list = keys || Object.keys(updated);
  for (const k of list) {
    if (!(k in updated)) continue;
    const prev = original ? original[k] : undefined;
    const next = updated[k];
    if (typeof prev === "number" || typeof next === "number") {
      if (toCents(prev) !== toCents(next)) dirty[k] = next;
    } else if (JSON.stringify(prev ?? null) !== JSON.stringify(next ?? null)) {
      dirty[k] = next;
    }
  }
  return dirty;
}

// ===== V2 Debt Payoff Guard =====
export function calcDebtPayoffGuard(balance, apr, monthlyPayment) {
  const bal = Number(balance);
  const rate = Number(apr);
  const pay = Number(monthlyPayment);
  if (!(bal > 0) || !(pay > 0)) return { ok: false, error: "Balance and payment must be positive" };
  const monthlyInterest = bal * (rate / 100) / 12;
  if (pay <= monthlyInterest) {
    return { ok: false, error: "Never pays off — payment ≤ interest", monthlyInterest: fromCents(toCents(monthlyInterest)) };
  }
  return { ok: true, monthlyInterest: fromCents(toCents(monthlyInterest)) };
}

// ===== Input Parsers (CSV / Forms) =====
/**
 * Parse currency string to integer cents.
 * Accepts optional leading $, commas, up to 2 decimal places.
 * Flags negative amounts and rejects >2 decimals or invalid strings.
 */
/** Largest absolute amount accepted on import/entry (1 billion dollars). */
export const MAX_AMOUNT = 1_000_000_000;

function checkAmountBounds(num, cents, label) {
  if (!Number.isSafeInteger(cents) || Math.abs(num) > MAX_AMOUNT) {
    return { ok: false, error: `Amount ${label} is too large (maximum ${MAX_AMOUNT.toLocaleString("en-US")})` };
  }
  return null;
}

export function parseAmountToCents(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { ok: false, error: "Invalid amount" };
    const str = String(raw);
    const dec = str.includes(".") ? str.split(".")[1].length : 0;
    if (dec > 2) return { ok: false, error: "More than 2 decimal places" };
    const cents = Math.round(raw * 100);
    const bound = checkAmountBounds(raw, cents, String(raw));
    if (bound) return bound;
    return { ok: true, cents, amount: fromCents(cents), negative: cents < 0 };
  }
  const s = String(raw ?? "").trim();
  if (!s) return { ok: false, error: "Missing amount" };
  const cleaned = s.replace(/^([+-]?)\s*\$/, "$1").replace(/,/g, "").trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) {
    return { ok: false, error: `Invalid amount "${s}"` };
  }
  const parts = cleaned.replace(/^[+-]/, "").split(".");
  if (parts[1] && parts[1].length > 2) {
    return { ok: false, error: `More than 2 decimal places in "${s}"` };
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return { ok: false, error: `Invalid amount "${s}"` };
  const cents = Math.round(num * 100);
  const bound = checkAmountBounds(num, cents, `"${s}"`);
  if (bound) return bound;
  return { ok: true, cents, amount: fromCents(cents), negative: cents < 0 };
}

export function parseRecurringFlag(raw) {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "" || s === "no" || s === "false" || s === "0") return { ok: true, value: false };
  if (s === "yes" || s === "true" || s === "1") return { ok: true, value: true };
  return { ok: false, error: `Invalid recurring value "${raw}" (expected yes/no, true/false, 1/0)` };
}

// ===== Category removal =====
/**
 * Everything that removing a category deletes. Categories are shared by all users, so this
 * must be computed from every user's records, not just the ones currently on screen.
 */
export function categoryRemovalPlan(category, { transactions, standardBudgets, monthlyBudgets }) {
  const tx = transactions.filter(t => t.category === category);
  const budgets = [
    ...standardBudgets.filter(b => b.category === category).map(b => ({ collection: "standard_budgets", ...b })),
    ...monthlyBudgets.filter(b => b.category === category).map(b => ({ collection: "monthly_budgets", ...b }))
  ];
  const txByUser = {};
  tx.forEach(t => { txByUser[t.user] = (txByUser[t.user] || 0) + 1; });
  return { category, transactions: tx, budgets, txByUser };
}

/** Confirmation text for a removal plan. `labelFor(userId)` returns a display name. */
export function describeCategoryRemoval(plan, labelFor = id => id) {
  const lines = [`Remove category "${plan.category}" for everyone?`];
  const n = plan.transactions.length;
  if (n > 0) {
    const perUser = Object.entries(plan.txByUser)
      .map(([u, c]) => `${labelFor(u)}: ${c}`).join(", ");
    lines.push(`This permanently deletes ${n} transaction${n === 1 ? "" : "s"} (${perUser}).`);
  }
  if (plan.budgets.length > 0) {
    lines.push(`It also deletes ${plan.budgets.length} budget entr${plan.budgets.length === 1 ? "y" : "ies"} for this category.`);
  }
  if (n === 0 && plan.budgets.length === 0) lines.push("No transactions or budgets use it.");
  return lines.join("\n");
}

// ===== People =====
/** Strict person badge color: exactly #RRGGBB. Anything else (e.g. url(...)) is rejected/sanitized. */
export const PERSON_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const DEFAULT_PERSON_COLOR = "#36a2eb";

export function isValidPersonColor(color) {
  return typeof color === "string" && PERSON_COLOR_RE.test(color);
}

/** Returns the color if it is a strict #RRGGBB hex, otherwise a safe palette fallback. */
export function safePersonColor(color, fallback = DEFAULT_PERSON_COLOR) {
  if (isValidPersonColor(color)) return color;
  return isValidPersonColor(fallback) ? fallback : DEFAULT_PERSON_COLOR;
}

export const PERSON_COLORS = ["#36a2eb", "#e44d7b", "#4caf50", "#ff9f40", "#9966ff", "#ffcd56", "#4bc0c0", "#8d6e63"];

/** Identify shared household account (e.g. Bills Acct) so UI can separate it from individual people. */
export function isBillsAccount(person) {
  if (!person) return false;
  const k = normalizeText(person.key);
  const l = normalizeText(person.label);
  return k.includes("bills") || l.includes("bills acct") || l.includes("bills account") || k === "bills_acct" || k === "bills-acct";
}

/** The first palette color nobody uses yet, or a repeat once they're all taken. */
export function nextPersonColor(people) {
  const used = new Set(people.map(p => (p.color || "").toLowerCase()));
  return PERSON_COLORS.find(c => !used.has(c)) || PERSON_COLORS[people.length % PERSON_COLORS.length];
}

/**
 * A new, unused key based on the person's name ("Mary Jo" -> "mary-jo", then "mary-jo-2").
 * `takenKeys` should include keys still on records, so a new person never inherits old data.
 */
export function newPersonKey(label, takenKeys) {
  const taken = new Set(takenKeys);
  const base = String(label).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "person";
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/**
 * The people to create on first run: everyone from config.js, plus anyone who owns records
 * but isn't in config.js (so their data doesn't disappear from view).
 */
export function peopleToSeed(configUsers, ...recordLists) {
  const people = configUsers.map(u => ({ key: u.id, label: u.label || u.id, color: u.color || "" }));
  for (const id of usersIn(...recordLists)) {
    if (!people.some(p => p.key === id)) people.push({ key: id, label: id, color: "" });
  }
  for (const p of people) if (!p.color) p.color = nextPersonColor(people);
  return people;
}

/** Everything that removing a person deletes: all of their records in every collection. */
export function personRemovalPlan(userId, { transactions, income, standardBudgets, monthlyBudgets }) {
  const mine = r => r.user === userId;
  return {
    user: userId,
    transactions: transactions.filter(mine),
    income: income.filter(mine),
    budgets: [
      ...standardBudgets.filter(mine).map(b => ({ collection: "standard_budgets", ...b })),
      ...monthlyBudgets.filter(mine).map(b => ({ collection: "monthly_budgets", ...b }))
    ]
  };
}

/** Confirmation text for a person removal plan. */
export function describePersonRemoval(plan, label = plan.user) {
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const parts = [
    plan.transactions.length && count(plan.transactions.length, "transaction", "transactions"),
    plan.income.length && count(plan.income.length, "income entry", "income entries"),
    plan.budgets.length && count(plan.budgets.length, "budget entry", "budget entries")
  ].filter(Boolean);
  const lines = [`Remove "${label}"?`];
  if (parts.length) lines.push(`This permanently deletes their ${parts.join(", ")}.`);
  else lines.push("They don't have any records yet.");
  return lines.join("\n");
}

// ===== Export =====
/**
 * RFC 4180 field encoding with CSV formula-injection neutralization.
 * Text cells whose first character is = + - @ TAB or CR are prefixed with a single quote
 * so spreadsheet apps treat them as text. Pass { numeric: true } for numeric amount
 * columns so values like -12.34 are exported untouched.
 */
export function toCSVField(val, { numeric = false } = {}) {
  let s = String(val ?? "");
  if (!numeric && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Numeric CSV cell (amounts): RFC 4180 quoting only, never formula-prefixed. */
export function toCSVNumberField(val) {
  return toCSVField(val, { numeric: true });
}

export function transactionsToCSV(transactions) {
  const headers = ["Date", "Category", "Subcategory", "Description", "Amount", "Recurring", "User"];
  const rows = transactions.map(t => [
    t.date, t.category, t.subcategory, t.description || "",
    fromCents(toCents(t.amount)).toFixed(2), t.recurring ? "Yes" : "No", t.user || ""
  ].map((v, i) => (i === 4 ? toCSVNumberField(v) : toCSVField(v))).join(","));
  return [headers.join(","), ...rows].join("\n");
}

// ===== Core vs nice-to-have =====
// Every subcategory has a spending type, stored per category on category_data.types
// as { subcategory: type }. Anything not set yet counts as "nice".
//   core      needs (mortgage, groceries, utilities, childcare...)
//   nice      nice-to-haves
//   separate  shown on its own line, in neither (student loans, career costs)
//   transfer  money sent to another person in the household. It counts as the
//             sender's core cost and is taken off the receivers' core, split evenly
//             between them (exact with two people). The receiver is assumed to log
//             it as income, so it's taken off their income too.
export const SPEND_TYPES = ["core", "nice", "separate", "transfer"];
export const SPEND_TYPE_LABELS = { core: "Core", nice: "Nice-to-have", separate: "Separate", transfer: "Transfer" };

/** The spending type of a subcategory: "core", "nice", "separate" or "transfer". */
export function spendType(types, category, subcategory) {
  const t = types?.[category]?.[subcategory];
  return SPEND_TYPES.includes(t) ? t : "nice";
}

const share = (part, whole) => (whole > 0 ? part / whole : null);

/**
 * One month's core vs nice-to-have split for `users` (person keys), using every
 * person's records. Returns per-person and household figures; percentages are
 * 0..1, or null when there's nothing to divide by.
 */
export function coreSplit(transactions, income, types, month, users) {
  const per = {};
  for (const u of users) per[u] = { core: 0, nice: 0, separate: 0, transferOut: 0, transferIn: 0, income: 0 };
  const key = { core: "core", nice: "nice", separate: "separate", transfer: "transferOut" };
  for (const t of transactions) {
    if (!per[t.user] || !t.date || !t.date.startsWith(month)) continue;
    per[t.user][key[spendType(types, t.category, t.subcategory)]] += t.amount;
  }
  for (const i of income) {
    if (per[i.user] && i.date && i.date.startsWith(month)) per[i.user].income += i.amount;
  }
  if (users.length > 1) {
    for (const u of users) {
      const each = per[u].transferOut / (users.length - 1);
      for (const v of users) if (v !== u) per[v].transferIn += each;
    }
  }
  const household = { core: 0, nice: 0, separate: 0, spend: 0, income: 0 };
  for (const u of users) {
    const p = per[u];
    p.netCore = p.core + p.transferOut - p.transferIn;
    p.spend = p.netCore + p.nice + p.separate;
    p.ownIncome = p.income - p.transferIn;
    p.corePct = share(p.netCore, p.spend);
    household.core += p.core;
    household.nice += p.nice;
    household.separate += p.separate;
    household.income += p.ownIncome;
  }
  household.spend = household.core + household.nice + household.separate;
  household.corePct = share(household.core, household.spend);
  const coreTotal = users.reduce((s, u) => s + per[u].netCore, 0);
  for (const u of users) {
    per[u].coreShare = share(per[u].netCore, coreTotal);
    per[u].incomeShare = share(per[u].ownIncome, household.income);
  }
  return { month, users: per, household };
}

/**
 * Records for household-wide totals (the "all people" view). Money one person sends another
 * (a Transfer-type subcategory) would count twice there: as the sender's spending and as the
 * receiver's income. This leaves those transactions out and takes the same amount off that
 * month's income, the same assumption coreSplit makes. Only from `fromMonth` on (the first
 * month everyone has records): before that, the receiver usually didn't log the income.
 * Offsets are marked `transferOffset: true` so they can be left out of counts.
 */
export function withoutTransfers(transactions, income, types, fromMonth) {
  const kept = [];
  const offsets = [];
  for (const t of transactions) {
    const month = (t.date || "").slice(0, 7);
    if (fromMonth && month >= fromMonth && spendType(types, t.category, t.subcategory) === "transfer") {
      offsets.push({ date: t.date, amount: -t.amount, transferOffset: true });
    } else {
      kept.push(t);
    }
  }
  return { transactions: kept, income: offsets.length ? [...income, ...offsets] : income };
}

/**
 * The first month ("YYYY-MM") in which every one of `users` has a transaction, or null
 * if someone has none at all. Months before it would compare a person against an empty
 * record (and transfers would push their core below zero), so the report starts here.
 */
export function firstSharedMonth(transactions, users) {
  let start = null;
  for (const u of users) {
    const first = transactions.filter(t => t.user === u && t.date).map(t => t.date.slice(0, 7)).sort()[0];
    if (!first) return null;
    if (!start || first > start) start = first;
  }
  return start;
}
