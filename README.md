# Smart Home

Colección de aplicaciones web estáticas alojadas en **GitHub Pages**. Aunque el repositorio es público, los datos se almacenan **cifrados con AES-256-GCM** y se descifran únicamente en el navegador mediante usuario y contraseña (sin bases de datos externas).

## Estructura general

```text
smart_home/
├── index.html                           # Página índice con acceso a las apps
├── .github/workflows/                   # Flujos de sincronización automática
│   ├── sync-home-main-heating.yml
│   └── sync-home-main-electricity.yml
└── <ubicacion>/
    └── <app>/                           # Cada aplicación es autónoma
        ├── index.html                   # Interfaz web
        ├── styles.css                   # Estilos
        ├── app.js                       # Lógica y descifrado local (Web Crypto)
        ├── scripts/                     # Scripts de captura y cifrado (Python)
        └── data/                        # Archivos cifrados generados por CI
```

## Aplicaciones

### `heating` (tado°)

Panel de seguimiento de demanda de calor y clima conectado a la API de tado° (compatible con **V3+** y **tado° X**).

#### Funcionalidad
- **Acceso protegido**: pantalla de inicio de sesión con descifrado en local (`Web Crypto API`). El archivo `data/tado.enc.json` se cifra con **AES-256-GCM** usando una clave derivada de `{usuario}:{contraseña}` con **PBKDF2-HMAC-SHA256 (600.000 iteraciones)** y un IV aleatorio de 96 bits en cada escritura. Incluye opción de recordar la clave derivada en el navegador.
- **Filtros y agrupación**: rangos rápidos (7, 14 y 30 días, mes actual, mes pasado y todo), fechas personalizadas, selección por circuito/zona y agrupación por día, semana o mes.
- **Resumen y métricas**: KPIs globales (horas totales, media diaria, día de mayor demanda y temperaturas medias interior/exterior) y tarjetas individuales por circuito con porcentaje de reparto y barra de intensidad (baja, media y alta).
- **Gráficas interactivas**:
  - Barras apiladas de horas de calefacción (alternable entre *por circuito* y *por intensidad*).
  - Gráfico circular de reparto por circuito.
  - Comparativa de horas de calefacción frente a temperatura exterior.
- **Cronograma de 24 h**: al hacer clic en cualquier día de la gráfica o elegir fecha, muestra los tramos exactos de encendido por circuito y nivel de demanda.
- **Detalle y exportación**: tabla diaria completa con exportación a CSV desde el navegador.

#### Archivos de la app
- `index.html`, `styles.css`, `app.js`: frontend estático (sin paso de compilación; solo carga `Chart.js` desde CDN).
- `scripts/tado_auth.py`: asistente interactivo (OAuth2 Device Flow) para obtener el `refresh_token` inicial, detectar la generación del sistema (`v3` o `x`) y guardar el token en `.tado_token.local` (ignorado por Git).
- `scripts/sync_tado.py`: renueva el token de tado°, guarda inmediatamente el token rotado cifrado en `data/token.enc.json` (con una clave aleatoria independiente de 256 bits), consulta `dayReport`, recorta los intervalos al día natural local `[00:00, 24:00]` y actualiza `data/tado.enc.json`.
- `scripts/requirements.txt`: dependencias Python fijadas (`requests`, `cryptography`).

#### Configuración y sincronización
1. **GitHub Pages**: en *Settings → Pages*, desplegar desde la rama `main` y carpeta `/ (root)`.
2. **Secrets de Actions** (para la instancia `home_main/heating`):
   - `DASHBOARD_USER`: nombre de usuario para iniciar sesión en el panel.
   - `HOME_MAIN_DASHBOARD_PASSWORD`: contraseña de acceso al panel.
   - `HOME_MAIN_TOKEN_ENCRYPTION_KEY`: clave hexadecimal aleatoria de 64 caracteres (256 bits) para cifrar `data/token.enc.json` (`python -c "import secrets; print(secrets.token_hex(32))"`).
   - `HOME_MAIN_TADO_REFRESH_TOKEN`: token inicial obtenido con `python <ruta>/scripts/tado_auth.py`.
   - *(Opcional)* `HOME_MAIN_PREV_DASHBOARD_PASSWORD`: contraseña anterior para re-cifrar el histórico existente al rotar la contraseña.
3. **Ejecución**: el workflow se ejecuta automáticamente varias veces al día y justo antes de medianoche (`23:55` hora de España) para registrar el día completo antes de cambiar de fecha, ya que las cuentas de tado° sin suscripción solo permiten consultar `dayReport` del día en curso. También puede lanzarse manualmente mediante `workflow_dispatch`.

### `electricity` (Datadis)

Panel de seguimiento de consumo eléctrico horario conectado a la API oficial de **Datadis** (plataforma unificada de las distribuidoras eléctricas en España).

#### Funcionalidad
- **Acceso protegido**: reutiliza el mismo usuario y contraseña de `home_main/heating`. El archivo `data/electricity.enc.json` se cifra con **AES-256-GCM** (PBKDF2-HMAC-SHA256, 600.000 iteraciones) y no almacena NIF, dirección ni CUPS completo (solo prefijo/sufijo enmascarado).
- **Clasificación 2.0TD**: separa cada lectura horaria en **P1 Punta**, **P2 Llano** y **P3 Valle** (incluyendo fines de semana, festivos nacionales fijos y Viernes Santo).
- **Resumen y gráficas**:
  - KPIs de consumo total, media diaria, coste estimado (energía + fijos + impuestos), proyección a 30 días, último día y pico de potencia.
  - Gráfica principal alternable entre **kWh** y **Coste €**, agrupable por día, semana o mes, y filtrable por tramo.
  - Gráfico circular de reparto por tramo y comparativa mensual de **potencia máxima (maxímetro)** frente a la potencia contratada.
  - **Curva horaria de 24 h** al hacer clic en cualquier día de la gráfica o de la tabla.
- **Tarifa y simulador de ahorro**: precios configurables (guardados solo en `localStorage` del navegador) con estimación de ahorro anual frente a una tarifa alternativa de 3 tramos y/o menor potencia contratada.
- **Exportación**: tabla diaria completa con exportación a CSV.

#### Archivos de la app
- `index.html`, `styles.css`, `app.js`: frontend estático (carga `Chart.js` desde CDN).
- `scripts/datadis_check.py`: asistente local para verificar el acceso a Datadis y comprobar el CUPS detectado (no guarda credenciales).
- `scripts/sync_datadis.py`: descarga consumos horarios mes a mes (omitiendo meses cerrados ya completos) y maxímetro, respetando el límite de 1 consulta/24 h de Datadis (HTTP 429).
- `scripts/requirements.txt`: dependencias Python fijadas (`requests`, `cryptography`).

#### Configuración y sincronización
1. **Cuenta en Datadis**: regístrate gratis en `https://datadis.es` con tu DNI/NIE.
2. **Secrets de Actions** (para `home_main/electricity`):
   - Reutiliza `DASHBOARD_USER`, `HOME_MAIN_DASHBOARD_PASSWORD` (y los opcionales `PREV_*`).
   - `HOME_MAIN_DATADIS_USERNAME`: NIF/NIE de acceso a Datadis.
   - `HOME_MAIN_DATADIS_PASSWORD`: contraseña de acceso a Datadis.
   - *(Opcional)* `HOME_MAIN_DATADIS_CUPS`: CUPS sin espacios (solo necesario si tu cuenta tiene más de un suministro).
   - *(Opcional)* `HOME_MAIN_DATADIS_AUTHORIZED_NIF`: NIF del titular si accedes como usuario autorizado.
3. **Ejecución**: el workflow `Sync home_main / electricity (Datadis)` corre automáticamente una vez al día (`08:17 UTC`). En la primera carga, ejecútalo manualmente desde *Actions* indicando `months_back = 12` (o `24`) para importar el histórico previo.
