use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub output_path: String,
    pub mode: String, // "lossless" | "smart" | "encode" | "full"
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub codec: String, // "h264_amf" | "hevc_amf" | "libx264"
    pub quality_qp: u32,
    pub audio_bitrate_kbps: u32,
    pub total_duration_sec: f64,
    pub range_start_sec: Option<f64>,
    pub range_end_sec: Option<f64>,
    pub tracks: Vec<ExportTrack>,
    pub clips: Vec<ExportClip>,
    pub captions: Vec<ExportCaption>,
    #[serde(default = "default_bg_fill")]
    pub background_fill: String, // "black" | "blur"
    #[serde(default)]
    pub caption_style: ExportCaptionStyle,
    #[serde(default)]
    pub draw_safe_zones: bool,
    #[serde(default = "default_audio_mode")]
    pub audio_mode: String, // "passthrough" | "encode" | "loudnorm"
    #[serde(default)]
    pub loop_safe_fade_ms: u32, // e.g. 45 -> 10ms hsin fade-in + 45ms hsin fade-out
}

fn default_bg_fill() -> String {
    "black".to_string()
}

fn default_audio_mode() -> String {
    "passthrough".to_string()
}

fn default_one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTrack {
    pub id: String,
    pub kind: String, // "video" | "audio" | "text" | "fx"
    #[serde(default)]
    pub order: i32,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub solo: bool,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default = "default_one")]
    pub volume: f64,
    #[serde(default)]
    pub pan: f64,
    #[serde(default)]
    pub auto_silence_drop: bool,
    #[serde(default)]
    pub duck_depth_db: Option<f64>,
    #[serde(default)]
    pub duck_attack_sec: Option<f64>,
    #[serde(default)]
    pub duck_release_sec: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportKeyframe {
    #[serde(alias = "timeSec")]
    pub time_offset_sec: f64,
    pub value: f64,
    #[serde(default = "default_easing")]
    pub easing: String, // "linear" | "easeInOut" | "easeOut" | "easeOutBack" | "bezier"
    #[serde(default)]
    pub bezier: Option<[f64; 4]>,
}

fn default_easing() -> String {
    "linear".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportKeyframes {
    #[serde(default)]
    pub x: Vec<ExportKeyframe>,
    #[serde(default)]
    pub y: Vec<ExportKeyframe>,
    #[serde(default)]
    pub z: Vec<ExportKeyframe>,
    #[serde(default)]
    pub scale: Vec<ExportKeyframe>,
    #[serde(default)]
    pub rotation: Vec<ExportKeyframe>,
    #[serde(default)]
    pub rot_x: Vec<ExportKeyframe>,
    #[serde(default)]
    pub rot_y: Vec<ExportKeyframe>,
    #[serde(default)]
    pub opacity: Vec<ExportKeyframe>,
    #[serde(default)]
    pub volume: Vec<ExportKeyframe>,
    #[serde(default)]
    pub pan: Vec<ExportKeyframe>,
}

impl ExportKeyframes {
    pub fn has_any_animation(&self) -> bool {
        let anim = |kfs: &[ExportKeyframe]| {
            kfs.len() >= 2
                && kfs
                    .windows(2)
                    .any(|w| (w[0].value - w[1].value).abs() > 1e-4)
        };
        anim(&self.x)
            || anim(&self.y)
            || anim(&self.z)
            || anim(&self.scale)
            || anim(&self.rotation)
            || anim(&self.rot_x)
            || anim(&self.rot_y)
            || anim(&self.opacity)
            || anim(&self.volume)
            || anim(&self.pan)
    }

    pub fn has_3d_animation(&self) -> bool {
        let any_nonzero = |kfs: &[ExportKeyframe]| kfs.iter().any(|k| k.value.abs() > 1e-4);
        any_nonzero(&self.z) || any_nonzero(&self.rot_x) || any_nonzero(&self.rot_y)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportChromaKey {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_chroma_color")]
    pub color: String,
    #[serde(default = "default_chroma_sim")]
    pub similarity: f64,
    #[serde(default = "default_chroma_smooth")]
    pub smoothness: f64,
    #[serde(default = "default_chroma_spill")]
    pub spill: f64,
}

fn default_chroma_color() -> String {
    "#00B140".to_string()
}
fn default_chroma_sim() -> f64 {
    0.22
}
fn default_chroma_smooth() -> f64 {
    0.08
}
fn default_chroma_spill() -> f64 {
    0.35
}

impl Default for ExportChromaKey {
    fn default() -> Self {
        Self {
            enabled: false,
            color: default_chroma_color(),
            similarity: default_chroma_sim(),
            smoothness: default_chroma_smooth(),
            spill: default_chroma_spill(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportMaskPoint {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub cx1: Option<f64>,
    #[serde(default)]
    pub cy1: Option<f64>,
    #[serde(default)]
    pub cx2: Option<f64>,
    #[serde(default)]
    pub cy2: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportMaskTrackOffset {
    pub time_offset_sec: f64,
    pub dx: f64,
    pub dy: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportMask {
    #[serde(default = "default_none")]
    pub shape: String, // "none" | "rect" | "ellipse" | "polygon"
    #[serde(default = "default_mask_feather")]
    pub feather: f64,
    #[serde(default = "default_mask_radius")]
    pub radius: f64,
    #[serde(default)]
    pub invert: bool,
    #[serde(default)]
    pub points: Vec<ExportMaskPoint>,
    #[serde(default)]
    pub track_offsets: Vec<ExportMaskTrackOffset>,
}

fn default_none() -> String {
    "none".to_string()
}
fn default_mask_feather() -> f64 {
    0.05
}
fn default_mask_radius() -> f64 {
    0.42
}

impl Default for ExportMask {
    fn default() -> Self {
        Self {
            shape: "none".to_string(),
            feather: 0.05,
            radius: 0.42,
            invert: false,
            points: Vec::new(),
            track_offsets: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportModel3DConfig {
    #[serde(default)]
    pub animation_name: Option<String>,
    #[serde(default = "default_one")]
    pub animation_speed: f64,
    #[serde(default = "default_true")]
    pub animation_loop: bool,
    #[serde(default = "default_light_preset")]
    pub light_preset: String, // "studio" | "dramatic" | "neon" | "flat"
    #[serde(default = "default_ambient")]
    pub ambient_intensity: f64,
    #[serde(default = "default_key_light")]
    pub key_light_intensity: f64,
    #[serde(default = "default_key_az")]
    pub key_light_azimuth_deg: f64,
    #[serde(default = "default_key_el")]
    pub key_light_elevation_deg: f64,
    #[serde(default)]
    pub auto_spin_y_deg_per_sec: f64,
    #[serde(default = "default_one")]
    pub exposure: f64,
}

fn default_light_preset() -> String {
    "studio".to_string()
}
fn default_ambient() -> f64 {
    0.65
}
fn default_key_light() -> f64 {
    1.4
}
fn default_key_az() -> f64 {
    35.0
}
fn default_key_el() -> f64 {
    45.0
}

impl Default for ExportModel3DConfig {
    fn default() -> Self {
        Self {
            animation_name: None,
            animation_speed: 1.0,
            animation_loop: true,
            light_preset: default_light_preset(),
            ambient_intensity: default_ambient(),
            key_light_intensity: default_key_light(),
            key_light_azimuth_deg: default_key_az(),
            key_light_elevation_deg: default_key_el(),
            auto_spin_y_deg_per_sec: 0.0,
            exposure: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSpeedRampPoint {
    pub time_offset_sec: f64,
    pub speed: f64,
    #[serde(default = "default_easing")]
    pub easing: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAudioReactiveBinding {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_master_str")]
    pub source_track_id: String,
    pub target: String, // "scale" | "shake" | "z" | "rotY" | "exposure"
    #[serde(default = "default_half")]
    pub sensitivity: f64,
    #[serde(default = "default_ar_smooth")]
    pub smoothing: f64,
    #[serde(default = "default_ar_thresh")]
    pub threshold: f64,
}

fn default_master_str() -> String {
    "master".to_string()
}
fn default_ar_smooth() -> f64 {
    0.35
}
fn default_ar_thresh() -> f64 {
    0.15
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAudioFx {
    #[serde(default)]
    pub denoise: f64, // 0..1
    #[serde(default)]
    pub highpass_hz: f64, // 0..300
    #[serde(default)]
    pub eq_low_db: f64, // -12..12
    #[serde(default)]
    pub eq_mid_db: f64, // -12..12
    #[serde(default)]
    pub eq_high_db: f64, // -12..12
    #[serde(default)]
    pub normalize: bool,
    #[serde(default)]
    pub de_click: bool,
    #[serde(default)]
    pub room_debox_db: f64, // e.g. -3.0 @ 380 Hz
    #[serde(default)]
    pub presence_db: f64, // e.g. +3.0 @ 3600 Hz
}

impl ExportAudioFx {
    pub fn is_active(&self) -> bool {
        self.denoise > 0.02
            || self.highpass_hz > 10.0
            || self.eq_low_db.abs() > 0.1
            || self.eq_mid_db.abs() > 0.1
            || self.eq_high_db.abs() > 0.1
            || self.normalize
            || self.de_click
            || self.room_debox_db.abs() > 0.1
            || self.presence_db.abs() > 0.1
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportKenBurns {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_one")]
    pub start_scale: f64,
    #[serde(default = "default_kb_end_scale")]
    pub end_scale: f64,
    #[serde(default)]
    pub pan_x: f64,
    #[serde(default)]
    pub pan_y: f64,
    #[serde(default)]
    pub start_pan_x: f64,
    #[serde(default)]
    pub start_pan_y: f64,
    #[serde(default = "default_easing")]
    pub easing: String, // "linear" | "easeInOut" | "easeOut" | "easeOutBack"
}

fn default_kb_end_scale() -> f64 {
    1.05
}

impl ExportKenBurns {
    pub fn is_active(&self) -> bool {
        self.enabled
            && ((self.end_scale - self.start_scale).abs() > 1e-4
                || (self.start_scale - 1.0).abs() > 1e-4
                || self.pan_x.abs() > 1e-4
                || self.pan_y.abs() > 1e-4
                || self.start_pan_x.abs() > 1e-4
                || self.start_pan_y.abs() > 1e-4)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEffectConfig {
    #[serde(rename = "type", alias = "kind")]
    pub effect_type: String, // "impact-burst" | "punch-zoom" | "rgb-glitch" | "vhs-scanline" | "hard-blackout"
    #[serde(default = "default_fx_intensity")]
    pub intensity: f64,
    #[serde(default = "default_fx_punch_scale")]
    pub punch_scale: f64,
    #[serde(default = "default_fx_easing")]
    pub easing: String,
    #[serde(default)]
    pub target_track_id: Option<String>,
    #[serde(default)]
    pub scope: Option<String>, // "v1" (default) | "master"
}

fn default_fx_intensity() -> f64 {
    0.35
}
fn default_fx_punch_scale() -> f64 {
    1.06
}
fn default_fx_easing() -> String {
    "easeOutBack".to_string()
}
fn default_fx_dur() -> f64 {
    0.25
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportClipEffect {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default, alias = "startOffsetSec")]
    pub start_sec: f64,
    #[serde(default = "default_fx_dur")]
    pub duration_sec: f64,
    #[serde(flatten)]
    pub effect: ExportEffectConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportClip {
    pub id: String,
    pub track_id: String,
    #[serde(default)]
    pub media_id: Option<String>,
    pub kind: String, // "video" | "audio" | "image" | "text" | "adjustment" | "graphic" | "effect"
    pub start_sec: f64,
    pub duration_sec: f64,
    #[serde(default)]
    pub source_in_sec: f64,
    #[serde(default = "default_one")]
    pub speed: f64,
    #[serde(default = "default_one")]
    pub volume: f64,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub fade_in_sec: f64,
    #[serde(default)]
    pub fade_out_sec: f64,
    #[serde(default)]
    pub transform: ExportTransform,
    #[serde(default)]
    pub color: ExportColorGrade,
    #[serde(default)]
    pub keyframes: ExportKeyframes,
    #[serde(default)]
    pub ken_burns: Option<ExportKenBurns>,
    #[serde(default)]
    pub chroma_key: ExportChromaKey,
    #[serde(default)]
    pub mask: ExportMask,
    #[serde(default)]
    pub audio_fx: ExportAudioFx,
    #[serde(default)]
    pub transition_in: Option<ExportTransition>,
    #[serde(default)]
    pub transition_out: Option<ExportTransition>,
    #[serde(default)]
    pub text: Option<ExportTextStyle>,
    #[serde(default)]
    pub graphic: Option<ExportGraphicConfig>,
    #[serde(default)]
    pub effect: Option<ExportEffectConfig>,
    #[serde(default)]
    pub effects: Vec<ExportClipEffect>,
    #[serde(default)]
    pub model3d: Option<ExportModel3DConfig>,
    #[serde(default)]
    pub speed_ramp: Vec<ExportSpeedRampPoint>,
    #[serde(default)]
    pub audio_reactive: Vec<ExportAudioReactiveBinding>,
    #[serde(default)]
    pub subject_matte_path: Option<String>,
    #[serde(default)]
    pub compound_clips: Vec<ExportClip>,
    #[serde(default)]
    pub compound_tracks: Vec<ExportTrack>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportViewportMask {
    pub x: f64, // 0..1 normalized from left
    pub y: f64, // 0..1 normalized from top
    pub w: f64, // 0..1 normalized width
    pub h: f64, // 0..1 normalized height
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTransform {
    pub x: f64,        // normalized -1..1
    pub y: f64,        // normalized -1..1
    #[serde(default)]
    pub z: f64,        // -2..2 depth offset
    pub scale: f64,    // 1.0 = fit
    pub rotation: f64, // degrees (Z roll)
    #[serde(default)]
    pub rot_x: f64,    // degrees (X pitch)
    #[serde(default)]
    pub rot_y: f64,    // degrees (Y yaw)
    #[serde(default = "default_fov")]
    pub perspective_fov: f64, // vertical FOV degrees
    #[serde(default)]
    pub backface_cull: bool,
    #[serde(default)]
    pub motion_blur: f64, // 0..1 directional shutter blur
    pub opacity: f64,  // 0..1
    #[serde(default = "default_blend")]
    pub blend_mode: String, // "normal" | "multiply" | "screen" | "overlay" | "add"
    #[serde(default)]
    pub shake: f64, // 0..1 comedic camera shake intensity
    #[serde(default = "default_shake_mode")]
    pub shake_mode: String, // "smooth" | "impact-burst"
    #[serde(default)]
    pub viewport_mask: Option<ExportViewportMask>,
    pub crop_top: f64,
    pub crop_bottom: f64,
    pub crop_left: f64,
    pub crop_right: f64,
}

fn default_fov() -> f64 {
    45.0
}

fn default_blend() -> String {
    "normal".to_string()
}

fn default_shake_mode() -> String {
    "smooth".to_string()
}

impl Default for ExportTransform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            z: 0.0,
            scale: 1.0,
            rotation: 0.0,
            rot_x: 0.0,
            rot_y: 0.0,
            perspective_fov: 45.0,
            backface_cull: false,
            motion_blur: 0.0,
            opacity: 1.0,
            blend_mode: "normal".to_string(),
            shake: 0.0,
            shake_mode: "smooth".to_string(),
            viewport_mask: None,
            crop_top: 0.0,
            crop_bottom: 0.0,
            crop_left: 0.0,
            crop_right: 0.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportColorGrade {
    pub exposure: f64,   // -2..2
    pub contrast: f64,   // -1..1
    pub saturation: f64, // -1..1
    pub vibrance: f64,   // -1..1
    pub temperature: f64, // -1..1
    pub tint: f64,       // -1..1
    pub highlights: f64, // -1..1
    pub shadows: f64,    // -1..1
    pub vignette: f64,   // 0..1
    pub lift: [f64; 3],  // RGB offset -0.5..0.5
    pub gamma: [f64; 3], // RGB offset -0.5..0.5
    pub gain: [f64; 3],  // RGB offset -0.5..0.5
    pub lut_id: String,  // "none" | "teal-orange" | ... | "custom"
    #[serde(default)]
    pub custom_lut_path: Option<String>,
}

impl Default for ExportColorGrade {
    fn default() -> Self {
        Self {
            exposure: 0.0,
            contrast: 0.0,
            saturation: 0.0,
            vibrance: 0.0,
            temperature: 0.0,
            tint: 0.0,
            highlights: 0.0,
            shadows: 0.0,
            vignette: 0.0,
            lift: [0.0, 0.0, 0.0],
            gamma: [0.0, 0.0, 0.0],
            gain: [0.0, 0.0, 0.0],
            lut_id: "none".to_string(),
            custom_lut_path: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTransition {
    pub kind: String,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTextStyle {
    pub content: String,
    #[serde(default = "default_font_family")]
    pub font_family: String,
    pub font_size: f64,
    pub color: String,
    pub bg_color: String,
    pub bg_opacity: f64,
    #[serde(default = "default_stroke_color")]
    pub stroke_color: String,
    #[serde(default)]
    pub stroke_width: f64,
    pub x: f64, // 0..1 normalized
    pub y: f64, // 0..1 normalized
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default = "default_align")]
    pub align: String, // "left" | "center" | "right"
    #[serde(default = "default_anim")]
    pub animation_in: String,
    #[serde(default = "default_anim")]
    pub animation_out: String,
    #[serde(default = "default_anim_dur")]
    pub animation_duration_sec: f64,
}

fn default_font_family() -> String {
    "Segoe UI".to_string()
}
fn default_stroke_color() -> String {
    "#000000".to_string()
}
fn default_align() -> String {
    "center".to_string()
}
fn default_anim() -> String {
    "none".to_string()
}
fn default_anim_dur() -> f64 {
    0.55
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportWordTiming {
    pub word: String,
    pub start_sec: f64,
    pub end_sec: f64,
    #[serde(default)]
    pub emphasis: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCaptionStyle {
    #[serde(default = "default_cap_preset")]
    pub preset: String, // "clean-auto" | "hormozi-pop" | "hyper-meme" | "podcast-minimal"
    #[serde(default)]
    pub font_family: String,
    #[serde(default)]
    pub font_size: f64,
    #[serde(default = "default_cap_primary")]
    pub primary_color: String,
    #[serde(default = "default_cap_highlight")]
    pub highlight_color: String,
    #[serde(default = "default_stroke_color")]
    pub outline_color: String,
    #[serde(default = "default_cap_y")]
    pub y_position: f64, // 0.12..0.94 normalized from top (0.76 = Shorts safe zone)
    #[serde(default)]
    pub uppercase: bool,
}

fn default_cap_preset() -> String {
    "clean-auto".to_string()
}
fn default_cap_primary() -> String {
    "#FFFFFF".to_string()
}
fn default_cap_highlight() -> String {
    "#FACC15".to_string()
}
fn default_cap_y() -> f64 {
    0.78
}

impl Default for ExportCaptionStyle {
    fn default() -> Self {
        Self {
            preset: default_cap_preset(),
            font_family: String::new(),
            font_size: 0.0,
            primary_color: default_cap_primary(),
            highlight_color: default_cap_highlight(),
            outline_color: default_stroke_color(),
            y_position: default_cap_y(),
            uppercase: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCaption {
    pub id: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub text: String,
    #[serde(default)]
    pub words: Vec<ExportWordTiming>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportGraphicTextSegment {
    pub text: String,
    #[serde(default = "default_cap_primary")]
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPillBadgeGraphic {
    #[serde(default)]
    pub segments: Vec<ExportGraphicTextSegment>,
    #[serde(default = "default_pill_bg")]
    pub bg_color: String,
    #[serde(default = "default_pill_bg_alpha")]
    pub bg_alpha: f64,
    #[serde(default = "default_cap_highlight")]
    pub border_color: String,
    #[serde(default = "default_pill_border_w")]
    pub border_width_px: f64,
    #[serde(default = "default_pill_glow")]
    pub glow_color: Option<String>,
    #[serde(default = "default_pill_y")]
    pub y_position: f64,
    #[serde(default = "default_half")]
    pub x_position: f64,
    #[serde(default)]
    pub font_size: f64,
    #[serde(default = "default_graphic_font")]
    pub font_family: String,
    #[serde(default = "default_true")]
    pub pop_in_anim: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSpotlightSpec {
    pub cx: f64,
    pub cy: f64,
    pub rx: f64,
    pub ry: f64,
    #[serde(default = "default_dim_alpha")]
    pub dim_alpha: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRingSpec {
    #[serde(default = "default_cap_highlight")]
    pub color: String,
    #[serde(default)]
    pub glow_color: Option<String>,
    #[serde(default = "default_ring_width")]
    pub width_px: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCalloutLine {
    pub text: String,
    #[serde(default = "default_cap_primary")]
    pub color: String,
    #[serde(default)]
    pub size: f64,
    #[serde(default = "default_true")]
    pub bold: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCalloutCardSpec {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default = "default_pill_bg")]
    pub bg_color: String,
    #[serde(default = "default_cap_highlight")]
    pub border_color: String,
    #[serde(default = "default_accent_hex")]
    pub accent_color: String,
    #[serde(default = "default_graphic_font")]
    pub font_family: String,
    #[serde(default)]
    pub lines: Vec<ExportCalloutLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportArrowSpec {
    pub from: [f64; 2],
    pub to: [f64; 2],
    #[serde(default = "default_cap_highlight")]
    pub color: String,
    #[serde(default = "default_arrow_width")]
    pub width_px: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFreezeCalloutGraphic {
    #[serde(default)]
    pub source_clip_id: Option<String>,
    #[serde(default)]
    pub freeze_at_sec: Option<f64>,
    #[serde(default)]
    pub spotlight: Option<ExportSpotlightSpec>,
    #[serde(default)]
    pub ring: Option<ExportRingSpec>,
    #[serde(default)]
    pub card: Option<ExportCalloutCardSpec>,
    #[serde(default)]
    pub arrow: Option<ExportArrowSpec>,
    #[serde(default)]
    pub panel_rect: Option<ExportViewportMask>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSeamDividerGraphic {
    #[serde(default = "default_horizontal")]
    pub orientation: String,
    #[serde(default = "default_pill_y")]
    pub position: f64,
    #[serde(default = "default_divider_h")]
    pub height_px: f64,
    #[serde(default = "default_cap_highlight")]
    pub color: String,
    #[serde(default = "default_divider_shadow")]
    pub shadow_px: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLowerThirdPillGraphic {
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    #[serde(default = "default_cap_highlight")]
    pub accent_color: String,
    #[serde(default = "default_lt_bg")]
    pub bg_color: String,
    #[serde(default = "default_lt_bg_alpha")]
    pub bg_alpha: f64,
    #[serde(default = "default_cap_primary")]
    pub title_color: String,
    #[serde(default = "default_lt_sub_color")]
    pub subtitle_color: String,
    #[serde(default)]
    pub border_color: Option<String>,
    #[serde(default = "default_lt_anchor")]
    pub anchor: String, // "bottom-left" | "bottom-center"
    #[serde(default = "default_lt_bottom_margin")]
    pub bottom_margin_px: f64, // defaults to 112px @ 1080p (>= 90px YouTube scrubber clearance)
    #[serde(default = "default_lt_margin_x")]
    pub margin_x: f64, // 0.05 (5% from left for bottom-left anchor)
    #[serde(default = "default_font_family")]
    pub font_family: String,
    #[serde(default)]
    pub title_size: f64,
    #[serde(default)]
    pub subtitle_size: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportGraphicConfig {
    pub template: String, // "pill-badge" | "freeze-callout" | "seam-divider" | "lower-third-pill"
    #[serde(default)]
    pub pill: Option<ExportPillBadgeGraphic>,
    #[serde(default)]
    pub callout: Option<ExportFreezeCalloutGraphic>,
    #[serde(default)]
    pub divider: Option<ExportSeamDividerGraphic>,
    #[serde(default)]
    pub lower_third: Option<ExportLowerThirdPillGraphic>,
}

fn default_lt_bg() -> String {
    "#0F1420".to_string()
}
fn default_lt_bg_alpha() -> f64 {
    0.92
}
fn default_lt_sub_color() -> String {
    "#CBD5E1".to_string()
}
fn default_lt_anchor() -> String {
    "bottom-left".to_string()
}
fn default_lt_bottom_margin() -> f64 {
    112.0
}
fn default_lt_margin_x() -> f64 {
    0.05
}

fn default_pill_bg() -> String {
    "#131722".to_string()
}
fn default_pill_bg_alpha() -> f64 {
    0.95
}
fn default_pill_border_w() -> f64 {
    5.0
}
fn default_pill_glow() -> Option<String> {
    Some("#FF5436".to_string())
}
fn default_pill_y() -> f64 {
    0.3833
}
fn default_half() -> f64 {
    0.5
}
fn default_graphic_font() -> String {
    "Arial Black".to_string()
}
fn default_true() -> bool {
    true
}
fn default_dim_alpha() -> f64 {
    0.58
}
fn default_ring_width() -> f64 {
    8.0
}
fn default_accent_hex() -> String {
    "#FF5436".to_string()
}
fn default_arrow_width() -> f64 {
    12.0
}
fn default_horizontal() -> String {
    "horizontal".to_string()
}
fn default_divider_h() -> f64 {
    4.0
}
fn default_divider_shadow() -> f64 {
    4.0
}
