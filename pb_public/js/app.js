// Hearth — Main SPA Controller (Zero-build ES Module)
// Compatible with PocketBase 0.39.4 v1.1.0 schema (6 collections, zero backend changes).

import { createPocketBaseApi, createMemoryApi, ApiError } from "./api.js?v=2.1.0";
import { generateDemoData } from "./demo-data.js?v=2.1.0";
import {
  fmt, fmtSigned, fmtBudgetDelta, toCents, fromCents, netSavingsRate,
  monthKey, dateKey, addMonths, parseMonth, monthSeq,
  rolling12MonthRange, monthTotal, effectiveBudget, budgetStatus,
  sortCategoriesAttentionFirst, upcomingBillsNext7Days, savingsRows,
  topSubcategories, txMatchesFilter, categoryColor,
  previewRecurringRollover, recurringDedupeKey,
  hasConflict, diffDirtyFields,
  isBillsAccount, nextPersonColor, newPersonKey, peopleToSeed, safePersonColor,
  personRemovalPlan, describePersonRemoval,
  categoryRemovalPlan, describeCategoryRemoval,
  SPEND_TYPES, SPEND_TYPE_LABELS, spendType, coreSplit, firstSharedMonth, withoutTransfers
} from "./lib.js?v=2.1.0";
import {
  APP_VERSION, ALL_COLLECTIONS,
  buildBackupV1, filterByDateScope,
  exportTransactionsCSV, exportIncomeCSV, exportBudgetsCSV,
  validateImport, executeImport, buildErrorReportCSV,
  checkImportFileSize, MAX_IMPORT_BYTES,
  canUnlockReplaceAfterBackup, importResultFailed
} from "./import-export.js?v=2.1.0";
import {
  loadShaders, applyShader, resolveInitialShader, DEFAULT_SHADER
} from "./theme.js?v=2.1.0";

const CONFIG = window.BUDGET_CONFIG || {};
const URL_PARAMS = new URLSearchParams(window.location.search);
const IS_DEMO = URL_PARAMS.has("demo") && URL_PARAMS.get("demo") !== "0";

const api = IS_DEMO
  ? createMemoryApi(generateDemoData())
  : createPocketBaseApi(CONFIG.pbUrl || "");

const state = {
  tab: "overview",
  month: monthKey(new Date()),
  scope: "all", // "all" or person.key
  offline: false,
  lastSyncAt: null,
  fullHistoryLoaded: false,
  bootWindow: rolling12MonthRange(new Date()),
  dismissedRolloverMonth: null,
  shaders: {},
  activeShader: DEFAULT_SHADER,

  // Data collections (always full household in memory for instant scope switching)
  people: [],
  category_data: [],
  income: [],
  transactions: [],
  standard_budgets: [],
  monthly_budgets: [],

  // Ledger controls
  ledgerSearch: "",
  ledgerType: "all", // "all" | "recurring" | "oneoff"
  ledgerCategory: "all",
  ledgerSort: "date_desc", // date_desc | date_asc | amt_desc | amt_asc
  ledgerPageSize: 25, // 25 | 50 | 0 (ALL)
  ledgerPage: 1,

  // Reports controls
  reportCategory: "",
  coreRange: 6, // months in the Core vs Nice-to-have report

  // Inspector state
  inspector: null, // { kind: "transaction"|"income"|"budget", mode: "create"|"edit", record, snapshotUpdated, dirty, conflict, deleteArmedUntil, deleteTimer }
  stickyDefaults: {
    user: "",
    date: dateKey(new Date()),
    category: ""
  },

  // Settings Export/Import state
  exportDateScope: "current_month", // current_month | full_year | all_time
  importState: {
    filename: "",
    text: "",
    plan: null,
    mode: "merge", // merge | replace
    confirmText: "",
    safetyBackupDownloaded: false,
    confirmIntraFileDuplicates: false,
    mappings: { people: {}, categories: {}, skipRows: [] },
    busy: false,
    progress: "",
    result: null
  },

  // Delete 2-step arming for settings rows
  armedDeleteKey: null,
  armedDeleteTimer: null,

  // Active Chart.js instances
  charts: [],
  lastHiddenAt: null
};

// ===== DOM Helpers =====
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let toastTimer = null;
function showToast(msg, kind = "") {
  const el = $("#toastEl");
  el.textContent = msg;
  el.className = `toast ${kind}`.trim();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
}

function triggerDownload(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return true;
}

function personByKey(key) {
  return state.people.find(p => p.key === key) || { key, label: key || "Unknown", color: "#9BA3B8" };
}

function activeUsers() {
  if (state.scope === "all") return state.people.map(p => p.key);
  return [state.scope];
}

function scopedRecords(records) {
  if (state.scope === "all") return records;
  return records.filter(r => r.user === state.scope);
}

// Records for totals. In the all-people view, money moved between people is left out of
// both spending and income so it isn't counted twice (see withoutTransfers in lib.js).
function totalsRecords() {
  const txs = scopedRecords(state.transactions);
  const incs = scopedRecords(state.income);
  if (state.scope !== "all" || state.people.length < 2) return { txs, incs };
  const from = firstSharedMonth(state.transactions, state.people.map(p => p.key));
  const v = withoutTransfers(txs, incs, coreTypes(), from);
  return { txs: v.transactions, incs: v.income };
}

function defaultPersonKey() {
  if (state.scope !== "all") return state.scope;
  if (state.stickyDefaults.user && state.people.some(p => p.key === state.stickyDefaults.user)) {
    return state.stickyDefaults.user;
  }
  const nonBills = state.people.find(p => !isBillsAccount(p));
  return nonBills?.key || state.people[0]?.key || "";
}

function formatSyncTime(d) {
  if (!d) return "NEVER";
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function setOffline(isOffline, errMsg = "") {
  state.offline = isOffline;
  const banner = $("#offlineBanner");
  const text = $("#offlineBannerText");
  if (isOffline) {
    text.textContent = `OFFLINE · LAST SYNC ${formatSyncTime(state.lastSyncAt)} · READ-ONLY${errMsg ? ` (${errMsg})` : ""}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
  $("#addPrimaryBtn").disabled = isOffline;
  $("#mobileFabBtn").disabled = isOffline;
}

function handleApiError(err, context = "Operation failed") {
  if (err instanceof ApiError) {
    if (err.isAuthError) {
      openAuthGateModal(context);
      return;
    }
    if (err.isNetworkError || err.isTimeout) {
      setOffline(true, err.isTimeout ? "Timeout" : "Unreachable");
      showToast(`${context}: PocketBase unreachable (Read-Only)`, "bad");
      return;
    }
  }
  showToast(`${context}: ${err?.message || err}`, "bad");
}

// ===== Data Loading (Rolling 12-Month Boot + Lazy Full History) =====
async function loadData({ fullHistory = state.fullHistoryLoaded } = {}) {
  state.bootWindow = rolling12MonthRange(new Date());
  const txFilter = fullHistory ? {} : { filter: `date >= "${state.bootWindow.startDate}"` };
  const mbFilter = fullHistory ? {} : { filter: `month >= "${state.bootWindow.startMonth}"` };

  try {
    const [people, category_data, standard_budgets, income, transactions, monthly_budgets] = await Promise.all([
      api.list("people"),
      api.list("category_data"),
      api.list("standard_budgets"),
      api.list("income", txFilter),
      api.list("transactions", txFilter),
      api.list("monthly_budgets", mbFilter)
    ]);

    // First-run people seed if empty
    if (people.length === 0 && !IS_DEMO) {
      const seed = peopleToSeed(
        CONFIG.users || [{ id: "user1", label: "User 1" }, { id: "user2", label: "User 2" }],
        transactions, income, standard_budgets, monthly_budgets
      );
      for (const p of seed) {
        const created = await api.create("people", p);
        people.push(created);
      }
    }

    state.people = people;
    state.category_data = category_data.sort((a, b) => a.name.localeCompare(b.name));
    state.standard_budgets = standard_budgets;
    state.income = income;
    state.transactions = transactions;
    state.monthly_budgets = monthly_budgets;
    state.fullHistoryLoaded = fullHistory;
    state.lastSyncAt = new Date();

    if (state.scope !== "all" && !state.people.some(p => p.key === state.scope)) {
      state.scope = "all";
    }
    if (!state.reportCategory && state.category_data.length > 0) {
      state.reportCategory = state.category_data[0].name;
    }

    setOffline(false);
    renderAll();
    return { ok: true };
  } catch (err) {
    handleApiError(err, "Sync failed");
    renderAll();
    return { ok: false, error: err };
  }
}

/** Loads the full history if needed. Returns { ok } — ok is true only if full history is actually loaded. */
async function ensureFullHistory() {
  if (state.fullHistoryLoaded) return { ok: true };
  const res = await loadData({ fullHistory: true });
  if (!res?.ok || !state.fullHistoryLoaded) return { ok: false, error: res?.error };
  return { ok: true };
}

// ===== Shaders =====
async function initShaders() {
  try {
    state.shaders = await loadShaders("./vendor/themes.json?v=2.1.0");
  } catch {
    state.shaders = {
      warmind: {
        name: "Warmind", group: "Foundry", sub: "Obsidian & Seraph amber",
        ground: "#08090C", plate: "#12141B", plate2: "#1B1E28", line: "#2B2F3D", line2: "#484E64",
        ink: "#F4EDE6", muted: "#9BA3B8", accent: "#FF7A2F", accent2: "#FFA06B",
        secondary: "#5CE1E6", gold: "#F5C76B", alert: "#E04F5F", alert2: "#FF8E99"
      }
    };
  }
  const initial = resolveInitialShader(state.shaders);
  selectShader(initial, false);
  renderShaderMenu();
}

function selectShader(key, rerenderCharts = true) {
  state.activeShader = applyShader(key, state.shaders);
  const t = state.shaders[state.activeShader];
  $("#shaderBtnLabel").textContent = (t?.name || state.activeShader).toUpperCase();
  renderShaderMenu();
  if (rerenderCharts) renderMain();
}

function renderShaderMenu() {
  const menu = $("#shaderMenu");
  const groups = new Map();
  for (const [key, t] of Object.entries(state.shaders)) {
    const g = t.group || "Shaders";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([key, t]);
  }
  let html = "";
  for (const [groupName, items] of groups.entries()) {
    html += `<div class="shader-group-title">${esc(groupName)}</div>`;
    for (const [key, t] of items) {
      const active = key === state.activeShader ? "active" : "";
      html += `
        <button class="shader-opt ${active}" data-shader="${esc(key)}" role="option" aria-selected="${key === state.activeShader}">
          <span class="swatch-d" style="background:linear-gradient(90deg,${esc(t.accent)} 50%,${esc(t.secondary)} 50%);"></span>
          <span>
            ${esc(t.name.toUpperCase())}
            <small>${esc(t.sub || "")}</small>
          </span>
        </button>
      `;
    }
  }
  menu.innerHTML = html;
}

// ===== Scope Bar & Rollover Banner =====
function renderScopeBar() {
  const individuals = state.people.filter(p => !isBillsAccount(p));
  const accounts = state.people.filter(p => isBillsAccount(p));

  const pills = [
    `<span class="scope-label">SCOPE</span>`,
    `<button class="chip ${state.scope === "all" ? "active" : ""}" data-scope="all">ALL HOUSEHOLD (${state.people.length})</button>`
  ];
  for (const p of individuals) {
    pills.push(`
      <button class="chip ${state.scope === p.key ? "active" : ""}" data-scope="${esc(p.key)}">
        <span class="pip" style="background:${safePersonColor(p.color)};"></span>
        ${esc(p.label.toUpperCase())}
      </button>
    `);
  }
  if (accounts.length > 0) {
    // Divider + Bills Acct are one flex group so the divider never wraps alone at a row end.
    const acctHtml = accounts.map(p => `
        <button class="chip ${state.scope === p.key ? "active" : ""}" data-scope="${esc(p.key)}">
          <span class="pip" style="background:${safePersonColor(p.color)};"></span>
          ${esc(p.label.toUpperCase())}
        </button>
      `).join("");
    pills.push(`<span class="scope-account-group"><span class="scope-divider" aria-hidden="true"></span>${acctHtml}</span>`);
  }
  $("#scopePills").innerHTML = pills.join("");

  // Partial-scope notice when an individual person is selected & Bills Acct exists
  const selectedPerson = state.people.find(p => p.key === state.scope);
  const showNotice = state.scope !== "all" && accounts.length > 0 && selectedPerson && !isBillsAccount(selectedPerson);
  $("#scopeNotice").classList.toggle("hidden", !showNotice);

  // Recurring rollover check for active month
  const rollover = previewRecurringRollover(state.transactions, state.month, activeUsers());
  const monthLabel = parseMonth(state.month).toLocaleString("en-US", { month: "short" });
  const syncPill = $("#syncPill");
  const rolloverBanner = $("#rolloverBanner");

  if (rollover.toCreate.length === 0 && rollover.alreadyPresent > 0) {
    syncPill.textContent = `${monthLabel} recurring synced ✓`;
    syncPill.classList.remove("hidden");
    rolloverBanner.classList.add("hidden");
  } else if (rollover.toCreate.length > 0) {
    syncPill.classList.add("hidden");
    if (state.dismissedRolloverMonth !== state.month && !state.offline) {
      $("#rolloverBannerText").textContent = `${rollover.toCreate.length} recurring bill${rollover.toCreate.length === 1 ? "" : "s"} from ${rollover.prevMonth} ready to copy into ${state.month}`;
      rolloverBanner.classList.remove("hidden");
    } else {
      rolloverBanner.classList.add("hidden");
    }
  } else {
    syncPill.classList.add("hidden");
    rolloverBanner.classList.add("hidden");
  }

  // Primary CTA label matches tab context
  const addBtn = $("#addPrimaryBtn");
  if (state.tab === "income") addBtn.textContent = "+ ADD INCOME";
  else if (state.tab === "budgets") addBtn.textContent = "+ SET BUDGET";
  else addBtn.textContent = "+ ADD TRANSACTION";
}

function renderNav() {
  $$("#desktopNav .nav-item").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.tab === state.tab);
  });
  $$("#mobileNav .mnav-btn").forEach(btn => {
    const isMore = btn.dataset.tab === "settings" && (state.tab === "settings" || state.tab === "income" || state.tab === "reports");
    btn.classList.toggle("active", btn.dataset.tab === state.tab || isMore);
  });
  $("#monthPicker").value = state.month;
  $("#demoBanner").classList.toggle("hidden", !IS_DEMO);
  $("#brandSub").textContent = IS_DEMO
    ? "DEMO HOUSEHOLD · IN-MEMORY"
    : `HOUSEHOLD FINANCES · ${state.people.length} MEMBERS`;
}

function destroyCharts() {
  for (const ch of state.charts) {
    try { ch.destroy(); } catch { /* ignore */ }
  }
  state.charts = [];
}

function renderAll() {
  renderNav();
  renderScopeBar();
  renderMain();
}

function renderMain() {
  destroyCharts();
  const main = $("#appMain");
  if (state.tab === "overview") renderOverview(main);
  else if (state.tab === "ledger") renderLedger(main);
  else if (state.tab === "income") renderIncome(main);
  else if (state.tab === "budgets") renderBudgets(main);
  else if (state.tab === "reports") renderReports(main);
  else if (state.tab === "settings") renderSettings(main);
}

// ===== Helper: 16-Segment Meter HTML =====
function renderSegmentedMeter(pct, isOver) {
  const filled = pct === null ? 0 : Math.min(16, Math.round((pct / 100) * 16));
  const cls = isOver || (pct !== null && pct >= 100) ? "on-bad" : (pct !== null && pct >= 90 ? "on-warn" : "on-ok");
  let html = '<div class="seg-meter" aria-hidden="true">';
  for (let i = 0; i < 16; i++) {
    html += `<span class="seg ${i < filled ? cls : ""}"></span>`;
  }
  html += "</div>";
  return html;
}

// ===== TAB 1: OVERVIEW =====
function renderOverview(container) {
  const users = activeUsers();
  const { txs, incs } = totalsRecords();
  const monthTxs = txs.filter(t => t.date && t.date.startsWith(state.month));

  const monthlyIncome = monthTotal(incs, state.month);
  const monthlySpending = monthTotal(txs, state.month);
  const leftOver = fromCents(toCents(monthlyIncome) - toCents(monthlySpending));
  const savingsPct = netSavingsRate(monthlyIncome, monthlySpending);

  const recCount = monthTxs.filter(t => t.recurring).length;
  const oneOffCount = monthTxs.length - recCount;

  // All categories with attention-first pinning (OVER & >=90% pinned top)
  const catNames = new Set(state.category_data.map(c => c.name));
  monthTxs.forEach(t => { if (t.category) catNames.add(t.category); });

  const catRows = sortCategoriesAttentionFirst(
    [...catNames].map(category => {
      const budget = effectiveBudget(category, state.month, users, state.standard_budgets, state.monthly_budgets);
      const spent = monthTotal(txs, state.month, category);
      const st = budgetStatus(budget, spent);
      return { category, budget, spent, ...st };
    })
  );

  const overRows = catRows.filter(r => r.remaining < 0);
  const watchRows = catRows.filter(r => r.remaining >= 0 && r.rawPct !== null && r.rawPct >= 90);
  const upcoming = upcomingBillsNext7Days(txs, state.month, new Date());

  // Watch strip for mobile (shows top over-budget or watch category)
  const alertCat = overRows[0] || watchRows[0];
  const watchStripHtml = alertCat
    ? `<div class="watch-strip has-alerts" data-jump-cat="${esc(alertCat.category)}">
         <span>! ${esc(alertCat.category)} · ${alertCat.remaining < 0 ? fmtBudgetDelta(alertCat.remaining) : `${Math.round(alertCat.rawPct)}% used`}</span>
         <span>VIEW &rsaquo;</span>
       </div>`
    : "";

  const catListHtml = catRows.map(r => {
    const isOver = r.remaining < 0;
    const isWarn = !isOver && r.rawPct !== null && r.rawPct >= 90;
    const rowCls = !(r.budget > 0) ? "status-none" : isOver ? "status-bad" : isWarn ? "status-warn" : "";
    const tagCls = !(r.budget > 0) ? "" : isOver ? "bad" : isWarn ? "warn" : "ok";
    const tagText = !(r.budget > 0)
      ? (r.spent > 0 ? "NO BUDGET" : "—")
      : isOver
        ? fmtBudgetDelta(r.remaining)
        : fmtBudgetDelta(r.remaining);

    return `
      <div class="cat-row ${rowCls}" data-jump-cat="${esc(r.category)}" title="Filter Ledger to ${esc(r.category)}">
        <div class="cat-name">
          <span class="pip" style="background:${esc(categoryColor(r.category))};"></span>
          ${esc(r.category)}
        </div>
        ${renderSegmentedMeter(r.pct, isOver)}
        <div class="cat-amounts"><strong>$${fmt(r.spent)}</strong> / $${fmt(r.budget)}</div>
        <span class="tag ${tagCls}">${tagText}</span>
      </div>
    `;
  }).join("");

  const upcomingHtml = upcoming.length
    ? upcoming.map(t => `
        <div class="bill-row" data-edit-tx="${esc(t.id)}">
          <div class="bill-meta">
            <div class="bill-title">${esc(t.description || t.subcategory || t.category)}</div>
            <div class="bill-sub">${esc(t.date)} · ${esc(t.category)} · ${esc(personByKey(t.user).label)}</div>
          </div>
          <div class="bill-amt">$${fmt(t.amount)}</div>
        </div>
      `).join("")
    : `<div class="muted mono" style="padding:12px 4px;">No recurring bills scheduled in the next 7 days for ${esc(state.month)}.</div>`;

  container.innerHTML = `
    ${watchStripHtml}
    <section class="kpi-grid">
      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="kpi-label">Monthly Income</div>
          <div class="kpi-val ok">$${fmt(monthlyIncome)}</div>
          <div class="kpi-sub">${incs.filter(i => !i.transferOffset && i.date && i.date.startsWith(state.month)).length} deposits in ${esc(state.month)}</div>
        </div>
      </div>

      <div class="plate hot">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="kpi-label">Monthly Spending</div>
          <div class="kpi-val">$${fmt(monthlySpending)}</div>
          <div class="kpi-sub">${recCount} recurring + ${oneOffCount} one-off</div>
        </div>
      </div>

      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="kpi-label">Left Over</div>
          <div class="kpi-val ${leftOver >= 0 ? "ok" : "bad"}">${fmtSigned(leftOver)}</div>
          <div class="kpi-sub">${leftOver >= 0 ? "Surplus after expenses" : "Deficit this month"}</div>
        </div>
      </div>

      <div class="plate" style="cursor:pointer;" id="kpiSavingsCard">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="kpi-label">Net Savings Rate</div>
          <div class="kpi-val ${savingsPct >= 20 ? "ok" : savingsPct >= 0 ? "warn" : "bad"}">${savingsPct.toFixed(1)}%</div>
          <div class="kpi-sub">${fmtSigned(leftOver)} net · Savings Tracker &rarr;</div>
        </div>
      </div>
    </section>

    <section class="overview-grid">
      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph">
            <h2>Category Budgets</h2>
            <span class="tag ${overRows.length ? "bad" : "ok"}">${catRows.length} CATEGORIES${overRows.length ? ` · ${overRows.length} OVER` : ""}</span>
          </div>
          <div class="cat-list">${catListHtml || '<div class="muted mono">No categories yet.</div>'}</div>
        </div>
      </div>

      <div class="overview-right">
        <div class="plate">
          <span class="corner-pip"></span>
          <div class="plate-in">
            <div class="ph cy-head">
              <h2>6-Month Cashflow</h2>
              <span class="tag">INCOME VS SPENDING</span>
            </div>
            <div class="chart-wrap"><canvas id="overviewCashflowChart"></canvas></div>
          </div>
        </div>

        <div class="plate">
          <span class="corner-pip"></span>
          <div class="plate-in">
            <div class="ph">
              <h2>Upcoming Bills (Next 7 Days)</h2>
              <span class="tag">${upcoming.length} SCHEDULED</span>
            </div>
            <div class="bill-list">${upcomingHtml}</div>
          </div>
        </div>
      </div>
    </section>
  `;

  renderCashflowChart("overviewCashflowChart", incs, txs);
}

function getCssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function renderCashflowChart(canvasId, incs, txs) {
  const canvas = document.getElementById(canvasId);
  if (!canvas || !window.Chart) return;
  const months = monthSeq(6, parseMonth(state.month));
  const incData = months.map(m => monthTotal(incs, m));
  const spendData = months.map(m => monthTotal(txs, m));
  const netData = months.map((_, i) => fromCents(toCents(incData[i]) - toCents(spendData[i])));

  const ink = getCssVar("--ink");
  const muted = getCssVar("--muted");
  const line = getCssVar("--line");
  const ok = getCssVar("--ok");
  const accent = getCssVar("--accent");
  const secondary = getCssVar("--secondary");
  const bad = getCssVar("--bad");
  const spendColor = accent.toLowerCase() === ok.toLowerCase() ? bad : accent;

  const ch = new window.Chart(canvas.getContext("2d"), {
    type: "bar",
    data: {
      labels: months,
      datasets: [
        { label: "Income", data: incData, backgroundColor: ok, borderRadius: 0 },
        { label: "Spending", data: spendData, backgroundColor: spendColor, borderRadius: 0 },
        { label: "Net", data: netData, type: "line", borderColor: secondary, backgroundColor: secondary, tension: 0.25, pointRadius: 3 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: ink, font: { family: "IBM Plex Mono", size: 11 } } }
      },
      scales: {
        x: { ticks: { color: muted, font: { family: "IBM Plex Mono", size: 11 } }, grid: { color: line } },
        y: { ticks: { color: muted, font: { family: "IBM Plex Mono", size: 11 }, callback: v => `$${Number(v).toLocaleString()}` }, grid: { color: line } }
      }
    }
  });
  state.charts.push(ch);
}

// ===== TAB 2: LEDGER =====
function renderLedger(container) {
  const allMonthTxs = scopedRecords(state.transactions)
    .filter(t => t.date && t.date.startsWith(state.month));

  const recCount = allMonthTxs.filter(t => t.recurring).length;
  const oneOffCount = allMonthTxs.length - recCount;

  let filtered = allMonthTxs.filter(t => {
    if (state.ledgerType === "recurring" && !t.recurring) return false;
    if (state.ledgerType === "oneoff" && t.recurring) return false;
    if (state.ledgerCategory !== "all" && t.category !== state.ledgerCategory) return false;
    return txMatchesFilter(t, state.ledgerSearch);
  });

  filtered.sort((a, b) => {
    if (state.ledgerSort === "date_asc") return (a.date || "").localeCompare(b.date || "");
    if (state.ledgerSort === "amt_desc") return toCents(b.amount) - toCents(a.amount);
    if (state.ledgerSort === "amt_asc") return toCents(a.amount) - toCents(b.amount);
    return (b.date || "").localeCompare(a.date || "") || toCents(b.amount) - toCents(a.amount);
  });

  const total = filtered.length;
  const pageSize = state.ledgerPageSize === 0 ? Math.max(1, total) : state.ledgerPageSize;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (state.ledgerPage > totalPages) state.ledgerPage = totalPages;
  const startIdx = (state.ledgerPage - 1) * pageSize;
  const pageRows = state.ledgerPageSize === 0 ? filtered : filtered.slice(startIdx, startIdx + pageSize);

  const catOptions = [
    `<option value="all" ${state.ledgerCategory === "all" ? "selected" : ""}>CAT: ALL</option>`,
    ...state.category_data.map(c => `<option value="${esc(c.name)}" ${state.ledgerCategory === c.name ? "selected" : ""}>${esc(c.name)}</option>`)
  ].join("");

  const rowsHtml = pageRows.length
    ? pageRows.map(t => {
        const p = personByKey(t.user);
        return `
          <tr data-edit-tx="${esc(t.id)}">
            <td class="mono">${esc(t.date)}</td>
            <td><span class="pip" style="display:inline-block;background:${safePersonColor(p.color)};margin-right:6px;"></span>${esc(p.label)}</td>
            <td>${esc(t.category)}${t.subcategory ? ` <span class="muted">/ ${esc(t.subcategory)}</span>` : ""}</td>
            <td>${esc(t.description || "—")}</td>
            <td><span class="tag ${t.recurring ? "ok" : ""}">${t.recurring ? "RECURRING" : "ONE-OFF"}</span></td>
            <td class="num">$${fmt(t.amount)}</td>
          </tr>
        `;
      }).join("")
    : `<tr><td colspan="6" class="muted mono" style="text-align:center;padding:24px;">No transactions match the current filter in ${esc(state.month)}.</td></tr>`;

  const shownFrom = total === 0 ? 0 : startIdx + 1;
  const shownTo = total === 0 ? 0 : Math.min(total, startIdx + pageRows.length);

  container.innerHTML = `
    <div class="plate">
      <span class="corner-pip"></span>
      <div class="plate-in">
        <div class="ph">
          <h2>Transaction Ledger · ${esc(state.month)}</h2>
          <span class="tag">TOTAL $${fmt(monthTotal(filtered, state.month))}</span>
        </div>

        <div class="toolbar">
          <input class="input search-input" id="ledgerSearchInput" type="search" placeholder="Search date, category, subcategory, description…" value="${esc(state.ledgerSearch)}" />
          <button class="chip ${state.ledgerType === "all" ? "active" : ""}" data-ledger-type="all">ALL (${allMonthTxs.length})</button>
          <button class="chip ${state.ledgerType === "recurring" ? "active" : ""}" data-ledger-type="recurring">RECURRING (${recCount})</button>
          <button class="chip ${state.ledgerType === "oneoff" ? "active" : ""}" data-ledger-type="oneoff">ONE-OFF (${oneOffCount})</button>
          <select class="input" id="ledgerCatSelect">${catOptions}</select>
          <select class="input" id="ledgerSortSelect">
            <option value="date_desc" ${state.ledgerSort === "date_desc" ? "selected" : ""}>SORT: DATE ↓</option>
            <option value="date_asc" ${state.ledgerSort === "date_asc" ? "selected" : ""}>SORT: DATE ↑</option>
            <option value="amt_desc" ${state.ledgerSort === "amt_desc" ? "selected" : ""}>SORT: AMT ↓</option>
            <option value="amt_asc" ${state.ledgerSort === "amt_asc" ? "selected" : ""}>SORT: AMT ↑</option>
          </select>
        </div>

        <div class="table-wrap">
          <table class="hud-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Person / Account</th>
                <th>Category</th>
                <th>Description</th>
                <th>Type</th>
                <th class="num">Amount</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>

        <div class="pager">
          <span>SHOWING ${shownFrom}–${shownTo} OF ${total} · PAGE ${state.ledgerPage} OF ${totalPages}</span>
          <div class="pager-controls">
            <button class="chip ${state.ledgerPageSize === 25 ? "active" : ""}" data-page-size="25">25</button>
            <button class="chip ${state.ledgerPageSize === 50 ? "active" : ""}" data-page-size="50">50</button>
            <button class="chip ${state.ledgerPageSize === 0 ? "active" : ""}" data-page-size="0">ALL</button>
            <button class="btn sm" id="ledgerPrevBtn" ${state.ledgerPage <= 1 ? "disabled" : ""}>&lsaquo; PREV</button>
            <button class="btn sm" id="ledgerNextBtn" ${state.ledgerPage >= totalPages ? "disabled" : ""}>NEXT &rsaquo;</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

// ===== TAB 3: INCOME =====
function renderIncome(container) {
  const rows = scopedRecords(state.income)
    .filter(r => r.date && r.date.startsWith(state.month))
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || toCents(b.amount) - toCents(a.amount));
  const total = monthTotal(rows, state.month);

  const htmlRows = rows.length
    ? rows.map(r => {
        const p = personByKey(r.user);
        return `
          <tr data-edit-income="${esc(r.id)}">
            <td class="mono">${esc(r.date)}</td>
            <td><span class="pip" style="display:inline-block;background:${safePersonColor(p.color)};margin-right:6px;"></span>${esc(p.label)}</td>
            <td>${esc(r.source)}</td>
            <td class="num ok">$${fmt(r.amount)}</td>
          </tr>
        `;
      }).join("")
    : `<tr><td colspan="4" class="muted mono" style="text-align:center;padding:24px;">No income entries for ${esc(state.month)}.</td></tr>`;

  container.innerHTML = `
    <div class="plate">
      <span class="corner-pip"></span>
      <div class="plate-in">
        <div class="ph">
          <h2>Monthly Income · ${esc(state.month)}</h2>
          <span class="tag ok">TOTAL $${fmt(total)}</span>
        </div>
        <div class="table-wrap">
          <table class="hud-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Person / Account</th>
                <th>Source</th>
                <th class="num">Amount</th>
              </tr>
            </thead>
            <tbody>${htmlRows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

// ===== TAB 4: BUDGETS =====
function renderBudgets(container) {
  const users = activeUsers();
  const { txs } = totalsRecords();

  const rows = sortCategoriesAttentionFirst(
    state.category_data.map(cat => {
      const std = users.reduce((c, u) => c + toCents(state.standard_budgets.find(b => b.user === u && b.category === cat.name)?.amount ?? 0), 0);
      const ovrRecs = users.map(u => state.monthly_budgets.find(b => b.user === u && b.month === state.month && b.category === cat.name)).filter(Boolean);
      const eff = effectiveBudget(cat.name, state.month, users, state.standard_budgets, state.monthly_budgets);
      const spent = monthTotal(txs, state.month, cat.name);
      const st = budgetStatus(eff, spent);
      return {
        category: cat.name,
        standard: fromCents(std),
        hasOverride: ovrRecs.length > 0,
        budget: eff,
        spent,
        ...st
      };
    })
  );

  const totalBudget = fromCents(rows.reduce((c, r) => c + toCents(r.budget), 0));
  const totalSpent = fromCents(rows.reduce((c, r) => c + toCents(r.spent), 0));

  const bodyHtml = rows.map(r => {
    const isOver = r.remaining < 0;
    const isWarn = !isOver && r.rawPct !== null && r.rawPct >= 90;
    const tagCls = !(r.budget > 0) ? "" : isOver ? "bad" : isWarn ? "warn" : "ok";
    return `
      <tr data-edit-budget="${esc(r.category)}">
        <td><span class="pip" style="display:inline-block;background:${esc(categoryColor(r.category))};margin-right:7px;"></span>${esc(r.category)}</td>
        <td class="num">$${fmt(r.standard)}</td>
        <td>${r.hasOverride ? '<span class="tag warn">OVERRIDE</span>' : '<span class="muted mono">Standard</span>'}</td>
        <td class="num"><strong>$${fmt(r.budget)}</strong></td>
        <td class="num">$${fmt(r.spent)}</td>
        <td style="min-width:130px;">${renderSegmentedMeter(r.pct, isOver)}</td>
        <td class="num"><span class="tag ${tagCls}">${fmtSigned(r.remaining)}</span></td>
      </tr>
    `;
  }).join("");

  container.innerHTML = `
    <div class="plate">
      <span class="corner-pip"></span>
      <div class="plate-in">
        <div class="ph">
          <h2>Category Budgets · ${esc(state.month)}</h2>
          <span class="tag">BUDGET $${fmt(totalBudget)} · SPENT $${fmt(totalSpent)}</span>
        </div>
        <div class="table-wrap">
          <table class="hud-table">
            <thead>
              <tr>
                <th>Category</th>
                <th class="num">Standard</th>
                <th>Mode</th>
                <th class="num">Effective</th>
                <th class="num">Spent</th>
                <th>Meter</th>
                <th class="num">Remaining</th>
              </tr>
            </thead>
            <tbody>${bodyHtml}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

// ===== TAB 5: REPORTS =====
function renderReports(container) {
  const users = activeUsers();
  const { txs, incs } = totalsRecords();
  const savings = savingsRows(incs, txs, parseMonth(state.month));
  const selectedCat = state.reportCategory || state.category_data[0]?.name || "";
  const topSubs = selectedCat ? topSubcategories(txs, state.month, selectedCat, 8) : [];

  const catSelectOpts = state.category_data
    .map(c => `<option value="${esc(c.name)}" ${c.name === selectedCat ? "selected" : ""}>${esc(c.name)}</option>`)
    .join("");

  const savingsHtml = [...savings].reverse().map(r => `
    <tr>
      <td class="mono">${esc(r.month)}</td>
      <td class="num ok">$${fmt(r.income)}</td>
      <td class="num">$${fmt(r.spending)}</td>
      <td class="num ${r.net >= 0 ? "ok" : "bad"}">${fmtSigned(r.net)}</td>
      <td class="num ${r.cumulative >= 0 ? "ok" : "bad"}">${fmtSigned(r.cumulative)}</td>
    </tr>
  `).join("");

  const subsHtml = topSubs.length
    ? topSubs.map(([sub, amt]) => `
        <tr>
          <td>${esc(sub || "(Uncategorized)")}</td>
          <td class="num">$${fmt(amt)}</td>
        </tr>
      `).join("")
    : `<tr><td colspan="2" class="muted mono" style="padding:14px;">No spending in ${esc(selectedCat)} for ${esc(state.month)}.</td></tr>`;

  container.innerHTML = `
    <section class="reports-grid" style="margin-bottom:16px;">
      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph"><h2>Budget vs. Spent (${esc(state.month)})</h2></div>
          <div class="chart-wrap tall"><canvas id="repBudgetVsSpent"></canvas></div>
        </div>
      </div>

      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph cy-head"><h2>Category Breakdown (${esc(state.month)})</h2></div>
          <div class="chart-wrap tall"><canvas id="repCategoryDoughnut"></canvas></div>
        </div>
      </div>

      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph"><h2>6-Month Cashflow Trend</h2></div>
          <div class="chart-wrap"><canvas id="repTrendChart"></canvas></div>
        </div>
      </div>

      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph cy-head">
            <h2>Subcategory Drill-Down</h2>
            <select class="input" id="reportCatSelect">${catSelectOpts}</select>
          </div>
          <div class="table-wrap">
            <table class="hud-table">
              <thead><tr><th>Subcategory</th><th class="num">Spent</th></tr></thead>
              <tbody>${subsHtml}</tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    ${renderCorePlate()}

    <div class="plate">
      <span class="corner-pip"></span>
      <div class="plate-in">
        <div class="ph">
          <h2>Savings Tracker (Cumulative)</h2>
          <span class="tag">${savings.length} MONTHS</span>
        </div>
        <div class="table-wrap">
          <table class="hud-table">
            <thead>
              <tr>
                <th>Month</th>
                <th class="num">Income</th>
                <th class="num">Spending</th>
                <th class="num">Net</th>
                <th class="num">Cumulative</th>
              </tr>
            </thead>
            <tbody>${savingsHtml}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  if (!window.Chart) return;
  const ink = getCssVar("--ink");
  const muted = getCssVar("--muted");
  const line = getCssVar("--line");
  const accent = getCssVar("--accent");
  const secondary = getCssVar("--secondary");

  const cats = state.category_data.map(c => c.name);
  const budgets = cats.map(c => effectiveBudget(c, state.month, users, state.standard_budgets, state.monthly_budgets));
  const spents = cats.map(c => monthTotal(txs, state.month, c));

  state.charts.push(new window.Chart($("#repBudgetVsSpent").getContext("2d"), {
    type: "bar",
    data: {
      labels: cats,
      datasets: [
        { label: "Budget", data: budgets, backgroundColor: secondary },
        { label: "Spent", data: spents, backgroundColor: accent }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { labels: { color: ink, font: { family: "IBM Plex Mono", size: 11 } } } },
      scales: {
        x: { ticks: { color: muted, font: { family: "IBM Plex Mono", size: 10 } }, grid: { color: line } },
        y: { ticks: { color: muted, font: { family: "IBM Plex Mono", size: 11 } }, grid: { color: line } }
      }
    }
  }));

  const nonZero = cats.map((c, i) => ({ c, v: spents[i] })).filter(x => x.v > 0);
  state.charts.push(new window.Chart($("#repCategoryDoughnut").getContext("2d"), {
    type: "doughnut",
    data: {
      labels: nonZero.map(x => x.c),
      datasets: [{ data: nonZero.map(x => x.v), backgroundColor: nonZero.map(x => categoryColor(x.c)), borderColor: getCssVar("--plate"), borderWidth: 2 }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: "right", labels: { color: ink, font: { family: "IBM Plex Mono", size: 11 } } } }
    }
  }));

  renderCashflowChart("repTrendChart", incs, txs);
  renderCoreCharts();
}

// ===== Core vs Nice-to-have (always the whole household, whatever the scope) =====
// Each subcategory's type lives on category_data.types. See coreSplit() in lib.js.
function coreTypes() {
  return Object.fromEntries(state.category_data.map(c => [
    c.name, (c.types && typeof c.types === "object" && !Array.isArray(c.types)) ? c.types : {}
  ]));
}
function coreReportData() {
  const people = state.people.map(p => ({ key: p.key, label: p.label, color: safePersonColor(p.color) }));
  const keys = people.map(p => p.key);
  // Skip months before everyone has records: they'd compare someone against nothing.
  const start = firstSharedMonth(state.transactions, keys);
  let months = monthSeq(state.coreRange, parseMonth(state.month)).filter(m => !start || m >= start);
  if (!months.length) months = [state.month];
  const types = coreTypes();
  const splits = months.map(m => coreSplit(state.transactions, state.income, types, m, keys));
  return { people, months, splits };
}
const pctText = v => (v === null || v === undefined) ? "—" : `${Math.round(v * 100)}%`;
const toPct = v => (v === null || v === undefined) ? null : Math.round(v * 1000) / 10;

function renderCorePlate() {
  const { people, splits } = coreReportData();
  const now = splits[splits.length - 1];
  const typed = state.category_data.some(c => c.types && Object.keys(c.types).length);
  const rangeOpts = [3, 6, 12].map(n => `<option value="${n}" ${n === state.coreRange ? "selected" : ""}>LAST ${n} MONTHS</option>`).join("");
  const row = (label, p, isHousehold = false) => `
    <tr>
      <td>${esc(label)}</td>
      <td class="num ok">$${fmt(isHousehold ? p.income : p.ownIncome)}</td>
      <td class="num">$${fmt(isHousehold ? p.core : p.netCore)}</td>
      <td class="num">$${fmt(p.nice)}</td>
      <td class="num">$${fmt(p.separate)}</td>
      <td class="num">${pctText(p.corePct)}</td>
      <td class="num">${isHousehold ? "100%" : pctText(p.coreShare)}</td>
      <td class="num">${isHousehold ? "100%" : pctText(p.incomeShare)}</td>
    </tr>`;
  return `
    <div class="plate" style="margin-bottom:16px;">
      <span class="corner-pip"></span>
      <div class="plate-in">
        <div class="ph cy-head">
          <h2>Core vs Nice-to-have</h2>
          <select class="input" id="coreRangeSelect" aria-label="Core vs nice-to-have time range">${rangeOpts}</select>
        </div>
        <div class="muted" style="font-size:12px;margin-bottom:10px;">
          Whole household, whatever scope is selected. Set each subcategory's type in Settings &rarr; Manage Categories.
          A transfer (money one person sends another) counts as the sender's core cost and comes off the receiver's.
          Starts no earlier than the first month everyone has records.
          ${typed ? "" : `<strong>No types set yet, so everything counts as nice-to-have.</strong>`}
        </div>
        <div class="reports-grid" style="margin-bottom:12px;">
          <div><h3 class="mono" style="font-size:12px;">Core and nice-to-have by person</h3><div class="chart-wrap"><canvas id="repCoreNice"></canvas></div></div>
          <div><h3 class="mono" style="font-size:12px;">Core as % of spending</h3><div class="chart-wrap"><canvas id="repCorePct"></canvas></div></div>
          <div><h3 class="mono" style="font-size:12px;">Share of household core costs</h3><div class="chart-wrap"><canvas id="repCoreShare"></canvas></div></div>
        </div>
        <div class="table-wrap">
          <table class="hud-table">
            <thead><tr>
              <th>${esc(state.month)}</th><th class="num">Income</th><th class="num">Core</th><th class="num">Nice-to-have</th>
              <th class="num">Separate</th><th class="num">Core % of spending</th><th class="num">Share of core</th><th class="num">Share of income</th>
            </tr></thead>
            <tbody>
              ${people.map(p => row(p.label, now.users[p.key])).join("")}
              ${row("Household", now.household, true)}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;
}

function renderCoreCharts() {
  if (!window.Chart || !document.getElementById("repCoreNice")) return;
  const { people, months, splits } = coreReportData();
  const ink = getCssVar("--ink");
  const muted = getCssVar("--muted");
  const line = getCssVar("--line");
  const font = { family: "IBM Plex Mono", size: 11 };
  const legend = { labels: { color: ink, font } };
  const xAxis = { ticks: { color: muted, font }, grid: { color: line } };
  const pctAxis = { min: 0, max: 100, ticks: { color: muted, font, callback: v => `${v}%` }, grid: { color: line } };
  const fade = c => /^#[0-9a-f]{6}$/i.test(c) ? `${c}66` : c;

  state.charts.push(new window.Chart($("#repCoreNice").getContext("2d"), {
    type: "bar",
    data: {
      labels: months,
      datasets: people.flatMap(p => [
        { label: `${p.label}: core`, data: splits.map(s => s.users[p.key].netCore), backgroundColor: p.color, stack: p.key },
        { label: `${p.label}: nice-to-have`, data: splits.map(s => s.users[p.key].nice), backgroundColor: fade(p.color), stack: p.key }
      ])
    },
    options: {
      responsive: true, maintainAspectRatio: false, plugins: { legend },
      scales: { x: { ...xAxis, stacked: true }, y: { stacked: true, ticks: { color: muted, font, callback: v => `$${Number(v).toLocaleString()}` }, grid: { color: line } } }
    }
  }));

  state.charts.push(new window.Chart($("#repCorePct").getContext("2d"), {
    type: "line",
    data: {
      labels: months,
      datasets: [
        ...people.map(p => ({ label: p.label, data: splits.map(s => toPct(s.users[p.key].corePct)), borderColor: p.color, backgroundColor: p.color, spanGaps: true })),
        { label: "Household", data: splits.map(s => toPct(s.household.corePct)), borderColor: muted, backgroundColor: muted, borderDash: [6, 4], spanGaps: true }
      ]
    },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend }, scales: { x: xAxis, y: pctAxis } }
  }));

  state.charts.push(new window.Chart($("#repCoreShare").getContext("2d"), {
    type: "line",
    data: {
      labels: months,
      datasets: people.flatMap(p => [
        { label: `${p.label}: share of core`, data: splits.map(s => toPct(s.users[p.key].coreShare)), borderColor: p.color, backgroundColor: p.color, spanGaps: true },
        { label: `${p.label}: share of income`, data: splits.map(s => toPct(s.users[p.key].incomeShare)), borderColor: p.color, backgroundColor: p.color, borderDash: [6, 4], spanGaps: true }
      ])
    },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend }, scales: { x: xAxis, y: pctAxis } }
  }));
}

// ===== TAB 6: SETTINGS (Export Center, Safe Importer, People, Categories) =====
function renderSettings(container) {
  const imp = state.importState;
  const plan = imp.plan;

  const warningsHtml = plan?.warnings?.length
    ? plan.warnings.map(w => `<div class="scope-notice" style="margin-top:6px;">${esc(w)}</div>`).join("")
    : "";

  let previewHtml = "";
  if (plan) {
    if (!plan.ok) {
      previewHtml = `<div class="conflict-box" style="margin-top:10px;">${esc(plan.error)}</div>`;
    } else {
      const c = plan.counts;
      const previewRows = plan.rows.slice(0, 40).map(r => {
        const badgeCls = r.status === "ready" ? "ok" : r.status === "error" ? "bad" : r.status === "possible_duplicate" ? "warn" : "";
        let actionHtml = "";
        if (r.status === "error") {
          const skipBtn = `<button class="btn sm" data-imp-skip="${r.rowNum}">SKIP</button>`;
          if (r.needsMapping?.field === "category") {
            const opts = state.category_data.map(cat => `<option value="${esc(cat.name)}">${esc(cat.name)}</option>`).join("");
            actionHtml = `
              <select class="input" style="height:28px;font-size:11.5px;" data-imp-map-cat="${esc(r.needsMapping.value)}">
                <option value="">Map category…</option>${opts}
              </select> ${skipBtn}
            `;
          } else if (r.needsMapping?.field === "person") {
            const opts = state.people.map(p => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join("");
            actionHtml = `
              <select class="input" style="height:28px;font-size:11.5px;" data-imp-map-person="${esc(r.needsMapping.value)}">
                <option value="">Map person…</option>${opts}
              </select> ${skipBtn}
            `;
          } else {
            actionHtml = skipBtn;
          }
        }
        const detail = [...r.reasons, ...r.notes].join(" · ") || (r.normalized?.description || r.normalized?.source || r.normalized?.category || r.normalized?.label || r.normalized?.name || "OK");
        return `
          <tr>
            <td class="mono">#${r.rowNum}</td>
            <td class="mono">${esc(r.collection)}</td>
            <td><span class="tag ${badgeCls}">${esc(r.status.toUpperCase())}</span></td>
            <td>${esc(detail)}</td>
            <td style="white-space:nowrap;">${actionHtml}</td>
          </tr>
        `;
      }).join("");

      const canCommit = !imp.busy && !state.offline && plan.unresolvedErrors === 0 && c.ready > 0 &&
        (imp.mode === "merge" || (imp.mode === "replace" && !plan.isLegacy && imp.confirmText === "REPLACE" && imp.safetyBackupDownloaded));

      previewHtml = `
        ${warningsHtml}
        <div class="summary-badges">
          <span class="tag">FILE: ${esc(imp.filename)}</span>
          <span class="tag ok">READY: ${c.ready}</span>
          <span class="tag">DUPLICATES: ${c.duplicate}</span>
          ${c.possibleDuplicate ? `<span class="tag warn">POSSIBLE DUPS: ${c.possibleDuplicate}</span>` : ""}
          <span class="tag ${c.error ? "bad" : "ok"}">ERRORS: ${c.error}</span>
          ${c.skippedByUser ? `<span class="tag">SKIPPED: ${c.skippedByUser}</span>` : ""}
        </div>

        ${c.possibleDuplicate > 0 ? `
          <label class="checkbox-row" style="margin-bottom:8px;">
            <input type="checkbox" id="impConfirmIntraDup" ${imp.confirmIntraFileDuplicates ? "checked" : ""} />
            <span>Import ${c.possibleDuplicate} repeated identical row(s) found inside this file</span>
          </label>
        ` : ""}

        <div class="table-wrap" style="max-height:240px;overflow-y:auto;">
          <table class="hud-table">
            <thead><tr><th>Row</th><th>Collection</th><th>Status</th><th>Details</th><th>Action</th></tr></thead>
            <tbody>${previewRows}</tbody>
          </table>
        </div>
        ${plan.rows.length > 40 ? `<div class="muted mono" style="margin-top:6px;">Showing first 40 of ${plan.rows.length} rows.</div>` : ""}

        <div class="mode-box">
          <label class="mode-opt ${imp.mode === "merge" ? "active" : ""}">
            <input type="radio" name="impMode" value="merge" ${imp.mode === "merge" ? "checked" : ""} />
            <div>
              <strong>Merge &amp; Skip Duplicates</strong> (Recommended)
              <div class="muted" style="font-size:12px;">Creates new records only; never updates or deletes existing records.</div>
            </div>
          </label>
          <label class="mode-opt danger-opt ${imp.mode === "replace" ? "active" : ""}" style="${plan.isLegacy ? "opacity:0.45;" : ""}">
            <input type="radio" name="impMode" value="replace" ${imp.mode === "replace" ? "checked" : ""} ${plan.isLegacy ? "disabled" : ""} />
            <div>
              <strong class="bad">Replace All Data (Destructive)</strong>
              <div class="muted" style="font-size:12px;">${plan.isLegacy ? "Disabled for legacy v1.1.0 files." : `Deletes and recreates ONLY collections present in file: ${plan.collectionsPresent.join(", ")}.`}</div>
            </div>
          </label>
        </div>

        ${imp.mode === "replace" && !plan.isLegacy ? `
          <div class="replace-guard">
            <div class="bad mono" style="font-size:12px;">MANDATORY PRE-REPLACE SAFETY GATE</div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <button class="btn sm" id="impSafetyBackupBtn">${imp.safetyBackupDownloaded ? "✓ SAFETY BACKUP DOWNLOADED" : "1. DOWNLOAD SAFETY BACKUP (.JSON)"}</button>
              <input class="input mono" id="impConfirmReplaceInput" placeholder="2. Type REPLACE to unlock" value="${esc(imp.confirmText)}" style="width:220px;" />
            </div>
          </div>
        ` : ""}

        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;flex-wrap:wrap;">
          <span class="mono muted">${esc(imp.progress)}</span>
          <div style="display:flex;gap:8px;">
            <button class="btn sm" id="impClearBtn">CLEAR</button>
            <button class="btn ${imp.mode === "replace" ? "danger" : "primary"}" id="impCommitBtn" ${canCommit ? "" : "disabled"}>
              ${imp.busy ? "IMPORTING…" : `IMPORT ${c.ready} VALID ROW${c.ready === 1 ? "" : "S"}`}
            </button>
          </div>
        </div>
      `;
    }
  }

  const impFailed = importResultFailed(imp.result);
  const impResultHtml = imp.result
    ? (impFailed
      ? `<div class="conflict-box" id="importFailureBanner" role="alert" style="margin-top:10px;">
           <div>${imp.result.mode === "replace" ? "REPLACE ALL FAILED" : "IMPORT FAILED"}${imp.result.rolledBack ? " · ROLLED BACK" : ""}${imp.result.partial ? " · PARTIAL" : ""}</div>
           <div>${esc(imp.result.message || "The import did not complete.")}</div>
           <div>${imp.result.created.length} written · ${imp.result.skipped.length} skipped · ${imp.result.failed.length} failed</div>
           ${imp.result.failed.length ? '<div><button class="btn sm danger" id="impDownloadErrCsvBtn">DOWNLOAD ERROR CSV</button></div>' : ""}
         </div>`
      : `<div class="export-row" style="margin-top:10px;border-left:3px solid var(--ok);">
         <div class="mono" style="font-size:12px;">
           IMPORT COMPLETE: <strong>${imp.result.created.length}</strong> created · <strong>${imp.result.skipped.length}</strong> skipped · <strong>${imp.result.failed.length}</strong> failed
         </div>
       </div>`)
    : "";

  // Manage People rows with cascade counts
  const peopleRowsHtml = state.people.map(p => {
    const planDel = personRemovalPlan(p.key, {
      transactions: state.transactions,
      income: state.income,
      standardBudgets: state.standard_budgets,
      monthlyBudgets: state.monthly_budgets
    });
    const delKey = `person:${p.id}`;
    const armed = state.armedDeleteKey === delKey;
    return `
      <div class="export-row">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <input type="color" value="${safePersonColor(p.color)}" data-person-color="${esc(p.id)}" style="width:28px;height:28px;border:0;background:transparent;cursor:pointer;" />
          <input class="input" value="${esc(p.label)}" data-person-label="${esc(p.id)}" style="width:140px;height:30px;" />
          <span class="muted mono" style="font-size:11px;">${planDel.transactions.length} tx · ${planDel.income.length} inc · ${planDel.budgets.length} bud</span>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="btn sm" data-person-save="${esc(p.id)}" ${state.offline ? "disabled" : ""}>SAVE</button>
          <button class="btn sm danger" data-person-del="${esc(p.id)}" ${state.offline || state.people.length <= 1 ? "disabled" : ""}>
            ${armed ? "CONFIRM DELETE" : "DELETE"}
          </button>
        </div>
      </div>
    `;
  }).join("");

  // Manage Categories rows with cascade counts
  const catRowsHtml = state.category_data.map(cat => {
    const planDel = categoryRemovalPlan(cat.name, {
      transactions: state.transactions,
      standardBudgets: state.standard_budgets,
      monthlyBudgets: state.monthly_budgets
    });
    const delKey = `cat:${cat.id}`;
    const armed = state.armedDeleteKey === delKey;
    const subsStr = (cat.subcategories || []).join(", ");
    return `
      <div class="export-row" style="flex-direction:column;align-items:stretch;gap:6px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div>
            <strong>${esc(cat.name)}</strong>
            <span class="muted mono" style="font-size:11px;margin-left:8px;">${planDel.transactions.length} tx · ${planDel.budgets.length} budgets</span>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn sm" data-cat-save="${esc(cat.id)}" ${state.offline ? "disabled" : ""}>SAVE SUBS</button>
            <button class="btn sm danger" data-cat-del="${esc(cat.id)}" ${state.offline ? "disabled" : ""}>
              ${armed ? "CONFIRM DELETE" : "DELETE"}
            </button>
          </div>
        </div>
        <input class="input" data-cat-subs="${esc(cat.id)}" value="${esc(subsStr)}" placeholder="Comma-separated subcategories" style="height:30px;font-size:12px;" />
        ${(cat.subcategories || []).length ? `
        <div class="cat-types" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:6px;">
          ${(cat.subcategories || []).map(sub => `
            <label class="mono" style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;">
              <span>${esc(sub)}</span>
              <select class="input" data-cat-type="${esc(cat.id)}" data-sub="${esc(sub)}" aria-label="Type for ${esc(cat.name)} / ${esc(sub)}" style="height:28px;font-size:11px;width:auto;" ${state.offline ? "disabled" : ""}>
                ${SPEND_TYPES.map(t => `<option value="${t}" ${spendType(coreTypes(), cat.name, sub) === t ? "selected" : ""}>${SPEND_TYPE_LABELS[t]}</option>`).join("")}
              </select>
            </label>`).join("")}
        </div>` : ""}
      </div>
    `;
  }).join("");

  container.innerHTML = `
    <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;" class="mobile-more-links">
      <button class="btn sm" data-jump-tab="income">OPEN INCOME TAB &rarr;</button>
      <button class="btn sm" data-jump-tab="reports">OPEN REPORTS TAB &rarr;</button>
    </div>

    <section class="settings-grid">
      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph">
            <h2>Export Center</h2>
            <span class="tag">SCHEMA V1 + CSV</span>
          </div>

          <div class="export-card-list">
            <div class="export-row" style="border-left:3px solid var(--accent);">
              <div>
                <strong>Full Household Backup (.json)</strong>
                <div class="muted" style="font-size:12px;">All 6 collections · schema_version: 1 · full household scope</div>
              </div>
              <button class="btn primary sm" id="exportJsonV1Btn">EXPORT JSON</button>
            </div>

            <div class="toolbar" style="margin:4px 0 0;">
              <span class="scope-label">CSV RANGE</span>
              <button class="chip ${state.exportDateScope === "current_month" ? "active" : ""}" data-exp-scope="current_month">CURRENT MONTH</button>
              <button class="chip ${state.exportDateScope === "full_year" ? "active" : ""}" data-exp-scope="full_year">FULL YEAR</button>
              <button class="chip ${state.exportDateScope === "all_time" ? "active" : ""}" data-exp-scope="all_time">ALL TIME</button>
            </div>

            <div class="export-row">
              <div>
                <strong>Transactions CSV</strong>
                <div class="muted mono" style="font-size:11px;">date, person, category, subcategory, description, amount, recurring</div>
              </div>
              <button class="btn sm" id="exportTxCsvBtn">EXPORT CSV</button>
            </div>

            <div class="export-row">
              <div>
                <strong>Income CSV</strong>
                <div class="muted mono" style="font-size:11px;">date, person, source, amount</div>
              </div>
              <button class="btn sm" id="exportIncCsvBtn">EXPORT CSV</button>
            </div>

            <div class="export-row">
              <div>
                <strong>Category Budgets CSV</strong>
                <div class="muted mono" style="font-size:11px;">person, category, amount, month</div>
              </div>
              <button class="btn sm" id="exportBudCsvBtn">EXPORT CSV</button>
            </div>

            <div class="export-row">
              <div>
                <strong>Blank Transactions Template</strong>
                <div class="muted" style="font-size:12px;">Ready-to-fill header row for spreadsheet entry</div>
              </div>
              <a class="btn sm" href="./templates/transactions-template.csv" download="transactions-template.csv">TEMPLATE .CSV</a>
            </div>
          </div>
        </div>
      </div>

      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph cy-head">
            <h2>Safe Importer (Dry-Run Validation)</h2>
            <span class="tag">JSON V1 · LEGACY · CSV</span>
          </div>

          <div class="dropzone" id="importDropzone">
            <input type="file" id="importFileInput" accept=".json,.csv,application/json,text/csv" class="hidden" />
            <div class="disp" style="font-size:15px;">DROP .JSON OR .CSV BACKUP HERE — OR CLICK TO BROWSE</div>
            <div class="muted" style="font-size:12px;margin-top:4px;">Validated locally before anything is saved. Supports v1 backup JSON, legacy v1.1.0 budget_data.json, and CSV.</div>
          </div>

          ${previewHtml}
          ${impResultHtml}
        </div>
      </div>
    </section>

    <section class="settings-mgmt-grid">
      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph">
            <h2>Manage People &amp; Accounts</h2>
            <span class="tag">${state.people.length} ACTIVE</span>
          </div>
          <div class="export-card-list" style="margin-bottom:10px;">${peopleRowsHtml}</div>
          <div class="toolbar" style="margin:0;">
            <input class="input" id="newPersonName" placeholder="Add person or account…" style="flex:1;" />
            <button class="btn primary sm" id="addPersonBtn" ${state.offline ? "disabled" : ""}>+ ADD PERSON</button>
          </div>
        </div>
      </div>

      <div class="plate">
        <span class="corner-pip"></span>
        <div class="plate-in">
          <div class="ph">
            <h2>Manage Categories</h2>
            <span class="tag">${state.category_data.length} CATEGORIES</span>
          </div>
          <div class="export-card-list" style="margin-bottom:10px;max-height:360px;overflow-y:auto;">${catRowsHtml}</div>
          <div class="toolbar" style="margin:0;">
            <input class="input" id="newCategoryName" placeholder="New category name…" style="flex:1;" />
            <button class="btn primary sm" id="addCategoryBtn" ${state.offline ? "disabled" : ""}>+ ADD CATEGORY</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

// ===== SLIDE-OVER INSPECTOR (Transaction / Income / Budget) =====
function openInspector({ kind, mode, record = null, prefill = {} }) {
  clearTimeout(state.inspector?.deleteTimer);
  state.inspector = {
    kind,
    mode,
    record: record ? JSON.parse(JSON.stringify(record)) : null,
    snapshotUpdated: record?.updated || null,
    prefill,
    dirty: false,
    saving: false,
    conflict: null,
    deleteArmed: false,
    deleteTimer: null,
    draft: null // user's in-progress form values, preserved across re-renders
  };
  renderInspector();
}

function closeInspector() {
  clearTimeout(state.inspector?.deleteTimer);
  state.inspector = null;
  $("#inspectorBackdrop").classList.add("hidden");
  $("#inspectorBackdrop").innerHTML = "";
}

const INSPECTOR_FIELD_IDS = {
  transaction: ["insUser", "insDate", "insCategory", "insSubcategory", "insDesc", "insAmount"],
  income: ["insUser", "insDate", "insSource", "insAmount"],
  budget: ["insUser", "insCategory", "insStdAmount", "insOvrAmount"]
};

/** Snapshot whatever the user has typed/selected in the open Inspector form. */
function captureInspectorDraft() {
  const ins = state.inspector;
  if (!ins || !document.getElementById("inspectorForm")) return;
  const draft = {};
  for (const id of INSPECTOR_FIELD_IDS[ins.kind] || []) {
    const el = document.getElementById(id);
    if (el) draft[id] = el.value;
  }
  const rec = document.getElementById("insRecurring");
  if (rec) draft.insRecurring = rec.checked;
  ins.draft = draft;
}

/** Draft value for a field if the user has edited the form, otherwise the fallback. */
function draftOr(ins, id, fallback) {
  return ins.draft && Object.prototype.hasOwnProperty.call(ins.draft, id) ? ins.draft[id] : fallback;
}

/** Toggle the saving state without rebuilding the form, so typed values are never wiped. */
function setInspectorSaving(saving) {
  const ins = state.inspector;
  if (!ins) return;
  ins.saving = saving;
  for (const id of ["insSaveBtn", "insSaveAddBtn", "insDeleteBtn"]) {
    const el = document.getElementById(id);
    if (el) el.disabled = saving || state.offline;
  }
  const save = document.getElementById("insSaveBtn");
  if (save) save.textContent = saving ? "SAVING…" : "SAVE CHANGES";
}

function renderInspector() {
  const ins = state.inspector;
  const backdrop = $("#inspectorBackdrop");
  if (!ins) {
    backdrop.classList.add("hidden");
    return;
  }

  const personOpts = selected => state.people
    .map(p => `<option value="${esc(p.key)}" ${p.key === selected ? "selected" : ""}>${esc(p.label)}</option>`)
    .join("");

  const catOpts = selected => state.category_data
    .map(c => `<option value="${esc(c.name)}" ${c.name === selected ? "selected" : ""}>${esc(c.name)}</option>`)
    .join("");

  const conflictHtml = ins.conflict
    ? `<div class="conflict-box">
         <div>Modified in another session — Reload or Overwrite?</div>
         <div style="display:flex;gap:8px;">
           <button class="btn sm" id="insReloadConflictBtn">RELOAD LATEST</button>
           <button class="btn sm danger" id="insOverwriteConflictBtn">OVERWRITE</button>
         </div>
       </div>`
    : "";

  let title = "";
  let bodyHtml = "";

  if (ins.kind === "transaction") {
    const r = ins.record;
    const userVal = draftOr(ins, "insUser", r?.user || ins.prefill.user || defaultPersonKey());
    const dateVal = draftOr(ins, "insDate", r?.date || ins.prefill.date || (state.stickyDefaults.date.startsWith(state.month) ? state.stickyDefaults.date : `${state.month}-01`));
    const catVal = draftOr(ins, "insCategory", r?.category || ins.prefill.category || state.stickyDefaults.category || state.category_data[0]?.name || "");
    const subVal = draftOr(ins, "insSubcategory", r?.subcategory || ins.prefill.subcategory || "");
    const descVal = draftOr(ins, "insDesc", r?.description || ins.prefill.description || "");
    const amtVal = draftOr(ins, "insAmount", r ? fromCents(toCents(r.amount)).toFixed(2) : "");
    const recVal = Boolean(draftOr(ins, "insRecurring", Boolean(r?.recurring)));
    const catObj = state.category_data.find(c => c.name === catVal);
    const subs = catObj?.subcategories || [];

    title = ins.mode === "edit" ? "EDIT TRANSACTION" : "ADD TRANSACTION";
    bodyHtml = `
      ${conflictHtml}
      ${ins.mode === "create" ? `
        <div class="field">
          <label>Quick-Add Presets</label>
          <div class="quick-chips">
            <button type="button" class="chip" data-quick-add="Groceries">Groceries</button>
            <button type="button" class="chip" data-quick-add="Dining">Dining</button>
            <button type="button" class="chip" data-quick-add="Fuel">Fuel</button>
          </div>
        </div>
      ` : ""}
      <div class="field-row">
        <div class="field">
          <label for="insUser">Person / Account</label>
          <select class="input" id="insUser">${personOpts(userVal)}</select>
        </div>
        <div class="field">
          <label for="insDate">Date</label>
          <input class="input mono" id="insDate" type="date" value="${esc(dateVal)}" required />
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label for="insCategory">Category</label>
          <select class="input" id="insCategory">${catOpts(catVal)}</select>
        </div>
        <div class="field">
          <label for="insSubcategory">Subcategory</label>
          <input class="input" id="insSubcategory" list="insSubList" value="${esc(subVal)}" placeholder="Optional" />
          <datalist id="insSubList">${subs.map(s => `<option value="${esc(s)}"></option>`).join("")}</datalist>
        </div>
      </div>
      <div class="field">
        <label for="insDesc">Description</label>
        <input class="input" id="insDesc" value="${esc(descVal)}" placeholder="Merchant or note" />
      </div>
      <div class="field-row">
        <div class="field">
          <label for="insAmount">Amount ($)</label>
          <input class="input mono" id="insAmount" type="number" step="0.01" min="0" value="${esc(amtVal)}" placeholder="0.00" required />
        </div>
        <div class="field" style="justify-content:flex-end;">
          <label class="checkbox-row" style="height:34px;">
            <input type="checkbox" id="insRecurring" ${recVal ? "checked" : ""} />
            <span>Recurring monthly</span>
          </label>
        </div>
      </div>
    `;
  } else if (ins.kind === "income") {
    const r = ins.record;
    const userVal = draftOr(ins, "insUser", r?.user || defaultPersonKey());
    const dateVal = draftOr(ins, "insDate", r?.date || `${state.month}-01`);
    const srcVal = draftOr(ins, "insSource", r?.source || "");
    const amtVal = draftOr(ins, "insAmount", r ? fromCents(toCents(r.amount)).toFixed(2) : "");
    title = ins.mode === "edit" ? "EDIT INCOME" : "ADD INCOME";
    bodyHtml = `
      ${conflictHtml}
      <div class="field-row">
        <div class="field">
          <label for="insUser">Person / Account</label>
          <select class="input" id="insUser">${personOpts(userVal)}</select>
        </div>
        <div class="field">
          <label for="insDate">Date</label>
          <input class="input mono" id="insDate" type="date" value="${esc(dateVal)}" required />
        </div>
      </div>
      <div class="field">
        <label for="insSource">Source</label>
        <input class="input" id="insSource" value="${esc(srcVal)}" placeholder="Salary, Bonus, Freelance…" required />
      </div>
      <div class="field">
        <label for="insAmount">Amount ($)</label>
        <input class="input mono" id="insAmount" type="number" step="0.01" min="0" value="${esc(amtVal)}" placeholder="0.00" required />
      </div>
    `;
  } else if (ins.kind === "budget") {
    const userVal = draftOr(ins, "insUser", ins.prefill.user || defaultPersonKey());
    const catVal = draftOr(ins, "insCategory", ins.prefill.category || state.category_data[0]?.name || "");
    const stdRec = state.standard_budgets.find(b => b.user === userVal && b.category === catVal);
    const ovrRec = state.monthly_budgets.find(b => b.user === userVal && b.category === catVal && b.month === state.month);
    const stdVal = draftOr(ins, "insStdAmount", stdRec ? fromCents(toCents(stdRec.amount)).toFixed(2) : "");
    const ovrVal = draftOr(ins, "insOvrAmount", ovrRec ? fromCents(toCents(ovrRec.amount)).toFixed(2) : "");
    title = `SET BUDGET · ${catVal.toUpperCase()}`;
    bodyHtml = `
      ${conflictHtml}
      <div class="field-row">
        <div class="field">
          <label for="insUser">Person / Account</label>
          <select class="input" id="insUser">${personOpts(userVal)}</select>
        </div>
        <div class="field">
          <label for="insCategory">Category</label>
          <select class="input" id="insCategory">${catOpts(catVal)}</select>
        </div>
      </div>
      <div class="field">
        <label for="insStdAmount">Standard Monthly Budget ($)</label>
        <input class="input mono" id="insStdAmount" type="number" step="0.01" min="0" value="${esc(stdVal)}" placeholder="0.00" />
      </div>
      <div class="field">
        <label for="insOvrAmount">${esc(state.month)} Override ($ — leave blank to use Standard)</label>
        <input class="input mono" id="insOvrAmount" type="number" step="0.01" min="0" value="${esc(ovrVal)}" placeholder="No override" />
      </div>
    `;
  }

  const showDelete = ins.mode === "edit" && ins.kind !== "budget";
  const showAddAnother = ins.kind !== "budget";

  backdrop.innerHTML = `
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="drawer-head">
        <h3>${esc(title)}</h3>
        <button class="btn sm" id="insCloseBtn" aria-label="Close">✕</button>
      </div>
      <form class="drawer-body" id="inspectorForm">
        ${bodyHtml}
      </form>
      <div class="drawer-foot">
        <div>
          ${showDelete ? `<button type="button" class="btn sm danger" id="insDeleteBtn" ${state.offline || ins.saving ? "disabled" : ""}>${ins.deleteArmed ? "CONFIRM DELETE (5s)" : "DELETE"}</button>` : ""}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn sm" id="insCancelBtn">CANCEL</button>
          ${showAddAnother ? `<button type="button" class="btn sm" id="insSaveAddBtn" title="⌘↵ / Ctrl+Enter" ${state.offline || ins.saving ? "disabled" : ""}>SAVE &amp; ADD ANOTHER</button>` : ""}
          <button type="button" class="btn sm primary" id="insSaveBtn" ${state.offline || ins.saving ? "disabled" : ""}>${ins.saving ? "SAVING…" : "SAVE CHANGES"}</button>
        </div>
      </div>
    </aside>
  `;
  backdrop.classList.remove("hidden");
}

async function saveInspector({ addAnother = false, forceOverwrite = false } = {}) {
  const ins = state.inspector;
  if (!ins || ins.saving || state.offline) return;
  // Read the form BEFORE anything touches the DOM. Re-rendering here used to reset
  // every input to the stored record/defaults and silently discard the user's edits.
  captureInspectorDraft();
  const form = { ...(ins.draft || {}) };
  setInspectorSaving(true);

  try {
    if (ins.kind === "transaction") {
      const payload = {
        user: form.insUser,
        date: form.insDate,
        category: form.insCategory,
        subcategory: String(form.insSubcategory ?? "").trim(),
        description: String(form.insDesc ?? "").trim(),
        amount: fromCents(toCents(form.insAmount)),
        recurring: Boolean(form.insRecurring)
      };
      if (String(form.insAmount ?? "").trim() === "") {
        throw new Error("Please enter an amount.");
      }
      if (!payload.date || !payload.category || !(payload.amount >= 0)) {
        throw new Error("Please enter a valid date, category, and amount.");
      }

      if (ins.mode === "edit" && ins.record?.id) {
        if (!forceOverwrite && ins.snapshotUpdated) {
          const latest = await api.getOne("transactions", ins.record.id);
          if (hasConflict(ins.snapshotUpdated, latest.updated)) {
            ins.conflict = latest;
            setInspectorSaving(false);
            renderInspector();
            return;
          }
        }
        const dirty = diffDirtyFields(ins.record, payload, ["user", "date", "category", "subcategory", "description", "amount", "recurring"]);
        if (Object.keys(dirty).length > 0) {
          await api.update("transactions", ins.record.id, dirty);
        }
      } else {
        await api.create("transactions", payload);
      }

      state.stickyDefaults = { user: payload.user, date: payload.date, category: payload.category };
      await loadData();
      showToast(ins.mode === "edit" ? "Transaction updated" : "Transaction saved", "ok");
      if (addAnother) {
        openInspector({ kind: "transaction", mode: "create", prefill: { ...state.stickyDefaults } });
      } else {
        closeInspector();
      }
    } else if (ins.kind === "income") {
      const payload = {
        user: form.insUser,
        date: form.insDate,
        source: String(form.insSource ?? "").trim(),
        amount: fromCents(toCents(form.insAmount))
      };
      if (String(form.insAmount ?? "").trim() === "") {
        throw new Error("Please enter an amount.");
      }
      if (!payload.date || !payload.source || !(payload.amount >= 0)) {
        throw new Error("Please enter a valid date, source, and amount.");
      }

      if (ins.mode === "edit" && ins.record?.id) {
        if (!forceOverwrite && ins.snapshotUpdated) {
          const latest = await api.getOne("income", ins.record.id);
          if (hasConflict(ins.snapshotUpdated, latest.updated)) {
            ins.conflict = latest;
            setInspectorSaving(false);
            renderInspector();
            return;
          }
        }
        const dirty = diffDirtyFields(ins.record, payload, ["user", "date", "source", "amount"]);
        if (Object.keys(dirty).length > 0) {
          await api.update("income", ins.record.id, dirty);
        }
      } else {
        await api.create("income", payload);
      }

      await loadData();
      showToast(ins.mode === "edit" ? "Income updated" : "Income saved", "ok");
      if (addAnother) {
        openInspector({ kind: "income", mode: "create" });
      } else {
        closeInspector();
      }
    } else if (ins.kind === "budget") {
      const user = form.insUser;
      const category = form.insCategory;
      const stdRaw = String(form.insStdAmount ?? "").trim();
      const ovrRaw = String(form.insOvrAmount ?? "").trim();

      const existingStd = state.standard_budgets.find(b => b.user === user && b.category === category);
      if (stdRaw !== "") {
        const amt = fromCents(toCents(stdRaw));
        if (existingStd) await api.update("standard_budgets", existingStd.id, { amount: amt });
        else await api.create("standard_budgets", { user, category, amount: amt });
      } else if (existingStd) {
        await api.remove("standard_budgets", existingStd.id);
      }

      const existingOvr = state.monthly_budgets.find(b => b.user === user && b.category === category && b.month === state.month);
      if (ovrRaw !== "") {
        const amt = fromCents(toCents(ovrRaw));
        if (existingOvr) await api.update("monthly_budgets", existingOvr.id, { amount: amt });
        else await api.create("monthly_budgets", { user, month: state.month, category, amount: amt });
      } else if (existingOvr) {
        await api.remove("monthly_budgets", existingOvr.id);
      }

      await loadData();
      showToast("Budget saved", "ok");
      closeInspector();
    }
  } catch (err) {
    setInspectorSaving(false);
    handleApiError(err, "Save failed");
    if (state.inspector === ins) renderInspector(); // draft keeps the typed values
  }
}

async function deleteInspectorRecord() {
  const ins = state.inspector;
  if (!ins || !ins.record?.id || state.offline) return;
  if (!ins.deleteArmed) {
    captureInspectorDraft();
    ins.deleteArmed = true;
    clearTimeout(ins.deleteTimer);
    ins.deleteTimer = setTimeout(() => {
      if (state.inspector === ins) {
        captureInspectorDraft();
        ins.deleteArmed = false;
        renderInspector();
      }
    }, 5000);
    renderInspector();
    return;
  }

  ins.saving = true;
  renderInspector();
  const col = ins.kind === "income" ? "income" : "transactions";
  try {
    await api.remove(col, ins.record.id);
    await loadData();
    showToast("Record deleted", "ok");
    closeInspector();
  } catch (err) {
    ins.saving = false;
    handleApiError(err, "Delete failed");
    renderInspector();
  }
}

// ===== RECURRING ROLLOVER PREVIEW & CONFIRM MODAL (§6.4) =====
function openRolloverModal() {
  const preview = previewRecurringRollover(state.transactions, state.month, activeUsers());
  const modal = $("#modalBackdrop");
  const listHtml = preview.toCreate.slice(0, 12).map(t => `
    <div style="display:flex;justify-content:space-between;font-size:12px;padding:4px 0;border-bottom:1px solid var(--line);">
      <span>${esc(t.date)} · ${esc(t.description || t.subcategory || t.category)}</span>
      <span class="mono">$${fmt(t.amount)}</span>
    </div>
  `).join("");

  modal.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="Confirm Recurring Rollover">
      <div class="ph" style="margin:0;">
        <h2>Preview &amp; Confirm Recurring Rollover</h2>
      </div>
      <div class="mono" style="font-size:12.5px;">
        Copy <strong>${preview.toCreate.length}</strong> new recurring item${preview.toCreate.length === 1 ? "" : "s"} from <strong>${esc(preview.prevMonth)}</strong> into <strong>${esc(preview.targetMonth)}</strong> (${preview.alreadyPresent} already present).
      </div>
      <div style="max-height:220px;overflow-y:auto;">
        ${listHtml}
        ${preview.toCreate.length > 12 ? `<div class="muted mono" style="padding-top:6px;">…and ${preview.toCreate.length - 12} more</div>` : ""}
      </div>
      <div class="mono muted" id="rolloverProgressText"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn sm" id="closeModalBtn">CANCEL</button>
        <button class="btn sm primary" id="confirmRolloverBtn" ${preview.toCreate.length === 0 ? "disabled" : ""}>COPY ${preview.toCreate.length} ITEMS</button>
      </div>
    </div>
  `;
  modal.classList.remove("hidden");

  $("#confirmRolloverBtn")?.addEventListener("click", async () => {
    const btn = $("#confirmRolloverBtn");
    const prog = $("#rolloverProgressText");
    btn.disabled = true;
    try {
      // Fresh re-fetch before diffing for idempotency
      const fresh = await api.list("transactions", { filter: `date >= "${preview.prevMonth}-01"` });
      const freshPreview = previewRecurringRollover(fresh, state.month, activeUsers());
      const existingKeys = new Set(
        fresh.filter(t => t.recurring && t.date && t.date.startsWith(state.month))
          .map(t => recurringDedupeKey(t, state.month))
      );
      let done = 0;
      let created = 0;
      for (const item of freshPreview.toCreate) {
        if (!existingKeys.has(item._dedupeKey)) {
          const { _dedupeKey, ...body } = item;
          await api.create("transactions", body);
          existingKeys.add(_dedupeKey);
          created++;
        }
        done++;
        prog.textContent = `Copying ${done}/${freshPreview.toCreate.length}…`;
      }
      modal.classList.add("hidden");
      await loadData();
      showToast(`Copied ${created} recurring bill${created === 1 ? "" : "s"} into ${state.month}`, "ok");
    } catch (err) {
      btn.disabled = false;
      handleApiError(err, "Rollover failed");
    }
  });
}

// ===== 401 AUTH GATE MODAL (Preserves Unsaved Inspector State, §6.3) =====
function openAuthGateModal(context) {
  const modal = $("#modalBackdrop");
  modal.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="Authentication Required">
      <div class="ph bad-head" style="margin:0;"><h2>Session Authentication Required (401)</h2></div>
      <div style="font-size:13px;">
        ${esc(context)} returned <code>401 Unauthorized</code>. Any open Inspector edits have been preserved in memory.
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn sm" id="closeModalBtn">DISMISS</button>
        <button class="btn sm primary" id="retryAuthBtn">RETRY REQUEST</button>
      </div>
    </div>
  `;
  modal.classList.remove("hidden");
  $("#retryAuthBtn")?.addEventListener("click", () => {
    modal.classList.add("hidden");
    loadData();
  });
}

// ===== IMPORT / EXPORT HANDLERS =====
async function handleImportFile(file) {
  if (!file) return;
  const sizeError = checkImportFileSize(file.size);
  if (sizeError) {
    showToast(sizeError, "bad");
    state.importState.result = { mode: "none", ok: false, aborted: true, created: [], skipped: [], failed: [], message: sizeError };
    renderMain();
    return;
  }
  const text = await file.text();
  const hist = await ensureFullHistory();
  if (!hist.ok) {
    showToast("Could not load full history — duplicate checks may be incomplete. Retry sync before importing.", "bad");
  }
  state.importState = {
    filename: file.name,
    text,
    plan: null,
    mode: "merge",
    confirmText: "",
    safetyBackupDownloaded: false,
    confirmIntraFileDuplicates: false,
    mappings: { people: {}, categories: {}, skipRows: [] },
    busy: false,
    progress: "",
    result: null
  };
  recomputeImportPlan();
  renderMain();
}

function recomputeImportPlan() {
  const imp = state.importState;
  if (!imp.text) return;
  imp.plan = validateImport({
    filename: imp.filename,
    text: imp.text,
    existingData: {
      people: state.people,
      category_data: state.category_data,
      income: state.income,
      transactions: state.transactions,
      standard_budgets: state.standard_budgets,
      monthly_budgets: state.monthly_budgets
    },
    mappings: imp.mappings,
    confirmIntraFileDuplicates: imp.confirmIntraFileDuplicates
  });
  if (imp.plan?.isLegacy && imp.mode === "replace") {
    imp.mode = "merge";
  }
}

async function downloadFullBackupV1(prefix = "hearth-backup") {
  const hist = await ensureFullHistory();
  if (!hist.ok || state.fullHistoryLoaded !== true) {
    // Never hand out a backup that only covers the 12-month boot window.
    return { ok: false, error: hist.error || new Error("Full history not loaded") };
  }
  const snap = buildBackupV1({
    collections: {
      people: state.people,
      category_data: state.category_data,
      income: state.income,
      transactions: state.transactions,
      standard_budgets: state.standard_budgets,
      monthly_budgets: state.monthly_budgets
    },
    appVersion: APP_VERSION
  });
  const stamp = dateKey(new Date());
  const started = triggerDownload(`${prefix}-${stamp}.json`, JSON.stringify(snap, null, 2), "application/json;charset=utf-8");
  return { ok: started !== false };
}

// ===== GLOBAL EVENT WIRING =====
function bindEvents() {
  // Desktop & Mobile Navigation
  document.addEventListener("click", async e => {
    const tabBtn = e.target.closest("[data-tab], [data-jump-tab]");
    if (tabBtn) {
      const nextTab = tabBtn.dataset.tab || tabBtn.dataset.jumpTab;
      state.tab = nextTab;
      if (nextTab === "reports" || nextTab === "settings") {
        await ensureFullHistory();
      }
      renderAll();
      return;
    }

    // Scope chips
    const scopeBtn = e.target.closest("[data-scope]");
    if (scopeBtn) {
      state.scope = scopeBtn.dataset.scope;
      state.ledgerPage = 1;
      renderAll();
      return;
    }

    // Shader dropdown toggle & selection
    if (e.target.closest("#shaderBtn")) {
      const menu = $("#shaderMenu");
      const open = menu.classList.toggle("hidden");
      $("#shaderBtn").setAttribute("aria-expanded", String(!open));
      return;
    }
    const shaderOpt = e.target.closest("[data-shader]");
    if (shaderOpt) {
      selectShader(shaderOpt.dataset.shader, true);
      $("#shaderMenu").classList.add("hidden");
      $("#shaderBtn").setAttribute("aria-expanded", "false");
      return;
    }
    if (!e.target.closest(".shader-wrap")) {
      $("#shaderMenu").classList.add("hidden");
      $("#shaderBtn").setAttribute("aria-expanded", "false");
    }

    // Month steppers
    if (e.target.closest("#prevMonthBtn")) {
      state.month = addMonths(parseMonth(state.month), -1);
      state.ledgerPage = 1;
      if (state.month < state.bootWindow.startMonth) await ensureFullHistory();
      renderAll();
      return;
    }
    if (e.target.closest("#nextMonthBtn")) {
      state.month = addMonths(parseMonth(state.month), 1);
      state.ledgerPage = 1;
      renderAll();
      return;
    }

    // Primary Add / Mobile FAB
    if (e.target.closest("#addPrimaryBtn") || e.target.closest("#mobileFabBtn")) {
      if (state.offline) return;
      if (state.tab === "income") openInspector({ kind: "income", mode: "create" });
      else if (state.tab === "budgets") openInspector({ kind: "budget", mode: "create" });
      else openInspector({ kind: "transaction", mode: "create" });
      return;
    }

    // Retry Sync / Rollover banner
    if (e.target.closest("#retrySyncBtn")) { loadData(); return; }
    if (e.target.closest("#openRolloverBtn")) { openRolloverModal(); return; }
    if (e.target.closest("#dismissRolloverBtn")) {
      state.dismissedRolloverMonth = state.month;
      renderScopeBar();
      return;
    }
    if (e.target.closest("#closeModalBtn") || e.target === $("#modalBackdrop")) {
      $("#modalBackdrop").classList.add("hidden");
      return;
    }

    // Overview KPI Savings Card -> Reports
    if (e.target.closest("#kpiSavingsCard")) {
      state.tab = "reports";
      await ensureFullHistory();
      renderAll();
      return;
    }

    // Overview Category Jump -> Ledger filtered
    const catJump = e.target.closest("[data-jump-cat]");
    if (catJump) {
      state.tab = "ledger";
      state.ledgerCategory = catJump.dataset.jumpCat;
      state.ledgerPage = 1;
      renderAll();
      return;
    }

    // Ledger type chips & page size
    const lType = e.target.closest("[data-ledger-type]");
    if (lType) {
      state.ledgerType = lType.dataset.ledgerType;
      state.ledgerPage = 1;
      renderMain();
      return;
    }
    const pSize = e.target.closest("[data-page-size]");
    if (pSize) {
      state.ledgerPageSize = Number(pSize.dataset.pageSize);
      state.ledgerPage = 1;
      renderMain();
      return;
    }
    if (e.target.closest("#ledgerPrevBtn")) { state.ledgerPage = Math.max(1, state.ledgerPage - 1); renderMain(); return; }
    if (e.target.closest("#ledgerNextBtn")) { state.ledgerPage++; renderMain(); return; }

    // Row click -> Inspector
    const editTx = e.target.closest("[data-edit-tx]");
    if (editTx) {
      const rec = state.transactions.find(t => t.id === editTx.dataset.editTx);
      if (rec) openInspector({ kind: "transaction", mode: "edit", record: rec });
      return;
    }
    const editInc = e.target.closest("[data-edit-income]");
    if (editInc) {
      const rec = state.income.find(r => r.id === editInc.dataset.editIncome);
      if (rec) openInspector({ kind: "income", mode: "edit", record: rec });
      return;
    }
    const editBud = e.target.closest("[data-edit-budget]");
    if (editBud) {
      openInspector({ kind: "budget", mode: "edit", prefill: { category: editBud.dataset.editBudget, user: defaultPersonKey() } });
      return;
    }

    // Inspector actions
    if (e.target.closest("#insCloseBtn") || e.target.closest("#insCancelBtn") || e.target === $("#inspectorBackdrop")) {
      closeInspector();
      return;
    }
    if (e.target.closest("#insSaveBtn")) { saveInspector({ addAnother: false }); return; }
    if (e.target.closest("#insSaveAddBtn")) { saveInspector({ addAnother: true }); return; }
    if (e.target.closest("#insDeleteBtn")) { deleteInspectorRecord(); return; }
    if (e.target.closest("#insReloadConflictBtn") && state.inspector?.conflict) {
      const fresh = state.inspector.conflict;
      openInspector({ kind: state.inspector.kind, mode: "edit", record: fresh });
      showToast("Reloaded latest version", "ok");
      return;
    }
    if (e.target.closest("#insOverwriteConflictBtn")) {
      saveInspector({ addAnother: false, forceOverwrite: true });
      return;
    }

    // Quick-Add presets inside Inspector
    const qa = e.target.closest("[data-quick-add]");
    if (qa && state.inspector?.kind === "transaction") {
      const preset = qa.dataset.quickAdd;
      const foodCat = state.category_data.find(c => /food|grocer/i.test(c.name))?.name;
      const transCat = state.category_data.find(c => /transport|auto/i.test(c.name))?.name;
      if (preset === "Groceries" && foodCat) {
        $("#insCategory").value = foodCat;
        $("#insSubcategory").value = "Groceries";
      } else if (preset === "Dining" && foodCat) {
        $("#insCategory").value = foodCat;
        $("#insSubcategory").value = "Dining";
      } else if (preset === "Fuel" && transCat) {
        $("#insCategory").value = transCat;
        $("#insSubcategory").value = "Gas";
      }
      $("#insDesc").focus();
      return;
    }

    // Settings: Export Center
    const expScope = e.target.closest("[data-exp-scope]");
    if (expScope) {
      state.exportDateScope = expScope.dataset.expScope;
      renderMain();
      return;
    }
    if (e.target.closest("#exportJsonV1Btn")) {
      const backup = await downloadFullBackupV1("hearth-backup");
      if (!backup.ok) showToast("Backup not downloaded: full history could not be loaded. Retry sync and try again.", "bad");
      else showToast("Full Household Backup (.json) downloaded", "ok");
      return;
    }
    if (e.target.closest("#exportTxCsvBtn")) {
      if (state.exportDateScope !== "current_month") await ensureFullHistory();
      const rows = filterByDateScope(scopedRecords(state.transactions), state.exportDateScope, state.month);
      triggerDownload(`hearth-transactions-${state.exportDateScope}-${state.month}.csv`, exportTransactionsCSV(rows), "text/csv;charset=utf-8");
      showToast(`Exported ${rows.length} transactions to CSV`, "ok");
      return;
    }
    if (e.target.closest("#exportIncCsvBtn")) {
      if (state.exportDateScope !== "current_month") await ensureFullHistory();
      const rows = filterByDateScope(scopedRecords(state.income), state.exportDateScope, state.month);
      triggerDownload(`hearth-income-${state.exportDateScope}-${state.month}.csv`, exportIncomeCSV(rows), "text/csv;charset=utf-8");
      showToast(`Exported ${rows.length} income rows to CSV`, "ok");
      return;
    }
    if (e.target.closest("#exportBudCsvBtn")) {
      const std = scopedRecords(state.standard_budgets);
      const mon = filterByDateScope(scopedRecords(state.monthly_budgets), state.exportDateScope, state.month);
      triggerDownload(`hearth-budgets-${state.exportDateScope}-${state.month}.csv`, exportBudgetsCSV(std, mon), "text/csv;charset=utf-8");
      showToast("Exported category budgets to CSV", "ok");
      return;
    }

    // Settings: Importer
    if (e.target.closest("#importDropzone")) {
      $("#importFileInput")?.click();
      return;
    }
    const skipRowBtn = e.target.closest("[data-imp-skip]");
    if (skipRowBtn) {
      const num = Number(skipRowBtn.dataset.impSkip);
      if (!state.importState.mappings.skipRows.includes(num)) {
        state.importState.mappings.skipRows.push(num);
      }
      recomputeImportPlan();
      renderMain();
      return;
    }
    if (e.target.closest("#impSafetyBackupBtn")) {
      const backup = await downloadFullBackupV1("hearth-pre-replace-safety-backup");
      if (canUnlockReplaceAfterBackup({ backupOk: backup.ok, fullHistoryLoaded: state.fullHistoryLoaded })) {
        state.importState.safetyBackupDownloaded = true;
        showToast("Pre-replace safety backup downloaded", "ok");
      } else {
        state.importState.safetyBackupDownloaded = false;
        showToast("Safety backup NOT downloaded: full history could not be loaded. Replace All stays locked.", "bad");
      }
      renderMain();
      return;
    }
    if (e.target.closest("#impClearBtn")) {
      state.importState = {
        filename: "", text: "", plan: null, mode: "merge", confirmText: "",
        safetyBackupDownloaded: false, confirmIntraFileDuplicates: false,
        mappings: { people: {}, categories: {}, skipRows: [] }, busy: false, progress: "", result: null
      };
      renderMain();
      return;
    }
    if (e.target.closest("#impCommitBtn")) {
      const imp = state.importState;
      if (imp.busy || !imp.plan) return;
      if (imp.mode === "replace") {
        const hist = await ensureFullHistory();
        if (!hist.ok || state.fullHistoryLoaded !== true || !imp.safetyBackupDownloaded) {
          imp.safetyBackupDownloaded = false;
          showToast("Replace blocked: full history could not be verified. Download the safety backup again.", "bad");
          renderMain();
          return;
        }
      }
      imp.busy = true;
      imp.progress = "Starting import…";
      renderMain();
      try {
        const res = await executeImport({
          api,
          plan: imp.plan,
          mode: imp.mode,
          confirmText: imp.confirmText,
          safetyBackupDownloaded: imp.safetyBackupDownloaded,
          onProgress: (done, total) => {
            imp.progress = `Writing ${done}/${total}…`;
            const btn = $("#impCommitBtn");
            if (btn) btn.textContent = `IMPORTING ${done}/${total}…`;
          }
        });
        imp.busy = false;
        imp.progress = "";
        imp.result = res;
        imp.plan = null;
        imp.text = "";
        await loadData({ fullHistory: true });
        if (importResultFailed(res)) {
          showToast(res.message || "Import failed", "bad");
        } else {
          showToast(`Imported ${res.created.length} records (${res.skipped.length} skipped)`, "ok");
        }
      } catch (err) {
        imp.busy = false;
        imp.progress = "";
        handleApiError(err, "Import failed");
        renderMain();
      }
      return;
    }
    if (e.target.closest("#impDownloadErrCsvBtn") && state.importState.result?.failed?.length) {
      triggerDownload("hearth-import-errors.csv", buildErrorReportCSV(state.importState.result.failed), "text/csv;charset=utf-8");
      return;
    }

    // Settings: Manage People
    if (e.target.closest("#addPersonBtn")) {
      const name = $("#newPersonName")?.value.trim();
      if (!name) return;
      const key = newPersonKey(name, state.people.map(p => p.key));
      const color = nextPersonColor(state.people);
      try {
        await api.create("people", { key, label: name, color });
        await loadData();
        showToast(`Added "${name}"`, "ok");
      } catch (err) { handleApiError(err, "Add person failed"); }
      return;
    }
    const savePerson = e.target.closest("[data-person-save]");
    if (savePerson) {
      const id = savePerson.dataset.personSave;
      const label = document.querySelector(`[data-person-label="${id}"]`)?.value.trim();
      const color = safePersonColor(document.querySelector(`[data-person-color="${id}"]`)?.value);
      if (!label) return;
      try {
        await api.update("people", id, { label, color });
        await loadData();
        showToast("Person updated", "ok");
      } catch (err) { handleApiError(err, "Update person failed"); }
      return;
    }
    const delPerson = e.target.closest("[data-person-del]");
    if (delPerson) {
      const id = delPerson.dataset.personDel;
      const delKey = `person:${id}`;
      if (state.armedDeleteKey !== delKey) {
        armSettingsDelete(delKey);
        return;
      }
      const p = state.people.find(x => x.id === id);
      if (!p) return;
      try {
        await ensureFullHistory();
        const planDel = personRemovalPlan(p.key, {
          transactions: state.transactions, income: state.income,
          standardBudgets: state.standard_budgets, monthlyBudgets: state.monthly_budgets
        });
        for (const r of planDel.transactions) await api.remove("transactions", r.id);
        for (const r of planDel.income) await api.remove("income", r.id);
        for (const r of planDel.budgets) await api.remove(r.collection, r.id);
        await api.remove("people", p.id);
        state.armedDeleteKey = null;
        await loadData();
        showToast(`Removed "${p.label}"`, "ok");
      } catch (err) { handleApiError(err, "Remove person failed"); }
      return;
    }

    // Settings: Manage Categories
    if (e.target.closest("#addCategoryBtn")) {
      const name = $("#newCategoryName")?.value.trim();
      if (!name) return;
      try {
        await api.create("category_data", { name, subcategories: [] });
        await loadData();
        showToast(`Added category "${name}"`, "ok");
      } catch (err) { handleApiError(err, "Add category failed"); }
      return;
    }
    const saveCat = e.target.closest("[data-cat-save]");
    if (saveCat) {
      const id = saveCat.dataset.catSave;
      const raw = document.querySelector(`[data-cat-subs="${id}"]`)?.value || "";
      const subcategories = raw.split(",").map(s => s.trim()).filter(Boolean);
      try {
        await api.update("category_data", id, { subcategories });
        await loadData();
        showToast("Subcategories updated", "ok");
      } catch (err) { handleApiError(err, "Update category failed"); }
      return;
    }
    const delCat = e.target.closest("[data-cat-del]");
    if (delCat) {
      const id = delCat.dataset.catDel;
      const delKey = `cat:${id}`;
      if (state.armedDeleteKey !== delKey) {
        armSettingsDelete(delKey);
        return;
      }
      const cat = state.category_data.find(c => c.id === id);
      if (!cat) return;
      try {
        await ensureFullHistory();
        const planDel = categoryRemovalPlan(cat.name, {
          transactions: state.transactions, standardBudgets: state.standard_budgets, monthlyBudgets: state.monthly_budgets
        });
        for (const r of planDel.transactions) await api.remove("transactions", r.id);
        for (const r of planDel.budgets) await api.remove(r.collection, r.id);
        await api.remove("category_data", cat.id);
        state.armedDeleteKey = null;
        await loadData();
        showToast(`Removed category "${cat.name}"`, "ok");
      } catch (err) { handleApiError(err, "Remove category failed"); }
      return;
    }
  });

  // Inputs & selects
  document.addEventListener("input", e => {
    if (e.target.id === "ledgerSearchInput") {
      state.ledgerSearch = e.target.value;
      state.ledgerPage = 1;
      renderMain();
      const el = $("#ledgerSearchInput");
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      return;
    }
    if (e.target.id === "impConfirmReplaceInput") {
      state.importState.confirmText = e.target.value;
      const btn = $("#impCommitBtn");
      if (btn) {
        const imp = state.importState;
        const ok = !imp.busy && !state.offline && imp.plan?.unresolvedErrors === 0 &&
          imp.plan?.counts.ready > 0 && imp.confirmText === "REPLACE" && imp.safetyBackupDownloaded;
        btn.disabled = !ok;
      }
      return;
    }
    if (e.target.closest("#inspectorForm") && state.inspector) {
      state.inspector.dirty = true;
    }
  });

  document.addEventListener("change", async e => {
    if (e.target.id === "monthPicker" && e.target.value) {
      state.month = e.target.value;
      state.ledgerPage = 1;
      if (state.month < state.bootWindow.startMonth) await ensureFullHistory();
      renderAll();
      return;
    }
    if (e.target.id === "ledgerCatSelect") {
      state.ledgerCategory = e.target.value;
      state.ledgerPage = 1;
      renderMain();
      return;
    }
    if (e.target.id === "ledgerSortSelect") {
      state.ledgerSort = e.target.value;
      state.ledgerPage = 1;
      renderMain();
      return;
    }
    if (e.target.id === "reportCatSelect") {
      state.reportCategory = e.target.value;
      renderMain();
      return;
    }
    if (e.target.id === "coreRangeSelect") {
      state.coreRange = parseInt(e.target.value, 10) || 6;
      renderMain();
      return;
    }
    if (e.target.matches?.("[data-cat-type]")) {
      const cat = state.category_data.find(c => c.id === e.target.dataset.catType);
      if (!cat) return;
      const sub = e.target.dataset.sub;
      const prev = (cat.types && typeof cat.types === "object" && !Array.isArray(cat.types)) ? { ...cat.types } : {};
      const types = { ...prev, [sub]: e.target.value };
      try {
        await api.update("category_data", cat.id, { types });
        cat.types = types;
        showToast(`${sub}: ${SPEND_TYPE_LABELS[e.target.value]}`, "ok");
      } catch (err) {
        e.target.value = spendType({ [cat.name]: prev }, cat.name, sub);
        handleApiError(err, "Saving type failed");
      }
      return;
    }
    if (e.target.id === "insCategory" && state.inspector?.kind === "transaction") {
      const cat = state.category_data.find(c => c.name === e.target.value);
      const list = $("#insSubList");
      if (list) list.innerHTML = (cat?.subcategories || []).map(s => `<option value="${esc(s)}"></option>`).join("");
      return;
    }
    if (e.target.id === "importFileInput" && e.target.files?.[0]) {
      await handleImportFile(e.target.files[0]);
      return;
    }
    if (e.target.name === "impMode") {
      state.importState.mode = e.target.value;
      renderMain();
      return;
    }
    if (e.target.id === "impConfirmIntraDup") {
      state.importState.confirmIntraFileDuplicates = e.target.checked;
      recomputeImportPlan();
      renderMain();
      return;
    }
    if (e.target.dataset.impMapCat) {
      if (e.target.value) {
        state.importState.mappings.categories[e.target.dataset.impMapCat] = e.target.value;
        recomputeImportPlan();
        renderMain();
      }
      return;
    }
    if (e.target.dataset.impMapPerson) {
      if (e.target.value) {
        state.importState.mappings.people[e.target.dataset.impMapPerson] = e.target.value;
        recomputeImportPlan();
        renderMain();
      }
      return;
    }
  });

  // Drag & Drop for Importer
  document.addEventListener("dragover", e => {
    const dz = e.target.closest("#importDropzone");
    if (dz) { e.preventDefault(); dz.classList.add("dragover"); }
  });
  document.addEventListener("dragleave", e => {
    const dz = e.target.closest("#importDropzone");
    if (dz) dz.classList.remove("dragover");
  });
  document.addEventListener("drop", async e => {
    const dz = e.target.closest("#importDropzone");
    if (dz) {
      e.preventDefault();
      dz.classList.remove("dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) await handleImportFile(file);
    }
  });

  // Keyboard shortcuts: Esc closes Inspector/Modal; Cmd+Enter / Ctrl+Enter triggers Save & Add Another
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      if (state.inspector) closeInspector();
      $("#modalBackdrop").classList.add("hidden");
      $("#shaderMenu").classList.add("hidden");
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && state.inspector) {
      e.preventDefault();
      saveInspector({ addAnother: state.inspector.kind !== "budget" });
    }
  });

  // Visibilitychange revalidation after >2 min idle without clobbering a dirty open Inspector (§6.6)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      state.lastHiddenAt = Date.now();
    } else if (state.lastHiddenAt && Date.now() - state.lastHiddenAt > 120_000) {
      state.lastHiddenAt = null;
      if (!state.inspector?.dirty) {
        loadData();
      }
    }
  });
}

function armSettingsDelete(key) {
  clearTimeout(state.armedDeleteTimer);
  state.armedDeleteKey = key;
  renderMain();
  state.armedDeleteTimer = setTimeout(() => {
    if (state.armedDeleteKey === key) {
      state.armedDeleteKey = null;
      renderMain();
    }
  }, 5000);
}

// ===== Boot =====
(async function boot() {
  bindEvents();
  await initShaders();
  await loadData({ fullHistory: false });
})();
