/**
 * Sesión compartida entre todos los módulos de Smart Home en el mismo origen.
 * Permite iniciar sesión una sola vez y descifrar automáticamente el resto de paneles
 * en la misma pestaña o en pestañas nuevas.
 */

const SSO_KEY = "smart_home_sso_v1";
const ALL_MODULE_KEYS = [
  "smart_home_portal_key_v1",
  "smart_home_main_heating_key_v1",
  "smart_home_main_electricity_key_v1",
  "smart_home_main_garage_key_v1",
  "smart_home_2_electricity_key_v1",
  "smart_home_main_gas_key_v1",
];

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

export function clearAllModuleKeys(exceptKey = "") {
  try {
    for (const k of ALL_MODULE_KEYS) {
      if (k === exceptKey) continue;
      sessionStorage.removeItem(k);
      localStorage.removeItem(k);
    }
  } catch {}
}

export function saveSso(user, pass, remember = true) {
  const payload = JSON.stringify({ user: String(user || "").trim().toLowerCase(), pass: String(pass || "") });
  try {
    sessionStorage.setItem(SSO_KEY, payload);
    if (remember) localStorage.setItem(SSO_KEY, payload);
    else localStorage.removeItem(SSO_KEY);
    // Limpiar claves antiguas de otros módulos (p. ej. tras rotar contraseña)
    clearAllModuleKeys();
  } catch {}
}

export function clearSso() {
  try {
    sessionStorage.removeItem(SSO_KEY);
    localStorage.removeItem(SSO_KEY);
    clearAllModuleKeys();
  } catch {}
}

export function loadSso() {
  try {
    const raw = sessionStorage.getItem(SSO_KEY) || localStorage.getItem(SSO_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.user || !parsed?.pass) return null;
    return {
      user: parsed.user,
      pass: parsed.pass,
      remember: Boolean(localStorage.getItem(SSO_KEY)),
    };
  } catch {
    return null;
  }
}

export async function deriveKeyFromEnvelope(user, pass, envelope) {
  const secret = new TextEncoder().encode(`${String(user).trim().toLowerCase()}:${pass}`);
  const baseKey = await crypto.subtle.importKey("raw", secret, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: b64ToBytes(envelope.salt), iterations: Number(envelope.iter || 600000), hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    true,
    ["decrypt"]
  );
}

export async function trySsoUnlock(envelope, storageKey) {
  const sso = loadSso();
  if (!sso || !envelope) return null;
  try {
    const key = await deriveKeyFromEnvelope(sso.user, sso.pass, envelope);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(envelope.iv) },
      key,
      b64ToBytes(envelope.ct)
    );
    const data = JSON.parse(new TextDecoder().decode(plainBuf));
    const b64 = bytesToB64(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
    sessionStorage.setItem(storageKey, b64);
    if (sso.remember) localStorage.setItem(storageKey, b64);
    else localStorage.removeItem(storageKey);
    return { key, data };
  } catch {
    return null;
  }
}
