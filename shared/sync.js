/**
 * Dispara un workflow de GitHub Actions bajo demanda (workflow_dispatch) usando un
 * Fine-grained Personal Access Token guardado únicamente en localStorage del navegador.
 *
 * Uso: <button id="btn-sync-remote" data-workflow="sync-home-main-heating.yml" data-inputs='{"days_back":"1"}'>Sincronizar</button>
 */

const PAT_KEY = "smart_home_gh_pat_v1";
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 180000;
const PAGES_WAIT_MS = 35000;

function detectRepo() {
  const host = window.location.hostname || "";
  if (host.endsWith(".github.io")) {
    const owner = host.slice(0, -".github.io".length);
    const repo = (window.location.pathname.split("/").filter(Boolean)[0] || "").trim();
    if (owner && repo) return `${owner}/${repo}`;
  }
  return "";
}

function getPat() {
  return (localStorage.getItem(PAT_KEY) || "").trim();
}

function setPat(token) {
  const cleaned = token.trim();
  if (cleaned) localStorage.setItem(PAT_KEY, cleaned);
  else localStorage.removeItem(PAT_KEY);
}

function toast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 4500);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function openTokenModal({ onSaved, repo }) {
  document.getElementById("gh-sync-modal")?.remove();
  const hasExisting = Boolean(getPat());
  const wrap = document.createElement("div");
  wrap.id = "gh-sync-modal";
  wrap.className = "modal-backdrop";
  wrap.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="gh-modal-title">
      <div class="modal-head">
        <h2 id="gh-modal-title">Sincronización bajo demanda</h2>
        <button type="button" class="modal-close" aria-label="Cerrar">×</button>
      </div>
      <p class="muted small">
        Para lanzar el workflow desde aquí, pega un <strong>Fine-grained Personal Access Token</strong> de GitHub
        con permiso único <code>Actions: Read and write</code> sobre este repositorio${repo ? ` (<code>${repo}</code>)` : ""}.
        Se guarda <strong>solo en este navegador</strong> y sirve para todos los módulos.
      </p>
      <label class="field">
        <span>GitHub Token</span>
        <input type="password" id="gh-pat-input" autocomplete="off" placeholder="github_pat_..." />
      </label>
      <p id="gh-pat-err" class="error-text hidden"></p>
      <div class="row-gap" style="justify-content: space-between; margin-top: 0.25rem;">
        <div>
          ${hasExisting ? `<button type="button" id="gh-pat-clear" class="btn btn-ghost">Borrar token</button>` : ""}
        </div>
        <div class="row-gap">
          <button type="button" id="gh-pat-cancel" class="btn btn-ghost">Cancelar</button>
          <button type="button" id="gh-pat-save" class="btn btn-primary">${hasExisting ? "Guardar" : "Guardar y sincronizar"}</button>
        </div>
      </div>
    </div>
  `;

  const close = () => wrap.remove();
  wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
  wrap.querySelector(".modal-close").addEventListener("click", close);
  wrap.querySelector("#gh-pat-cancel").addEventListener("click", close);
  wrap.querySelector("#gh-pat-clear")?.addEventListener("click", () => {
    setPat("");
    toast("Token eliminado de este navegador.");
    close();
  });

  wrap.querySelector("#gh-pat-save").addEventListener("click", () => {
    const val = wrap.querySelector("#gh-pat-input").value.trim();
    const err = wrap.querySelector("#gh-pat-err");
    if (!val || val.length < 20) {
      err.textContent = "Introduce un token válido de GitHub.";
      err.classList.remove("hidden");
      return;
    }
    setPat(val);
    close();
    if (typeof onSaved === "function") onSaved();
  });

  document.body.appendChild(wrap);
  wrap.querySelector("#gh-pat-input").focus();
}

async function triggerAndWatch(btn) {
  const workflow = btn.dataset.workflow;
  const repo = btn.dataset.repo || detectRepo();
  if (!workflow) return;
  if (!repo) {
    toast("Solo disponible desde la URL desplegada en GitHub Pages.");
    return;
  }

  const pat = getPat();
  if (!pat) {
    openTokenModal({ repo, onSaved: () => triggerAndWatch(btn) });
    return;
  }

  let inputs = undefined;
  if (btn.dataset.inputs) {
    try { inputs = JSON.parse(btn.dataset.inputs); } catch {}
  }

  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Lanzando…";

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${pat}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };

  try {
    const startedAt = Date.now();
    const resp = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(inputs ? { ref: "main", inputs } : { ref: "main" }),
      }
    );

    if (resp.status === 401 || resp.status === 403) {
      setPat("");
      toast("Token inválido o sin permiso 'Actions: Read and write'.");
      openTokenModal({ repo, onSaved: () => triggerAndWatch(btn) });
      return;
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    toast("Sincronización lanzada en GitHub Actions…");
    btn.textContent = "Sincronizando…";

    // Esperar a que termine el run recién creado
    let runConclusion = null;
    while (Date.now() - startedAt < POLL_TIMEOUT_MS) {
      await sleep(POLL_INTERVAL_MS);
      const rResp = await fetch(
        `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=3&t=${Date.now()}`,
        { headers, cache: "no-store" }
      );
      if (!rResp.ok) continue;
      const data = await rResp.json();
      const match = (data.workflow_runs || []).find(
        (r) => new Date(r.created_at).getTime() >= startedAt - 10000
      );
      if (!match) continue;
      if (match.status === "completed") {
        runConclusion = match.conclusion;
        break;
      }
      btn.textContent = match.status === "in_progress" ? "Ejecutando…" : "En cola…";
    }

    if (runConclusion === "success") {
      btn.textContent = "Publicando…";
      toast("Sincronización OK. Esperando a GitHub Pages (~35 s)…");
      await sleep(PAGES_WAIT_MS);
      const refreshBtn = document.getElementById("btn-refresh");
      if (refreshBtn) refreshBtn.click();
      else window.location.reload();
      toast("¡Datos actualizados!");
    } else if (runConclusion) {
      toast(`El workflow terminó con estado: ${runConclusion}. Revisa GitHub Actions.`);
    } else {
      toast("Sigue ejecutándose en segundo plano. Pulsa Actualizar en unos segundos.");
    }
  } catch (err) {
    toast(`No se pudo sincronizar (${err.message || "error de red"}).`);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
}

function initSyncButton() {
  const btn = document.getElementById("btn-sync-remote");
  if (!btn) return;
  btn.addEventListener("click", (e) => {
    if (e.shiftKey) {
      openTokenModal({ repo: btn.dataset.repo || detectRepo() });
      return;
    }
    triggerAndWatch(btn);
  });
  // Clic derecho para cambiar o borrar el token guardado
  btn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openTokenModal({ repo: btn.dataset.repo || detectRepo() });
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initSyncButton);
} else {
  initSyncButton();
}
