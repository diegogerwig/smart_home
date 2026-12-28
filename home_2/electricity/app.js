import Chart from "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/auto/+esm";
import { saveSso, clearSso, trySsoUnlock } from "../../shared/auth.js?v=soft2";

const STORAGE_KEY = "smart_home_2_electricity_key_v1";
const TARIFF_STORAGE_KEY = "smart_home_2_electricity_tariff_v1";
const DATA_URL = "./data/electricity.enc.json";

const COLORS = {
  P1: "#df8686",
  P2: "#e0bb6e",
  P3: "#6fc4a0",
  total: "#72acd9",
};

// Valores genéricos de ejemplo (sin impuestos). Ajusta tu tarifa en el panel; se guarda solo en localStorage.
const DEFAULT_TARIFF = {
  p1: 0.15,
  p2: 0.15,
  p3: 0.15,
  kwP1: 3.45,
  kwP2: 3.45,
  pkP1: 0.08,
  pkP2: 0.02,
  bono: 0.025,
  rent: 0.027,
  extra: 0,
  iee: 5.11269632,
  iva: 21,
  billingDay: 1,
  // Escenario alternativo de ejemplo para el simulador
  simP1: 0.2,
  simP2: 0.14,
  simP3: 0.09,
  simKwP1: 3.0,
  simKwP2: 3.0,
  simExtra: 0,
};

const FIXED_HOLIDAYS = new Set([
  "01-01", "01-06", "05-01", "08-15", "10-12", "11-01", "12-06", "12-08", "12-25",
]);

const $ = (id) => document.getElementById(id);

const state = {
  aesKey: null,
  remember: false,
  supply: {},
  days: [],
  daysByDate: new Map(),
  maxPower: [],
  lastSync: null,
  selectedPeriods: new Set(["P1", "P2", "P3"]),
  preset: "30",
  groupBy: "day",
  metric: "kwh",
  stackBy: "period",
  dateFrom: "",
  dateTo: "",
  hourlyDate: "",
  tariff: loadTariff(),
  charts: { main: null, donut: null, maxpower: null, hourly: null },
};

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fixMojibake(str) {
  const text = String(str ?? "");
  if (!text || !/[ÃÂ]/.test(text)) return text;
  try {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code > 255) return text;
      bytes[i] = code;
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return decoded || text;
  } catch {
    return text;
  }
}

function showView(name) {
  for (const id of ["view-login", "view-nodata", "view-dashboard"]) {
    $(id).classList.toggle("hidden", id !== `view-${name}`);
  }
}

function showToast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 3200);
}

// --- Web Crypto (AES-256-GCM + PBKDF2-SHA256) ---
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function deriveKey(username, password, saltBytes, iterations) {
  const secret = new TextEncoder().encode(`${username.trim().toLowerCase()}:${password}`);
  const baseKey = await crypto.subtle.importKey("raw", secret, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    true,
    ["decrypt"]
  );
}

async function exportKeyB64(aesKey) {
  return bytesToB64(new Uint8Array(await crypto.subtle.exportKey("raw", aesKey)));
}

async function importKeyB64(b64) {
  return crypto.subtle.importKey("raw", b64ToBytes(b64), { name: "AES-GCM" }, false, ["decrypt"]);
}

async function fetchEnvelope() {
  const resp = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`HTTP ${resp.status} al descargar datos`);
  return resp.json();
}

async function decryptEnvelope(envelope, aesKey) {
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64ToBytes(envelope.iv) },
    aesKey,
    b64ToBytes(envelope.ct)
  );
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

function clearSavedKey() {
  sessionStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(STORAGE_KEY);
}

// --- Tariff storage & calculations ---
function loadTariff() {
  try {
    const raw = localStorage.getItem(TARIFF_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TARIFF };
    return { ...DEFAULT_TARIFF, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_TARIFF };
  }
}

function saveTariff(cfg) {
  localStorage.setItem(TARIFF_STORAGE_KEY, JSON.stringify(cfg));
}

function dailyFixedCost(cfg, useSim = false) {
  const kwP1 = useSim ? cfg.simKwP1 : cfg.kwP1;
  const kwP2 = useSim ? cfg.simKwP2 : cfg.kwP2;
  const extra = useSim ? cfg.simExtra : cfg.extra;
  const ieeMult = 1 + (cfg.iee || 0) / 100;
  const ivaMult = 1 + (cfg.iva || 0) / 100;
  const powerAndBono = (kwP1 * cfg.pkP1 + kwP2 * cfg.pkP2 + cfg.bono) * ieeMult;
  const rentAndExtra = cfg.rent + extra / 30.4375;
  return (powerAndBono + rentAndExtra) * ivaMult;
}

function energyCost(p1Kwh, p2Kwh, p3Kwh, cfg, useSim = false) {
  const r1 = useSim ? cfg.simP1 : cfg.p1;
  const r2 = useSim ? cfg.simP2 : cfg.p2;
  const r3 = useSim ? cfg.simP3 : cfg.p3;
  const mult = (1 + (cfg.iee || 0) / 100) * (1 + (cfg.iva || 0) / 100);
  return {
    p1: p1Kwh * r1 * mult,
    p2: p2Kwh * r2 * mult,
    p3: p3Kwh * r3 * mult,
    total: (p1Kwh * r1 + p2Kwh * r2 + p3Kwh * r3) * mult,
  };
}

// --- Date & 2.0TD helpers ---
function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseIso(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function addDays(iso, delta) {
  const d = parseIso(iso);
  d.setDate(d.getDate() + delta);
  return isoDate(d);
}

function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const el = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * el) / 451);
  const month = Math.floor((h + el - 7 * m + 114) / 31);
  const day = ((h + el - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

function isNationalHoliday(iso) {
  if (FIXED_HOLIDAYS.has(iso.slice(5))) return true;
  const year = Number(iso.slice(0, 4));
  const gf = easterSunday(year);
  gf.setDate(gf.getDate() - 2);
  return isoDate(gf) === iso;
}

function period20td(iso, hourIdx) {
  const d = parseIso(iso);
  const wd = d.getDay(); // 0=dom, 6=sáb
  if (wd === 0 || wd === 6 || isNationalHoliday(iso)) return "P3";
  if (hourIdx < 8) return "P3";
  if ((hourIdx >= 10 && hourIdx < 14) || (hourIdx >= 18 && hourIdx < 22)) return "P1";
  return "P2";
}

function weekStartIso(iso) {
  const d = parseIso(iso);
  const day = (d.getDay() + 6) % 7; // Lunes = 0
  d.setDate(d.getDate() - day);
  return isoDate(d);
}

function fmtNum(v, dec = 2) {
  return Number(v || 0).toLocaleString("es-ES", {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
}

function fmtEur(v) {
  return `${fmtNum(v, 2)} €`;
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${isoDate(d)} ${hh}:${mm}`;
}

// --- Selector de fecha (siempre YYYY-MM-DD) ---
const CAL_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>`;
const MONTHS_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const WEEKDAYS_ES = ["Lu", "Ma", "Mi", "Ju", "Vi", "Sá", "Do"];
const dp = { el: null, trigger: null, viewYear: 2026, viewMonth: 0, value: "", onSelect: null };

function setDateTrigger(id, value) {
  const btn = $(id);
  if (!btn) return;
  btn.dataset.value = value || "";
  btn.innerHTML = `<span>${escapeHtml(value || "yyyy-mm-dd")}</span>${CAL_ICON}`;
}

function closeDatePicker() {
  dp.el?.remove();
  dp.el = null;
  dp.trigger?.classList.remove("open");
  dp.trigger = null;
}

function positionDatePicker(trigger, pop) {
  const r = trigger.getBoundingClientRect();
  const pw = pop.offsetWidth || 268;
  const ph = pop.offsetHeight || 290;
  let left = r.left;
  if (left + pw > window.innerWidth - 12) left = Math.max(12, r.right - pw);
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 12) top = Math.max(12, r.top - ph - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function renderDatePicker() {
  if (!dp.el) return;
  const todayStr = isoDate(new Date());
  const first = new Date(dp.viewYear, dp.viewMonth, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const gridStart = new Date(dp.viewYear, dp.viewMonth, 1 - startOffset);

  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const str = isoDate(d);
    const cls = ["dp-day"];
    if (d.getMonth() !== dp.viewMonth) cls.push("outside");
    if (str === todayStr) cls.push("today");
    if (str === dp.value) cls.push("selected");
    if (state.daysByDate.has(str)) cls.push("has-data");
    cells.push(`<button type="button" class="${cls.join(" ")}" data-date="${str}">${d.getDate()}</button>`);
  }

  dp.el.innerHTML = `
    <div class="dp-head">
      <button type="button" class="dp-nav" data-dir="-1" aria-label="Mes anterior">‹</button>
      <span class="dp-title">${MONTHS_ES[dp.viewMonth]} ${dp.viewYear}</span>
      <button type="button" class="dp-nav" data-dir="1" aria-label="Mes siguiente">›</button>
    </div>
    <div class="dp-grid">
      ${WEEKDAYS_ES.map((w) => `<span class="dp-wd">${w}</span>`).join("")}
      ${cells.join("")}
    </div>
    <div class="dp-foot">
      <button type="button" class="dp-today-btn" data-today="1">Hoy</button>
    </div>
  `;
  positionDatePicker(dp.trigger, dp.el);
}

function openDatePicker(trigger, currentValue, onSelect) {
  if (dp.trigger === trigger) {
    closeDatePicker();
    return;
  }
  closeDatePicker();
  const ref = /^\d{4}-\d{2}-\d{2}$/.test(currentValue) ? parseIso(currentValue) : new Date();
  dp.trigger = trigger;
  dp.value = currentValue || "";
  dp.viewYear = ref.getFullYear();
  dp.viewMonth = ref.getMonth();
  dp.onSelect = onSelect;
  trigger.classList.add("open");

  const pop = document.createElement("div");
  pop.className = "dp-popover";
  pop.addEventListener("click", (e) => {
    const nav = e.target.closest(".dp-nav");
    if (nav) {
      dp.viewMonth += Number(nav.dataset.dir);
      if (dp.viewMonth < 0) { dp.viewMonth = 11; dp.viewYear -= 1; }
      if (dp.viewMonth > 11) { dp.viewMonth = 0; dp.viewYear += 1; }
      renderDatePicker();
      return;
    }
    if (e.target.closest("[data-today]")) {
      dp.onSelect(isoDate(new Date()));
      closeDatePicker();
      return;
    }
    const dayBtn = e.target.closest(".dp-day");
    if (dayBtn) {
      dp.onSelect(dayBtn.dataset.date);
      closeDatePicker();
    }
  });
  document.body.appendChild(pop);
  dp.el = pop;
  renderDatePicker();
}

// --- Filtering & Grouping ---
function applyPreset(preset) {
  state.preset = preset;
  const latest = state.days.length ? state.days[state.days.length - 1].date : isoDate(new Date());
  const earliest = state.days.length ? state.days[0].date : latest;

  if (preset === "all") {
    state.dateFrom = earliest;
    state.dateTo = latest;
  } else if (preset === "this-month") {
    state.dateFrom = `${latest.slice(0, 7)}-01`;
    state.dateTo = latest;
  } else if (preset === "last-month") {
    const d = parseIso(latest);
    const first = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    const last = new Date(d.getFullYear(), d.getMonth(), 0);
    state.dateFrom = isoDate(first);
    state.dateTo = isoDate(last);
  } else if (preset === "cycle") {
    const bDay = Math.max(1, Math.min(28, Number(state.tariff.billingDay) || 24));
    const d = parseIso(latest);
    const start = d.getDate() >= bDay
      ? new Date(d.getFullYear(), d.getMonth(), bDay)
      : new Date(d.getFullYear(), d.getMonth() - 1, bDay);
    state.dateFrom = isoDate(start);
    state.dateTo = latest;
  } else {
    const n = Number(preset) || 30;
    state.dateFrom = addDays(latest, -(n - 1));
    state.dateTo = latest;
  }

  setDateTrigger("date-from", state.dateFrom);
  setDateTrigger("date-to", state.dateTo);
  for (const btn of document.querySelectorAll("#preset-buttons .seg-btn")) {
    btn.classList.toggle("active", btn.dataset.preset === preset);
  }
  renderAll();
}

function getFilteredDays() {
  return state.days.filter((d) => (!state.dateFrom || d.date >= state.dateFrom) && (!state.dateTo || d.date <= state.dateTo));
}

function groupDays(days) {
  const map = new Map();
  for (const d of days) {
    const key = state.groupBy === "month"
      ? d.date.slice(0, 7)
      : state.groupBy === "week"
        ? weekStartIso(d.date)
        : d.date;
    let g = map.get(key);
    if (!g) {
      g = { key, p1: 0, p2: 0, p3: 0, daysCount: 0, sampleDate: d.date };
      map.set(key, g);
    }
    g.p1 += Number(d.p1_kwh || 0);
    g.p2 += Number(d.p2_kwh || 0);
    g.p3 += Number(d.p3_kwh || 0);
    g.daysCount += 1;
    g.sampleDate = d.date;
  }
  return Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
}

// --- Rendering ---
function renderHeader() {
  const s = state.supply || {};
  const badge = $("badge-supply");
  if (s.distributor || s.cups_masked) {
    const fullInfo = [fixMojibake(s.distributor), fixMojibake(s.tariff), s.cups_masked].filter(Boolean).join(" · "); badge.textContent = s.cups_masked || fixMojibake(s.distributor) || ""; badge.title = fullInfo;
    badge.classList.remove("hidden");
  }
  const ls = state.lastSync || {};
  const statusEl = $("sync-status");
  if (ls.finished_at) {
    const latestDay = state.days.length ? state.days[state.days.length - 1].date : "—";
    statusEl.textContent = `Última sincronización: ${fmtDateTime(ls.finished_at)} · Último dato: ${latestDay} (${state.days.length} días)`;
  } else {
    statusEl.textContent = `${state.days.length} días cargados`;
  }
}

function renderKpis(days) {
  const cfg = state.tariff;
  const grid = $("kpi-grid");
  const n = days.length;
  if (!n) {
    grid.innerHTML = "";
    return;
  }

  let p1 = 0, p2 = 0, p3 = 0;
  for (const d of days) {
    p1 += Number(d.p1_kwh || 0);
    p2 += Number(d.p2_kwh || 0);
    p3 += Number(d.p3_kwh || 0);
  }
  const totalKwh = p1 + p2 + p3;
  const avgKwh = totalKwh / n;

  const eCost = energyCost(p1, p2, p3, cfg, false);
  const fCost = dailyFixedCost(cfg, false) * n;
  const totalEur = eCost.total + fCost;
  const avgEur = totalEur / n;
  const estMonthEur = avgEur * 30;

  // Pico de potencia últimos 12 meses
  let maxP1 = 0, maxP2 = 0;
  for (const mp of state.maxPower.slice(-24)) {
    const kw = Number(mp.max_power_kw || 0);
    if (mp.period === "P1" && kw > maxP1) maxP1 = kw;
    if (mp.period === "P2" && kw > maxP2) maxP2 = kw;
  }

  const lastDay = days[days.length - 1];
  const lastCost = energyCost(lastDay.p1_kwh, lastDay.p2_kwh, lastDay.p3_kwh, cfg).total + dailyFixedCost(cfg);

  grid.innerHTML = `
    <article class="kpi-card">
      <span class="kpi-label">Consumo en el periodo (${n} d)</span>
      <span class="kpi-value">${fmtNum(totalKwh, 1)} kWh</span>
      <span class="kpi-sub">Media: ${fmtNum(avgKwh, 2)} kWh/día</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Coste total estimado</span>
      <span class="kpi-value">${fmtEur(totalEur)}</span>
      <span class="kpi-sub">Energía ${fmtEur(eCost.total)} · Fijos ${fmtEur(fCost)} · ${fmtEur(avgEur)}/día</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Proyección mensual (30 d)</span>
      <span class="kpi-value">${fmtEur(estMonthEur)}</span>
      <span class="kpi-sub">~${fmtNum(avgKwh * 30, 0)} kWh/mes al ritmo actual</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Último día (${escapeHtml(lastDay.date)})</span>
      <span class="kpi-value">${fmtNum(lastDay.total_kwh, 2)} kWh</span>
      <span class="kpi-sub">Coste est.: ${fmtEur(lastCost)} · ${escapeHtml(lastDay.obtain_method || "Real")}</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Pico de potencia (maxímetro)</span>
      <span class="kpi-value">${maxP1 || maxP2 ? `${fmtNum(Math.max(maxP1, maxP2), 2)} kW` : "—"}</span>
      <span class="kpi-sub">P1: ${maxP1 ? fmtNum(maxP1, 2) : "—"} / ${fmtNum(cfg.kwP1, 1)} kW · P2: ${maxP2 ? fmtNum(maxP2, 2) : "—"} / ${fmtNum(cfg.kwP2, 1)} kW</span>
    </article>
  `;
}

function renderMainChart(days) {
  const groups = groupDays(days);
  const labels = groups.map((g) => g.key);
  const isEur = state.metric === "eur";
  const cfg = state.tariff;
  const sel = state.selectedPeriods;

  $("main-chart-title").textContent = isEur ? "Coste de energía estimado (€, con impuestos)" : "Consumo eléctrico (kWh)";

  const valFor = (g, p) => {
    if (!sel.has(p)) return 0;
    const kwh = p === "P1" ? g.p1 : p === "P2" ? g.p2 : g.p3;
    if (!isEur) return Number(kwh.toFixed(3));
    const ec = energyCost(p === "P1" ? kwh : 0, p === "P2" ? kwh : 0, p === "P3" ? kwh : 0, cfg);
    return Number(ec.total.toFixed(3));
  };

  let datasets;
  if (state.stackBy === "total") {
    datasets = [{
      label: isEur ? "Coste energía (€)" : "Consumo (kWh)",
      data: groups.map((g) => Number((valFor(g, "P1") + valFor(g, "P2") + valFor(g, "P3")).toFixed(3))),
      backgroundColor: COLORS.total,
      borderRadius: 4,
    }];
  } else {
    datasets = [
      { label: "P3 Valle", data: groups.map((g) => valFor(g, "P3")), backgroundColor: COLORS.P3, stack: "s" },
      { label: "P2 Llano", data: groups.map((g) => valFor(g, "P2")), backgroundColor: COLORS.P2, stack: "s" },
      { label: "P1 Punta", data: groups.map((g) => valFor(g, "P1")), backgroundColor: COLORS.P1, stack: "s", borderRadius: { topLeft: 4, topRight: 4 } },
    ].filter((ds) => {
      if (ds.label.startsWith("P1")) return sel.has("P1");
      if (ds.label.startsWith("P2")) return sel.has("P2");
      return sel.has("P3");
    });
  }

  state.charts.main?.destroy();
  state.charts.main = new Chart($("chart-main"), {
    type: "bar",
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      onClick: (_, elements) => {
        if (!elements.length) return;
        const g = groups[elements[0].index];
        if (g?.sampleDate) {
          state.hourlyDate = g.sampleDate;
          setDateTrigger("hourly-date", g.sampleDate);
          renderHourlyChart();
          $("chart-hourly").scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      },
      plugins: {
        legend: { labels: { color: "#cedce3", boxWidth: 11 } },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.dataset.label}: ${fmtNum(ctx.parsed.y, 2)} ${isEur ? "€" : "kWh"}`,
          },
        },
      },
      scales: {
        x: {
          stacked: state.stackBy === "period",
          ticks: {
            color: "#a2b8c4",
            autoSkip: labels.length > 45,
            maxRotation: labels.length > 16 ? 45 : 0,
            minRotation: labels.length > 16 ? 45 : 0,
            font: { size: 10 },
            callback(_, idx) {
              const v = labels[idx] || "";
              if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
              const rm = ["I","II","III","IV","V","VI","VII","VIII","IX","X","XI","XII"][Number(v.slice(5, 7)) - 1] || v.slice(5, 7);
              return `${rm}-${v.slice(8, 10)}`;
            },
          },
          grid: { display: false },
        },
        y: {
          stacked: state.stackBy === "period",
          beginAtZero: true,
          ticks: { color: "#a2b8c4", callback: (v) => (isEur ? `${v} €` : `${v}`) },
          grid: { color: "rgba(205,224,232,0.09)" },
        },
      },
    },
  });
}

function renderDonut(days) {
  let p1 = 0, p2 = 0, p3 = 0;
  for (const d of days) {
    p1 += Number(d.p1_kwh || 0);
    p2 += Number(d.p2_kwh || 0);
    p3 += Number(d.p3_kwh || 0);
  }
  const sum = p1 + p2 + p3 || 1;

  state.charts.donut?.destroy();
  state.charts.donut = new Chart($("chart-donut"), {
    type: "doughnut",
    data: {
      labels: [
        `P1 Punta (${Math.round((p1 / sum) * 100)} %)`,
        `P2 Llano (${Math.round((p2 / sum) * 100)} %)`,
        `P3 Valle (${Math.round((p3 / sum) * 100)} %)`,
      ],
      datasets: [{
        data: [p1, p2, p3].map((v) => Number(v.toFixed(2))),
        backgroundColor: [COLORS.P1, COLORS.P2, COLORS.P3],
        borderColor: "#2d3c48",
        borderWidth: 2,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "62%",
      plugins: {
        legend: { position: "bottom", labels: { color: "#cedce3", padding: 14, boxWidth: 11 } },
        tooltip: {
          callbacks: {
            label: (ctx) => `${fmtNum(ctx.parsed, 2)} kWh (${fmtNum((ctx.parsed / sum) * 100, 1)} %)`,
          },
        },
      },
    },
  });
}

function renderMaxPower() {
  const wrap = $("maxpower-wrap");
  const empty = $("maxpower-empty");
  if (!state.maxPower.length) {
    wrap.classList.add("hidden");
    empty.classList.remove("hidden");
    state.charts.maxpower?.destroy();
    return;
  }
  wrap.classList.remove("hidden");
  empty.classList.add("hidden");

  const months = Array.from(new Set(state.maxPower.map((m) => m.month))).sort().slice(-12);
  const byMP = new Map(state.maxPower.map((m) => [`${m.month}|${m.period}`, m.max_power_kw]));
  const cfg = state.tariff;

  state.charts.maxpower?.destroy();
  state.charts.maxpower = new Chart($("chart-maxpower"), {
    type: "bar",
    data: {
      labels: months,
      datasets: [
        { label: "Máx. P1 (kW)", data: months.map((m) => byMP.get(`${m}|P1`) ?? null), backgroundColor: COLORS.P1, borderRadius: 3 },
        { label: "Máx. P2 (kW)", data: months.map((m) => byMP.get(`${m}|P2`) ?? null), backgroundColor: COLORS.P3, borderRadius: 3 },
        {
          label: `Contratada P1 (${fmtNum(cfg.kwP1, 1)} kW)`,
          data: months.map(() => cfg.kwP1),
          type: "line",
          borderColor: "rgba(239,68,68,0.65)",
          borderDash: [5, 5],
          pointRadius: 0,
          borderWidth: 1.5,
        },
        {
          label: `Contratada P2 (${fmtNum(cfg.kwP2, 1)} kW)`,
          data: months.map(() => cfg.kwP2),
          type: "line",
          borderColor: "rgba(52,211,153,0.65)",
          borderDash: [5, 5],
          pointRadius: 0,
          borderWidth: 1.5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: "bottom", labels: { color: "#cedce3", boxWidth: 10, font: { size: 11 } } } },
      scales: {
        x: { ticks: { color: "#a2b8c4" }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: "#a2b8c4", callback: (v) => `${v} kW` }, grid: { color: "rgba(205,224,232,0.09)" } },
      },
    },
  });
}

function renderHourlyChart() {
  const curIdx = state.days.findIndex((d) => d.date === state.hourlyDate);
  const prevBtn = $("hourly-prev");
  const nextBtn = $("hourly-next");
  if (prevBtn) prevBtn.disabled = curIdx <= 0;
  if (nextBtn) nextBtn.disabled = curIdx < 0 || curIdx >= state.days.length - 1;
  const day = state.daysByDate.get(state.hourlyDate);
  const summary = $("hourly-summary");
  if (!day) {
    summary.innerHTML = `<span class="muted">No hay lecturas guardadas para ${escapeHtml(state.hourlyDate || "esta fecha")}.</span>`;
    state.charts.hourly?.destroy();
    return;
  }

  const hours = Array.isArray(day.hours) && day.hours.length === 24 ? day.hours : new Array(24).fill(0);
  const labels = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);
  const barColors = hours.map((_, h) => COLORS[period20td(day.date, h)]);

  let maxVal = -1, maxH = 0, minVal = Infinity;
  hours.forEach((v, h) => {
    if (v > maxVal) { maxVal = v; maxH = h; }
    if (v < minVal) minVal = v;
  });
  const cost = energyCost(day.p1_kwh, day.p2_kwh, day.p3_kwh, state.tariff).total + dailyFixedCost(state.tariff);

  summary.innerHTML = `
    <span>Total: <strong>${fmtNum(day.total_kwh, 2)} kWh</strong></span>
    <span>Coste est.: <strong>${fmtEur(cost)}</strong></span>
    <span>Hora pico: <strong>${String(maxH).padStart(2, "0")}:00 (${fmtNum(maxVal, 2)} kWh)</strong></span>
    <span>Consumo base mín.: <strong>${fmtNum(minVal === Infinity ? 0 : minVal, 3)} kWh/h</strong></span>
    <span>Tramos: <strong>P1 ${fmtNum(day.p1_kwh, 2)} · P2 ${fmtNum(day.p2_kwh, 2)} · P3 ${fmtNum(day.p3_kwh, 2)}</strong></span>
  `;

  state.charts.hourly?.destroy();
  state.charts.hourly = new Chart($("chart-hourly"), {
    type: "bar",
    data: {
      labels,
      datasets: [{ label: "kWh", data: hours, backgroundColor: barColors, borderRadius: 4 }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => {
              const h = items[0].dataIndex;
              return `${day.date} · ${String(h).padStart(2, "0")}:00–${String(h + 1).padStart(2, "0")}:00 (${period20td(day.date, h)})`;
            },
            label: (ctx) => `${fmtNum(ctx.parsed.y, 3)} kWh`,
          },
        },
      },
      scales: {
        x: { ticks: { color: "#a2b8c4" }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: "#a2b8c4" }, grid: { color: "rgba(205,224,232,0.09)" } },
      },
    },
  });
}

function renderSimulator(days) {
  const cfg = state.tariff;
  const n = days.length;
  const out = $("sim-result");
  const badge = $("sim-badge");
  if (!n) {
    out.textContent = "Selecciona un rango con datos para simular el ahorro.";
    badge.textContent = "";
    return;
  }

  let p1 = 0, p2 = 0, p3 = 0;
  for (const d of days) {
    p1 += Number(d.p1_kwh || 0);
    p2 += Number(d.p2_kwh || 0);
    p3 += Number(d.p3_kwh || 0);
  }
  const curTotal = energyCost(p1, p2, p3, cfg, false).total + dailyFixedCost(cfg, false) * n;
  const simTotal = energyCost(p1, p2, p3, cfg, true).total + dailyFixedCost(cfg, true) * n;
  const diff = curTotal - simTotal;
  const annualDiff = (diff / n) * 365;
  const isSaving = diff >= 0;

  badge.textContent = isSaving ? `Ahorro est.: ${fmtEur(annualDiff)}/año` : `+${fmtEur(-annualDiff)}/año`;
  badge.classList.toggle("ok", isSaving);

  out.innerHTML = `
    <div>En el periodo seleccionado (${n} días):</div>
    <div>· Tarifa actual: <strong>${fmtEur(curTotal)}</strong> · Alternativa: <strong>${fmtEur(simTotal)}</strong></div>
    <div>· Diferencia: <strong class="${isSaving ? "saving" : "cost-up"}">${isSaving ? "-" : "+"}${fmtEur(Math.abs(diff))}</strong>
      (${isSaving ? "ahorro" : "sobrecoste"} anualizado: <strong class="${isSaving ? "saving" : "cost-up"}">${fmtEur(Math.abs(annualDiff))}/año</strong>)
    </div>
  `;
}

function renderTable(days) {
  const tbody = $("detail-tbody");
  const cfg = state.tariff;
  const fixed = dailyFixedCost(cfg);
  const rows = [...days].reverse().map((d) => {
    const cost = energyCost(d.p1_kwh, d.p2_kwh, d.p3_kwh, cfg).total + fixed;
    const isReal = String(d.obtain_method || "Real").toLowerCase() === "real";
    return `
      <tr data-date="${escapeHtml(d.date)}">
        <td class="mono" style="text-align:left">${escapeHtml(d.date)}</td>
        <td class="num">${fmtNum(d.total_kwh, 2)}</td>
        <td class="num">${fmtNum(d.p1_kwh, 2)}</td>
        <td class="num">${fmtNum(d.p2_kwh, 2)}</td>
        <td class="num">${fmtNum(d.p3_kwh, 2)}</td>
        <td class="num">${fmtEur(cost)}</td>
        <td><span class="pill ${isReal ? "pill-real" : "pill-est"}">${isReal ? "Real" : "Estimada"}</span></td>
      </tr>
    `;
  });
  tbody.innerHTML = rows.join("");
}

function renderAll() {
  const days = getFilteredDays();
  $("empty-state").classList.toggle("hidden", days.length > 0);
  renderKpis(days);
  renderMainChart(days);
  renderDonut(days);
  renderMaxPower();
  if (!state.hourlyDate || !state.daysByDate.has(state.hourlyDate)) {
    state.hourlyDate = days.length ? days[days.length - 1].date : (state.days.length ? state.days[state.days.length - 1].date : "");
    setDateTrigger("hourly-date", state.hourlyDate);
  }
  renderHourlyChart();
  renderSimulator(days);
  renderTable(days);
}

// --- Tariff form binding ---
function fillTariffForm() {
  const c = state.tariff;
  const map = {
    "cfg-p1": c.p1, "cfg-p2": c.p2, "cfg-p3": c.p3,
    "cfg-kw-p1": c.kwP1, "cfg-kw-p2": c.kwP2, "cfg-billing-day": c.billingDay,
    "cfg-pk-p1": c.pkP1, "cfg-pk-p2": c.pkP2, "cfg-extra": c.extra,
    "cfg-bono": c.bono, "cfg-rent": c.rent, "cfg-iva": c.iva,
    "sim-p1": c.simP1, "sim-p2": c.simP2, "sim-p3": c.simP3,
    "sim-kw-p1": c.simKwP1, "sim-kw-p2": c.simKwP2, "sim-extra": c.simExtra,
  };
  for (const [id, val] of Object.entries(map)) {
    $(id).value = val;
  }
}

function readTariffForm() {
  const num = (id, fallback) => {
    const v = Number($(id).value);
    return Number.isFinite(v) ? v : fallback;
  };
  return {
    ...state.tariff,
    p1: num("cfg-p1", DEFAULT_TARIFF.p1),
    p2: num("cfg-p2", DEFAULT_TARIFF.p2),
    p3: num("cfg-p3", DEFAULT_TARIFF.p3),
    kwP1: num("cfg-kw-p1", DEFAULT_TARIFF.kwP1),
    kwP2: num("cfg-kw-p2", DEFAULT_TARIFF.kwP2),
    billingDay: Math.max(1, Math.min(28, Math.round(num("cfg-billing-day", DEFAULT_TARIFF.billingDay)))),
    pkP1: num("cfg-pk-p1", DEFAULT_TARIFF.pkP1),
    pkP2: num("cfg-pk-p2", DEFAULT_TARIFF.pkP2),
    extra: num("cfg-extra", DEFAULT_TARIFF.extra),
    bono: num("cfg-bono", DEFAULT_TARIFF.bono),
    rent: num("cfg-rent", DEFAULT_TARIFF.rent),
    iva: num("cfg-iva", DEFAULT_TARIFF.iva),
    simP1: num("sim-p1", DEFAULT_TARIFF.simP1),
    simP2: num("sim-p2", DEFAULT_TARIFF.simP2),
    simP3: num("sim-p3", DEFAULT_TARIFF.simP3),
    simKwP1: num("sim-kw-p1", DEFAULT_TARIFF.simKwP1),
    simKwP2: num("sim-kw-p2", DEFAULT_TARIFF.simKwP2),
    simExtra: num("sim-extra", DEFAULT_TARIFF.simExtra),
  };
}

function exportCsv() {
  const days = getFilteredDays();
  if (!days.length) {
    showToast("No hay datos para exportar.");
    return;
  }
  const cfg = state.tariff;
  const fixed = dailyFixedCost(cfg);
  const header = ["fecha", "total_kwh", "punta_p1_kwh", "llano_p2_kwh", "valle_p3_kwh", "coste_estimado_eur", "lectura"];
  const lines = [header.join(",")];
  for (const d of days) {
    const cost = energyCost(d.p1_kwh, d.p2_kwh, d.p3_kwh, cfg).total + fixed;
    lines.push([d.date, d.total_kwh, d.p1_kwh, d.p2_kwh, d.p3_kwh, cost.toFixed(4), d.obtain_method || "Real"].join(","));
  }
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `home2_electricidad_${state.dateFrom || "inicio"}_${state.dateTo || "fin"}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// --- Load & Auth ---
async function loadAndUnlock(aesKey) {
  const envelope = await fetchEnvelope();
  if (!envelope) {
    showView("nodata");
    return false;
  }
  const data = await decryptEnvelope(envelope, aesKey);
  state.aesKey = aesKey;
  state.supply = data.supply || {};
  state.days = Array.isArray(data.days) ? [...data.days].sort((a, b) => a.date.localeCompare(b.date)) : [];
  state.daysByDate = new Map(state.days.map((d) => [d.date, d]));
  state.maxPower = Array.isArray(data.max_power) ? data.max_power : [];
  state.lastSync = data.last_sync || null;

  fillTariffForm();
  renderHeader();
  applyPreset(state.preset);
  showView("dashboard");
  return true;
}

function bindEvents() {
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("login-error");
    const btn = $("login-submit");
    errEl.classList.add("hidden");
    btn.disabled = true;
    btn.textContent = "Descifrando…";
    try {
      const envelope = await fetchEnvelope();
      if (!envelope) {
        showView("nodata");
        return;
      }
      const user = $("login-user").value;
      const pass = $("login-password").value;
      const key = await deriveKey(user, pass, b64ToBytes(envelope.salt), Number(envelope.iter || 600000));
      await decryptEnvelope(envelope, key);
      const b64 = await exportKeyB64(key);
      if ($("login-remember").checked) {
        localStorage.setItem(STORAGE_KEY, b64);
      } else {
        sessionStorage.setItem(STORAGE_KEY, b64);
      }
      saveSso(user, pass, $("login-remember").checked);
      await loadAndUnlock(key);
    } catch {
      errEl.textContent = "Usuario o contraseña incorrectos.";
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "Desbloquear";
    }
  });

  $("btn-retry-nodata").addEventListener("click", () => location.reload());
  $("btn-refresh").addEventListener("click", async () => {
    if (!state.aesKey) return;
    try {
      await loadAndUnlock(state.aesKey);
      showToast("Datos actualizados.");
    } catch {
      showToast("No se pudieron recargar los datos.");
    }
  });
  $("btn-logout").addEventListener("click", () => {
    clearSavedKey();
    clearSso();
    state.aesKey = null;
    $("login-password").value = "";
    showView("login");
  });

  $("preset-buttons").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (btn?.dataset.preset) applyPreset(btn.dataset.preset);
  });

  $("date-from").addEventListener("click", (e) => {
    openDatePicker(e.currentTarget, state.dateFrom, (val) => {
      state.dateFrom = val;
      setDateTrigger("date-from", val);
      for (const b of document.querySelectorAll("#preset-buttons .seg-btn")) b.classList.remove("active");
      renderAll();
    });
  });
  $("date-to").addEventListener("click", (e) => {
    openDatePicker(e.currentTarget, state.dateTo, (val) => {
      state.dateTo = val;
      setDateTrigger("date-to", val);
      for (const b of document.querySelectorAll("#preset-buttons .seg-btn")) b.classList.remove("active");
      renderAll();
    });
  });

  $("period-chips").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip?.dataset.period) return;
    const p = chip.dataset.period;
    if (state.selectedPeriods.has(p)) {
      if (state.selectedPeriods.size === 1) return;
      state.selectedPeriods.delete(p);
      chip.classList.remove("active");
    } else {
      state.selectedPeriods.add(p);
      chip.classList.add("active");
    }
    renderMainChart(getFilteredDays());
  });

  $("group-buttons").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn?.dataset.group) return;
    state.groupBy = btn.dataset.group;
    for (const b of document.querySelectorAll("#group-buttons .seg-btn")) b.classList.toggle("active", b === btn);
    renderMainChart(getFilteredDays());
  });

  $("metric-buttons").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn?.dataset.metric) return;
    state.metric = btn.dataset.metric;
    for (const b of document.querySelectorAll("#metric-buttons .seg-btn")) b.classList.toggle("active", b === btn);
    renderMainChart(getFilteredDays());
  });

  $("stack-buttons").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn?.dataset.stack) return;
    state.stackBy = btn.dataset.stack;
    for (const b of document.querySelectorAll("#stack-buttons .seg-btn")) b.classList.toggle("active", b === btn);
    renderMainChart(getFilteredDays());
  });

  $("hourly-date").addEventListener("click", (e) => {
    openDatePicker(e.currentTarget, state.hourlyDate, (val) => {
      state.hourlyDate = val;
      setDateTrigger("hourly-date", val);
      renderHourlyChart();
    });
  });
  const stepHourly = (delta) => {
    const idx = state.days.findIndex((d) => d.date === state.hourlyDate);
    const target = state.days[idx + delta];
    if (!target) return;
    state.hourlyDate = target.date;
    setDateTrigger("hourly-date", target.date);
    renderHourlyChart();
  };
  $("hourly-prev")?.addEventListener("click", () => stepHourly(-1));
  $("hourly-next")?.addEventListener("click", () => stepHourly(1));

  document.addEventListener("click", (e) => {
    if (dp.el && !dp.el.contains(e.target) && !dp.trigger?.contains(e.target)) closeDatePicker();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDatePicker();
  });

  $("detail-tbody").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-date]");
    if (!tr) return;
    state.hourlyDate = tr.dataset.date;
    setDateTrigger("hourly-date", state.hourlyDate);
    renderHourlyChart();
    $("chart-hourly").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });

  $("btn-save-tariff").addEventListener("click", () => {
    state.tariff = readTariffForm();
    saveTariff(state.tariff);
    renderAll();
    showToast("Tarifa guardada en este navegador.");
  });

  $("btn-reset-tariff").addEventListener("click", () => {
    state.tariff = { ...DEFAULT_TARIFF };
    localStorage.removeItem(TARIFF_STORAGE_KEY);
    fillTariffForm();
    renderAll();
    showToast("Valores restaurados.");
  });

  $("btn-export-csv").addEventListener("click", exportCsv);
}

async function init() {
  bindEvents();
  const saved = sessionStorage.getItem(STORAGE_KEY) || localStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      const key = await importKeyB64(saved);
      await loadAndUnlock(key);
      return;
    } catch {
      clearSavedKey();
    }
  }
  try {
    const env = await fetchEnvelope();
    if (!env) { showView("nodata"); return; }
    const ssoRes = await trySsoUnlock(env, STORAGE_KEY);
    if (ssoRes) {
      await loadAndUnlock(ssoRes.key);
      return;
    }
    showView("login");
  } catch {
    showView("login");
  }
}

init();
