"""Asistente local para comprobar el acceso a Datadis y listar los suministros (CUPS).

No guarda credenciales ni datos en disco. Úsalo antes de configurar los Secrets en GitHub.
"""

from __future__ import annotations

import getpass
import sys
from datetime import date

from sync_datadis import DatadisClient, mask_cups


def main() -> int:
    print("=== Comprobación de acceso a Datadis ===\n")
    print("Si aún no tienes cuenta, regístrate gratis en https://datadis.es\n")
    username = input("NIF/NIE de acceso a Datadis: ").strip()
    password = getpass.getpass("Contraseña de Datadis: ")

    if not username or not password:
        print("ERROR: Debes indicar usuario y contraseña.", file=sys.stderr)
        return 1

    client = DatadisClient(username, password, max_requests=10)
    try:
        print("\nIniciando sesión…")
        client.login()
        print("✔ Login correcto.")
        supplies = client.get_supplies()
    except Exception as exc:
        print(f"✘ Error: {exc}", file=sys.stderr)
        return 1

    if not supplies:
        print("No se encontraron suministros asociados a esta cuenta.")
        return 0

    print(f"\nSuministros encontrados ({len(supplies)}):")
    for idx, s in enumerate(supplies, 1):
        cups = str(s.get("cups", ""))
        dist = s.get("distributor", "?")
        dcode = s.get("distributorCode", "?")
        muni = s.get("municipality", "")
        active = "activo" if not s.get("validDateTo") else f"baja {s.get('validDateTo')}"
        print(f"  {idx}. {mask_cups(cups)} | {dist} (código {dcode}) | {muni} | {active}")

    today = date.today()
    first = supplies[0]
    try:
        rows = client.get_consumption(
            cups=str(first.get("cups", "")),
            distributor_code=str(first.get("distributorCode", "")),
            year=today.year,
            month=today.month,
            point_type=int(first.get("pointType") or 5),
        )
        print(f"\n✔ Prueba de consumo ({today.year:04d}/{today.month:02d}): {len(rows)} registros horarios recibidos.")
    except Exception as exc:
        print(f"\n⚠ Prueba de consumo con aviso: {exc}")

    print("\nConfigura estos Secrets en GitHub (Settings -> Secrets and variables -> Actions):")
    print("  - HOME_MAIN_DATADIS_USERNAME  (tu NIF/NIE de Datadis)")
    print("  - HOME_MAIN_DATADIS_PASSWORD  (tu contraseña de Datadis)")
    if len(supplies) > 1:
        print("  - HOME_MAIN_DATADIS_CUPS      (el CUPS sin espacios de la vivienda que quieres monitorizar)")
    print("  (Reutiliza DASHBOARD_USER y HOME_MAIN_DASHBOARD_PASSWORD de home_main/heating.)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
