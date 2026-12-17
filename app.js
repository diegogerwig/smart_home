import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.1/+esm";
import Chart from "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/auto/+esm";

const ZONE_COLORS = ["#f97316", "#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#fb7185"];
const LS_URL_KEY = "smart_home_supabase_url";
const LS_ANON_KEY = "smart_home_supabase_key";

const $ = (id) => document.getElementById(id);

const state = {
  supabase: null,
  session: null,
  zones: [],
  reports: [],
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
  for (const id of ["view-setup", "view-login", "view-unauthorized", "view-dashboard"]) {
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

function getConfig() {
  const cfg = window.SMART_HOME_CONFIG || {};
  const url = (cfg.SUPABASE_URL || localStorage.getItem(LS_URL_KEY) || "").trim();
  const key = (cfg.SUPABASE_PUBLISHABLE_KEY || localStorage.getItem(LS_ANON_KEY) || "").trim();
  return { url, key };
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
    const day = (d.getDay() + 6) % 7; // lunes = 0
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
      <span class="kpi-sub">${peakDay ? escapeHtml(peakDay) : "Sin datos"}</span>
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
      const pLow = (s.low / t) * 100;
      const pMed = (s.med / t) * 100;
      const pHigh = (s.high / t) * 100;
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
            <span class="bar-seg" style="width:${pLow}%;background:var(--low)"></span>
            <span class="bar-seg" style="width:${pMed}%;background:var(--med)"></span>
            <span class="bar-seg" style="width:${pHigh}%;background:var(--high)"></span>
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
          const clickedDate = buckets[elements[0].index];
          state.timelineDate = clickedDate;
          $("timeline-date").value = clickedDate;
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
  const labels = activeZones.map((z) => z.name);
  const colors = activeZones.map((z) => getZoneColor(z.zone_id));
  const data = activeZones.map((z) =>
    Number(
      (
        rows
          .filter((r) => r.zone_id === z.zone_id)
          .reduce((a, r) => a + r.heating_seconds, 0) / 3600
      ).toFixed(2)
    )
  );

  state.charts.donut?.destroy();
  state.charts.donut = new Chart($("chart-donut"), {
    type: "doughnut",
    data: { labels, datasets: [{ data, backgroundColor: colors, borderWidth: 0 }] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "66%",
      plugins: {
        legend: { position: "bottom", labels: { color: "#cbd5e1", boxWidth: 12 } },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.label}: ${fmtHours(ctx.parsed * 3600)}`,
          },
        },
      },
    },
  });
}

function renderTempChart(rows) {
  const buckets = [...new Set(rows.map((r) => getBucketKey(r.report_date)))].sort();
  const hours = buckets.map((b) =>
    Number(
      (
        rows
          .filter((r) => getBucketKey(r.report_date) === b)
          .reduce((a, r) => a + r.heating_seconds, 0) / 3600
      ).toFixed(2)
    )
  );
  const outTemp = buckets.map((b) => {
    const vals = rows
      .filter((r) => getBucketKey(r.report_date) === b && r.avg_outside_temp != null)
      .map((r) => Number(r.avg_outside_temp));
    return vals.length ? Number((vals.reduce((a, c) => a + c, 0) / vals.length).toFixed(1)) : null;
  });

  state.charts.temp?.destroy();
  state.charts.temp = new Chart($("chart-temp"), {
    data: {
      labels: buckets,
      datasets: [
        {
          type: "bar",
          label: "Horas calefacción",
          data: hours,
          backgroundColor: "rgba(249, 115, 22, 0.55)",
          borderRadius: 4,
          yAxisID: "y",
        },
        {
          type: "line",
          label: "Temp. exterior (°C)",
          data: outTemp,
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
        y: {
          position: "left",
          ticks: { color: "#94a3b8", callback: (v) => `${v}h` },
          grid: { color: "rgba(255,255,255,0.06)" },
        },
        y1: {
          position: "right",
          ticks: { color: "#38bdf8", callback: (v) => `${v}°` },
          grid: { drawOnChartArea: false },
        },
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

  const dayStartMs = new Date(`${target}T00:00:00`).getTime();
  const dayLenMs = 24 * 3600 * 1000;
  const activeZones = state.zones.filter((z) => state.selectedZones.has(z.zone_id));

  const html = activeZones
    .map((z) => {
      const rec = state.reports.find((r) => r.zone_id === z.zone_id && r.report_date === target);
      const intervals = Array.isArray(rec?.intervals) ? rec.intervals : [];
      const blocks = intervals
        .map((it) => {
          const s = Math.max(dayStartMs, new Date(it.from).getTime());
          const e = Math.min(dayStartMs + dayLenMs, new Date(it.to).getTime());
          if (e <= s) return "";
          const left = ((s - dayStartMs) / dayLenMs) * 100;
          const width = ((e - s) / dayLenMs) * 100;
          const lvl = ["LOW", "MEDIUM", "HIGH"].includes(it.value) ? it.value : "MEDIUM";
          const tFrom = new Date(s).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
          const tTo = new Date(e).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
          const mins = Math.round((e - s) / 60000);
          const lvlLabel = lvl === "LOW" ? "Baja" : lvl === "HIGH" ? "Alta" : "Media";
          const title = `${tFrom}–${tTo} (${mins} min) · ${lvlLabel}`;
          return `<span class="timeline-block ${lvl}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%" title="${escapeHtml(title)}"></span>`;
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

  container.innerHTML = `${html}
    <div class="timeline-axis">
      <span>00:00</span><span>04:00</span><span>08:00</span><span>12:00</span><span>16:00</span><span>20:00</span><span>24:00</span>
    </div>`;
}

function renderTable(rows) {
  const zoneMap = new Map(state.zones.map((z) => [z.zone_id, z.name]));
  const sorted = [...rows].sort((a, b) =>
    b.report_date.localeCompare(a.report_date) ||
    (zoneMap.get(a.zone_id) || "").localeCompare(zoneMap.get(b.zone_id) || "")
  );

  $("detail-tbody").innerHTML = sorted
    .map((r) => {
      const zName = zoneMap.get(r.zone_id) || r.zone_id;
      const tempRange =
        r.avg_inside_temp != null
          ? `${Number(r.avg_inside_temp).toFixed(1)}° (${r.min_inside_temp ?? "—"} / ${r.max_inside_temp ?? "—"})`
          : "—";
      return `
        <tr>
          <td class="mono" style="text-align:left">${escapeHtml(r.report_date)}</td>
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
  const isEmpty = rows.length === 0;
  $("empty-state").classList.toggle("hidden", !isEmpty);
  renderKpis(rows);
  renderZoneCards(rows);
  renderMainChart(rows);
  renderDonutChart(rows);
  renderTempChart(rows);
  renderTimeline();
  renderTable(rows);
}

function exportCsv() {
  const rows = getFilteredReports();
  const zoneMap = new Map(state.zones.map((z) => [z.zone_id, z.name]));
  const header = [
    "fecha",
    "circuito",
    "horas_total",
    "horas_baja",
    "horas_media",
    "horas_alta",
    "temp_int_media",
    "temp_int_min",
    "temp_int_max",
    "humedad_media",
    "temp_ext_media",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    const zName = `"${String(zoneMap.get(r.zone_id) || r.zone_id).replaceAll('"', '""')}"`;
    lines.push(
      [
        r.report_date,
        zName,
        fmtDecHours(r.heating_seconds),
        fmtDecHours(r.low_seconds),
        fmtDecHours(r.medium_seconds),
        fmtDecHours(r.high_seconds),
        r.avg_inside_temp ?? "",
        r.min_inside_temp ?? "",
        r.max_inside_temp ?? "",
        r.avg_humidity ?? "",
        r.avg_outside_temp ?? "",
      ].join(",")
    );
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `tado_${state.dateFrom}_${state.dateTo}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function loadData() {
  const { data: userRes } = await state.supabase.auth.getUser();
  const user = userRes?.user;
  if (!user) {
    showView("login");
    return;
  }

  // Verificar pertenencia explícita a home_members
  const { data: member, error: memberErr } = await state.supabase
    .from("home_members")
    .select("user_id, role")
    .eq("user_id", user.id)
    .maybeSingle();

  if (memberErr || !member) {
    $("unauth-sql").textContent =
      `insert into public.home_members (user_id, role)\nvalues ('${user.id}', 'owner')\non conflict (user_id) do nothing;`;
    showView("unauthorized");
    return;
  }

  showView("dashboard");
  $("btn-refresh").disabled = true;

  try {
    const [zonesRes, reportsRes, logsRes] = await Promise.all([
      state.supabase.from("tado_zones").select("*").order("name"),
      state.supabase
        .from("tado_daily_reports")
        .select("*")
        .order("report_date", { ascending: false })
        .limit(3650),
      state.supabase
        .from("tado_sync_logs")
        .select("*")
        .order("started_at", { ascending: false })
        .limit(1),
    ]);

    if (zonesRes.error) throw zonesRes.error;
    if (reportsRes.error) throw reportsRes.error;

    state.zones = zonesRes.data || [];
    state.reports = reportsRes.data || [];
    if (state.selectedZones.size === 0) {
      state.zones.forEach((z) => state.selectedZones.add(z.zone_id));
    }

    const gen = state.zones[0]?.generation || logsRes.data?.[0]?.generation;
    const badge = $("badge-gen");
    if (gen === "v3" || gen === "x") {
      badge.textContent = gen === "x" ? "tado° X" : "tado° V3+";
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    const lastLog = logsRes.data?.[0];
    if (lastLog) {
      const when = new Date(lastLog.finished_at || lastLog.started_at).toLocaleString("es-ES", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      const rl = lastLog.ratelimit_remaining != null ? ` · cuota ${lastLog.ratelimit_remaining}` : "";
      $("sync-status").textContent = `Última sync: ${when} (${lastLog.status})${rl}`;
    } else {
      $("sync-status").textContent = "Sin sincronizaciones registradas";
    }

    applyPreset(state.preset);
    if (!state.timelineDate) {
      state.timelineDate = state.reports[0]?.report_date || isoDate(new Date());
      $("timeline-date").value = state.timelineDate;
    }

    renderZoneChips();
    renderDashboard();
  } catch (err) {
    console.error(err);
    showToast(`Error cargando datos: ${err.message || err}`);
  } finally {
    $("btn-refresh").disabled = false;
  }
}

function bindEvents() {
  $("setup-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const url = $("setup-url").value.trim();
    const key = $("setup-key").value.trim();
    const err = $("setup-error");
    if (key.startsWith("sb_secret_")) {
      err.textContent = "Nunca uses la clave sb_secret_ en el navegador. Usa sb_publishable_...";
      err.classList.remove("hidden");
      return;
    }
    err.classList.add("hidden");
    localStorage.setItem(LS_URL_KEY, url);
    localStorage.setItem(LS_ANON_KEY, key);
    initSupabase();
  });

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("login-email").value.trim();
    const password = $("login-password").value;
    const errEl = $("login-error");
    const btn = $("login-submit");
    errEl.classList.add("hidden");
    btn.disabled = true;

    const { error } = await state.supabase.auth.signInWithPassword({ email, password });
    btn.disabled = false;
    if (error) {
      errEl.textContent = "Credenciales incorrectas o cuenta no verificada.";
      errEl.classList.remove("hidden");
      return;
    }
    $("login-password").value = "";
    await loadData();
  });

  const doLogout = async () => {
    await state.supabase.auth.signOut();
    state.zones = [];
    state.reports = [];
    state.selectedZones.clear();
    showView("login");
  };

  $("btn-logout").addEventListener("click", doLogout);
  $("btn-unauth-logout").addEventListener("click", doLogout);
  $("btn-retry-auth").addEventListener("click", loadData);
  $("btn-refresh").addEventListener("click", loadData);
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

async function initSupabase() {
  const { url, key } = getConfig();
  if (!url || !key) {
    showView("setup");
    return;
  }
  state.supabase = createClient(url, key, {
    auth: { persistSession: true, autoRefreshToken: true },
  });
  const { data } = await state.supabase.auth.getSession();
  if (data?.session) {
    await loadData();
  } else {
    showView("login");
  }
}

bindEvents();
initSupabase();
