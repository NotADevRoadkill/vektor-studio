$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Ffmpeg = Join-Path $ProjectRoot "tools\ffmpeg\ffmpeg.exe"
$Ffprobe = Join-Path $ProjectRoot "tools\ffmpeg\ffprobe.exe"
$BenchDir = Join-Path $ProjectRoot ".vektor_cache\bench_4k"

if (-not (Test-Path $Ffmpeg)) {
    throw "Portable FFmpeg not found at $Ffmpeg"
}

New-Item -ItemType Directory -Force -Path $BenchDir | Out-Null

$Src4K = Join-Path $BenchDir "synth_4k_source.mp4"
$Proxy720 = Join-Path $BenchDir "synth_720p_proxy.mp4"
$LosslessOut = Join-Path $BenchDir "synth_4k_lossless.mp4"
$AmfOut = Join-Path $BenchDir "synth_4k_amf_graded.mp4"

Write-Host "=== 1. Generating 6s Synthetic 4K UHD (3840x2160 @ 30fps) H.264 + Stereo Audio Source ==="
$sw = [System.Diagnostics.Stopwatch]::StartNew()
& $Ffmpeg -y -hide_banner -loglevel error `
    -f lavfi -i "testsrc2=size=3840x2160:rate=30:duration=6" `
    -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=6" `
    -c:v h264_amf -usage transcoding -quality speed -rc cqp -qp_i 20 -qp_p 22 `
    -c:a aac -b:a 192k -ac 2 -movflags +faststart $Src4K
$sw.Stop()
if ($LASTEXITCODE -ne 0) { throw "Failed to generate synthetic 4K source via h264_amf" }
Write-Host ("Generated 4K source in {0:N2}s ({1:N2} MB)" -f $sw.Elapsed.TotalSeconds, ((Get-Item $Src4K).Length / 1MB))

Write-Host "=== 2. Benchmarking Vektor D3D11VA + h264_amf Short-GOP 720p Proxy Generation ==="
$sw.Restart()
$proc = Start-Process -FilePath $Ffmpeg -ArgumentList @(
    "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
    "-hwaccel", "d3d11va", "-threads", "4", "-i", "`"$Src4K`"",
    "-vf", "`"scale=1280:-2:flags=fast_bilinear,format=nv12`"",
    "-c:v", "h264_amf", "-usage", "ultralowlatency", "-quality", "speed",
    "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-g", "15", "-bf", "0",
    "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-movflags", "+faststart",
    "`"$Proxy720`""
) -NoNewWindow -PassThru
$null = $proc.Handle
$peakProxyMb = 0
while (-not $proc.HasExited) {
    try {
        $proc.Refresh()
        $mb = [math]::Round($proc.PeakWorkingSet64 / 1MB, 1)
        if ($mb -gt $peakProxyMb) { $peakProxyMb = $mb }
    } catch {}
    Start-Sleep -Milliseconds 100
}
$proc.WaitForExit()
$sw.Stop()
if ($proc.ExitCode -ne 0) { throw "Proxy generation failed with code $($proc.ExitCode)" }
Write-Host ("Proxy 4K->720p finished in {0:N2}s ({1:N2}x realtime) | Peak RAM: {2} MB | Size: {3:N2} MB" -f `
    $sw.Elapsed.TotalSeconds, (6.0 / [math]::Max(0.01, $sw.Elapsed.TotalSeconds)), $peakProxyMb, ((Get-Item $Proxy720).Length / 1MB))

Write-Host "=== 3. Benchmarking LosslessCut-Style Stream-Copy 4K Trim ==="
$sw.Restart()
& $Ffmpeg -y -hide_banner -loglevel error -ss 1.0 -i $Src4K -t 4.0 -c copy -avoid_negative_ts make_zero -movflags +faststart $LosslessOut
$sw.Stop()
if ($LASTEXITCODE -ne 0) { throw "Lossless trim failed" }
Write-Host ("Lossless 4K trim finished in {0:N2}s | Size: {1:N2} MB" -f $sw.Elapsed.TotalSeconds, ((Get-Item $LosslessOut).Length / 1MB))

Write-Host "=== 4. Benchmarking Full 4K Graded + Text Overlay AMD AMF Export ==="
$sw.Restart()
$proc2 = Start-Process -FilePath $Ffmpeg -ArgumentList @(
    "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
    "-threads", "6", "-i", "`"$Src4K`"",
    "-vf", "`"eq=brightness=0.05:contrast=1.12:saturation=1.15,drawtext=fontfile='C\:/Windows/Fonts/arial.ttf':text='VEKTOR 4K AMF':fontsize=96:fontcolor=white:x=(w-text_w)/2:y=h-220:box=1:boxcolor=0x0A0C10@0.7:boxborderw=20`"",
    "-c:v", "h264_amf", "-usage", "transcoding", "-quality", "balanced", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22",
    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
    "`"$AmfOut`""
) -NoNewWindow -PassThru
$null = $proc2.Handle
$peakExportMb = 0
while (-not $proc2.HasExited) {
    try {
        $proc2.Refresh()
        $mb = [math]::Round($proc2.PeakWorkingSet64 / 1MB, 1)
        if ($mb -gt $peakExportMb) { $peakExportMb = $mb }
    } catch {}
    Start-Sleep -Milliseconds 100
}
$proc2.WaitForExit()
$sw.Stop()
if ($proc2.ExitCode -ne 0) { throw "4K AMF export failed with code $($proc2.ExitCode)" }
Write-Host ("4K Graded AMF Export finished in {0:N2}s ({1:N2}x realtime) | Peak RAM: {2} MB | Size: {3:N2} MB" -f `
    $sw.Elapsed.TotalSeconds, (6.0 / [math]::Max(0.01, $sw.Elapsed.TotalSeconds)), $peakExportMb, ((Get-Item $AmfOut).Length / 1MB))

Write-Host "=== 5. Probing Final 4K Export Output ==="
& $Ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,r_frame_rate,duration -of default=noprint_wrappers=1 $AmfOut
