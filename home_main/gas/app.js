import Chart from "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/auto/+esm";
import { saveSso, clearSso, trySsoUnlock } from "../../shared/auth.js?v=soft2";

const STORAGE_KEY = "smart_home_main_gas_key_v1";
const READING_KEY = "smart_home_main_gas_reading_v1";
const DATA_URL = "./data/gas.enc.json";

const $ = (id) => document.getElementById(id);

const state = {
  bills: [],
  updatedAt: null,
  years: 2,
  metric: "kwh",
  charts: { main: null, price: null, annual: null },
};

function showView(name) {
  for (const id of ["view-login", "view-nodata", "view-dashboard"]) {
    $(id).classList.toggle("hidden", id !== `view-${name}`);
  }
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 3000);
}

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

async function deriveKey(user, pass, salt, iter) {
  const secret = new TextEncoder().encode(`${user.trim().toLowerCase()}:${pass}`);
  const baseKey = await crypto.subtle.importKey("raw", secret, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    true,
    ["decrypt"]
  );
}

async function fetchEnvelope() {
  const resp = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function decryptEnvelope(env, key) {
  const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(env.iv) }, key, b64ToBytes(env.ct));
  return JSON.parse(new TextDecoder().decode(buf));
}

function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${isoDate(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtNum(v, dec = 2) {
  return Number(v || 0).toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtEur(v) {
  return `${fmtNum(v, 2)} €`;
}

function getFilteredBills() {
  if (!state.years || !state.bills.length) return state.bills;
  const last = state.bills[state.bills.length - 1].end_date;
  const [y, m, d] = last.split("-").map(Number);
  const cutoff = isoDate(new Date(y - state.years, m - 1, d));
  return state.bills.filter((b) => b.end_date >= cutoff);
}

function renderHeader() {
  const last = state.bills[state.bills.length - 1];
  const badge = $("badge-tariff");
  if (last?.tariff) {
    badge.textContent = last.tariff;
    badge.classList.remove("hidden");
  }
  $("sync-status").textContent = `Actualizado: ${fmtDateTime(state.updatedAt)} · Última factura: ${last?.end_date || "—"} (${state.bills.length} facturas)`;
}

function renderKpis(bills) {
  const grid = $("kpi-grid");
  if (!bills.length) { grid.innerHTML = ""; return; }
  const sumKwh = bills.reduce((a, b) => a + Number(b.kwh || 0), 0);
  const sumM3 = bills.reduce((a, b) => a + Number(b.m3 || 0), 0);
  const sumEur = bills.reduce((a, b) => a + Number(b.total_eur || 0), 0);
  const sumDays = bills.reduce((a, b) => a + Number(b.days || 0), 0) || 1;
  const effPrice = sumKwh > 0 ? sumEur / sumKwh : 0;
  const last = bills[bills.length - 1];

  grid.innerHTML = `
    <article class="kpi-card">
      <span class="kpi-label">Consumo (${bills.length} facturas)</span>
      <span class="kpi-value">${fmtNum(sumKwh, 0)} kWh</span>
      <span class="kpi-sub">${fmtNum(sumM3, 0)} m³ · Media ${fmtNum(sumKwh / sumDays, 1)} kWh/día</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Coste total</span>
      <span class="kpi-value">${fmtEur(sumEur)}</span>
      <span class="kpi-sub">Media ${fmtEur(sumEur / sumDays)}/día · ~${fmtEur((sumEur / sumDays) * 30.44)}/mes</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Precio efectivo (todo incl.)</span>
      <span class="kpi-value">${fmtNum(effPrice, 4)} €/kWh</span>
      <span class="kpi-sub">Fijo + energía + impuestos</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Última factura (${last.end_date})</span>
      <span class="kpi-value">${fmtEur(last.total_eur)}</span>
      <span class="kpi-sub">${fmtNum(last.kwh, 0)} kWh (${fmtNum(last.m3, 0)} m³) · ${last.days} días</span>
    </article>
  `;
}

function renderMainChart(bills) {
  const labels = bills.map((b) => b.end_date);
  const m = state.metric;
  const titles = {
    kwh: "Consumo por factura (kWh)",
    m3: "Consumo por factura (m³)",
    eur: "Coste por factura (€, desglosado)",
    kwh_day: "Consumo medio diario por factura (kWh/día)",
  };
  $("main-title").textContent = titles[m];

  let datasets;
  let stacked = false;
  if (m === "eur") {
    stacked = true;
    datasets = [
      { label: "Fijo + alquiler", data: bills.map((b) => Number(((b.fixed_eur || 0) + (b.services_eur || 0)).toFixed(2))), backgroundColor: "#7a92a1", stack: "s" },
      { label: "Energía", data: bills.map((b) => Number((b.variable_eur || 0).toFixed(2))), backgroundColor: "#e0bb6e", stack: "s" },
      { label: "Impuestos", data: bills.map((b) => Number(((b.gas_tax_eur || 0) + (b.iva_eur || 0)).toFixed(2))), backgroundColor: "#df8686", stack: "s", borderRadius: { topLeft: 4, topRight: 4 } },
    ];
  } else {
    datasets = [{
      label: m === "m3" ? "m³" : m === "kwh_day" ? "kWh/día" : "kWh",
      data: bills.map((b) => {
        if (m === "m3") return Number((b.m3 || 0).toFixed(2));
        if (m === "kwh_day") return Number(((b.kwh || 0) / (b.days || 1)).toFixed(2));
        return Number((b.kwh || 0).toFixed(1));
      }),
      backgroundColor: "#e0bb6e",
      borderRadius: 4,
    }];
  }

  state.charts.main?.destroy();
  state.charts.main = new Chart($("chart-main"), {
    type: "bar",
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: stacked, labels: { color: "#cedce3", boxWidth: 11 } } },
      scales: {
        x: { stacked, ticks: { color: "#a2b8c4", maxRotation: 45 }, grid: { display: false } },
        y: { stacked, beginAtZero: true, ticks: { color: "#a2b8c4" }, grid: { color: "rgba(205,224,232,0.09)" } },
      },
    },
  });
}

function renderPriceChart(bills) {
  const valid = bills.filter((b) => Number(b.kwh || 0) > 20);
  state.charts.price?.destroy();
  state.charts.price = new Chart($("chart-price"), {
    type: "line",
    data: {
      labels: valid.map((b) => b.end_date),
      datasets: [
        {
          label: "Total incl. (€/kWh)",
          data: valid.map((b) => Number((b.total_eur / b.kwh).toFixed(4))),
          borderColor: "#e0bb6e",
          backgroundColor: "rgba(245,158,11,0.12)",
          tension: 0.25,
          pointRadius: 2.5,
        },
        {
          label: "Solo energía sin IVA (€/kWh)",
          data: valid.map((b) => Number(((b.variable_eur || 0) / b.kwh).toFixed(4))),
          borderColor: "#72acd9",
          tension: 0.25,
          pointRadius: 2,
          borderDash: [4, 4],
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: "bottom", labels: { color: "#cedce3", boxWidth: 11 } } },
      scales: {
        x: { ticks: { color: "#a2b8c4", maxTicksLimit: 8 }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: "#a2b8c4" }, grid: { color: "rgba(205,224,232,0.09)" } },
      },
    },
  });
}

function renderAnnualChart() {
  const byYear = new Map();
  for (const b of state.bills) {
    const yr = b.end_date.slice(0, 4);
    const cur = byYear.get(yr) || { kwh: 0, eur: 0 };
    cur.kwh += Number(b.kwh || 0);
    cur.eur += Number(b.total_eur || 0);
    byYear.set(yr, cur);
  }
  const years = Array.from(byYear.keys()).sort();

  state.charts.annual?.destroy();
  state.charts.annual = new Chart($("chart-annual"), {
    type: "bar",
    data: {
      labels: years,
      datasets: [
        { label: "kWh", data: years.map((y) => Math.round(byYear.get(y).kwh)), backgroundColor: "rgba(245,158,11,0.75)", borderRadius: 4, yAxisID: "y" },
        { label: "Coste (€)", data: years.map((y) => Number(byYear.get(y).eur.toFixed(0))), type: "line", borderColor: "#6fc4a0", backgroundColor: "#6fc4a0", tension: 0.2, yAxisID: "y1" },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: "bottom", labels: { color: "#cedce3", boxWidth: 11 } } },
      scales: {
        x: { ticks: { color: "#a2b8c4" }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: "#a2b8c4" }, grid: { color: "rgba(205,224,232,0.09)" } },
        y1: { position: "right", beginAtZero: true, ticks: { color: "#6fc4a0", callback: (v) => `${v} €` }, grid: { drawOnChartArea: false } },
      },
    },
  });
}

function renderTable(bills) {
  const rows = [...bills].reverse().map((b) => {
    const kwhDay = (b.kwh || 0) / (b.days || 1);
    const taxes = (b.gas_tax_eur || 0) + (b.iva_eur || 0);
    const price = b.kwh > 0 ? b.total_eur / b.kwh : 0;
    const isReal = String(b.reading_type || "Real").toLowerCase() === "real";
    const readingTxt = b.reading_cur != null ? `${fmtNum(b.reading_cur, 0)}` : "—";
    return `
      <tr>
        <td class="mono" style="text-align:left">${b.start_date}</td>
        <td class="mono" style="text-align:left">${b.end_date}</td>
        <td class="num">${b.days}</td>
        <td class="num">${readingTxt}</td>
        <td class="num">${fmtNum(b.m3, 0)}</td>
        <td class="num">${fmtNum(b.kwh, 1)}</td>
        <td class="num">${fmtNum(kwhDay, 1)}</td>
        <td class="num">${fmtNum(b.fixed_eur, 2)}</td>
        <td class="num">${fmtNum(b.variable_eur, 2)}</td>
        <td class="num">${fmtNum(taxes, 2)}</td>
        <td class="num"><strong>${fmtNum(b.total_eur, 2)}</strong></td>
        <td class="num">${fmtNum(price, 4)}</td>
        <td><span class="pill ${isReal ? "pill-real" : "pill-est"}">${isReal ? "Real" : "Estimada"}</span></td>
      </tr>
    `;
  });
  $("detail-tbody").innerHTML = rows.join("");
}

function renderReadingEstimate() {
  const out = $("reading-result");
  const raw = localStorage.getItem(READING_KEY);
  const last = [...state.bills].reverse().find((b) => b.reading_cur != null);
  if (!raw || !last) { out.classList.add("hidden"); return; }
  const { date: rDate, m3: rM3 } = JSON.parse(raw);
  const deltaM3 = Number(rM3) - Number(last.reading_cur);
  if (deltaM3 < 0) {
    out.classList.remove("hidden");
    out.innerHTML = `La lectura introducida (<strong>${rM3} m³</strong>) es menor que la última facturada (<strong>${last.reading_cur} m³</strong> el ${last.end_date}).`;
    return;
  }
  const factor = (last.correction_factor || 1.0527) * (last.pcs || 11.55);
  const estKwh = deltaM3 * factor;
  const effRate = last.kwh > 0 ? last.total_eur / last.kwh : 0.085;
  const estEur = estKwh * effRate;
  const days = Math.max(1, Math.round((new Date(`${rDate}T12:00:00`) - new Date(`${last.end_date}T12:00:00`)) / 86400000));
  out.classList.remove("hidden");
  out.innerHTML = `
    Desde <strong>${last.end_date}</strong> (${fmtNum(last.reading_cur, 0)} m³) hasta <strong>${rDate}</strong> (${fmtNum(rM3, 0)} m³ · ${days} días):
    <strong>+${fmtNum(deltaM3, 0)} m³</strong> (≈ <strong>${fmtNum(estKwh, 0)} kWh</strong>, ${fmtNum(estKwh / days, 1)} kWh/día) ·
    Coste estimado: <strong>${fmtEur(estEur)}</strong> (usando el precio medio de la última factura: ${fmtNum(effRate, 4)} €/kWh).
  `;
}

function renderAll() {
  const bills = getFilteredBills();
  renderKpis(bills);
  renderMainChart(bills);
  renderPriceChart(bills);
  renderAnnualChart();
  renderTable(bills);
  renderReadingEstimate();
}

function exportCsv() {
  const bills = getFilteredBills();
  const header = ["inicio", "fin", "dias", "lectura_anterior_m3", "lectura_actual_m3", "m3", "kwh", "fijo_eur", "variable_eur", "servicios_eur", "impuesto_gas_eur", "iva_eur", "total_eur", "tarifa", "lectura"];
  const lines = [header.join(",")];
  for (const b of bills) {
    lines.push([b.start_date, b.end_date, b.days, b.reading_prev ?? "", b.reading_cur ?? "", b.m3, b.kwh, b.fixed_eur, b.variable_eur, b.services_eur, b.gas_tax_eur, b.iva_eur, b.total_eur, b.tariff || "", b.reading_type || "Real"].join(","));
  }
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `home1_gas_${isoDate(new Date())}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function unlock(key) {
  const env = await fetchEnvelope();
  if (!env) { showView("nodata"); return; }
  const data = await decryptEnvelope(env, key);
  state.bills = Array.isArray(data.bills) ? data.bills : [];
  state.updatedAt = data.updated_at || null;
  $("read-date").value = isoDate(new Date());
  try {
    const saved = JSON.parse(localStorage.getItem(READING_KEY) || "null");
    if (saved) { $("read-date").value = saved.date; $("read-m3").value = saved.m3; }
  } catch {}
  renderHeader();
  renderAll();
  showView("dashboard");
}

function bindEvents() {
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("login-error");
    const btn = $("login-submit");
    err.classList.add("hidden");
    btn.disabled = true;
    btn.textContent = "Descifrando…";
    try {
      const env = await fetchEnvelope();
      if (!env) { showView("nodata"); return; }
      const u = $("login-user").value;
      const p = $("login-password").value;
      const key = await deriveKey(u, p, b64ToBytes(env.salt), Number(env.iter || 600000));
      await decryptEnvelope(env, key);
      const b64 = bytesToB64(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
      ($("login-remember").checked ? localStorage : sessionStorage).setItem(STORAGE_KEY, b64);
      saveSso(u, p, $("login-remember").checked);
      await unlock(key);
    } catch {
      err.textContent = "Usuario o contraseña incorrectos.";
      err.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "Desbloquear";
    }
  });

  $("btn-retry-nodata").addEventListener("click", () => location.reload());
  $("btn-logout").addEventListener("click", () => {
    sessionStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    clearSso();
    $("login-password").value = "";
    showView("login");
  });

  $("range-buttons").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    state.years = Number(btn.dataset.years);
    for (const b of document.querySelectorAll("#range-buttons .seg-btn")) b.classList.toggle("active", b === btn);
    renderAll();
  });

  $("metric-buttons").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    state.metric = btn.dataset.metric;
    for (const b of document.querySelectorAll("#metric-buttons .seg-btn")) b.classList.toggle("active", b === btn);
    renderMainChart(getFilteredBills());
  });

  $("btn-calc-reading").addEventListener("click", () => {
    const rDate = $("read-date").value.trim();
    const rM3 = Number($("read-m3").value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rDate) || !Number.isFinite(rM3) || rM3 <= 0) {
      showToast("Introduce fecha YYYY-MM-DD y lectura válida en m³.");
      return;
    }
    localStorage.setItem(READING_KEY, JSON.stringify({ date: rDate, m3: rM3 }));
    renderReadingEstimate();
  });

  $("btn-clear-reading").addEventListener("click", () => {
    localStorage.removeItem(READING_KEY);
    $("read-m3").value = "";
    $("reading-result").classList.add("hidden");
  });

  $("btn-export-csv").addEventListener("click", exportCsv);
}

async function init() {
  bindEvents();
  const saved = sessionStorage.getItem(STORAGE_KEY) || localStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      const key = await crypto.subtle.importKey("raw", b64ToBytes(saved), { name: "AES-GCM" }, false, ["decrypt"]);
      await unlock(key);
      return;
    } catch {
      sessionStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(STORAGE_KEY);
    }
  }
  try {
    const env = await fetchEnvelope();
    if (!env) { showView("nodata"); return; }
    const ssoRes = await trySsoUnlock(env, STORAGE_KEY);
    if (ssoRes) {
      await unlock(ssoRes.key);
      return;
    }
    showView("login");
  } catch {
    showView("login");
  }
}

init();
