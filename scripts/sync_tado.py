"""Sincroniza los informes diarios de tado° hacia Supabase.

Diseñado para ejecutarse desde GitHub Actions (diariamente) o en local.
Características:
- Rotación segura de refresh_token: en cuanto tado° devuelve un nuevo token,
  se persiste inmediatamente en public.tado_sync_state antes de pedir datos.
- Autodetección de tado° V3+ (my.tado.com) vs tado° X (hops.tado.com).
- Control estricto de rate limit (la cuenta gratuita de tado° ronda 100 req/día).
- Compatible con claves modernas sb_secret_... (solo cabecera apikey) y JWT legacy.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone
from typing import Any

import requests

CLIENT_ID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46"
TOKEN_URL = "https://login.tado.com/oauth2/token"
TADO_V2_BASE = "https://my.tado.com/api/v2"
TADO_HOPS_BASE = "https://hops.tado.com"
TIMEOUT = 30
RATELIMIT_BUFFER = 5  # Detener antes de agotar completamente la cuota diaria


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_iso_dt(value: str) -> datetime:
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


class SupabaseClient:
    def __init__(self, url: str, secret_key: str) -> None:
        self.base_url = url.rstrip("/")
        self.secret_key = secret_key
        self.session = requests.Session()
        self.session.headers.update(self._headers())

    def _headers(self) -> dict[str, str]:
        headers = {
            "apikey": self.secret_key,
            "Content-Type": "application/json",
            "User-Agent": "smart-home-tado-sync/1.0",
        }
        # Las claves modernas sb_secret_ NO son JWT y no deben ir en Authorization: Bearer
        if not self.secret_key.startswith("sb_"):
            headers["Authorization"] = f"Bearer {self.secret_key}"
        return headers

    def get_sync_state(self) -> dict[str, Any] | None:
        resp = self.session.get(
            f"{self.base_url}/rest/v1/tado_sync_state",
            params={"key": "eq.default", "select": "refresh_token,home_id,generation"},
            timeout=TIMEOUT,
        )
        resp.raise_for_status()
        rows = resp.json()
        return rows[0] if rows else None

    def save_sync_state(
        self,
        refresh_token: str,
        home_id: int | None = None,
        generation: str | None = None,
    ) -> None:
        payload: dict[str, Any] = {
            "key": "default",
            "refresh_token": refresh_token,
            "updated_at": utc_now_iso(),
        }
        if home_id is not None:
            payload["home_id"] = home_id
        if generation is not None:
            payload["generation"] = generation
        resp = self.session.post(
            f"{self.base_url}/rest/v1/tado_sync_state",
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            json=payload,
            timeout=TIMEOUT,
        )
        resp.raise_for_status()

    def upsert_zones(self, rows: list[dict[str, Any]]) -> None:
        if not rows:
            return
        resp = self.session.post(
            f"{self.base_url}/rest/v1/tado_zones",
            params={"on_conflict": "home_id,zone_id"},
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            json=rows,
            timeout=TIMEOUT,
        )
        resp.raise_for_status()

    def get_existing_dates(self, home_id: int, start_date: date, end_date: date) -> set[tuple[str, str]]:
        resp = self.session.get(
            f"{self.base_url}/rest/v1/tado_daily_reports",
            params=[
                ("home_id", f"eq.{home_id}"),
                ("report_date", f"gte.{start_date.isoformat()}"),
                ("report_date", f"lte.{end_date.isoformat()}"),
                ("select", "zone_id,report_date"),
            ],
            timeout=TIMEOUT,
        )
        resp.raise_for_status()
        return {(str(r["zone_id"]), str(r["report_date"])) for r in resp.json()}

    def upsert_daily_reports(self, rows: list[dict[str, Any]]) -> None:
        if not rows:
            return
        resp = self.session.post(
            f"{self.base_url}/rest/v1/tado_daily_reports",
            params={"on_conflict": "home_id,zone_id,report_date"},
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            json=rows,
            timeout=TIMEOUT,
        )
        resp.raise_for_status()

    def create_log(self) -> int:
        resp = self.session.post(
            f"{self.base_url}/rest/v1/tado_sync_logs",
            headers={"Prefer": "return=representation"},
            json={"status": "running", "started_at": utc_now_iso()},
            timeout=TIMEOUT,
        )
        resp.raise_for_status()
        return int(resp.json()[0]["id"])

    def finish_log(
        self,
        log_id: int,
        status: str,
        days_synced: int,
        requests_used: int,
        ratelimit_remaining: int | None,
        generation: str | None,
        message: str,
    ) -> None:
        resp = self.session.patch(
            f"{self.base_url}/rest/v1/tado_sync_logs",
            params={"id": f"eq.{log_id}"},
            headers={"Prefer": "return=minimal"},
            json={
                "finished_at": utc_now_iso(),
                "status": status,
                "days_synced": days_synced,
                "requests_used": requests_used,
                "ratelimit_remaining": ratelimit_remaining,
                "generation": generation,
                "message": message[:1000],
            },
            timeout=TIMEOUT,
        )
        resp.raise_for_status()


class TadoClient:
    def __init__(self, access_token: str, max_requests: int) -> None:
        self.access_token = access_token
        self.max_requests = max_requests
        self.requests_used = 0
        self.ratelimit_remaining: int | None = None
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {access_token}"})

    def _update_ratelimit(self, headers: requests.structures.CaseInsensitiveDict[str]) -> None:
        rl = headers.get("ratelimit")
        if not rl:
            return
        # Ejemplo: "perday";r=94;t=50000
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
                f"Límite de peticiones alcanzado (usadas={self.requests_used}, "
                f"restantes_tado={self.ratelimit_remaining})."
            )
        resp = self.session.get(url, timeout=TIMEOUT)
        self.requests_used += 1
        self._update_ratelimit(resp.headers)
        return resp

    def detect_home_and_zones(self) -> tuple[int, str, list[dict[str, Any]]]:
        me_resp = self.get(f"{TADO_V2_BASE}/me")
        me_resp.raise_for_status()
        homes = me_resp.json().get("homes", [])
        if not homes:
            raise RuntimeError("La cuenta de tado° no tiene ningún hogar asociado.")
        home_id = int(homes[0]["id"])

        home_resp = self.get(f"{TADO_V2_BASE}/homes/{home_id}")
        raw_gen = str(home_resp.json().get("generation", "")).upper() if home_resp.ok else ""
        generation = "x" if "LINE_X" in raw_gen or raw_gen == "X" else "v3"
        zones: list[dict[str, Any]] = []

        if generation == "v3":
            z_resp = self.get(f"{TADO_V2_BASE}/homes/{home_id}/zones")
            if z_resp.ok:
                for z in z_resp.json():
                    zones.append(
                        {
                            "home_id": home_id,
                            "zone_id": str(z["id"]),
                            "name": z["name"],
                            "zone_type": z.get("type", "HEATING"),
                            "generation": "v3",
                            "is_active": True,
                            "updated_at": utc_now_iso(),
                        }
                    )
            else:
                generation = "x"

        if generation == "x" or not zones:
            r_resp = self.get(f"{TADO_HOPS_BASE}/homes/{home_id}/rooms")
            if r_resp.ok:
                generation = "x"
                zones = [
                    {
                        "home_id": home_id,
                        "zone_id": str(r["id"]),
                        "name": r["name"],
                        "zone_type": "HEATING",
                        "generation": "x",
                        "is_active": True,
                        "updated_at": utc_now_iso(),
                    }
                    for r in r_resp.json()
                ]

        return home_id, generation, zones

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
            "Si ha caducado o fue revocado, ejecuta 'python scripts/tado_auth.py' de nuevo."
        )
    data = resp.json()
    return data["access_token"], data.get("refresh_token", refresh_token)


def parse_day_report(
    home_id: int,
    zone_id: str,
    target_date: date,
    report: dict[str, Any],
) -> dict[str, Any]:
    # Recortar estrictamente al día natural local [00:00, 24:00] para evitar solapamientos
    # (tado° suele empezar dayReport a las 23:45 del día anterior)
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
            start_dt = parse_iso_dt(item["from"])
            end_dt = parse_iso_dt(item["to"])
            if day_start and start_dt < day_start:
                start_dt = day_start
            if day_end and end_dt > day_end:
                end_dt = day_end
            secs = int(max(0, round((end_dt - start_dt).total_seconds())))
            if secs <= 0:
                continue
            if val == "LOW":
                low_s += secs
            elif val == "MEDIUM":
                med_s += secs
            elif val == "HIGH":
                high_s += secs
            else:
                med_s += secs
            compact_intervals.append(
                {"from": start_dt.isoformat(), "to": end_dt.isoformat(), "value": val}
            )
    else:
        # Fallback por si alguna zona expone heatingPower en lugar de callForHeat
        hp_intervals = ((report.get("measuredData") or {}).get("heatingPower") or {}).get("dataIntervals") or []
        for item in hp_intervals:
            pct = float((item.get("value") or {}).get("percentage", 0))
            if pct <= 0:
                continue
            start_dt = parse_iso_dt(item["from"])
            end_dt = parse_iso_dt(item["to"])
            if day_start and start_dt < day_start:
                start_dt = day_start
            if day_end and end_dt > day_end:
                end_dt = day_end
            secs = int(max(0, round((end_dt - start_dt).total_seconds())))
            if secs <= 0:
                continue
            if pct < 34:
                val = "LOW"
                low_s += secs
            elif pct < 67:
                val = "MEDIUM"
                med_s += secs
            else:
                val = "HIGH"
                high_s += secs
            compact_intervals.append(
                {"from": start_dt.isoformat(), "to": end_dt.isoformat(), "value": val}
            )

    total_s = min(86400, low_s + med_s + high_s)
    low_s = min(86400, low_s)
    med_s = min(86400, med_s)
    high_s = min(86400, high_s)

    measured = report.get("measuredData") or {}
    temps = [
        float(p["value"]["celsius"])
        for p in (measured.get("insideTemperature") or {}).get("dataPoints", [])
        if p.get("value") and p["value"].get("celsius") is not None
    ]
    humids = [
        float(p["value"]) * 100.0
        for p in (measured.get("humidity") or {}).get("dataPoints", [])
        if p.get("value") is not None
    ]

    weather = report.get("weather") or {}
    out_temps = [
        float(p["value"]["celsius"])
        for p in (weather.get("outsideTemperature") or {}).get("dataPoints", [])
        if p.get("value") and p["value"].get("celsius") is not None
    ]
    if not out_temps:
        out_temps = [
            float(i["value"]["temperature"]["celsius"])
            for i in (weather.get("condition") or {}).get("dataIntervals", [])
            if (i.get("value") or {}).get("temperature", {}).get("celsius") is not None
        ]

    def avg_or_none(values: list[float]) -> float | None:
        return round(sum(values) / len(values), 2) if values else None

    return {
        "home_id": home_id,
        "zone_id": zone_id,
        "report_date": target_date.isoformat(),
        "heating_seconds": total_s,
        "low_seconds": low_s,
        "medium_seconds": med_s,
        "high_seconds": high_s,
        "avg_inside_temp": avg_or_none(temps),
        "min_inside_temp": round(min(temps), 2) if temps else None,
        "max_inside_temp": round(max(temps), 2) if temps else None,
        "avg_humidity": avg_or_none(humids),
        "avg_outside_temp": avg_or_none(out_temps),
        "intervals": compact_intervals,
        "synced_at": utc_now_iso(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Sincroniza informes diarios de tado° a Supabase.")
    parser.add_argument("--days-back", type=int, default=int(os.getenv("DAYS_BACK", "1")))
    parser.add_argument("--max-requests", type=int, default=int(os.getenv("MAX_REQUESTS_PER_RUN", "40")))
    parser.add_argument("--force", action="store_true", default=os.getenv("FORCE_SYNC", "false").lower() == "true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    supa_url = os.getenv("SUPABASE_URL", "").strip()
    supa_key = (os.getenv("SUPABASE_SECRET_KEY") or os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    if not supa_url or not supa_key:
        print("ERROR: Define SUPABASE_URL y SUPABASE_SECRET_KEY.", file=sys.stderr)
        return 1

    sb = SupabaseClient(supa_url, supa_key)
    log_id: int | None = None
    tado: TadoClient | None = None
    generation: str | None = None
    rows_to_upsert: list[dict[str, Any]] = []

    try:
        if not args.dry_run:
            log_id = sb.create_log()

        state = sb.get_sync_state()
        current_refresh = (state or {}).get("refresh_token") or os.getenv("TADO_REFRESH_TOKEN", "").strip()
        if not current_refresh:
            raise RuntimeError(
                "No hay refresh_token en Supabase ni en TADO_REFRESH_TOKEN. "
                "Ejecuta 'python scripts/tado_auth.py' primero."
            )

        access_token, new_refresh = refresh_tado_token(current_refresh)
        # Guardar inmediatamente el token rotado para no perderlo si algo falla después
        if not args.dry_run:
            sb.save_sync_state(
                new_refresh,
                home_id=(state or {}).get("home_id"),
                generation=(state or {}).get("generation"),
            )

        tado = TadoClient(access_token, max_requests=max(5, args.max_requests))
        home_id, generation, zones = tado.detect_home_and_zones()

        if not args.dry_run:
            sb.save_sync_state(new_refresh, home_id=home_id, generation=generation)
            sb.upsert_zones(zones)

        heating_zones = [z for z in zones if z["zone_type"] == "HEATING"] or zones
        today = date.today()
        start_date = today - timedelta(days=max(1, args.days_back) - 1)
        existing = set() if args.force else sb.get_existing_dates(home_id, start_date, today)
        always_refresh_dates = {today.isoformat(), (today - timedelta(days=1)).isoformat()}

        # Recorrer del día más reciente hacia atrás (útil para backfill progresivo sin exceder rate limit)
        stopped_early = False
        missing_reports = 0
        for offset in range(max(1, args.days_back)):
            target_date = today - timedelta(days=offset)
            d_str = target_date.isoformat()
            for zone in heating_zones:
                zid = zone["zone_id"]
                if (zid, d_str) in existing and d_str not in always_refresh_dates:
                    continue
                if not tado.can_request():
                    stopped_early = True
                    break
                report = tado.get_day_report(home_id, zid, target_date)
                if report is None:
                    missing_reports += 1
                    continue
                rows_to_upsert.append(parse_day_report(home_id, zid, target_date, report))
            if stopped_early:
                break

        if not args.dry_run and rows_to_upsert:
            sb.upsert_daily_reports(rows_to_upsert)

        status = "partial" if stopped_early else "ok"
        msg = (
            f"Sincronizados {len(rows_to_upsert)} registros ({len(heating_zones)} zonas, "
            f"gen={generation}, req={tado.requests_used}"
            + (f", cuota_restante={tado.ratelimit_remaining}" if tado.ratelimit_remaining is not None else "")
            + (f", sin_datos={missing_reports}" if missing_reports else "")
            + (", detenido_por_limite_seguro" if stopped_early else "")
            + ")."
        )
        print(msg)

        if log_id is not None:
            sb.finish_log(
                log_id,
                status=status,
                days_synced=len(rows_to_upsert),
                requests_used=tado.requests_used,
                ratelimit_remaining=tado.ratelimit_remaining,
                generation=generation,
                message=msg,
            )
        return 0

    except Exception as exc:
        err_msg = str(exc)
        print(f"ERROR: {err_msg}", file=sys.stderr)
        if log_id is not None:
            try:
                sb.finish_log(
                    log_id,
                    status="error",
                    days_synced=len(rows_to_upsert),
                    requests_used=tado.requests_used if tado else 0,
                    ratelimit_remaining=tado.ratelimit_remaining if tado else None,
                    generation=generation,
                    message=err_msg,
                )
            except Exception:
                pass
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
