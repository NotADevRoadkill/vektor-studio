$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$ytDir = Join-Path $root "tools\yt-dlp"
$ytExe = Join-Path $ytDir "yt-dlp.exe"

if (-not (Test-Path $ytDir)) {
  New-Item -ItemType Directory -Path $ytDir -Force | Out-Null
}

if (-not (Test-Path $ytExe)) {
  Write-Output "Downloading portable yt-dlp.exe..."
  & curl.exe -fL --retry 3 -o $ytExe "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $ytExe)) {
    throw "Failed to download yt-dlp.exe"
  }
}
Write-Output ("yt-dlp version: " + (& $ytExe --version))

$venvDir = Join-Path $root "tools\.venv-whisper"
$venvPy = Join-Path $venvDir "Scripts\python.exe"
if (-not (Test-Path $venvPy)) {
  Write-Output "Creating isolated Python 3.12 venv for faster-whisper..."
  & python -m venv $venvDir
  if ($LASTEXITCODE -ne 0) { throw "venv creation failed" }
}

Write-Output "Installing faster-whisper (CPU int8, lightweight)..."
& $venvPy -m pip install --upgrade --quiet pip
& $venvPy -m pip install --quiet faster-whisper
if ($LASTEXITCODE -ne 0) { throw "faster-whisper install failed" }

& $venvPy -c "import faster_whisper; print('faster-whisper ready:', faster_whisper.__version__)"
