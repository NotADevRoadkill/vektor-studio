$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$venvDir = Join-Path $root "tools\.venv-track"
$venvPy = Join-Path $venvDir "Scripts\python.exe"
$modelsDir = Join-Path $root "tools\models"

if (-not (Test-Path $venvPy)) {
  Write-Output "Creating isolated Python 3.12 venv for Vektor motion tracking..."
  $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
  if ($pyLauncher) {
    & py -3.12 -m venv $venvDir
    if ($LASTEXITCODE -ne 0) {
      & python -m venv $venvDir
      if ($LASTEXITCODE -ne 0) { throw "venv creation failed" }
    }
  } else {
    & python -m venv $venvDir
    if ($LASTEXITCODE -ne 0) { throw "venv creation failed" }
  }
}

Write-Output "Installing lightweight headless motion tracking dependencies (numpy, opencv-contrib-python-headless, mediapipe)..."
& $venvPy -m pip install --upgrade --quiet pip
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed" }

& $venvPy -m pip install --quiet numpy opencv-contrib-python-headless mediapipe
if ($LASTEXITCODE -ne 0) { throw "tracking dependency install failed" }

# Strip GUI OpenCV wheels if mediapipe pulled one in so headless build stays active and lean
$installedPkgs = & $venvPy -m pip list --format=freeze
if ($installedPkgs -match "^opencv-contrib-python==") {
  Write-Output "Removing non-headless opencv-contrib-python to keep RAM footprint minimal..."
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & $venvPy -m pip uninstall -y --quiet opencv-contrib-python 2>$null
  $ErrorActionPreference = $prevEap
  & $venvPy -m pip install --force-reinstall --no-deps --quiet opencv-contrib-python-headless
  if ($LASTEXITCODE -ne 0) { throw "Failed to restore opencv-contrib-python-headless" }
}

if (-not (Test-Path $modelsDir)) {
  New-Item -ItemType Directory -Path $modelsDir -Force | Out-Null
}

$models = @(
  @{
    Name = "hand_landmarker.task"
    Url  = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task"
    MinBytes = 1000000
  },
  @{
    Name = "blaze_face_short_range.tflite"
    Url  = "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite"
    MinBytes = 50000
  }
)

foreach ($m in $models) {
  $dest = Join-Path $modelsDir $m.Name
  $needDownload = $true
  if (Test-Path $dest) {
    $len = (Get-Item $dest).Length
    if ($len -ge $m.MinBytes) {
      $needDownload = $false
    }
  }
  if ($needDownload) {
    Write-Output ("Downloading offline MediaPipe model: " + $m.Name + "...")
    $tmp = $dest + ".part"
    & curl.exe -fsSL --retry 3 -o $tmp $m.Url
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $tmp)) {
      throw ("Failed to download model " + $m.Name)
    }
    Move-Item -Force $tmp $dest
  }
}

Write-Output "Running smoke verification..."
$smoke = @'
import cv2, mediapipe as mp, numpy as np
has_csrt = hasattr(getattr(cv2, "legacy", None), "TrackerCSRT_create") or hasattr(cv2, "TrackerCSRT_create")
has_tasks = hasattr(mp, "tasks")
has_solutions = hasattr(mp, "solutions")
print("tracking venv ready:", "numpy=" + np.__version__, "cv2=" + cv2.__version__, "csrt=" + str(has_csrt), "mediapipe=" + mp.__version__, "tasks=" + str(has_tasks), "solutions=" + str(has_solutions))
'@
$smoke | & $venvPy -
if ($LASTEXITCODE -ne 0) { throw "Smoke verification failed" }

Write-Output "Motion tracking environment ready at: $venvDir"
