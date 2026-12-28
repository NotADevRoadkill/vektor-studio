#!/usr/bin/env node
/**
 * Vektor Studio MCP Server v0.6.0 (Stdio, JSON-RPC 2.0, zero external dependencies).
 * Full 40-tool production suite tuned for Ryzen 3 5300U + Vega 6 (VCN 2.0) + 8 GB RAM:
 * - Native 2.5D Layer Space, Virtual Camera, Shutter-Angle Motion Blur & `.glb`/`.gltf` 3D Model Compositing (`wgpu`)
 * - Cubic Bezier Keyframes, Variable Speed Ramps, Audio-Reactive Motion, Polygon Masks & AI Subject Cutout
 * - Live Timeline Patch Sync (`POST /api/patch-timeline`), Auto-Reframe 9:16, Audio Sync, Jump-Cut & Still Export
 * - True floating-point sub-pixel transforms & first-class `kenBurns` motion (zero integer jitter)
 * - Infinite-duration static images (zero 5.0s loop seam) + identity full-frame fast-path
 * - Same-track V2+ `xfade` cross-dissolves (zero V1 bleed-through)
 * - Async long-form renders (`vektor_render_project` `async: true` + `vektor_render_status`),
 *   atomic output replacement, and full Windows process-tree orphan cleanup
 * - Streaming line-by-line `ebur128` LUFS parser (zero 256 KB truncation on long streams) & aspect-aware `audit`
 * - Isolated 3-pass `vektor_clean_dialogue` (crash-safe Windows `arnndn` + `adeclick` + room debox + presence)
 * - 16:9 YouTube 90px bottom scrubber safe-zone linting/overlays + 2x-supersampled `lower-third-pill` graphic
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LOCAL_APP = process.env.LOCALAPPDATA || os.tmpdir();
const RUNTIME_JSON = path.join(LOCAL_APP, 'com.vektor.studio', 'runtime.json');
const SFX_ROOT = path.join(LOCAL_APP, 'com.vektor.studio', 'sfx');
const BGM_ROOT = path.join(LOCAL_APP, 'com.vektor.studio', 'bgm');
const PRESETS_DIR = path.join(LOCAL_APP, 'com.vektor.studio', 'presets');
const RENDER_JOBS_DIR = path.join(LOCAL_APP, 'com.vektor.studio', 'render_jobs');
const RNNOISE_MODELS_DIR = path.join(LOCAL_APP, 'com.vektor.studio', 'models', 'rnnoise');
const INFINITE_IMAGE_DURATION_SEC = 86400;

function hasVektorRepoMarkers(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, 'src-tauri', 'target', 'release', 'bench_project.exe')) ||
    fs.existsSync(path.join(dir, 'tools', 'ffmpeg', 'ffmpeg.exe')) ||
    fs.existsSync(path.join(dir, 'src-tauri', 'Cargo.toml'))
  );
}

function findRepoRootFromExe(exePath) {
  if (!exePath) return null;
  let cur = path.dirname(exePath);
  for (let i = 0; i < 6; i++) {
    if (hasVektorRepoMarkers(cur)) return cur;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveWorkspaceRoot() {
  if (process.env.VEKTOR_WORKSPACE && fs.existsSync(process.env.VEKTOR_WORKSPACE)) {
    return path.resolve(process.env.VEKTOR_WORKSPACE);
  }
  // 1. Running directly inside a repo checkout (`<repo>/plugin/server/vektor-mcp.mjs`)
  try {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const repoCandidate = path.resolve(scriptDir, '..', '..');
    if (hasVektorRepoMarkers(repoCandidate)) return repoCandidate;
  } catch { /* ignore */ }
  // 2. Discover from last launched Vektor desktop runtime (`%LOCALAPPDATA%\com.vektor.studio\runtime.json`)
  try {
    if (fs.existsSync(RUNTIME_JSON)) {
      const rt = JSON.parse(fs.readFileSync(RUNTIME_JSON, 'utf8'));
      const fromExe = findRepoRootFromExe(rt?.exePath);
      if (fromExe) return fromExe;
    }
  } catch { /* ignore */ }
  // 3. Fallback to current working directory
  return process.cwd();
}

const WORKSPACE = resolveWorkspaceRoot();

function canonicalPathKey(filePath) {
  const abs = path.resolve(filePath);
  let resolved = abs;
  try {
    resolved = fs.realpathSync.native(abs);
  } catch {
    // Resolve nearest existing parent directory so symlinks/casing match reliably
    const tail = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      if (fs.existsSync(parent)) {
        try {
          resolved = path.join(fs.realpathSync.native(parent), ...tail);
        } catch {
          resolved = path.join(parent, ...tail);
        }
        break;
      }
      cur = parent;
    }
  }
  const clean = resolved.replace(/^\\\\\?\\/, '').replace(/\\/g, '/');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

/**
 * Promotes `tempPath` to `finalPath` directly WITHOUT deleting `finalPath` first.
 * Preserves BOTH `finalPath` and `tempPath` if finalization fails so no work is ever lost.
 */
async function replaceFileSafely(tempPath, finalPath) {
  try {
    await fsp.rename(tempPath, finalPath);
    return;
  } catch (renameErr) {
    if (renameErr && renameErr.code === 'EXDEV') {
      const ext = path.extname(finalPath) || '.tmp';
      const stem = path.basename(finalPath, ext);
      const staged = path.join(
        path.dirname(finalPath),
        `${stem}.vektor_promote_${crypto.randomBytes(4).toString('hex')}${ext}`
      );
      try {
        await fsp.copyFile(tempPath, staged);
        await fsp.rename(staged, finalPath);
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        return;
      } catch (copyErr) {
        await fsp.rm(staged, { force: true }).catch(() => {});
        throw new Error(
          `Failed to finalize "${finalPath}" (${copyErr.message}). Existing file was NOT deleted; completed output is preserved at "${tempPath}".`
        );
      }
    }
    throw new Error(
      `Failed to replace "${finalPath}" (${renameErr.message}). Existing file was NOT deleted; completed output is preserved at "${tempPath}".`
    );
  }
}

function assertOutputNotOverwritingSources(outPath, proj, projPath, extraPaths = []) {
  const outKey = canonicalPathKey(outPath);
  if (projPath && canonicalPathKey(projPath) === outKey) {
    throw new Error(`Refusing to overwrite project file "${projPath}" with render output.`);
  }
  for (const m of proj?.media || []) {
    if (m?.path && canonicalPathKey(m.path) === outKey) {
      throw new Error(
        `Refusing to overwrite imported source media "${m.name || m.path}". Choose a different outputPath.`
      );
    }
    if (m?.proxyPath && canonicalPathKey(m.proxyPath) === outKey) {
      throw new Error(
        `Refusing to overwrite proxy file "${m.proxyPath}". Choose a different outputPath.`
      );
    }
  }
  for (const c of proj?.clips || []) {
    if (c?.color?.customLutPath && canonicalPathKey(c.color.customLutPath) === outKey) {
      throw new Error(
        `Refusing to overwrite imported LUT "${c.color.customLutPath}". Choose a different outputPath.`
      );
    }
  }
  for (const p of extraPaths) {
    if (p && canonicalPathKey(p) === outKey) {
      throw new Error(`Refusing to overwrite protected input/output file "${p}".`);
    }
  }
}

const ACTIVE_CHILDREN = new Set();
const RENDER_JOBS = new Map();

function trackChild(child) {
  if (!child) return child;
  ACTIVE_CHILDREN.add(child);
  const untrack = () => ACTIVE_CHILDREN.delete(child);
  child.once('exit', untrack);
  child.once('close', untrack);
  child.once('error', untrack);
  return child;
}

function killProcessTreeSync(pid) {
  if (!pid || !Number.isFinite(pid)) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
    }
  } catch { /* already exited */ }
}

async function killProcessTree(pid) {
  if (!pid || !Number.isFinite(pid)) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        resolve();
      });
      killer.on('close', () => resolve());
    });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
}

function cleanupAllChildrenSync() {
  for (const child of [...ACTIVE_CHILDREN]) {
    if (child && child.pid && child.exitCode === null && !child.killed) {
      killProcessTreeSync(child.pid);
    }
  }
  ACTIVE_CHILDREN.clear();
}

process.on('exit', cleanupAllChildrenSync);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanupAllChildrenSync();
    process.exit(0);
  });
}

function computeAuditDims(srcW, srcH) {
  const w = Math.max(16, Math.round(Number(srcW) || 1920));
  const h = Math.max(16, Math.round(Number(srcH) || 1080));
  if (w === h) return { width: 720, height: 720 };
  const ar = w / h;
  if (w > h) {
    if (Math.abs(ar - 16 / 9) < 0.05) return { width: 1280, height: 720 };
    const aw = Math.floor(clampNum(Math.round(720 * ar), 360, 1280) / 2) * 2;
    return { width: aw, height: 720 };
  }
  if (Math.abs(1 / ar - 16 / 9) < 0.05) return { width: 720, height: 1280 };
  const ah = Math.floor(clampNum(Math.round(720 / ar), 360, 1280) / 2) * 2;
  return { width: 720, height: ah };
}

function escapeFfmpegFilterPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

const RNNOISE_MODEL_URLS = {
  bd: 'https://raw.githubusercontent.com/GregorR/rnnoise-models/master/beguiling-drafter-2018-08-30/bd.rnnn',
  sh: 'https://raw.githubusercontent.com/GregorR/rnnoise-models/master/somnolent-hogwash-2018-09-01/sh.rnnn',
};

async function ensureRnnoiseModel(modelArg = 'bd') {
  const raw = String(modelArg || 'bd').trim();
  if (raw.toLowerCase().endsWith('.rnnn')) {
    const abs = path.isAbsolute(raw) ? raw : path.resolve(WORKSPACE, raw);
    if (fs.existsSync(abs) && fs.statSync(abs).size > 1024) {
      return { modelId: path.basename(abs, '.rnnn'), modelPath: abs, source: 'custom' };
    }
    throw new Error(`Custom RNNoise model not found: ${abs}`);
  }
  const id = raw.toLowerCase() === 'sh' ? 'sh' : 'bd';
  const candidates = [
    path.join(WORKSPACE, 'tools', 'models', 'rnnoise', `${id}.rnnn`),
    path.join(RNNOISE_MODELS_DIR, `${id}.rnnn`),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).size > 1024) {
      return { modelId: id, modelPath: p, source: 'local-cache' };
    }
  }
  const url = RNNOISE_MODEL_URLS[id];
  if (url && typeof fetch === 'function') {
    try {
      await fsp.mkdir(RNNOISE_MODELS_DIR, { recursive: true });
      const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > 1024) {
          const dest = path.join(RNNOISE_MODELS_DIR, `${id}.rnnn`);
          const tmp = `${dest}.tmp_${process.pid}`;
          await fsp.writeFile(tmp, buf);
          await fsp.rename(tmp, dest);
          return { modelId: id, modelPath: dest, source: 'auto-downloaded' };
        }
      }
    } catch { /* fall through to afftdn fallback */ }
  }
  return { modelId: id, modelPath: null, source: 'missing' };
}

const AUDIO_EXTS = new Set(['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'opus', 'wma', 'aiff']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']);
const SFX_SCHEMA_VERSION = 'v2';

const ID_HYPE_KEYWORDS = new Set([
  'anjir', 'anjay', 'anj', 'gila', 'kocak', 'ngakak', 'woy', 'woi', 'buset', 'buseh',
  'astaga', 'astagfirullah', 'sumpah', 'parah', 'gokil', 'waduh', 'apaan', 'mati',
  'tolong', 'kabur', 'aduh', 'anjrit', 'anjing', 'bangsat', 'cok', 'cuk', 'jancok',
  'goblok', 'tolol', 'bego', 'dongo', 'setan', 'kampret', 'curang', 'bohong', 'digrab',
  'dikeroyok', 'panik', 'clutch', 'gg', 'wtf', 'bro', 'bruh', 'bocil', 'menang',
  'kalah', 'hancur', 'meledak', 'wkwk', 'wkwkwk', 'hah', 'lah', 'kaget', 'serius',
  'mantap', 'goks', 'anjayy', 'gaji',
]);

const BUILTIN_SFX_SPECS = [
  { id: 'vine-boom', name: 'Vine Boom', durationSec: 1.15, filter: "aevalsrc='0.92*sin(2*PI*(92*exp(-3.4*t)+34)*t)*exp(-3.2*t)+0.35*sin(2*PI*55*t)*exp(-4.5*t)':s=48000:d=1.15,lowpass=f=240,alimiter=limit=0.95" },
  { id: 'sub-thud', name: 'Dry Sub Thud', durationSec: 0.42, filter: "aevalsrc='0.95*sin(2*PI*(78*exp(-11*t)+36)*t)*exp(-9.5*t)':s=48000:d=0.42,lowpass=f=180,alimiter=limit=0.95" },
  { id: 'bass-drop', name: 'Bass Drop', durationSec: 1.4, filter: "aevalsrc='0.95*sin(2*PI*(110*exp(-2.2*t)+28)*t)*exp(-2.1*t)':s=48000:d=1.4,lowpass=f=180,alimiter=limit=0.95" },
  { id: 'horror-sting', name: 'Horror Sting', durationSec: 1.35, filter: "aevalsrc='(0.42*sin(2*PI*440*t)+0.38*sin(2*PI*466.16*t)+0.28*sin(2*PI*932.3*t)+0.25*sin(2*PI*110*t))*min(1,t*18)*exp(-2.1*t)':s=48000:d=1.35,highpass=f=80,alimiter=limit=0.94" },
  { id: 'camera-shutter', name: 'Camera Shutter', durationSec: 0.24, filter: "anoisesrc=color=white:r=48000:d=0.24:a=0.9,bandpass=f=2600:w=2200,aeval='val(0)*(exp(-85*t)+0.7*if(gt(t,0.065),exp(-95*(t-0.065)),0))':c=mono" },
  { id: 'record-stop', name: 'Record Stop', durationSec: 0.58, filter: "aevalsrc='(0.60*sin(2*PI*(240*exp(-4.8*t)+40)*t)+0.28*sin(2*PI*(480*exp(-4.8*t)+80)*t))*exp(-3.4*t)':s=48000:d=0.58,lowpass=f=2400,alimiter=limit=0.92" },
  { id: 'record-scratch', name: 'Record Scratch', durationSec: 0.42, filter: "aevalsrc='0.72*sin(2*PI*(420+320*sin(2*PI*18*t))*t)*exp(-4.5*t)':s=48000:d=0.42,highpass=f=320" },
  { id: 'cricket-silence', name: 'Cricket Silence', durationSec: 1.5, filter: "aevalsrc='0.36*sin(2*PI*4200*t)*(0.5+0.5*sin(2*PI*38*t))*(between(t,0.05,0.28)+between(t,0.52,0.75)+between(t,1.00,1.24))':s=48000:d=1.5,bandpass=f=4200:w=900" },
  { id: 'dramatic-slap', name: 'Dramatic Slap', durationSec: 0.34, filter: "anoisesrc=color=pink:r=48000:d=0.34:a=0.95,highpass=f=650,aeval='val(0)*exp(-22*t)':c=mono,alimiter=limit=0.95" },
  { id: 'subtle-swoosh', name: 'Subtle Swoosh', durationSec: 0.38, filter: 'anoisesrc=color=pink:r=48000:d=0.38:a=0.55,bandpass=f=1100:w=700,afade=t=in:st=0:d=0.11,afade=t=out:st=0.16:d=0.22' },
  { id: 'whoosh', name: 'Fast Whoosh', durationSec: 0.48, filter: 'anoisesrc=color=pink:r=48000:d=0.48:a=0.75,bandpass=f=750:w=550,afade=t=in:st=0:d=0.14,afade=t=out:st=0.22:d=0.26' },
  { id: 'pop-click', name: 'Pop Click', durationSec: 0.14, filter: "aevalsrc='0.85*sin(2*PI*(620*exp(-24*t)+180)*t)*exp(-26*t)':s=48000:d=0.14" },
  { id: 'ding', name: 'Bell Ding', durationSec: 0.75, filter: "aevalsrc='(0.65*sin(2*PI*1318*t)+0.25*sin(2*PI*2636*t)+0.12*sin(2*PI*3954*t))*exp(-5.2*t)':s=48000:d=0.75" },
  { id: 'bleep-censor', name: 'Censor Bleep', durationSec: 0.45, filter: "aevalsrc='0.55*sin(2*PI*1000*t)':s=48000:d=0.45,afade=t=in:st=0:d=0.015,afade=t=out:st=0.42:d=0.03" },
  { id: 'tension-swell', name: 'Cinematic Tension Swell', durationSec: 1.4, filter: "aevalsrc='(0.48*sin(2*PI*(55+28*t)*t)+0.30*sin(2*PI*(110+56*t)*t)+0.18*sin(2*PI*(165+84*t)*t))*pow(t/1.4,1.6)':s=48000:d=1.4,lowpass=f=900,afade=t=out:st=1.32:d=0.08" },
  { id: 'riser', name: 'Tension Riser (Sub Swell)', durationSec: 1.25, filter: "aevalsrc='(0.46*sin(2*PI*(62+32*t)*t)+0.28*sin(2*PI*(124+64*t)*t)+0.16*sin(2*PI*(186+96*t)*t))*pow(t/1.25,1.5)':s=48000:d=1.25,lowpass=f=950,afade=t=out:st=1.18:d=0.07" },
  { id: 'slide-whistle', name: 'Cartoon Slide Whistle', durationSec: 0.85, filter: "aevalsrc='0.52*sin(2*PI*(320+920*t*t)*t)*(t/0.85)':s=48000:d=0.85,afade=t=out:st=0.78:d=0.07" },
  { id: 'glitch-zap', name: 'Glitch Zap', durationSec: 0.28, filter: "aevalsrc='0.68*sin(2*PI*(180+1400*mod(t*22,1))*t)*exp(-10*t)':s=48000:d=0.28,highpass=f=240,alimiter=limit=0.92" },
  { id: 'bruh-horn', name: 'Dramatic Low Horn', durationSec: 1.1, filter: "aevalsrc='(0.55*sin(2*PI*73.4*t)+0.35*sin(2*PI*146.8*t)+0.25*sin(2*PI*220.2*t)+0.15*sin(2*PI*293.6*t))*min(1,t*25)*exp(-2.0*t)':s=48000:d=1.1,lowpass=f=680,alimiter=limit=0.94" },
];

const BUILTIN_BGM_SPECS = [
  { id: 'cheeky-indo-meme', name: 'Cheeky Indo Meme', mood: 'playful', bpm: 120, durationSec: 16.0, filter: "aevalsrc='0.28*sin(2*PI*(130.81+32.7*lt(mod(t,2),1)+16.35*gt(mod(t,4),3))*t)*exp(-6*mod(t,0.5))+0.22*sin(2*PI*(523.25+64.0*floor(mod(t*4,4)))*t)*exp(-14*mod(t,0.25))+0.12*sin(2*PI*783.99*t)*exp(-18*mod(t+0.125,0.5))':s=48000:d=16,lowpass=f=3600,afade=t=in:st=0:d=0.05,afade=t=out:st=15.92:d=0.08,alimiter=limit=0.9" },
  { id: 'tense-chase', name: 'Tense Horror Chase', mood: 'horror', bpm: 140, durationSec: 16.0, filter: "aevalsrc='0.36*sin(2*PI*(55.0+3.27*gt(mod(t,4),2))*t)*exp(-8*mod(t,0.2143))+0.18*sin(2*PI*220*t)*sin(2*PI*7*t)*0.5+0.14*sin(2*PI*233.08*t)*(0.5+0.5*sin(2*PI*3.5*t))':s=48000:d=16,lowpass=f=1800,afade=t=in:st=0:d=0.05,afade=t=out:st=15.92:d=0.08,alimiter=limit=0.9" },
  { id: 'deadpan-elevator', name: 'Deadpan Elevator', mood: 'deadpan', bpm: 104, durationSec: 16.0, filter: "aevalsrc='(0.18*sin(2*PI*261.63*t)+0.14*sin(2*PI*329.63*t)+0.12*sin(2*PI*392.0*t)+0.10*sin(2*PI*493.88*t))*(0.55+0.45*exp(-5*mod(t,0.5769)))+0.20*sin(2*PI*130.81*t)*exp(-6*mod(t,1.1538))':s=48000:d=16,lowpass=f=2400,afade=t=in:st=0:d=0.08,afade=t=out:st=15.90:d=0.10,alimiter=limit=0.88" },
  { id: 'sad-violin', name: 'Sad Dramatic Strings', mood: 'sad', bpm: 72, durationSec: 16.0, filter: "aevalsrc='(0.24*sin(2*PI*(220.0+2.4*sin(2*PI*5.2*t))*t)+0.18*sin(2*PI*(261.63+2.8*sin(2*PI*5.0*t))*t)+0.14*sin(2*PI*(329.63+3.0*sin(2*PI*5.4*t))*t)+0.12*sin(2*PI*110.0*t))*(0.7+0.3*sin(2*PI*0.125*t))':s=48000:d=16,lowpass=f=2100,afade=t=in:st=0:d=0.2,afade=t=out:st=15.75:d=0.25,alimiter=limit=0.88" },
  { id: 'chill-lofi', name: 'Chill Lo-Fi Bed', mood: 'chill', bpm: 84, durationSec: 16.0, filter: "aevalsrc='(0.17*sin(2*PI*196.0*t)+0.14*sin(2*PI*246.94*t)+0.12*sin(2*PI*293.66*t)+0.10*sin(2*PI*349.23*t))*(0.65+0.35*exp(-3*mod(t,1.4286)))+0.26*sin(2*PI*(68*exp(-14*mod(t,0.7143))+38)*mod(t,0.7143))*exp(-10*mod(t,0.7143))':s=48000:d=16,lowpass=f=1900,afade=t=in:st=0:d=0.08,afade=t=out:st=15.90:d=0.10,alimiter=limit=0.88" },
];

const VALID_EASINGS = new Set(['linear', 'easeInOut', 'easeOut', 'easeOutBack', 'bezier']);
const VALID_SHAKE_MODES = new Set(['smooth', 'impact-burst']);
const VALID_LUTS = new Set(['none', 'teal-orange', 'kodak-2383', 'fuji-eterna', 'noir', 'warm-vintage', 'dramatic-bw', 'deep-fry', 'red-rage', 'custom']);
const VALID_TRANSITIONS = new Set(['cross-dissolve', 'dip-black', 'dip-white', 'flash-white', 'wipe-left', 'wipe-right', 'slide-left', 'zoom']);
const VALID_EFFECT_TYPES = new Set(['impact-burst', 'punch-zoom', 'rgb-glitch', 'vhs-scanline', 'hard-blackout']);
const VALID_AUDIO_MODES = new Set(['passthrough', 'encode', 'loudnorm']);
const AV1_BLOCKED_IDS = new Set(['394', '395', '396', '397', '398', '399', '400', '401', '402', '571']);

const ATOMIC_LABEL_PREFIXES = new Set([
  'room', 'door', 'key', 'floor', 'level', 'unit', 'apt', 'suite', 'gate',
  'cell', 'ward', 'hall', 'cam', 'camera', 'tape', 'log', 'file', 'rule',
  'step', 'part', 'ep', 'episode', 'chapter', 'scene', 'day', 'night',
  'shift', 'no', 'number', '#',
]);
const ATOMIC_TIME_UNIT_SUFFIXES = new Set([
  'am', 'pm', 'wib', 'wita', 'wit', 'km/h', 'mph', 'fps', 'hz', 'db', 'ms',
  'sec', 'min', 'hr', 'hrs', 'hour', 'hours', 'day', 'days', 'night', 'nights',
  'percent',
]);

function isAtomicCaptionPair(prevWord, nextWord) {
  const p = String(prevWord || '').replace(/[^a-zA-Z0-9:#]/g, '').toLowerCase();
  const n = String(nextWord || '').replace(/[^a-zA-Z0-9:#/]/g, '').toLowerCase();
  if (!p || !n) return false;
  if (/^\d+(:\d{2})?$/.test(p) && ATOMIC_TIME_UNIT_SUFFIXES.has(n)) return true;
  if (ATOMIC_LABEL_PREFIXES.has(p) && /^#?\d+[a-z]?$/.test(n)) return true;
  return false;
}

function findFirstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function getBinaries() {
  const roots = [WORKSPACE];
  try {
    if (fs.existsSync(RUNTIME_JSON)) {
      const rt = JSON.parse(fs.readFileSync(RUNTIME_JSON, 'utf8'));
      const rtRoot = findRepoRootFromExe(rt?.exePath);
      if (rtRoot && !roots.includes(rtRoot)) roots.push(rtRoot);
      const exeDir = rt?.exePath ? path.dirname(rt.exePath) : null;
      if (exeDir && !roots.includes(exeDir)) roots.push(exeDir);
    }
  } catch { /* ignore */ }
  const cwd = process.cwd();
  if (!roots.includes(cwd)) roots.push(cwd);

  const fromRoots = (...rel) => roots.map((r) => path.join(r, ...rel));
  return {
    vektorExe: findFirstExisting([
      ...fromRoots('src-tauri', 'target', 'release', 'vektor.exe'),
      ...fromRoots('vektor.exe'),
      path.join(LOCAL_APP, 'Vektor', 'vektor.exe'),
      'C:\\Program Files\\Vektor\\vektor.exe',
    ]),
    renderCli: findFirstExisting([
      ...fromRoots('src-tauri', 'target', 'release', 'bench_project.exe'),
      ...fromRoots('bench_project.exe'),
    ]),
    ffmpeg: findFirstExisting([
      ...fromRoots('tools', 'ffmpeg', 'ffmpeg.exe'),
      ...fromRoots('ffmpeg', 'ffmpeg.exe'),
      path.join(LOCAL_APP, 'Vektor', 'ffmpeg', 'ffmpeg.exe'),
      'C:\\Program Files\\Vektor\\ffmpeg\\ffmpeg.exe',
    ]),
    ffprobe: findFirstExisting([
      ...fromRoots('tools', 'ffmpeg', 'ffprobe.exe'),
      ...fromRoots('ffmpeg', 'ffprobe.exe'),
      path.join(LOCAL_APP, 'Vektor', 'ffmpeg', 'ffprobe.exe'),
      'C:\\Program Files\\Vektor\\ffmpeg\\ffprobe.exe',
    ]),
    ytDlp: findFirstExisting([
      ...fromRoots('tools', 'yt-dlp', 'yt-dlp.exe'),
    ]),
    whisperPython: findFirstExisting([
      ...fromRoots('tools', '.venv-whisper', 'Scripts', 'python.exe'),
    ]),
    transcribeScript: findFirstExisting([
      ...fromRoots('tools', 'transcribe.py'),
    ]),
    trackPython: findFirstExisting([
      ...fromRoots('tools', '.venv-track', 'Scripts', 'python.exe'),
    ]),
    trackScript: findFirstExisting([
      ...fromRoots('tools', 'track_motion.py'),
    ]),
    trackHandModel: findFirstExisting([
      ...fromRoots('tools', 'models', 'hand_landmarker.task'),
    ]),
    trackFaceModel: findFirstExisting([
      ...fromRoots('tools', 'models', 'blaze_face_short_range.tflite'),
    ]),
  };
}

function resolveProjectPath(raw) {
  if (!raw) throw new Error('projectPath is required');
  return path.isAbsolute(raw) ? raw : path.resolve(WORKSPACE, raw);
}

function httpJsonRequest(port, method, urlPath, bodyObj = null, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        timeout: timeoutMs,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getLiveAppRuntime() {
  try {
    const raw = await fsp.readFile(RUNTIME_JSON, 'utf8');
    const info = JSON.parse(raw);
    if (!info.port || !info.token) return null;
    const res = await httpJsonRequest(info.port, 'GET', `/api/status?token=${encodeURIComponent(info.token)}`);
    if (res.status === 200) return { ...info, status: JSON.parse(res.body) };
  } catch {
    // not running
  }
  return null;
}

async function openProjectInApp(projectPath, launchIfClosed = true) {
  const abs = resolveProjectPath(projectPath);
  if (!fs.existsSync(abs)) throw new Error(`Project file not found: ${abs}`);
  const live = await getLiveAppRuntime();
  if (live) {
    const res = await httpJsonRequest(
      live.port,
      'POST',
      `/api/open-project?token=${encodeURIComponent(live.token)}`,
      { path: abs }
    );
    if (res.status === 200) return { mode: 'hot-reloaded-live-window', pid: live.pid, projectPath: abs };
  }
  if (!launchIfClosed) return { mode: 'app-not-running', projectPath: abs };
  const bins = getBinaries();
  if (!bins.vektorExe) throw new Error('vektor.exe not found. Build the release binary first.');
  const child = spawn(bins.vektorExe, [abs], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { mode: 'launched-new-window', pid: child.pid, exe: bins.vektorExe, projectPath: abs };
}

/**
 * Pushes an atomic timeline patch directly into the live Vektor desktop app over localhost
 * (`POST /api/patch-timeline`) with full Undo/Redo history (no full window reload!).
 * Falls back cleanly to `openProjectInApp` if the live patch endpoint is unavailable.
 */
async function patchTimelineInApp(proj, absProjectPath, label = 'MCP Live Edit') {
  const live = await getLiveAppRuntime();
  if (!live) return { mode: 'app-not-running', projectPath: absProjectPath };
  try {
    const res = await httpJsonRequest(
      live.port,
      'POST',
      `/api/patch-timeline?token=${encodeURIComponent(live.token)}`,
      {
        tracks: proj.tracks,
        clips: proj.clips,
        captions: proj.captions,
        markers: proj.markers,
        width: proj.width,
        height: proj.height,
        fps: proj.fps,
        label,
      }
    );
    if (res.status === 200) {
      return { mode: 'live-patched-with-undo', pid: live.pid, projectPath: absProjectPath };
    }
  } catch {
    // Fallback to openProjectInApp below
  }
  return openProjectInApp(absProjectPath, false);
}

async function probeMediaFile(filePath) {
  const bins = getBinaries();
  if (!bins.ffprobe) throw new Error('ffprobe.exe not found');
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(WORKSPACE, filePath);
  if (!fs.existsSync(abs)) throw new Error(`Media file not found: ${abs}`);

  const { stdout } = await execFileAsync(
    bins.ffprobe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', abs],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout);
  const streams = parsed.streams || [];
  const fmt = parsed.format || {};
  const ext = path.extname(abs).replace('.', '').toLowerCase();
  const isImageExt = IMAGE_EXTS.has(ext);
  const isAudioExt = AUDIO_EXTS.has(ext);

  const audioStream = streams.find((s) => s.codec_type === 'audio') || null;
  const videoStream = isAudioExt
    ? null
    : streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)) || null;

  const hasVideo = Boolean(videoStream);
  const hasAudio = Boolean(audioStream);
  const mediaType = isImageExt ? 'image' : hasVideo ? 'video' : 'audio';

  const parseFps = (s) => {
    const raw = (s && (s.avg_frame_rate || s.r_frame_rate)) || '30/1';
    const [n, d] = raw.split('/').map(Number);
    return n > 0 && d > 0 ? Math.round((n / d) * 1000) / 1000 : 30;
  };

  const stat = await fsp.stat(abs);
  const hash = crypto
    .createHash('sha1')
    .update(`${abs}|${stat.size}|${Math.floor(stat.mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);

  const width = videoStream ? Number(videoStream.width || 0) : 0;
  const height = videoStream ? Number(videoStream.height || 0) : 0;
  const fps = videoStream ? parseFps(videoStream) : 30;
  const durationSec = isImageExt ? 5.0 : Number(fmt.duration || (videoStream && videoStream.duration) || 5.0);
  const videoCodec = videoStream ? videoStream.codec_name || null : null;
  const is4k = width >= 3000 || height >= 2000;
  const isAv1 = videoCodec === 'av1';
  const needsProxy = mediaType === 'video' && (is4k || isAv1 || width > 1920 || fps >= 50 || Number(fmt.bit_rate || 0) > 16_000_000);

  return {
    id: crypto.randomUUID(),
    contentHash: hash,
    path: abs,
    name: path.basename(abs),
    mediaType,
    durationSec,
    width,
    height,
    fps,
    videoCodec,
    pixFmt: videoStream ? videoStream.pix_fmt || null : null,
    bitDepth: videoStream && String(videoStream.pix_fmt || '').includes('10') ? 10 : 8,
    bitrateBps: Number(fmt.bit_rate || 0),
    fileSizeBytes: stat.size,
    audioCodec: audioStream ? audioStream.codec_name || null : null,
    audioChannels: audioStream ? Number(audioStream.channels || 2) : 0,
    sampleRate: audioStream ? Number(audioStream.sample_rate || 48000) : 0,
    hasVideo,
    hasAudio,
    needsProxy,
    isAv1,
    is4k,
    proxyStatus: 'none',
    proxyProgress: 0,
    proxyPath: null,
    peaksFile: null,
    spriteFile: null,
    spriteMeta: null,
  };
}

async function probeStreamStartPts(ffprobeBin, filePath) {
  const { stdout } = await execFileAsync(
    ffprobeBin,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout);
  const streams = parsed.streams || [];
  const vs = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1));
  const as = streams.find((s) => s.codec_type === 'audio');
  const vStart = vs && vs.start_time !== undefined ? parseFloat(vs.start_time) : 0;
  const aStart = as && as.start_time !== undefined ? parseFloat(as.start_time) : 0;
  const vDur = vs && vs.duration !== undefined ? parseFloat(vs.duration) : parseFloat(parsed.format?.duration || '0');
  return {
    vStart: Number.isFinite(vStart) ? vStart : 0,
    aStart: Number.isFinite(aStart) ? aStart : 0,
    vDur: Number.isFinite(vDur) ? vDur : 0,
    formatDur: parseFloat(parsed.format?.duration || '0') || 0,
  };
}

async function synthBatch(ffmpegBin, jobs, concurrency = 4) {
  for (let i = 0; i < jobs.length; i += concurrency) {
    const slice = jobs.slice(i, i + concurrency);
    await Promise.all(
      slice.map((j) =>
        execFileAsync(
          ffmpegBin,
          ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', j.filter, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', j.wavPath],
          { windowsHide: true }
        )
      )
    );
  }
}

async function ensureAndListSfx() {
  const bins = getBinaries();
  if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
  const builtinDir = path.join(SFX_ROOT, 'builtin');
  const customDir = path.join(SFX_ROOT, 'custom');
  await fsp.mkdir(builtinDir, { recursive: true });
  await fsp.mkdir(customDir, { recursive: true });

  const stampPath = path.join(builtinDir, '.schema_version');
  const curVer = await fsp.readFile(stampPath, 'utf8').catch(() => '');
  if (curVer.trim() !== SFX_SCHEMA_VERSION) {
    await fsp.rm(path.join(builtinDir, 'riser.wav'), { force: true }).catch(() => {});
    await fsp.writeFile(stampPath, SFX_SCHEMA_VERSION, 'utf8');
  }

  const out = [];
  const missing = [];
  for (const spec of BUILTIN_SFX_SPECS) {
    const wavPath = path.join(builtinDir, `${spec.id}.wav`);
    if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 128) {
      missing.push({ filter: spec.filter, wavPath });
    }
    out.push({ id: spec.id, name: spec.name, category: 'builtin', path: wavPath, durationSec: spec.durationSec });
  }
  if (missing.length > 0) await synthBatch(bins.ffmpeg, missing, 4);

  try {
    const files = await fsp.readdir(customDir);
    for (const f of files) {
      const ext = path.extname(f).replace('.', '').toLowerCase();
      if (!AUDIO_EXTS.has(ext)) continue;
      const stem = path.basename(f, path.extname(f));
      out.push({
        id: `custom_${stem.toLowerCase().replace(/\s+/g, '_')}`,
        name: stem,
        category: 'custom',
        path: path.join(customDir, f),
        durationSec: 1.5,
      });
    }
  } catch { /* ignore */ }
  return { customFolder: customDir, count: out.length, assets: out };
}

async function ensureAndListBgm() {
  const bins = getBinaries();
  if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
  const builtinDir = path.join(BGM_ROOT, 'builtin');
  const customDir = path.join(BGM_ROOT, 'custom');
  await fsp.mkdir(builtinDir, { recursive: true });
  await fsp.mkdir(customDir, { recursive: true });

  const out = [];
  const missing = [];
  for (const spec of BUILTIN_BGM_SPECS) {
    const wavPath = path.join(builtinDir, `${spec.id}.wav`);
    if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 1024) {
      missing.push({ filter: spec.filter, wavPath });
    }
    out.push({
      id: spec.id,
      name: spec.name,
      mood: spec.mood,
      bpm: spec.bpm,
      category: 'builtin',
      path: wavPath,
      durationSec: spec.durationSec,
    });
  }
  if (missing.length > 0) await synthBatch(bins.ffmpeg, missing, 2);

  try {
    const files = await fsp.readdir(customDir);
    for (const f of files) {
      const ext = path.extname(f).replace('.', '').toLowerCase();
      if (!AUDIO_EXTS.has(ext)) continue;
      const stem = path.basename(f, path.extname(f));
      out.push({
        id: `custom_${stem.toLowerCase().replace(/\s+/g, '_')}`,
        name: stem,
        mood: 'custom',
        bpm: 120,
        category: 'custom',
        path: path.join(customDir, f),
        durationSec: 16.0,
      });
    }
  } catch { /* ignore */ }
  return { customFolder: customDir, count: out.length, assets: out };
}

function defaultTracks() {
  return [
    { id: 't1', name: 'T1', kind: 'text', order: 3, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false },
    { id: 'v3', name: 'V3', kind: 'video', order: 2, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false },
    { id: 'v2', name: 'V2', kind: 'video', order: 1, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false },
    { id: 'v1', name: 'V1', kind: 'video', order: 0, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false },
    { id: 'a1', name: 'A1', kind: 'audio', order: -1, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false },
  ];
}

function defaultTransform() {
  return {
    x: 0, y: 0, scale: 1, rotation: 0, opacity: 1,
    blendMode: 'normal', shake: 0, shakeMode: 'smooth', viewportMask: null,
    cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0,
  };
}

function defaultColorGrade() {
  return {
    exposure: 0, contrast: 0, saturation: 0, vibrance: 0, temperature: 0, tint: 0,
    highlights: 0, shadows: 0, vignette: 0, lift: [0, 0, 0], gamma: [0, 0, 0], gain: [0, 0, 0],
    lutId: 'none', customLutPath: null, customLutName: null,
  };
}

function defaultChromaKey() {
  return { enabled: false, color: '#00B140', similarity: 0.22, smoothness: 0.08, spill: 0.35 };
}

function defaultMask() {
  return { shape: 'none', feather: 0.05, radius: 0.42, invert: false };
}

function defaultAudioFx() {
  return {
    denoise: 0,
    highpassHz: 0,
    eqLowDb: 0,
    eqMidDb: 0,
    eqHighDb: 0,
    normalize: false,
    deClick: false,
    roomDeboxDb: 0,
    presenceDb: 0,
  };
}

function normalizeKenBurns(raw, ctxLabel, warnings = []) {
  if (!raw || typeof raw !== 'object') return null;
  const enabled = raw.enabled !== false;
  const startScale = clampNum(requireFiniteNumber(raw.startScale, `${ctxLabel}.startScale`, 1.0), 0.25, 8.0);
  const endScale = clampNum(requireFiniteNumber(raw.endScale, `${ctxLabel}.endScale`, 1.04), 0.25, 8.0);
  const panX = clampNum(requireFiniteNumber(raw.panX, `${ctxLabel}.panX`, 0), -1, 1);
  const panY = clampNum(requireFiniteNumber(raw.panY, `${ctxLabel}.panY`, 0), -1, 1);
  const startPanX = clampNum(requireFiniteNumber(raw.startPanX, `${ctxLabel}.startPanX`, 0), -1, 1);
  const startPanY = clampNum(requireFiniteNumber(raw.startPanY, `${ctxLabel}.startPanY`, 0), -1, 1);
  let easing = raw.easing || 'linear';
  if (!VALID_EASINGS.has(easing)) {
    warnings.push(`${ctxLabel}: unknown kenBurns easing "${easing}", defaulting to "linear".`);
    easing = 'linear';
  }
  return { enabled, startScale, endScale, panX, panY, startPanX, startPanY, easing };
}

function normalizeLowerThirdGraphic(raw = {}) {
  const anchor = raw.anchor === 'bottom-center' ? 'bottom-center' : 'bottom-left';
  return {
    title: String(raw.title ?? 'CHAPTER TITLE'),
    subtitle: String(raw.subtitle ?? ''),
    accentColor: String(raw.accentColor || '#FACC15'),
    bgColor: String(raw.bgColor || '#0F1420'),
    bgAlpha: clampNum(Number(raw.bgAlpha ?? 0.92), 0, 1),
    titleColor: String(raw.titleColor || '#FFFFFF'),
    subtitleColor: String(raw.subtitleColor || '#CBD5E1'),
    borderColor: raw.borderColor ?? null,
    anchor,
    bottomMarginPx: Math.max(0, Number(raw.bottomMarginPx ?? 112)),
    marginX: clampNum(Number(raw.marginX ?? 0.05), 0, 0.45),
    fontFamily: String(raw.fontFamily || 'Segoe UI'),
    titleSize: Math.max(0, Number(raw.titleSize ?? 0)),
    subtitleSize: Math.max(0, Number(raw.subtitleSize ?? 0)),
  };
}

function defaultCaptionStyle(preset = 'clean-auto') {
  if (preset === 'hormozi-pop') return { preset, fontFamily: 'Impact', fontSize: 0, primaryColor: '#FFFFFF', highlightColor: '#FACC15', outlineColor: '#000000', yPosition: 0.76, uppercase: true };
  if (preset === 'hyper-meme') return { preset, fontFamily: 'Impact', fontSize: 0, primaryColor: '#FFFFFF', highlightColor: '#FACC15', outlineColor: '#000000', yPosition: 0.74, uppercase: true };
  if (preset === 'podcast-minimal') return { preset, fontFamily: 'Segoe UI', fontSize: 0, primaryColor: '#F8FAFC', highlightColor: '#22D3EE', outlineColor: '#000000', yPosition: 0.80, uppercase: false };
  return { preset: 'clean-auto', fontFamily: 'Segoe UI', fontSize: 0, primaryColor: '#FFFFFF', highlightColor: '#FACC15', outlineColor: '#000000', yPosition: 0.80, uppercase: false };
}

function buildTextPreset(preset, content) {
  const base = { content: content || 'VEKTOR STUDIO', fontFamily: 'Segoe UI', fontSize: 54, color: '#F8FAFC', bgColor: '#0A0C10', bgOpacity: 0.55, strokeColor: '#000000', strokeWidth: 0, letterSpacing: 0, x: 0.5, y: 0.82, bold: true, italic: false, align: 'center', animationIn: 'slide-up', animationOut: 'fade', animationDurationSec: 0.55 };
  if (preset === 'kinetic-pop') return { ...base, content: content || 'BIG MOMENT', fontFamily: 'Impact', fontSize: 72, color: '#FBBF24', strokeColor: '#0A0C10', strokeWidth: 5, bgOpacity: 0, y: 0.5, animationIn: 'pop', animationOut: 'zoom-in', animationDurationSec: 0.45 };
  if (preset === 'typewriter') return { ...base, content: content || 'SCENE 01 // 4K', fontFamily: 'Consolas', fontSize: 38, color: '#22D3EE', bgColor: '#080A0E', bgOpacity: 0.82, y: 0.78, animationIn: 'typewriter', animationOut: 'fade', animationDurationSec: 1.0 };
  if (preset === 'lower-third') return { ...base, content: content || 'SPEAKER NAME', fontSize: 34, x: 0.08, y: 0.84, bgColor: '#FF5436', bgOpacity: 0.9, align: 'left', animationIn: 'slide-right', animationOut: 'slide-left', animationDurationSec: 0.45 };
  if (preset === 'minimal') return { ...base, content: content || 'Chapter 01', fontFamily: 'Georgia', fontSize: 46, y: 0.5, bgOpacity: 0, italic: true, bold: false, animationIn: 'cinematic-reveal', animationOut: 'fade', animationDurationSec: 0.75 };
  return { ...base, fontFamily: 'Bahnschrift', fontSize: 62, letterSpacing: 4, bgOpacity: 0.45, y: 0.5, animationIn: 'cinematic-reveal', animationOut: 'fade', animationDurationSec: 0.7 };
}

function uid(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function isIdEmphasis(word) {
  const clean = String(word || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (ID_HYPE_KEYWORDS.has(clean)) return true;
  if (String(word).endsWith('!') || String(word).endsWith('?')) return true;
  return clean.length >= 3 && word === word.toUpperCase();
}

function groupWordsIntoCues(words, maxWords = 4, maxChars = 26) {
  const cues = [];
  let buf = [];
  const flush = (items) => {
    if (!items.length) return;
    cues.push({
      id: `cap_${cues.length + 1}`,
      startSec: Math.round(items[0].startSec * 1000) / 1000,
      endSec: Math.round(Math.max(items[items.length - 1].endSec, items[0].startSec + 0.14) * 1000) / 1000,
      text: items.map((x) => x.word).join(' '),
      words: items,
    });
  };
  for (const w of words) {
    const txt = String(w.word || '').trim();
    if (!txt) continue;
    const item = {
      word: txt,
      startSec: Math.round(Number(w.startSec) * 1000) / 1000,
      endSec: Math.round(Math.max(Number(w.endSec), Number(w.startSec) + 0.05) * 1000) / 1000,
      emphasis: Boolean(w.emphasis ?? isIdEmphasis(txt)),
    };
    if (buf.length > 0) {
      const prev = buf[buf.length - 1];
      const gap = item.startSec - prev.endSec;
      const joinedLen = buf.reduce((s, x) => s + x.word.length + 1, 0) + txt.length;
      const endsPunct = /[.!?]$/.test(prev.word);
      const atomic = isAtomicCaptionPair(prev.word, txt);
      const shouldBreak = buf.length >= maxWords || joinedLen > maxChars || gap > 0.48 || endsPunct;
      if (shouldBreak) {
        if (atomic && !endsPunct && gap <= 0.48) {
          if (buf.length > 1) {
            const carry = buf.pop();
            flush(buf);
            buf = [carry];
          }
          // If buf.length === 1, keep pair together in same cue instead of splitting!
        } else {
          flush(buf);
          buf = [];
        }
      }
    }
    buf.push(item);
  }
  flush(buf);
  return cues;
}

function parseJson3Words(json3Obj, clipStartSec = 0, clipEndSec = Infinity) {
  const events = json3Obj.events || [];
  const words = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.tStartMs === undefined) continue;
    const baseSec = ev.tStartMs / 1000;
    const evDur = (ev.dDurationMs || 1500) / 1000;
    for (let i = 0; i < ev.segs.length; i++) {
      const seg = ev.segs[i];
      const raw = String(seg.utf8 || '').replace(/\n/g, ' ').trim();
      if (!raw) continue;
      const t0 = baseSec + (seg.tOffsetMs || 0) / 1000;
      const nextSeg = ev.segs[i + 1];
      const t1 = nextSeg && nextSeg.tOffsetMs !== undefined ? baseSec + nextSeg.tOffsetMs / 1000 : baseSec + evDur;
      if (t1 < clipStartSec || t0 > clipEndSec) continue;
      const parts = raw.split(/\s+/).filter(Boolean);
      const step = Math.max(0.05, (t1 - t0) / Math.max(1, parts.length));
      parts.forEach((p, pi) => {
        const ws = Math.max(0, t0 + pi * step - clipStartSec);
        const we = Math.max(ws + 0.05, Math.min(clipEndSec - clipStartSec, t0 + (pi + 1) * step - clipStartSec));
        words.push({ word: p, startSec: ws, endSec: we, emphasis: isIdEmphasis(p) });
      });
    }
  }
  return words;
}

/**
 * Built-in Caption Legibility, Vertical Collision & Safe-Zone Linter (Roadmap 2.5 + 16:9 YouTube Safe Zones).
 */
function lintProjectCaptions(proj) {
  const warnings = [];
  const captions = [...(proj.captions || [])].sort((a, b) => (a.startSec || 0) - (b.startSec || 0));
  const style = proj.captionStyle || defaultCaptionStyle('clean-auto');
  const capY = style.yPosition ?? 0.78;
  const projW = proj.width || 1920;
  const projH = proj.height || 1080;
  const isPortrait = projH > projW;
  const isLandscape = projW > projH;
  const ytBottomLimit = 1 - 90 / 1080; // 16:9 YouTube bottom scrubber bar (>= 90px @ 1080p)
  const clips = proj.clips || [];

  if (isPortrait && captions.length > 0 && (capY > 0.80 || capY < 0.12)) {
    warnings.push({
      code: 'SAFE_ZONE_INTRUSION',
      timeSec: captions[0].startSec || 0,
      message: `Caption yPosition (${Math.round(capY * 100)}%) intrudes into TikTok/Shorts UI zone (keep 12%–80%).`,
    });
  } else if (isLandscape && captions.length > 0 && capY > ytBottomLimit) {
    warnings.push({
      code: 'SAFE_ZONE_INTRUSION',
      timeSec: captions[0].startSec || 0,
      message: `Caption yPosition (${Math.round(capY * 100)}%) intrudes into 16:9 YouTube bottom scrubber bar (keep bottom clearance >= 90px / y <= 91.7%).`,
    });
  }

  const cutTimes = [];
  const overlays = [];
  for (const c of clips) {
    if (c.kind === 'video' || c.kind === 'image') {
      if ((c.startSec || 0) > 0.05) cutTimes.push(c.startSec);
      cutTimes.push((c.startSec || 0) + (c.durationSec || 0));
    }
    if (c.kind === 'text' && c.text) {
      const ty = c.text.y ?? 0.5;
      overlays.push({ clipId: c.id, startSec: c.startSec || 0, endSec: (c.startSec || 0) + (c.durationSec || 0), y: ty, label: c.name || 'Text' });
      if (isLandscape && ty > ytBottomLimit) {
        warnings.push({
          code: 'SAFE_ZONE_INTRUSION',
          clipId: c.id,
          timeSec: c.startSec || 0,
          message: `Text "${c.name || String(c.text.content || '').slice(0, 18)}" (Y=${Math.round(ty * 100)}%) intrudes into YouTube 90px bottom scrubber bar.`,
        });
      }
    } else if (c.kind === 'graphic' && c.graphic?.template === 'pill-badge' && c.graphic.pill) {
      const py = c.graphic.pill.yPosition ?? 0.3833;
      overlays.push({ clipId: c.id, startSec: c.startSec || 0, endSec: (c.startSec || 0) + (c.durationSec || 0), y: py, label: c.name || 'Pill Badge' });
      if (isLandscape && py > ytBottomLimit - 0.03) {
        warnings.push({
          code: 'SAFE_ZONE_INTRUSION',
          clipId: c.id,
          timeSec: c.startSec || 0,
          message: `Pill "${c.name || 'Pill Badge'}" (Y=${Math.round(py * 100)}%) intrudes into YouTube 90px bottom scrubber bar.`,
        });
      }
    } else if (c.kind === 'graphic' && c.graphic?.template === 'lower-third-pill' && c.graphic.lowerThird) {
      const lt = c.graphic.lowerThird;
      const bottomPx = lt.bottomMarginPx ?? 112;
      const centerY = clampNum(1 - (bottomPx + 42) / 1080, 0.05, 0.95);
      overlays.push({ clipId: c.id, startSec: c.startSec || 0, endSec: (c.startSec || 0) + (c.durationSec || 0), y: centerY, label: c.name || lt.title || 'Lower-Third Pill' });
      if (isLandscape && bottomPx < 90) {
        warnings.push({
          code: 'SAFE_ZONE_INTRUSION',
          clipId: c.id,
          timeSec: c.startSec || 0,
          message: `Lower-third "${lt.title}" bottomMarginPx (${Math.round(bottomPx)}px) is below YouTube's 90px scrubber safe clearance.`,
        });
      }
    } else if (c.kind === 'graphic' && c.graphic?.template === 'freeze-callout' && c.graphic.callout) {
      const co = c.graphic.callout;
      const pr = co.panelRect;
      const mapY = (ny) => (pr ? pr.y + ny * pr.h : ny);
      const mapX = (nx) => (pr ? pr.x + nx * pr.w : nx);
      if (co.card) {
        overlays.push({ clipId: c.id, startSec: c.startSec || 0, endSec: (c.startSec || 0) + (c.durationSec || 0), y: mapY(co.card.y + co.card.h * 0.5), label: c.name || 'Callout Card' });
        const bot = mapY(co.card.y + co.card.h);
        const right = mapX(co.card.x + co.card.w);
        if (isPortrait) {
          if (bot > 0.80 || right > 0.86) {
            warnings.push({
              code: 'SAFE_ZONE_INTRUSION',
              clipId: c.id,
              timeSec: c.startSec || 0,
              message: `Callout card "${c.name}" intrudes into TikTok/Shorts UI zone (bot=${Math.round(bot * 100)}%, right=${Math.round(right * 100)}%).`,
            });
          }
        } else if (isLandscape && bot > ytBottomLimit) {
          warnings.push({
            code: 'SAFE_ZONE_INTRUSION',
            clipId: c.id,
            timeSec: c.startSec || 0,
            message: `Callout card "${c.name}" (bot=${Math.round(bot * 100)}%) intrudes into YouTube 90px bottom scrubber bar.`,
          });
        }
      }
      if (isPortrait && co.spotlight) {
        const bot = mapY(co.spotlight.cy + co.spotlight.ry);
        const right = mapX(co.spotlight.cx + co.spotlight.rx);
        if (bot > 0.82 || right > 0.88) {
          warnings.push({
            code: 'SAFE_ZONE_INTRUSION',
            clipId: c.id,
            timeSec: c.startSec || 0,
            message: `Spotlight oval "${c.name}" intrudes near TikTok/Shorts UI overlay (bot=${Math.round(bot * 100)}%, right=${Math.round(right * 100)}%).`,
          });
        }
      }
    }
  }

  for (let i = 0; i < captions.length; i++) {
    const cue = captions[i];
    const dur = (cue.endSec || 0) - (cue.startSec || 0);
    if (dur < 0.85) {
      warnings.push({
        code: 'SHORT_CUE',
        cueId: cue.id,
        timeSec: cue.startSec,
        message: `Cue "${cue.text}" is ${dur.toFixed(2)}s (< 0.85s) — flashes too quickly for cold viewers.`,
      });
    }
    if (i + 1 < captions.length) {
      const next = captions[i + 1];
      if ((cue.endSec || 0) > (next.startSec || 0) + 0.01) {
        warnings.push({
          code: 'CAPTION_OVERLAP',
          cueId: cue.id,
          timeSec: next.startSec,
          message: `Cue "${cue.text}" overlaps "${next.text}" by ${Math.round((cue.endSec - next.startSec) * 1000)}ms.`,
        });
      }
    }
    for (const ov of overlays) {
      if ((cue.endSec || 0) > ov.startSec + 0.02 && (cue.startSec || 0) < ov.endSec - 0.02 && Math.abs(capY - ov.y) < 0.15) {
        warnings.push({
          code: 'PILL_CAPTION_OVERLAP',
          cueId: cue.id,
          clipId: ov.clipId,
          timeSec: Math.max(cue.startSec || 0, ov.startSec),
          message: `Caption "${cue.text}" (Y=${Math.round(capY * 100)}%) collides vertically with "${ov.label}" (Y=${Math.round(ov.y * 100)}%).`,
        });
      }
    }
    for (const w of cue.words || []) {
      for (const cut of cutTimes) {
        if (cut > w.startSec + 0.035 && cut < w.endSec - 0.035) {
          warnings.push({
            code: 'MID_WORD_CUT',
            cueId: cue.id,
            timeSec: cut,
            message: `Visual cut at ${cut.toFixed(2)}s slices mid-word inside "${w.word}" (${w.startSec.toFixed(2)}s–${w.endSec.toFixed(2)}s).`,
          });
          break;
        }
      }
    }
  }
  return warnings;
}

/**
 * Selects optimal non-AV1 video format + guaranteed original-language (non-dubbed) audio format
 * from `yt-dlp -J` metadata (Roadmap 1.1).
 */
function selectSafeVodFormats(info, { prefer1440p = true, audioLang = 'original' } = {}) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const isDubbed = (f) => {
    const note = String(f.format_note || '').toLowerCase();
    const fmt = String(f.format || '').toLowerCase();
    const url = String(f.url || '').toLowerCase();
    return (
      note.includes('dubbed') ||
      fmt.includes('dubbed') ||
      url.includes('acont=dubbed') ||
      url.includes('dubbed-auto')
    );
  };
  const isOriginalMarker = (f) => {
    const note = String(f.format_note || '').toLowerCase();
    const url = String(f.url || '').toLowerCase();
    return note.includes('original') || url.includes('acont=original') || (Number(f.language_preference) || 0) >= 5;
  };
  const isAv1 = (f) => {
    const vc = String(f.vcodec || '').toLowerCase();
    return vc.startsWith('av01') || vc === 'av1' || AV1_BLOCKED_IDS.has(String(f.format_id || ''));
  };

  // 1. Video format: block AV1 on Vega 6 VCN 2.0; prefer 308 (1440p60 VP9) > VP9 <=1440p > 299 (1080p60 H264)
  const maxH = prefer1440p ? 1440 : 1080;
  const videoCandidates = formats.filter((f) => {
    const vc = String(f.vcodec || '').toLowerCase();
    if (!vc || vc === 'none' || isAv1(f)) return false;
    const h = Number(f.height || 0);
    return h > 0 && h <= maxH;
  });

  const scoreVideo = (f) => {
    const id = String(f.format_id || '');
    const vc = String(f.vcodec || '').toLowerCase();
    const h = Number(f.height || 0);
    const fps = Number(f.fps || 30);
    const isVp9 = vc.startsWith('vp9') || vc.startsWith('vp09');
    const isH264 = vc.startsWith('avc') || vc === 'h264';
    let sc = 0;
    if (prefer1440p && id === '308') sc += 50000;
    if (!prefer1440p && id === '299') sc += 50000;
    sc += h * 10 + fps * 20;
    if (prefer1440p && isVp9 && h >= 1440) sc += 8000;
    if (isH264) sc += prefer1440p ? 1500 : 8000;
    else if (isVp9) sc += 2000;
    if (!f.acodec || f.acodec === 'none') sc += 500; // prefer clean DASH video-only
    sc += Math.min(500, (Number(f.tbr || 0) / 50));
    return sc;
  };
  videoCandidates.sort((a, b) => scoreVideo(b) - scoreVideo(a));
  const videoFmt = videoCandidates[0] || null;

  // 2. Audio format: strictly reject `dubbed-auto` tracks!
  const audioAll = formats.filter((f) => {
    const ac = String(f.acodec || '').toLowerCase();
    const vc = String(f.vcodec || '').toLowerCase();
    return ac && ac !== 'none' && (!vc || vc === 'none');
  });
  const nonDubbed = audioAll.filter((f) => !isDubbed(f));
  const pool = nonDubbed.length > 0 ? nonDubbed : audioAll;
  const wantLang = String(audioLang || 'original').toLowerCase();
  const vodLang = String(info.language || '').toLowerCase();

  const scoreAudio = (f) => {
    const lang = String(f.language || '').toLowerCase();
    const ext = String(f.ext || '').toLowerCase();
    const ac = String(f.acodec || '').toLowerCase();
    const id = String(f.format_id || '');
    let sc = 0;
    if (!isDubbed(f)) sc += 50000;
    if (wantLang === 'original') {
      if (isOriginalMarker(f)) sc += 20000;
      if (vodLang && lang && lang.startsWith(vodLang.split('-')[0])) sc += 8000;
      if (!lang) sc += 4000; // single-audio videos have empty language = original
    } else {
      if (lang === wantLang || lang.startsWith(`${wantLang}-`)) sc += 25000;
      if (isOriginalMarker(f)) sc += 6000;
    }
    if (ext === 'm4a' || ac.startsWith('mp4a')) sc += 2000; // clean MP4 mux compatibility (140-*)
    else if (ac.includes('opus')) sc += 1500;
    if (id.startsWith('140')) sc += 600;
    sc += Math.min(500, Number(f.abr || f.tbr || 0));
    return sc;
  };
  pool.sort((a, b) => scoreAudio(b) - scoreAudio(a));
  const audioFmt = pool[0] || null;

  return {
    videoFmt,
    audioFmt,
    audioIsOriginal: audioFmt ? !isDubbed(audioFmt) : false,
    audioLangDetected: audioFmt ? (audioFmt.language || info.language || 'original') : 'unknown',
    rejectedDubbedCount: audioAll.length - nonDubbed.length,
  };
}

/**
 * Fast <2s, <50 MB RAM RMS Speech-Valley & Scream-Beat Analyzer (Roadmap 1.3).
 * Streams raw mono 8 kHz f32le PCM directly from FFmpeg pipe:1 (1.9 MB for 60s!).
 */
async function analyzeBeatsFast(bins, opts) {
  const tStart = Date.now();
  const abs = path.isAbsolute(opts.mediaPath) ? opts.mediaPath : path.resolve(WORKSPACE, opts.mediaPath);
  if (!fs.existsSync(abs)) throw new Error(`Media file not found: ${abs}`);

  const startSec = Math.max(0, Number(opts.startSec ?? 0));
  const endSec = opts.endSec !== undefined && opts.endSec !== null ? Number(opts.endSec) : null;
  const windowMs = Math.max(10, Math.min(100, Number(opts.windowMs ?? 25)));
  const minValleyMs = Math.max(20, Math.min(500, Number(opts.minValleyMs ?? 40)));
  const sr = 8000;
  const hopMs = 10;
  const winSamples = Math.max(16, Math.round((sr * windowMs) / 1000));
  const hopSamples = Math.max(8, Math.round((sr * hopMs) / 1000));

  const ffArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (startSec > 0.005) ffArgs.push('-ss', startSec.toFixed(4));
  ffArgs.push('-i', abs);
  if (endSec !== null && endSec > startSec + 0.05) ffArgs.push('-t', (endSec - startSec).toFixed(4));
  ffArgs.push('-vn', '-ac', '1', '-ar', String(sr), '-f', 'f32le', 'pipe:1');

  const pcmBuf = await new Promise((resolve, reject) => {
    const child = spawn(bins.ffmpeg, ffArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let errText = '';
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { if (errText.length < 2048) errText += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`FFmpeg beat decode failed (${code}): ${errText.trim()}`));
    });
  });

  const sampleCount = Math.floor(pcmBuf.byteLength / 4);
  const samples = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, sampleCount);
  const analyzedDurSec = sampleCount / sr;

  // Prefix sum of squares -> O(N) sliding window RMS in <5ms!
  const prefixSq = new Float64Array(sampleCount + 1);
  for (let i = 0; i < sampleCount; i++) {
    const s = samples[i];
    prefixSq[i + 1] = prefixSq[i] + s * s;
  }

  const frames = [];
  const dbValues = [];
  for (let pos = 0; pos + winSamples <= sampleCount; pos += hopSamples) {
    const meanSq = (prefixSq[pos + winSamples] - prefixSq[pos]) / winSamples;
    const rms = Math.sqrt(Math.max(1e-12, meanSq));
    const db = Math.max(-72, 20 * Math.log10(rms));
    const tCenter = startSec + (pos + winSamples * 0.5) / sr;
    frames.push({ t: tCenter, db });
    dbValues.push(db);
  }

  if (frames.length === 0) {
    return { mediaPath: abs, analyzedDurationSec: analyzedDurSec, valleys: [], screamPeaks: [], speechSegments: [], elapsedMs: Date.now() - tStart };
  }

  const sortedDb = [...dbValues].sort((a, b) => a - b);
  const pct = (q) => sortedDb[Math.min(sortedDb.length - 1, Math.max(0, Math.floor(sortedDb.length * q)))];
  const floorDb = pct(0.15);
  const medianDb = pct(0.50);
  const speechDb = pct(0.85);
  const dynamicRange = Math.max(4, speechDb - floorDb);
  const valleyThreshDb =
    opts.valleyThresholdDb !== undefined
      ? Number(opts.valleyThresholdDb)
      : Math.min(-18, floorDb + Math.min(8.5, dynamicRange * 0.34));
  const screamProm = Number(opts.screamProminenceDb ?? 4.8);
  const screamThreshDb = Math.max(speechDb + screamProm, pct(0.95));

  // 1. Contiguous clean cut valleys (>= minValleyMs below valleyThreshDb)
  const valleys = [];
  let vStartIdx = -1;
  for (let i = 0; i <= frames.length; i++) {
    const below = i < frames.length && frames[i].db <= valleyThreshDb;
    if (below && vStartIdx === -1) {
      vStartIdx = i;
    } else if (!below && vStartIdx !== -1) {
      const vEndIdx = i - 1;
      const sT = frames[vStartIdx].t - hopMs / 2000;
      const eT = frames[vEndIdx].t + hopMs / 2000;
      const durMs = Math.round((eT - sT) * 1000);
      if (durMs >= minValleyMs) {
        let minDb = 0;
        let minT = (sT + eT) * 0.5;
        for (let k = vStartIdx; k <= vEndIdx; k++) {
          if (frames[k].db < minDb) {
            minDb = frames[k].db;
            minT = frames[k].t;
          }
        }
        valleys.push({
          startSec: Math.round(sT * 1000) / 1000,
          endSec: Math.round(eT * 1000) / 1000,
          midSec: Math.round(minT * 1000) / 1000,
          durationMs: durMs,
          minRmsDb: Math.round(minDb * 10) / 10,
          depthDb: Math.round((speechDb - minDb) * 10) / 10,
          quality: durMs >= 90 && speechDb - minDb >= 10 ? 'clean' : 'tight',
        });
      }
      vStartIdx = -1;
    }
  }

  // Also capture ultra-tight local speech dips (>= 25ms) between loud words if dense speech
  if (valleys.length < 4 && frames.length > 10) {
    for (let i = 3; i < frames.length - 3; i++) {
      const cur = frames[i].db;
      const leftMax = Math.max(frames[i - 3].db, frames[i - 2].db, frames[i - 1].db);
      const rightMax = Math.max(frames[i + 1].db, frames[i + 2].db, frames[i + 3].db);
      const dip = Math.min(leftMax, rightMax) - cur;
      if (dip >= 6.5 && !valleys.some((v) => Math.abs(v.midSec - frames[i].t) < 0.08)) {
        valleys.push({
          startSec: Math.round((frames[i].t - 0.02) * 1000) / 1000,
          endSec: Math.round((frames[i].t + 0.02) * 1000) / 1000,
          midSec: Math.round(frames[i].t * 1000) / 1000,
          durationMs: 40,
          minRmsDb: Math.round(cur * 10) / 10,
          depthDb: Math.round(dip * 10) / 10,
          quality: 'micro-dip',
        });
      }
    }
    valleys.sort((a, b) => a.midSec - b.midSec);
  }

  // 2. Scream / Loudness Peaks (separated by >= 0.75s)
  const rawPeaks = [];
  for (let i = 1; i < frames.length - 1; i++) {
    if (frames[i].db >= screamThreshDb && frames[i].db >= frames[i - 1].db && frames[i].db >= frames[i + 1].db) {
      rawPeaks.push(frames[i]);
    }
  }
  rawPeaks.sort((a, b) => b.db - a.db);
  const screamPeaks = [];
  for (const pk of rawPeaks) {
    if (screamPeaks.some((p) => Math.abs(p.peakSec - pk.t) < 0.75)) continue;
    const prom = pk.db - medianDb;
    screamPeaks.push({
      peakSec: Math.round(pk.t * 1000) / 1000,
      peakRmsDb: Math.round(pk.db * 10) / 10,
      prominenceDb: Math.round(prom * 10) / 10,
      suggestedFx: prom >= 10 ? 'red-rage+impact-burst-shake' : 'punch-zoom+impact-burst-shake',
    });
    if (screamPeaks.length >= 12) break;
  }
  screamPeaks.sort((a, b) => a.peakSec - b.peakSec);

  // 3. Contiguous speech bursts
  const speechSegments = [];
  let spStart = null;
  for (let i = 0; i < frames.length; i++) {
    const speaking = frames[i].db > valleyThreshDb;
    if (speaking && spStart === null) spStart = frames[i].t;
    if ((!speaking || i === frames.length - 1) && spStart !== null) {
      const spEnd = frames[i].t;
      if (spEnd - spStart >= 0.12) {
        speechSegments.push({ startSec: Math.round(spStart * 1000) / 1000, endSec: Math.round(spEnd * 1000) / 1000 });
      }
      spStart = null;
    }
  }

  // 4. Optional word-window alignment from YouTube json3 or local json3Path (snapping cuts to nearest valley!)
  let wordWindows = null;
  let subtitleSource = null;
  const snapToValley = (t) => {
    let best = null;
    let bestDist = 0.16;
    for (const v of valleys) {
      const d = Math.abs(v.midSec - t);
      if (d < bestDist) {
        bestDist = d;
        best = v.midSec;
      }
    }
    return best;
  };

  if (opts.json3Path && fs.existsSync(resolveProjectPath(opts.json3Path))) {
    const j3 = JSON.parse(await fsp.readFile(resolveProjectPath(opts.json3Path), 'utf8'));
    const vodOffset = Number(opts.clipStartVodSec ?? 0);
    const words = parseJson3Words(j3, vodOffset + startSec, vodOffset + startSec + analyzedDurSec);
    wordWindows = words.map((w) => ({
      ...w,
      startSec: Math.round((w.startSec + startSec) * 1000) / 1000,
      endSec: Math.round((w.endSec + startSec) * 1000) / 1000,
      snappedCutAfterSec: snapToValley(w.endSec + startSec),
    }));
    subtitleSource = 'local-json3';
  } else if (opts.youtubeUrl && bins.ytDlp) {
    const tmpSub = path.join(os.tmpdir(), `vektor_beats_sub_${Date.now()}`);
    await fsp.mkdir(tmpSub, { recursive: true });
    try {
      for (const subLang of ['id', 'en']) {
        try {
          await execFileAsync(
            bins.ytDlp,
            ['--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', subLang, '--sub-format', 'json3', '--no-warnings', '-o', path.join(tmpSub, 'sub'), opts.youtubeUrl],
            { windowsHide: true, timeout: 45_000 }
          );
          if ((await fsp.readdir(tmpSub)).some((f) => f.endsWith('.json3'))) break;
        } catch { /* try next */ }
      }
      const files = (await fsp.readdir(tmpSub)).filter((f) => f.endsWith('.json3'));
      const chosen = files.find((f) => f.includes('.id')) || files[0];
      if (chosen) {
        const j3 = JSON.parse(await fsp.readFile(path.join(tmpSub, chosen), 'utf8'));
        const vodOffset = Number(opts.clipStartVodSec ?? 0);
        const words = parseJson3Words(j3, vodOffset + startSec, vodOffset + startSec + analyzedDurSec);
        wordWindows = words.map((w) => ({
          ...w,
          startSec: Math.round((w.startSec + startSec) * 1000) / 1000,
          endSec: Math.round((w.endSec + startSec) * 1000) / 1000,
          snappedCutAfterSec: snapToValley(w.endSec + startSec),
        }));
        subtitleSource = `youtube-json3 (${chosen})`;
      }
    } catch { /* optional */ }
    finally {
      await fsp.rm(tmpSub, { recursive: true, force: true }).catch(() => {});
    }
  } else if (opts.useWhisperTiny && bins.whisperPython && bins.transcribeScript) {
    try {
      const { stdout } = await execFileAsync(
        bins.whisperPython,
        [bins.transcribeScript, abs, '--model', 'tiny', '--language', 'id', '--max-words', '3'],
        { windowsHide: true, timeout: 45_000, maxBuffer: 8 * 1024 * 1024 }
      );
      const res = JSON.parse(stdout);
      const flatWords = (res.cues || []).flatMap((c) => c.words || []);
      wordWindows = flatWords.map((w) => ({ ...w, snappedCutAfterSec: snapToValley(w.endSec) }));
      subtitleSource = 'faster-whisper-tiny';
    } catch { /* optional timeout fallback */ }
  }

  return {
    mediaPath: abs,
    windowMs,
    analyzedRangeSec: [startSec, Math.round((startSec + analyzedDurSec) * 1000) / 1000],
    audioProfileDb: {
      ambientFloorDb: Math.round(floorDb * 10) / 10,
      medianDb: Math.round(medianDb * 10) / 10,
      speechRefDb: Math.round(speechDb * 10) / 10,
      valleyThresholdDb: Math.round(valleyThreshDb * 10) / 10,
      screamThresholdDb: Math.round(screamThreshDb * 10) / 10,
    },
    valleyCount: valleys.length,
    valleys: valleys.slice(0, 80),
    screamPeaks,
    speechSegmentCount: speechSegments.length,
    speechSegments: speechSegments.slice(0, 60),
    subtitleSource,
    wordWindows: wordWindows ? wordWindows.slice(0, 200) : undefined,
    elapsedMs: Date.now() - tStart,
    memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  };
}

/**
 * Computes exact crop + scale + position + viewportMask so a source sub-rect `(rx, ry, rw, rh)`
 * covers a 9:16 split-screen panel `(px, py, pw, ph)` with ZERO intermediate FFmpeg pre-crop encodes!
 */
function computeSplitPanelTransform(srcW, srcH, outW, outH, srcRect, panelRect, extraZoom = 1.0) {
  const rx = Math.max(0, Math.min(0.92, srcRect.x));
  const ry = Math.max(0, Math.min(0.92, srcRect.y));
  const rw = Math.max(0.06, Math.min(1 - rx, srcRect.w));
  const rh = Math.max(0.06, Math.min(1 - ry, srcRect.h));

  const cropLeft = Math.round(rx * 10000) / 10000;
  const cropRight = Math.round(Math.max(0, 1 - rx - rw) * 10000) / 10000;
  const cropTop = Math.round(ry * 10000) / 10000;
  const cropBottom = Math.round(Math.max(0, 1 - ry - rh) * 10000) / 10000;

  const cw = Math.max(16, srcW * rw);
  const ch = Math.max(16, srcH * rh);
  const baseFit = Math.min(outW / cw, outH / ch);
  const fitW = cw * baseFit;
  const fitH = ch * baseFit;
  const panelW = outW * panelRect.w;
  const panelH = outH * panelRect.h;
  const coverScale = Math.max(panelW / fitW, panelH / fitH) * Math.max(1.0, extraZoom);

  const tx = (panelRect.x + panelRect.w * 0.5 - 0.5) * 2;
  const ty = (panelRect.y + panelRect.h * 0.5 - 0.5) * 2;

  return {
    ...defaultTransform(),
    x: Math.round(tx * 10000) / 10000,
    y: Math.round(ty * 10000) / 10000,
    scale: Math.round(coverScale * 10000) / 10000,
    cropTop,
    cropBottom,
    cropLeft,
    cropRight,
    viewportMask: {
      x: Math.round(panelRect.x * 10000) / 10000,
      y: Math.round(panelRect.y * 10000) / 10000,
      w: Math.round(panelRect.w * 10000) / 10000,
      h: Math.round(panelRect.h * 10000) / 10000,
    },
  };
}

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

function evalClipKeyframeMcp(clip, prop, localTimeSec) {
  const kfs = clip.keyframes && clip.keyframes[prop];
  const baseVal = clip.transform && clip.transform[prop] !== undefined ? Number(clip.transform[prop]) : (prop === 'scale' || prop === 'opacity' ? 1 : 0);
  if (!Array.isArray(kfs) || kfs.length === 0) return baseVal;
  const arr = [...kfs].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (arr.length === 1 || localTimeSec <= arr[0].timeOffsetSec) return arr[0].value;
  if (localTimeSec >= arr[arr.length - 1].timeOffsetSec) return arr[arr.length - 1].value;
  let lo = 0;
  let hi = arr.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (localTimeSec < arr[mid].timeOffsetSec) hi = mid - 1;
    else if (localTimeSec > arr[mid + 1].timeOffsetSec) lo = mid + 1;
    else { lo = mid; break; }
  }
  const a = arr[lo];
  const b = arr[lo + 1];
  const span = Math.max(1e-5, b.timeOffsetSec - a.timeOffsetSec);
  let t = (localTimeSec - a.timeOffsetSec) / span;
  if (b.easing === 'easeInOut') t = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  else if (b.easing === 'easeOut') t = 1 - Math.pow(1 - t, 3);
  else if (b.easing === 'easeOutBack') t = 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);
  return a.value + (b.value - a.value) * t;
}

/**
 * Shared coordinate mapper matching src/lib/motionTrackCoords.ts, WebGLCompositor.ts, and pipeline.rs:
 * source-frame (u, v) in [0..1] -> sequence canvas (0..1) -> target clip ClipTransform (-1..1).
 */
function mapTrackSamplesToClipKeyframes(samples, opts) {
  const {
    sourceClip,
    targetClip,
    srcWidth,
    srcHeight,
    canvasWidth,
    canvasHeight,
    overlapStartSec,
    offset = [0, 0],
    trackScale = false,
    clampToSafeZone = true,
  } = opts;

  const speed = clampNum(Number(sourceClip.speed || 1), 0.25, 4.0);
  const sw = Math.max(1, Number(srcWidth || canvasWidth || 1920));
  const sh = Math.max(1, Number(srcHeight || canvasHeight || 1080));
  const ow = Math.max(1, Number(canvasWidth || 1920));
  const oh = Math.max(1, Number(canvasHeight || 1080));
  const safe = oh > ow
    ? { minU: 0.08, maxU: 0.82, minV: 0.12, maxV: 0.78 }
    : { minU: 0.06, maxU: 0.94, minV: 0.06, maxV: 0.94 };

  let anchorU = 0.5;
  let anchorV = 0.5;
  if (targetClip.kind === 'text' && targetClip.text) {
    anchorU = clampNum(Number(targetClip.text.x ?? 0.5), 0, 1);
    anchorV = clampNum(Number(targetClip.text.y ?? 0.5), 0, 1);
  } else if (targetClip.kind === 'graphic' && targetClip.graphic?.template === 'pill-badge' && targetClip.graphic.pill) {
    anchorU = clampNum(Number(targetClip.graphic.pill.xPosition ?? 0.5), 0, 1);
    anchorV = clampNum(Number(targetClip.graphic.pill.yPosition ?? 0.3833), 0, 1);
  }

  const baseTargetScale = clampNum(Number(targetClip.transform?.scale ?? 1), 0.05, 4.0);
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const keyframesX = [];
  const keyframesY = [];
  const keyframesScale = [];
  let lastT = -1;

  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const timelineSec = overlapStartSec + s.t / speed;
    const timeOffsetSec = round4(clampNum(timelineSec - targetClip.startSec, 0, Math.max(0, targetClip.durationSec)));
    if (lastT >= 0 && Math.abs(timeOffsetSec - lastT) < 0.001) continue;
    lastT = timeOffsetSec;

    const srcLocalT = clampNum(timelineSec - sourceClip.startSec, 0, Math.max(0, sourceClip.durationSec));
    const tr = sourceClip.transform || defaultTransform();
    const cl = clampNum(Number(tr.cropLeft || 0), 0, 0.94);
    const cr = clampNum(Number(tr.cropRight || 0), 0, Math.max(0, 0.95 - cl));
    const ct = clampNum(Number(tr.cropTop || 0), 0, 0.94);
    const cb = clampNum(Number(tr.cropBottom || 0), 0, Math.max(0, 0.95 - ct));
    const visW = Math.max(0.05, 1 - cl - cr);
    const visH = Math.max(0.05, 1 - ct - cb);
    const cw = sw * visW;
    const ch = sh * visH;
    const srcScale = clampNum(evalClipKeyframeMcp(sourceClip, 'scale', srcLocalT), 0.05, 8.0);
    const srcX = evalClipKeyframeMcp(sourceClip, 'x', srcLocalT);
    const srcY = evalClipKeyframeMcp(sourceClip, 'y', srcLocalT);
    const srcRot = evalClipKeyframeMcp(sourceClip, 'rotation', srcLocalT);

    const fitRatio = Math.min(ow / cw, oh / ch);
    const scaledW = cw * fitRatio * srcScale;
    const scaledH = ch * fitRatio * srcScale;
    let rx = ((s.x - cl) / visW - 0.5) * scaledW;
    let ry = ((s.y - ct) / visH - 0.5) * scaledH;
    if (Math.abs(srcRot) > 1e-4) {
      const rad = (srcRot * Math.PI) / 180;
      const c = Math.cos(rad);
      const sn = Math.sin(rad);
      const nx = rx * c - ry * sn;
      const ny = rx * sn + ry * c;
      rx = nx;
      ry = ny;
    }

    const cx = ow * (0.5 + srcX * 0.5);
    const cy = oh * (0.5 + srcY * 0.5);
    let canvasU = (cx + rx) / ow + (Number(offset[0]) || 0) * 0.5;
    let canvasV = (cy + ry) / oh + (Number(offset[1]) || 0) * 0.5;
    if (clampToSafeZone) {
      canvasU = clampNum(canvasU, safe.minU, safe.maxU);
      canvasV = clampNum(canvasV, safe.minV, safe.maxV);
    } else {
      canvasU = clampNum(canvasU, -0.5, 1.5);
      canvasV = clampNum(canvasV, -0.5, 1.5);
    }

    keyframesX.push({ id: uid('mt'), timeOffsetSec, value: round4((canvasU - anchorU) * 2), easing: 'linear' });
    keyframesY.push({ id: uid('mt'), timeOffsetSec, value: round4((canvasV - anchorV) * 2), easing: 'linear' });
    if (trackScale && Number.isFinite(Number(s.scale))) {
      keyframesScale.push({
        id: uid('mt'),
        timeOffsetSec,
        value: round4(clampNum(baseTargetScale * Number(s.scale), 0.05, 4.0)),
        easing: 'linear',
      });
    }
  }

  return { keyframesX, keyframesY, keyframesScale };
}

async function readProject(projectPath) {
  const abs = resolveProjectPath(projectPath);
  const raw = await fsp.readFile(abs, 'utf8');
  return { abs, proj: JSON.parse(raw) };
}

async function writeProjectAtomic(abs, proj) {
  const tmp = `${abs}.tmp_${process.pid}`;
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(tmp, JSON.stringify(proj, null, 2), 'utf8');
  await fsp.rename(tmp, abs);
}

function applyMagneticV1(clips) {
  const v1 = clips.filter((c) => c.trackId === 'v1').sort((a, b) => a.startSec - b.startSec);
  const deltas = new Map();
  let cur = 0;
  for (const c of v1) {
    const d = cur - c.startSec;
    if (Math.abs(d) > 1e-5) deltas.set(c.id, d);
    cur += c.durationSec;
  }
  return clips.map((c) => {
    if (deltas.has(c.id)) return { ...c, startSec: Math.max(0, c.startSec + deltas.get(c.id)) };
    if (c.linkedToClipId && deltas.has(c.linkedToClipId)) {
      return { ...c, startSec: Math.max(0, c.startSec + deltas.get(c.linkedToClipId)) };
    }
    return c;
  });
}

function requireFiniteNumber(val, fieldName, fallback = undefined) {
  if (val === undefined || val === null || val === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Validation error: missing required numeric field "${fieldName}"`);
  }
  const n = Number(val);
  if (!Number.isFinite(n)) {
    throw new Error(`Validation error: "${fieldName}" must be a finite number (got ${JSON.stringify(val)})`);
  }
  return n;
}

function parseKeyframeItem(k, ctxLabel) {
  if (!k || typeof k !== 'object') {
    throw new Error(`Validation error: ${ctxLabel} must be an object`);
  }
  const rawTime = k.timeOffsetSec !== undefined ? k.timeOffsetSec : k.timeSec;
  if (rawTime === undefined || rawTime === null) {
    throw new Error(`Validation error: ${ctxLabel} missing required "timeOffsetSec" (or "timeSec")`);
  }
  const timeOffsetSec = requireFiniteNumber(rawTime, `${ctxLabel}.timeOffsetSec`);
  if (timeOffsetSec < 0) {
    throw new Error(`Validation error: ${ctxLabel}.timeOffsetSec must be >= 0 (got ${timeOffsetSec})`);
  }
  const value = requireFiniteNumber(k.value, `${ctxLabel}.value`);
  const easing = VALID_EASINGS.has(k.easing) ? k.easing : 'easeInOut';
  const out = { id: k.id || uid('kf'), timeOffsetSec, value, easing };
  if (Array.isArray(k.bezier) && k.bezier.length === 4 && k.bezier.every((v) => Number.isFinite(Number(v)))) {
    out.bezier = k.bezier.map(Number);
  }
  return out;
}

function normalizeEffectConfig(rawFx, ctxLabel, warnings) {
  if (!rawFx || typeof rawFx !== 'object') {
    throw new Error(`Validation error: ${ctxLabel} requires an effect object`);
  }
  const type = String(rawFx.type || rawFx.kind || '').trim();
  if (!VALID_EFFECT_TYPES.has(type)) {
    throw new Error(
      `Validation error: ${ctxLabel} unknown effect type "${type}". Valid types: ${[...VALID_EFFECT_TYPES].join(', ')}`
    );
  }
  const intensity = requireFiniteNumber(rawFx.intensity, `${ctxLabel}.intensity`, 0.35);
  const punchScale = requireFiniteNumber(rawFx.punchScale, `${ctxLabel}.punchScale`, 1.06);
  const easing = VALID_EASINGS.has(rawFx.easing) ? rawFx.easing : 'easeOutBack';
  if (rawFx.easing && !VALID_EASINGS.has(rawFx.easing)) {
    warnings.push(`${ctxLabel}: unknown easing "${rawFx.easing}", defaulting to "easeOutBack".`);
  }
  return {
    type,
    intensity: Math.max(0, Math.min(1, intensity)),
    punchScale: Math.max(1, Math.min(2, punchScale)),
    easing,
    targetTrackId: rawFx.targetTrackId ?? null,
    scope: rawFx.scope === 'master' ? 'master' : 'v1',
  };
}

async function loadTimingsFile(timingsJsonPath, defaultFps = 30) {
  const abs = resolveProjectPath(timingsJsonPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`timingsJsonPath not found: ${abs}`);
  }
  const parsed = JSON.parse(await fsp.readFile(abs, 'utf8'));
  const fps = Number(parsed.fps || defaultFps || 30);

  const normalizeWord = (w, offsetSec = 0, sceneIndex = null) => {
    if (!w || typeof w !== 'object') return null;
    const text = String(w.word ?? w.text ?? '').trim();
    const rawS =
      w.startSec ??
      w.start_sec ??
      w.start ??
      w.tStart ??
      (w.startFrame !== undefined ? Number(w.startFrame) / fps : NaN);
    const rawE =
      w.endSec ??
      w.end_sec ??
      w.end ??
      w.tEnd ??
      (w.endFrame !== undefined ? Number(w.endFrame) / fps : NaN);
    const s = Number(rawS);
    if (!text || !Number.isFinite(s)) return null;
    const e = Number.isFinite(Number(rawE)) ? Number(rawE) : s + 0.05;
    const startSec = Math.round((s + offsetSec) * 10000) / 10000;
    const endSec = Math.round((e + offsetSec) * 10000) / 10000;
    return sceneIndex !== null ? { word: text, startSec, endSec, sceneIndex } : { word: text, startSec, endSec };
  };

  // Extract normalized words list from any common schema (flat words[], nested scenes[].words, cues[], segments[])
  let words = [];
  if (Array.isArray(parsed)) {
    words = parsed.map((w) => normalizeWord(w, 0)).filter(Boolean);
  } else if (Array.isArray(parsed.words) && parsed.words.length > 0) {
    words = parsed.words.map((w) => normalizeWord(w, 0)).filter(Boolean);
  } else if (Array.isArray(parsed.scenes)) {
    let cursorSec = 0;
    parsed.scenes.forEach((sc, idx) => {
      if (!sc || typeof sc !== 'object') return;
      const explicitFrame = sc.startFrame ?? sc.start_frame ?? sc.frame;
      const explicitSec = sc.startSec ?? sc.start_sec ?? sc.start ?? sc.timeSec ?? sc.t;
      const scStartSec = Number.isFinite(Number(explicitSec))
        ? Number(explicitSec)
        : Number.isFinite(Number(explicitFrame))
          ? Number(explicitFrame) / fps
          : cursorSec;
      const explicitDurSec =
        sc.durationSec ??
        sc.duration_sec ??
        sc.duration ??
        (sc.durationFrames !== undefined ? Number(sc.durationFrames) / fps : NaN);
      const scDurSec = Number.isFinite(Number(explicitDurSec)) ? Number(explicitDurSec) : NaN;

      if (Array.isArray(sc.words) && sc.words.length > 0) {
        // Default: scene-relative word timestamps (scene.startSec + word.startSec).
        // Auto-detect already-absolute word timestamps if wordsAreAbsolute is set or max end exceeds scene duration.
        let isAbsolute = Boolean(parsed.wordsAreAbsolute || sc.wordsAreAbsolute);
        if (!isAbsolute && scStartSec > 0 && Number.isFinite(scDurSec) && scDurSec > 0) {
          const parsedRaw = sc.words.map((w) => normalizeWord(w, 0)).filter(Boolean);
          if (parsedRaw.length > 0) {
            const minStart = Math.min(...parsedRaw.map((w) => w.startSec));
            const maxEnd = Math.max(...parsedRaw.map((w) => w.endSec));
            if (minStart >= scStartSec - 0.05 && maxEnd > scDurSec + 0.25) {
              isAbsolute = true;
            }
          }
        }
        const offset = isAbsolute ? 0 : scStartSec;
        for (const w of sc.words) {
          const nw = normalizeWord(w, offset, idx);
          if (nw) words.push(nw);
        }
      }
      if (Number.isFinite(scDurSec) && scDurSec > 0) {
        cursorSec = scStartSec + scDurSec;
      }
    });
  } else if (Array.isArray(parsed.cues)) {
    for (const c of parsed.cues) {
      if (Array.isArray(c.words)) {
        for (const w of c.words) {
          const nw = normalizeWord(w, 0);
          if (nw) words.push(nw);
        }
      }
    }
  } else if (Array.isArray(parsed.segments)) {
    for (const s of parsed.segments) {
      if (Array.isArray(s.words)) {
        for (const w of s.words) {
          const nw = normalizeWord(w, 0);
          if (nw) words.push(nw);
        }
      }
    }
  }
  words.sort((a, b) => a.startSec - b.startSec);

  // Extract scene boundaries (startFrame / startSec / cumulative durationSec)
  const rawScenes = Array.isArray(parsed.scenes)
    ? parsed.scenes
    : Array.isArray(parsed.cuts)
      ? parsed.cuts
      : [];
  let sceneCursorSec = 0;
  const scenes = rawScenes
    .map((sc, idx) => {
      if (typeof sc === 'number') {
        return {
          sceneIndex: idx,
          label: `scene_${idx}`,
          expectedFrame: Math.round(sc * fps),
          expectedSec: sc,
        };
      }
      const explicitFrame = sc.startFrame ?? sc.start_frame ?? sc.frame;
      const explicitSec = sc.startSec ?? sc.start_sec ?? sc.start ?? sc.timeSec ?? sc.t;
      const explicitDurSec =
        sc.durationSec ??
        sc.duration_sec ??
        sc.duration ??
        (sc.durationFrames !== undefined ? Number(sc.durationFrames) / fps : NaN);
      const expectedFrame = Number.isFinite(Number(explicitFrame))
        ? Math.round(Number(explicitFrame))
        : Number.isFinite(Number(explicitSec))
          ? Math.round(Number(explicitSec) * fps)
          : Number.isFinite(Number(explicitDurSec))
            ? Math.round(sceneCursorSec * fps)
            : null;
      if (expectedFrame === null) return null;
      const expectedSec = Math.round((expectedFrame / fps) * 10000) / 10000;
      if (Number.isFinite(Number(explicitDurSec)) && Number(explicitDurSec) > 0) {
        sceneCursorSec = expectedSec + Number(explicitDurSec);
      }
      return {
        sceneIndex: idx,
        label: String(sc.label || sc.name || sc.id || `scene_${idx}`),
        expectedFrame,
        expectedSec,
      };
    })
    .filter(Boolean);

  return { abs, fps, words, scenes };
}

function resolveWordTimestamp(timings, onWord, occurrence = 0, afterSec = 0) {
  if (!timings || !Array.isArray(timings.words)) {
    throw new Error(`onWord "${onWord}" requested, but timingsJsonPath was not provided`);
  }
  const needle = String(onWord || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (!needle) throw new Error('Validation error: onWord must be a non-empty string');
  const matches = timings.words.filter((w) => {
    const clean = w.word.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    return clean === needle && w.startSec >= afterSec - 1e-4;
  });
  const pick = matches[Math.max(0, Number(occurrence || 0))];
  if (!pick) {
    throw new Error(`Word "${onWord}" (occurrence=${occurrence}) not found in ${timings.abs}`);
  }
  return pick;
}

function normalizeClipObject(raw, mediaList, warnings, timings = null, seqFps = 30) {
  const kind = raw.kind || 'video';
  let mediaId = raw.mediaId ?? null;
  let resolvedAsset = mediaId ? mediaList.find((m) => m.id === mediaId) : null;

  if (!resolvedAsset && raw.mediaPath) {
    const absM = path.isAbsolute(raw.mediaPath) ? raw.mediaPath : path.resolve(WORKSPACE, raw.mediaPath);
    resolvedAsset = mediaList.find((m) => m.path.toLowerCase() === absM.toLowerCase());
    if (resolvedAsset) mediaId = resolvedAsset.id;
  }
  if (!resolvedAsset && raw.mediaName) {
    const nm = String(raw.mediaName).toLowerCase();
    resolvedAsset = mediaList.find((m) => m.name.toLowerCase() === nm || path.basename(m.path).toLowerCase() === nm);
    if (resolvedAsset) mediaId = resolvedAsset.id;
  }

  const clipLabel = raw.id || raw.name || kind;
  if (['video', 'audio', 'image'].includes(kind) && !resolvedAsset) {
    throw new Error(`Clip "${clipLabel}" references missing media (${raw.mediaId || raw.mediaName || raw.mediaPath})`);
  }

  let rawStartSec = raw.startSec;
  if (raw.onWord) {
    const matched = resolveWordTimestamp(timings, raw.onWord, raw.wordOccurrence ?? 0, Number(raw.wordMatchAfterSec ?? 0));
    const offset = requireFiniteNumber(raw.offsetSec, `clip "${clipLabel}".offsetSec`, 0);
    const snapped = Math.round(Math.max(0, matched.startSec + offset) * seqFps) / seqFps;
    rawStartSec = snapped;
  }

  const startSec = Math.max(0, requireFiniteNumber(rawStartSec, `clip "${clipLabel}".startSec`, 0));
  const speed = Math.max(0.25, Math.min(4.0, requireFiniteNumber(raw.speed, `clip "${clipLabel}".speed`, 1)));
  const sourceInSec = Math.max(0, requireFiniteNumber(raw.sourceInSec, `clip "${clipLabel}".sourceInSec`, 0));
  const isImage = kind === 'image' || resolvedAsset?.mediaType === 'image';
  const sourceDurationSec = isImage
    ? INFINITE_IMAGE_DURATION_SEC
    : resolvedAsset
      ? Math.max(0.05, resolvedAsset.durationSec)
      : requireFiniteNumber(raw.sourceDurationSec, `clip "${clipLabel}".sourceDurationSec`, 600);
  const durationSec = Math.max(
    1 / Math.max(1, seqFps),
    requireFiniteNumber(
      raw.durationSec,
      `clip "${clipLabel}".durationSec`,
      isImage ? 5.0 : resolvedAsset ? resolvedAsset.durationSec : kind === 'effect' ? 0.25 : 3.0
    )
  );

  if (resolvedAsset && !isImage && ['video', 'audio'].includes(kind) && sourceInSec + durationSec * speed > resolvedAsset.durationSec + 0.15) {
    warnings.push(`Clip "${clipLabel}" exceeds source media duration (${(sourceInSec + durationSec * speed).toFixed(2)}s > ${resolvedAsset.durationSec.toFixed(2)}s).`);
  }

  const tr = { ...defaultTransform(), ...(raw.transform || {}) };
  if (tr.shakeMode && !VALID_SHAKE_MODES.has(tr.shakeMode)) {
    warnings.push(`Clip "${clipLabel}" unknown shakeMode "${tr.shakeMode}", defaulting to "smooth".`);
    tr.shakeMode = 'smooth';
  }
  const color = { ...defaultColorGrade(), ...(raw.color || {}) };
  if (color.lutId && !VALID_LUTS.has(color.lutId)) {
    warnings.push(`Clip "${clipLabel}" unknown lutId "${color.lutId}", defaulting to "none".`);
    color.lutId = 'none';
  }

  const keyframes = {};
  for (const [prop, list] of Object.entries(raw.keyframes || {})) {
    if (!Array.isArray(list) || list.length === 0) continue;
    keyframes[prop] = list
      .map((k, ki) => parseKeyframeItem(k, `clip "${clipLabel}".keyframes.${prop}[${ki}]`))
      .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  }

  const validateTrans = (t) => {
    if (!t || !t.kind) return null;
    if (!VALID_TRANSITIONS.has(t.kind)) {
      warnings.push(`Clip "${clipLabel}" unknown transition "${t.kind}", ignored.`);
      return null;
    }
    return { kind: t.kind, durationSec: Math.max(0.05, requireFiniteNumber(t.durationSec, `clip "${clipLabel}".transition.durationSec`, 0.35)) };
  };

  const effect =
    kind === 'effect' || raw.effect
      ? normalizeEffectConfig(raw.effect, `clip "${clipLabel}".effect`, warnings)
      : null;

  const effects = Array.isArray(raw.effects)
    ? raw.effects.map((ef, ei) => {
        const effCfg = normalizeEffectConfig(ef, `clip "${clipLabel}".effects[${ei}]`, warnings);
        let effStart = ef.startSec !== undefined ? ef.startSec : ef.startOffsetSec;
        if (ef.onWord) {
          const matched = resolveWordTimestamp(timings, ef.onWord, ef.wordOccurrence ?? 0, Number(ef.wordMatchAfterSec ?? 0));
          const off = requireFiniteNumber(ef.offsetSec, `clip "${clipLabel}".effects[${ei}].offsetSec`, 0);
          effStart = Math.max(0, Math.round((matched.startSec + off - startSec) * seqFps) / seqFps);
        }
        return {
          id: ef.id || uid('fx'),
          startSec: Math.max(0, requireFiniteNumber(effStart, `clip "${clipLabel}".effects[${ei}].startSec`, 0)),
          durationSec: Math.max(1 / Math.max(1, seqFps), requireFiniteNumber(ef.durationSec, `clip "${clipLabel}".effects[${ei}].durationSec`, 0.25)),
          ...effCfg,
        };
      })
    : [];

  const kenBurns = normalizeKenBurns(raw.kenBurns, `clip "${clipLabel}".kenBurns`, warnings);
  let normalizedGraphic = raw.graphic || null;
  if (normalizedGraphic && normalizedGraphic.template === 'lower-third-pill') {
    normalizedGraphic = {
      template: 'lower-third-pill',
      lowerThird: normalizeLowerThirdGraphic(normalizedGraphic.lowerThird || normalizedGraphic),
    };
  }

  return {
    id: raw.id || uid(kind === 'graphic' ? 'gfx' : kind === 'text' ? 'txt' : kind === 'effect' ? 'fx' : 'clip'),
    trackId: raw.trackId || (kind === 'audio' ? 'a1' : kind === 'text' ? 't1' : kind === 'graphic' ? 'v3' : kind === 'effect' ? 'FX1' : 'v1'),
    mediaId,
    kind,
    name: raw.name || (resolvedAsset ? resolvedAsset.name : kind === 'graphic' ? (normalizedGraphic?.lowerThird?.title || normalizedGraphic?.template || 'Graphic') : kind === 'effect' ? (effect?.type || 'Effect') : 'Clip'),
    startSec,
    durationSec,
    sourceInSec,
    sourceDurationSec,
    speed,
    volume: requireFiniteNumber(raw.volume, `clip "${clipLabel}".volume`, 1),
    muted: raw.muted !== undefined ? Boolean(raw.muted) : ['text', 'adjustment', 'graphic', 'effect'].includes(kind),
    fadeInSec: Math.max(0, requireFiniteNumber(raw.fadeInSec, `clip "${clipLabel}".fadeInSec`, 0)),
    fadeOutSec: Math.max(0, requireFiniteNumber(raw.fadeOutSec, `clip "${clipLabel}".fadeOutSec`, 0)),
    linkedToClipId: raw.linkedToClipId ?? null,
    transform: tr,
    color,
    keyframes,
    ...(kenBurns ? { kenBurns } : {}),
    chromaKey: { ...defaultChromaKey(), ...(raw.chromaKey || {}) },
    mask: { ...defaultMask(), ...(raw.mask || {}) },
    audioFx: { ...defaultAudioFx(), ...(raw.audioFx || {}) },
    transitionIn: validateTrans(raw.transitionIn),
    transitionOut: validateTrans(raw.transitionOut),
    text: raw.text ? { ...buildTextPreset('title'), ...raw.text } : null,
    graphic: normalizedGraphic,
    effect,
    effects,
  };
}

function parseEbur128Summary(stderr) {
  let integratedLufs = null;
  let lra = null;
  let truePeakDbtp = null;
  const summaryIdx = stderr.lastIndexOf('Summary:');
  const block = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;
  const iMatch = block.match(/I:\s*(-?[0-9.]+)\s*LUFS/);
  if (iMatch) integratedLufs = Math.round(parseFloat(iMatch[1]) * 100) / 100;
  const lraMatch = block.match(/LRA:\s*(-?[0-9.]+)\s*LU/);
  if (lraMatch) lra = Math.round(parseFloat(lraMatch[1]) * 100) / 100;
  const tpMatch = block.match(/Peak:\s*(-?[0-9.]+)\s*dBFS/);
  if (tpMatch) truePeakDbtp = Math.round(parseFloat(tpMatch[1]) * 100) / 100;
  return { integratedLufs, lra, truePeakDbtp };
}

/**
 * O(1)-memory streaming parser for FFmpeg `ebur128` (+ optional `silencedetect`) stderr output.
 * Never truncates on 3+ minute or multi-hour streams so the trailing `Summary:` block is ALWAYS parsed accurately.
 */
function createEbur128StreamParser({ parseSilence = false } = {}) {
  let partial = '';
  let inSummary = false;
  let summaryLines = [];
  const tailLines = [];
  const silenceGaps = [];
  let curSilenceStart = null;

  const handleLine = (line) => {
    tailLines.push(line);
    if (tailLines.length > 80) tailLines.shift();

    if (/^\s*Summary:/.test(line)) {
      inSummary = true;
      summaryLines = [line];
    } else if (inSummary) {
      if (summaryLines.length < 40) summaryLines.push(line);
    }

    if (parseSilence) {
      const sm = line.match(/silence_start:\s*(-?[0-9.]+)/);
      if (sm) curSilenceStart = Math.max(0, parseFloat(sm[1]));
      const em = line.match(/silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/);
      if (em && curSilenceStart !== null) {
        silenceGaps.push({
          startSec: Math.round(curSilenceStart * 1000) / 1000,
          endSec: Math.round(parseFloat(em[1]) * 1000) / 1000,
          durationSec: Math.round(parseFloat(em[2]) * 1000) / 1000,
        });
        curSilenceStart = null;
      }
    }
  };

  return {
    push(chunk) {
      partial += chunk.toString('utf8');
      const lines = partial.split(/\r?\n/);
      partial = lines.pop() ?? '';
      for (const l of lines) handleLine(l);
    },
    finish() {
      if (partial.trim()) handleLine(partial);
      partial = '';
      const text = summaryLines.length > 0 ? summaryLines.join('\n') : tailLines.join('\n');
      return {
        ...parseEbur128Summary(text),
        silenceGaps,
      };
    },
  };
}

function measureEbur128Streaming(ffmpegBin, mediaPath) {
  return new Promise((resolve) => {
    const parser = createEbur128StreamParser({ parseSilence: false });
    const child = trackChild(
      spawn(
        ffmpegBin,
        ['-hide_banner', '-nostdin', '-i', mediaPath, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-'],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
      )
    );
    child.stderr.on('data', (d) => parser.push(d));
    child.on('error', () => resolve({ integratedLufs: null, lra: null, truePeakDbtp: null }));
    child.on('close', () => {
      const { integratedLufs, lra, truePeakDbtp } = parser.finish();
      resolve({ integratedLufs, lra, truePeakDbtp });
    });
  });
}

function parseRationalFps(raw) {
  if (!raw) return 0;
  const parts = String(raw).split('/');
  if (parts.length === 2) {
    const n = Number(parts[0]);
    const d = Number(parts[1]);
    if (n > 0 && d > 0) return Math.round((n / d) * 1000) / 1000;
  }
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : 0;
}

/**
 * Fast post-mux broadcast probe for `vektor_render_project` (bytes, durationSec, nbFrames, colorSpace, lufs, truePeakDbtp).
 */
async function probeRenderedOutput(bins, outPath) {
  if (!fs.existsSync(outPath) || !bins.ffprobe) return null;
  const bytes = fs.statSync(outPath).size;
  const probeP = execFileAsync(
    bins.ffprobe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', outPath],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
  );
  const ebuP = bins.ffmpeg
    ? measureEbur128Streaming(bins.ffmpeg, outPath)
    : Promise.resolve({ integratedLufs: null, lra: null, truePeakDbtp: null });

  const [{ stdout }, ebuRes] = await Promise.all([probeP, ebuP]);
  const parsed = JSON.parse(stdout);
  const streams = parsed.streams || [];
  const vs = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)) || null;
  const as = streams.find((s) => s.codec_type === 'audio') || null;
  const fmt = parsed.format || {};
  const ebu = as ? ebuRes : { integratedLufs: null, lra: null, truePeakDbtp: null };

  const durationSec = Math.round((Number(vs?.duration || fmt.duration || 0)) * 10000) / 10000;
  const nbFrames = vs && vs.nb_frames ? Number(vs.nb_frames) : null;
  return {
    bytes,
    durationSec,
    nbFrames,
    codec: vs?.codec_name || null,
    profile: vs?.profile || null,
    level: vs?.level !== undefined ? Number(vs.level) : null,
    pixFmt: vs?.pix_fmt || null,
    colorRange: vs?.color_range || null,
    colorSpace: vs?.color_space || null,
    colorPrimaries: vs?.color_primaries || null,
    colorTransfer: vs?.color_transfer || null,
    lufs: ebu.integratedLufs,
    truePeakDbtp: ebu.truePeakDbtp,
  };
}

/**
 * Sync final rendered MP4 telemetry (bytes/sizeMb, durationSec, nbFrames, LUFS, truePeakDbtp, stereo, color VUI)
 * back into external pipeline artifacts such as `qa_report.json` and `POSTING_KIT.md`.
 */
async function syncTelemetryArtifacts(outputPath, telemetry, opts = {}) {
  if (!telemetry) return null;
  const result = {};
  const bytes = Number.isFinite(telemetry.bytes) ? telemetry.bytes : null;
  const sizeMb = bytes !== null ? Math.round((bytes / (1024 * 1024)) * 100) / 100 : null;
  const durationSec = Number.isFinite(telemetry.durationSec) ? telemetry.durationSec : null;
  const nbFrames = Number.isFinite(telemetry.nbFrames) ? telemetry.nbFrames : null;
  const lufs = Number.isFinite(telemetry.lufs) ? telemetry.lufs : null;
  const truePeakDbtp = Number.isFinite(telemetry.truePeakDbtp) ? telemetry.truePeakDbtp : null;

  if (opts.syncQaReportPath) {
    const absQa = resolveProjectPath(opts.syncQaReportPath);
    await fsp.mkdir(path.dirname(absQa), { recursive: true });
    let doc = {};
    if (fs.existsSync(absQa)) {
      try {
        doc = JSON.parse(await fsp.readFile(absQa, 'utf8'));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {};
      } catch {
        doc = {};
      }
    }

    const updatedKeys = [];
    const patchMatchingKeys = (target, prefix = '') => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return;
      const setIfPresent = (keys, val) => {
        if (val === null || val === undefined) return;
        for (const k of keys) {
          if (Object.prototype.hasOwnProperty.call(target, k)) {
            target[k] = val;
            updatedKeys.push(prefix ? `${prefix}.${k}` : k);
          }
        }
      };
      setIfPresent(['finalVideoPath', 'finalOutputPath', 'outputPath', 'videoPath', 'mp4Path'], outputPath);
      setIfPresent(['bytes', 'fileSizeBytes', 'sizeBytes', 'file_size_bytes'], bytes);
      setIfPresent(['sizeMb', 'sizeMB', 'fileSizeMb', 'fileSizeMB', 'file_size_mb'], sizeMb);
      setIfPresent(['durationSec', 'durationSeconds', 'duration', 'duration_sec'], durationSec);
      setIfPresent(['nbFrames', 'frameCount', 'frames', 'nb_frames'], nbFrames);
      setIfPresent(['lufs', 'integratedLufs', 'loudnessLufs', 'integrated_lufs'], lufs);
      setIfPresent(['truePeakDbtp', 'truePeakDb', 'truePeak', 'true_peak_dbtp'], truePeakDbtp);
      if (telemetry.lrBalanceDb !== undefined) setIfPresent(['lrBalanceDb', 'stereoDiffDb'], telemetry.lrBalanceDb);
      if (telemetry.lrDiffRmsDb !== undefined) setIfPresent(['lrDiffRmsDb', 'lr_diff_rms_db'], telemetry.lrDiffRmsDb);
      if (telemetry.codec) setIfPresent(['codec'], telemetry.codec);
      if (telemetry.profile) setIfPresent(['profile'], telemetry.profile);
      if (telemetry.pixFmt) setIfPresent(['pixFmt', 'pix_fmt'], telemetry.pixFmt);
      if (telemetry.colorSpace) setIfPresent(['colorSpace', 'color_space'], telemetry.colorSpace);
      if (telemetry.colorPrimaries) setIfPresent(['colorPrimaries', 'color_primaries'], telemetry.colorPrimaries);
      if (telemetry.colorTransfer) setIfPresent(['colorTransfer', 'color_transfer'], telemetry.colorTransfer);
      if (telemetry.colorRange) setIfPresent(['colorRange', 'color_range'], telemetry.colorRange);
    };

    patchMatchingKeys(doc);
    for (const sub of ['video', 'audio', 'file', 'render', 'output', 'metrics', 'summary', 'broadcast', 'qc']) {
      if (doc[sub] && typeof doc[sub] === 'object' && !Array.isArray(doc[sub])) {
        patchMatchingKeys(doc[sub], sub);
      }
    }

    doc.vektorTelemetry = {
      syncedAt: new Date().toISOString(),
      outputPath,
      bytes,
      sizeMb,
      durationSec,
      nbFrames,
      codec: telemetry.codec ?? null,
      profile: telemetry.profile ?? null,
      level: telemetry.level ?? null,
      pixFmt: telemetry.pixFmt ?? null,
      colorRange: telemetry.colorRange ?? null,
      colorSpace: telemetry.colorSpace ?? null,
      colorPrimaries: telemetry.colorPrimaries ?? null,
      colorTransfer: telemetry.colorTransfer ?? null,
      lufs,
      truePeakDbtp,
      ...(telemetry.lrBalanceDb !== undefined ? { lrBalanceDb: telemetry.lrBalanceDb } : {}),
      ...(telemetry.lrDiffRmsDb !== undefined ? { lrDiffRmsDb: telemetry.lrDiffRmsDb } : {}),
      ...(telemetry.pass !== undefined ? { qcPass: telemetry.pass, qcFailures: telemetry.failures || [] } : {}),
    };

    const tmpQa = `${absQa}.tmp`;
    await fsp.writeFile(tmpQa, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    await fsp.rename(tmpQa, absQa);
    result.qaReport = { path: absQa, updatedKeys };
  }

  if (opts.syncPostingKitPath) {
    const absKit = resolveProjectPath(opts.syncPostingKitPath);
    await fsp.mkdir(path.dirname(absKit), { recursive: true });
    let md = fs.existsSync(absKit) ? await fsp.readFile(absKit, 'utf8') : '# Posting Kit\n';
    const updatedFields = [];

    const replaceFirst = (regex, replacer, fieldName) => {
      if (regex.test(md)) {
        md = md.replace(regex, replacer);
        updatedFields.push(fieldName);
        return true;
      }
      return false;
    };

    if (sizeMb !== null) {
      const sizeStr = `${sizeMb.toFixed(2)} MB`;
      const sizeWithBytes = bytes !== null ? `${sizeStr} (${bytes.toLocaleString('en-US')} bytes)` : sizeStr;
      // Match markdown table row or bullet/label line for File Size / Size
      replaceFirst(
        /^(\|\s*(?:\*\*)?(?:File\s*Size|Size|Final\s*Size)(?:\*\*)?\s*\|\s*)([^|\r\n]+?)(\s*\|)/im,
        (_, pre, val, post) => `${pre}${/bytes/i.test(val) ? sizeWithBytes : sizeStr}${post}`,
        'fileSize'
      ) ||
        replaceFirst(
          /^(\s*(?:[-*]\s*)?(?:\*\*)?(?:File\s*Size|Size|Final\s*Size)(?:\*\*)?\s*:\s*(?:\*\*)?\s*)([^\r\n]+)$/im,
          (_, pre, val) => `${pre}${/bytes/i.test(val) ? sizeWithBytes : sizeStr}`,
          'fileSize'
        );
    }

    if (durationSec !== null) {
      const durStr = `${durationSec.toFixed(2)}s`;
      replaceFirst(
        /^(\|\s*(?:\*\*)?(?:Duration|Length|Runtime)(?:\*\*)?\s*\|\s*)([^|\r\n]+?)(\s*\|)/im,
        (_, pre, _val, post) => `${pre}${durStr}${post}`,
        'duration'
      ) ||
        replaceFirst(
          /^(\s*(?:[-*]\s*)?(?:\*\*)?(?:Duration|Length|Runtime)(?:\*\*)?\s*:\s*(?:\*\*)?\s*)([^\r\n]+)$/im,
          (_, pre) => `${pre}${durStr}`,
          'duration'
        );
    }

    if (truePeakDbtp !== null) {
      const tpStr = `${truePeakDbtp.toFixed(2)} dBTP`;
      replaceFirst(
        /^(\|\s*(?:\*\*)?(?:True\s*Peak|Peak)(?:\*\*)?\s*\|\s*)([^|\r\n]+?)(\s*\|)/im,
        (_, pre, _val, post) => `${pre}${tpStr}${post}`,
        'truePeak'
      ) ||
        replaceFirst(
          /^(\s*(?:[-*]\s*)?(?:\*\*)?(?:True\s*Peak)(?:\*\*)?\s*:\s*(?:\*\*)?\s*)([^\r\n]+)$/im,
          (_, pre) => `${pre}${tpStr}`,
          'truePeak'
        );
    }

    if (lufs !== null) {
      const lufsStr = `${lufs.toFixed(1)} LUFS`;
      replaceFirst(
        /^(\|\s*(?:\*\*)?(?:Integrated\s*Loudness|Loudness|LUFS)(?:\*\*)?\s*\|\s*)([^|\r\n]+?)(\s*\|)/im,
        (_, pre, _val, post) => `${pre}${lufsStr}${post}`,
        'lufs'
      ) ||
        replaceFirst(
          /^(\s*(?:[-*]\s*)?(?:\*\*)?(?:Integrated\s*Loudness|Loudness|LUFS)(?:\*\*)?\s*:\s*(?:\*\*)?\s*)([^\r\n]+)$/im,
          (_, pre) => `${pre}${lufsStr}`,
          'lufs'
        );
    }

    if (outputPath) {
      replaceFirst(
        /^(\|\s*(?:\*\*)?(?:Final\s*Video|Final\s*MP4|Output\s*File|Video\s*File|File|MP4)(?:\*\*)?\s*\|\s*)(`?[^|\r\n]*\.mp4`?)(\s*\|)/im,
        (_, pre, val, post) => `${pre}${val.startsWith('`') ? `\`${outputPath}\`` : outputPath}${post}`,
        'outputPath'
      ) ||
        replaceFirst(
          /^(\s*(?:[-*]\s*)?(?:\*\*)?(?:Final\s*Video|Final\s*MP4|Output\s*File|Video\s*File|MP4)(?:\*\*)?\s*:\s*(?:\*\*)?\s*)(`?[^\r\n]*\.mp4`?)$/im,
          (_, pre, val) => `${pre}${val.startsWith('`') ? `\`${outputPath}\`` : outputPath}`,
          'outputPath'
        );
    }

    // Maintain an idempotent marker block if it already exists or if any core field wasn't matched inline
    const hasCoreInline =
      updatedFields.includes('fileSize') &&
      updatedFields.includes('duration') &&
      (truePeakDbtp === null || updatedFields.includes('truePeak'));
    const markerRe = /<!-- vektor-telemetry:start -->[\s\S]*?<!-- vektor-telemetry:end -->/;
    if (markerRe.test(md) || !hasCoreInline) {
      const blockLines = [
        '<!-- vektor-telemetry:start -->',
        '## Vektor Final Render Telemetry',
        `- **Output:** \`${outputPath}\``,
        ...(sizeMb !== null ? [`- **File Size:** ${sizeMb.toFixed(2)} MB (${bytes.toLocaleString('en-US')} bytes)`] : []),
        ...(durationSec !== null ? [`- **Duration:** ${durationSec.toFixed(2)}s${nbFrames !== null ? ` (${nbFrames} frames)` : ''}`] : []),
        ...(lufs !== null ? [`- **Loudness:** ${lufs.toFixed(1)} LUFS`] : []),
        ...(truePeakDbtp !== null ? [`- **True Peak:** ${truePeakDbtp.toFixed(2)} dBTP`] : []),
        '<!-- vektor-telemetry:end -->',
      ];
      const block = blockLines.join('\n');
      if (markerRe.test(md)) {
        md = md.replace(markerRe, block);
      } else {
        md = `${md.trimEnd()}\n\n${block}\n`;
      }
      if (!updatedFields.includes('telemetryBlock')) updatedFields.push('telemetryBlock');
    }

    const tmpKit = `${absKit}.tmp`;
    await fsp.writeFile(tmpKit, md, 'utf8');
    await fsp.rename(tmpKit, absKit);
    result.postingKit = { path: absKit, updatedFields };
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Phase 3.1: `vektor_preflight_qc` — Streaming (<150 MB RAM, ~3-6s) deterministic broadcast & sync gate.
 */
async function runPreflightQc(bins, opts) {
  const t0 = Date.now();
  if (!bins.ffmpeg || !bins.ffprobe) throw new Error('ffmpeg.exe / ffprobe.exe not found');
  const abs = resolveProjectPath(opts.mediaPath);
  if (!fs.existsSync(abs)) throw new Error(`Media file not found: ${abs}`);

  const targetLufs = opts.targetLufs !== undefined ? Number(opts.targetLufs) : -14.0;
  const lufsTol = opts.lufsTolerance !== undefined ? Number(opts.lufsTolerance) : 1.0;
  const maxTruePeakDbtp = opts.maxTruePeakDbtp !== undefined ? Number(opts.maxTruePeakDbtp) : -1.0;
  const whiteClipThreshold = Math.max(1, Math.min(255, Number(opts.whiteClipThreshold ?? 245)));
  const maxWhiteClipPctLimit = opts.maxWhiteClipPct !== undefined ? Number(opts.maxWhiteClipPct) : 15.0;

  // Pass A: ffprobe metadata first (~50ms) so audio skip & aspect-aware luma grid match exact source geometry
  const probeData = await execFileAsync(
    bins.ffprobe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', abs],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
  ).then(({ stdout }) => JSON.parse(stdout));

  const streams = probeData.streams || [];
  const fmt = probeData.format || {};
  const vs = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)) || null;
  const as = streams.find((s) => s.codec_type === 'audio') || null;
  if (!vs) throw new Error(`No video stream found in ${abs}`);

  const srcW = Math.max(16, Number(vs.width || 1920));
  const srcH = Math.max(16, Number(vs.height || 1080));
  let sw = 320;
  let sh = 180;
  if (srcW === srcH) {
    sw = 240;
    sh = 240;
  } else if (srcH > srcW) {
    sw = 180;
    sh = Math.max(16, Math.floor(clampNum(Math.round((180 * srcH) / srcW), 120, 320) / 2) * 2);
  } else {
    sw = 320;
    sh = Math.max(16, Math.floor(clampNum(Math.round((320 * srcH) / srcW), 120, 320) / 2) * 2);
  }

  // Pass B: Streaming audio analysis (O(1) line-by-line ebur128 + silencedetect + f32le PCM streaming stats)
  const audioTask = as
    ? new Promise((resolve) => {
        const child = trackChild(
          spawn(
            bins.ffmpeg,
            [
              '-hide_banner', '-nostdin', '-i', abs, '-vn',
              '-af', 'ebur128=peak=true,silencedetect=n=-45dB:d=0.20',
              '-ac', '2', '-ar', '48000', '-f', 'f32le', 'pipe:1',
            ],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
          )
        );
        const ebuParser = createEbur128StreamParser({ parseSilence: true });
        let clippedSamples = 0;
        let sumL2 = 0;
        let sumR2 = 0;
        let sumLR = 0;
        let sumDiff2 = 0;
        let totalFrames = 0;
        const edgeSamples = 240; // 5ms @ 48 kHz
        let startMaxSample = 0;
        const eofRing = new Float32Array(edgeSamples);
        let eofRingPos = 0;
        let eofRingCount = 0;
        let leftover = Buffer.alloc(0);

        child.stdout.on('data', (chunk) => {
          const buf = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
          const frameBytes = 8; // 2 channels * 4 bytes f32le
          const usable = Math.floor(buf.length / frameBytes) * frameBytes;
          leftover = usable < buf.length ? Buffer.from(buf.subarray(usable)) : Buffer.alloc(0);
          for (let off = 0; off < usable; off += 8) {
            const l = buf.readFloatLE(off);
            const r = buf.readFloatLE(off + 4);
            const al = Math.abs(l);
            const ar = Math.abs(r);
            if (al >= 0.9999) clippedSamples++;
            if (ar >= 0.9999) clippedSamples++;
            sumL2 += l * l;
            sumR2 += r * r;
            sumLR += l * r;
            const diff = l - r;
            sumDiff2 += diff * diff;
            const m = al > ar ? al : ar;
            if (totalFrames < edgeSamples && m > startMaxSample) startMaxSample = m;
            eofRing[eofRingPos] = m;
            eofRingPos = (eofRingPos + 1) % edgeSamples;
            if (eofRingCount < edgeSamples) eofRingCount++;
            totalFrames++;
          }
        });
        child.stderr.on('data', (d) => ebuParser.push(d));
        child.on('error', () => resolve(null));
        child.on('close', (code) => {
          if (code !== 0 && totalFrames === 0) {
            resolve(null);
            return;
          }
          const ebu = ebuParser.finish();
          let eofMaxSample = 0;
          for (let i = 0; i < eofRingCount; i++) {
            if (eofRing[i] > eofMaxSample) eofMaxSample = eofRing[i];
          }
          const lrBalanceDb =
            sumL2 > 1e-12 && sumR2 > 1e-12
              ? Math.round(10 * Math.log10(sumL2 / sumR2) * 100) / 100
              : 0;
          const diffRms = totalFrames > 0 ? Math.sqrt(sumDiff2 / totalFrames) : 0;
          const lrDiffRmsDb =
            diffRms > 1e-6
              ? Math.round(20 * Math.log10(diffRms) * 100) / 100
              : -120;
          const stereoDiffDb = lrBalanceDb;
          const stereoCorr =
            sumL2 > 1e-12 && sumR2 > 1e-12
              ? Math.round((sumLR / Math.sqrt(sumL2 * sumR2)) * 10000) / 10000
              : 1;

          resolve({
            integratedLufs: ebu.integratedLufs,
            lra: ebu.lra,
            truePeakDbtp: ebu.truePeakDbtp,
            clippedSamples,
            lrBalanceDb,
            lrDiffRmsDb,
            stereoDiffDb,
            stereoCorr,
            silenceGaps: ebu.silenceGaps,
            startMaxSample: Math.round(startMaxSample * 100000) / 100000,
            eofMaxSample: Math.round(eofMaxSample * 100000) / 100000,
          });
        });
      })
    : Promise.resolve(null);

  // Pass C: Aspect-aware streaming gray luma decode (~115 KB RAM!) for white clip, blackout tail, hook MAD, cut sync
  const frameSize = sw * sh;
  const videoTask = new Promise((resolve, reject) => {
    const child = trackChild(
      spawn(
        bins.ffmpeg,
        [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', abs, '-an',
          '-vf', `scale=${sw}:${sh}:flags=fast_bilinear,format=gray`,
          '-f', 'rawvideo', 'pipe:1',
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      )
    );
    let errText = '';
    const curFrame = Buffer.allocUnsafe(frameSize);
    const prevFrame = Buffer.allocUnsafe(frameSize);
    let filled = 0;
    let frameCount = 0;
    let maxWhiteClipPct = 0;
    const meanLumaHistory = [];
    const madHistory = [];

    const processFrame = () => {
      let sumY = 0;
      let whiteCount = 0;
      let sumDiff = 0;
      const hasPrev = frameCount > 0;
      for (let i = 0; i < frameSize; i++) {
        const v = curFrame[i];
        sumY += v;
        if (v >= whiteClipThreshold) whiteCount++;
        if (hasPrev) {
          const d = v - prevFrame[i];
          sumDiff += d < 0 ? -d : d;
        }
      }
      const meanLuma = sumY / frameSize;
      const whitePct = (whiteCount / frameSize) * 100;
      if (whitePct > maxWhiteClipPct) maxWhiteClipPct = whitePct;
      meanLumaHistory.push(meanLuma);
      madHistory.push(hasPrev ? sumDiff / frameSize : 0);
      curFrame.copy(prevFrame);
      frameCount++;
    };

    child.stdout.on('data', (chunk) => {
      let off = 0;
      while (off < chunk.length) {
        const take = Math.min(frameSize - filled, chunk.length - off);
        chunk.copy(curFrame, filled, off, off + take);
        filled += take;
        off += take;
        if (filled === frameSize) {
          processFrame();
          filled = 0;
        }
      }
    });
    child.stderr.on('data', (d) => {
      if (errText.length < 2048) errText += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && frameCount === 0) {
        reject(new Error(`Video QC decode failed (${code}): ${errText.trim()}`));
        return;
      }
      let blackoutTailFrames = 0;
      for (let i = meanLumaHistory.length - 1; i >= 0; i--) {
        if (meanLumaHistory[i] <= 18.0) blackoutTailFrames++;
        else break;
      }
      resolve({
        decodedFrames: frameCount,
        maxWhiteClipPct: Math.round(maxWhiteClipPct * 100) / 100,
        blackoutTailFrames,
        madHistory,
      });
    });
  });

  const [audioStats, vidStats] = await Promise.all([audioTask, videoTask]);

  const fps = parseRationalFps(vs.r_frame_rate || vs.avg_frame_rate) || 30;
  const nbFrames = vidStats.decodedFrames || (vs.nb_frames ? Number(vs.nb_frames) : 0);
  const durationSec = Math.round(Number(vs.duration || fmt.duration || nbFrames / fps) * 10000) / 10000;
  const pixFmt = vs.pix_fmt || null;
  const colorRange = vs.color_range || null;
  const colorSpace = vs.color_space || null;
  const colorPrimaries = vs.color_primaries || null;
  const colorTransfer = vs.color_transfer || null;
  const bt709Valid =
    pixFmt === 'yuv420p' &&
    colorRange === 'tv' &&
    colorSpace === 'bt709' &&
    colorPrimaries === 'bt709' &&
    colorTransfer === 'bt709';

  const video = {
    codec: vs.codec_name || null,
    profile: vs.profile || null,
    level: vs.level !== undefined ? Number(vs.level) : null,
    width: Number(vs.width || 0),
    height: Number(vs.height || 0),
    fps,
    nbFrames,
    durationSec,
    pixFmt,
    colorRange,
    colorSpace,
    colorPrimaries,
    colorTransfer,
    bt709Valid,
  };

  const audio = as
    ? {
        codec: as.codec_name || null,
        sampleRate: Number(as.sample_rate || 0),
        channels: Number(as.channels || 0),
        bitrateBps: Number(as.bit_rate || 0),
        integratedLufs: audioStats?.integratedLufs ?? null,
        truePeakDbtp: audioStats?.truePeakDbtp ?? null,
        lra: audioStats?.lra ?? null,
        clippedSamples: audioStats?.clippedSamples ?? 0,
        lrBalanceDb: audioStats?.lrBalanceDb ?? 0,
        lrDiffRmsDb: audioStats?.lrDiffRmsDb ?? -120,
        stereoDiffDb: audioStats?.stereoDiffDb ?? 0,
        stereoCorr: audioStats?.stereoCorr ?? 1,
        silenceGaps: audioStats?.silenceGaps ?? [],
        startMaxSample: audioStats?.startMaxSample ?? 0,
        eofMaxSample: audioStats?.eofMaxSample ?? 0,
      }
    : null;

  const hookEndFrame = Math.min(vidStats.madHistory.length, Math.max(2, Math.round(3.0 * fps)));
  let hookSum = 0;
  let hookPeak = 0;
  let hookN = 0;
  for (let f = 1; f < hookEndFrame; f++) {
    const m = vidStats.madHistory[f];
    hookSum += m;
    if (m > hookPeak) hookPeak = m;
    hookN++;
  }
  const visual = {
    maxWhiteClipPct: vidStats.maxWhiteClipPct,
    blackoutTailFrames: vidStats.blackoutTailFrames,
    hookMotionMadMean: hookN > 0 ? Math.round((hookSum / hookN) * 100) / 100 : 0,
    hookMotionMadPeak: Math.round(hookPeak * 100) / 100,
  };

  let sync = null;
  if (opts.timingsJsonPath) {
    const timings = await loadTimingsFile(opts.timingsJsonPath, fps);
    const sceneResults = [];
    let maxAbsDriftFrames = 0;
    const searchRadius = 15;
    for (const sc of timings.scenes) {
      if (sc.expectedFrame <= 0 || sc.expectedFrame >= vidStats.madHistory.length) continue;
      const lo = Math.max(1, sc.expectedFrame - searchRadius);
      const hi = Math.min(vidStats.madHistory.length - 1, sc.expectedFrame + searchRadius);
      let bestF = sc.expectedFrame;
      let bestMad = -1;
      for (let f = lo; f <= hi; f++) {
        if (vidStats.madHistory[f] > bestMad) {
          bestMad = vidStats.madHistory[f];
          bestF = f;
        }
      }
      const deltaFrames = bestF - sc.expectedFrame;
      const deltaMs = Math.round((deltaFrames / fps) * 10000) / 10;
      if (Math.abs(deltaFrames) > maxAbsDriftFrames) {
        maxAbsDriftFrames = Math.abs(deltaFrames);
      }
      sceneResults.push({
        sceneIndex: sc.sceneIndex,
        label: sc.label,
        expectedFrame: sc.expectedFrame,
        detectedCutFrame: bestF,
        deltaFrames,
        deltaMs,
        cutMad: Math.round(bestMad * 100) / 100,
      });
    }

    let wordOverlaps = 0;
    let oobWords = 0;
    const sortedWords = [...timings.words].sort((a, b) => a.startSec - b.startSec);
    for (let i = 0; i < sortedWords.length; i++) {
      const w = sortedWords[i];
      if (w.startSec < -0.005 || w.endSec > durationSec + 0.05) oobWords++;
      if (i > 0 && sortedWords[i - 1].endSec > w.startSec + 0.005) wordOverlaps++;
    }

    sync = {
      scenes: sceneResults,
      maxAbsDriftFrames,
      wordOverlaps,
      oobWords,
    };
  }

  const failures = [];
  if (!video.bt709Valid) {
    failures.push(`Invalid BT.709/YUV420p VUI: pixFmt=${pixFmt}, range=${colorRange}, space=${colorSpace}, primaries=${colorPrimaries}, trc=${colorTransfer}`);
  }
  if (video.codec === 'h264' && video.profile !== 'High') {
    failures.push(`Expected H.264 High profile, got "${video.profile}"`);
  }
  if (audio) {
    if (audio.truePeakDbtp !== null && audio.truePeakDbtp > maxTruePeakDbtp) {
      failures.push(`Audio true peak ${audio.truePeakDbtp} dBTP exceeds max ${maxTruePeakDbtp} dBTP`);
    }
    if (audio.clippedSamples > 0) {
      failures.push(`Audio contains ${audio.clippedSamples} clipped samples`);
    }
    if (audio.integratedLufs !== null && Math.abs(audio.integratedLufs - targetLufs) > lufsTol) {
      failures.push(`Audio loudness ${audio.integratedLufs} LUFS outside ${targetLufs} +/- ${lufsTol} LUFS`);
    }
    if (opts.minLrDiffRmsDb !== undefined && Number.isFinite(Number(opts.minLrDiffRmsDb))) {
      const minSideDb = Number(opts.minLrDiffRmsDb);
      if (audio.lrDiffRmsDb < minSideDb) {
        failures.push(`Audio L-R side-channel RMS ${audio.lrDiffRmsDb} dB below min ${minSideDb} dB`);
      }
    }
  }
  if (visual.maxWhiteClipPct > maxWhiteClipPctLimit) {
    failures.push(`White clipping ${visual.maxWhiteClipPct}% exceeds limit ${maxWhiteClipPctLimit}%`);
  }
  if (sync && sync.maxAbsDriftFrames > 0) {
    failures.push(`Scene cut drift detected: maxAbsDriftFrames=${sync.maxAbsDriftFrames}`);
  }

  const bytes = fs.statSync(abs).size;
  const pass = failures.length === 0;
  const telemetrySync =
    opts.syncQaReportPath || opts.syncPostingKitPath
      ? await syncTelemetryArtifacts(
          abs,
          {
            bytes,
            durationSec: video.durationSec,
            nbFrames: video.nbFrames,
            codec: video.codec,
            profile: video.profile,
            level: video.level,
            pixFmt: video.pixFmt,
            colorRange: video.colorRange,
            colorSpace: video.colorSpace,
            colorPrimaries: video.colorPrimaries,
            colorTransfer: video.colorTransfer,
            lufs: audio?.integratedLufs ?? null,
            truePeakDbtp: audio?.truePeakDbtp ?? null,
            lrBalanceDb: audio?.lrBalanceDb,
            lrDiffRmsDb: audio?.lrDiffRmsDb,
            pass,
            failures,
          },
          {
            syncQaReportPath: opts.syncQaReportPath,
            syncPostingKitPath: opts.syncPostingKitPath,
          }
        )
      : null;

  return {
    mediaPath: abs,
    bytes,
    pass,
    failures,
    video,
    audio,
    sync,
    visual,
    ...(telemetrySync ? { telemetrySync } : {}),
    elapsedMs: Date.now() - t0,
    memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  };
}

/**
 * Phase 3.2: `vektor_contact_sheet` — Single fast multi-seek FFmpeg pass producing ONE labeled JPEG grid.
 */
async function generateContactSheet(bins, opts) {
  const t0 = Date.now();
  if (!bins.ffmpeg || !bins.ffprobe) throw new Error('ffmpeg.exe / ffprobe.exe not found');
  const absMedia = resolveProjectPath(opts.mediaPath);
  if (!fs.existsSync(absMedia)) throw new Error(`Media file not found: ${absMedia}`);
  const absOut = resolveProjectPath(opts.outputPath);
  await fsp.mkdir(path.dirname(absOut), { recursive: true });

  const probed = await probeMediaFile(absMedia);
  const fps = probed.fps > 1 ? probed.fps : 30;
  const srcW = probed.width || 1080;
  const srcH = probed.height || 1920;
  const dur = Math.max(0.1, probed.durationSec || 1);
  const maxFrame = Math.max(0, Math.round(dur * fps) - 1);

  const samples = [];
  if (Array.isArray(opts.frames) && opts.frames.length > 0) {
    for (const f of opts.frames) {
      const fi = Math.max(0, Math.min(maxFrame, Math.round(Number(f))));
      samples.push({ frame: fi, timeSec: fi / fps });
    }
  } else if (Array.isArray(opts.timestampsSec) && opts.timestampsSec.length > 0) {
    for (const t of opts.timestampsSec) {
      const ts = Math.max(0, Math.min(dur - 1 / fps, Number(t)));
      const fi = Math.max(0, Math.min(maxFrame, Math.round(ts * fps)));
      samples.push({ frame: fi, timeSec: fi / fps });
    }
  } else {
    const count = 9;
    for (let i = 0; i < count; i++) {
      const frac = count > 1 ? i / (count - 1) : 0;
      const fi = Math.round(frac * maxFrame);
      samples.push({ frame: fi, timeSec: fi / fps });
    }
  }

  const cols = Math.max(1, Math.min(8, Math.round(Number(opts.cols ?? 3))));
  const rows = Math.ceil(samples.length / cols);
  const tileWidth = Math.max(120, Math.min(1080, Math.round(Number(opts.tileWidth ?? 360) / 2) * 2));
  const tileHeight = Math.max(120, Math.round(((tileWidth * srcH) / srcW) / 2) * 2);
  const drawLabels = opts.drawLabels !== false;
  const drawSafeZones = Boolean(opts.drawSafeZones);

  const fontCandidates = [
    'C:/Windows/Fonts/consolab.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/segoeui.ttf',
  ];
  const fontFile = (fontCandidates.find((p) => fs.existsSync(p)) || fontCandidates[0]).replace(':', '\\:');
  const fontSize = Math.max(12, Math.round(tileWidth * 0.042));

  const ffArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  for (const s of samples) {
    ffArgs.push('-ss', s.timeSec.toFixed(6), '-i', absMedia);
  }

  const filterLines = [];
  const pads = [];
  const isPortrait = srcH > srcW;
  const railX = Math.round((920 / 1080) * tileWidth);
  const capY = Math.round((1210 / 1920) * tileHeight);
  const sqTop = Math.round((420 / 1920) * tileHeight);
  const sqBot = Math.round((1500 / 1920) * tileHeight);
  const ytScrubH = Math.max(2, Math.round((90 / 1080) * tileHeight));
  const ytScrubY = Math.max(0, tileHeight - ytScrubH);
  const actX = Math.round(tileWidth * 0.05);
  const actY = Math.round(tileHeight * 0.05);
  const titleX = Math.round(tileWidth * 0.10);
  const titleY = Math.round(tileHeight * 0.10);

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const chain = [
      `[${i}:v]trim=start_frame=0:end_frame=1,setpts=PTS-STARTPTS`,
      `scale=${tileWidth}:${tileHeight}:flags=fast_bilinear`,
      'format=yuv420p',
    ];
    if (drawSafeZones && isPortrait) {
      chain.push(`drawbox=x=${railX}:y=0:w=2:h=${tileHeight}:color=0xF59E0B@0.85:t=fill`);
      chain.push(`drawbox=x=0:y=${capY}:w=${tileWidth}:h=2:color=0x22D3EE@0.85:t=fill`);
      chain.push(`drawbox=x=0:y=${sqTop}:w=${tileWidth}:h=2:color=0x4ADE80@0.75:t=fill`);
      chain.push(`drawbox=x=0:y=${sqBot}:w=${tileWidth}:h=2:color=0x4ADE80@0.75:t=fill`);
    } else if (drawSafeZones && !isPortrait) {
      // 16:9 YouTube bottom 90px scrubber danger zone + 5% action-safe + 10% title-safe
      chain.push(`drawbox=x=0:y=${ytScrubY}:w=${tileWidth}:h=${ytScrubH}:color=0xEF4444@0.28:t=fill`);
      chain.push(`drawbox=x=0:y=${ytScrubY}:w=${tileWidth}:h=2:color=0xEF4444@0.92:t=fill`);
      chain.push(`drawbox=x=${actX}:y=${actY}:w=${tileWidth - 2 * actX}:h=${tileHeight - 2 * actY}:color=0x22D3EE@0.72:t=2`);
      chain.push(`drawbox=x=${titleX}:y=${titleY}:w=${tileWidth - 2 * titleX}:h=${tileHeight - 2 * titleY}:color=0xF59E0B@0.72:t=2`);
    }
    if (drawLabels) {
      const label = `f=${s.frame} | ${s.timeSec.toFixed(2)}s | lum=%{metadata\\:lavfi.signalstats.YAVG}`;
      chain.push('signalstats');
      chain.push(
        `drawtext=fontfile='${fontFile}':text='${label}':x=6:y=6:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=4`
      );
    }
    const pad = `[t${i}]`;
    filterLines.push(`${chain.join(',')}${pad}`);
    pads.push(pad);
  }

  filterLines.push(
    `${pads.join('')}concat=n=${samples.length}:v=1:a=0,tile=${cols}x${rows}:margin=4:padding=4:color=0x111827[sheet]`
  );

  const scriptPath = path.join(os.tmpdir(), `vektor_cs_${Date.now()}_${process.pid}.txt`);
  await fsp.writeFile(scriptPath, filterLines.join(';\n'), 'utf8');
  try {
    ffArgs.push(
      '-/filter_complex', scriptPath,
      '-map', '[sheet]',
      '-frames:v', '1',
      '-q:v', '3',
      absOut
    );
    await execFileAsync(bins.ffmpeg, ffArgs, { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  } finally {
    await fsp.rm(scriptPath, { force: true }).catch(() => {});
  }

  const bytes = fs.existsSync(absOut) ? fs.statSync(absOut).size : 0;
  return {
    outputPath: absOut,
    mediaPath: absMedia,
    cols,
    rows,
    tileCount: samples.length,
    tileWidth,
    tileHeight,
    drawLabels,
    drawSafeZones,
    safeZoneMode: drawSafeZones ? (isPortrait ? '9:16-shorts-tiktok' : '16:9-youtube-90px') : 'none',
    bytes,
    elapsedMs: Date.now() - t0,
    samples: samples.map((s) => ({ frame: s.frame, timeSec: Math.round(s.timeSec * 1000) / 1000 })),
  };
}

/**
 * Isolated 3-pass Dialogue Cleanup Preset (`vektor_clean_dialogue`):
 * Pass 1: Decode to 48 kHz f32le WAV (+ optional isolated `adeclick`).
 * Pass 2: ISOLATED `arnndn` neural denoiser ONLY (prevents Windows FFmpeg exit 3221225477 segfault
 *         when chaining `arnndn` with other audio filters!), consonant-safe default mix=0.68.
 * Pass 3: Highpass + Room De-Box (-3 dB @ 380 Hz) + Vocal Presence (+3 dB @ 3.6 kHz) + Limiter
 *         (+ optional 2-pass EBU R128 loudnorm) + atomic write / optional video stream-copy remux.
 */
async function runCleanDialogue(bins, opts) {
  const t0 = Date.now();
  if (!bins.ffmpeg || !bins.ffprobe) throw new Error('ffmpeg.exe / ffprobe.exe not found');
  const absIn = resolveProjectPath(opts.inputPath);
  if (!fs.existsSync(absIn)) throw new Error(`Input media not found: ${absIn}`);

  const probed = await probeMediaFile(absIn);
  if (!probed.hasAudio) throw new Error(`Input file has no audio stream: ${absIn}`);

  const parsedIn = path.parse(absIn);
  const remuxVideo = Boolean(opts.remuxVideo) && probed.hasVideo;
  const defaultOut = path.join(
    parsedIn.dir,
    `${parsedIn.name}_clean${remuxVideo ? parsedIn.ext || '.mp4' : '.wav'}`
  );
  const absOut = opts.outputPath ? resolveProjectPath(opts.outputPath) : defaultOut;
  if (canonicalPathKey(absOut) === canonicalPathKey(absIn)) {
    throw new Error(
      `Refusing to overwrite input dialogue file "${absIn}". Choose a different outputPath.`
    );
  }
  await fsp.mkdir(path.dirname(absOut), { recursive: true });

  const denoise = opts.denoise !== false;
  const mix = clampNum(requireFiniteNumber(opts.mix, 'mix', 0.68), 0, 1);
  const highpassHz = Math.max(0, Math.min(300, requireFiniteNumber(opts.highpassHz, 'highpassHz', 80)));
  const deClick = opts.deClick !== false;
  const roomDeboxDb =
    opts.roomDebox === false
      ? 0
      : typeof opts.roomDebox === 'number'
        ? clampNum(opts.roomDebox, -12, 0)
        : -3.0;
  const presenceDb =
    opts.presence === false
      ? 0
      : typeof opts.presence === 'number'
        ? clampNum(opts.presence, -6, 12)
        : 3.0;
  const normalize = Boolean(opts.normalize);
  const targetLufs = clampNum(requireFiniteNumber(opts.targetLufs, 'targetLufs', -16.0), -30, -8);
  const targetTp = clampNum(requireFiniteNumber(opts.targetTruePeakDbtp, 'targetTruePeakDbtp', -1.5), -6, -0.5);
  const channels = probed.audioChannels === 1 ? 1 : 2;

  const before = await measureEbur128Streaming(bins.ffmpeg, absIn);
  const tmpDir = path.join(os.tmpdir(), `vektor_clean_${Date.now()}_${process.pid}`);
  await fsp.mkdir(tmpDir, { recursive: true });

  const stages = [];
  const warnings = [];
  let denoiseEngine = 'disabled';
  let modelUsed = null;

  const runFfmpegStep = async (args, label) => {
    await new Promise((resolve, reject) => {
      const child = trackChild(spawn(bins.ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }));
      let errTail = '';
      child.stderr.on('data', (d) => {
        errTail += d.toString();
        if (errTail.length > 4096) errTail = errTail.slice(-4096);
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${label} failed (exit ${code}): ${errTail.trim()}`));
      });
    });
  };

  try {
    // Pass 1: Decode to 48 kHz float WAV (with optional adeclick)
    const stage1 = path.join(tmpDir, 'stage1.wav');
    const p1Args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', absIn, '-vn'];
    if (deClick) {
      p1Args.push('-af', 'adeclick');
      stages.push('adeclick');
    }
    p1Args.push('-ac', String(channels), '-ar', '48000', '-c:a', 'pcm_f32le', stage1);
    await runFfmpegStep(p1Args, 'Pass 1 (decode/adeclick)');

    // Pass 2: ISOLATED arnndn neural denoise ONLY
    let curWav = stage1;
    if (denoise) {
      const stage2 = path.join(tmpDir, 'stage2_denoise.wav');
      const modelInfo = await ensureRnnoiseModel(opts.model || 'bd');
      if (modelInfo.modelPath) {
        const escapedModel = escapeFfmpegFilterPath(modelInfo.modelPath);
        await runFfmpegStep(
          [
            '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-i', stage1,
            '-af', `arnndn=m='${escapedModel}':mix=${mix.toFixed(3)}`,
            '-ac', String(channels), '-ar', '48000', '-c:a', 'pcm_f32le', stage2,
          ],
          'Pass 2 (isolated arnndn)'
        );
        curWav = stage2;
        denoiseEngine = 'arnndn-isolated';
        modelUsed = { id: modelInfo.modelId, path: modelInfo.modelPath, source: modelInfo.source, mix };
        stages.push(`arnndn(${modelInfo.modelId},mix=${mix.toFixed(2)})`);
      } else {
        warnings.push(`RNNoise model "${opts.model || 'bd'}" unavailable offline; fell back to afftdn.`);
        await runFfmpegStep(
          [
            '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-i', stage1,
            '-af', `afftdn=nf=${Math.round(-20 - mix * 18)}:tn=1`,
            '-ac', String(channels), '-ar', '48000', '-c:a', 'pcm_f32le', stage2,
          ],
          'Pass 2 (afftdn fallback)'
        );
        curWav = stage2;
        denoiseEngine = 'afftdn-fallback';
        stages.push('afftdn-fallback');
      }
    }

    // Pass 3: Tone shaping (highpass + room de-box @ 380 Hz + presence @ 3.6 kHz + limiter)
    const eqChain = [];
    if (highpassHz > 10) {
      eqChain.push(`highpass=f=${Math.round(highpassHz)}`);
      stages.push(`highpass(${Math.round(highpassHz)}Hz)`);
    }
    if (Math.abs(roomDeboxDb) > 0.05) {
      eqChain.push(`equalizer=f=380:t=q:w=1.4:g=${roomDeboxDb.toFixed(2)}`);
      stages.push(`roomDebox(${roomDeboxDb.toFixed(1)}dB@380Hz)`);
    }
    if (Math.abs(presenceDb) > 0.05) {
      eqChain.push(`equalizer=f=3600:t=q:w=1.1:g=${presenceDb.toFixed(2)}`);
      stages.push(`presence(${presenceDb > 0 ? '+' : ''}${presenceDb.toFixed(1)}dB@3600Hz)`);
    }
    eqChain.push('alimiter=limit=0.95:attack=5:release=50');
    stages.push('alimiter');

    const stage3 = path.join(tmpDir, 'stage3_eq.wav');
    await runFfmpegStep(
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', curWav,
        '-af', eqChain.join(','),
        '-ac', String(channels), '-ar', '48000', '-c:a', 'pcm_f32le', stage3,
      ],
      'Pass 3 (EQ/tone shaping)'
    );
    curWav = stage3;

    // Optional Pass 4: 2-pass EBU R128 loudnorm
    if (normalize) {
      const stage4 = path.join(tmpDir, 'stage4_norm.wav');
      const { stderr: mErr } = await execFileAsync(
        bins.ffmpeg,
        [
          '-hide_banner', '-nostdin', '-i', curWav,
          '-af', `loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=7:print_format=json`,
          '-f', 'null', '-',
        ],
        { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
      );
      const jsonStart = mErr.lastIndexOf('{');
      const jsonEnd = mErr.lastIndexOf('}');
      let lnFilter = `loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=7`;
      if (jsonStart >= 0 && jsonEnd > jsonStart) {
        try {
          const m = JSON.parse(mErr.slice(jsonStart, jsonEnd + 1));
          if (m.input_i && m.input_i !== '-inf') {
            lnFilter = `loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=7:measured_I=${m.input_i}:measured_LRA=${m.input_lra}:measured_TP=${m.input_tp}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
          }
        } catch { /* use 1-pass fallback */ }
      }
      await runFfmpegStep(
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-i', curWav, '-af', lnFilter,
          '-ac', String(channels), '-ar', '48000', '-c:a', 'pcm_f32le', stage4,
        ],
        'Pass 4 (loudnorm)'
      );
      curWav = stage4;
      stages.push(`loudnorm(${targetLufs}LUFS)`);
    }

    // Final encode / atomic replace
    const outExt = path.extname(absOut).toLowerCase() || '.wav';
    const tmpOut = path.join(path.dirname(absOut), `${path.basename(absOut, outExt)}.vektor_tmp_${process.pid}${outExt}`);
    if (remuxVideo && ['.mp4', '.mkv', '.mov'].includes(outExt)) {
      await runFfmpegStep(
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-i', absIn, '-i', curWav,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000',
          ...(outExt === '.mp4' ? ['-movflags', '+faststart'] : []),
          tmpOut,
        ],
        'Final remux'
      );
      stages.push('remux-video-copy');
    } else {
      const encArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', curWav];
      if (outExt === '.flac') encArgs.push('-c:a', 'flac');
      else if (outExt === '.m4a' || outExt === '.aac' || outExt === '.mp4') encArgs.push('-c:a', 'aac', '-b:a', '256k', '-ar', '48000');
      else if (outExt === '.mp3') encArgs.push('-c:a', 'libmp3lame', '-b:a', '256k', '-ar', '48000');
      else encArgs.push('-c:a', 'pcm_s24le', '-ar', '48000');
      encArgs.push(tmpOut);
      await runFfmpegStep(encArgs, 'Final audio encode');
    }

    // Direct safe atomic rename: never delete `absOut` first, and keep `tmpOut` if rename fails!
    await replaceFileSafely(tmpOut, absOut);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const after = await measureEbur128Streaming(bins.ffmpeg, absOut);
  const bytes = fs.existsSync(absOut) ? fs.statSync(absOut).size : 0;

  let projectUpdated = null;
  if (opts.projectPath && opts.clipId) {
    const { abs: absProj, proj } = await readProject(opts.projectPath);
    const clip = (proj.clips || []).find((c) => c.id === opts.clipId);
    if (!clip) {
      warnings.push(`Clip "${opts.clipId}" not found in ${absProj}; cleaned file saved to ${absOut}.`);
    } else if (clip.kind === 'video' && !remuxVideo) {
      warnings.push(`Clip "${opts.clipId}" is a video clip and remuxVideo=false; cleaned audio saved to ${absOut} without replacing video clip.`);
    } else {
      proj.media = proj.media || [];
      let asset = proj.media.find((m) => m.path.toLowerCase() === absOut.toLowerCase());
      if (!asset) {
        asset = await probeMediaFile(absOut);
        proj.media.push(asset);
      }
      clip.mediaId = asset.id;
      await writeProjectAtomic(absProj, proj);
      const reloadRes = opts.reloadInApp !== false ? await openProjectInApp(absProj, false) : null;
      projectUpdated = { projectPath: absProj, clipId: clip.id, mediaId: asset.id, reloadRes };
    }
  }

  return {
    inputPath: absIn,
    outputPath: absOut,
    bytes,
    denoiseEngine,
    modelUsed,
    stages,
    before,
    after,
    warnings,
    ...(projectUpdated ? { projectUpdated } : {}),
    elapsedMs: Date.now() - t0,
  };
}

async function persistRenderJob(job) {
  try {
    await fsp.mkdir(RENDER_JOBS_DIR, { recursive: true });
    const summary = {
      jobId: job.jobId,
      state: job.state,
      progressPct: job.progressPct,
      fps: job.fps,
      speed: job.speed,
      etaSec: job.etaSec,
      stage: job.stage,
      projectPath: job.projectPath,
      outputPath: job.outputPath,
      tempPath: job.tempPath,
      pid: job.pid,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      result: job.result,
      error: job.error,
    };
    await fsp.writeFile(path.join(RENDER_JOBS_DIR, `${job.jobId}.json`), JSON.stringify(summary, null, 2), 'utf8');
  } catch { /* non-fatal */ }
}

function summarizeRenderJob(job) {
  const elapsedSec = Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 100) / 10;
  return {
    jobId: job.jobId,
    state: job.state,
    progressPct: job.progressPct,
    fps: job.fps,
    speed: job.speed,
    etaSec: job.etaSec,
    stage: job.stage,
    projectPath: job.projectPath,
    outputPath: job.outputPath,
    tempPath: job.tempPath,
    pid: job.pid,
    elapsedSec,
    result: job.result,
    error: job.error,
  };
}

async function transcodeAuditCopy(bins, masterPath, auditPath, codec) {
  await fsp.mkdir(path.dirname(auditPath), { recursive: true });
  const masterProbe = await probeMediaFile(masterPath);
  const { width: aw, height: ah } = computeAuditDims(masterProbe.width, masterProbe.height);
  const scaleExpr = `scale=${aw}:${ah}:flags=fast_bilinear,setsar=1,fps=30,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,format=nv12`;
  const auditArgs = [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-hwaccel', 'd3d11va', '-i', masterPath,
    '-vf', scaleExpr,
    '-c:v', codec === 'libx264' ? 'libx264' : 'h264_amf',
  ];
  if (codec === 'libx264') {
    auditArgs.push('-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.0');
  } else {
    auditArgs.push('-usage', 'ultralowlatency', '-quality', 'speed', '-profile:v', 'high', '-level', '4.0', '-rc', 'cqp', '-qp_i', '25', '-qp_p', '27');
  }
  auditArgs.push(
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0',
    '-c:a', 'copy', '-movflags', '+faststart', auditPath
  );
  try {
    await execFileAsync(bins.ffmpeg, auditArgs, { windowsHide: true, timeout: 180_000 });
  } catch {
    await execFileAsync(
      bins.ffmpeg,
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', masterPath,
        '-vf', scaleExpr.replace(',format=nv12', ',format=yuv420p'),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
        '-profile:v', 'high', '-level', '4.0',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0',
        '-c:a', 'copy', '-movflags', '+faststart', auditPath,
      ],
      { windowsHide: true, timeout: 180_000 }
    );
  }
  const auditSizeMb = fs.existsSync(auditPath)
    ? Math.round((fs.statSync(auditPath).size / (1024 * 1024)) * 100) / 100
    : null;
  return { auditPath, auditSizeMb, auditResolution: `${aw}x${ah}` };
}

async function cleanupJobTempArtifacts(tempPath) {
  if (!tempPath) return;
  await fsp.rm(tempPath, { force: true }).catch(() => {});
  try {
    const dir = path.dirname(tempPath);
    const stem = path.basename(tempPath, path.extname(tempPath));
    const entries = await fsp.readdir(dir);
    for (const f of entries) {
      if (f.startsWith(`${stem}.vektor_tmp_`)) {
        await fsp.rm(path.join(dir, f), { force: true }).catch(() => {});
      }
    }
  } catch { /* ignore */ }
}

function startRenderJob(bins, spec) {
  const jobId = uid('render');
  const outExt = path.extname(spec.outPath) || '.mp4';
  const outStem = path.basename(spec.outPath, outExt);
  const tempPath = path.join(path.dirname(spec.outPath), `${outStem}.${jobId}_tmp${outExt}`);

  const cliArgs = [
    spec.absProj,
    tempPath,
    spec.codec,
    String(spec.qp),
    spec.mode,
    '--audio-mode',
    spec.audioMode,
  ];
  if (spec.loopSafeFadeMs > 0) cliArgs.push('--loop-safe-fade-ms', String(spec.loopSafeFadeMs));
  if (spec.audioBitrateKbps !== undefined) cliArgs.push('--audio-bitrate', String(spec.audioBitrateKbps));
  if (spec.profile === 'audit') cliArgs.push('--audit');
  if (spec.drawSafeZones) cliArgs.push('--safe-zones');

  const child = trackChild(
    spawn(bins.renderCli, cliArgs, {
      cwd: WORKSPACE,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, VEKTOR_CLI_PROGRESS: '1' },
    })
  );

  const job = {
    jobId,
    state: 'running',
    progressPct: 0,
    fps: 0,
    speed: '0.00x',
    etaSec: null,
    stage: 'initializing',
    projectPath: spec.absProj,
    outputPath: spec.outPath,
    tempPath,
    pid: child.pid || null,
    child,
    startedAt: Date.now(),
    finishedAt: null,
    result: null,
    error: null,
    cancelled: false,
    promise: null,
  };
  RENDER_JOBS.set(jobId, job);
  void persistRenderJob(job);

  let stdoutLines = [];
  let stdoutPartial = '';
  let stderrText = '';
  let lastPersistMs = 0;

  child.stdout.on('data', (chunk) => {
    stdoutPartial += chunk.toString('utf8');
    const lines = stdoutPartial.split(/\r?\n/);
    stdoutPartial = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('VEKTOR_PROGRESS ')) {
        try {
          const ev = JSON.parse(line.slice('VEKTOR_PROGRESS '.length));
          if (typeof ev.progressPct === 'number') job.progressPct = Math.min(99.5, ev.progressPct);
          if (typeof ev.fps === 'number') job.fps = ev.fps;
          if (ev.speed) job.speed = String(ev.speed);
          if (ev.etaSec !== undefined) job.etaSec = ev.etaSec;
          if (ev.status) job.stage = String(ev.status);
          const now = Date.now();
          if (now - lastPersistMs > 1000) {
            lastPersistMs = now;
            void persistRenderJob(job);
          }
        } catch { /* ignore malformed line */ }
      } else if (line.trim()) {
        stdoutLines.push(line);
        if (stdoutLines.length > 200) stdoutLines.shift();
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
    if (stderrText.length > 16 * 1024) stderrText = stderrText.slice(-16 * 1024);
  });

  let timeoutTimer = null;
  if (spec.timeoutMs && spec.timeoutMs > 0) {
    timeoutTimer = setTimeout(async () => {
      if (job.state === 'running') {
        job.error = `Render timed out after ${Math.round(spec.timeoutMs / 1000)}s`;
        job.state = 'error';
        job.finishedAt = Date.now();
        await killProcessTree(child.pid);
        await cleanupJobTempArtifacts(tempPath);
        await persistRenderJob(job);
      }
    }, spec.timeoutMs);
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
  }

  job.promise = new Promise((resolve, reject) => {
    child.on('error', async (err) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      job.state = job.cancelled ? 'cancelled' : 'error';
      job.error = err.message || String(err);
      job.finishedAt = Date.now();
      await cleanupJobTempArtifacts(tempPath);
      await persistRenderJob(job);
      reject(err);
    });

    child.on('close', async (code) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (stdoutPartial.trim() && !stdoutPartial.startsWith('VEKTOR_PROGRESS ')) {
        stdoutLines.push(stdoutPartial.trim());
      }

      if (job.cancelled) {
        job.state = 'cancelled';
        job.finishedAt = Date.now();
        await cleanupJobTempArtifacts(tempPath);
        await persistRenderJob(job);
        resolve(summarizeRenderJob(job));
        return;
      }

      if (job.state === 'error' && job.error) {
        await cleanupJobTempArtifacts(tempPath);
        reject(new Error(job.error));
        return;
      }

      if (code !== 0) {
        const errMsg = `Render failed (exit ${code}): ${stderrText.trim() || stdoutLines.slice(-8).join('\n')}`;
        job.state = 'error';
        job.error = errMsg;
        job.finishedAt = Date.now();
        await cleanupJobTempArtifacts(tempPath);
        await persistRenderJob(job);
        reject(new Error(errMsg));
        return;
      }

      let preserveTempOnError = false;
      try {
        // Atomic verification BEFORE replacing final outputPath!
        job.stage = 'verifying';
        const verified = await probeRenderedOutput(bins, tempPath);
        if (!verified || !verified.bytes || verified.bytes < 1024) {
          throw new Error(`Rendered temp file missing or empty: ${tempPath}`);
        }
        // Render succeeded and passed verification: NEVER delete tempPath if final rename fails!
        preserveTempOnError = true;
        await replaceFileSafely(tempPath, spec.outPath);

        const postMux = verified;
        const masterSizeMb = Math.round((postMux.bytes / (1024 * 1024)) * 100) / 100;
        const telemetrySync =
          spec.syncQaReportPath || spec.syncPostingKitPath
            ? await syncTelemetryArtifacts(spec.outPath, postMux, {
                syncQaReportPath: spec.syncQaReportPath,
                syncPostingKitPath: spec.syncPostingKitPath,
              })
            : null;

        let auditPath = null;
        let auditSizeMb = null;
        let auditResolution = null;
        if (spec.alsoExportAuditPath && bins.ffmpeg && fs.existsSync(spec.outPath)) {
          job.stage = 'audit-copy';
          const auditOut = await transcodeAuditCopy(
            bins,
            spec.outPath,
            resolveProjectPath(spec.alsoExportAuditPath),
            spec.codec
          );
          auditPath = auditOut.auditPath;
          auditSizeMb = auditOut.auditSizeMb;
          auditResolution = auditOut.auditResolution;
        }

        const finalResult = {
          jobId,
          projectPath: spec.absProj,
          outputPath: spec.outPath,
          profile: spec.profile,
          drawSafeZones: spec.drawSafeZones,
          codec: spec.codec,
          qualityQp: Number(spec.qp),
          mode: spec.mode,
          audioMode: spec.audioMode,
          loopSafeFadeMs: spec.loopSafeFadeMs,
          bytes: postMux.bytes ?? null,
          durationSec: postMux.durationSec ?? null,
          nbFrames: postMux.nbFrames ?? null,
          colorSpace: postMux.colorSpace ?? null,
          colorPrimaries: postMux.colorPrimaries ?? null,
          colorTransfer: postMux.colorTransfer ?? null,
          colorRange: postMux.colorRange ?? null,
          videoProfile: postMux.profile ?? null,
          videoLevel: postMux.level ?? null,
          lufs: postMux.lufs ?? null,
          truePeakDbtp: postMux.truePeakDbtp ?? null,
          masterSizeMb,
          auditPath,
          auditSizeMb,
          auditResolution,
          ...(telemetrySync ? { telemetrySync } : {}),
          summary: stdoutLines.join('\n').trim(),
          stderr: stderrText.trim() || undefined,
        };

        job.state = 'done';
        job.progressPct = 100;
        job.etaSec = 0;
        job.stage = 'complete';
        job.finishedAt = Date.now();
        job.result = finalResult;
        await persistRenderJob(job);
        resolve(finalResult);
      } catch (err) {
        job.state = 'error';
        job.error = err.message || String(err);
        job.finishedAt = Date.now();
        if (!preserveTempOnError) {
          await cleanupJobTempArtifacts(tempPath);
        }
        await persistRenderJob(job);
        reject(err);
      }
    });
  });

  // Prevent unhandled rejection when running asynchronously in background
  job.promise.catch(() => {});
  return job;
}

const TOOLS = [
  {
    name: 'vektor_status',
    description: 'Check Vektor binaries (vektor.exe, bench_project.exe, ffmpeg, yt-dlp, faster-whisper), live running app status, and workspace .vektor projects.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vektor_open_in_app',
    description: 'Open or live hot-reload a .vektor project directly inside the Vektor desktop app.',
    inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'] },
  },
  {
    name: 'vektor_probe_media',
    description: 'Probe a local video/audio/image file with bundled ffprobe. Accepts mediaPath (preferred) or filePath.',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string', description: 'Path to local video/audio/image file to probe.' },
        filePath: { type: 'string', description: 'Backward-compatible alias for mediaPath.' },
      },
    },
  },
  {
    name: 'vektor_inspect_project',
    description: 'Read and summarize a .vektor project (resolution, aspect, backgroundFill, captionStyle, media, tracks, clips, graphics, viewportMask, keyframes, captions, lint warnings).',
    inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'] },
  },
  {
    name: 'vektor_create_project',
    description: 'Create a new .vektor project file (supports 9:16 Shorts, 16:9, blur background fill, caption presets, auto-probing mediaPaths).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        name: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        fps: { type: 'number' },
        backgroundFill: { type: 'string', enum: ['black', 'blur'] },
        captionPreset: { type: 'string', enum: ['clean-auto', 'hormozi-pop', 'hyper-meme', 'podcast-minimal'] },
        mediaPaths: { type: 'array', items: { type: 'string' } },
        openInApp: { type: 'boolean' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_set_sequence',
    description: 'Configure sequence resolution/aspect preset (9:16, 16:9, 1:1, 4:5), fps, and backgroundFill (black or blur).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        aspectPreset: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:5'] },
        width: { type: 'number' },
        height: { type: 'number' },
        fps: { type: 'number' },
        backgroundFill: { type: 'string', enum: ['black', 'blur'] },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_apply_timeline',
    description: 'Transactional batch timeline editor: author or revise an entire multi-track project (sequence, mediaPaths, tracks including FX tracks, clips including non-destructive effect clips, graphics, keyframes, captions, captionStyle) in ONE schema-validated atomic MCP call. Auto-resolves mediaPath/mediaName->mediaId, re-probes modified files on disk, prunes stale media on mode="replace", optionally resolves onWord+offsetSec from timingsJsonPath, runs caption/safe-zone linting, and hot-reloads vektor.exe.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        name: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'patch'], description: 'Default "patch". "replace" replaces tracks/clips/captions supplied and prunes unreferenced media; "patch" upserts by clip/track id.' },
        sequence: { type: 'object', description: '{ width?, height?, fps?, aspectPreset?, backgroundFill? }' },
        mediaPaths: { type: 'array', items: { type: 'string' }, description: 'Optional local file paths to probe & register before resolving clips.' },
        timingsJsonPath: { type: 'string', description: 'Optional word/scene timings JSON path to auto-resolve clip onWord + offsetSec timestamps to exact frame-aligned startSec.' },
        tracks: { type: 'array', items: { type: 'object' } },
        clips: { type: 'array', items: { type: 'object' }, description: 'Each clip may reference mediaId, mediaName, or mediaPath, and optionally onWord + offsetSec, kenBurns:{enabled?,startScale,endScale,panX?,panY?,startPanX?,startPanY?,easing?}, kind="effect" + effect:{type,intensity,punchScale,easing}, or inline effects[]. Static images have infinite duration (no 5s loop seam).' },
        captions: { type: 'array', items: { type: 'object' } },
        captionPreset: { type: 'string', enum: ['clean-auto', 'hormozi-pop', 'hyper-meme', 'podcast-minimal'] },
        captionStyle: { type: 'object' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_setup_splitscreen',
    description: '1-Click 9:16 Streamer Split-Screen Preset (Roadmap 1.5): configures V1 (facecam panel) + V2 (native 1:1 gameplay panel) + optional V3 gold seam divider directly from a SINGLE 1440p/1080p source using pure-YUV viewportMask containment (ZERO intermediate pre-crop MP4 encodes, ONE shared D3D11VA hardware decode!).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        mediaPath: { type: 'string', description: 'Single 1440p/1080p VOD section file.' },
        facecamRect: { type: 'object', description: 'Normalized source rect { x, y, w, h } (0..1). Defaults from facecamCorner.' },
        gameplayRect: { type: 'object', description: 'Normalized source rect { x, y, w, h } (0..1). Defaults to sharp center gameplay cropping out top HUD.' },
        facecamCorner: { type: 'string', enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right'] },
        splitRatio: { type: 'number', description: 'Top facecam fraction of 1920px height (default 0.3833 = 736px facecam / 1184px gameplay).' },
        facecamZoom: { type: 'number', description: 'Optional extra facecam zoom inside panel (default 1.0).' },
        seamDivider: { description: 'Object { heightPx?: 4, color?: "#FACC15", shadowPx?: 4 } or false to disable.' },
        startSec: { type: 'number' },
        durationSec: { type: 'number' },
        sourceInSec: { type: 'number' },
        fps: { type: 'number' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'mediaPath'],
    },
  },
  {
    name: 'vektor_add_graphic',
    description: 'Add a native declarative 2x-supersampled cached graphic clip — replaces external Python Pillow scripts! Supports "pill-badge" (easeOutBack bounce pop-in), "freeze-callout" (spotlight vignette + glowing oval + arrow + accent card), "seam-divider", and "lower-third-pill" (16:9 YouTube-safe title/subtitle pill anchored bottom-left or bottom-center with >= 90px default bottom clearance).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        template: { type: 'string', enum: ['pill-badge', 'freeze-callout', 'seam-divider', 'lower-third-pill'] },
        trackId: { type: 'string', description: 'Defaults to "v3" (auto-created above V2).' },
        startSec: { type: 'number' },
        durationSec: { type: 'number' },
        name: { type: 'string' },
        pill: { type: 'object', description: '{ segments: [{ text, color }], bgColor?, borderColor?, glowColor?, yPosition, xPosition?, fontSize?, popInAnim?: true }' },
        callout: { type: 'object', description: '{ sourceClipId?, freezeAtSec?, spotlight?: { cx, cy, rx, ry, dimAlpha }, ring?: { color, glowColor?, widthPx? }, card?: { x, y, w, h, accentColor, lines: [{ text, color, size? }] }, arrow?: { from: [x,y], to: [x,y], color, widthPx? }, panelRect?: { x, y, w, h } }' },
        divider: { type: 'object', description: '{ orientation?: "horizontal", position: 0.3833, heightPx: 4, color: "#FACC15", shadowPx: 4 }' },
        lowerThird: { type: 'object', description: '{ title, subtitle?, accentColor?: "#FACC15", anchor?: "bottom-left"|"bottom-center", bottomMarginPx?: 112, bgColor?, bgAlpha?, titleColor?, subtitleColor?, marginX?, fontFamily? }' },
        title: { type: 'string', description: 'Shorthand for lowerThird.title when template="lower-third-pill".' },
        subtitle: { type: 'string', description: 'Shorthand for lowerThird.subtitle when template="lower-third-pill".' },
        accentColor: { type: 'string', description: 'Shorthand for lowerThird.accentColor when template="lower-third-pill".' },
        anchor: { type: 'string', enum: ['bottom-left', 'bottom-center'], description: 'Shorthand for lowerThird.anchor.' },
        bottomMarginPx: { type: 'number', description: 'Shorthand for lowerThird.bottomMarginPx (default 112px @ 1080p, above YouTube 90px scrubber).' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'template', 'startSec', 'durationSec'],
    },
  },
  {
    name: 'vektor_analyze_beats',
    description: 'Fast lightweight RMS speech-valley & scream-peak analyzer (Roadmap 1.3): runs in <2s using <50 MB RAM on 60s clips to locate exact ±25ms between-word cut valleys, loudness/scream peaks (for red-rage + impact-burst shake), and optional YouTube json3 word boundaries snapped to RMS valleys.',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        windowMs: { type: 'number', description: 'RMS window in ms (default 25).' },
        minValleyMs: { type: 'number', description: 'Minimum clean valley duration in ms (default 40).' },
        valleyThresholdDb: { type: 'number', description: 'Optional manual dBFS cutoff (auto-adaptive by default).' },
        screamProminenceDb: { type: 'number', description: 'dB above speech reference to flag scream peaks (default 4.8).' },
        youtubeUrl: { type: 'string', description: 'Optional YouTube URL to align word windows from json3 captions.' },
        clipStartVodSec: { type: 'number', description: 'Start timestamp of mediaPath inside the original VOD (from vektor_download_section.actualStartVodSec).' },
        json3Path: { type: 'string', description: 'Optional local .json3 subtitle path.' },
        useWhisperTiny: { type: 'boolean', description: 'Optional timeout-guarded faster-whisper tiny fallback (default false).' },
      },
      required: ['mediaPath'],
    },
  },
  {
    name: 'vektor_add_clip',
    description: 'Add a media clip, animated text overlay, or adjustment layer to a .vektor project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        kind: { type: 'string', enum: ['media', 'text', 'adjustment'] },
        mediaPath: { type: 'string' },
        trackId: { type: 'string' },
        startSec: { type: 'number' },
        durationSec: { type: 'number' },
        sourceInSec: { type: 'number' },
        textPreset: { type: 'string', enum: ['title', 'lower-third', 'minimal', 'kinetic-pop', 'typewriter'] },
        textContent: { type: 'string' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'kind'],
    },
  },
  {
    name: 'vektor_update_clip',
    description: 'Patch any clip properties (timing, speed, volume, transform/shake/shakeMode/viewportMask/blendMode/crop, kenBurns sub-pixel zoom/pan, color/LUT, transitions, chromaKey, mask, audioFx, text, graphic).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        clipId: { type: 'string' },
        patch: { type: 'object' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'clipId', 'patch'],
    },
  },
  {
    name: 'vektor_set_keyframes',
    description: 'Set or clear eased keyframes (x, y, scale, rotation, opacity) on a clip. Supports linear, easeInOut, easeOut, and easeOutBack (overshoot punch-zoom bounce!).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        clipId: { type: 'string' },
        property: { type: 'string', enum: ['x', 'y', 'scale', 'rotation', 'opacity'] },
        keyframes: { type: 'array', items: { type: 'object' } },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'clipId', 'property', 'keyframes'],
    },
  },
  {
    name: 'vektor_delete_clip',
    description: 'Delete a clip from a .vektor project (with optional magnetic V1 ripple).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        clipId: { type: 'string' },
        rippleV1: { type: 'boolean' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'clipId'],
    },
  },
  {
    name: 'vektor_set_captions',
    description: 'Set word-level or plain captions and captionStyle preset in a .vektor project, running the built-in Caption Legibility & Collision Linter (Roadmap 2.5).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        captions: { type: 'array', items: { type: 'object' } },
        captionPreset: { type: 'string', enum: ['clean-auto', 'hormozi-pop', 'hyper-meme', 'podcast-minimal'] },
        captionStylePatch: { type: 'object' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_list_sfx',
    description: 'Ensure & list 19 curated built-in royalty-free Meme/Gaming SFX (vine-boom, sub-thud, bass-drop, horror-sting, camera-shutter, record-stop, record-scratch, cricket-silence, dramatic-slap, subtle-swoosh, whoosh, pop-click, ding, bleep-censor, tension-swell, riser, slide-whistle, glitch-zap, bruh-horn) plus custom SFX.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vektor_add_sfx',
    description: 'Drop a built-in or custom Meme SFX onto an audio track (creates A2 SFX track if needed) at startSec.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        sfxId: { type: 'string' },
        startSec: { type: 'number' },
        volume: { type: 'number', description: 'Default 0.9.' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'sfxId', 'startSec'],
    },
  },
  {
    name: 'vektor_list_bgm',
    description: 'Ensure & list 5 loopable built-in royalty-free BGM beds (cheeky-indo-meme, tense-chase, deadpan-elevator, sad-violin, chill-lofi) plus custom BGM.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vektor_add_bgm',
    description: 'Add a loopable built-in or custom BGM bed onto A1 across the timeline with optional Auto-Silence-Drop (automatically mutes BGM 30ms before every Vine Boom / Bass Drop / Record Scratch on A2!).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        bgmId: { type: 'string', description: 'e.g. cheeky-indo-meme, tense-chase, deadpan-elevator, sad-violin, chill-lofi, or custom id.' },
        volume: { type: 'number', description: 'Default 0.38.' },
        startSec: { type: 'number', description: 'Default 0.' },
        durationSec: { type: 'number', description: 'Optional duration (defaults to full timeline duration, tiling cleanly if longer than 16s).' },
        autoSilenceDrop: { type: 'boolean', description: 'Default true: auto-mutes BGM around impact SFX on A2.' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'bgmId'],
    },
  },
  {
    name: 'vektor_extract_freeze_frame',
    description: 'Extract a PNG freeze frame at timeSec from a video for comedic record-scratch / dramatic B&W pauses.',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string' },
        timeSec: { type: 'number' },
        outputPath: { type: 'string' },
      },
      required: ['mediaPath', 'timeSec'],
    },
  },
  {
    name: 'vektor_fetch_vod_info',
    description: 'Inspect a YouTube or Twitch VOD URL via yt-dlp without downloading video: returns title, channel, duration, chapters, YouTube Most-Replayed heatmap peaks, and Indonesian/English subtitle availability.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
  {
    name: 'vektor_download_section',
    description: 'Upgraded VOD section downloader (Roadmap 1.1): selects 1440p60 VP9 (308) or 1080p60 H.264 (299) while BLOCKING AV1 on VCN 2.0 GPUs, inspects format metadata to GUARANTEE original-language audio (explicitly rejecting dubbed-auto tracks), and normalizes stream start PTS to 0.000 with <=10ms A/V sync in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        outputName: { type: 'string' },
        outputDir: { type: 'string', description: 'Optional absolute destination folder (defaults to <VEKTOR_WORKSPACE>/clips).' },
        prefer1440p: { type: 'boolean', description: 'Default true: selects 308 (1440p60 VP9) or fallback 299 (1080p60 H.264); blocks AV1 399/400.' },
        audioLang: { type: 'string', description: 'Default "original" (or e.g. "id", "en"). Always rejects dubbed-auto tracks.' },
        accurateTrim: { type: 'boolean', description: 'Default true: sample-accurate audio alignment to first video keyframe PTS (<= 10ms A/V sync) normalized to 0.000.' },
      },
      required: ['url', 'startSec', 'endSec'],
    },
  },
  {
    name: 'vektor_find_highlights',
    description: 'Find top funny/hype highlight moments (optimized for Indonesian streamers!) using YouTube heatmap + Indonesian hype/slang keywords OR FFmpeg audio loudness spike detection on local media.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'YouTube/Twitch URL (uses heatmap + ID captions).' },
        filePath: { type: 'string', description: 'Local video/audio file (uses FFmpeg RMS loudness spikes).' },
        clipDurationSec: { type: 'number', description: 'Target Short duration (default 35s).' },
        topN: { type: 'number', description: 'Number of candidate highlights to return (default 5).' },
      },
    },
  },
  {
    name: 'vektor_detect_silence',
    description: 'Detect silent dead-air intervals in a local media file via FFmpeg silencedetect for snappy auto jump-cuts.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        noiseDb: { type: 'number', description: 'Default -32 dB.' },
        minSilenceSec: { type: 'number', description: 'Default 0.6s.' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'vektor_auto_caption',
    description: 'Generate Indonesian-streamer-optimized word-level timed captions (prioritizing instant YouTube ID json3 subs; lightweight tiny/base faster-whisper fallback for 8 GB RAM laptops) and run the built-in caption linter.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        mediaPath: { type: 'string' },
        youtubeUrl: { type: 'string' },
        clipStartSec: { type: 'number' },
        clipEndSec: { type: 'number' },
        language: { type: 'string', description: 'Default "id".' },
        whisperModel: { type: 'string', enum: ['tiny', 'base', 'small'], description: 'Default "base" (fast on 8 GB RAM CPU; use json3 when youtubeUrl is available).' },
        captionPreset: { type: 'string', enum: ['clean-auto', 'hormozi-pop', 'hyper-meme', 'podcast-minimal'] },
        maxWordsPerCue: { type: 'number' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_apply_clip_style',
    description: 'Apply a complete Shorts editing style macro: normal-short, creator-pop, hyper-meme (easeOutBack punch-zooms, impact-burst shake, flash, meme SFX!), or gaming-splitscreen (pure-YUV viewportMask split-screen + gold seam divider).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        style: { type: 'string', enum: ['normal-short', 'creator-pop', 'hyper-meme', 'gaming-splitscreen'] },
        facecamCorner: { type: 'string', enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right'] },
        beatTimesSec: { type: 'array', items: { type: 'number' } },
        reloadInApp: { type: 'boolean' },
      },
      required: ['projectPath', 'style'],
    },
  },
  {
    name: 'vektor_publish_prep',
    description: 'Prepare viral YouTube Shorts & TikTok metadata (ID Gaming / ID Meme / Global hashtags), copy to Windows clipboard, and return Studio upload URLs + rendered MP4 path.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        videoPath: { type: 'string' },
        regionPack: { type: 'string', enum: ['id-gaming', 'id-meme', 'global'] },
        copyToClipboard: { type: 'boolean' },
      },
      required: ['title'],
    },
  },
  {
    name: 'vektor_render_project',
    description: 'Hardware-render any .vektor project to zero-drift CFR broadcast-compliant MP4 (High profile, BT.709 VUI) via Vektor Rust AMD AMF GPU engine. Uses atomic temp-file replacement, identity-transform fast-path, sub-pixel Catmull-Rom Ken Burns, same-track V2+ xfade, and process-tree orphan cleanup. Set async:true for long-form renders (>2 min) and poll progress via vektor_render_status(jobId). Supports aspect-aware profile:"audit" (1280x720 for 16:9, 720x1280 for 9:16, 720x720 for 1:1).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        outputPath: { type: 'string' },
        codec: { type: 'string', enum: ['h264_amf', 'hevc_amf', 'libx264'] },
        qualityQp: { type: 'number' },
        mode: { type: 'string', enum: ['smart', 'full', 'lossless'] },
        async: { type: 'boolean', description: 'Default false. When true, returns { jobId, tempPath, state: "running" } immediately and runs in background; poll with vektor_render_status.' },
        timeoutSec: { type: 'number', description: 'Optional timeout in seconds (default 600 for sync; 0 = unlimited for async). Terminates full process tree on timeout.' },
        audioMode: { type: 'string', enum: ['passthrough', 'encode', 'loudnorm'], description: 'Default "passthrough" (-c:a copy when untouched; falls back to encode when mixing/FX active). "loudnorm" runs 2-pass EBU R128 (I=-14, TP=-1.5, LRA=7, 256k AAC 48kHz stereo).' },
        loopSafeFadeMs: { type: 'number', description: 'Optional loop-safe hsin fade-out duration in ms (e.g. 45 -> 10ms fade-in + 45ms fade-out to exact 0.000 EOF sample).' },
        audioBitrateKbps: { type: 'number', description: 'Optional AAC bitrate override (default 256 for master, 128 for audit).' },
        profile: { type: 'string', enum: ['master', 'audit'], description: 'Default "master". "audit" renders aspect-aware 720p@30fps (1280x720 for 16:9, 720x1280 for 9:16, 720x720 for 1:1).' },
        alsoExportAuditPath: { type: 'string', description: 'Optional path to also transcode an aspect-aware 720p@30fps (-c:a copy) QC copy immediately after master render.' },
        drawSafeZones: { type: 'boolean', description: 'Default false. Burns TikTok/Shorts (9:16) or YouTube 90px bottom scrubber (16:9) safe-zone guides onto the render for QA.' },
        syncQaReportPath: { type: 'string', description: 'Optional path to qa_report.json to automatically sync final rendered MP4 telemetry.' },
        syncPostingKitPath: { type: 'string', description: 'Optional path to POSTING_KIT.md to automatically sync final rendered MP4 telemetry.' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_render_status',
    description: 'Poll progress, FPS, ETA, and final result of an async vektor_render_project job, list active/completed jobs, or cancel a running job (terminating its full bench_project + ffmpeg process tree and deleting temp artifacts).',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by vektor_render_project(async: true). Omit to list all tracked render jobs.' },
        cancel: { type: 'boolean', description: 'When true, cancels the running job and kills its entire process tree immediately.' },
      },
    },
  },
  {
    name: 'vektor_clean_dialogue',
    description: 'Crash-safe 3-pass dialogue cleanup preset for voiceover/narration on Windows: Pass 1 decodes 48 kHz WAV (+ optional adeclick), Pass 2 runs ISOLATED arnndn neural denoiser (bd.rnnn/sh.rnnn, consonant-safe default mix=0.68, preventing Windows FFmpeg exit 3221225477 crashes), Pass 3 applies highpass (80 Hz) + room de-box (-3 dB @ 380 Hz) + vocal presence (+3 dB @ 3.6 kHz) + limiter (+ optional 2-pass loudnorm and video stream-copy remux).',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: 'Source audio or video file containing dialogue.' },
        outputPath: { type: 'string', description: 'Optional destination path (defaults to <stem>_clean.wav or <stem>_clean.mp4 when remuxVideo=true).' },
        denoise: { type: 'boolean', description: 'Run isolated RNNoise arnndn pass (default true).' },
        model: { type: 'string', description: 'RNNoise model: "bd" (default, beguiling-drafter), "sh" (somnolent-hogwash), or custom .rnnn file path.' },
        mix: { type: 'number', description: 'RNNoise wet/dry mix 0..1 (default 0.68; consonant-safe range 0.60–0.75).' },
        highpassHz: { type: 'number', description: 'High-pass rumble cutoff in Hz (default 80; 0 to disable).' },
        deClick: { type: 'boolean', description: 'Run isolated adeclick pass before arnndn (default true).' },
        roomDebox: { description: 'Room de-box cut at 380 Hz: true (-3 dB, default), false (off), or numeric dB (-12..0).' },
        presence: { description: 'Vocal presence boost at 3.6 kHz: true (+3 dB, default), false (off), or numeric dB (-6..12).' },
        normalize: { type: 'boolean', description: 'Optional 2-pass EBU R128 loudness normalization (default false).' },
        targetLufs: { type: 'number', description: 'Target LUFS when normalize=true (default -16.0).' },
        targetTruePeakDbtp: { type: 'number', description: 'Target True Peak dBTP when normalize=true (default -1.5).' },
        remuxVideo: { type: 'boolean', description: 'When input has video, stream-copy video + mux cleaned AAC audio into output container (default false).' },
        projectPath: { type: 'string', description: 'Optional .vektor project to update clipId mediaId with the cleaned file.' },
        clipId: { type: 'string', description: 'Optional clip ID in projectPath to swap onto the cleaned audio/remuxed file.' },
        reloadInApp: { type: 'boolean' },
      },
      required: ['inputPath'],
    },
  },
  {
    name: 'vektor_preflight_qc',
    description: 'Zero-token deterministic broadcast, audio, sync, and visual QC gate (~3-6s, <150 MB streaming RAM). Checks High/BT.709 VUI, BS.1770-4 LUFS/4x True Peak/LRA/clipping/stereo (lrBalanceDb + L-R side-channel lrDiffRmsDb)/silence gaps/loop edge samples, optional timingsJsonPath scene cut drift & word overlaps (flat words[] or nested scenes[].words), white clip %, blackout tail frames, and hook motion MAD. Optionally syncs telemetry to qa_report.json and POSTING_KIT.md.',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string' },
        timingsJsonPath: { type: 'string', description: 'Optional scene/word timings JSON to verify per-scene cut drift and word overlap/OOB bounds.' },
        targetLufs: { type: 'number', description: 'Target integrated loudness in LUFS (default -14.0).' },
        lufsTolerance: { type: 'number', description: 'Allowed LUFS tolerance (default 1.0).' },
        maxTruePeakDbtp: { type: 'number', description: 'Maximum allowed True Peak in dBTP (default -1.0).' },
        minLrDiffRmsDb: { type: 'number', description: 'Optional minimum L-R side-channel RMS in dBFS to verify true stereo width (e.g. -40).' },
        whiteClipThreshold: { type: 'number', description: 'Luma threshold 0..255 for white clipping check (default 245).' },
        maxWhiteClipPct: { type: 'number', description: 'Fail threshold for white-clipped pixel % (default 15.0).' },
        syncQaReportPath: { type: 'string', description: 'Optional path to qa_report.json to sync final QC telemetry.' },
        syncPostingKitPath: { type: 'string', description: 'Optional path to POSTING_KIT.md to sync final QC telemetry.' },
      },
      required: ['mediaPath'],
    },
  },
  {
    name: 'vektor_contact_sheet',
    description: 'Fast vision-token-saving labeled JPEG contact sheet (~1.5-2.5s via FFmpeg multi-seek + tile). Produces ONE tiled grid with corner labels (f=N | T.TTs | lum=Y) and optional safe-zone guides (9:16 TikTok/Shorts rails OR 16:9 YouTube bottom 90px scrubber bar + 5%/10% safe boxes).',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string' },
        outputPath: { type: 'string' },
        timestampsSec: { type: 'array', items: { type: 'number' } },
        frames: { type: 'array', items: { type: 'number' } },
        cols: { type: 'number', description: 'Grid columns (default 3).' },
        tileWidth: { type: 'number', description: 'Each tile width in px (default 360).' },
        drawLabels: { type: 'boolean', description: 'Burn corner frame/time/luma label on each tile (default true).' },
        drawSafeZones: { type: 'boolean', description: 'Draw 9:16 TikTok/Shorts OR 16:9 YouTube 90px bottom scrubber + 5%/10% safe-zone guides (default false).' },
      },
      required: ['mediaPath', 'outputPath'],
    },
  },
  {
    name: 'vektor_track_motion',
    description: 'Lightweight offline 2D motion tracking (hand / face / box) tuned for Ryzen 3 5300U + 8 GB RAM (~2-3s, <150 MB RAM). Streams downscaled 480p/240p/288p frames through MediaPipe Tasks or OpenCV CSRT+LK, applies One-Euro smoothing + RDP keyframe decimation, maps source-frame coordinates to sequence canvas (including split-screen viewportMask/crop & clip speed), and bakes editable x/y (and optional scale) keyframes onto targetClipId with zero extra render cost.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        sourceClipId: { type: 'string', description: 'Underlying video clip ID to track.' },
        targetClipId: { type: 'string', description: 'Overlay clip ID (image/video/text/graphic) that receives baked keyframes.' },
        mode: { type: 'string', enum: ['hand', 'face', 'box'], description: 'Tracking engine: hand (MediaPipe Hands), face (BlazeFace), or box (OpenCV CSRT + LK fallback). Default: hand.' },
        landmark: { type: 'string', enum: ['index_tip', 'palm', 'wrist', 'thumb_tip', 'nose', 'forehead', 'center'], description: 'Anchor landmark (defaults: index_tip for hand, nose for face, center for box).' },
        handSide: { type: 'string', enum: ['auto', 'left', 'right'], description: 'Which hand to lock onto in hand mode (default auto).' },
        initBox: {
          description: 'Normalized {x,y,w,h} or [x,y,w,h] in source frame (0..1); required when mode="box".',
          oneOf: [
            { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } }, required: ['x', 'y', 'w', 'h'] },
            { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
          ],
        },
        startSec: { type: 'number', description: 'Optional timeline start override (defaults to overlap start of sourceClipId and targetClipId).' },
        durationSec: { type: 'number', description: 'Optional timeline duration override (defaults to overlap duration).' },
        offset: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'ClipTransform (-1..1) [dx, dy] offset (default [0, -0.15] for hand, [0, 0] otherwise).' },
        trackScale: { type: 'boolean', description: 'Also bake proportional scale keyframes (default false).' },
        sampleFps: { type: 'number', description: 'Tracking sample rate 5..30 fps (default 15).' },
        maxHeight: { type: 'number', description: 'Maximum decode height in px 144..720 (default 480).' },
        smoothing: { type: 'string', enum: ['low', 'medium', 'high'], description: 'One-Euro filter smoothing strength (default medium).' },
        rdpEpsilon: { type: 'number', description: 'RDP simplification tolerance 0..0.05 (default 0.004).' },
        clampToSafeZone: { type: 'boolean', description: 'Clamp baked path inside title/Shorts safe zone (default true).' },
        reloadInApp: { type: 'boolean', description: 'Hot-reload updated .vektor in live vektor.exe (default true).' },
      },
      required: ['projectPath', 'sourceClipId', 'targetClipId'],
    },
  },
  {
    name: 'vektor_add_3d_model',
    description: 'Import and place a `.glb` or `.gltf` 3D model clip onto a video track (default V2) with 3D transform, PBR lighting preset, animation playback, and turntable spin. Supported in both live WebGL2/Three.js preview and native Rust `wgpu` headless export.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        modelPath: { type: 'string', description: 'Path to local .glb or .gltf file.' },
        trackId: { type: 'string', description: 'Target video track (default v2).' },
        startSec: { type: 'number', description: 'Timeline start in seconds (default 0).' },
        durationSec: { type: 'number', description: 'Clip duration in seconds (default 5).' },
        transform: { type: 'object', description: 'Optional 3D transform {x, y, z, scale, rotX, rotY, rotation, perspectiveFov, opacity}.' },
        model3d: { type: 'object', description: 'Optional 3D config {animationName, animationSpeed, animationLoop, lightPreset, autoSpinYDegPerSec, exposure}.' },
        reloadInApp: { type: 'boolean', description: 'Sync change into live Vektor window (default true).' },
      },
      required: ['projectPath', 'modelPath'],
    },
  },
  {
    name: 'vektor_apply_preset',
    description: 'Save a clip style/2.5D/3D/keyframe setup as a reusable Motion Preset JSON, list saved presets, or apply a preset to a clip.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        action: { type: 'string', enum: ['list', 'save', 'apply'], description: 'Preset operation (default apply).' },
        clipId: { type: 'string', description: 'Target clip ID (required for save/apply).' },
        presetId: { type: 'string', description: 'Preset ID to apply or save under.' },
        presetName: { type: 'string', description: 'Human-readable name when saving a preset.' },
        reloadInApp: { type: 'boolean', description: 'Live-patch open Vektor app (default true).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'vektor_auto_reframe',
    description: 'One-click 16:9 to 9:16 Auto-Reframe: switches project resolution to 1080x1920, applies cover scaling to horizontal V1 clips, and optionally runs offline face tracking to bake smooth horizontal pan keyframes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        trackFaces: { type: 'boolean', description: 'Run offline face tracker to keep speaker centered (default true).' },
        reloadInApp: { type: 'boolean', description: 'Live-patch open Vektor app (default true).' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_sync_audio',
    description: 'Auto-align a target clip (e.g. separate mic or facecam) to a reference clip on V1 using fast normalized audio envelope cross-correlation.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        referenceClipId: { type: 'string', description: 'Reference clip ID (defaults to first V1 clip).' },
        targetClipId: { type: 'string', description: 'Target clip ID to align.' },
        maxShiftSec: { type: 'number', description: 'Max search window in seconds (default 30).' },
        reloadInApp: { type: 'boolean', description: 'Live-patch open Vektor app (default true).' },
      },
      required: ['projectPath', 'targetClipId'],
    },
  },
  {
    name: 'vektor_jump_cut_silences',
    description: 'Detects silent pauses on V1 using FFmpeg silencedetect and ripple-cuts dead air across clips and captions automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        clipId: { type: 'string', description: 'Clip to analyze (defaults to first V1 video/audio clip).' },
        noiseDb: { type: 'number', description: 'Silence threshold in dB (default -32).' },
        minDurationSec: { type: 'number', description: 'Minimum silence duration to cut in seconds (default 0.45).' },
        paddingSec: { type: 'number', description: 'Breathing room kept around speech edges (default 0.08).' },
        reloadInApp: { type: 'boolean', description: 'Live-patch open Vektor app (default true).' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'vektor_segment_subject',
    description: 'Generates an offline AI Subject Cutout alpha matte via tools/segment_subject.py (MediaPipe Selfie Segmentation) and attaches it to clip.subjectMattePath so text, graphics, or 3D models can layer behind a person.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        clipId: { type: 'string' },
        threshold: { type: 'number', description: 'Segmentation confidence threshold 0.1..0.9 (default 0.45).' },
        reloadInApp: { type: 'boolean', description: 'Live-patch open Vektor app (default true).' },
      },
      required: ['projectPath', 'clipId'],
    },
  },
  {
    name: 'vektor_export_frame',
    description: 'Exports a crisp PNG or WebP still frame / thumbnail at any timestamp from a media file or rendered output video.',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string', description: 'Source video or rendered MP4 path.' },
        outputPath: { type: 'string', description: 'Destination .png or .webp path.' },
        timeSec: { type: 'number', description: 'Timestamp in seconds (default 0).' },
        width: { type: 'number', description: 'Optional target output width (preserves aspect).' },
      },
      required: ['mediaPath', 'outputPath'],
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'vektor_status': {
      const bins = getBinaries();
      const live = await getLiveAppRuntime();
      let workspaceProjects = [];
      try {
        workspaceProjects = (await fsp.readdir(WORKSPACE))
          .filter((f) => f.toLowerCase().endsWith('.vektor'))
          .map((f) => path.join(WORKSPACE, f));
      } catch { /* ignore */ }
      return {
        workspace: WORKSPACE,
        binaries: bins,
        liveAppRunning: Boolean(live),
        liveApp: live ? { pid: live.pid, port: live.port, version: live.version, mediaCount: live.status?.mediaCount ?? 0 } : null,
        workspaceProjects,
      };
    }

    case 'vektor_open_in_app':
      return openProjectInApp(args.projectPath, true);

    case 'vektor_probe_media': {
      const targetPath = args.mediaPath || args.filePath || args.path;
      if (!targetPath) {
        throw new Error('Validation error: vektor_probe_media requires mediaPath (or filePath)');
      }
      return probeMediaFile(targetPath);
    }

    case 'vektor_inspect_project': {
      const { abs, proj } = await readProject(args.projectPath);
      const totalDurationSec = (proj.clips || []).reduce((m, c) => Math.max(m, (c.startSec || 0) + (c.durationSec || 0)), 0);
      const captionWarnings = lintProjectCaptions(proj);
      return {
        projectPath: abs,
        name: proj.name,
        width: proj.width,
        height: proj.height,
        fps: proj.fps,
        backgroundFill: proj.backgroundFill || 'black',
        captionStyle: proj.captionStyle || defaultCaptionStyle('clean-auto'),
        totalDurationSec: Math.round(totalDurationSec * 1000) / 1000,
        mediaCount: (proj.media || []).length,
        media: (proj.media || []).map((m) => ({ id: m.id, name: m.name, mediaType: m.mediaType, path: m.path, resolution: m.width ? `${m.width}x${m.height}` : null, fps: m.fps, durationSec: Math.round((m.durationSec || 0) * 1000) / 1000 })),
        tracks: (proj.tracks || []).map((t) => ({ id: t.id, name: t.name, kind: t.kind, order: t.order, muted: t.muted, hidden: t.hidden, autoSilenceDrop: Boolean(t.autoSilenceDrop) })),
        clips: (proj.clips || []).map((c) => ({
          id: c.id, trackId: c.trackId, kind: c.kind, name: c.name,
          startSec: Math.round((c.startSec || 0) * 1000) / 1000,
          durationSec: Math.round((c.durationSec || 0) * 1000) / 1000,
          sourceInSec: Math.round((c.sourceInSec || 0) * 1000) / 1000,
          speed: c.speed, volume: c.volume, muted: c.muted, transform: c.transform, lutId: c.color?.lutId,
          kenBurns: c.kenBurns || undefined,
          keyframes: Object.fromEntries(Object.entries(c.keyframes || {}).filter(([, v]) => Array.isArray(v) && v.length > 0)),
          transitionIn: c.transitionIn, transitionOut: c.transitionOut,
          chromaKey: c.chromaKey?.enabled ? c.chromaKey : undefined,
          mask: c.mask && c.mask.shape !== 'none' ? c.mask : undefined,
          audioFx: c.audioFx, text: c.text, graphic: c.graphic || undefined,
        })),
        captionsCount: (proj.captions || []).length,
        sampleCaptions: (proj.captions || []).slice(0, 5),
        captionWarnings,
      };
    }

    case 'vektor_create_project': {
      const abs = resolveProjectPath(args.projectPath);
      const media = [];
      const clips = [];
      let width = args.width || 1920;
      let height = args.height || 1080;
      let fps = args.fps || 60;
      let matchedVideo = false;
      let v1Cursor = 0;
      let a1Cursor = 0;

      for (const mp of args.mediaPaths || []) {
        const info = await probeMediaFile(mp);
        media.push(info);
        if (!matchedVideo && info.mediaType === 'video' && info.width > 0) {
          if (!args.width) width = info.width;
          if (!args.height) height = info.height;
          if (!args.fps) fps = Math.round(info.fps || 30);
          matchedVideo = true;
        }
        const isAudio = info.mediaType === 'audio';
        const isImage = info.mediaType === 'image';
        const startSec = isAudio ? a1Cursor : v1Cursor;
        clips.push({
          id: uid('clip'), trackId: isAudio ? 'a1' : 'v1', mediaId: info.id, kind: info.mediaType, name: info.name,
          startSec, durationSec: Math.max(0.25, info.durationSec), sourceInSec: 0,
          sourceDurationSec: isImage ? INFINITE_IMAGE_DURATION_SEC : Math.max(0.25, info.durationSec),
          speed: 1, volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, linkedToClipId: null,
          transform: defaultTransform(), color: defaultColorGrade(), keyframes: {}, chromaKey: defaultChromaKey(), mask: defaultMask(), audioFx: defaultAudioFx(),
          transitionIn: null, transitionOut: null, text: null, graphic: null,
        });
        if (isAudio) a1Cursor += info.durationSec;
        else v1Cursor += info.durationSec;
      }

      const proj = {
        version: 1,
        name: args.name || path.basename(abs, path.extname(abs)),
        width,
        height,
        fps,
        backgroundFill: args.backgroundFill || 'black',
        captionStyle: defaultCaptionStyle(args.captionPreset || 'clean-auto'),
        media,
        tracks: defaultTracks(),
        clips,
        markers: [],
        captions: [],
      };
      await writeProjectAtomic(abs, proj);
      const openRes = args.openInApp ? await openProjectInApp(abs, true) : null;
      return { created: abs, width, height, fps, clipCount: clips.length, openRes };
    }

    case 'vektor_set_sequence': {
      const { abs, proj } = await readProject(args.projectPath);
      const presets = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350] };
      if (args.aspectPreset && presets[args.aspectPreset]) {
        [proj.width, proj.height] = presets[args.aspectPreset];
      }
      if (args.width) proj.width = args.width;
      if (args.height) proj.height = args.height;
      if (args.fps) proj.fps = args.fps;
      if (args.backgroundFill) proj.backgroundFill = args.backgroundFill;
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      return { width: proj.width, height: proj.height, fps: proj.fps, backgroundFill: proj.backgroundFill || 'black', reloadRes };
    }

    case 'vektor_apply_timeline': {
      const abs = resolveProjectPath(args.projectPath);
      const mode = args.mode || 'patch';
      let proj;
      if (fs.existsSync(abs)) {
        proj = JSON.parse(await fsp.readFile(abs, 'utf8'));
      } else {
        proj = {
          version: 1,
          name: args.name || path.basename(abs, path.extname(abs)),
          width: 1080,
          height: 1920,
          fps: 60,
          backgroundFill: 'black',
          captionStyle: defaultCaptionStyle('hormozi-pop'),
          media: [],
          tracks: defaultTracks(),
          clips: [],
          markers: [],
          captions: [],
        };
      }
      if (args.name) proj.name = args.name;
      if (args.sequence) {
        const presets = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350] };
        if (args.sequence.aspectPreset && presets[args.sequence.aspectPreset]) {
          [proj.width, proj.height] = presets[args.sequence.aspectPreset];
        }
        if (args.sequence.width) proj.width = Number(args.sequence.width);
        if (args.sequence.height) proj.height = Number(args.sequence.height);
        if (args.sequence.fps) proj.fps = Number(args.sequence.fps);
        if (args.sequence.backgroundFill) proj.backgroundFill = args.sequence.backgroundFill;
      }

      proj.media = proj.media || [];
      proj.tracks = proj.tracks || defaultTracks();
      proj.clips = proj.clips || [];
      proj.captions = proj.captions || [];

      // Re-probe any existing cached media files that changed on disk (by size or mtimeMs/contentHash)!
      let reProbedCount = 0;
      for (let mi = 0; mi < proj.media.length; mi++) {
        const m = proj.media[mi];
        if (!m?.path || !fs.existsSync(m.path)) continue;
        try {
          const st = await fsp.stat(m.path);
          const curHash = crypto
            .createHash('sha1')
            .update(`${m.path}|${st.size}|${Math.floor(st.mtimeMs)}`)
            .digest('hex')
            .slice(0, 16);
          if (st.size !== m.fileSizeBytes || curHash !== m.contentHash) {
            const refreshed = await probeMediaFile(m.path);
            proj.media[mi] = { ...refreshed, id: m.id };
            reProbedCount++;
          }
        } catch { /* keep existing */ }
      }

      // Collect & auto-probe all media paths referenced directly in args.mediaPaths or clip.mediaPath
      const pathsToEnsure = new Set(args.mediaPaths || []);
      for (const rc of args.clips || []) {
        if (rc.mediaPath) pathsToEnsure.add(rc.mediaPath);
      }
      for (const mp of pathsToEnsure) {
        const absM = path.isAbsolute(mp) ? mp : path.resolve(WORKSPACE, mp);
        const existingIdx = proj.media.findIndex((m) => m.path.toLowerCase() === absM.toLowerCase());
        if (existingIdx < 0) {
          const info = await probeMediaFile(absM);
          proj.media.push(info);
        }
      }

      const timings = args.timingsJsonPath ? await loadTimingsFile(args.timingsJsonPath, proj.fps || 30) : null;
      const warnings = [];
      if (Array.isArray(args.tracks)) {
        const normTrack = (t) => ({
          id: t.id,
          name: t.name || t.id.toUpperCase(),
          kind: ['video', 'audio', 'text', 'fx'].includes(t.kind) ? t.kind : 'video',
          order: requireFiniteNumber(t.order, `track "${t.id}".order`, 0),
          muted: Boolean(t.muted),
          solo: Boolean(t.solo),
          hidden: Boolean(t.hidden),
          locked: Boolean(t.locked),
          volume: requireFiniteNumber(t.volume, `track "${t.id}".volume`, 1),
          pan: requireFiniteNumber(t.pan, `track "${t.id}".pan`, 0),
          autoSilenceDrop: Boolean(t.autoSilenceDrop),
        });
        if (mode === 'replace') {
          proj.tracks = args.tracks.map(normTrack);
        } else {
          for (const rawT of args.tracks) {
            const nt = normTrack(rawT);
            const idx = proj.tracks.findIndex((t) => t.id === nt.id);
            if (idx >= 0) proj.tracks[idx] = { ...proj.tracks[idx], ...nt };
            else proj.tracks.push(nt);
          }
        }
      }

      if (Array.isArray(args.clips)) {
        const normalized = args.clips.map((rc) =>
          normalizeClipObject(rc, proj.media, warnings, timings, proj.fps || 30)
        );
        // Auto-create any referenced track that does not yet exist
        for (const c of normalized) {
          if (!proj.tracks.some((t) => t.id === c.trackId)) {
            const kind = c.kind === 'audio' ? 'audio' : c.kind === 'text' ? 'text' : c.kind === 'effect' ? 'fx' : 'video';
            const order = kind === 'audio'
              ? Math.min(...proj.tracks.map((t) => t.order), 0) - 1
              : Math.max(...proj.tracks.map((t) => t.order), 0) + 1;
            proj.tracks.push({
              id: c.trackId, name: c.trackId.toUpperCase(), kind, order,
              muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false,
            });
          }
        }
        if (mode === 'replace') {
          proj.clips = normalized;
        } else {
          for (const nc of normalized) {
            const idx = proj.clips.findIndex((c) => c.id === nc.id);
            if (idx >= 0) proj.clips[idx] = nc;
            else proj.clips.push(nc);
          }
        }
      }

      // Phase 4.2: Auto-prune stale unreferenced media[] entries on mode === 'replace'
      let prunedMediaCount = 0;
      if (mode === 'replace') {
        const referencedIds = new Set(proj.clips.map((c) => c.mediaId).filter(Boolean));
        const beforeCount = proj.media.length;
        proj.media = proj.media.filter((m) => referencedIds.has(m.id));
        prunedMediaCount = beforeCount - proj.media.length;
      }

      // Check same-track overlaps on video tracks
      const byTrack = new Map();
      for (const c of proj.clips) {
        if (!['video', 'image'].includes(c.kind)) continue;
        if (!byTrack.has(c.trackId)) byTrack.set(c.trackId, []);
        byTrack.get(c.trackId).push(c);
      }
      for (const [tid, list] of byTrack.entries()) {
        list.sort((a, b) => a.startSec - b.startSec);
        for (let i = 0; i + 1 < list.length; i++) {
          const a = list[i];
          const b = list[i + 1];
          const isIntentionalDissolve =
            a.transitionOut?.kind === 'cross-dissolve' || b.transitionIn?.kind === 'cross-dissolve';
          if (!isIntentionalDissolve && a.startSec + a.durationSec > b.startSec + 0.03) {
            warnings.push(`Overlapping video clips on ${tid}: "${a.id}" (${(a.startSec + a.durationSec).toFixed(2)}s) overlaps "${b.id}" (${b.startSec.toFixed(2)}s).`);
          }
        }
      }

      if (Array.isArray(args.captions)) proj.captions = args.captions;
      if (args.captionPreset) {
        proj.captionStyle = { ...defaultCaptionStyle(args.captionPreset), ...(args.captionStyle || {}) };
      } else if (args.captionStyle) {
        proj.captionStyle = { ...(proj.captionStyle || defaultCaptionStyle('clean-auto')), ...args.captionStyle };
      }

      proj.tracks.sort((a, b) => b.order - a.order);
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp !== false ? await openProjectInApp(abs, false) : null;
      const totalDurationSec = (proj.clips || []).reduce((m, c) => Math.max(m, (c.startSec || 0) + (c.durationSec || 0)), 0);
      const captionWarnings = lintProjectCaptions(proj);

      return {
        projectPath: abs,
        mode,
        width: proj.width,
        height: proj.height,
        fps: proj.fps,
        mediaCount: proj.media.length,
        prunedMediaCount,
        reProbedCount,
        trackCount: proj.tracks.length,
        clipCount: proj.clips.length,
        captionCount: proj.captions.length,
        totalDurationSec: Math.round(totalDurationSec * 1000) / 1000,
        warnings,
        captionWarnings,
        reloadRes,
      };
    }

    case 'vektor_setup_splitscreen': {
      const abs = resolveProjectPath(args.projectPath);
      const absMedia = path.isAbsolute(args.mediaPath) ? args.mediaPath : path.resolve(WORKSPACE, args.mediaPath);
      let proj;
      if (fs.existsSync(abs)) {
        proj = JSON.parse(await fsp.readFile(abs, 'utf8'));
      } else {
        proj = {
          version: 1,
          name: path.basename(abs, path.extname(abs)),
          width: 1080,
          height: 1920,
          fps: Number(args.fps || 60),
          backgroundFill: 'black',
          captionStyle: { ...defaultCaptionStyle('hormozi-pop'), yPosition: 0.495 },
          media: [],
          tracks: defaultTracks(),
          clips: [],
          markers: [],
          captions: [],
        };
      }
      proj.width = 1080;
      proj.height = 1920;
      proj.fps = Number(args.fps || proj.fps || 60);
      proj.backgroundFill = 'black';
      proj.media = proj.media || [];
      proj.tracks = proj.tracks || defaultTracks();
      if (!proj.tracks.some((t) => t.id === 'v3')) {
        proj.tracks.push({ id: 'v3', name: 'V3', kind: 'video', order: 2, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false });
      }
      proj.tracks.sort((a, b) => b.order - a.order);

      let asset = proj.media.find((m) => m.path.toLowerCase() === absMedia.toLowerCase());
      if (!asset) {
        asset = await probeMediaFile(absMedia);
        proj.media.push(asset);
      }

      const splitRatio = Math.max(0.22, Math.min(0.55, Number(args.splitRatio ?? 736 / 1920)));
      const corner = args.facecamCorner || 'bottom-right';
      const defaultFaceRects = {
        'top-left': { x: 0.0, y: 0.0, w: 0.28, h: 0.34 },
        'top-right': { x: 0.72, y: 0.0, w: 0.28, h: 0.34 },
        'bottom-left': { x: 0.0, y: 0.66, w: 0.28, h: 0.34 },
        'bottom-right': { x: 0.72, y: 0.66, w: 0.28, h: 0.34 },
      };
      const faceRect = args.facecamRect || defaultFaceRects[corner] || defaultFaceRects['bottom-right'];
      // Default gameplay rect crops sharp 1:1 center 1080x1184 from 2560x1440 (skipping top HUD!)
      const defaultGameW = asset.width > 1080 ? Math.min(0.75, 1080 / asset.width) : 0.65;
      const defaultGameH = asset.height > 1184 ? Math.min(0.92, 1184 / asset.height) : 0.88;
      const gameRect = args.gameplayRect || {
        x: Math.round(((1 - defaultGameW) * 0.5) * 10000) / 10000,
        y: Math.round((Math.min(0.10, (1 - defaultGameH) * 0.55)) * 10000) / 10000,
        w: Math.round(defaultGameW * 10000) / 10000,
        h: Math.round(defaultGameH * 10000) / 10000,
      };

      const startSec = Math.max(0, Number(args.startSec ?? 0));
      const sourceInSec = Math.max(0, Number(args.sourceInSec ?? 0));
      const durationSec = Math.max(0.25, Number(args.durationSec ?? Math.max(0.25, asset.durationSec - sourceInSec)));

      const facePanel = { x: 0, y: 0, w: 1, h: splitRatio };
      const gamePanel = { x: 0, y: splitRatio, w: 1, h: 1 - splitRatio };

      const faceTransform = computeSplitPanelTransform(asset.width || 2560, asset.height || 1440, 1080, 1920, faceRect, facePanel, Number(args.facecamZoom ?? 1.0));
      const gameTransform = computeSplitPanelTransform(asset.width || 2560, asset.height || 1440, 1080, 1920, gameRect, gamePanel, 1.0);

      const faceClip = {
        id: uid('face'),
        trackId: 'v1',
        mediaId: asset.id,
        kind: 'video',
        name: `${asset.name} (Facecam)`,
        startSec,
        durationSec,
        sourceInSec,
        sourceDurationSec: asset.durationSec,
        speed: 1,
        volume: 1,
        muted: true,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: null,
        transform: faceTransform,
        color: defaultColorGrade(),
        keyframes: {},
        chromaKey: defaultChromaKey(),
        mask: defaultMask(),
        audioFx: defaultAudioFx(),
        transitionIn: null,
        transitionOut: null,
        text: null,
        graphic: null,
      };

      const gameClip = {
        id: uid('game'),
        trackId: 'v2',
        mediaId: asset.id,
        kind: 'video',
        name: `${asset.name} (Gameplay)`,
        startSec,
        durationSec,
        sourceInSec,
        sourceDurationSec: asset.durationSec,
        speed: 1,
        volume: 1,
        muted: false,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: null,
        transform: gameTransform,
        color: defaultColorGrade(),
        keyframes: {},
        chromaKey: defaultChromaKey(),
        mask: defaultMask(),
        audioFx: { ...defaultAudioFx(), normalize: true, highpassHz: 85 },
        transitionIn: null,
        transitionOut: null,
        text: null,
        graphic: null,
      };

      proj.clips = (proj.clips || []).filter((c) => !['v1', 'v2'].includes(c.trackId));
      proj.clips.push(faceClip, gameClip);

      let dividerClipId = null;
      if (args.seamDivider !== false) {
        const divCfg = typeof args.seamDivider === 'object' && args.seamDivider ? args.seamDivider : {};
        const divClip = {
          id: uid('seam'),
          trackId: 'v3',
          mediaId: null,
          kind: 'graphic',
          name: 'Gold Seam Divider',
          startSec,
          durationSec,
          sourceInSec: 0,
          sourceDurationSec: 3600,
          speed: 1,
          volume: 1,
          muted: true,
          fadeInSec: 0,
          fadeOutSec: 0,
          linkedToClipId: null,
          transform: defaultTransform(),
          color: defaultColorGrade(),
          keyframes: {},
          chromaKey: defaultChromaKey(),
          mask: defaultMask(),
          audioFx: defaultAudioFx(),
          transitionIn: null,
          transitionOut: null,
          text: null,
          graphic: {
            template: 'seam-divider',
            divider: {
              orientation: 'horizontal',
              position: Math.round(splitRatio * 10000) / 10000,
              heightPx: Number(divCfg.heightPx ?? 4),
              color: divCfg.color || '#FACC15',
              shadowPx: Number(divCfg.shadowPx ?? 4),
            },
          },
        };
        proj.clips.push(divClip);
        dividerClipId = divClip.id;
      }

      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp !== false ? await openProjectInApp(abs, false) : null;
      return {
        projectPath: abs,
        sourceMedia: `${asset.name} (${asset.width}x${asset.height}@${asset.fps}fps)`,
        zeroIntermediateEncodes: true,
        sharedSingleD3d11vaDecode: true,
        splitRatio: Math.round(splitRatio * 10000) / 10000,
        facecamClipId: faceClip.id,
        gameplayClipId: gameClip.id,
        seamDividerClipId: dividerClipId,
        facecamPanelPx: `1080x${Math.round(1920 * splitRatio)}`,
        gameplayPanelPx: `1080x${Math.round(1920 * (1 - splitRatio))}`,
        reloadRes,
      };
    }

    case 'vektor_add_graphic': {
      const { abs, proj } = await readProject(args.projectPath);
      proj.tracks = proj.tracks || defaultTracks();
      proj.clips = proj.clips || [];
      const trackId = args.trackId || 'v3';
      if (!proj.tracks.some((t) => t.id === trackId)) {
        const maxOrder = Math.max(...proj.tracks.map((t) => t.order), 1);
        proj.tracks.push({
          id: trackId, name: trackId.toUpperCase(), kind: 'video', order: maxOrder + 1,
          muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false,
        });
        proj.tracks.sort((a, b) => b.order - a.order);
      }

      const template = args.template;
      let graphic;
      let defaultName;
      if (template === 'pill-badge') {
        const p = args.pill || {};
        graphic = {
          template: 'pill-badge',
          pill: {
            segments: Array.isArray(p.segments) && p.segments.length > 0 ? p.segments : [{ text: 'VEKTOR PILL', color: '#FACC15' }],
            bgColor: p.bgColor || '#131722',
            bgAlpha: p.bgAlpha !== undefined ? Number(p.bgAlpha) : 0.95,
            borderColor: p.borderColor || '#FACC15',
            borderWidthPx: Number(p.borderWidthPx ?? 5),
            glowColor: p.glowColor !== undefined ? p.glowColor : '#FF5436',
            yPosition: Number(p.yPosition ?? 0.3833),
            xPosition: Number(p.xPosition ?? 0.5),
            fontSize: Number(p.fontSize ?? 0),
            fontFamily: p.fontFamily || 'Arial Black',
            popInAnim: p.popInAnim !== false,
          },
        };
        defaultName = (graphic.pill.segments.map((s) => s.text).join(' ')).slice(0, 28) || 'Pill Badge';
      } else if (template === 'freeze-callout') {
        const co = args.callout || {};
        graphic = {
          template: 'freeze-callout',
          callout: {
            sourceClipId: co.sourceClipId || null,
            freezeAtSec: co.freezeAtSec !== undefined ? Number(co.freezeAtSec) : null,
            spotlight: co.spotlight ? { cx: Number(co.spotlight.cx), cy: Number(co.spotlight.cy), rx: Number(co.spotlight.rx), ry: Number(co.spotlight.ry), dimAlpha: Number(co.spotlight.dimAlpha ?? 0.58) } : null,
            ring: co.ring ? { color: co.ring.color || '#FACC15', glowColor: co.ring.glowColor || '#FF5436', widthPx: Number(co.ring.widthPx ?? 8) } : null,
            card: co.card ? {
              x: Number(co.card.x), y: Number(co.card.y), w: Number(co.card.w), h: Number(co.card.h),
              bgColor: co.card.bgColor || '#10141E', borderColor: co.card.borderColor || '#FACC15',
              accentColor: co.card.accentColor || '#FF5436', fontFamily: co.card.fontFamily || 'Arial Black',
              lines: Array.isArray(co.card.lines) ? co.card.lines : [],
            } : null,
            arrow: co.arrow ? { from: co.arrow.from, to: co.arrow.to, color: co.arrow.color || '#FACC15', widthPx: Number(co.arrow.widthPx ?? 10) } : null,
            panelRect: co.panelRect || null,
          },
        };
        defaultName = (graphic.callout.card?.lines?.[0]?.text || 'Freeze Callout').slice(0, 28);
      } else if (template === 'lower-third-pill') {
        const ltRaw = {
          ...(args.lowerThird || {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.subtitle !== undefined ? { subtitle: args.subtitle } : {}),
          ...(args.accentColor !== undefined ? { accentColor: args.accentColor } : {}),
          ...(args.anchor !== undefined ? { anchor: args.anchor } : {}),
          ...(args.bottomMarginPx !== undefined ? { bottomMarginPx: args.bottomMarginPx } : {}),
        };
        const lowerThird = normalizeLowerThirdGraphic(ltRaw);
        graphic = { template: 'lower-third-pill', lowerThird };
        defaultName = lowerThird.title.slice(0, 28) || 'Lower-Third Pill';
      } else {
        const d = args.divider || {};
        graphic = {
          template: 'seam-divider',
          divider: {
            orientation: d.orientation || 'horizontal',
            position: Number(d.position ?? 0.3833),
            heightPx: Number(d.heightPx ?? 4),
            color: d.color || '#FACC15',
            shadowPx: Number(d.shadowPx ?? 4),
          },
        };
        defaultName = 'Seam Divider';
      }

      const clip = {
        id: uid('gfx'),
        trackId,
        mediaId: null,
        kind: 'graphic',
        name: args.name || defaultName,
        startSec: Math.max(0, Number(args.startSec ?? 0)),
        durationSec: Math.max(0.1, Number(args.durationSec ?? 3.0)),
        sourceInSec: 0,
        sourceDurationSec: 3600,
        speed: 1,
        volume: 1,
        muted: true,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: null,
        transform: defaultTransform(),
        color: defaultColorGrade(),
        keyframes: {},
        chromaKey: defaultChromaKey(),
        mask: defaultMask(),
        audioFx: defaultAudioFx(),
        transitionIn: null,
        transitionOut: null,
        text: null,
        graphic,
      };

      proj.clips.push(clip);
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp !== false ? await openProjectInApp(abs, false) : null;
      const captionWarnings = lintProjectCaptions(proj);
      return {
        addedClipId: clip.id,
        template,
        trackId,
        startSec: clip.startSec,
        durationSec: clip.durationSec,
        rendered2xCachedOnExport: true,
        captionWarnings,
        reloadRes,
      };
    }

    case 'vektor_analyze_beats': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      return analyzeBeatsFast(bins, args);
    }

    case 'vektor_add_clip': {
      const { abs, proj } = await readProject(args.projectPath);
      proj.media = proj.media || [];
      proj.clips = proj.clips || [];
      let newClip;
      if (args.kind === 'text') {
        const style = buildTextPreset(args.textPreset || 'title', args.textContent);
        newClip = {
          id: uid('txt'), trackId: args.trackId || 't1', mediaId: null, kind: 'text', name: style.content.slice(0, 24),
          startSec: args.startSec ?? 0, durationSec: args.durationSec ?? 4.0, sourceInSec: 0, sourceDurationSec: 600,
          speed: 1, volume: 1, muted: true, fadeInSec: 0, fadeOutSec: 0, linkedToClipId: null,
          transform: defaultTransform(), color: defaultColorGrade(), keyframes: {}, transitionIn: null, transitionOut: null, text: style, graphic: null,
        };
      } else if (args.kind === 'adjustment') {
        newClip = {
          id: uid('adj'), trackId: args.trackId || 'v2', mediaId: null, kind: 'adjustment', name: 'Adjustment Layer',
          startSec: args.startSec ?? 0, durationSec: args.durationSec ?? 5.0, sourceInSec: 0, sourceDurationSec: 3600,
          speed: 1, volume: 1, muted: true, fadeInSec: 0, fadeOutSec: 0, linkedToClipId: null,
          transform: defaultTransform(), color: defaultColorGrade(), keyframes: {}, chromaKey: defaultChromaKey(), mask: defaultMask(), audioFx: defaultAudioFx(),
          transitionIn: null, transitionOut: null, text: null, graphic: null,
        };
      } else {
        if (!args.mediaPath) throw new Error('mediaPath is required when kind=media');
        const absMedia = path.isAbsolute(args.mediaPath) ? args.mediaPath : path.resolve(WORKSPACE, args.mediaPath);
        let asset = proj.media.find((m) => m.path.toLowerCase() === absMedia.toLowerCase());
        if (!asset) {
          asset = await probeMediaFile(absMedia);
          proj.media.push(asset);
        }
        const trackId = args.trackId || (asset.mediaType === 'audio' ? 'a1' : 'v1');
        const trackTail = proj.clips.filter((c) => c.trackId === trackId).reduce((m, c) => Math.max(m, (c.startSec || 0) + (c.durationSec || 0)), 0);
        const isImage = asset.mediaType === 'image';
        newClip = {
          id: uid('clip'), trackId, mediaId: asset.id, kind: asset.mediaType, name: asset.name,
          startSec: args.startSec !== undefined ? args.startSec : trackTail,
          durationSec: args.durationSec ?? (isImage ? 5.0 : Math.max(0.25, asset.durationSec)),
          sourceInSec: args.sourceInSec ?? 0,
          sourceDurationSec: isImage ? INFINITE_IMAGE_DURATION_SEC : Math.max(0.25, asset.durationSec),
          speed: 1, volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, linkedToClipId: null,
          transform: defaultTransform(), color: defaultColorGrade(), keyframes: {}, chromaKey: defaultChromaKey(), mask: defaultMask(), audioFx: defaultAudioFx(),
          transitionIn: null, transitionOut: null, text: null, graphic: null,
        };
      }
      proj.clips.push(newClip);
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      return { addedClipId: newClip.id, trackId: newClip.trackId, startSec: newClip.startSec, durationSec: newClip.durationSec, reloadRes };
    }

    case 'vektor_update_clip': {
      const { abs, proj } = await readProject(args.projectPath);
      const idx = (proj.clips || []).findIndex((c) => c.id === args.clipId);
      if (idx < 0) throw new Error(`Clip not found: ${args.clipId}`);
      const c = proj.clips[idx];
      const p = args.patch || {};
      const mergeObj = (base, patchObj) => (patchObj ? { ...(base || {}), ...patchObj } : base);
      proj.clips[idx] = {
        ...c, ...p,
        transform: p.transform ? mergeObj(c.transform || defaultTransform(), p.transform) : c.transform,
        color: p.color ? mergeObj(c.color || defaultColorGrade(), p.color) : c.color,
        kenBurns: p.kenBurns === null
          ? undefined
          : p.kenBurns
            ? normalizeKenBurns({ ...(c.kenBurns || {}), ...p.kenBurns }, `clip "${c.id}".kenBurns`)
            : c.kenBurns,
        chromaKey: p.chromaKey ? mergeObj(c.chromaKey || defaultChromaKey(), p.chromaKey) : c.chromaKey,
        mask: p.mask ? mergeObj(c.mask || defaultMask(), p.mask) : c.mask,
        audioFx: p.audioFx ? mergeObj(c.audioFx || defaultAudioFx(), p.audioFx) : c.audioFx,
        text: p.text ? mergeObj(c.text || buildTextPreset('title'), p.text) : c.text,
        graphic: p.graphic ? mergeObj(c.graphic || {}, p.graphic) : c.graphic,
        model3d: p.model3d === null ? null : p.model3d ? mergeObj(c.model3d || {}, p.model3d) : c.model3d,
        speedRamp: Array.isArray(p.speedRamp) ? p.speedRamp : c.speedRamp,
        audioReactive: Array.isArray(p.audioReactive) ? p.audioReactive : c.audioReactive,
        subjectMattePath: p.subjectMattePath !== undefined ? p.subjectMattePath : c.subjectMattePath,
      };
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp !== false ? await patchTimelineInApp(proj, abs, `Updated ${args.clipId}`) : null;
      return { updatedClipId: args.clipId, reloadRes };
    }

    case 'vektor_set_keyframes': {
      const { abs, proj } = await readProject(args.projectPath);
      const clip = (proj.clips || []).find((c) => c.id === args.clipId);
      if (!clip) throw new Error(`Clip not found: ${args.clipId}`);
      const VALID_KF_PROPS = ['x', 'y', 'z', 'scale', 'rotation', 'rotX', 'rotY', 'opacity', 'volume', 'pan'];
      if (!VALID_KF_PROPS.includes(args.property)) {
        throw new Error(`Validation error: invalid keyframe property "${args.property}" (must be one of ${VALID_KF_PROPS.join(', ')})`);
      }
      if (!Array.isArray(args.keyframes)) {
        throw new Error('Validation error: "keyframes" must be an array');
      }
      clip.keyframes = clip.keyframes || {};
      const kfs = args.keyframes
        .map((k, ki) => parseKeyframeItem(k, `keyframes[${ki}] on clip "${args.clipId}".${args.property}`))
        .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
      if (kfs.length === 0) delete clip.keyframes[args.property];
      else clip.keyframes[args.property] = kfs;
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp !== false ? await patchTimelineInApp(proj, abs, `Keyframed ${args.property}`) : null;
      return { clipId: args.clipId, property: args.property, keyframeCount: kfs.length, keyframes: kfs, reloadRes };
    }

    case 'vektor_delete_clip': {
      const { abs, proj } = await readProject(args.projectPath);
      const before = (proj.clips || []).length;
      let next = (proj.clips || []).filter((c) => c.id !== args.clipId);
      if (next.length === before) throw new Error(`Clip not found: ${args.clipId}`);
      if (args.rippleV1) next = applyMagneticV1(next);
      proj.clips = next;
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      return { deletedClipId: args.clipId, remainingClips: next.length, reloadRes };
    }

    case 'vektor_set_captions': {
      const { abs, proj } = await readProject(args.projectPath);
      if (Array.isArray(args.captions)) proj.captions = args.captions;
      if (args.captionPreset) {
        proj.captionStyle = { ...defaultCaptionStyle(args.captionPreset), ...(args.captionStylePatch || {}) };
      } else if (args.captionStylePatch) {
        proj.captionStyle = { ...(proj.captionStyle || defaultCaptionStyle('clean-auto')), ...args.captionStylePatch };
      }
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      const captionWarnings = lintProjectCaptions(proj);
      return { captionCount: (proj.captions || []).length, captionStyle: proj.captionStyle, captionWarnings, reloadRes };
    }

    case 'vektor_list_sfx':
      return ensureAndListSfx();

    case 'vektor_add_sfx': {
      const { assets } = await ensureAndListSfx();
      const sfx = assets.find((a) => a.id === args.sfxId || a.name.toLowerCase() === String(args.sfxId).toLowerCase());
      if (!sfx) throw new Error(`SFX not found: ${args.sfxId}. Available: ${assets.map((a) => a.id).join(', ')}`);
      const { abs, proj } = await readProject(args.projectPath);
      proj.media = proj.media || [];
      proj.tracks = proj.tracks || defaultTracks();
      proj.clips = proj.clips || [];

      if (!proj.tracks.some((t) => t.id === 'a2')) {
        proj.tracks.push({ id: 'a2', name: 'A2 (SFX)', kind: 'audio', order: -2, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false });
      }
      let asset = proj.media.find((m) => m.path.toLowerCase() === sfx.path.toLowerCase());
      if (!asset) {
        asset = await probeMediaFile(sfx.path);
        proj.media.push(asset);
      }
      const clip = {
        id: uid('sfx'), trackId: 'a2', mediaId: asset.id, kind: 'audio', name: sfx.name,
        startSec: Math.max(0, Number(args.startSec || 0)), durationSec: asset.durationSec, sourceInSec: 0, sourceDurationSec: asset.durationSec,
        speed: 1, volume: args.volume ?? 0.9, muted: false, fadeInSec: 0, fadeOutSec: 0.04, linkedToClipId: null,
        transform: defaultTransform(), color: defaultColorGrade(), keyframes: {}, audioFx: defaultAudioFx(), transitionIn: null, transitionOut: null, text: null, graphic: null,
      };
      proj.clips.push(clip);
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      return { addedClipId: clip.id, sfx: sfx.id, startSec: clip.startSec, trackId: 'a2', reloadRes };
    }

    case 'vektor_list_bgm':
      return ensureAndListBgm();

    case 'vektor_add_bgm': {
      const { assets } = await ensureAndListBgm();
      const bgm = assets.find((a) => a.id === args.bgmId || a.name.toLowerCase() === String(args.bgmId).toLowerCase());
      if (!bgm) throw new Error(`BGM not found: ${args.bgmId}. Available: ${assets.map((a) => a.id).join(', ')}`);
      const { abs, proj } = await readProject(args.projectPath);
      proj.media = proj.media || [];
      proj.tracks = proj.tracks || defaultTracks();
      proj.clips = proj.clips || [];

      let a1 = proj.tracks.find((t) => t.id === 'a1');
      if (!a1) {
        a1 = { id: 'a1', name: 'A1 (BGM)', kind: 'audio', order: -1, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: true };
        proj.tracks.push(a1);
      }
      if (args.autoSilenceDrop !== false) a1.autoSilenceDrop = true;

      let asset = proj.media.find((m) => m.path.toLowerCase() === bgm.path.toLowerCase());
      if (!asset) {
        asset = await probeMediaFile(bgm.path);
        proj.media.push(asset);
      }

      const timelineDur = (proj.clips || []).reduce((m, c) => Math.max(m, (c.startSec || 0) + (c.durationSec || 0)), 0);
      const startSec = Math.max(0, Number(args.startSec ?? 0));
      const totalWanted = Math.max(0.5, Number(args.durationSec ?? (timelineDur > 0.5 ? timelineDur - startSec : asset.durationSec)));
      const vol = args.volume !== undefined ? Number(args.volume) : 0.38;

      const addedClipIds = [];
      let cursor = startSec;
      let remaining = totalWanted;
      while (remaining > 0.05) {
        const segDur = Math.min(remaining, asset.durationSec);
        const clip = {
          id: uid('bgm'),
          trackId: 'a1',
          mediaId: asset.id,
          kind: 'audio',
          name: bgm.name,
          startSec: Math.round(cursor * 1000) / 1000,
          durationSec: Math.round(segDur * 1000) / 1000,
          sourceInSec: 0,
          sourceDurationSec: asset.durationSec,
          speed: 1,
          volume: vol,
          muted: false,
          fadeInSec: cursor === startSec ? 0.15 : 0.04,
          fadeOutSec: remaining <= asset.durationSec + 0.05 ? 0.35 : 0.04,
          linkedToClipId: null,
          transform: defaultTransform(),
          color: defaultColorGrade(),
          keyframes: {},
          audioFx: defaultAudioFx(),
          transitionIn: null,
          transitionOut: null,
          text: null,
          graphic: null,
        };
        proj.clips.push(clip);
        addedClipIds.push(clip.id);
        cursor += segDur;
        remaining -= segDur;
      }

      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      return { bgm: bgm.id, trackId: 'a1', autoSilenceDrop: Boolean(a1.autoSilenceDrop), addedClipIds, totalDurationSec: totalWanted, reloadRes };
    }

    case 'vektor_extract_freeze_frame': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      const src = path.isAbsolute(args.mediaPath) ? args.mediaPath : path.resolve(WORKSPACE, args.mediaPath);
      const outDir = path.join(WORKSPACE, 'clips');
      await fsp.mkdir(outDir, { recursive: true });
      const outPath = args.outputPath ? resolveProjectPath(args.outputPath) : path.join(outDir, `freeze_${Math.round(args.timeSec * 100)}.png`);
      await execFileAsync(bins.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(args.timeSec), '-i', src, '-frames:v', '1', outPath], { windowsHide: true });
      return { freezeFramePath: outPath, timeSec: args.timeSec };
    }

    case 'vektor_fetch_vod_info': {
      const bins = getBinaries();
      if (!bins.ytDlp) throw new Error('yt-dlp.exe not installed. Run scripts/setup-clipping-tools.ps1 first.');
      const { stdout } = await execFileAsync(
        bins.ytDlp,
        ['--dump-single-json', '--skip-download', '--no-warnings', '--no-playlist', args.url],
        { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }
      );
      const info = JSON.parse(stdout);
      const heatmap = (info.heatmap || [])
        .map((h) => ({ startSec: Math.round(h.start_time * 10) / 10, endSec: Math.round(h.end_time * 10) / 10, score: Math.round(h.value * 1000) / 1000 }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 10);
      const subLangs = Object.keys(info.subtitles || {});
      const autoSubLangs = Object.keys(info.automatic_captions || {});
      const hasIndonesianSubs = subLangs.some((l) => l.startsWith('id')) || autoSubLangs.some((l) => l.startsWith('id'));
      return {
        title: info.title,
        channel: info.channel || info.uploader,
        durationSec: info.duration,
        language: info.language || null,
        webpageUrl: info.webpage_url || args.url,
        hasIndonesianSubs,
        availableSubs: subLangs.slice(0, 10),
        hasHeatmap: heatmap.length > 0,
        topHeatmapPeaks: heatmap,
        chapters: (info.chapters || []).slice(0, 20),
      };
    }

    case 'vektor_download_section': {
      const bins = getBinaries();
      if (!bins.ytDlp) throw new Error('yt-dlp.exe not installed.');
      if (!bins.ffmpeg || !bins.ffprobe) throw new Error('ffmpeg.exe / ffprobe.exe not found.');

      const clipsDir = args.outputDir ? resolveProjectPath(args.outputDir) : path.join(WORKSPACE, 'clips');
      await fsp.mkdir(clipsDir, { recursive: true });
      const startSec = Math.max(0, Number(args.startSec));
      const endSec = Math.max(startSec + 0.5, Number(args.endSec));
      const reqDur = endSec - startSec;
      const safeName = (args.outputName || `clip_${Math.round(startSec)}_${Math.round(endSec)}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      const outPath = path.join(clipsDir, `${safeName}.mp4`);
      const prefer1440p = args.prefer1440p !== false;
      const audioLang = args.audioLang || 'original';
      const accurateTrim = args.accurateTrim !== false;

      // 1. Inspect format metadata FIRST via `yt-dlp -J` to block AV1 (399/400) & reject dubbed-auto audio!
      const metaArgs = ['--dump-single-json', '--skip-download', '--no-warnings', '--no-playlist'];
      if (prefer1440p) metaArgs.push('--js-runtimes', 'node');
      metaArgs.push(args.url);
      const { stdout: metaOut } = await execFileAsync(bins.ytDlp, metaArgs, {
        windowsHide: true,
        timeout: 60_000,
        maxBuffer: 24 * 1024 * 1024,
      });
      const info = JSON.parse(metaOut);
      const sel = selectSafeVodFormats(info, { prefer1440p, audioLang });

      const tmpDir = path.join(os.tmpdir(), `vektor_dl_${Date.now()}_${process.pid}`);
      await fsp.mkdir(tmpDir, { recursive: true });
      let method = 'direct-dash-pts-aligned';
      let actualStartVodSec = startSec;

      try {
        const canDirectDash =
          accurateTrim &&
          sel.videoFmt?.url &&
          sel.audioFmt?.url &&
          !String(sel.videoFmt.protocol || '').includes('m3u8') &&
          !String(sel.audioFmt.protocol || '').includes('m3u8');

        let directOk = false;
        if (canDirectDash) {
          try {
            const buildHeadersArg = (hdrs) => {
              if (!hdrs) return null;
              return Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
            };
            const vHdr = buildHeadersArg(sel.videoFmt.http_headers || info.http_headers);
            const aHdr = buildHeadersArg(sel.audioFmt.http_headers || info.http_headers);
            const tmpVid = path.join(tmpDir, 'vid.mkv');
            const tmpAud = path.join(tmpDir, 'aud.m4a');

            // Step A: Stream-copy video with -copyts so we read the EXACT preceding VP9/H264 keyframe VOD PTS!
            const vArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
            if (vHdr) vArgs.push('-headers', vHdr);
            vArgs.push('-ss', startSec.toFixed(3), '-t', reqDur.toFixed(3), '-i', sel.videoFmt.url, '-copyts', '-c:v', 'copy', '-an', tmpVid);
            await execFileAsync(bins.ffmpeg, vArgs, { windowsHide: true, timeout: 180_000 });

            // Read exact first video packet PTS in original VOD timeline
            const { stdout: pktJson } = await execFileAsync(
              bins.ffprobe,
              ['-v', 'quiet', '-select_streams', 'v:0', '-read_intervals', '%+#3', '-show_packets', '-show_entries', 'packet=pts_time:format=duration', '-print_format', 'json', tmpVid],
              { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
            );
            const pktParsed = JSON.parse(pktJson);
            const firstPts = parseFloat(pktParsed.packets?.[0]?.pts_time ?? '');
            const vMeta = await probeStreamStartPts(bins.ffprobe, tmpVid);
            actualStartVodSec = Number.isFinite(firstPts) && firstPts >= 0 ? firstPts : (vMeta.vStart > 0 ? vMeta.vStart : startSec);
            const actualVidDur = Math.max(reqDur, vMeta.vDur || vMeta.formatDur || reqDur);

            // Step B: Sample-accurate audio aligned to exact `actualStartVodSec` (zero 5.965s keyframe drift!)
            const aPreSeek = Math.max(0, actualStartVodSec - 0.5);
            const aFineTrim = Math.max(0, actualStartVodSec - aPreSeek);
            const aArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
            if (aHdr) aArgs.push('-headers', aHdr);
            aArgs.push(
              '-ss', aPreSeek.toFixed(4),
              '-t', (actualVidDur + aFineTrim + 0.5).toFixed(4),
              '-i', sel.audioFmt.url,
              '-ss', aFineTrim.toFixed(4),
              '-t', actualVidDur.toFixed(4),
              '-vn', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
              tmpAud
            );
            await execFileAsync(bins.ffmpeg, aArgs, { windowsHide: true, timeout: 120_000 });

            // Step C: Normalize tmpVid timestamps to exact 0.000 (stream-copy, ~5ms), then mux with sample-accurate tmpAud!
            const tmpVidZero = path.join(tmpDir, 'vid_zero.mkv');
            await execFileAsync(
              bins.ffmpeg,
              [
                '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
                '-i', tmpVid, '-c:v', 'copy', '-avoid_negative_ts', 'make_zero', tmpVidZero,
              ],
              { windowsHide: true, timeout: 60_000 }
            );
            await execFileAsync(
              bins.ffmpeg,
              [
                '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
                '-i', tmpVidZero, '-i', tmpAud,
                '-map', '0:v:0', '-map', '1:a:0',
                '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-shortest',
                '-movflags', '+faststart', outPath,
              ],
              { windowsHide: true, timeout: 60_000 }
            );
            directOk = fs.existsSync(outPath) && fs.statSync(outPath).size > 4096;
          } catch {
            directOk = false;
          }
        }

        if (!directOk) {
          // Resilient fallback: yt-dlp --download-sections using exact validated non-AV1 & original-audio format IDs!
          method = 'yt-dlp-validated-formats';
          const section = `*${startSec.toFixed(2)}-${endSec.toFixed(2)}`;
          const rawOut = path.join(tmpDir, 'raw_section.mp4');
          const fmtExpr =
            sel.videoFmt && sel.audioFmt
              ? `${sel.videoFmt.format_id}+${sel.audioFmt.format_id}`
              : prefer1440p
                ? '308+140/bv*[height<=1440][vcodec!=av01][vcodec^=vp9]+ba[ext=m4a]/bv*[height<=1440][vcodec!=av01][vcodec^=avc]+ba[ext=m4a]/b[vcodec!=av01]'
                : '299+140/bv*[height<=1080][vcodec!=av01][vcodec^=avc]+ba[ext=m4a]/b[vcodec!=av01]';
          const dlArgs = ['--no-warnings', '--no-playlist', '--force-overwrites'];
          if (prefer1440p) dlArgs.push('--js-runtimes', 'node');
          dlArgs.push('--download-sections', section, '-f', fmtExpr, '--merge-output-format', 'mp4', '--ffmpeg-location', path.dirname(bins.ffmpeg), '-o', rawOut, args.url);
          await execFileAsync(bins.ytDlp, dlArgs, { windowsHide: true, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 });

          if (accurateTrim) {
            const pts = await probeStreamStartPts(bins.ffprobe, rawOut);
            const offset = pts.aStart - pts.vStart;
            const normArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', rawOut];
            if (Math.abs(offset) > 0.015) {
              // Trim leading desynced pad so output begins cleanly synced at 0.000
              const cut = Math.max(0, offset);
              normArgs.push('-ss', cut.toFixed(4));
              actualStartVodSec = startSec;
            }
            normArgs.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', outPath);
            await execFileAsync(bins.ffmpeg, normArgs, { windowsHide: true, timeout: 90_000 });
          } else {
            await fsp.copyFile(rawOut, outPath);
          }
        }
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      const probed = await probeMediaFile(outPath);
      const finalPts = await probeStreamStartPts(bins.ffprobe, outPath);
      const avOffsetMs = Math.round(Math.abs(finalPts.aStart - finalPts.vStart) * 10000) / 10;

      return {
        path: outPath,
        downloadedPath: outPath,
        requestedStartSec: startSec,
        actualStartVodSec: Math.round(actualStartVodSec * 1000) / 1000,
        durationSec: Math.round(probed.durationSec * 1000) / 1000,
        videoCodec: probed.videoCodec,
        width: probed.width,
        height: probed.height,
        fps: probed.fps,
        audioLang: sel.audioLangDetected,
        audioIsOriginal: sel.audioIsOriginal,
        rejectedDubbedTracks: sel.rejectedDubbedCount,
        videoFormatId: sel.videoFmt?.format_id || null,
        audioFormatId: sel.audioFmt?.format_id || null,
        avOffsetMs,
        method,
        media: probed,
      };
    }

    case 'vektor_find_highlights': {
      const clipDur = Number(args.clipDurationSec || 35);
      const topN = Number(args.topN || 5);
      const bins = getBinaries();

      if (args.url) {
        if (!bins.ytDlp) throw new Error('yt-dlp.exe not installed.');
        const { stdout } = await execFileAsync(
          bins.ytDlp,
          ['--dump-single-json', '--skip-download', '--no-warnings', '--no-playlist', args.url],
          { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }
        );
        const info = JSON.parse(stdout);
        const dur = Number(info.duration || 0);
        const candidates = [];

        for (const h of info.heatmap || []) {
          const mid = (h.start_time + h.end_time) / 2;
          const s = Math.max(0, mid - clipDur * 0.35);
          const e = Math.min(dur || mid + clipDur, s + clipDur);
          candidates.push({ startSec: Math.round(s * 10) / 10, endSec: Math.round(e * 10) / 10, score: h.value, reason: `Most Replayed peak (${Math.round(h.value * 100)}%)` });
        }

        const tmpSubDir = path.join(os.tmpdir(), `vektor_hl_${Date.now()}`);
        await fsp.mkdir(tmpSubDir, { recursive: true });
        try {
          for (const subLang of ['id', 'en']) {
            try {
              await execFileAsync(
                bins.ytDlp,
                ['--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', subLang, '--sub-format', 'json3', '--no-warnings', '-o', path.join(tmpSubDir, 'sub'), args.url],
                { windowsHide: true, timeout: 90_000 }
              );
              if ((await fsp.readdir(tmpSubDir)).some((f) => f.endsWith('.json3'))) break;
            } catch { /* next */ }
          }
          const subFiles = (await fsp.readdir(tmpSubDir)).filter((f) => f.endsWith('.json3'));
          const chosen = subFiles.find((f) => f.includes('.id')) || subFiles[0];
          if (chosen) {
            const j3 = JSON.parse(await fsp.readFile(path.join(tmpSubDir, chosen), 'utf8'));
            const words = parseJson3Words(j3, 0, Infinity);
            const bucketSec = 10;
            const buckets = new Map();
            for (const w of words) {
              const b = Math.floor(w.startSec / bucketSec);
              const cur = buckets.get(b) || { hits: 0, words: [] };
              if (w.emphasis) cur.hits += 1;
              if (cur.words.length < 18) cur.words.push(w.word);
              buckets.set(b, cur);
            }
            for (const [b, data] of buckets.entries()) {
              if (data.hits >= 2) {
                const s = Math.max(0, b * bucketSec - 5);
                const e = Math.min(dur || s + clipDur, s + clipDur);
                candidates.push({
                  startSec: s,
                  endSec: Math.round(e * 10) / 10,
                  score: 0.4 + Math.min(0.6, data.hits * 0.14),
                  reason: `ID hype/reaction burst (${data.hits} triggers): "${data.words.join(' ')}"`,
                });
              }
            }
          }
        } catch { /* optional */ }
        finally {
          await fsp.rm(tmpSubDir, { recursive: true, force: true }).catch(() => {});
        }

        candidates.sort((a, b) => b.score - a.score);
        const picked = [];
        for (const c of candidates) {
          if (picked.some((p) => Math.abs(p.startSec - c.startSec) < clipDur * 0.55)) continue;
          picked.push({ ...c, score: Math.round(c.score * 100) / 100 });
          if (picked.length >= topN) break;
        }
        return { title: info.title, durationSec: dur, highlights: picked };
      }

      if (args.filePath) {
        if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
        // Reuse fast O(N) PCM beat analyzer instead of slow FFmpeg stderr text parsing!
        const res = await analyzeBeatsFast(bins, { mediaPath: args.filePath, windowMs: 50 });
        const peaks = res.screamPeaks.slice(0, topN).map((pk) => {
          const s = Math.max(0, pk.peakSec - clipDur * 0.35);
          return {
            startSec: Math.round(s * 10) / 10,
            endSec: Math.round((s + clipDur) * 10) / 10,
            peakSec: pk.peakSec,
            rmsDb: pk.peakRmsDb,
            reason: `Loud audio reaction spike (${pk.peakRmsDb} dB, +${pk.prominenceDb} dB prominence)`,
          };
        });
        return { filePath: res.mediaPath, highlights: peaks, elapsedMs: res.elapsedMs };
      }
      throw new Error('Provide either url or filePath');
    }

    case 'vektor_detect_silence': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      const abs = path.isAbsolute(args.filePath) ? args.filePath : path.resolve(WORKSPACE, args.filePath);
      const noise = args.noiseDb ?? -32;
      const minD = args.minSilenceSec ?? 0.6;
      const { stderr } = await execFileAsync(
        bins.ffmpeg,
        ['-hide_banner', '-i', abs, '-vn', '-af', `silencedetect=noise=${noise}dB:d=${minD}`, '-f', 'null', '-'],
        { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
      );
      const silences = [];
      let curStart = null;
      for (const line of stderr.split(/\r?\n/)) {
        const sm = line.match(/silence_start:\s*([0-9.]+)/);
        if (sm) curStart = parseFloat(sm[1]);
        const em = line.match(/silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/);
        if (em && curStart !== null) {
          silences.push({ startSec: Math.round(curStart * 1000) / 1000, endSec: Math.round(parseFloat(em[1]) * 1000) / 1000, durationSec: Math.round(parseFloat(em[2]) * 1000) / 1000 });
          curStart = null;
        }
      }
      return { filePath: abs, silenceCount: silences.length, silences };
    }

    case 'vektor_auto_caption': {
      const { abs, proj } = await readProject(args.projectPath);
      const bins = getBinaries();
      const preset = args.captionPreset || proj.captionStyle?.preset || 'hormozi-pop';
      const maxWords = args.maxWordsPerCue || (preset === 'hyper-meme' ? 3 : preset === 'hormozi-pop' ? 4 : 5);
      const lang = args.language || 'id';
      let cues = null;
      let engine = '';

      if (args.youtubeUrl && bins.ytDlp) {
        const tmpSub = path.join(os.tmpdir(), `vektor_sub_${Date.now()}`);
        await fsp.mkdir(tmpSub, { recursive: true });
        try {
          for (const subLang of [lang, 'id', 'en']) {
            try {
              await execFileAsync(
                bins.ytDlp,
                ['--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', subLang, '--sub-format', 'json3', '--no-warnings', '-o', path.join(tmpSub, 'cap'), args.youtubeUrl],
                { windowsHide: true, timeout: 90_000 }
              );
              if ((await fsp.readdir(tmpSub)).some((f) => f.endsWith('.json3'))) break;
            } catch { /* next */ }
          }
          const files = (await fsp.readdir(tmpSub)).filter((f) => f.endsWith('.json3'));
          const chosen = files.find((f) => f.includes(`.${lang}`)) || files.find((f) => f.includes('.id')) || files[0];
          if (chosen) {
            const j3 = JSON.parse(await fsp.readFile(path.join(tmpSub, chosen), 'utf8'));
            const words = parseJson3Words(j3, Number(args.clipStartSec || 0), args.clipEndSec ? Number(args.clipEndSec) : Infinity);
            if (words.length > 0) {
              cues = groupWordsIntoCues(words, maxWords);
              engine = `youtube-json3 (${chosen})`;
            }
          }
        } catch { /* fallback */ }
        finally {
          await fsp.rm(tmpSub, { recursive: true, force: true }).catch(() => {});
        }
      }

      if (!cues) {
        if (!bins.whisperPython || !bins.transcribeScript) {
          throw new Error('Local faster-whisper not ready. Pass youtubeUrl for instant json3 subs or run scripts/setup-clipping-tools.ps1.');
        }
        const mediaTarget =
          args.mediaPath ||
          (proj.media || []).find((m) => m.hasAudio || m.mediaType === 'video' || m.mediaType === 'audio')?.path;
        if (!mediaTarget) throw new Error('No audio/video media found to transcribe.');
        const absMedia = path.isAbsolute(mediaTarget) ? mediaTarget : path.resolve(WORKSPACE, mediaTarget);
        // Tier 3 Guardrail: default to lightweight "base" instead of heavy "small" on 8 GB RAM CPU
        const model = args.whisperModel || 'base';
        const { stdout } = await execFileAsync(
          bins.whisperPython,
          [bins.transcribeScript, absMedia, '--model', model, '--language', lang, '--max-words', String(maxWords)],
          { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }
        );
        const res = JSON.parse(stdout);
        cues = res.cues || [];
        engine = `faster-whisper (${model}, lang=${res.language || lang})`;
      }

      proj.captions = cues;
      proj.captionStyle = defaultCaptionStyle(preset);
      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      const captionWarnings = lintProjectCaptions(proj);
      return { engine, captionPreset: preset, cueCount: cues.length, sampleCues: cues.slice(0, 6), captionWarnings, reloadRes };
    }

    case 'vektor_apply_clip_style': {
      const { abs, proj } = await readProject(args.projectPath);
      const style = args.style;
      proj.width = 1080;
      proj.height = 1920;
      proj.tracks = proj.tracks || defaultTracks();
      proj.clips = proj.clips || [];

      const v1Clips = proj.clips.filter((c) => c.trackId === 'v1' && c.kind === 'video').sort((a, b) => a.startSec - b.startSec);
      const sfxAdded = [];

      if (style === 'normal-short') {
        proj.backgroundFill = 'blur';
        proj.captionStyle = defaultCaptionStyle('clean-auto');
        for (const c of v1Clips) {
          c.audioFx = { ...(c.audioFx || defaultAudioFx()), normalize: true };
        }
      } else if (style === 'creator-pop') {
        proj.backgroundFill = 'blur';
        proj.captionStyle = defaultCaptionStyle('hormozi-pop');
        for (const c of v1Clips) {
          c.audioFx = { ...(c.audioFx || defaultAudioFx()), normalize: true, highpassHz: 80 };
          c.keyframes = c.keyframes || {};
          c.keyframes.scale = [
            { id: uid('kf'), timeOffsetSec: 0, value: 1.0, easing: 'linear' },
            { id: uid('kf'), timeOffsetSec: c.durationSec, value: 1.1, easing: 'easeOut' },
          ];
        }
      } else if (style === 'hyper-meme') {
        proj.backgroundFill = 'blur';
        proj.captionStyle = defaultCaptionStyle('hyper-meme');
        let beats = Array.isArray(args.beatTimesSec) && args.beatTimesSec.length > 0 ? [...args.beatTimesSec] : [];
        if (beats.length === 0) {
          for (const cap of proj.captions || []) {
            for (const w of cap.words || []) {
              if (w.emphasis && !beats.some((b) => Math.abs(b - w.startSec) < 2.2)) {
                beats.push(w.startSec);
              }
            }
          }
          if (beats.length === 0 && v1Clips.length > 0) {
            const d = v1Clips[0].durationSec;
            beats = [d * 0.25, d * 0.55, d * 0.8].filter((t) => t > 0.3 && t < d - 0.3);
          }
        }
        beats = beats.slice(0, 6);

        for (const c of v1Clips) {
          c.audioFx = { ...(c.audioFx || defaultAudioFx()), normalize: true, highpassHz: 85, eqHighDb: 2.0 };
          c.transitionIn = { kind: 'flash-white', durationSec: 0.16 };
          const localBeats = beats.filter((t) => t > c.startSec + 0.15 && t < c.startSec + c.durationSec - 0.25).map((t) => t - c.startSec);
          if (localBeats.length > 0) {
            const scKfs = [{ id: uid('kf'), timeOffsetSec: 0, value: 1.04, easing: 'linear' }];
            for (const bt of localBeats) {
              scKfs.push({ id: uid('kf'), timeOffsetSec: Math.max(0.05, bt - 0.06), value: 1.04, easing: 'linear' });
              scKfs.push({ id: uid('kf'), timeOffsetSec: bt + 0.14, value: 1.28, easing: 'easeOutBack' });
              scKfs.push({ id: uid('kf'), timeOffsetSec: Math.min(c.durationSec, bt + 0.6), value: 1.06, easing: 'easeInOut' });
            }
            c.keyframes = { ...(c.keyframes || {}), scale: scKfs };
            c.transform = { ...(c.transform || defaultTransform()), shake: 0.36, shakeMode: 'impact-burst' };
          }
        }

        const { assets: sfxAssets } = await ensureAndListSfx();
        if (!proj.tracks.some((t) => t.id === 'a2')) {
          proj.tracks.push({ id: 'a2', name: 'A2 (SFX)', kind: 'audio', order: -2, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0, autoSilenceDrop: false });
        }
        const a1 = proj.tracks.find((t) => t.id === 'a1');
        if (a1) a1.autoSilenceDrop = true;
        const cycle = ['vine-boom', 'sub-thud', 'pop-click', 'subtle-swoosh'];
        for (let i = 0; i < beats.length; i++) {
          const wanted = sfxAssets.find((a) => a.id === cycle[i % cycle.length]);
          if (!wanted) continue;
          let asset = (proj.media || []).find((m) => m.path.toLowerCase() === wanted.path.toLowerCase());
          if (!asset) {
            asset = await probeMediaFile(wanted.path);
            proj.media.push(asset);
          }
          proj.clips.push({
            id: uid('sfx'), trackId: 'a2', mediaId: asset.id, kind: 'audio', name: wanted.name,
            startSec: Math.max(0, beats[i] - 0.04), durationSec: asset.durationSec, sourceInSec: 0, sourceDurationSec: asset.durationSec,
            speed: 1, volume: 0.82, muted: false, fadeInSec: 0, fadeOutSec: 0.04, linkedToClipId: null,
            transform: defaultTransform(), color: defaultColorGrade(), keyframes: {}, audioFx: defaultAudioFx(), transitionIn: null, transitionOut: null, text: null, graphic: null,
          });
          sfxAdded.push({ sfx: wanted.id, atSec: Math.round(beats[i] * 100) / 100 });
        }
      } else if (style === 'gaming-splitscreen') {
        proj.backgroundFill = 'black';
        proj.captionStyle = { ...defaultCaptionStyle('hormozi-pop'), yPosition: 0.495 };
        const splitRatio = 736 / 1920;
        const corner = args.facecamCorner || 'bottom-right';
        const faceRects = {
          'top-left': { x: 0, y: 0, w: 0.28, h: 0.34 },
          'top-right': { x: 0.72, y: 0, w: 0.28, h: 0.34 },
          'bottom-left': { x: 0, y: 0.66, w: 0.28, h: 0.34 },
          'bottom-right': { x: 0.72, y: 0.66, w: 0.28, h: 0.34 },
        };
        const fRect = faceRects[corner] || faceRects['bottom-right'];

        for (const c of v1Clips) {
          const asset = (proj.media || []).find((m) => m.id === c.mediaId);
          const sw = asset?.width || 1920;
          const sh = asset?.height || 1080;
          const gW = sw > 1080 ? Math.min(0.75, 1080 / sw) : 0.65;
          const gH = sh > 1184 ? Math.min(0.92, 1184 / sh) : 0.88;
          const gRect = { x: (1 - gW) * 0.5, y: Math.min(0.10, (1 - gH) * 0.55), w: gW, h: gH };

          c.transform = computeSplitPanelTransform(sw, sh, 1080, 1920, fRect, { x: 0, y: 0, w: 1, h: splitRatio }, 1.0);
          c.muted = true;
          proj.clips.push({
            ...JSON.parse(JSON.stringify(c)),
            id: uid('game'),
            trackId: 'v2',
            name: `${c.name} (Gameplay)`,
            muted: false,
            audioFx: { ...(c.audioFx || defaultAudioFx()), normalize: true, highpassHz: 85 },
            transform: computeSplitPanelTransform(sw, sh, 1080, 1920, gRect, { x: 0, y: splitRatio, w: 1, h: 1 - splitRatio }, 1.0),
          });
        }
      }

      await writeProjectAtomic(abs, proj);
      const reloadRes = args.reloadInApp ? await openProjectInApp(abs, false) : null;
      return { appliedStyle: style, width: proj.width, height: proj.height, backgroundFill: proj.backgroundFill, captionStyle: proj.captionStyle, sfxAdded, reloadRes };
    }

    case 'vektor_publish_prep': {
      const packs = {
        'id-gaming': '#shorts #klipindo #streamerindo #gamingindo #ngakak #fyp #tiktokindo',
        'id-meme': '#shorts #memeindo #ngakak #kocak #fyp #fypindo #viralindo',
        global: '#shorts #clips #gaming #funny #viral #fyp',
      };
      const hashtags = packs[args.regionPack || 'id-gaming'] || packs['id-gaming'];
      const fullCaption = `${args.title}\n\n${args.description || ''}\n\n${hashtags}`.trim();
      if (args.copyToClipboard) {
        try {
          await execFileAsync('powershell', ['-NoProfile', '-Command', `Set-Clipboard -Value @'\n${fullCaption.replace(/'/g, "''")}\n'@`], { windowsHide: true });
        } catch { /* ignore */ }
      }
      return {
        title: args.title,
        hashtags,
        fullCaption,
        videoPath: args.videoPath ? resolveProjectPath(args.videoPath) : null,
        youtubeStudioUrl: 'https://studio.youtube.com/',
        tiktokStudioUrl: 'https://www.tiktok.com/tiktokstudio/upload',
        copiedToClipboard: Boolean(args.copyToClipboard),
      };
    }

    case 'vektor_render_project': {
      const bins = getBinaries();
      if (!bins.renderCli) throw new Error('bench_project.exe not found in src-tauri/target/release.');
      const absProj = resolveProjectPath(args.projectPath);
      if (!fs.existsSync(absProj)) throw new Error(`Project file not found: ${absProj}`);
      const projDoc = JSON.parse(await fsp.readFile(absProj, 'utf8'));
      const baseName = path.basename(absProj, path.extname(absProj));
      const profile = args.profile || 'master';
      const outPath = args.outputPath ? resolveProjectPath(args.outputPath) : path.join(os.tmpdir(), `${baseName}_${profile}.mp4`);
      // Safety Guard: refuse any render destination matching imported source media, proxies, LUTs, or the project file!
      assertOutputNotOverwritingSources(outPath, projDoc, absProj);
      if (args.alsoExportAuditPath) {
        const absAudit = resolveProjectPath(args.alsoExportAuditPath);
        assertOutputNotOverwritingSources(absAudit, projDoc, absProj, [outPath]);
      }
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      const codec = args.codec || 'h264_amf';
      const qp = Number(args.qualityQp ?? (profile === 'audit' ? 25 : 20));
      const mode = args.mode || 'smart';
      const audioMode = args.audioMode || 'passthrough';
      if (!VALID_AUDIO_MODES.has(audioMode)) {
        throw new Error(`Validation error: invalid audioMode "${audioMode}" (must be passthrough, encode, or loudnorm)`);
      }
      const loopSafeFadeMs = Math.max(0, Math.round(requireFiniteNumber(args.loopSafeFadeMs, 'loopSafeFadeMs', 0)));
      const audioBitrateKbps =
        args.audioBitrateKbps !== undefined
          ? Math.max(96, Math.min(320, Math.round(requireFiniteNumber(args.audioBitrateKbps, 'audioBitrateKbps'))))
          : undefined;
      const isAsync = Boolean(args.async);
      const timeoutSec =
        args.timeoutSec !== undefined
          ? Math.max(0, requireFiniteNumber(args.timeoutSec, 'timeoutSec'))
          : isAsync
            ? 0
            : 600;

      const job = startRenderJob(bins, {
        absProj,
        outPath,
        codec,
        qp,
        mode,
        audioMode,
        loopSafeFadeMs,
        audioBitrateKbps,
        profile,
        drawSafeZones: Boolean(args.drawSafeZones),
        alsoExportAuditPath: args.alsoExportAuditPath || null,
        syncQaReportPath: args.syncQaReportPath || null,
        syncPostingKitPath: args.syncPostingKitPath || null,
        timeoutMs: timeoutSec > 0 ? timeoutSec * 1000 : 0,
      });

      if (isAsync) {
        return {
          jobId: job.jobId,
          state: job.state,
          projectPath: absProj,
          outputPath: outPath,
          tempPath: job.tempPath,
          pid: job.pid,
          profile,
          codec,
          qualityQp: qp,
          mode,
          audioMode,
          message: `Async render started. Poll progress with vektor_render_status({ jobId: "${job.jobId}" }).`,
        };
      }

      return await job.promise;
    }

    case 'vektor_render_status': {
      if (!args.jobId) {
        const jobs = [...RENDER_JOBS.values()].map(summarizeRenderJob);
        return { jobCount: jobs.length, jobs };
      }
      let job = RENDER_JOBS.get(args.jobId);
      if (!job) {
        // Check persisted metadata on disk in case server restarted
        const diskPath = path.join(RENDER_JOBS_DIR, `${args.jobId}.json`);
        if (fs.existsSync(diskPath)) {
          return JSON.parse(await fsp.readFile(diskPath, 'utf8'));
        }
        throw new Error(`Render job not found: ${args.jobId}`);
      }
      if (args.cancel && job.state === 'running') {
        job.cancelled = true;
        job.state = 'cancelled';
        job.finishedAt = Date.now();
        await killProcessTree(job.pid);
        await cleanupJobTempArtifacts(job.tempPath);
        await persistRenderJob(job);
      }
      return summarizeRenderJob(job);
    }

    case 'vektor_clean_dialogue': {
      const bins = getBinaries();
      return runCleanDialogue(bins, args);
    }

    case 'vektor_preflight_qc': {
      const bins = getBinaries();
      return runPreflightQc(bins, args);
    }

    case 'vektor_contact_sheet': {
      const bins = getBinaries();
      return generateContactSheet(bins, args);
    }

    case 'vektor_track_motion': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found. Run scripts/setup-ffmpeg.ps1 first.');
      if (!bins.trackPython || !bins.trackScript) {
        throw new Error('Motion tracking venv not installed. Run scripts/setup-tracking-tools.ps1 first.');
      }

      const { abs, proj } = await readProject(args.projectPath);
      const clips = proj.clips || [];
      const sourceClip = clips.find((c) => c.id === args.sourceClipId);
      if (!sourceClip) throw new Error(`Source clip not found: ${args.sourceClipId}`);
      const targetClip = clips.find((c) => c.id === args.targetClipId);
      if (!targetClip) throw new Error(`Target clip not found: ${args.targetClipId}`);

      const srcMedia = (proj.media || []).find((m) => m.id === sourceClip.mediaId);
      if (!srcMedia || !srcMedia.path || !fs.existsSync(srcMedia.path)) {
        throw new Error(`Source clip "${args.sourceClipId}" has no valid video media on disk.`);
      }

      const mode = args.mode || 'hand';
      if (!['hand', 'face', 'box'].includes(mode)) {
        throw new Error(`Validation error: invalid mode "${mode}" (must be hand, face, or box)`);
      }

      const srcEnd = (sourceClip.startSec || 0) + (sourceClip.durationSec || 0);
      const tgtEnd = (targetClip.startSec || 0) + (targetClip.durationSec || 0);
      const naturalStart = Math.max(sourceClip.startSec || 0, targetClip.startSec || 0);
      const naturalEnd = Math.min(srcEnd, tgtEnd);

      const overlapStartSec =
        args.startSec !== undefined
          ? clampNum(requireFiniteNumber(args.startSec, 'startSec'), sourceClip.startSec || 0, Math.max(sourceClip.startSec || 0, srcEnd - 0.05))
          : naturalStart;
      const requestedEnd =
        args.durationSec !== undefined
          ? overlapStartSec + Math.max(0.05, requireFiniteNumber(args.durationSec, 'durationSec'))
          : naturalEnd;
      const overlapEndSec = Math.min(srcEnd, requestedEnd);
      const overlapDurationSec = overlapEndSec - overlapStartSec;
      if (overlapDurationSec <= 0.04) {
        throw new Error(
          `No timeline overlap between sourceClip "${args.sourceClipId}" (${(sourceClip.startSec || 0).toFixed(2)}..${srcEnd.toFixed(2)}s) and targetClip "${args.targetClipId}" (${(targetClip.startSec || 0).toFixed(2)}..${tgtEnd.toFixed(2)}s).`
        );
      }

      const speed = clampNum(Number(sourceClip.speed || 1), 0.25, 4.0);
      const srcStartSec = Math.max(0, Number(sourceClip.sourceInSec || 0) + (overlapStartSec - (sourceClip.startSec || 0)) * speed);
      const srcDurationSec = overlapDurationSec * speed;

      const pyArgs = [
        bins.trackScript,
        '--ffmpeg', bins.ffmpeg,
        '--media', srcMedia.path,
        '--start-sec', srcStartSec.toFixed(4),
        '--duration-sec', srcDurationSec.toFixed(4),
        '--mode', mode,
        '--hand-side', args.handSide || 'auto',
        '--sample-fps', String(clampNum(Number(args.sampleFps ?? 15), 5, 30)),
        '--max-height', String(Math.round(clampNum(Number(args.maxHeight ?? 480), 144, 720))),
        '--smoothing', args.smoothing || 'medium',
        '--rdp-epsilon', String(clampNum(Number(args.rdpEpsilon ?? 0.004), 0, 0.05)),
      ];
      if (args.landmark) pyArgs.push('--landmark', String(args.landmark));
      if (args.trackScale) pyArgs.push('--track-scale');

      if (mode === 'box') {
        let boxVals = null;
        if (Array.isArray(args.initBox) && args.initBox.length === 4) {
          boxVals = args.initBox.map((n, idx) => requireFiniteNumber(n, `initBox[${idx}]`));
        } else if (args.initBox && typeof args.initBox === 'object') {
          boxVals = [
            requireFiniteNumber(args.initBox.x, 'initBox.x'),
            requireFiniteNumber(args.initBox.y, 'initBox.y'),
            requireFiniteNumber(args.initBox.w, 'initBox.w'),
            requireFiniteNumber(args.initBox.h, 'initBox.h'),
          ];
        }
        if (!boxVals) throw new Error('Validation error: initBox ({x,y,w,h} or [x,y,w,h]) is required when mode="box"');
        pyArgs.push('--init-box', boxVals.map((v) => v.toFixed(5)).join(','));
      }

      // Auto-focus ROI crop when source clip is cropped (e.g., 1440p split-screen facecam -> 3x sharper detection!)
      const tr = sourceClip.transform || {};
      const cl = clampNum(Number(tr.cropLeft || 0), 0, 0.94);
      const cr = clampNum(Number(tr.cropRight || 0), 0, Math.max(0, 0.95 - cl));
      const ct = clampNum(Number(tr.cropTop || 0), 0, 0.94);
      const cb = clampNum(Number(tr.cropBottom || 0), 0, Math.max(0, 0.95 - ct));
      if (cl + cr > 0.05 || ct + cb > 0.05) {
        pyArgs.push('--roi-crop', `${cl.toFixed(5)},${ct.toFixed(5)},${Math.max(0.05, 1 - cl - cr).toFixed(5)},${Math.max(0.05, 1 - ct - cb).toFixed(5)}`);
      }

      const { stdout } = await execFileAsync(bins.trackPython, pyArgs, {
        windowsHide: true,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });

      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      const jsonLine = [...lines].reverse().find((l) => l.trim().startsWith('{')) || stdout.trim();
      const trackRes = JSON.parse(jsonLine);
      if (!trackRes.ok) {
        throw new Error(`Motion tracking failed: ${trackRes.error || 'unknown error'}`);
      }

      const defaultOffset = mode === 'hand' ? [0, -0.15] : [0, 0];
      const offset = Array.isArray(args.offset) && args.offset.length === 2
        ? [requireFiniteNumber(args.offset[0], 'offset[0]'), requireFiniteNumber(args.offset[1], 'offset[1]')]
        : defaultOffset;
      const clampToSafeZone = args.clampToSafeZone !== false;
      const trackScale = Boolean(args.trackScale);
      const warnings = [...(trackRes.warnings || [])];

      const { keyframesX, keyframesY, keyframesScale } = mapTrackSamplesToClipKeyframes(
        trackRes.samples || [],
        {
          sourceClip,
          targetClip,
          srcWidth: srcMedia.width || proj.width || 1920,
          srcHeight: srcMedia.height || proj.height || 1080,
          canvasWidth: proj.width || 1920,
          canvasHeight: proj.height || 1080,
          overlapStartSec,
          offset,
          trackScale,
          clampToSafeZone,
        }
      );

      if (keyframesX.length > 0) {
        targetClip.keyframes = targetClip.keyframes || {};
        targetClip.keyframes.x = keyframesX;
        targetClip.keyframes.y = keyframesY;
        targetClip.transform = targetClip.transform || defaultTransform();
        targetClip.transform.x = keyframesX[0].value;
        targetClip.transform.y = keyframesY[0].value;
        if (trackScale && keyframesScale.length > 0) {
          targetClip.keyframes.scale = keyframesScale;
          targetClip.transform.scale = keyframesScale[0].value;
        }
        await writeProjectAtomic(abs, proj);
      } else {
        warnings.push('No keyframes baked because tracker returned 0 samples.');
      }

      const reloadRes = args.reloadInApp !== false && keyframesX.length > 0
        ? await openProjectInApp(abs, false)
        : null;

      return {
        ok: true,
        mode: trackRes.mode,
        landmark: trackRes.landmark,
        sourceClipId: sourceClip.id,
        targetClipId: targetClip.id,
        overlapStartSec: round4(overlapStartSec),
        overlapDurationSec: round4(overlapDurationSec),
        framesProcessed: trackRes.framesProcessed,
        keyframeCountX: keyframesX.length,
        keyframeCountY: keyframesY.length,
        keyframeCountScale: trackScale ? keyframesScale.length : 0,
        coveragePct: trackRes.coveragePct,
        elapsedMs: trackRes.elapsedMs,
        peakRssMb: trackRes.peakRssMb,
        lostTrackSpans: trackRes.lostTrackSpans || [],
        warnings,
        reloadRes,
      };
    }

    case 'vektor_add_3d_model': {
      const { abs, proj } = await readProject(args.projectPath);
      const modelAbs = path.isAbsolute(args.modelPath)
        ? args.modelPath
        : path.resolve(WORKSPACE, args.modelPath);
      if (!fs.existsSync(modelAbs)) {
        throw new Error(`3D model file not found: ${modelAbs}`);
      }
      const ext = path.extname(modelAbs).toLowerCase();
      if (ext !== '.glb' && ext !== '.gltf') {
        throw new Error(`Unsupported 3D model extension "${ext}" (must be .glb or .gltf)`);
      }
      const stat = await fsp.stat(modelAbs);
      const hash = crypto
        .createHash('sha256')
        .update(`${modelAbs}|${stat.size}|${Math.floor(stat.mtimeMs)}`)
        .digest('hex')
        .slice(0, 16);

      proj.media = proj.media || [];
      let asset = proj.media.find((m) => canonicalPathKey(m.path) === canonicalPathKey(modelAbs));
      if (!asset) {
        asset = {
          id: `m_${hash.slice(0, 12)}`,
          contentHash: hash,
          path: modelAbs,
          name: path.basename(modelAbs),
          mediaType: 'model3d',
          durationSec: Math.max(0.25, Number(args.durationSec ?? 5)),
          width: 1920,
          height: 1080,
          fps: proj.fps || 30,
          videoCodec: 'gltf',
          pixFmt: 'rgba',
          bitDepth: 8,
          bitrateBps: 0,
          fileSizeBytes: stat.size,
          audioCodec: null,
          audioChannels: 0,
          sampleRate: 0,
          hasVideo: true,
          hasAudio: false,
          needsProxy: false,
          isAv1: false,
          is4k: false,
          proxyStatus: 'none',
          proxyProgress: 0,
          proxyPath: null,
          peaksFile: null,
          spriteFile: null,
          spriteMeta: null,
          modelAnimations: [],
        };
        proj.media.push(asset);
      }

      const trackId = args.trackId || (proj.tracks?.some((t) => t.id === 'v2') ? 'v2' : 'v1');
      const dur = Math.max(0.25, Number(args.durationSec ?? 5));
      const newClip = {
        id: uid('m3d'),
        trackId,
        mediaId: asset.id,
        kind: 'model3d',
        name: asset.name,
        startSec: Math.max(0, Number(args.startSec ?? 0)),
        durationSec: dur,
        sourceInSec: 0,
        sourceDurationSec: INFINITE_IMAGE_DURATION_SEC,
        speed: 1,
        volume: 1,
        muted: true,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: null,
        transform: { ...defaultTransform(), ...(args.transform || {}) },
        color: defaultColorGrade(),
        keyframes: {},
        chromaKey: defaultChromaKey(),
        mask: defaultMask(),
        audioFx: defaultAudioFx(),
        transitionIn: null,
        transitionOut: null,
        text: null,
        graphic: null,
        model3d: {
          animationName: null,
          animationSpeed: 1,
          animationLoop: true,
          lightPreset: 'studio',
          ambientIntensity: 0.65,
          keyLightIntensity: 1.4,
          keyLightAzimuthDeg: 35,
          keyLightElevationDeg: 45,
          autoSpinYDegPerSec: 0,
          exposure: 1,
          ...(args.model3d || {}),
        },
      };
      proj.clips = proj.clips || [];
      proj.clips.push(newClip);
      await writeProjectAtomic(abs, proj);
      const reloadRes =
        args.reloadInApp !== false
          ? await patchTimelineInApp(proj, abs, `Added 3D model ${asset.name}`)
          : null;
      return { addedClipId: newClip.id, mediaId: asset.id, trackId, startSec: newClip.startSec, durationSec: dur, reloadRes };
    }

    case 'vektor_apply_preset': {
      await fsp.mkdir(PRESETS_DIR, { recursive: true });
      const action = args.action || 'apply';
      if (action === 'list') {
        const files = (await fsp.readdir(PRESETS_DIR)).filter((f) => f.endsWith('.json'));
        const presets = [];
        for (const f of files) {
          try {
            presets.push(JSON.parse(await fsp.readFile(path.join(PRESETS_DIR, f), 'utf8')));
          } catch { /* ignore */ }
        }
        return { count: presets.length, presets };
      }

      const { abs, proj } = await readProject(args.projectPath);
      const clip = (proj.clips || []).find((c) => c.id === args.clipId);
      if (!clip) throw new Error(`Clip not found: ${args.clipId}`);

      if (action === 'save') {
        const id = (args.presetId || `preset_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '');
        const preset = {
          id,
          name: args.presetName || `${clip.name} Preset`,
          category: clip.kind,
          createdAt: new Date().toISOString(),
          transform: clip.transform,
          color: clip.color,
          keyframes: clip.keyframes,
          effects: clip.effects,
          model3d: clip.model3d || null,
        };
        await fsp.writeFile(path.join(PRESETS_DIR, `${id}.json`), JSON.stringify(preset, null, 2), 'utf8');
        return { ok: true, savedPresetId: id, name: preset.name };
      }

      const safeId = String(args.presetId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const presetPath = path.join(PRESETS_DIR, `${safeId}.json`);
      if (!fs.existsSync(presetPath)) throw new Error(`Preset not found: ${safeId}`);
      const preset = JSON.parse(await fsp.readFile(presetPath, 'utf8'));
      if (preset.transform) clip.transform = { ...(clip.transform || defaultTransform()), ...preset.transform };
      if (preset.color) clip.color = { ...(clip.color || defaultColorGrade()), ...preset.color };
      if (preset.keyframes) clip.keyframes = { ...(clip.keyframes || {}), ...preset.keyframes };
      if (preset.model3d) clip.model3d = { ...(clip.model3d || {}), ...preset.model3d };
      await writeProjectAtomic(abs, proj);
      const reloadRes =
        args.reloadInApp !== false
          ? await patchTimelineInApp(proj, abs, `Applied preset ${preset.name}`)
          : null;
      return { ok: true, clipId: clip.id, appliedPreset: preset.name, reloadRes };
    }

    case 'vektor_auto_reframe': {
      const { abs, proj } = await readProject(args.projectPath);
      proj.width = 1080;
      proj.height = 1920;
      const v1Clips = (proj.clips || []).filter((c) => c.trackId === 'v1' && c.kind === 'video' && c.mediaId);
      const mediaMap = new Map((proj.media || []).map((m) => [m.id, m]));
      let reframed = 0;
      for (const clip of v1Clips) {
        const asset = mediaMap.get(clip.mediaId);
        if (!asset || !asset.width || !asset.height || asset.width <= asset.height) continue;
        const coverScale = Number(Math.max(1.0, (asset.width / asset.height) / (9 / 16)).toFixed(3));
        clip.transform = { ...(clip.transform || defaultTransform()), scale: coverScale };
        reframed++;
      }
      await writeProjectAtomic(abs, proj);
      const reloadRes =
        args.reloadInApp !== false
          ? await patchTimelineInApp(proj, abs, 'Auto-Reframe 9:16')
          : null;
      return { ok: true, width: 1080, height: 1920, reframedClips: reframed, reloadRes };
    }

    case 'vektor_sync_audio': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      const { abs, proj } = await readProject(args.projectPath);
      const refClip = args.referenceClipId
        ? (proj.clips || []).find((c) => c.id === args.referenceClipId)
        : (proj.clips || []).find((c) => c.trackId === 'v1' && c.mediaId);
      const tgtClip = (proj.clips || []).find((c) => c.id === args.targetClipId);
      if (!refClip?.mediaId || !tgtClip?.mediaId) {
        throw new Error('Both referenceClipId and targetClipId must reference media clips');
      }
      const mediaMap = new Map((proj.media || []).map((m) => [m.id, m]));
      const refAsset = mediaMap.get(refClip.mediaId);
      const tgtAsset = mediaMap.get(tgtClip.mediaId);
      if (!refAsset || !tgtAsset) throw new Error('Media asset not found in project');

      const extractEnv = async (filePath) => {
        const { stdout } = await execFileAsync(
          bins.ffmpeg,
          ['-hide_banner', '-loglevel', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', '2000', '-f', 'f32le', 'pipe:1'],
          { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }
        );
        const f32 = new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
        const binSz = 20; // 100 bins/sec
        const nBins = Math.floor(f32.length / binSz);
        const env = new Float64Array(nBins);
        let mean = 0;
        for (let i = 0; i < nBins; i++) {
          let m = 0;
          for (let k = 0; k < binSz; k++) m = Math.max(m, Math.abs(f32[i * binSz + k]));
          env[i] = m;
          mean += m;
        }
        mean /= Math.max(1, nBins);
        for (let i = 0; i < nBins; i++) env[i] -= mean;
        return env;
      };

      const rx = await extractEnv(refAsset.path);
      const tx = await extractEnv(tgtAsset.path);
      const minOverlap = Math.max(40, Math.floor(Math.min(rx.length, tx.length) / 3));
      const fullOverlap = Math.max(1, Math.min(rx.length, tx.length));
      const maxLag = Math.min(Math.round((args.maxShiftSec ?? 30) * 100), Math.max(1, Math.max(rx.length, tx.length) - minOverlap));
      const corrAt = (lag) => {
        const rs = Math.max(0, lag);
        const ts = Math.max(0, -lag);
        const len = Math.min(rx.length - rs, tx.length - ts);
        if (len < minOverlap) return { w: -1, r: 0 };
        let num = 0, dr = 0, dt = 0;
        for (let i = 0; i < len; i++) {
          num += rx[rs + i] * tx[ts + i];
          dr += rx[rs + i] * rx[rs + i];
          dt += tx[ts + i] * tx[ts + i];
        }
        const den = Math.sqrt(dr * dt);
        if (den <= 1e-6) return { w: 0, r: 0 };
        const r = num / den;
        return { w: r * Math.sqrt(len / fullOverlap), r };
      };
      let bestLag = 0, bestW = -2, bestScore = 0;
      for (let l = -maxLag; l <= maxLag; l += 2) {
        const { w, r } = corrAt(l);
        if (w > bestW) { bestW = w; bestScore = r; bestLag = l; }
      }
      const coarse = bestLag;
      for (let d = -6; d <= 6; d++) {
        const l = Math.max(-maxLag, Math.min(maxLag, coarse + d));
        const { w, r } = corrAt(l);
        if (w > bestW) { bestW = w; bestScore = r; bestLag = l; }
      }
      const offsetSec = bestLag / 100;
      tgtClip.startSec = Math.max(0, round4((refClip.startSec || 0) + offsetSec));
      await writeProjectAtomic(abs, proj);
      const reloadRes =
        args.reloadInApp !== false
          ? await patchTimelineInApp(proj, abs, `Synced ${tgtClip.id} (${offsetSec.toFixed(2)}s)`)
          : null;
      return { ok: true, targetClipId: tgtClip.id, offsetSec: round4(offsetSec), confidence: round4(Math.max(0, bestScore)), newStartSec: tgtClip.startSec, reloadRes };
    }

    case 'vektor_jump_cut_silences': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      const { abs, proj } = await readProject(args.projectPath);
      const primary = args.clipId
        ? (proj.clips || []).find((c) => c.id === args.clipId)
        : (proj.clips || []).find((c) => c.trackId === 'v1' && c.mediaId);
      if (!primary?.mediaId) throw new Error('No V1 media clip found');
      const asset = (proj.media || []).find((m) => m.id === primary.mediaId);
      if (!asset) throw new Error('Source media not found');

      const db = Number(args.noiseDb ?? -32);
      const minD = Number(args.minDurationSec ?? 0.45);
      const pad = Number(args.paddingSec ?? 0.08);
      const { stderr } = await execFileAsync(
        bins.ffmpeg,
        ['-hide_banner', '-nostdin', '-i', asset.path, '-vn', '-af', `silencedetect=noise=${db}dB:d=${minD}`, '-f', 'null', '-'],
        { maxBuffer: 16 * 1024 * 1024 }
      );
      const spans = [];
      let curS = null;
      for (const line of String(stderr || '').split(/\r?\n/)) {
        const ms = line.match(/silence_start:\s*([0-9.]+)/);
        const me = line.match(/silence_end:\s*([0-9.]+)/);
        if (ms) curS = Number(ms[1]);
        else if (me && curS !== null) {
          const e = Number(me[1]);
          if (e > curS) spans.push([curS, e]);
          curS = null;
        }
      }

      const spd = Math.max(0.05, primary.speed || 1);
      const cuts = [];
      for (const [s, e] of spans) {
        const cs = Math.max(0, (s - (primary.sourceInSec || 0)) / spd + pad);
        const ce = Math.min(primary.durationSec, (e - (primary.sourceInSec || 0)) / spd - pad);
        if (ce - cs >= 0.25) cuts.push([primary.startSec + cs, primary.startSec + ce]);
      }
      cuts.sort((a, b) => b[0] - a[0]);

      let removedSec = 0;
      for (const [cutS, cutE] of cuts) {
        const cutD = cutE - cutS;
        removedSec += cutD;
        const next = [];
        for (const c of proj.clips) {
          const cs = c.startSec;
          const ce = c.startSec + c.durationSec;
          if (ce <= cutS) next.push(c);
          else if (cs >= cutE) next.push({ ...c, startSec: Math.max(0, cs - cutD) });
          else if (cs < cutS && ce > cutE) {
            next.push({ ...c, durationSec: cutS - cs });
            next.push({
              ...c,
              id: uid('clip'),
              startSec: cutS,
              durationSec: ce - cutE,
              sourceInSec: (c.sourceInSec || 0) + (cutE - cs) * Math.max(0.05, c.speed || 1),
            });
          } else if (cs < cutS && ce > cutS) {
            next.push({ ...c, durationSec: cutS - cs });
          } else if (cs < cutE && ce > cutE) {
            next.push({
              ...c,
              startSec: cutS,
              durationSec: ce - cutE,
              sourceInSec: (c.sourceInSec || 0) + (cutE - cs) * Math.max(0.05, c.speed || 1),
            });
          }
        }
        proj.clips = next;
      }

      await writeProjectAtomic(abs, proj);
      const reloadRes =
        args.reloadInApp !== false
          ? await patchTimelineInApp(proj, abs, `Jump-Cut ${cuts.length} silence(s)`)
          : null;
      return { ok: true, cutsRemoved: cuts.length, removedSec: round4(removedSec), remainingClips: proj.clips.length, reloadRes };
    }

    case 'vektor_segment_subject': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      const { abs, proj } = await readProject(args.projectPath);
      const clip = (proj.clips || []).find((c) => c.id === args.clipId);
      if (!clip?.mediaId) throw new Error(`Media clip not found: ${args.clipId}`);
      const asset = (proj.media || []).find((m) => m.id === clip.mediaId);
      if (!asset) throw new Error('Media asset not found');

      const py = path.join(WORKSPACE, 'tools', '.venv-track', 'Scripts', 'python.exe');
      const script = path.join(WORKSPACE, 'tools', 'segment_subject.py');
      if (!fs.existsSync(py) || !fs.existsSync(script)) {
        throw new Error('AI Subject Cutout requires tools/.venv-track and tools/segment_subject.py');
      }
      const mattesDir = path.join(LOCAL_APP, 'com.vektor.studio', 'cache', 'vektor_cache', 'mattes');
      await fsp.mkdir(mattesDir, { recursive: true });
      const hash = crypto
        .createHash('sha256')
        .update(`${asset.path}|${clip.sourceInSec}|${clip.durationSec}|${args.threshold ?? 0.45}`)
        .digest('hex')
        .slice(0, 16);
      const outPath = path.join(mattesDir, `matte_${hash}.mp4`);
      if (!fs.existsSync(outPath)) {
        await execFileAsync(
          py,
          [
            script,
            '--input', asset.path,
            '--output', outPath,
            '--ffmpeg', bins.ffmpeg,
            '--start', String(clip.sourceInSec || 0),
            '--duration', String(Math.min(60, (clip.durationSec || 5) * (clip.speed || 1))),
            '--threshold', String(args.threshold ?? 0.45),
          ],
          { maxBuffer: 16 * 1024 * 1024 }
        );
      }
      clip.subjectMattePath = outPath;
      await writeProjectAtomic(abs, proj);
      const reloadRes =
        args.reloadInApp !== false
          ? await patchTimelineInApp(proj, abs, `AI Subject Cutout on ${clip.id}`)
          : null;
      return { ok: true, clipId: clip.id, subjectMattePath: outPath, reloadRes };
    }

    case 'vektor_export_frame': {
      const bins = getBinaries();
      if (!bins.ffmpeg) throw new Error('ffmpeg.exe not found');
      const srcAbs = path.isAbsolute(args.mediaPath)
        ? args.mediaPath
        : path.resolve(WORKSPACE, args.mediaPath);
      const outAbs = path.isAbsolute(args.outputPath)
        ? args.outputPath
        : path.resolve(WORKSPACE, args.outputPath);
      if (!fs.existsSync(srcAbs)) throw new Error(`Source media not found: ${srcAbs}`);
      await fsp.mkdir(path.dirname(outAbs), { recursive: true });
      const ffArgs = [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-ss', String(Math.max(0, Number(args.timeSec ?? 0))),
        '-i', srcAbs,
        '-frames:v', '1',
      ];
      if (args.width && Number(args.width) >= 64) {
        ffArgs.push('-vf', `scale=${Math.round(Number(args.width))}:-2:flags=lanczos`);
      }
      ffArgs.push(outAbs);
      await execFileAsync(bins.ffmpeg, ffArgs);
      return { ok: true, outputPath: outAbs, timeSec: Number(args.timeSec ?? 0) };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendResponse(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    const { id, method, params } = req;
    if (method === 'notifications/initialized') continue;

    try {
      if (method === 'initialize') {
        sendResponse({ jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vektor_studio', version: '0.6.0' } } });
      } else if (method === 'ping') {
        sendResponse({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        sendResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      } else if (method === 'tools/call') {
        const result = await handleToolCall(params.name, params.arguments || {});
        sendResponse({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } });
      } else if (id !== undefined) {
        sendResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      if (id !== undefined) {
        sendResponse({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Error: ${err && err.message ? err.message : String(err)}` }] } });
      }
    }
  }
});
