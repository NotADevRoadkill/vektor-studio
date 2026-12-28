import { evaluateKeyframedValue } from '../state/editorStore';
import { CAMERA_FAR, CAMERA_NEAR, DEFAULT_FOV_DEG } from '../lib/math3d';
import type { AudioReactiveDeltas } from '../lib/speedRamp';
import { defaultModel3DConfig, type TimelineClip } from '../types/project';

type ThreeNS = typeof import('three');
type GLTFLoaderCtor = (typeof import('three/examples/jsm/loaders/GLTFLoader.js'))['GLTFLoader'];

interface CachedModelEntry {
  url: string;
  root: import('three').Group;
  mixer: import('three').AnimationMixer;
  animations: import('three').AnimationClip[];
  activeActionName: string | null;
  activeAction: import('three').AnimationAction | null;
  normCenter: [number, number, number];
  normScale: number;
  lastUsedMs: number;
}

const MAX_CACHED_MODELS = 4;
const MAX_PREVIEW_TEX_DIM = 1024;

/**
 * Lazy-loaded offscreen Three.js WebGL renderer for `.glb`/`.gltf` 3D model clips.
 * - Zero startup cost for 2D-only projects (dynamic `import('three')`).
 * - Strictly respects Vektor's 512 MB UMA / 8 GB RAM budget via 1024px texture clamping,
 *   4-model LRU eviction, and instant GPU resource disposal on critical memory pressure.
 * - Matches Rust `export/render3d/gltf_scene.rs` camera, normalization, and 3-point lighting.
 */
export class ThreeSceneRenderer {
  private canvas: HTMLCanvasElement;
  private THREE: ThreeNS | null = null;
  private GLTFLoader: GLTFLoaderCtor | null = null;
  private initPromise: Promise<boolean> | null = null;

  private renderer: import('three').WebGLRenderer | null = null;
  private scene: import('three').Scene | null = null;
  private camera: import('three').PerspectiveCamera | null = null;
  private holder: import('three').Group | null = null;
  private hemiLight: import('three').HemisphereLight | null = null;
  private keyLight: import('three').DirectionalLight | null = null;
  private fillLight: import('three').DirectionalLight | null = null;

  private models = new Map<string, CachedModelEntry>();
  private loadingUrls = new Set<string>();
  private failedUrls = new Set<string>();

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 640;
    this.canvas.height = 360;
  }

  private ensureInit(): Promise<boolean> {
    if (this.renderer && this.THREE) return Promise.resolve(true);
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const [THREE, loaderMod] = await Promise.all([
          import('three'),
          import('three/examples/jsm/loaders/GLTFLoader.js'),
        ]);
        this.THREE = THREE;
        this.GLTFLoader = loaderMod.GLTFLoader;

        const renderer = new THREE.WebGLRenderer({
          canvas: this.canvas,
          alpha: true,
          antialias: false, // keep MSAA off for Vega 6 512 MB UMA speed
          depth: true,
          powerPreference: 'high-performance',
          preserveDrawingBuffer: true,
        });
        renderer.setPixelRatio(1);
        renderer.setClearColor(0x000000, 0);
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.0;

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(DEFAULT_FOV_DEG, 16 / 9, CAMERA_NEAR, CAMERA_FAR);
        const holder = new THREE.Group();
        scene.add(holder);

        const hemiLight = new THREE.HemisphereLight(0xfffdf8, 0x383d4d, 0.65);
        const keyLight = new THREE.DirectionalLight(0xfff7ed, 1.4);
        const fillLight = new THREE.DirectionalLight(0x8cb8ff, 0.55);
        scene.add(hemiLight, keyLight, fillLight);

        this.renderer = renderer;
        this.scene = scene;
        this.camera = camera;
        this.holder = holder;
        this.hemiLight = hemiLight;
        this.keyLight = keyLight;
        this.fillLight = fillLight;
        return true;
      } catch (e) {
        console.warn('[ThreeSceneRenderer] init failed:', e);
        this.initPromise = null;
        return false;
      }
    })();

    return this.initPromise;
  }

  private clampTexture(tex: import('three').Texture) {
    const img = tex.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap | undefined;
    if (!img || typeof document === 'undefined') return;
    const w = 'width' in img ? img.width : 0;
    const h = 'height' in img ? img.height : 0;
    if (w <= MAX_PREVIEW_TEX_DIM && h <= MAX_PREVIEW_TEX_DIM) return;
    try {
      const scale = MAX_PREVIEW_TEX_DIM / Math.max(w, h);
      const nw = Math.max(1, Math.round(w * scale));
      const nh = Math.max(1, Math.round(h * scale));
      const c = document.createElement('canvas');
      c.width = nw;
      c.height = nh;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.drawImage(img as CanvasImageSource, 0, 0, nw, nh);
        tex.image = c;
        tex.needsUpdate = true;
      }
    } catch {
      // ignore cross-origin/non-drawable textures
    }
  }

  private disposeModelEntry(entry: CachedModelEntry) {
    entry.mixer.stopAllAction();
    entry.root.traverse((obj) => {
      const mesh = obj as import('three').Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
      for (const mat of mats) {
        const std = mat as import('three').MeshStandardMaterial;
        std.map?.dispose();
        std.normalMap?.dispose();
        std.roughnessMap?.dispose();
        std.metalnessMap?.dispose();
        std.emissiveMap?.dispose();
        mat.dispose();
      }
    });
  }

  private evictIfNeeded() {
    while (this.models.size >= MAX_CACHED_MODELS) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.models.entries()) {
        if (v.lastUsedMs < oldestTime) {
          oldestTime = v.lastUsedMs;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = this.models.get(oldestKey);
      if (victim) this.disposeModelEntry(victim);
      this.models.delete(oldestKey);
    }
  }

  /**
   * Ensures a `.glb`/`.gltf` URL is loaded in the LRU cache (asynchronously kicks off loading if missing).
   */
  requestModel(url: string): CachedModelEntry | null {
    const existing = this.models.get(url);
    if (existing) {
      existing.lastUsedMs = performance.now();
      return existing;
    }
    if (this.loadingUrls.has(url) || this.failedUrls.has(url)) {
      return null;
    }
    this.loadingUrls.add(url);
    void this.ensureInit().then((ok) => {
      if (!ok || !this.THREE || !this.GLTFLoader) {
        this.loadingUrls.delete(url);
        return;
      }
      const THREE = this.THREE;
      const loader = new this.GLTFLoader();
      loader.load(
        url,
        (gltf) => {
          this.loadingUrls.delete(url);
          this.evictIfNeeded();
          const root = gltf.scene;

          // Clamp oversized textures to <= 1024px for 512 MB UMA safety
          root.traverse((obj) => {
            const mesh = obj as import('three').Mesh;
            const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
            for (const mat of mats) {
              const std = mat as import('three').MeshStandardMaterial;
              if (std.map) this.clampTexture(std.map);
              if (std.normalMap) this.clampTexture(std.normalMap);
              if (std.roughnessMap) this.clampTexture(std.roughnessMap);
              if (std.metalnessMap) this.clampTexture(std.metalnessMap);
              if (std.emissiveMap) this.clampTexture(std.emissiveMap);
            }
          });

          // Normalize bounding box to studio unit cube [-0.75..0.75] (matches Rust gltf_scene.rs!)
          const box = new THREE.Box3().setFromObject(root);
          let normCenter: [number, number, number] = [0, 0, 0];
          let normScale = 1;
          if (!box.isEmpty()) {
            const c = box.getCenter(new THREE.Vector3());
            const sz = box.getSize(new THREE.Vector3());
            const maxDim = Math.max(sz.x, sz.y, sz.z, 1e-4);
            normCenter = [c.x, c.y, c.z];
            normScale = 1.5 / maxDim;
          }

          const mixer = new THREE.AnimationMixer(root);
          this.models.set(url, {
            url,
            root,
            mixer,
            animations: gltf.animations ?? [],
            activeActionName: null,
            activeAction: null,
            normCenter,
            normScale,
            lastUsedMs: performance.now(),
          });
        },
        undefined,
        (err) => {
          console.warn('[ThreeSceneRenderer] failed to load model:', url, err);
          this.loadingUrls.delete(url);
          this.failedUrls.add(url);
        }
      );
    });
    return null;
  }

  /**
   * Renders a single `model3d` clip at `localTimeSec` onto the reusable offscreen canvas and returns it.
   */
  renderModelFrame(
    clip: TimelineClip,
    url: string,
    localTimeSec: number,
    targetW: number,
    targetH: number,
    audioReactiveDelta?: AudioReactiveDeltas
  ): HTMLCanvasElement | null {
    const entry = this.requestModel(url);
    if (
      !entry ||
      !this.THREE ||
      !this.renderer ||
      !this.scene ||
      !this.camera ||
      !this.holder ||
      !this.hemiLight ||
      !this.keyLight ||
      !this.fillLight
    ) {
      return null;
    }

    const THREE = this.THREE;
    const cap = Math.max(targetW, targetH) > 1280 ? 1280 / Math.max(targetW, targetH) : 1;
    const rw = Math.max(160, Math.round((targetW * cap) / 2) * 2);
    const rh = Math.max(160, Math.round((targetH * cap) / 2) * 2);
    if (this.canvas.width !== rw || this.canvas.height !== rh) {
      this.renderer.setSize(rw, rh, false);
    }

    const aspect = rw / Math.max(1, rh);
    const fov = Math.max(15, Math.min(120, clip.transform.perspectiveFov ?? DEFAULT_FOV_DEG));
    const camDist = 1.0 / Math.tan(((fov * Math.PI) / 180) * 0.5);
    this.camera.fov = fov;
    this.camera.aspect = aspect;
    this.camera.position.set(0, 0, camDist);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();

    const cfg = { ...defaultModel3DConfig(), ...(clip.model3d ?? {}) };
    const ar = audioReactiveDelta;

    // Evaluate glTF animation deterministically at localTimeSec
    if (entry.animations.length > 0) {
      const wantedName = cfg.animationName || entry.animations[0].name;
      if (entry.activeActionName !== wantedName) {
        entry.mixer.stopAllAction();
        const found =
          entry.animations.find((a) => a.name === wantedName) ?? entry.animations[0];
        const act = entry.mixer.clipAction(found);
        act.setLoop(
          cfg.animationLoop !== false ? THREE.LoopRepeat : THREE.LoopOnce,
          Infinity
        );
        act.clampWhenFinished = true;
        act.play();
        entry.activeActionName = wantedName;
        entry.activeAction = act;
      }
      const animT = Math.max(0, localTimeSec * Math.max(0, cfg.animationSpeed ?? 1));
      entry.mixer.setTime(animT);
    }

    // Lighting presets matching Rust gltf_scene.rs
    const az = ((cfg.keyLightAzimuthDeg ?? 35) * Math.PI) / 180;
    const el = ((cfg.keyLightElevationDeg ?? 45) * Math.PI) / 180;
    this.keyLight.position.set(
      Math.cos(el) * Math.sin(az) * 5,
      Math.sin(el) * 5,
      Math.cos(el) * Math.cos(az) * 5
    );
    this.fillLight.position.set(-this.keyLight.position.x, 2, 3.5);

    if (cfg.lightPreset === 'dramatic') {
      this.keyLight.color.setRGB(1.0, 0.88, 0.72);
      this.fillLight.color.setRGB(0.22, 0.35, 0.75);
      this.hemiLight.intensity = (cfg.ambientIntensity ?? 0.65) * 0.6;
      this.keyLight.intensity = (cfg.keyLightIntensity ?? 1.4) * 1.35;
      this.fillLight.intensity = 0.55;
    } else if (cfg.lightPreset === 'neon') {
      this.keyLight.color.setRGB(0.95, 0.25, 0.9);
      this.fillLight.color.setRGB(0.15, 0.88, 1.0);
      this.hemiLight.intensity = (cfg.ambientIntensity ?? 0.65) * 0.8;
      this.keyLight.intensity = (cfg.keyLightIntensity ?? 1.4) * 1.25;
      this.fillLight.intensity = 1.1;
    } else if (cfg.lightPreset === 'flat') {
      this.keyLight.color.setRGB(1, 1, 1);
      this.fillLight.color.setRGB(1, 1, 1);
      this.hemiLight.intensity = 2.0;
      this.keyLight.intensity = 0.4;
      this.fillLight.intensity = 0.4;
    } else {
      this.keyLight.color.setRGB(1.0, 0.97, 0.93);
      this.fillLight.color.setRGB(0.55, 0.72, 1.0);
      this.hemiLight.intensity = cfg.ambientIntensity ?? 0.65;
      this.keyLight.intensity = cfg.keyLightIntensity ?? 1.4;
      this.fillLight.intensity = 0.6;
    }
    this.renderer.toneMappingExposure = cfg.exposure ?? 1.0;

    // Position & orient holder identically to Rust gltf_scene.rs
    const tx = evaluateKeyframedValue(clip, 'x', localTimeSec);
    const ty = evaluateKeyframedValue(clip, 'y', localTimeSec);
    const tz = evaluateKeyframedValue(clip, 'z', localTimeSec) + (ar?.z ?? 0);
    const sc = Math.max(0.05, evaluateKeyframedValue(clip, 'scale', localTimeSec) * (1 + (ar?.scale ?? 0)));
    const rx = (evaluateKeyframedValue(clip, 'rotX', localTimeSec) * Math.PI) / 180;
    const spinY = (cfg.autoSpinYDegPerSec ?? 0) * localTimeSec;
    const ry = ((evaluateKeyframedValue(clip, 'rotY', localTimeSec) + spinY + (ar?.rotY ?? 0)) * Math.PI) / 180;
    const rz = (evaluateKeyframedValue(clip, 'rotation', localTimeSec) * Math.PI) / 180;

    this.holder.clear();
    entry.root.position.set(-entry.normCenter[0], -entry.normCenter[1], -entry.normCenter[2]);
    this.holder.add(entry.root);
    this.holder.position.set(tx * aspect, -ty, tz * camDist * 0.5);
    this.holder.rotation.set(rx, ry, rz, 'YXZ');
    this.holder.scale.setScalar(sc * entry.normScale);

    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    return this.canvas;
  }

  /**
   * Immediately frees all cached 3D geometries, materials, and textures under critical memory pressure.
   */
  purgeAll() {
    for (const entry of this.models.values()) {
      this.disposeModelEntry(entry);
    }
    this.models.clear();
    this.holder?.clear();
  }

  dispose() {
    this.purgeAll();
    this.renderer?.dispose();
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.holder = null;
  }
}
