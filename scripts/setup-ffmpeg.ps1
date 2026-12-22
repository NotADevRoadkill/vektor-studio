$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TargetDir = Join-Path $ProjectRoot "tools\ffmpeg"
$TempDir = Join-Path $ProjectRoot "tools\_ffmpeg_tmp"
$ZipPath = Join-Path $TempDir "ffmpeg-win64-gpl.zip"
$Url = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"

$FfmpegExe = Join-Path $TargetDir "ffmpeg.exe"
$FfprobeExe = Join-Path $TargetDir "ffprobe.exe"

if ((Test-Path $FfmpegExe) -and (Test-Path $FfprobeExe)) {
    Write-Host "Portable FFmpeg already present at $TargetDir"
} else {
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

    Write-Host "Downloading FFmpeg Windows GPL (AMF + D3D11VA) from GitHub BtbN builds..."
    & curl.exe -L --fail --connect-timeout 20 --max-time 240 --silent --show-error -o $ZipPath $Url
    if ($LASTEXITCODE -ne 0) {
        throw "curl failed to download FFmpeg (exit $LASTEXITCODE)"
    }

    Write-Host "Extracting ffmpeg.exe and ffprobe.exe..."
    Expand-Archive -Path $ZipPath -DestinationPath $TempDir -Force

    $FoundFfmpeg = Get-ChildItem -Path $TempDir -Filter "ffmpeg.exe" -Recurse | Select-Object -First 1
    $FoundFfprobe = Get-ChildItem -Path $TempDir -Filter "ffprobe.exe" -Recurse | Select-Object -First 1

    if (-not $FoundFfmpeg -or -not $FoundFfprobe) {
        throw "Could not find ffmpeg.exe or ffprobe.exe inside downloaded archive."
    }

    Copy-Item -Path $FoundFfmpeg.FullName -Destination $FfmpegExe -Force
    Copy-Item -Path $FoundFfprobe.FullName -Destination $FfprobeExe -Force

    Remove-Item -Path $TempDir -Recurse -Force
    Write-Host "Portable FFmpeg installed at $TargetDir"
}

Write-Host "=== Verifying Version & Hardware Capabilities ==="
& $FfmpegExe -hide_banner -version | Select-Object -First 2
Write-Host "=== HWAccels ==="
& $FfmpegExe -hide_banner -hwaccels
Write-Host "=== AMD AMF Encoders ==="
& $FfmpegExe -hide_banner -encoders | Select-String "amf"
