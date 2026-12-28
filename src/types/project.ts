export type MediaType = 'video' | 'audio' | 'image' | 'model3d';
export type ProxyStatus = 'none' | 'queued' | 'generating' | 'ready' | 'error';
export type ProxyMode = 'auto' | 'proxy' | 'original';
export type PreviewScale = 'auto' | 'full' | 'half' | 'quarter';
export type TrackKind = 'video' | 'audio' | 'text' | 'fx';
export type ClipKind =
  | 'video'
  | 'audio'
  | 'image'
  | 'text'
  | 'adjustment'
  | 'graphic'
  | 'effect'
  | 'model3d'
  | 'compound';
export type EffectPresetKind = 'impact-burst' | 'punch-zoom' | 'rgb-glitch' | 'vhs-scanline' | 'hard-blackout';
export type AudioMasterMode = 'passthrough' | 'encode' | 'loudnorm';

export interface EffectConfig {
  type: EffectPresetKind;
  intensity?: number;
  punchScale?: number;
  easing?: EasingKind;
  targetTrackId?: string | null;
  scope?: 'v1' | 'master';
}

export interface ClipEffect extends EffectConfig {
  id?: string;
  startSec: number;
  durationSec: number;
}
export type BlendMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'add';
export type MaskShape = 'none' | 'rect' | 'ellipse' | 'polygon';
export type EasingKind = 'linear' | 'easeInOut' | 'easeOut' | 'easeOutBack' | 'bezier';
export type ShakeMode = 'smooth' | 'impact-burst';
export type GraphicTemplateKind = 'pill-badge' | 'freeze-callout' | 'seam-divider' | 'lower-third-pill';
export type LightPreset3D = 'studio' | 'dramatic' | 'neon' | 'flat';
export type AudioReactiveTarget = 'scale' | 'shake' | 'z' | 'rotY' | 'exposure';

export interface Model3DConfig {
  animationName?: string | null;
  animationSpeed?: number; // default 1.0
  animationLoop?: boolean; // default true
  lightPreset?: LightPreset3D;
  ambientIntensity?: number; // 0..2, default 0.65
  keyLightIntensity?: number; // 0..3, default 1.4
  keyLightAzimuthDeg?: number; // -180..180, default 35
  keyLightElevationDeg?: number; // -90..90, default 45
  autoSpinYDegPerSec?: number; // turntable degrees/sec
  exposure?: number; // default 1.0
}

export interface SpeedRampPoint {
  id: string;
  timeOffsetSec: number; // output timeline offset relative to clip start
  speed: number; // 0.1..8.0x
  easing?: EasingKind;
}

export interface AudioReactiveBinding {
  id: string;
  enabled: boolean;
  sourceTrackId: string; // 'master' or track id
  target: AudioReactiveTarget;
  sensitivity: number; // 0..2
  smoothing: number; // 0..0.95
  threshold?: number; // 0..1
}

export interface MaskPoint {
  x: number; // 0..1 normalized
  y: number; // 0..1 normalized
  cx1?: number; // optional cubic Bezier handle in
  cy1?: number;
  cx2?: number; // optional cubic Bezier handle out
  cy2?: number;
}

export interface MaskTrackOffset {
  timeOffsetSec: number;
  dx: number;
  dy: number;
}

export interface MotionPreset {
  id: string;
  name: string;
  category: string;
  createdAt: string;
  transform?: Partial<ClipTransform>;
  color?: Partial<ColorGrade>;
  keyframes?: Partial<Record<KeyframableProperty, Keyframe[]>>;
  effects?: ClipEffect[];
  model3d?: Model3DConfig | null;
}

export interface KenBurnsConfig {
  enabled?: boolean;
  startScale: number;
  endScale: number;
  panX?: number;
  panY?: number;
  startPanX?: number;
  startPanY?: number;
  easing?: EasingKind;
}

export interface LowerThirdPillGraphic {
  title: string;
  subtitle?: string;
  accentColor: string;
  bgColor?: string;
  bgAlpha?: number;
  titleColor?: string;
  subtitleColor?: string;
  borderColor?: string | null;
  anchor?: 'bottom-left' | 'bottom-center';
  bottomMarginPx?: number;
  marginX?: number;
  fontFamily?: string;
  titleSize?: number;
  subtitleSize?: number;
}

export interface ViewportMask {
  x: number; // 0..1 normalized from left
  y: number; // 0..1 normalized from top
  w: number; // 0..1 normalized width
  h: number; // 0..1 normalized height
}

export interface GraphicTextSegment {
  text: string;
  color: string;
}

export interface PillBadgeGraphic {
  segments: GraphicTextSegment[];
  bgColor: string;
  bgAlpha?: number;
  borderColor: string;
  borderWidthPx?: number;
  glowColor?: string | null;
  yPosition: number;
  xPosition?: number;
  fontSize?: number;
  fontFamily?: string;
  popInAnim?: boolean;
}

export interface SpotlightSpec {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  dimAlpha: number;
}

export interface RingSpec {
  color: string;
  glowColor?: string | null;
  widthPx?: number;
}

export interface CalloutLine {
  text: string;
  color: string;
  size?: number;
  bold?: boolean;
}

export interface CalloutCardSpec {
  x: number;
  y: number;
  w: number;
  h: number;
  bgColor?: string;
  borderColor?: string;
  accentColor: string;
  fontFamily?: string;
  lines: CalloutLine[];
}

export interface ArrowSpec {
  from: [number, number];
  to: [number, number];
  color: string;
  widthPx?: number;
}

export interface FreezeCalloutGraphic {
  sourceClipId?: string | null;
  freezeAtSec?: number | null;
  spotlight?: SpotlightSpec | null;
  ring?: RingSpec | null;
  card?: CalloutCardSpec | null;
  arrow?: ArrowSpec | null;
  panelRect?: ViewportMask | null;
}

export interface SeamDividerGraphic {
  orientation?: 'horizontal' | 'vertical';
  position: number;
  heightPx: number;
  color: string;
  shadowPx?: number;
}

export interface GraphicConfig {
  template: GraphicTemplateKind;
  pill?: PillBadgeGraphic | null;
  callout?: FreezeCalloutGraphic | null;
  divider?: SeamDividerGraphic | null;
  lowerThird?: LowerThirdPillGraphic | null;
}

export type AspectPreset = '16:9' | '9:16' | '1:1' | '4:5';
export type BackgroundFillMode = 'black' | 'blur';
export type CaptionPresetId = 'clean-auto' | 'hormozi-pop' | 'hyper-meme' | 'podcast-minimal';

export type TransitionKind =
  | 'cross-dissolve'
  | 'dip-black'
  | 'dip-white'
  | 'flash-white'
  | 'wipe-left'
  | 'wipe-right'
  | 'slide-left'
  | 'zoom';

export type LutPresetId =
  | 'none'
  | 'teal-orange'
  | 'kodak-2383'
  | 'fuji-eterna'
  | 'noir'
  | 'warm-vintage'
  | 'dramatic-bw'
  | 'deep-fry'
  | 'red-rage'
  | 'custom';

export interface ChromaKeyConfig {
  enabled: boolean;
  color: string;
  similarity: number; // 0.01..0.6
  smoothness: number; // 0..0.4
  spill: number; // 0..1
}

export interface MaskConfig {
  shape: MaskShape;
  feather: number; // 0..0.35
  radius: number; // 0.1..0.5
  invert: boolean;
  points?: MaskPoint[]; // polygon / Bezier vertices (0..1)
  trackOffsets?: MaskTrackOffset[]; // optional motion-tracked mask offset path
}

export interface AudioFxConfig {
  denoise: number; // 0..1
  highpassHz: number; // 0..300
  eqLowDb: number; // -12..12
  eqMidDb: number; // -12..12
  eqHighDb: number; // -12..12
  normalize: boolean;
  deClick?: boolean;
  roomDeboxDb?: number;
  presenceDb?: number;
}

export type TextAnimationKind =
  | 'none'
  | 'fade'
  | 'slide-up'
  | 'slide-down'
  | 'slide-left'
  | 'slide-right'
  | 'pop'
  | 'zoom-in'
  | 'typewriter'
  | 'cinematic-reveal';

export interface SystemFontInfo {
  family: string;
  regularPath: string;
  boldPath: string | null;
  italicPath: string | null;
  boldItalicPath: string | null;
}

export interface SpriteMeta {
  cols: number;
  rows: number;
  count: number;
  frameWidth: number;
  frameHeight: number;
  intervalSec: number;
}

export interface MediaAsset {
  id: string;
  contentHash: string;
  path: string;
  name: string;
  mediaType: MediaType;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string | null;
  pixFmt: string | null;
  bitDepth: number;
  bitrateBps: number;
  fileSizeBytes: number;
  audioCodec: string | null;
  audioChannels: number;
  sampleRate: number;
  hasVideo: boolean;
  hasAudio: boolean;
  needsProxy: boolean;
  isAv1: boolean;
  is4k: boolean;
  proxyStatus: ProxyStatus;
  proxyProgress: number;
  proxyPath: string | null;
  peaksFile: string | null;
  spriteFile: string | null;
  spriteMeta: SpriteMeta | null;
  modelAnimations?: string[];
  modelMeshCount?: number;
}

export interface Keyframe {
  id: string;
  timeOffsetSec: number; // relative to clip start
  value: number;
  easing: EasingKind;
  bezier?: [number, number, number, number]; // [x1, y1, x2, y2] for easing === 'bezier'
}

export type KeyframableProperty =
  | 'x'
  | 'y'
  | 'z'
  | 'scale'
  | 'rotation'
  | 'rotX'
  | 'rotY'
  | 'opacity'
  | 'volume'
  | 'pan';

export interface ClipTransform {
  x: number; // -1..1 normalized
  y: number; // -1..1 normalized
  z?: number; // -2..2 depth offset (0 = screen plane)
  scale: number; // 1 = fit
  rotation: number; // degrees (Z roll)
  rotX?: number; // degrees (X pitch)
  rotY?: number; // degrees (Y yaw)
  perspectiveFov?: number; // vertical FOV degrees (20..90, default 45)
  backfaceCull?: boolean; // hide backside on >90 deg flips
  motionBlur?: number; // 0..1 directional shutter-angle motion blur
  opacity: number; // 0..1
  blendMode: BlendMode;
  shake?: number; // 0..1 comedic camera shake intensity
  shakeMode?: ShakeMode; // 'smooth' | 'impact-burst'
  viewportMask?: ViewportMask | null;
  cropTop: number;
  cropBottom: number;
  cropLeft: number;
  cropRight: number;
}

export interface ColorGrade {
  exposure: number; // -2..2
  contrast: number; // -1..1
  saturation: number; // -1..1
  vibrance: number; // -1..1
  temperature: number; // -1..1
  tint: number; // -1..1
  highlights: number; // -1..1
  shadows: number; // -1..1
  vignette: number; // 0..1
  lift: [number, number, number];
  gamma: [number, number, number];
  gain: [number, number, number];
  lutId: LutPresetId;
  customLutPath?: string | null;
  customLutName?: string | null;
}

export interface ClipTransition {
  kind: TransitionKind;
  durationSec: number;
}

export interface TextOverlayStyle {
  content: string;
  fontFamily: string;
  fontSize: number;
  color: string;
  bgColor: string;
  bgOpacity: number;
  strokeColor: string;
  strokeWidth: number;
  letterSpacing: number;
  x: number; // 0..1
  y: number; // 0..1
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right';
  animationIn: TextAnimationKind;
  animationOut: TextAnimationKind;
  animationDurationSec: number;
}

export interface TimelineClip {
  id: string;
  trackId: string;
  mediaId: string | null;
  kind: ClipKind;
  name: string;
  startSec: number;
  durationSec: number;
  sourceInSec: number;
  sourceDurationSec: number;
  speed: number;
  volume: number; // 0..2
  muted: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  linkedToClipId: string | null;
  transform: ClipTransform;
  color: ColorGrade;
  keyframes: Partial<Record<KeyframableProperty, Keyframe[]>>;
  kenBurns?: KenBurnsConfig | null;
  chromaKey?: ChromaKeyConfig;
  mask?: MaskConfig;
  audioFx?: AudioFxConfig;
  transitionIn: ClipTransition | null;
  transitionOut: ClipTransition | null;
  text: TextOverlayStyle | null;
  graphic?: GraphicConfig | null;
  effect?: EffectConfig | null;
  effects?: ClipEffect[];
  model3d?: Model3DConfig | null;
  speedRamp?: SpeedRampPoint[];
  audioReactive?: AudioReactiveBinding[];
  subjectMattePath?: string | null;
  compoundClips?: TimelineClip[];
  compoundTracks?: Track[];
}

export interface Track {
  id: string;
  name: string;
  kind: TrackKind;
  order: number; // lower = bottom layer
  muted: boolean;
  solo: boolean;
  hidden: boolean;
  locked: boolean;
  volume: number; // 0..2
  pan: number; // -1..1
  autoSilenceDrop?: boolean;
  duckDepthDb?: number; // default -12
  duckAttackSec?: number; // default 0.08
  duckReleaseSec?: number; // default 0.35
}

export interface TimelineMarker {
  id: string;
  timeSec: number;
  label: string;
  color: string;
}

export interface WordTiming {
  word: string;
  startSec: number;
  endSec: number;
  emphasis?: boolean;
}

export interface CaptionStyleConfig {
  preset: CaptionPresetId;
  fontFamily: string;
  fontSize: number;
  primaryColor: string;
  highlightColor: string;
  outlineColor: string;
  yPosition: number; // 0.12..0.94 from top
  uppercase: boolean;
}

export interface SfxAsset {
  id: string;
  name: string;
  category: 'builtin' | 'custom';
  path: string;
  durationSec: number;
}

export interface BgmAsset {
  id: string;
  name: string;
  mood: string;
  bpm: number;
  category: 'builtin' | 'custom';
  path: string;
  durationSec: number;
}

export interface CaptionCue {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  words?: WordTiming[];
}

export interface HardwareCapabilities {
  ffmpegVersion: string;
  ffmpegPath: string;
  d3d11va: boolean;
  dxva2: boolean;
  h264Amf: boolean;
  hevcAmf: boolean;
  vppAmf: boolean;
  libwebp: boolean;
}

export interface CacheStats {
  cacheDir: string;
  usedBytes: number;
  maxBytes: number;
  fileCount: number;
}

export interface BootstrapInfo {
  mediaServerPort: number;
  mediaServerToken: string;
  capabilities: HardwareCapabilities | null;
  cacheStats: CacheStats;
  initialProjectPath?: string | null;
}

export interface SystemTelemetry {
  totalRamMb: number;
  usedRamMb: number;
  freeRamMb: number;
  appRamMb: number;
  cpuUsagePct: number;
  cacheUsedMb: number;
  cacheMaxMb: number;
  activeProxies: number;
  memoryPressure: 'normal' | 'elevated' | 'critical';
}

export interface LosslessEligibility {
  eligible: boolean;
  smartRenderEligible: boolean;
  cleanPercent: number;
  estimatedSpeedup: number;
  reasons: string[];
  clipCount: number;
}

export interface ExportProgressEvent {
  status: 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  fps: number;
  speed: string;
  etaSec: number | null;
  outputPath: string;
  modeUsed: string;
  error: string | null;
}

export interface ProjectFile {
  version: 1;
  name: string;
  width: number;
  height: number;
  fps: number;
  backgroundFill?: BackgroundFillMode;
  captionStyle?: CaptionStyleConfig;
  media: MediaAsset[];
  tracks: Track[];
  clips: TimelineClip[];
  markers: TimelineMarker[];
  captions: CaptionCue[];
}

export function defaultCaptionStyle(preset: CaptionPresetId = 'clean-auto'): CaptionStyleConfig {
  if (preset === 'hormozi-pop') {
    return {
      preset,
      fontFamily: 'Impact',
      fontSize: 0,
      primaryColor: '#FFFFFF',
      highlightColor: '#FACC15',
      outlineColor: '#000000',
      yPosition: 0.76,
      uppercase: true,
    };
  }
  if (preset === 'hyper-meme') {
    return {
      preset,
      fontFamily: 'Impact',
      fontSize: 0,
      primaryColor: '#FFFFFF',
      highlightColor: '#FACC15',
      outlineColor: '#000000',
      yPosition: 0.74,
      uppercase: true,
    };
  }
  if (preset === 'podcast-minimal') {
    return {
      preset,
      fontFamily: 'Segoe UI',
      fontSize: 0,
      primaryColor: '#F8FAFC',
      highlightColor: '#22D3EE',
      outlineColor: '#000000',
      yPosition: 0.80,
      uppercase: false,
    };
  }
  return {
    preset: 'clean-auto',
    fontFamily: 'Segoe UI',
    fontSize: 0,
    primaryColor: '#FFFFFF',
    highlightColor: '#FACC15',
    outlineColor: '#000000',
    yPosition: 0.80,
    uppercase: false,
  };
}

export function defaultTransform(): ClipTransform {
  return {
    x: 0,
    y: 0,
    z: 0,
    scale: 1,
    rotation: 0,
    rotX: 0,
    rotY: 0,
    perspectiveFov: 45,
    backfaceCull: false,
    motionBlur: 0,
    opacity: 1,
    blendMode: 'normal',
    shake: 0,
    shakeMode: 'smooth',
    viewportMask: null,
    cropTop: 0,
    cropBottom: 0,
    cropLeft: 0,
    cropRight: 0,
  };
}

export function defaultModel3DConfig(): Model3DConfig {
  return {
    animationName: null,
    animationSpeed: 1,
    animationLoop: true,
    lightPreset: 'studio',
    ambientIntensity: 0.65,
    keyLightIntensity: 1.4,
    keyLightAzimuthDeg: 35,
    keyLightElevationDeg: 45,
    autoSpinYDegPerSec: 0,
    exposure: 1.0,
  };
}

export function defaultPillGraphic(): GraphicConfig {
  return {
    template: 'pill-badge',
    pill: {
      segments: [
        { text: 'DIKEJAR', color: '#FFFFFF' },
        { text: 'POCONG 200 KM/H!!', color: '#FACC15' },
      ],
      bgColor: '#131722',
      bgAlpha: 0.95,
      borderColor: '#FACC15',
      borderWidthPx: 5,
      glowColor: '#FF5436',
      yPosition: 0.3833,
      xPosition: 0.5,
      fontSize: 0,
      fontFamily: 'Arial Black',
      popInAnim: true,
    },
  };
}

export function defaultCalloutGraphic(): GraphicConfig {
  return {
    template: 'freeze-callout',
    callout: {
      sourceClipId: null,
      freezeAtSec: null,
      spotlight: { cx: 0.68, cy: 0.56, rx: 0.14, ry: 0.14, dimAlpha: 0.58 },
      ring: { color: '#FACC15', glowColor: '#FF5436', widthPx: 8 },
      card: {
        x: 0.05,
        y: 0.48,
        w: 0.44,
        h: 0.16,
        bgColor: '#10141E',
        borderColor: '#FACC15',
        accentColor: '#FF5436',
        fontFamily: 'Arial Black',
        lines: [
          { text: 'CHARACTER', color: '#FACC15', size: 0, bold: true },
          { text: 'AFK MODE', color: '#FFFFFF', size: 0, bold: true },
        ],
      },
      arrow: { from: [0.49, 0.56], to: [0.55, 0.56], color: '#FACC15', widthPx: 10 },
      panelRect: null,
    },
  };
}

export function defaultDividerGraphic(): GraphicConfig {
  return {
    template: 'seam-divider',
    divider: {
      orientation: 'horizontal',
      position: 0.3833,
      heightPx: 4,
      color: '#FACC15',
      shadowPx: 4,
    },
  };
}

export function defaultLowerThirdGraphic(): GraphicConfig {
  return {
    template: 'lower-third-pill',
    lowerThird: {
      title: 'Chapter Title',
      subtitle: 'Subtitle · Year',
      accentColor: '#FACC15',
      bgColor: '#0F1420',
      bgAlpha: 0.92,
      titleColor: '#FFFFFF',
      subtitleColor: '#CBD5E1',
      borderColor: null,
      anchor: 'bottom-left',
      bottomMarginPx: 112,
      marginX: 0.05,
      fontFamily: 'Segoe UI',
      titleSize: 0,
      subtitleSize: 0,
    },
  };
}

export function defaultColorGrade(): ColorGrade {
  return {
    exposure: 0,
    contrast: 0,
    saturation: 0,
    vibrance: 0,
    temperature: 0,
    tint: 0,
    highlights: 0,
    shadows: 0,
    vignette: 0,
    lift: [0, 0, 0],
    gamma: [0, 0, 0],
    gain: [0, 0, 0],
    lutId: 'none',
    customLutPath: null,
    customLutName: null,
  };
}

export function defaultChromaKey(): ChromaKeyConfig {
  return {
    enabled: false,
    color: '#00B140',
    similarity: 0.22,
    smoothness: 0.08,
    spill: 0.35,
  };
}

export function defaultMask(): MaskConfig {
  return {
    shape: 'none',
    feather: 0.05,
    radius: 0.42,
    invert: false,
  };
}

export function defaultAudioFx(): AudioFxConfig {
  return {
    denoise: 0,
    highpassHz: 0,
    eqLowDb: 0,
    eqMidDb: 0,
    eqHighDb: 0,
    normalize: false,
  };
}

export function defaultTextStyle(content = 'VEKTOR TITLE'): TextOverlayStyle {
  return {
    content,
    fontFamily: 'Segoe UI',
    fontSize: 54,
    color: '#F8FAFC',
    bgColor: '#0A0C10',
    bgOpacity: 0.65,
    strokeColor: '#000000',
    strokeWidth: 0,
    letterSpacing: 0,
    x: 0.5,
    y: 0.82,
    bold: true,
    italic: false,
    align: 'center',
    animationIn: 'slide-up',
    animationOut: 'fade',
    animationDurationSec: 0.55,
  };
}
