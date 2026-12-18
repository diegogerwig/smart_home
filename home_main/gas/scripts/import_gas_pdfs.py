"""Extrae cifras de facturas de gas (PDF) y las cifra en data/gas.enc.json (AES-256-GCM).

Privacidad:
- Solo extrae fechas, lecturas en m3, kWh, factores y importes en EUR.
- NO guarda nombre, NIF, dirección, IBAN, CUPS, nº de contrato ni nº de factura.
- El archivo intermedio sin cifrar (gas_bills.json.local) está ignorado por Git (*.local).
- El archivo cifrado (data/gas.enc.json) usa exactamente el mismo formato AES-256-GCM +
  PBKDF2-HMAC-SHA256 (600.000 iteraciones) que heating y electricity.
"""

from __future__ import annotations

import argparse
import base64
import getpass
import json
import os
import pathlib
import re
import sys
from datetime import date, datetime, timezone
from typing import Any

import pymupdf
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

PBKDF2_ITERATIONS = 600_000
APP_DIR = pathlib.Path(__file__).resolve().parent.parent
DATA_DIR = APP_DIR / "data"
LOCAL_JSON_FILE = DATA_DIR / "gas_bills.json.local"
ENC_JSON_FILE = DATA_DIR / "gas.enc.json"

MONTHS_ES = {
    "enero": 1, "febrero": 2, "marzo": 3, "abril": 4,
    "mayo": 5, "junio": 6, "julio": 7, "agosto": 8,
    "septiembre": 9, "setiembre": 9, "octubre": 10, "noviembre": 11, "diciembre": 12,
}

EUR_SYM = r"(?:€|È|„|ë|EUR)"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_es_float(text: str) -> float:
    cleaned = re.sub(r"\s+", "", text or "")
    cleaned = cleaned.replace(".", "").replace(",", ".")
    return float(cleaned)


def ddmmyyyy_to_iso(text: str) -> str:
    d, m, y = text.strip().split("/")
    return f"{int(y):04d}-{int(m):02d}-{int(d):02d}"


def parse_issue_date(text: str) -> str | None:
    m = re.search(
        r"Fecha de emisión(?: de factura)?\s+(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})",
        text,
        re.IGNORECASE,
    )
    if m:
        day = int(m.group(1))
        month = MONTHS_ES.get(m.group(2).lower())
        year = int(m.group(3))
        if month:
            return f"{year:04d}-{month:02d}-{day:02d}"
    m2 = re.search(r"Fecha de emisión(?: de factura)?\s+(\d{2}/\d{2}/\d{4})", text, re.IGNORECASE)
    if m2:
        return ddmmyyyy_to_iso(m2.group(1))
    return None


def parse_section_amounts(block: str, heading: str) -> list[float]:
    """Extrae los importes finales (en €) de todas las líneas asociadas a un concepto."""
    amounts: list[float] = []
    lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
    for i, ln in enumerate(lines):
        if heading.lower() in ln.lower():
            # Buscar importes en la misma línea o las siguientes hasta otro título en mayúsculas/concepto
            m_same = re.search(r"(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*€", ln)
            if m_same:
                amounts.append(parse_es_float(m_same.group(1)))
                continue
            for j in range(i + 1, min(i + 6, len(lines))):
                nxt = lines[j]
                if re.match(r"^(TOTAL|Energía|Término|Impuesto|SERVICIOS|Alquiler|IMPORTE|IVA|Descuento|Regularización|Cuota)", nxt, re.IGNORECASE):
                    break
                m_amt = re.match(r"^(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM + r"?$", nxt)
                if m_amt:
                    amounts.append(parse_es_float(m_amt.group(1)))
    return amounts


def parse_pdf(pdf_path: pathlib.Path) -> dict[str, Any] | None:
    name_low = pdf_path.name.lower()
    if "contrato" in name_low or "revisión" in name_low or "revision" in name_low:
        return None

    doc = pymupdf.open(pdf_path)
    full_text = "\n".join(page.get_text("text") for page in doc[:3])
    doc.close()

    if "factura" not in full_text.lower() or ("gas" not in full_text.lower() and "m3" not in full_text.lower()):
        return None

    # Periodo de facturación
    m_per = re.search(
        r"Periodo de facturación\s+(\d{2}/\d{2}/\d{4})\s*[-–a]\s*(\d{2}/\d{2}/\d{4})",
        full_text,
        re.IGNORECASE,
    )
    if not m_per:
        m_per = re.search(
            r"Consumo en m3:\s*(?:real|estimada?)\s+-?[\d.]+\s*m3\s+de\s+(\d{2}/\d{2}/\d{4})\s+a\s+(\d{2}/\d{2}/\d{4})",
            full_text,
            re.IGNORECASE,
        )
    if not m_per:
        return None

    start_date = ddmmyyyy_to_iso(m_per.group(1))
    end_date = ddmmyyyy_to_iso(m_per.group(2))
    days = max(1, (date.fromisoformat(end_date) - date.fromisoformat(start_date)).days)
    issue_date = parse_issue_date(full_text) or end_date

    # Total factura
    m_tot = re.search(r"TOTAL IMPORTE FACTURA:?\s+(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM, full_text)
    if not m_tot:
        m_tot = re.search(r"TOTAL A PAGAR:?\s+(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM, full_text)
    if not m_tot:
        return None
    total_eur = parse_es_float(m_tot.group(1))

    # Lecturas y consumo
    m_cur = re.search(r"Lectura actual:\s*(real|estimada?)\s+([\d.]+)\s*m3", full_text, re.IGNORECASE)
    m_prev = re.search(r"Lectura anterior:\s*(real|estimada?)\s+([\d.]+)\s*m3", full_text, re.IGNORECASE)
    m_m3 = re.search(r"Consumo en m3(?:\s*:\s*(?:real|estimada?))?\s+(-?[\d.,]+)\s*m3", full_text, re.IGNORECASE)
    m_kwh = re.search(r"Consumo kWh(?:\s*:\s*(?:real|estimada?))?\s+(-?[\d.,]+)\s*kWh", full_text, re.IGNORECASE)
    m_fc = re.search(r"Factor de corrección\s+x\s*([\d.,]+)", full_text, re.IGNORECASE)
    m_pcs = re.search(r"Poder Calorífico Superior \(PCS\)\s+x\s*([\d.,]+)", full_text, re.IGNORECASE)

    reading_cur = int(round(parse_es_float(m_cur.group(2)))) if m_cur else None
    reading_prev = int(round(parse_es_float(m_prev.group(2)))) if m_prev else None
    reading_type = "Real"
    if m_cur and "estim" in m_cur.group(1).lower():
        reading_type = "Estimada"
    elif "lectura estimada" in full_text.lower() and not (m_cur and "real" in m_cur.group(1).lower()):
        reading_type = "Estimada"

    m3 = round(parse_es_float(m_m3.group(1)), 2) if m_m3 else None
    if m3 is None and reading_cur is not None and reading_prev is not None:
        m3 = float(reading_cur - reading_prev)
    kwh = round(parse_es_float(m_kwh.group(1)), 2) if m_kwh else None
    correction_factor = round(parse_es_float(m_fc.group(1)), 5) if m_fc else None
    pcs = round(parse_es_float(m_pcs.group(1)), 4) if m_pcs else None

    # Fallback de kWh en facturas con regularización ("Consumo Neto (kWh)") o "Energía facturada"
    if kwh is None:
        m_net = re.search(r"Consumo Neto\s*\(kWh\)\s+(-?\d{1,3}(?:\.\d{3})*(?:,\d+)?)", full_text, re.IGNORECASE)
        if m_net:
            kwh = round(parse_es_float(m_net.group(1)), 2)
    if kwh is None:
        en_kwhs = re.findall(
            r"Energía facturada\s+(-?\d{1,3}(?:\.\d{3})*(?:,\d+)?)\s*kWh",
            full_text,
            re.IGNORECASE,
        )
        if en_kwhs:
            kwh = round(sum(parse_es_float(v) for v in en_kwhs), 2)
    if m3 is None and kwh is not None and correction_factor and pcs:
        m3 = round(kwh / (correction_factor * pcs), 2)
    elif m3 is None and kwh is not None:
        # Factor medio España (FC * PCS ≈ 12,15 kWh/m3)
        m3 = round(kwh / 12.15, 2)

    # Desglose de importes (página 2 / detalle)
    fixed_eur = round(sum(parse_section_amounts(full_text, "Término fijo")), 2)
    variable_eur = round(sum(parse_section_amounts(full_text, "Energía facturada")), 2)
    gas_tax_eur = round(sum(parse_section_amounts(full_text, "Impuesto sobre gas natural")), 2)
    services_eur = 0.0
    m_srv = re.search(r"TOTAL SERVICIOS Y OTROS CONCEPTOS\s+(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM, full_text)
    if m_srv:
        services_eur = parse_es_float(m_srv.group(1))
    else:
        services_eur = round(sum(parse_section_amounts(full_text, "Alquiler equipos de medida")), 2)

    iva_matches = re.findall(
        r"IVA(?:\s+Reducido(?:\s*\(\*\))?)?\s+\d+\s*%\s*s/[^\n]+\n?\s*(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM + r"?",
        full_text,
        re.IGNORECASE,
    )
    iva_eur = parse_es_float(iva_matches[-1]) if iva_matches else 0.0
    if iva_eur == 0.0:
        m_base = re.search(r"IMPORTE TOTAL\s+(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM + r"?", full_text)
        if m_base:
            iva_eur = round(total_eur - parse_es_float(m_base.group(1)), 2)

    # Si no se encontró desglose detallado de energía, intentar sumar desde resumen
    m_en_tot = re.search(r"TOTAL ENERGÍA\s+(-?\d{1,3}(?:\.\d{3})*,\d{2})\s*" + EUR_SYM, full_text)
    if m_en_tot and fixed_eur == 0 and variable_eur == 0:
        variable_eur = round(parse_es_float(m_en_tot.group(1)) - gas_tax_eur, 2)

    # Peaje/tarifa genérica (sin proveedor)
    tariff = ""
    m_tar = re.search(r"Tarifa de suministro:\s*([A-Z0-9.]+)", full_text)
    if m_tar:
        tariff = m_tar.group(1).strip()
    else:
        m_atr = re.search(r"TARIFA PEAJE\s+([A-Z0-9.]+)", full_text)
        if m_atr:
            tariff = m_atr.group(1).strip()

    is_credit = total_eur < 0
    is_replacement = "rectifica y sustituye" in full_text.lower()

    return {
        "start_date": start_date,
        "end_date": end_date,
        "issue_date": issue_date,
        "days": days,
        "reading_prev": reading_prev,
        "reading_cur": reading_cur,
        "m3": m3,
        "kwh": kwh,
        "correction_factor": correction_factor,
        "pcs": pcs,
        "reading_type": reading_type,
        "tariff": tariff,
        "fixed_eur": fixed_eur,
        "variable_eur": variable_eur,
        "services_eur": services_eur,
        "gas_tax_eur": gas_tax_eur,
        "iva_eur": iva_eur,
        "total_eur": total_eur,
        "is_credit": is_credit,
        "_is_replacement": is_replacement,
    }


def derive_user_key(username: str, password: str, salt: bytes, iterations: int) -> bytes:
    secret = f"{username.strip().lower()}:{password}".encode("utf-8")
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=iterations)
    return kdf.derive(secret)


def encrypt_with_password(payload: dict[str, Any], username: str, password: str) -> dict[str, Any]:
    salt = os.urandom(16)
    iv = os.urandom(12)
    key = derive_user_key(username, password, salt, PBKDF2_ITERATIONS)
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ct = AESGCM(key).encrypt(iv, raw, None)
    return {
        "v": 1,
        "alg": "AES-256-GCM",
        "kdf": "PBKDF2-SHA256",
        "iter": PBKDF2_ITERATIONS,
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
        "ct": base64.b64encode(ct).decode("ascii"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Importa facturas de gas PDF y las cifra en AES-256-GCM.")
    parser.add_argument("--dir", dest="pdf_dir", default="", help="Carpeta con las facturas de gas en PDF.")
    parser.add_argument("--encrypt", action="store_true", help="Cifrar gas_bills.json.local en data/gas.enc.json.")
    parser.add_argument("--encrypt-only", action="store_true", help="Solo cifrar el gas_bills.json.local existente.")
    args = parser.parse_args()

    bills: list[dict[str, Any]] = []
    if args.encrypt_only:
        if not LOCAL_JSON_FILE.exists():
            print(f"ERROR: No existe {LOCAL_JSON_FILE}.", file=sys.stderr)
            return 1
        data = json.loads(LOCAL_JSON_FILE.read_text(encoding="utf-8"))
        bills = list(data.get("bills") or [])
    else:
        if not args.pdf_dir:
            print("ERROR: Indica --dir <carpeta_facturas> o --encrypt-only.", file=sys.stderr)
            return 1
        folder = pathlib.Path(args.pdf_dir)
        if not folder.is_dir():
            print(f"ERROR: Carpeta no encontrada: {folder}", file=sys.stderr)
            return 1

        skipped = 0
        failed: list[str] = []
        seen: set[tuple[str, str, float, float]] = set()
        for pdf in sorted(folder.glob("*.pdf")):
            try:
                rec = parse_pdf(pdf)
            except Exception as exc:
                failed.append(f"{pdf.name} ({exc})")
                continue
            if rec is None:
                skipped += 1
                continue
            sig = (rec["start_date"], rec["end_date"], float(rec["total_eur"]), float(rec["kwh"] or 0.0))
            if sig in seen:
                continue
            seen.add(sig)
            bills.append(rec)

        bills.sort(key=lambda b: (b["end_date"], b["start_date"], b["issue_date"]))
        # Si hay una factura rectificativa para el mismo periodo, conservar la última (la que sustituye)
        by_period: dict[tuple[str, str], dict[str, Any]] = {}
        for b in bills:
            key = (b["start_date"], b["end_date"])
            prev = by_period.get(key)
            if prev is None or b.get("_is_replacement") or b["issue_date"] >= prev["issue_date"]:
                by_period[key] = b
        bills = []
        for b in sorted(by_period.values(), key=lambda x: (x["end_date"], x["start_date"])):
            b.pop("_is_replacement", None)
            bills.append(b)
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        payload = {"updated_at": utc_now_iso(), "bills": bills, "readings": []}
        LOCAL_JSON_FILE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Extraídas {len(bills)} facturas (omitidos={skipped}, fallos={len(failed)}).")
        if failed:
            print("Fallos:", *failed, sep="\n  - ")
        print(f"Guardado en local (ignorado por Git): {LOCAL_JSON_FILE}")

    if args.encrypt or args.encrypt_only:
        user = os.getenv("DASHBOARD_USER", "").strip().lower() or input("Usuario del panel (Home 1): ").strip().lower()
        pwd = os.getenv("DASHBOARD_PASSWORD", "").rstrip("\r\n") or getpass.getpass("Contraseña del panel (Home 1): ")
        if not user or not pwd:
            print("ERROR: Usuario y contraseña obligatorios para cifrar.", file=sys.stderr)
            return 1
        existing = json.loads(LOCAL_JSON_FILE.read_text(encoding="utf-8")) if LOCAL_JSON_FILE.exists() else {"bills": bills, "readings": []}
        existing["updated_at"] = utc_now_iso()
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        env = encrypt_with_password(existing, user, pwd)
        ENC_JSON_FILE.write_text(json.dumps(env, separators=(",", ":")) + "\n", encoding="utf-8")
        print(f"✔ Cifrado correctamente en {ENC_JSON_FILE} ({len(existing.get('bills', []))} facturas).")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
