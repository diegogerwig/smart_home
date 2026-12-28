import { saveSso, clearSso, trySsoUnlock, deriveKeyFromEnvelope } from "./shared/auth.js?v=soft8";

const PORTAL_KEY = "smart_home_portal_key_v1";
const PORTAL_URL = "./data/portal.enc.json";

const $ = (id) => document.getElementById(id);

const FLAGS = {
  euskadi: `<svg class="flag-icon" viewBox="0 0 30 20" aria-hidden="true"><rect width="30" height="20" fill="#d52b1e"/><path d="M0 0L30 20M30 0L0 20" stroke="#009b48" stroke-width="3.4"/><path d="M15 0V20M0 10H30" stroke="#ffffff" stroke-width="3.4"/></svg>`,
  valencia: `<svg class="flag-icon" viewBox="0 0 30 20" aria-hidden="true"><rect width="30" height="20" fill="#fcdd09"/><rect y="2.22" width="30" height="2.22" fill="#da121a"/><rect y="6.67" width="30" height="2.22" fill="#da121a"/><rect y="11.11" width="30" height="2.22" fill="#da121a"/><rect y="15.56" width="30" height="2.22" fill="#da121a"/><rect width="8.5" height="20" fill="#0052a5"/><rect x="8.1" width="0.8" height="20" fill="#fcdd09"/><path d="M2 13V8.2l1.2 1.4L4.25 7l1.05 2.6L6.5 8.2V13Z" fill="#fcdd09"/><rect x="2" y="13.4" width="4.5" height="1.1" rx="0.4" fill="#da121a"/></svg>`,
  asturias: `<svg class="flag-icon" viewBox="0 0 30 20" aria-hidden="true"><rect width="30" height="20" fill="#0066b3"/><g fill="#fcdd09"><rect x="10.2" y="3.2" width="2.2" height="13.6" rx="0.5"/><rect x="5.6" y="7.1" width="11.4" height="2.1" rx="0.5"/><circle cx="11.3" cy="8.15" r="1.45"/><circle cx="7.4" cy="11.4" r="1.05"/><circle cx="15.2" cy="11.4" r="1.05"/><rect x="7.15" y="9.2" width="0.5" height="1.3"/><rect x="14.95" y="9.2" width="0.5" height="1.3"/></g></svg>`,
};

const DOT_CLASS = {
  heating: "dot-heat",
  electricity: "dot-elec",
  garage: "dot-garage",
  gas: "dot-gas",
};

let currentPortal = null;

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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

function fmtNum(v, dec = 1) {
  return Number(v || 0).toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtHours(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (m === 60) return `${h + 1}h 00m`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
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

async function fetchJson(url) {
  const resp = await fetch(`${url}?t=${Date.now()}`, { cache: "no-store" });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function decryptWithRawKey(env, b64Key) {
  const key = await crypto.subtle.importKey("raw", b64ToBytes(b64Key), { name: "AES-GCM" }, false, ["decrypt"]);
  const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(env.iv) }, key, b64ToBytes(env.ct));
  return JSON.parse(new TextDecoder().decode(buf));
}

function summarizeModule(mod, data) {
  if (mod.type === "heating") {
    const reports = Array.isArray(data.reports) ? data.reports : [];
    if (!reports.length) return { kpi: "Sin datos", meta: "Pendiente de sincronizar", foot: "Abrir panel" };
    const latestDate = reports.reduce((max, r) => (r.report_date > max ? r.report_date : max), "");
    const todayRows = reports.filter((r) => r.report_date === latestDate);
    const totalSec = todayRows.reduce((a, r) => a + Number(r.heating_seconds || 0), 0);
    const temps = todayRows.map((r) => r.inside_temp_avg).filter((v) => v != null);
    const avgTemp = temps.length ? temps.reduce((a, b) => a + b, 0) / temps.length : null;
    const syncAt = fmtDateTime(data.last_sync?.finished_at || data.updated_at);
    return {
      kpi: fmtHours(totalSec),
      meta: `${latestDate}${avgTemp != null ? ` · ${fmtNum(avgTemp, 1)} °C int.` : ""} · ${todayRows.length} circuitos`,
      foot: `Sync: ${syncAt}`,
    };
  }

  if (mod.type === "electricity" || mod.type === "garage") {
    const days = Array.isArray(data.days) ? [...data.days].sort((a, b) => a.date.localeCompare(b.date)) : [];
    if (!days.length) return { kpi: "Sin datos", meta: "Pendiente de sincronizar", foot: "Abrir panel" };
    const last = days[days.length - 1];
    const last30 = days.slice(-30);
    const sum30 = last30.reduce((a, d) => a + Number(d.total_kwh || 0), 0);
    return {
      kpi: `${fmtNum(last.total_kwh, 2)} kWh`,
      meta: `Último día (${last.date}) · ${fmtNum(sum30, 0)} kWh en ${last30.length} d`,
      foot: `${days.length} días en histórico`,
    };
  }

  if (mod.type === "gas") {
    const bills = Array.isArray(data.bills) ? data.bills : [];
    if (!bills.length) return { kpi: "Sin datos", meta: "Sin facturas cargadas", foot: "Abrir panel" };
    const last = bills[bills.length - 1];
    return {
      kpi: `${fmtNum(last.total_eur, 2)} €`,
      meta: `Última factura (${last.end_date}) · ${fmtNum(last.kwh, 0)} kWh (${fmtNum(last.m3, 0)} m³)`,
      foot: `${bills.length} facturas (${bills[0].start_date.slice(0, 4)}–${last.end_date.slice(0, 4)})`,
    };
  }

  return { kpi: "Activo", meta: "", foot: "Abrir" };
}

async function loadModuleCard(mod, cardEl) {
  try {
    const env = await fetchJson(mod.dataUrl);
    if (!env) {
      cardEl.querySelector(".mod-kpi").textContent = "Sin datos";
      cardEl.querySelector(".mod-meta").textContent = "Aún no sincronizado";
      return;
    }
    let data = null;
    const saved = sessionStorage.getItem(mod.storageKey) || localStorage.getItem(mod.storageKey);
    if (saved) {
      try { data = await decryptWithRawKey(env, saved); } catch {}
    }
    if (!data) {
      const res = await trySsoUnlock(env, mod.storageKey);
      if (res) data = res.data;
    }
    if (!data) {
      cardEl.querySelector(".mod-kpi").textContent = "Protegido";
      cardEl.querySelector(".mod-meta").textContent = "Pulsa para desbloquear";
      return;
    }
    const s = summarizeModule(mod, data);
    cardEl.querySelector(".mod-kpi").textContent = s.kpi;
    cardEl.querySelector(".mod-meta").textContent = s.meta;
    cardEl.querySelector(".mod-foot-text").textContent = s.foot;
  } catch {
    cardEl.querySelector(".mod-kpi").textContent = "—";
    cardEl.querySelector(".mod-meta").textContent = "Pulsa para abrir";
  }
}

function renderPortal(portal) {
  currentPortal = portal;
  const container = $("homes-container");
  container.innerHTML = "";
  const homes = Array.isArray(portal.homes) ? portal.homes : [];
  let activeCount = 0;

  for (const home of homes) {
    const mods = Array.isArray(home.modules) ? home.modules : [];
    activeCount += mods.length;
    const flagSvg = FLAGS[home.flag] || "";

    if (!mods.length) {
      const sec = document.createElement("section");
      sec.className = "home-section empty";
      sec.innerHTML = `
        <div class="home-head">
          ${flagSvg}
          <span class="home-name">${escapeHtml(home.name)}</span>
          <span class="home-sub">· ${escapeHtml(home.subtitle || "")}</span>
        </div>
        <span class="muted small">Sin módulos configurados</span>
      `;
      container.appendChild(sec);
      continue;
    }

    const sec = document.createElement("section");
    sec.className = "home-section";
    sec.innerHTML = `
      <div class="home-head">
        ${flagSvg}
        <span class="home-name">${escapeHtml(home.name)}</span>
        <span class="home-sub">· ${escapeHtml(home.subtitle || "")}</span>
      </div>
      <div class="modules-grid"></div>
    `;
    const grid = sec.querySelector(".modules-grid");

    for (const mod of mods) {
      const a = document.createElement("a");
      a.className = "mod-card";
      a.href = mod.href;
      a.innerHTML = `
        <div class="mod-top">
          <span class="mod-label"><span class="switch-dot ${DOT_CLASS[mod.type] || "dot-elec"}"></span>${escapeHtml(mod.label)}</span>
          <span class="mod-provider">${escapeHtml(mod.provider || "")}</span>
        </div>
        <div class="mod-kpi">…</div>
        <div class="mod-meta">Cargando resumen…</div>
        <div class="mod-foot">
          <span class="mod-foot-text">Abrir detalle</span>
          <span class="mod-arrow">→</span>
        </div>
      `;
      grid.appendChild(a);
      loadModuleCard(mod, a);
    }
    container.appendChild(sec);
  }

  $("portal-status").textContent = `${homes.length} viviendas · ${activeCount} módulos activos`;
  $("view-login").classList.add("hidden");
  $("view-portal").classList.remove("hidden");
}

function bindEvents() {
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("login-error");
    const btn = $("login-submit");
    err.classList.add("hidden");
    btn.disabled = true;
    btn.textContent = "Verificando…";
    try {
      const env = await fetchJson(PORTAL_URL);
      if (!env) throw new Error("Falta portal.enc.json");
      const user = $("login-user").value.trim();
      const pass = $("login-password").value;
      const remember = $("login-remember").checked;
      const key = await deriveKeyFromEnvelope(user, pass, env);
      const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(env.iv) }, key, b64ToBytes(env.ct));
      const portal = JSON.parse(new TextDecoder().decode(buf));
      const b64 = bytesToB64(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
      (remember ? localStorage : sessionStorage).setItem(PORTAL_KEY, b64);
      saveSso(user, pass, remember);
      $("login-password").value = "";
      renderPortal(portal);
    } catch {
      err.textContent = "Usuario o contraseña incorrectos.";
      err.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "Entrar";
    }
  });

  $("btn-refresh").addEventListener("click", () => {
    if (currentPortal) renderPortal(currentPortal);
  });

  $("btn-logout").addEventListener("click", () => {
    sessionStorage.removeItem(PORTAL_KEY);
    localStorage.removeItem(PORTAL_KEY);
    clearSso();
    currentPortal = null;
    $("homes-container").innerHTML = "";
    $("view-portal").classList.add("hidden");
    $("view-login").classList.remove("hidden");
  });
}

async function boot() {
  bindEvents();
  try {
    const env = await fetchJson(PORTAL_URL);
    if (!env) return;
    const saved = sessionStorage.getItem(PORTAL_KEY) || localStorage.getItem(PORTAL_KEY);
    if (saved) {
      try {
        const portal = await decryptWithRawKey(env, saved);
        renderPortal(portal);
        return;
      } catch {
        sessionStorage.removeItem(PORTAL_KEY);
        localStorage.removeItem(PORTAL_KEY);
      }
    }
    const sso = await trySsoUnlock(env, PORTAL_KEY);
    if (sso) {
      renderPortal(sso.data);
      return;
    }
  } catch {}
  $("view-login").classList.remove("hidden");
}

boot();
