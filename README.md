# Smart Home · Calefacción tado°

Panel privado de control y registro histórico de horas de demanda de calor de **tado°**, alojado en **GitHub Pages** desde un repositorio **público**, **100 % sin servicios externos** (los datos se guardan cifrados en el propio repositorio).

## Cómo funciona la privacidad

- **`data/tado.enc.json`**: contiene el histórico cifrado con **AES-256-GCM** usando una clave derivada de `{usuario}:{contraseña}` mediante **PBKDF2-HMAC-SHA256 (600.000 iteraciones)** y un IV aleatorio de 96 bits en cada escritura. Ni el usuario ni la contraseña están guardados en el repositorio.
- **`data/token.enc.json`**: guarda el `refresh_token` rotado de tado° cifrado con una **clave aleatoria independiente de 256 bits** (`TOKEN_ENCRYPTION_KEY`) almacenada únicamente en GitHub Secrets.
- **Descifrado local**: al abrir GitHub Pages, el navegador descifra `data/tado.enc.json` usando la API nativa **Web Crypto**. La contraseña nunca sale del navegador.

## Puesta en marcha (solo GitHub)

### 1. Crear el repositorio público `smart_home`

1. Crea un repositorio **público** y **vacío** (sin README) llamado **`smart_home`** en https://github.com/new.
2. En **Settings → Pages**, selecciona **Deploy from a branch** → `main` / `/ (root)`.

### 2. Añadir los 3 Secrets en GitHub Actions

Ve a **Settings → Secrets and variables → Actions → New repository secret** y añade:

| Secret | Valor |
| --- | --- |
| `DASHBOARD_PASSWORD` | La contraseña que usarás para entrar en la web (usuario por defecto: `diego`). |
| `TOKEN_ENCRYPTION_KEY` | Clave aleatoria de 64 caracteres hex (256 bits). Puedes generarla con `python -c "import secrets; print(secrets.token_hex(32))"`. |
| `TADO_REFRESH_TOKEN` | Token inicial obtenido con `python scripts/tado_auth.py` (guardado en `.tado_token.local`). |

*(Opcional)* Si quieres cambiar el usuario `diego`, crea la variable `DASHBOARD_USER` en **Settings → Secrets and variables → Actions → Variables**.

*(Opcional)* Si algún día cambias `DASHBOARD_PASSWORD`, añade temporalmente el secret `PREV_DASHBOARD_PASSWORD` con la contraseña anterior durante una ejecución para que el workflow re-cifre el histórico sin perderlo.

### 3. Subir el código y lanzar la primera sincronización

```powershell
git remote add origin https://github.com/TU_USUARIO/smart_home.git
git push -u origin main
```

Después ve a **Actions → Sync tado° (encrypted) → Run workflow**. En unos segundos creará `data/tado.enc.json` y `data/token.enc.json`, y podrás entrar a tu panel en `https://TU_USUARIO.github.io/smart_home/`.

### 4. Sincronización automática (tado° X sin AI Assist)

En cuentas sin suscripción AI Assist / Auto-Assist, tado° solo permite consultar `dayReport` del día en curso (los días anteriores devuelven `HTTP 403`). Por eso el workflow se ejecuta varias veces al día y **justo antes de medianoche en España** (`23:55` en invierno y verano) para acumular tu histórico día a día en `data/tado.enc.json`.

Si alguna vez necesitas re-autorizar tado° (por ejemplo tras revocar acceso), ejecuta:

```powershell
pip install -r scripts/requirements.txt
python scripts/tado_auth.py
```

y actualiza el secret `TADO_REFRESH_TOKEN` con el contenido de `.tado_token.local` (eliminando `data/token.enc.json` si el anterior quedó inválido).
