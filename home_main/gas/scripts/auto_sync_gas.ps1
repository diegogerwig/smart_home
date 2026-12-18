<#
.SYNOPSIS
    Sincroniza y cifra mensualmente las facturas de gas (PDF) en home_main/gas/data/gas.enc.json.

.DESCRIPTION
    - Con -Setup guarda usuario, contraseña (cifrada con Windows DPAPI para tu usuario) y ruta
      de la carpeta de PDFs en .gas_creds.local (ignorado por Git).
    - En ejecución normal (desde el Programador de tareas o manual), solo re-cifra y hace push
      si ha cambiado el contenido de las facturas o aún no existe gas.enc.json.
#>
[CmdletBinding()]
param(
    [switch]$Setup,
    [string]$DefaultPdfDir = ""
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..\..")).Path
$ImportScript = Join-Path $ScriptDir "import_gas_pdfs.py"
$DataDir = Join-Path $RepoRoot "home_main\gas\data"
$LocalJson = Join-Path $DataDir "gas_bills.json.local"
$EncJson = Join-Path $DataDir "gas.enc.json"
$CredsFile = Join-Path $RepoRoot ".gas_creds.local"
$HashFile = Join-Path $RepoRoot ".gas_bills_hash.local"
$LogFile = Join-Path $RepoRoot ".gas_sync.log.local"

function Write-Log {
    param([string]$Message)
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$ts] $Message"
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    Write-Output $line
}

function Get-PythonExe {
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $cmd = Get-Command py -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "No se encontró Python en el PATH."
}

if ($Setup) {
    Write-Host "=== Configuración local de sincronización de gas ===" -ForegroundColor Yellow
    Write-Host "Los datos se guardarán en .gas_creds.local (ignorado por Git, contraseña cifrada con DPAPI).`n"
    $user = (Read-Host "Usuario del panel (Home 1)").Trim().ToLower()
    $secPwd = Read-Host "Contraseña del panel (Home 1)" -AsSecureString
    $promptDir = if ($DefaultPdfDir) { "Carpeta de facturas PDF [$DefaultPdfDir]" } else { "Carpeta de facturas PDF (ruta completa)" }
    $pdfDir = (Read-Host $promptDir).Trim().Trim('"')
    if (-not $pdfDir -and $DefaultPdfDir) { $pdfDir = $DefaultPdfDir }

    if (-not $user -or $secPwd.Length -eq 0 -or -not (Test-Path $pdfDir -PathType Container)) {
        throw "Usuario, contraseña y carpeta válida son obligatorios."
    }

    $encPwd = ConvertFrom-SecureString -SecureString $secPwd
    @{
        user = $user
        password_dpapi = $encPwd
        pdf_dir = (Resolve-Path $pdfDir).Path
    } | ConvertTo-Json | Set-Content -Path $CredsFile -Encoding UTF8

    Write-Host "`nGuardado en $CredsFile. Ejecutando la primera sincronización...`n" -ForegroundColor Green
}

if (-not (Test-Path $CredsFile)) {
    Write-Log "ERROR: Falta .gas_creds.local. Ejecuta primero este script con -Setup."
    exit 1
}

Push-Location $RepoRoot
try {
    $creds = Get-Content -Path $CredsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $secPwd = ConvertTo-SecureString -String $creds.password_dpapi
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
    try {
        $plainPwd = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }

    $env:DASHBOARD_USER = $creds.user
    $env:DASHBOARD_PASSWORD = $plainPwd
    $pdfDir = $creds.pdf_dir
    $python = Get-PythonExe

    if (-not (Test-Path $pdfDir -PathType Container)) {
        throw "No se encontró la carpeta de facturas configurada."
    }

    & $python $ImportScript --dir $pdfDir | ForEach-Object { Write-Log $_ }
    if ($LASTEXITCODE -ne 0) { throw "Error al importar las facturas PDF." }

    # Hash solo de la lista de facturas (ignorando updated_at) para evitar commits sin cambios
    $newHash = & $python -c "import hashlib,json,sys; d=json.load(open(sys.argv[1],encoding='utf-8')); print(hashlib.sha256(json.dumps(d.get('bills',[]),sort_keys=True,separators=(',',':')).encode('utf-8')).hexdigest())" $LocalJson
    $newHash = ($newHash | Out-String).Trim()
    $oldHash = if (Test-Path $HashFile) { (Get-Content $HashFile -Raw).Trim() } else { "" }

    if ((Test-Path $EncJson) -and ($newHash -eq $oldHash)) {
        Write-Log "Sin facturas nuevas; no se requiere commit ni push."
        exit 0
    }

    & $python $ImportScript --encrypt-only | ForEach-Object { Write-Log $_ }
    if ($LASTEXITCODE -ne 0) { throw "Error al cifrar gas.enc.json." }

    git add home_main/gas/data/gas.enc.json
    git diff --cached --quiet
    if ($LASTEXITCODE -ne 0) {
        $stamp = Get-Date -Format "yyyy-MM-dd HH:mm"
        git commit -m "chore(home_main/gas): sync encrypted gas bills ($stamp)"
        if ($LASTEXITCODE -ne 0) { throw "Error en git commit." }
        git pull --rebase origin main
        if ($LASTEXITCODE -ne 0) { throw "Error en git pull --rebase." }
        git push origin main
        if ($LASTEXITCODE -ne 0) { throw "Error en git push." }
        Set-Content -Path $HashFile -Value $newHash -Encoding ASCII
        Write-Log "Sincronización completada y subida a main."
    } else {
        Set-Content -Path $HashFile -Value $newHash -Encoding ASCII
        Write-Log "Sin cambios en gas.enc.json."
    }
} catch {
    Write-Log "ERROR: $($_.Exception.Message)"
    exit 1
} finally {
    $env:DASHBOARD_USER = $null
    $env:DASHBOARD_PASSWORD = $null
    $plainPwd = $null
    Pop-Location
}
