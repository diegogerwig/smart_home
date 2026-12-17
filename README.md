# Smart Home

Repositorio multi-vivienda alojado en **GitHub Pages** (`https://diegogerwig.github.io/smart_home/`). El repositorio es público, pero los datos de cada módulo se guardan **cifrados con AES-256-GCM** y se descifran únicamente en el navegador con usuario y contraseña (sin bases de datos externas).

## Estructura

```text
smart_home/
├── index.html                           # Hub de entrada a los módulos
├── .github/workflows/
│   └── sync-home-main-heating.yml       # Sync automático para home_main/heating
└── home_main/
    └── heating/                         # Panel de calefacción tado°
        ├── index.html
        ├── styles.css
        ├── app.js
        ├── scripts/
        │   ├── requirements.txt
        │   ├── tado_auth.py
        │   └── sync_tado.py
        └── data/                        # Generado por GitHub Actions (cifrado)
            ├── tado.enc.json
            └── token.enc.json
```

Para añadir otra vivienda o módulo en el futuro, basta con crear `<vivienda>/<app>/`, su workflow en `.github/workflows/` y añadir su tarjeta en el `index.html` raíz.

## Configuración de `home_main/heating`

### 1. Secrets en GitHub Actions

En **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Valor |
| --- | --- |
| `HOME_MAIN_DASHBOARD_PASSWORD` | Contraseña para acceder al panel (usuario por defecto: `diego`). |
| `HOME_MAIN_TOKEN_ENCRYPTION_KEY` | Clave aleatoria de 64 caracteres hex (256 bits) para cifrar `token.enc.json`. |
| `HOME_MAIN_TADO_REFRESH_TOKEN` | Token inicial obtenido con `python home_main/heating/scripts/tado_auth.py`. |

*(Opcional)* Variable `DASHBOARD_USER` para cambiar el usuario por defecto (`diego`).  
*(Opcional)* Secret temporal `HOME_MAIN_PREV_DASHBOARD_PASSWORD` si algún día cambias `HOME_MAIN_DASHBOARD_PASSWORD` y quieres re-cifrar el histórico existente.

### 2. Activar GitHub Pages

En **Settings → Pages** → **Deploy from a branch** → `main` / `/ (root)`.

- Hub: `https://diegogerwig.github.io/smart_home/`
- Calefacción `home_main`: `https://diegogerwig.github.io/smart_home/home_main/heating/`

### 3. Sincronización

Ve a **Actions → Sync home_main / heating (tado°) → Run workflow** para generar el primer `data/tado.enc.json`. Después se actualizará automáticamente varias veces al día y a las **23:55** (hora de España) para capturar el día completo antes de medianoche (tado° sin AI Assist solo permite leer `dayReport` de hoy).
