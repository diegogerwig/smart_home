import Chart from "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/auto/+esm";

const ZONE_COLORS = ["#f97316", "#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#fb7185"];
const STORAGE_KEY = "smart_home_main_heating_key_v1";
const DATA_URL = "./data/tado.enc.json";

const $ = (id) => document.getElementById(id);

const state = {
  aesKey: null,
  remember: false,
  home: {},
  zones: [],
  reports: [],
  lastSync: null,
  selectedZones: new Set(),
  preset: "30",
  groupBy: "day",
  stackBy: "zone",
  dateFrom: "",
  dateTo: "",
  timelineDate: "",
  charts: { main: null, donut: null, temp: null },
};

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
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

// --- Web Crypto helpers (AES-256-GCM + PBKDF2-SHA256) ---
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
  const enc = new TextEncoder();
  const secret = enc.encode(`${username.trim().toLowerCase()}:${password}`);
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
  const raw = await crypto.subtle.exportKey("raw", aesKey);
  return bytesToB64(new Uint8Array(raw));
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
  const iv = b64ToBytes(envelope.iv);
  const ct = b64ToBytes(envelope.ct);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct);
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

function clearSavedKey() {
  sessionStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(STORAGE_KEY);
}

// --- Formato y fechas ---
function fmtHours(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (m === 60) return `${h + 1}h 00m`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function fmtDecHours(seconds) {
  return ((seconds || 0) / 3600).toFixed(2);
}

function fmtTemp(v) {
  return v == null || Number.isNaN(Number(v)) ? "—" : `${Number(v).toFixed(1)} °C`;
}

function fmtPct(v) {
  return v == null || Number.isNaN(Number(v)) ? "—" : `${Math.round(Number(v))} %`;
}

function fmtTimeLocal(dateOrMs) {
  return new Date(dateOrMs).toLocaleTimeString("es-ES", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function fmtDateEs(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

function getLocalTzLabel() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const short = new Intl.DateTimeFormat("es-ES", { timeZoneName: "short" })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value;
    return tz && short ? `${tz} · ${short}` : tz || short || "hora local";
  } catch {
    return "hora local";
  }
}

function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getZoneColor(zoneId) {
  const idx = state.zones.findIndex((z) => z.zone_id === zoneId);
  return ZONE_COLORS[(idx >= 0 ? idx : 0) % ZONE_COLORS.length];
}

function applyPreset(preset) {
  state.preset = preset;
  document.querySelectorAll("#preset-buttons .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.preset === preset);
  });

  const today = new Date();
  let from;
  let to = new Date(today);

  if (preset === "7" || preset === "14" || preset === "30") {
    from = new Date(today);
    from.setDate(from.getDate() - (Number(preset) - 1));
  } else if (preset === "this-month") {
    from = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (preset === "last-month") {
    from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    to = new Date(today.getFullYear(), today.getMonth(), 0);
  } else if (preset === "all") {
    const dates = state.reports.map((r) => r.report_date).sort();
    from = dates.length ? new Date(`${dates[0]}T00:00:00`) : new Date(today.getFullYear(), 0, 1);
    to = dates.length ? new Date(`${dates[dates.length - 1]}T00:00:00`) : today;
  }

  state.dateFrom = isoDate(from);
  state.dateTo = isoDate(to);
  $("date-from").value = state.dateFrom;
  $("date-to").value = state.dateTo;
}

function getBucketKey(dateStr) {
  if (state.groupBy === "month") return dateStr.slice(0, 7);
  if (state.groupBy === "week") {
    const d = new Date(`${dateStr}T12:00:00`);
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day);
    return isoDate(d);
  }
  return dateStr;
}

function getFilteredReports() {
  return state.reports.filter(
    (r) =>
      state.selectedZones.has(r.zone_id) &&
      (!state.dateFrom || r.report_date >= state.dateFrom) &&
      (!state.dateTo || r.report_date <= state.dateTo)
  );
}

// --- Renderizado ---
function renderZoneChips() {
  const container = $("zone-chips");
  container.innerHTML = "";
  for (const z of state.zones) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chip ${state.selectedZones.has(z.zone_id) ? "active" : ""}`;
    const dot = document.createElement("span");
    dot.className = "chip-dot";
    dot.style.background = getZoneColor(z.zone_id);
    btn.appendChild(dot);
    btn.appendChild(document.createTextNode(z.name));
    btn.addEventListener("click", () => {
      if (state.selectedZones.has(z.zone_id)) {
        if (state.selectedZones.size > 1) state.selectedZones.delete(z.zone_id);
      } else {
        state.selectedZones.add(z.zone_id);
      }
      renderZoneChips();
      renderDashboard();
    });
    container.appendChild(btn);
  }
}

function renderKpis(rows) {
  const totalS = rows.reduce((acc, r) => acc + r.heating_seconds, 0);
  const lowS = rows.reduce((acc, r) => acc + r.low_seconds, 0);
  const medS = rows.reduce((acc, r) => acc + r.medium_seconds, 0);
  const highS = rows.reduce((acc, r) => acc + r.high_seconds, 0);

  const byDay = new Map();
  for (const r of rows) {
    byDay.set(r.report_date, (byDay.get(r.report_date) || 0) + r.heating_seconds);
  }
  const dayCount = byDay.size || 1;
  const avgDayS = totalS / dayCount;
  let peakDay = null;
  let peakS = 0;
  for (const [d, s] of byDay.entries()) {
    if (s > peakS) {
      peakS = s;
      peakDay = d;
    }
  }

  const inTemps = rows.map((r) => r.avg_inside_temp).filter((v) => v != null).map(Number);
  const outTemps = rows.map((r) => r.avg_outside_temp).filter((v) => v != null).map(Number);
  const avgIn = inTemps.length ? inTemps.reduce((a, b) => a + b, 0) / inTemps.length : null;
  const avgOut = outTemps.length ? outTemps.reduce((a, b) => a + b, 0) / outTemps.length : null;

  $("kpi-grid").innerHTML = `
    <div class="kpi-card">
      <span class="kpi-label">Horas totales (suma circuitos)</span>
      <span class="kpi-value">${fmtHours(totalS)}</span>
      <span class="kpi-sub">Baja ${fmtDecHours(lowS)}h · Media ${fmtDecHours(medS)}h · Alta ${fmtDecHours(highS)}h</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Media diaria</span>
      <span class="kpi-value">${fmtHours(avgDayS)}</span>
      <span class="kpi-sub">${byDay.size} día${byDay.size === 1 ? "" : "s"} con registro</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Día de mayor demanda</span>
      <span class="kpi-value">${peakDay ? fmtHours(peakS) : "—"}</span>
      <span class="kpi-sub">${peakDay ? escapeHtml(fmtDateEs(peakDay)) : "Sin datos"}</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Temperatura media</span>
      <span class="kpi-value">${fmtTemp(avgIn)}</span>
      <span class="kpi-sub">Exterior media: ${fmtTemp(avgOut)}</span>
    </div>
  `;
}

function renderZoneCards(rows) {
  const totalAll = rows.reduce((a, r) => a + r.heating_seconds, 0) || 1;
  const byZone = new Map();
  for (const r of rows) {
    const cur = byZone.get(r.zone_id) || { total: 0, low: 0, med: 0, high: 0, temps: [] };
    cur.total += r.heating_seconds;
    cur.low += r.low_seconds;
    cur.med += r.medium_seconds;
    cur.high += r.high_seconds;
    if (r.avg_inside_temp != null) cur.temps.push(Number(r.avg_inside_temp));
    byZone.set(r.zone_id, cur);
  }

  const activeZones = state.zones.filter((z) => state.selectedZones.has(z.zone_id));
  $("zone-cards").innerHTML = activeZones
    .map((z) => {
      const s = byZone.get(z.zone_id) || { total: 0, low: 0, med: 0, high: 0, temps: [] };
      const share = ((s.total / totalAll) * 100).toFixed(1);
      const t = s.total || 1;
      const avgT = s.temps.length ? s.temps.reduce((a, b) => a + b, 0) / s.temps.length : null;
      return `
        <div class="zone-card">
          <div class="zone-card-head">
            <span class="zone-name">
              <span class="chip-dot" style="background:${getZoneColor(z.zone_id)}"></span>
              ${escapeHtml(z.name)}
            </span>
            <span class="mono">${fmtHours(s.total)}</span>
          </div>
          <div class="bar-track" title="Baja / Media / Alta">
            <span class="bar-seg" style="width:${(s.low / t) * 100}%;background:var(--low)"></span>
            <span class="bar-seg" style="width:${(s.med / t) * 100}%;background:var(--med)"></span>
            <span class="bar-seg" style="width:${(s.high / t) * 100}%;background:var(--high)"></span>
          </div>
          <div class="zone-card-head small muted">
            <span>${fmtDecHours(s.total)} h (${share}%)</span>
            <span>T. media: ${fmtTemp(avgT)}</span>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderMainChart(rows) {
  const buckets = [...new Set(rows.map((r) => getBucketKey(r.report_date)))].sort();
  let datasets = [];

  if (state.stackBy === "zone") {
    const activeZones = state.zones.filter((z) => state.selectedZones.has(z.zone_id));
    datasets = activeZones.map((z) => ({
      label: z.name,
      backgroundColor: getZoneColor(z.zone_id),
      borderRadius: 4,
      data: buckets.map((b) => {
        const secs = rows
          .filter((r) => r.zone_id === z.zone_id && getBucketKey(r.report_date) === b)
          .reduce((a, r) => a + r.heating_seconds, 0);
        return Number((secs / 3600).toFixed(2));
      }),
    }));
  } else {
    const levels = [
      { key: "low_seconds", label: "Baja", color: "#fbbf24" },
      { key: "medium_seconds", label: "Media", color: "#f97316" },
      { key: "high_seconds", label: "Alta", color: "#ef4444" },
    ];
    datasets = levels.map((lvl) => ({
      label: lvl.label,
      backgroundColor: lvl.color,
      borderRadius: 4,
      data: buckets.map((b) => {
        const secs = rows
          .filter((r) => getBucketKey(r.report_date) === b)
          .reduce((a, r) => a + (r[lvl.key] || 0), 0);
        return Number((secs / 3600).toFixed(2));
      }),
    }));
  }

  state.charts.main?.destroy();
  state.charts.main = new Chart($("chart-main"), {
    type: "bar",
    data: { labels: buckets, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      onClick: (_evt, elements) => {
        if (elements.length && state.groupBy === "day") {
          state.timelineDate = buckets[elements[0].index];
          $("timeline-date").value = state.timelineDate;
          renderTimeline();
        }
      },
      plugins: {
        legend: { labels: { color: "#cbd5e1", boxWidth: 12 } },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.dataset.label}: ${fmtHours(ctx.parsed.y * 3600)} (${ctx.parsed.y.toFixed(2)} h)`,
          },
        },
      },
      scales: {
        x: { stacked: true, ticks: { color: "#94a3b8" }, grid: { display: false } },
        y: {
          stacked: true,
          ticks: { color: "#94a3b8", callback: (v) => `${v}h` },
          grid: { color: "rgba(255,255,255,0.06)" },
        },
      },
    },
  });
}

function renderDonutChart(rows) {
  const activeZones = state.zones.filter((z) => state.selectedZones.has(z.zone_id));
  state.charts.donut?.destroy();
  state.charts.donut = new Chart($("chart-donut"), {
    type: "doughnut",
    data: {
      labels: activeZones.map((z) => z.name),
      datasets: [
        {
          data: activeZones.map((z) =>
            Number((rows.filter((r) => r.zone_id === z.zone_id).reduce((a, r) => a + r.heating_seconds, 0) / 3600).toFixed(2))
          ),
          backgroundColor: activeZones.map((z) => getZoneColor(z.zone_id)),
          borderWidth: 0,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "66%",
      plugins: {
        legend: { position: "bottom", labels: { color: "#cbd5e1", boxWidth: 12 } },
        tooltip: { callbacks: { label: (ctx) => `${ctx.label}: ${fmtHours(ctx.parsed * 3600)}` } },
      },
    },
  });
}

function renderTempChart(rows) {
  const buckets = [...new Set(rows.map((r) => getBucketKey(r.report_date)))].sort();
  state.charts.temp?.destroy();
  state.charts.temp = new Chart($("chart-temp"), {
    data: {
      labels: buckets,
      datasets: [
        {
          type: "bar",
          label: "Horas calefacción",
          data: buckets.map((b) =>
            Number((rows.filter((r) => getBucketKey(r.report_date) === b).reduce((a, r) => a + r.heating_seconds, 0) / 3600).toFixed(2))
          ),
          backgroundColor: "rgba(249, 115, 22, 0.55)",
          borderRadius: 4,
          yAxisID: "y",
        },
        {
          type: "line",
          label: "Temp. exterior (°C)",
          data: buckets.map((b) => {
            const vals = rows
              .filter((r) => getBucketKey(r.report_date) === b && r.avg_outside_temp != null)
              .map((r) => Number(r.avg_outside_temp));
            return vals.length ? Number((vals.reduce((a, c) => a + c, 0) / vals.length).toFixed(1)) : null;
          }),
          borderColor: "#38bdf8",
          backgroundColor: "#38bdf8",
          tension: 0.3,
          pointRadius: 2.5,
          yAxisID: "y1",
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: "bottom", labels: { color: "#cbd5e1", boxWidth: 12 } } },
      scales: {
        x: { ticks: { color: "#94a3b8" }, grid: { display: false } },
        y: { position: "left", ticks: { color: "#94a3b8", callback: (v) => `${v}h` }, grid: { color: "rgba(255,255,255,0.06)" } },
        y1: { position: "right", ticks: { color: "#38bdf8", callback: (v) => `${v}°` }, grid: { drawOnChartArea: false } },
      },
    },
  });
}

function renderTimeline() {
  const container = $("timeline-container");
  const target = state.timelineDate;
  if (!target) {
    container.innerHTML = `<p class="muted small">Selecciona una fecha para inspeccionar los tramos.</p>`;
    return;
  }

  const [y, m, d] = target.split("-").map(Number);
  const dayStartMs = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  const nextDayStartMs = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
  const dayLenMs = Math.max(1, nextDayStartMs - dayStartMs);
  const activeZones = state.zones.filter((z) => state.selectedZones.has(z.zone_id));

  const html = activeZones
    .map((z) => {
      const rec = state.reports.find((r) => r.zone_id === z.zone_id && r.report_date === target);
      const intervals = Array.isArray(rec?.intervals) ? rec.intervals : [];
      const blocks = intervals
        .map((it) => {
          const s = Math.max(dayStartMs, new Date(it.from).getTime());
          const e = Math.min(nextDayStartMs, new Date(it.to).getTime());
          if (e <= s) return "";
          const left = ((s - dayStartMs) / dayLenMs) * 100;
          const width = ((e - s) / dayLenMs) * 100;
          const lvl = ["LOW", "MEDIUM", "HIGH"].includes(it.value) ? it.value : "MEDIUM";
          const tFrom = fmtTimeLocal(s);
          const tTo = fmtTimeLocal(e);
          const mins = Math.round((e - s) / 60000);
          const lvlLabel = lvl === "LOW" ? "Baja" : lvl === "HIGH" ? "Alta" : "Media";
          return `<span class="timeline-block ${lvl}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%" title="${escapeHtml(`${tFrom}–${tTo} (${mins} min) · ${lvlLabel}`)}"></span>`;
        })
        .join("");

      return `
        <div class="timeline-row">
          <div class="timeline-meta">
            <span class="zone-name">
              <span class="chip-dot" style="background:${getZoneColor(z.zone_id)}"></span>
              ${escapeHtml(z.name)}
            </span>
            <span class="mono small">${rec ? fmtHours(rec.heating_seconds) : "Sin datos"}</span>
          </div>
          <div class="timeline-track">${blocks}</div>
        </div>
      `;
    })
    .join("");

  const labels = [];
  for (let h = 0; h <= 24; h += 2) {
    const pct = (h / 24) * 100;
    const cls = h === 0 ? "timeline-label start" : h === 24 ? "timeline-label end" : h % 4 === 0 ? "timeline-label" : "timeline-label minor";
    labels.push(`<span class="${cls}" style="left:${pct.toFixed(4)}%">${String(h).padStart(2, "0")}:00</span>`);
  }

  container.innerHTML = `${html}
    <div class="timeline-scale">
      <div class="timeline-ruler" aria-hidden="true"></div>
      <div class="timeline-axis">${labels.join("")}</div>
    </div>`;
}

function renderTable(rows) {
  const zoneMap = new Map(state.zones.map((z) => [z.zone_id, z.name]));
  const sorted = [...rows].sort(
    (a, b) => b.report_date.localeCompare(a.report_date) || (zoneMap.get(a.zone_id) || "").localeCompare(zoneMap.get(b.zone_id) || "")
  );

  $("detail-tbody").innerHTML = sorted
    .map((r) => {
      const zName = zoneMap.get(r.zone_id) || r.zone_id;
      const tempRange =
        r.avg_inside_temp != null ? `${Number(r.avg_inside_temp).toFixed(1)}° (${r.min_inside_temp ?? "—"} / ${r.max_inside_temp ?? "—"})` : "—";
      return `
        <tr>
          <td class="mono" style="text-align:left">${escapeHtml(fmtDateEs(r.report_date))}</td>
          <td>${escapeHtml(zName)}</td>
          <td class="num">${fmtHours(r.heating_seconds)}</td>
          <td class="num">${fmtDecHours(r.low_seconds)}h</td>
          <td class="num">${fmtDecHours(r.medium_seconds)}h</td>
          <td class="num">${fmtDecHours(r.high_seconds)}h</td>
          <td class="num">${escapeHtml(tempRange)}</td>
          <td class="num">${fmtPct(r.avg_humidity)}</td>
          <td class="num">${fmtTemp(r.avg_outside_temp)}</td>
        </tr>
      `;
    })
    .join("");
}

function renderDashboard() {
  const rows = getFilteredReports();
  $("empty-state").classList.toggle("hidden", rows.length > 0);
  renderKpis(rows);
  renderZoneCards(rows);
  renderMainChart(rows);
  renderDonutChart(rows);
  renderTempChart(rows);
  renderTimeline();
  renderTable(rows);
}

function applyDataset(data) {
  state.home = data.home || {};
  state.zones = data.zones || [];
  state.reports = data.reports || [];
  state.lastSync = data.last_sync || null;

  if (state.home.name) {
    $("home-title").textContent = `${state.home.name} · tado°`;
  }

  if (state.selectedZones.size === 0) {
    state.zones.forEach((z) => state.selectedZones.add(z.zone_id));
  }

  const gen = state.home.generation || state.lastSync?.generation;
  const badge = $("badge-gen");
  if (gen === "v3" || gen === "x") {
    badge.textContent = gen === "x" ? "tado° X" : "tado° V3+";
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  if (state.lastSync?.finished_at) {
    const when = new Date(state.lastSync.finished_at).toLocaleString("es-ES", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    });
    const rl = state.lastSync.ratelimit_remaining != null ? ` · cuota ${state.lastSync.ratelimit_remaining}` : "";
    $("sync-status").textContent = `Última sync: ${when} (${state.lastSync.status})${rl}`;
  } else {
    $("sync-status").textContent = "Sin sincronizaciones registradas";
  }

  $("timeline-subtitle").textContent = `Tramos horarios con demanda de calor por circuito (${getLocalTzLabel()}).`;

  applyPreset(state.preset);
  if (!state.timelineDate || !state.reports.some((r) => r.report_date === state.timelineDate)) {
    state.timelineDate = state.reports[0]?.report_date || isoDate(new Date());
    $("timeline-date").value = state.timelineDate;
  }

  showView("dashboard");
  renderZoneChips();
  renderDashboard();
}

function exportCsv() {
  const rows = getFilteredReports();
  const zoneMap = new Map(state.zones.map((z) => [z.zone_id, z.name]));
  const header = ["fecha", "circuito", "horas_total", "horas_baja", "horas_media", "horas_alta", "temp_int_media", "temp_int_min", "temp_int_max", "humedad_media", "temp_ext_media"];
  const lines = [header.join(",")];
  for (const r of rows) {
    const zName = `"${String(zoneMap.get(r.zone_id) || r.zone_id).replaceAll('"', '""')}"`;
    lines.push([r.report_date, zName, fmtDecHours(r.heating_seconds), fmtDecHours(r.low_seconds), fmtDecHours(r.medium_seconds), fmtDecHours(r.high_seconds), r.avg_inside_temp ?? "", r.min_inside_temp ?? "", r.max_inside_temp ?? "", r.avg_humidity ?? "", r.avg_outside_temp ?? ""].join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `tado_${state.dateFrom}_${state.dateTo}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function refreshData() {
  if (!state.aesKey) return showView("login");
  $("btn-refresh").disabled = true;
  try {
    const envelope = await fetchEnvelope();
    if (!envelope) return showView("nodata");
    const data = await decryptEnvelope(envelope, state.aesKey);
    applyDataset(data);
    showToast("Datos actualizados");
  } catch (err) {
    clearSavedKey();
    state.aesKey = null;
    showView("login");
    showToast("La clave ha cambiado o expiró. Inicia sesión de nuevo.");
  } finally {
    $("btn-refresh").disabled = false;
  }
}

function bindEvents() {
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const user = $("login-user").value.trim();
    const pass = $("login-password").value;
    const remember = $("login-remember").checked;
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
      const key = await deriveKey(user, pass, b64ToBytes(envelope.salt), Number(envelope.iter || 600000));
      const data = await decryptEnvelope(envelope, key);
      state.aesKey = key;
      state.remember = remember;
      const exported = await exportKeyB64(key);
      clearSavedKey();
      (remember ? localStorage : sessionStorage).setItem(STORAGE_KEY, exported);
      $("login-password").value = "";
      applyDataset(data);
    } catch (_err) {
      errEl.textContent = "Usuario o contraseña incorrectos.";
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "Desbloquear";
    }
  });

  $("btn-logout").addEventListener("click", () => {
    clearSavedKey();
    state.aesKey = null;
    state.zones = [];
    state.reports = [];
    state.selectedZones.clear();
    showView("login");
  });

  $("btn-retry-nodata").addEventListener("click", boot);
  $("btn-refresh").addEventListener("click", refreshData);
  $("btn-export-csv").addEventListener("click", exportCsv);

  document.querySelectorAll("#preset-buttons .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      applyPreset(b.dataset.preset);
      renderDashboard();
    });
  });

  $("date-from").addEventListener("change", (e) => {
    state.dateFrom = e.target.value;
    document.querySelectorAll("#preset-buttons .seg-btn").forEach((b) => b.classList.remove("active"));
    renderDashboard();
  });

  $("date-to").addEventListener("change", (e) => {
    state.dateTo = e.target.value;
    document.querySelectorAll("#preset-buttons .seg-btn").forEach((b) => b.classList.remove("active"));
    renderDashboard();
  });

  document.querySelectorAll("#group-buttons .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.groupBy = b.dataset.group;
      document.querySelectorAll("#group-buttons .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
      renderDashboard();
    });
  });

  document.querySelectorAll("#stack-buttons .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.stackBy = b.dataset.stack;
      document.querySelectorAll("#stack-buttons .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
      renderDashboard();
    });
  });

  $("timeline-date").addEventListener("change", (e) => {
    state.timelineDate = e.target.value;
    renderTimeline();
  });
}

async function boot() {
  try {
    const envelope = await fetchEnvelope();
    if (!envelope) {
      showView("nodata");
      return;
    }
    const saved = sessionStorage.getItem(STORAGE_KEY) || localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const key = await importKeyB64(saved);
        const data = await decryptEnvelope(envelope, key);
        state.aesKey = key;
        applyDataset(data);
        return;
      } catch (_err) {
        clearSavedKey();
      }
    }
    showView("login");
  } catch (err) {
    showView("login");
    showToast(`No se pudo cargar el archivo de datos: ${err.message}`);
  }
}

bindEvents();
boot();
