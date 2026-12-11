# Builds the Windows installer: dist\desktop\StrixCharts-Setup-<version>.exe
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1
# Needs Node.js (for the frontend and Electron). Python comes from uv, like Start.bat (downloaded into .tools).
# Steps: frontend build -> frozen server (PyInstaller, one folder) -> Electron app + NSIS installer (electron-builder).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$uvVersion = "0.13.6"
$uv = Join-Path $root ".tools\uv\uv.exe"
if (-not (Test-Path $uv)) {
  Write-Host "Downloading uv $uvVersion..."
  $zip = Join-Path $env:TEMP "strix-uv.zip"
  Invoke-WebRequest -UseBasicParsing "https://github.com/astral-sh/uv/releases/download/$uvVersion/uv-x86_64-pc-windows-msvc.zip" -OutFile $zip
  Expand-Archive -Force $zip (Join-Path $root ".tools\uv"); Remove-Item $zip
}
$env:UV_PYTHON_INSTALL_DIR = Join-Path $root ".tools\python"
$env:UV_CACHE_DIR = Join-Path $root ".tools\cache"
$env:UV_NO_CONFIG = "1"

Write-Host "1/3 Frontend"
Push-Location frontend
npm ci --no-audit --no-fund; if ($LASTEXITCODE) { throw "npm ci failed" }
npm run build; if ($LASTEXITCODE) { throw "frontend build failed" }
Pop-Location

Write-Host "2/3 Frozen server"
$py = Join-Path $root ".venv-build\Scripts\python.exe"
if (-not (Test-Path $py)) { & $uv venv --quiet --python 3.13 --python-preference only-managed .venv-build; if ($LASTEXITCODE) { throw "venv failed" } }
& $uv pip install --quiet --python $py -r requirements.txt "pyinstaller==6.22.3"; if ($LASTEXITCODE) { throw "pip install failed" }
& $py -m PyInstaller --noconfirm --clean --onedir --console --name strixcharts-server `
  --distpath dist --workpath build\pyinstaller --specpath build `
  --paths $root --add-data "$root\web;web" --add-data "$root\README.md;." `
  --collect-submodules uvicorn --collect-submodules server --hidden-import server.app `
  desktop\server_entry.py
if ($LASTEXITCODE) { throw "PyInstaller failed" }

Write-Host "3/3 Desktop app and installer"
Push-Location desktop
if (Test-Path package-lock.json) { npm ci --no-audit --no-fund } else { npm install --no-audit --no-fund }
if ($LASTEXITCODE) { throw "npm install failed" }
npx electron-builder --win nsis; if ($LASTEXITCODE) { throw "electron-builder failed" }
Pop-Location
Get-ChildItem dist\desktop\*.exe | ForEach-Object { Write-Host "Built $($_.FullName) ($([math]::Round($_.Length / 1MB)) MB)" }
