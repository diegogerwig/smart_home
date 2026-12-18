"""Sincroniza los informes diarios de tado° en un archivo cifrado AES-256-GCM.

Diseñado para ejecutarse desde GitHub Actions (sin bases de datos externas):
- Lee el refresh_token desde data/token.enc.json (descifrado con TOKEN_ENCRYPTION_KEY),
  o desde TADO_REFRESH_TOKEN / .tado_token.local en la primera ejecución.
- Inmediatamente tras renovar el token, guarda el nuevo refresh_token cifrado en
  data/token.enc.json para no perderlo si ocurre un fallo posterior.
- Descarga dayReport de hoy (y días previos si la cuenta tiene AI Assist / Auto-Assist),
  recortando los tramos estrictamente al día natural local [00:00, 24:00].
- Mezcla con el histórico existente en data/tado.enc.json y lo re-cifra con AES-256-GCM
  usando una clave derivada con PBKDF2-HMAC-SHA256 (600.000 iteraciones) de
  "{DASHBOARD_USER}:{DASHBOARD_PASSWORD}" y un IV aleatorio de 96 bits en cada escritura.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import pathlib
import re
import sys
from datetime import date, datetime, timedelta, timezone
from typing import Any

import requests
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

CLIENT_ID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46"
TOKEN_URL = "https://login.tado.com/oauth2/token"
TADO_V2_BASE = "https://my.tado.com/api/v2"
TADO_HOPS_BASE = "https://hops.tado.com"
TIMEOUT = 30
RATELIMIT_BUFFER = 5
PBKDF2_ITERATIONS = 600_000

APP_DIR = pathlib.Path(__file__).resolve().parent.parent
DATA_DIR = APP_DIR / "data"
DATA_ENC_FILE = DATA_DIR / "tado.enc.json"
TOKEN_ENC_FILE = DATA_DIR / "token.enc.json"
LOCAL_TOKEN_FILE = pathlib.Path(".tado_token.local")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_iso_dt(value: str) -> datetime:
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"))


def derive_user_key(username: str, password: str, salt: bytes, iterations: int) -> bytes:
    secret = f"{username.strip().lower()}:{password}".encode("utf-8")
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=iterations,
    )
    return kdf.derive(secret)


def encrypt_with_password(payload: dict[str, Any], username: str, password: str, salt: bytes | None = None) -> dict[str, Any]:
    use_salt = salt if salt is not None else os.urandom(16)
    iv = os.urandom(12)
    key = derive_user_key(username, password, use_salt, PBKDF2_ITERATIONS)
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ct = AESGCM(key).encrypt(iv, raw, None)
    return {
        "v": 1,
        "alg": "AES-256-GCM",
        "kdf": "PBKDF2-SHA256",
        "iter": PBKDF2_ITERATIONS,
        "salt": b64e(use_salt),
        "iv": b64e(iv),
        "ct": b64e(ct),
    }


def decrypt_with_password(envelope: dict[str, Any], username: str, password: str) -> tuple[dict[str, Any], bytes]:
    salt = b64d(envelope["salt"])
    iv = b64d(envelope["iv"])
    ct = b64d(envelope["ct"])
    iterations = int(envelope.get("iter", PBKDF2_ITERATIONS))
    key = derive_user_key(username, password, salt, iterations)
    raw = AESGCM(key).decrypt(iv, ct, None)
    return json.loads(raw.decode("utf-8")), salt


def parse_hex_key(hex_key: str) -> bytes:
    cleaned = hex_key.strip()
    try:
        key = bytes.fromhex(cleaned)
    except ValueError as exc:
        raise ValueError("TOKEN_ENCRYPTION_KEY debe ser una cadena hexadecimal válida de 64 caracteres (32 bytes).") from exc
    if len(key) != 32:
        raise ValueError(f"TOKEN_ENCRYPTION_KEY debe medir exactamente 32 bytes (64 hex), tiene {len(key)} bytes.")
    return key


def encrypt_token_file(refresh_token: str, key: bytes) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    iv = os.urandom(12)
    raw = json.dumps({"refresh_token": refresh_token, "updated_at": utc_now_iso()}).encode("utf-8")
    ct = AESGCM(key).encrypt(iv, raw, None)
    envelope = {"v": 1, "alg": "AES-256-GCM", "iv": b64e(iv), "ct": b64e(ct)}
    TOKEN_ENC_FILE.write_text(json.dumps(envelope, indent=2) + "\n", encoding="utf-8")


def decrypt_token_file(key: bytes) -> str | None:
    if not TOKEN_ENC_FILE.exists():
        return None
    envelope = json.loads(TOKEN_ENC_FILE.read_text(encoding="utf-8"))
    raw = AESGCM(key).decrypt(b64d(envelope["iv"]), b64d(envelope["ct"]), None)
    return json.loads(raw.decode("utf-8")).get("refresh_token")


def refresh_tado_token(refresh_token: str) -> tuple[str, str]:
    resp = requests.post(
        TOKEN_URL,
        data={
            "client_id": CLIENT_ID,
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        },
        timeout=TIMEOUT,
    )
    if not resp.ok:
        raise RuntimeError(
            f"No se pudo renovar el token de tado° (HTTP {resp.status_code}). "
            "Si caducó o fue revocado, ejecuta 'python scripts/tado_auth.py' de nuevo y actualiza TADO_REFRESH_TOKEN."
        )
    data = resp.json()
    return data["access_token"], data.get("refresh_token", refresh_token)


class TadoClient:
    def __init__(self, access_token: str, max_requests: int) -> None:
        self.max_requests = max_requests
        self.requests_used = 0
        self.ratelimit_remaining: int | None = None
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {access_token}"})

    def _update_ratelimit(self, headers: requests.structures.CaseInsensitiveDict[str]) -> None:
        rl = headers.get("ratelimit")
        if not rl:
            return
        match = re.search(r"r=(\d+)", rl)
        if match:
            self.ratelimit_remaining = int(match.group(1))

    def can_request(self) -> bool:
        if self.requests_used >= self.max_requests:
            return False
        if self.ratelimit_remaining is not None and self.ratelimit_remaining <= RATELIMIT_BUFFER:
            return False
        return True

    def get(self, url: str) -> requests.Response:
        if not self.can_request():
            raise RuntimeError(
                f"Límite seguro de peticiones alcanzado (usadas={self.requests_used}, "
                f"restantes_tado={self.ratelimit_remaining})."
            )
        resp = self.session.get(url, timeout=TIMEOUT)
        self.requests_used += 1
        self._update_ratelimit(resp.headers)
        return resp

    def detect_home_and_zones(self) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        me_resp = self.get(f"{TADO_V2_BASE}/me")
        me_resp.raise_for_status()
        homes = me_resp.json().get("homes", [])
        if not homes:
            raise RuntimeError("La cuenta de tado° no tiene ningún hogar asociado.")
        home_id = int(homes[0]["id"])
        home_name = homes[0].get("name", f"Hogar {home_id}")

        home_resp = self.get(f"{TADO_V2_BASE}/homes/{home_id}")
        raw_gen = str(home_resp.json().get("generation", "")).upper() if home_resp.ok else ""
        generation = "x" if "LINE_X" in raw_gen or raw_gen == "X" else "v3"
        zones: list[dict[str, Any]] = []

        if generation == "v3":
            z_resp = self.get(f"{TADO_V2_BASE}/homes/{home_id}/zones")
            if z_resp.ok:
                zones = [
                    {
                        "zone_id": str(z["id"]),
                        "name": z["name"],
                        "zone_type": z.get("type", "HEATING"),
                        "generation": "v3",
                    }
                    for z in z_resp.json()
                ]
            else:
                generation = "x"

        if generation == "x" or not zones:
            r_resp = self.get(f"{TADO_HOPS_BASE}/homes/{home_id}/rooms")
            if r_resp.ok:
                generation = "x"
                zones = [
                    {
                        "zone_id": str(r["id"]),
                        "name": r["name"],
                        "zone_type": "HEATING",
                        "generation": "x",
                    }
                    for r in r_resp.json()
                ]

        return {"id": home_id, "name": home_name, "generation": generation}, zones

    def get_day_report(self, home_id: int, zone_id: str, target_date: date) -> dict[str, Any] | None:
        url = f"{TADO_V2_BASE}/homes/{home_id}/zones/{zone_id}/dayReport?date={target_date.isoformat()}"
        resp = self.get(url)
        if resp.status_code == 429:
            raise RuntimeError("tado° devolvió HTTP 429 (rate limit diario excedido).")
        # 403 ocurre en cuentas sin AI Assist/Auto-Assist al pedir días anteriores a hoy
        if resp.status_code in (400, 403, 404):
            return None
        resp.raise_for_status()
        return resp.json()


def parse_day_report(zone_id: str, target_date: date, report: dict[str, Any]) -> dict[str, Any]:
    local_tz = datetime.now().astimezone().tzinfo
    day_start = datetime(target_date.year, target_date.month, target_date.day, tzinfo=local_tz)
    day_end = day_start + timedelta(days=1)

    low_s = 0
    med_s = 0
    high_s = 0
    compact_intervals: list[dict[str, str]] = []

    call_for_heat = (report.get("callForHeat") or {}).get("dataIntervals") or []
    if call_for_heat:
        for item in call_for_heat:
            val = str(item.get("value", "NONE")).upper()
            if val == "NONE":
                continue
            start_dt = max(day_start, parse_iso_dt(item["from"]))
            end_dt = min(day_end, parse_iso_dt(item["to"]))
            secs = int(max(0, round((end_dt - start_dt).total_seconds())))
            if secs <= 0:
                continue
            if val == "LOW":
                low_s += secs
            elif val == "HIGH":
                high_s += secs
            else:
                med_s += secs
            compact_intervals.append({
                "from": start_dt.astimezone(local_tz).isoformat(),
                "to": end_dt.astimezone(local_tz).isoformat(),
                "value": val,
            })
    else:
        hp_intervals = ((report.get("measuredData") or {}).get("heatingPower") or {}).get("dataIntervals") or []
        for item in hp_intervals:
            pct = float((item.get("value") or {}).get("percentage", 0))
            if pct <= 0:
                continue
            start_dt = max(day_start, parse_iso_dt(item["from"]))
            end_dt = min(day_end, parse_iso_dt(item["to"]))
            secs = int(max(0, round((end_dt - start_dt).total_seconds())))
            if secs <= 0:
                continue
            if pct < 34:
                val, low_s = "LOW", low_s + secs
            elif pct < 67:
                val, med_s = "MEDIUM", med_s + secs
            else:
                val, high_s = "HIGH", high_s + secs
            compact_intervals.append({
                "from": start_dt.astimezone(local_tz).isoformat(),
                "to": end_dt.astimezone(local_tz).isoformat(),
                "value": val,
            })

    total_s = min(86400, low_s + med_s + high_s)
    measured = report.get("measuredData") or {}
    temps: list[float] = []
    inside_series: list[list[float]] = []
    for p in (measured.get("insideTemperature") or {}).get("dataPoints", []):
        if p.get("value") and p["value"].get("celsius") is not None:
            c = round(float(p["value"]["celsius"]), 1)
            temps.append(c)
            ts = p.get("timestamp")
            if ts:
                dt = parse_iso_dt(ts).astimezone(local_tz)
                if day_start <= dt <= day_end:
                    mins = round((dt - day_start).total_seconds() / 60.0)
                    inside_series.append([mins, c])

    humids = [
        float(p["value"]) * 100.0
        for p in (measured.get("humidity") or {}).get("dataPoints", [])
        if p.get("value") is not None
    ]

    weather = report.get("weather") or {}
    out_temps: list[float] = []
    outside_series: list[list[float]] = []
    for p in (weather.get("outsideTemperature") or {}).get("dataPoints", []):
        if p.get("value") and p["value"].get("celsius") is not None:
            c = round(float(p["value"]["celsius"]), 1)
            out_temps.append(c)
            ts = p.get("timestamp")
            if ts:
                dt = parse_iso_dt(ts).astimezone(local_tz)
                if day_start <= dt <= day_end:
                    outside_series.append([round((dt - day_start).total_seconds() / 60.0), c])
    if not out_temps:
        for i in (weather.get("condition") or {}).get("dataIntervals", []):
            val = (i.get("value") or {}).get("temperature", {}).get("celsius")
            if val is None:
                continue
            c = round(float(val), 1)
            out_temps.append(c)
            if i.get("from"):
                dt_s = max(day_start, parse_iso_dt(i["from"]).astimezone(local_tz))
                if dt_s <= day_end:
                    outside_series.append([round((dt_s - day_start).total_seconds() / 60.0), c])
            if i.get("to"):
                dt_e = min(day_end, parse_iso_dt(i["to"]).astimezone(local_tz))
                if dt_e >= day_start:
                    outside_series.append([round((dt_e - day_start).total_seconds() / 60.0), c])

    def dedup_series(pts: list[list[float]]) -> list[list[float]]:
        seen: dict[int, float] = {}
        for m, v in pts:
            seen[int(m)] = v
        return [[m, seen[m]] for m in sorted(seen)]

    def avg_or_none(values: list[float]) -> float | None:
        return round(sum(values) / len(values), 2) if values else None

    return {
        "zone_id": zone_id,
        "report_date": target_date.isoformat(),
        "heating_seconds": total_s,
        "low_seconds": min(86400, low_s),
        "medium_seconds": min(86400, med_s),
        "high_seconds": min(86400, high_s),
        "avg_inside_temp": avg_or_none(temps),
        "min_inside_temp": round(min(temps), 2) if temps else None,
        "max_inside_temp": round(max(temps), 2) if temps else None,
        "avg_humidity": avg_or_none(humids),
        "avg_outside_temp": avg_or_none(out_temps),
        "min_outside_temp": round(min(out_temps), 2) if out_temps else None,
        "max_outside_temp": round(max(out_temps), 2) if out_temps else None,
        "intervals": compact_intervals,
        "inside_temp_series": dedup_series(inside_series),
        "outside_temp_series": dedup_series(outside_series),
        "synced_at": utc_now_iso(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Sincroniza informes diarios de tado° en JSON cifrado AES-256-GCM.")
    parser.add_argument("--days-back", type=int, default=int(os.getenv("DAYS_BACK", "1")))
    parser.add_argument("--max-requests", type=int, default=int(os.getenv("MAX_REQUESTS_PER_RUN", "40")))
    parser.add_argument("--force", action="store_true", default=os.getenv("FORCE_SYNC", "false").lower() == "true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    dash_user = os.getenv("DASHBOARD_USER", "").strip().lower()
    dash_pass = os.getenv("DASHBOARD_PASSWORD", "").rstrip("\r\n")
    prev_user = os.getenv("PREV_DASHBOARD_USER", "").strip().lower() or dash_user
    prev_pass = os.getenv("PREV_DASHBOARD_PASSWORD", "").rstrip("\r\n") or dash_pass
    token_key_hex = os.getenv("TOKEN_ENCRYPTION_KEY", "").strip()

    if not dash_user:
        print("ERROR: Define DASHBOARD_USER.", file=sys.stderr)
        return 1
    if not dash_pass:
        print("ERROR: Define DASHBOARD_PASSWORD.", file=sys.stderr)
        return 1
    if not token_key_hex and not args.dry_run:
        print("ERROR: Define TOKEN_ENCRYPTION_KEY (64 caracteres hex / 256 bits).", file=sys.stderr)
        return 1

    token_key = parse_hex_key(token_key_hex) if token_key_hex else None

    # 1. Cargar refresh_token (preferencia: token.enc.json > env TADO_REFRESH_TOKEN > .tado_token.local)
    current_refresh: str | None = None
    if token_key and TOKEN_ENC_FILE.exists():
        try:
            current_refresh = decrypt_token_file(token_key)
        except InvalidTag:
            print("AVISO: No se pudo descifrar data/token.enc.json con TOKEN_ENCRYPTION_KEY; probando TADO_REFRESH_TOKEN.", file=sys.stderr)

    if not current_refresh:
        current_refresh = os.getenv("TADO_REFRESH_TOKEN", "").strip() or None
    if not current_refresh and LOCAL_TOKEN_FILE.exists():
        current_refresh = LOCAL_TOKEN_FILE.read_text(encoding="utf-8").strip() or None
    if not current_refresh:
        print("ERROR: No se encontró refresh_token. Ejecuta 'python scripts/tado_auth.py' primero.", file=sys.stderr)
        return 1

    # 2. Renovar y guardar INMEDIATAMENTE el refresh_token rotado
    access_token, new_refresh = refresh_tado_token(current_refresh)
    if not args.dry_run and token_key:
        encrypt_token_file(new_refresh, token_key)
    if LOCAL_TOKEN_FILE.exists() and not os.getenv("GITHUB_ACTIONS"):
        LOCAL_TOKEN_FILE.write_text(new_refresh, encoding="utf-8")

    # 3. Cargar histórico previo si existe data/tado.enc.json
    dataset: dict[str, Any] = {"home": {}, "zones": [], "reports": [], "last_sync": {}}
    reuse_salt: bytes | None = None
    if DATA_ENC_FILE.exists():
        envelope = json.loads(DATA_ENC_FILE.read_text(encoding="utf-8"))
        try:
            dataset, reuse_salt = decrypt_with_password(envelope, dash_user, dash_pass)
        except InvalidTag:
            if (prev_user, prev_pass) != (dash_user, dash_pass):
                dataset, _ = decrypt_with_password(envelope, prev_user, prev_pass)
                reuse_salt = None  # Nuevas credenciales -> nuevo salt
                print("Histórico descifrado con credenciales previas; se re-cifrará con las actuales.")
            else:
                print(
                    "ERROR: No se pudo descifrar data/tado.enc.json con DASHBOARD_USER / HOME_MAIN_DASHBOARD_PASSWORD. "
                    "Comprueba que ambos secrets coinciden con los que cifraron el archivo (o define temporalmente "
                    "PREV_DASHBOARD_USER / HOME_MAIN_PREV_DASHBOARD_PASSWORD para migrar el histórico).",
                    file=sys.stderr,
                )
                return 1

    # 4. Consultar tado°
    tado = TadoClient(access_token, max_requests=max(5, args.max_requests))
    home, zones = tado.detect_home_and_zones()
    heating_zones = [z for z in zones if z["zone_type"] == "HEATING"] or zones

    reports_map: dict[tuple[str, str], dict[str, Any]] = {
        (str(r["zone_id"]), str(r["report_date"])): r for r in dataset.get("reports", [])
    }

    today = date.today()
    always_refresh = {today.isoformat(), (today - timedelta(days=1)).isoformat()}
    days_synced = 0
    missing = 0
    stopped_early = False

    for offset in range(max(1, args.days_back)):
        target_date = today - timedelta(days=offset)
        d_str = target_date.isoformat()
        for zone in heating_zones:
            zid = zone["zone_id"]
            if (zid, d_str) in reports_map and d_str not in always_refresh and not args.force:
                continue
            if not tado.can_request():
                stopped_early = True
                break
            report = tado.get_day_report(home["id"], zid, target_date)
            if report is None:
                missing += 1
                continue
            reports_map[(zid, d_str)] = parse_day_report(zid, target_date, report)
            days_synced += 1
        if stopped_early:
            break

    status = "partial" if stopped_early else "ok"
    sorted_reports = sorted(reports_map.values(), key=lambda r: (r["report_date"], r["zone_id"]), reverse=True)
    msg = (
        f"Sincronizados {days_synced} registros ({len(heating_zones)} zonas, "
        f"gen={home['generation']}, req={tado.requests_used}"
        + (f", cuota_restante={tado.ratelimit_remaining}" if tado.ratelimit_remaining is not None else "")
        + (f", no_disponibles={missing}" if missing else "")
        + (", detenido_por_limite_seguro" if stopped_early else "")
        + ")."
    )

    dataset = {
        "updated_at": utc_now_iso(),
        "home": home,
        "zones": sorted(zones, key=lambda z: z["name"]),
        "reports": sorted_reports,
        "last_sync": {
            "finished_at": utc_now_iso(),
            "status": status,
            "days_synced": days_synced,
            "requests_used": tado.requests_used,
            "ratelimit_remaining": tado.ratelimit_remaining,
            "generation": home["generation"],
            "message": msg,
        },
    }

    if not args.dry_run:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        enc_envelope = encrypt_with_password(dataset, dash_user, dash_pass, salt=reuse_salt)
        DATA_ENC_FILE.write_text(json.dumps(enc_envelope, separators=(",", ":")) + "\n", encoding="utf-8")

    print(msg)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
