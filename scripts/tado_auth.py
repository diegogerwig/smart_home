"""Asistente interactivo (un solo uso) para autenticar tado° vía OAuth2 Device Flow.

Uso:
    pip install -r scripts/requirements.txt
    python scripts/tado_auth.py

Detecta automáticamente tu hogar, si usas tado° V3+ o tado° X, lista tus zonas
y comprueba si el endpoint dayReport responde correctamente.
"""

from __future__ import annotations

import os
import sys
import time
import webbrowser
from datetime import date, timedelta

import requests

CLIENT_ID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46"
DEVICE_AUTH_URL = "https://login.tado.com/oauth2/device_authorize"
TOKEN_URL = "https://login.tado.com/oauth2/token"
TADO_V2_BASE = "https://my.tado.com/api/v2"
TADO_HOPS_BASE = "https://hops.tado.com"
TIMEOUT = 30


def supabase_headers(secret_key: str) -> dict[str, str]:
    """Construye cabeceras válidas tanto para sb_secret_... como para JWT legacy."""
    headers = {
        "apikey": secret_key,
        "Content-Type": "application/json",
    }
    if not secret_key.startswith("sb_"):
        headers["Authorization"] = f"Bearer {secret_key}"
    return headers


def save_token_to_supabase(
    supabase_url: str,
    secret_key: str,
    refresh_token: str,
    home_id: int | None,
    generation: str,
) -> None:
    url = f"{supabase_url.rstrip('/')}/rest/v1/tado_sync_state"
    headers = supabase_headers(secret_key)
    headers["Prefer"] = "resolution=merge-duplicates,return=minimal"
    payload = {
        "key": "default",
        "refresh_token": refresh_token,
        "home_id": home_id,
        "generation": generation,
    }
    resp = requests.post(url, headers=headers, json=payload, timeout=TIMEOUT)
    resp.raise_for_status()


def run_device_flow() -> dict:
    resp = requests.post(
        DEVICE_AUTH_URL,
        data={"client_id": CLIENT_ID, "scope": "offline_access"},
        timeout=TIMEOUT,
    )
    resp.raise_for_status()
    data = resp.json()

    uri = data.get("verification_uri_complete") or data["verification_uri"]
    user_code = data.get("user_code", "")
    device_code = data["device_code"]
    interval = int(data.get("interval", 5))
    expires_in = int(data.get("expires_in", 300))

    print("\n=== Autorización de tado° (OAuth2 Device Flow) ===")
    print(f"1. Abre esta URL en tu navegador e inicia sesión en tado°:\n   {uri}")
    if user_code and user_code not in uri:
        print(f"   Código: {user_code}")
    print("2. Pulsa 'Aceptar / Permitir acceso'. Esperando confirmación...\n")

    try:
        webbrowser.open(uri)
    except Exception:
        pass

    deadline = time.monotonic() + expires_in
    while time.monotonic() < deadline:
        time.sleep(interval)
        token_resp = requests.post(
            TOKEN_URL,
            data={
                "client_id": CLIENT_ID,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                "device_code": device_code,
            },
            timeout=TIMEOUT,
        )
        if token_resp.status_code == 200:
            return token_resp.json()

        body = {}
        try:
            body = token_resp.json()
        except Exception:
            pass
        err = body.get("error")
        if err == "authorization_pending":
            continue
        if err == "slow_down":
            interval += 5
            continue
        raise RuntimeError(f"Error en autorización tado° ({token_resp.status_code}): {token_resp.text}")

    raise TimeoutError("Tiempo agotado esperando la autorización en el navegador.")


def detect_home_and_zones(access_token: str) -> tuple[int, str, list[dict]]:
    headers = {"Authorization": f"Bearer {access_token}"}

    me_resp = requests.get(f"{TADO_V2_BASE}/me", headers=headers, timeout=TIMEOUT)
    me_resp.raise_for_status()
    me = me_resp.json()
    homes = me.get("homes", [])
    if not homes:
        raise RuntimeError("No se encontró ningún hogar asociado a esta cuenta de tado°.")

    home_id = int(homes[0]["id"])
    home_name = homes[0].get("name", f"Hogar {home_id}")
    print(f"Hogar detectado: {home_name} (ID: {home_id})")

    home_resp = requests.get(f"{TADO_V2_BASE}/homes/{home_id}", headers=headers, timeout=TIMEOUT)
    home_info = home_resp.json() if home_resp.ok else {}
    raw_gen = str(home_info.get("generation", "")).upper()

    generation = "x" if "LINE_X" in raw_gen or raw_gen == "X" else "v3"
    zones: list[dict] = []

    if generation == "v3":
        z_resp = requests.get(f"{TADO_V2_BASE}/homes/{home_id}/zones", headers=headers, timeout=TIMEOUT)
        if z_resp.ok:
            for z in z_resp.json():
                zones.append({"id": str(z["id"]), "name": z["name"], "type": z.get("type", "HEATING")})
        else:
            generation = "x"

    if generation == "x" or not zones:
        r_resp = requests.get(f"{TADO_HOPS_BASE}/homes/{home_id}/rooms", headers=headers, timeout=TIMEOUT)
        if r_resp.ok:
            generation = "x"
            zones = []
            for r in r_resp.json():
                zones.append({"id": str(r["id"]), "name": r["name"], "type": "HEATING"})

    return home_id, generation, zones


def main() -> int:
    try:
        tokens = run_device_flow()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    access_token = tokens["access_token"]
    refresh_token = tokens.get("refresh_token")
    if not refresh_token:
        print("ERROR: tado° no devolvió refresh_token (verifica scope offline_access).", file=sys.stderr)
        return 1

    print("Autorización completada correctamente.\n")

    home_id, generation, zones = detect_home_and_zones(access_token)
    gen_label = "tado° X (Thread/Matter)" if generation == "x" else "tado° V3+ (API v2)"
    print(f"Generación detectada: {gen_label}")
    print(f"Zonas encontradas ({len(zones)}):")
    for z in zones:
        print(f"  - [{z['id']}] {z['name']} ({z['type']})")

    # Comprobar rápidamente dayReport de ayer en la primera zona de calefacción
    heating_zones = [z for z in zones if z.get("type") == "HEATING"] or zones
    if heating_zones:
        yesterday = (date.today() - timedelta(days=1)).isoformat()
        sample_zone = heating_zones[0]
        test_url = f"{TADO_V2_BASE}/homes/{home_id}/zones/{sample_zone['id']}/dayReport?date={yesterday}"
        test_resp = requests.get(
            test_url,
            headers={"Authorization": f"Bearer {access_token}"},
            timeout=TIMEOUT,
        )
        print(f"\nPrueba dayReport ({sample_zone['name']}, {yesterday}): HTTP {test_resp.status_code}")
        rl = test_resp.headers.get("ratelimit") or test_resp.headers.get("RateLimit")
        if rl:
            print(f"RateLimit reportado por tado°: {rl}")
        if not test_resp.ok:
            print(
                "AVISO: dayReport no devolvió 200. Si tu instalación es tado° X, es posible "
                "que tado° limite este endpoint en la nube (ver README)."
            )

    print("\n=== TADO_REFRESH_TOKEN ===")
    print("Guárdalo en GitHub -> Settings -> Secrets and variables -> Actions -> TADO_REFRESH_TOKEN")
    print("(NUNCA lo subas a un archivo del repositorio ni lo compartas):\n")
    print(refresh_token)
    print("\n==========================")

    supa_url = os.getenv("SUPABASE_URL", "").strip()
    supa_key = (os.getenv("SUPABASE_SECRET_KEY") or os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    if supa_url and supa_key:
        save_token_to_supabase(supa_url, supa_key, refresh_token, home_id, generation)
        print("\nTambién se guardó el refresh_token directamente en Supabase (public.tado_sync_state).")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
