"""Sincroniza el consumo eléctrico horario desde Datadis en un JSON cifrado AES-256-GCM.

Diseñado para ejecutarse desde GitHub Actions en un repositorio público (sin bases de datos):
- Autentica contra la API oficial de Datadis con DATADIS_USERNAME (NIF/NIE) y DATADIS_PASSWORD.
- Descarga consumos horarios mes a mes (evitando re-consultar meses cerrados ya completos) y
  potencias máximas demandadas (maxímetro).
- Respeta el límite de 1 consulta/24 h por rango de Datadis (HTTP 429) sin perder histórico.
- Nunca imprime NIF, contraseña, dirección ni CUPS completo en los logs.
- Cifra el conjunto de datos en data/electricity.enc.json con AES-256-GCM y clave derivada
  mediante PBKDF2-HMAC-SHA256 (600.000 iteraciones) de "{DASHBOARD_USER}:{DASHBOARD_PASSWORD}".
"""

from __future__ import annotations

import argparse
import base64
import calendar
import json
import os
import pathlib
import re
import sys
import time
from datetime import date, datetime, timezone
from typing import Any

import requests
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

DATADIS_BASE = "https://datadis.es"
LOGIN_URL = f"{DATADIS_BASE}/nikola-auth/tokens/login"
API_BASE = f"{DATADIS_BASE}/api-private/api"
TIMEOUT = 45
REQUEST_DELAY_SEC = 1.5
PBKDF2_ITERATIONS = 600_000

APP_DIR = pathlib.Path(__file__).resolve().parent.parent
DATA_DIR = APP_DIR / "data"
DATA_ENC_FILE = DATA_DIR / "electricity.enc.json"

# Festivos nacionales fijos en España (no sustituibles) aplicables al peaje 2.0TD (todo el día valle P3).
FIXED_NATIONAL_HOLIDAYS = {
    (1, 1),   # Año Nuevo
    (1, 6),   # Epifanía del Señor
    (5, 1),   # Fiesta del Trabajo
    (8, 15),  # Asunción de la Virgen
    (10, 12), # Fiesta Nacional de España
    (11, 1),  # Todos los Santos
    (12, 6),  # Día de la Constitución
    (12, 8),  # Inmaculada Concepción
    (12, 25), # Natividad del Señor
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def fix_mojibake(text: str) -> str:
    """Repara textos UTF-8 decodificados por error como Latin-1 (p. ej. 'ELÃ\\x89CTRICAS' -> 'ELÉCTRICAS')."""
    if not text or ("Ã" not in text and "Â" not in text):
        return text
    try:
        return text.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return text


def mask_cups(cups: str) -> str:
    cleaned = re.sub(r"\s+", "", cups or "").upper()
    if len(cleaned) <= 8:
        return "****"
    return f"{cleaned[:6]}…{cleaned[-2:]}"


def normalize_cups(cups: str) -> str:
    return re.sub(r"\s+", "", cups or "").upper()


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


def encrypt_with_password(
    payload: dict[str, Any],
    username: str,
    password: str,
    salt: bytes | None = None,
) -> dict[str, Any]:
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


def decrypt_with_password(
    envelope: dict[str, Any],
    username: str,
    password: str,
) -> tuple[dict[str, Any], bytes]:
    salt = b64d(envelope["salt"])
    iv = b64d(envelope["iv"])
    ct = b64d(envelope["ct"])
    iterations = int(envelope.get("iter", PBKDF2_ITERATIONS))
    key = derive_user_key(username, password, salt, iterations)
    raw = AESGCM(key).decrypt(iv, ct, None)
    return json.loads(raw.decode("utf-8")), salt


def easter_sunday(year: int) -> date:
    """Algoritmo gregoriano anónimo para calcular el Domingo de Pascua."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    el = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * el) // 451
    month = (h + el - 7 * m + 114) // 31
    day = ((h + el - 7 * m + 114) % 31) + 1
    return date(year, month, day)


def is_spain_national_holiday(day: date) -> bool:
    if (day.month, day.day) in FIXED_NATIONAL_HOLIDAYS:
        return True
    good_friday = easter_sunday(day.year).toordinal() - 2
    return day.toordinal() == good_friday


def period_20td(day: date, hour_index: int) -> str:
    """Devuelve 'P1' (punta), 'P2' (llano) o 'P3' (valle) para la hora [hour_index, hour_index+1)."""
    if day.weekday() >= 5 or is_spain_national_holiday(day):
        return "P3"
    if 0 <= hour_index < 8:
        return "P3"
    if (10 <= hour_index < 14) or (18 <= hour_index < 22):
        return "P1"
    return "P2"


def iter_months_back(ref: date, count: int) -> list[tuple[int, int]]:
    """Lista de (año, mes) desde el más reciente hacia atrás (máximo `count` meses)."""
    out: list[tuple[int, int]] = []
    year, month = ref.year, ref.month
    for _ in range(max(1, count)):
        out.append((year, month))
        month -= 1
        if month == 0:
            month = 12
            year -= 1
    return out


def month_is_complete(year: int, month: int, days_map: dict[str, dict[str, Any]], today: date) -> bool:
    """True si el mes ya cerró (con margen de 5 días) y todos sus días tienen lecturas reales."""
    num_days = calendar.monthrange(year, month)[1]
    last_day = date(year, month, num_days)
    if (today - last_day).days < 5:
        return False
    for d in range(1, num_days + 1):
        entry = days_map.get(f"{year:04d}-{month:02d}-{d:02d}")
        if not entry:
            return False
        if int(entry.get("samples", 0)) < 23:
            return False
        if str(entry.get("obtain_method", "")).lower() != "real":
            return False
    return True


def parse_datadis_date(raw: str) -> str | None:
    text = (raw or "").strip()
    m = re.match(r"^(\d{4})[/-](\d{2})[/-](\d{2})", text)
    if not m:
        return None
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"


def parse_datadis_hour_index(raw: str) -> int | None:
    """Datadis devuelve '01:00'..'24:00' (donde '01:00' es 00:00–01:00 -> índice 0)."""
    text = (raw or "").strip()
    m = re.match(r"^(\d{1,2}):(\d{2})", text)
    if not m:
        return None
    hh = int(m.group(1))
    mm = int(m.group(2))
    if hh == 24 and mm == 0:
        return 23
    if 1 <= hh <= 23 and mm == 0:
        return hh - 1
    if 0 <= hh <= 23:
        return hh
    return None


class RateLimitError(RuntimeError):
    """Datadis respondió HTTP 429 (consulta repetida dentro de las últimas 24 h)."""


class DatadisClient:
    def __init__(self, username: str, password: str, max_requests: int = 40) -> None:
        self.username = username.strip()
        self.password = password
        self.max_requests = max(4, max_requests)
        self.requests_used = 0
        self._last_req_ts = 0.0
        self.session = requests.Session()
        self.session.headers.update(
            {
                "User-Agent": "SmartHome-ElectricitySync/1.0",
                "Accept": "application/json, text/plain, */*",
            }
        )

    def _throttle(self) -> None:
        elapsed = time.monotonic() - self._last_req_ts
        if self._last_req_ts > 0 and elapsed < REQUEST_DELAY_SEC:
            time.sleep(REQUEST_DELAY_SEC - elapsed)
        self._last_req_ts = time.monotonic()

    def login(self) -> None:
        self._throttle()
        resp = self.session.post(
            LOGIN_URL,
            data={"username": self.username, "password": self.password},
            timeout=TIMEOUT,
        )
        self.requests_used += 1
        if resp.status_code == 401 or resp.status_code == 403:
            raise RuntimeError(
                f"Credenciales rechazadas por Datadis (HTTP {resp.status_code}). "
                "Revisa HOME_MAIN_DATADIS_USERNAME (NIF/NIE) y HOME_MAIN_DATADIS_PASSWORD."
            )
        if not resp.ok:
            raise RuntimeError(f"Error al iniciar sesión en Datadis (HTTP {resp.status_code}).")

        token = resp.text.strip().strip('"')
        if token.startswith("{"):
            try:
                token = str(resp.json().get("token") or resp.json().get("access_token") or "").strip()
            except ValueError:
                pass
        if not token or len(token) < 20:
            raise RuntimeError("Datadis devolvió un token vacío o con formato inesperado.")
        self.session.headers["Authorization"] = f"Bearer {token}"

    def _get_json(self, endpoints: list[str], params: dict[str, Any] | None = None) -> Any:
        last_status = None
        for idx, ep in enumerate(endpoints):
            if self.requests_used >= self.max_requests:
                raise RuntimeError("Se alcanzó el límite seguro de peticiones de esta ejecución.")
            self._throttle()
            resp = self.session.get(f"{API_BASE}/{ep}", params=params or {}, timeout=TIMEOUT)
            self.requests_used += 1
            last_status = resp.status_code

            if resp.status_code == 429:
                raise RateLimitError(f"HTTP 429 en {ep} (límite de Datadis; se reintentará en la próxima ejecución).")
            if resp.status_code in (404, 405) and idx + 1 < len(endpoints):
                continue
            if resp.status_code == 204 or not resp.content.strip():
                return []
            if not resp.ok:
                raise RuntimeError(f"Error HTTP {resp.status_code} en {ep}.")
            try:
                return json.loads(resp.content.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                try:
                    return resp.json()
                except ValueError as exc:
                    raise RuntimeError(f"Respuesta no JSON en {ep}.") from exc

        raise RuntimeError(f"Ningún endpoint respondió correctamente (último HTTP {last_status}).")

    def get_supplies(self, authorized_nif: str = "") -> list[dict[str, Any]]:
        params = {"authorizedNif": authorized_nif} if authorized_nif else {}
        data = self._get_json(["get-supplies-v2", "get-supplies"], params=params)
        if isinstance(data, dict):
            self._log_distributor_errors("get-supplies", data)
            return list(data.get("supplies") or [])
        return list(data) if isinstance(data, list) else []

    def get_contract_detail(
        self,
        cups: str,
        distributor_code: str,
        authorized_nif: str = "",
    ) -> dict[str, Any] | None:
        params: dict[str, Any] = {"cups": cups, "distributorCode": distributor_code}
        if authorized_nif:
            params["authorizedNif"] = authorized_nif
        data = self._get_json(["get-contract-detail-v2", "get-contract-detail"], params=params)
        items: list[dict[str, Any]]
        if isinstance(data, dict):
            self._log_distributor_errors("get-contract-detail", data)
            items = list(data.get("contract") or [])
        elif isinstance(data, list):
            items = data
        else:
            items = []
        return items[0] if items else None

    def get_consumption(
        self,
        cups: str,
        distributor_code: str,
        year: int,
        month: int,
        point_type: int = 5,
        measurement_type: int = 0,
        authorized_nif: str = "",
    ) -> list[dict[str, Any]]:
        ym = f"{year:04d}/{month:02d}"
        params: dict[str, Any] = {
            "cups": cups,
            "distributorCode": distributor_code,
            "startDate": ym,
            "endDate": ym,
            "measurementType": str(measurement_type),
            "pointType": str(point_type),
        }
        if authorized_nif:
            params["authorizedNif"] = authorized_nif
        data = self._get_json(["get-consumption-data-v2", "get-consumption-data"], params=params)
        if isinstance(data, dict):
            self._log_distributor_errors(f"get-consumption {ym}", data)
            return list(data.get("timeCurve") or [])
        return list(data) if isinstance(data, list) else []

    def get_max_power(
        self,
        cups: str,
        distributor_code: str,
        start_ym: str,
        end_ym: str,
        authorized_nif: str = "",
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "cups": cups,
            "distributorCode": distributor_code,
            "startDate": start_ym,
            "endDate": end_ym,
        }
        if authorized_nif:
            params["authorizedNif"] = authorized_nif
        data = self._get_json(["get-max-power-v2", "get-max-power"], params=params)
        if isinstance(data, dict):
            self._log_distributor_errors("get-max-power", data)
            return list(data.get("maxPower") or [])
        return list(data) if isinstance(data, list) else []

    @staticmethod
    def _log_distributor_errors(label: str, payload: dict[str, Any]) -> None:
        errs = payload.get("distributorError")
        if errs:
            print(f"AVISO Datadis ({label}): la distribuidora devolvió {len(errs)} aviso(s).", file=sys.stderr)


def select_supply(supplies: list[dict[str, Any]], target_cups: str) -> dict[str, Any]:
    if not supplies:
        raise RuntimeError("Datadis no devolvió ningún punto de suministro (CUPS) para esta cuenta.")
    want = normalize_cups(target_cups)
    if want:
        for s in supplies:
            if normalize_cups(str(s.get("cups", ""))) == want:
                return s
        raise RuntimeError(f"No se encontró el CUPS configurado ({mask_cups(want)}) entre los {len(supplies)} suministros.")
    # Preferir el suministro activo (sin validDateTo)
    active = [s for s in supplies if not str(s.get("validDateTo") or "").strip()]
    return active[0] if active else supplies[0]


def aggregate_consumption(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    buckets: dict[str, dict[str, Any]] = {}
    for row in rows:
        iso = parse_datadis_date(str(row.get("date", "")))
        h_idx = parse_datadis_hour_index(str(row.get("time", "")))
        if not iso or h_idx is None:
            continue
        try:
            kwh = float(row.get("consumptionKWh") or 0.0)
        except (TypeError, ValueError):
            kwh = 0.0
        try:
            surplus = float(row.get("surplusEnergyKWh") or 0.0)
        except (TypeError, ValueError):
            surplus = 0.0
        method = str(row.get("obtainMethod") or "Estimada").strip()

        b = buckets.setdefault(
            iso,
            {"hours": [0.0] * 24, "surplus": 0.0, "samples": 0, "all_real": True},
        )
        b["hours"][h_idx] += max(0.0, kwh)
        b["surplus"] += max(0.0, surplus)
        b["samples"] += 1
        if method.lower() != "real":
            b["all_real"] = False

    out: dict[str, dict[str, Any]] = {}
    for iso, b in buckets.items():
        day_obj = date.fromisoformat(iso)
        hours = [round(v, 4) for v in b["hours"]]
        p1 = p2 = p3 = 0.0
        for idx, val in enumerate(hours):
            per = period_20td(day_obj, idx)
            if per == "P1":
                p1 += val
            elif per == "P2":
                p2 += val
            else:
                p3 += val
        out[iso] = {
            "date": iso,
            "hours": hours,
            "total_kwh": round(sum(hours), 4),
            "p1_kwh": round(p1, 4),
            "p2_kwh": round(p2, 4),
            "p3_kwh": round(p3, 4),
            "surplus_kwh": round(b["surplus"], 4),
            "obtain_method": "Real" if b["all_real"] else "Estimada",
            "samples": b["samples"],
        }
    return out


def merge_max_power(
    existing: list[dict[str, Any]],
    rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for item in existing:
        m = str(item.get("month", ""))
        p = str(item.get("period", ""))
        if m and p:
            by_key[(m, p)] = item

    for row in rows:
        iso = parse_datadis_date(str(row.get("date", "")))
        if not iso:
            continue
        month = iso[:7]
        raw_period = str(row.get("period", "")).strip().upper()
        if raw_period in ("1", "P1"):
            period = "P1"
        elif raw_period in ("2", "P2"):
            period = "P2"
        elif raw_period.startswith("P"):
            period = raw_period
        else:
            period = f"P{raw_period}" if raw_period.isdigit() else "P1"
        try:
            kw = float(row.get("maxPower") or 0.0)
        except (TypeError, ValueError):
            continue
        if kw <= 0:
            continue
        # Algunos registros vienen en W en lugar de kW si superan 100
        if kw > 100:
            kw = kw / 1000.0
        entry = {
            "month": month,
            "date": iso,
            "time": str(row.get("time") or "").strip(),
            "period": period,
            "max_power_kw": round(kw, 3),
        }
        prev = by_key.get((month, period))
        if not prev or entry["max_power_kw"] >= float(prev.get("max_power_kw", 0.0)):
            by_key[(month, period)] = entry

    return sorted(by_key.values(), key=lambda x: (x["month"], x["period"]))


def load_existing_dataset(
    dash_user: str,
    dash_pass: str,
    prev_user: str,
    prev_pass: str,
) -> tuple[dict[str, Any], bytes | None]:
    empty: dict[str, Any] = {"supply": {}, "days": [], "max_power": [], "last_sync": {}}
    if not DATA_ENC_FILE.exists():
        return empty, None
    envelope = json.loads(DATA_ENC_FILE.read_text(encoding="utf-8"))
    try:
        return decrypt_with_password(envelope, dash_user, dash_pass)
    except InvalidTag:
        if (prev_user, prev_pass) != (dash_user, dash_pass):
            dataset, _ = decrypt_with_password(envelope, prev_user, prev_pass)
            print("Histórico descifrado con credenciales previas; se re-cifrará con las actuales.")
            return dataset, None
        raise RuntimeError(
            "No se pudo descifrar data/electricity.enc.json con DASHBOARD_USER / HOME_MAIN_DASHBOARD_PASSWORD. "
            "Define temporalmente PREV_DASHBOARD_USER / HOME_MAIN_PREV_DASHBOARD_PASSWORD para migrar el histórico."
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="Sincroniza consumo eléctrico de Datadis en JSON cifrado AES-256-GCM.")
    parser.add_argument("--months-back", type=int, default=int(os.getenv("MONTHS_BACK", "2")))
    parser.add_argument("--initial-months-back", type=int, default=int(os.getenv("INITIAL_MONTHS_BACK", "24")))
    parser.add_argument("--max-requests", type=int, default=int(os.getenv("MAX_REQUESTS_PER_RUN", "40")))
    parser.add_argument("--cups", default=os.getenv("DATADIS_CUPS", ""))
    parser.add_argument("--require-cups", action="store_true", default=os.getenv("REQUIRE_CUPS", "false").lower() == "true")
    parser.add_argument("--force", action="store_true", default=os.getenv("FORCE_SYNC", "false").lower() == "true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    dash_user = os.getenv("DASHBOARD_USER", "").strip().lower()
    dash_pass = os.getenv("DASHBOARD_PASSWORD", "").rstrip("\r\n")
    prev_user = os.getenv("PREV_DASHBOARD_USER", "").strip().lower() or dash_user
    prev_pass = os.getenv("PREV_DASHBOARD_PASSWORD", "").rstrip("\r\n") or dash_pass
    datadis_user = os.getenv("DATADIS_USERNAME", "").strip()
    datadis_pass = os.getenv("DATADIS_PASSWORD", "").rstrip("\r\n")
    authorized_nif = os.getenv("DATADIS_AUTHORIZED_NIF", "").strip()

    if not dash_user and not args.dry_run:
        print("ERROR: Define DASHBOARD_USER.", file=sys.stderr)
        return 1
    if not dash_pass and not args.dry_run:
        print("ERROR: Define DASHBOARD_PASSWORD.", file=sys.stderr)
        return 1
    if not datadis_user or not datadis_pass:
        print("ERROR: Define DATADIS_USERNAME y DATADIS_PASSWORD.", file=sys.stderr)
        return 1
    if args.require_cups and not normalize_cups(args.cups):
        print("ERROR: Define DATADIS_CUPS para evitar mezclar contadores de la misma cuenta.", file=sys.stderr)
        return 1

    try:
        dataset, reuse_salt = (
            ({"supply": {}, "days": [], "max_power": [], "last_sync": {}}, None)
            if args.dry_run and not (dash_user and dash_pass)
            else load_existing_dataset(dash_user, dash_pass, prev_user, prev_pass)
        )
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    days_map: dict[str, dict[str, Any]] = {
        str(d["date"]): d for d in dataset.get("days", []) if d.get("date")
    }
    max_power_list: list[dict[str, Any]] = list(dataset.get("max_power", []))

    client = DatadisClient(datadis_user, datadis_pass, max_requests=args.max_requests)
    try:
        client.login()
        supplies = client.get_supplies(authorized_nif=authorized_nif)
        supply_raw = select_supply(supplies, args.cups)
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    cups = normalize_cups(str(supply_raw.get("cups", "")))
    distributor_code = str(supply_raw.get("distributorCode") or os.getenv("DATADIS_DISTRIBUTOR_CODE", "")).strip()
    distributor_name = fix_mojibake(str(supply_raw.get("distributor") or "Distribuidora").strip())
    point_type = int(supply_raw.get("pointType") or 5)

    # Detalle de contrato (opcional, solo para metadatos no personales como potencia contratada)
    contracted_powers = list(dataset.get("supply", {}).get("contracted_power_kw") or [])
    access_tariff = str(dataset.get("supply", {}).get("tariff") or "2.0TD")
    if not contracted_powers or args.force:
        try:
            contract = client.get_contract_detail(cups, distributor_code, authorized_nif=authorized_nif)
            if contract:
                powers = contract.get("contractedPowerkW") or contract.get("contractedPowerKw") or []
                if isinstance(powers, list) and powers:
                    contracted_powers = [round(float(p), 3) for p in powers if p is not None]
                if contract.get("accessFare"):
                    access_tariff = fix_mojibake(str(contract["accessFare"]).strip())
        except Exception as exc:
            print(f"AVISO: No se pudo obtener el detalle de contrato ({exc}).", file=sys.stderr)

    today = date.today()
    prev_backfill = int(dataset.get("backfill_months") or 0)
    needs_backfill = args.initial_months_back > 0 and prev_backfill < args.initial_months_back
    requested_months = max(args.months_back, args.initial_months_back) if needs_backfill else args.months_back
    effective_months = min(max(1, requested_months), 24)
    months = iter_months_back(today, effective_months)
    if needs_backfill:
        print(f"Carga histórica inicial pendiente (prev={prev_backfill}): solicitando hasta {effective_months} meses.")
    months_fetched = 0
    months_skipped = 0
    days_updated = 0
    rate_limited = 0
    errors = 0

    for year, month in months:
        if not args.force and month_is_complete(year, month, days_map, today):
            months_skipped += 1
            continue
        try:
            rows = client.get_consumption(
                cups=cups,
                distributor_code=distributor_code,
                year=year,
                month=month,
                point_type=point_type,
                measurement_type=0,
                authorized_nif=authorized_nif,
            )
        except RateLimitError as exc:
            print(f"AVISO: {exc}", file=sys.stderr)
            rate_limited += 1
            if rate_limited >= 3:
                break
            continue
        except RuntimeError as exc:
            print(f"AVISO: No se pudo descargar {year:04d}-{month:02d}: {exc}", file=sys.stderr)
            errors += 1
            continue

        months_fetched += 1
        parsed = aggregate_consumption(rows)
        for iso, entry in parsed.items():
            days_map[iso] = entry
            days_updated += 1

    # Potencias máximas (maxímetro)
    mp_months = iter_months_back(today, min(max(12, effective_months), 24))
    start_y, start_m = mp_months[-1]
    end_y, end_m = mp_months[0]
    try:
        mp_rows = client.get_max_power(
            cups=cups,
            distributor_code=distributor_code,
            start_ym=f"{start_y:04d}/{start_m:02d}",
            end_ym=f"{end_y:04d}/{end_m:02d}",
            authorized_nif=authorized_nif,
        )
        max_power_list = merge_max_power(max_power_list, mp_rows)
    except RateLimitError as exc:
        print(f"AVISO: {exc}", file=sys.stderr)
        rate_limited += 1
    except Exception as exc:
        print(f"AVISO: No se pudo obtener el maxímetro ({exc}).", file=sys.stderr)

    status = "ok"
    if rate_limited and months_fetched == 0:
        status = "rate_limited"
    elif rate_limited or errors:
        status = "partial"

    sorted_days = sorted(days_map.values(), key=lambda d: d["date"])
    msg = (
        f"Sync completada: "
        f"{months_fetched} mes(es) consultados, {months_skipped} omitidos (completos), "
        f"{days_updated} día(s) actualizados, {len(sorted_days)} días en histórico, "
        f"req={client.requests_used}"
        + (f", 429={rate_limited}" if rate_limited else "")
        + (f", errores={errors}" if errors else "")
        + "."
    )

    new_backfill = max(prev_backfill, effective_months) if (rate_limited == 0 and errors == 0) else prev_backfill
    new_dataset = {
        "updated_at": utc_now_iso(),
        "backfill_months": new_backfill,
        "supply": {
            "cups_masked": mask_cups(cups),
            "distributor": distributor_name,
            "distributor_code": distributor_code,
            "point_type": point_type,
            "tariff": access_tariff,
            "contracted_power_kw": contracted_powers,
        },
        "days": sorted_days,
        "max_power": max_power_list,
        "last_sync": {
            "finished_at": utc_now_iso(),
            "status": status,
            "months_fetched": months_fetched,
            "months_skipped": months_skipped,
            "days_updated": days_updated,
            "total_days": len(sorted_days),
            "requests_used": client.requests_used,
            "message": msg,
        },
    }

    if not args.dry_run:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        # Solo reescribir si cambió algo real (o si no existía el archivo), evitando commits vacíos
        prev_days_json = json.dumps(dataset.get("days", []), separators=(",", ":"), sort_keys=True)
        new_days_json = json.dumps(sorted_days, separators=(",", ":"), sort_keys=True)
        prev_mp_json = json.dumps(dataset.get("max_power", []), separators=(",", ":"), sort_keys=True)
        new_mp_json = json.dumps(max_power_list, separators=(",", ":"), sort_keys=True)
        data_changed = (
            (prev_days_json != new_days_json)
            or (prev_mp_json != new_mp_json)
            or (new_backfill != prev_backfill)
            or not DATA_ENC_FILE.exists()
        )
        if data_changed or reuse_salt is None or args.force:
            enc_envelope = encrypt_with_password(new_dataset, dash_user, dash_pass, salt=reuse_salt)
            DATA_ENC_FILE.write_text(json.dumps(enc_envelope, separators=(",", ":")) + "\n", encoding="utf-8")
        else:
            print("Sin novedades en los datos; se conserva el archivo cifrado actual.")

    print(msg)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
