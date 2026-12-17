# Smart Home · Calefacción tado°

Panel privado de control y registro histórico de horas de demanda de calor de **tado°**, alojado en **GitHub Pages** desde un repositorio **público**, manteniendo el 100 % de los datos privados en **Supabase** mediante autenticación y **Row Level Security (RLS)**.

## Arquitectura de seguridad

- **Repositorio público sin datos ni secretos**: solo contiene código estático y scripts.
- **Clave pública en el frontend**: `config.js` usa únicamente la clave `sb_publishable_...` (nunca `sb_secret_` ni `service_role`).
- **RLS + lista blanca explícita**: aunque el registro público esté desactivado, solo los `user_id` añadidos manualmente a `public.home_members` pueden leer datos.
- **Rotación segura de tokens de tado°**: el `refresh_token` de tado° rota en cada uso y se guarda automáticamente en `public.tado_sync_state`, una tabla sin políticas ni permisos para `anon` ni `authenticated` (solo accesible desde GitHub Actions con `sb_secret_...`).

## Puesta en marcha

### 1. Configurar Supabase

1. Abre el **SQL Editor** de tu proyecto y ejecuta completo [supabase/schema.sql](supabase/schema.sql).
2. En **Authentication → Sign In / Providers**:
   - Desactiva **Allow new users to sign up**.
   - Desactiva **Allow anonymous sign-ins**.
3. En **Authentication → Users → Add user**, crea tu usuario (email y contraseña) y copia su **UUID**.
4. Añade tu usuario como miembro autorizado en el **SQL Editor**:
   ```sql
   insert into public.home_members (user_id, role)
   values ('PEGA-AQUI-TU-UUID', 'owner')
   on conflict (user_id) do nothing;
   ```
5. En **Project Settings → API Keys**, copia:
   - **Project URL** (`https://xxxx.supabase.co`)
   - **Publishable key** (`sb_publishable_...`) → para `config.js`
   - **Secret key** (`sb_secret_...`) → **solo** para GitHub Secrets (nunca en el repo)

### 2. Obtener el `refresh_token` inicial de tado°

tado° usa **OAuth2 Device Flow** (ya no admite login por usuario/contraseña). Ejecuta una sola vez en tu PC:

```powershell
pip install -r scripts/requirements.txt
python scripts/tado_auth.py
```

El script abrirá la URL de autorización de tado°, detectará si tu instalación es **V3+** o **tado° X**, comprobará el endpoint `dayReport` e imprimirá tu `TADO_REFRESH_TOKEN`.

### 3. Configurar `config.js` y subir a GitHub

1. Edita [config.js](config.js) con tu `SUPABASE_URL` y tu `SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`).
2. Crea un repositorio **público** en GitHub llamado **`smart_home`**.
3. Sube el código:
   ```powershell
   git add config.js
   git commit -m "Configure Supabase public URL and key"
   git remote add origin https://github.com/TU_USUARIO/smart_home.git
   git push -u origin main
   ```
4. En GitHub → **Settings → Pages**: selecciona **Deploy from a branch** → `main` / `/ (root)` y guarda.

### 4. Configurar GitHub Secrets (sincronización diaria)

En GitHub → **Settings → Secrets and variables → Actions → New repository secret**, añade:

| Secret | Valor |
| --- | --- |
| `SUPABASE_URL` | `https://xxxx.supabase.co` |
| `SUPABASE_SECRET_KEY` | `sb_secret_...` (clave secreta de Supabase) |
| `TADO_REFRESH_TOKEN` | Token obtenido en el paso 2 (se usa en la primera ejecución; después se rota automáticamente en Supabase) |

### 5. Primera sincronización y backfill histórico

- Ve a la pestaña **Actions → Sync tado° to Supabase → Run workflow**.
- Por defecto revisa los últimos `3` días. Si quieres descargar histórico (por ejemplo `30` o `60` días), indícalo en `days_back`.
- **Nota sobre límites de API**: en cuentas sin suscripción Auto-Assist/AI Assist, tado° aplica un límite aproximado de **100 peticiones/día**. El script lee la cabecera `RateLimit` y se detiene automáticamente antes de agotarlo (`max_requests` por defecto = `40`). Si pides 60 días de 2 zonas, simplemente ejecútalo en varios días seguidos y continuará donde lo dejó.

## Nota sobre tado° V3+ vs tado° X

- **tado° V3+**: soporta `dayReport` con `callForHeat` (`LOW`, `MEDIUM`, `HIGH`), temperaturas y humedad.
- **tado° X**: utiliza Thread/Matter y parte de su API histórica en la nube difiere o está restringida. El script `tado_auth.py` detecta tu generación y te confirma al instante si `dayReport` responde `HTTP 200`.
