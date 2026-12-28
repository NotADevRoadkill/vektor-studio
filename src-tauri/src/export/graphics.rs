use crate::error::{VektorError, VektorResult};
use crate::export::types::{
    ExportCalloutCardSpec, ExportFreezeCalloutGraphic, ExportGraphicConfig,
    ExportLowerThirdPillGraphic, ExportPillBadgeGraphic, ExportSeamDividerGraphic,
};
use crate::system::fonts::resolve_raw_font_path;
use ab_glyph::{Font, FontArc, PxScale, ScaleFont};
use parking_lot::RwLock;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Output of rendering a declarative Vektor graphic clip at 2x supersampling into a cached PNG.
/// Compact bounding box (`width x height` at `offset_x, offset_y`) minimizes FFmpeg overlay cost!
#[derive(Debug, Clone)]
pub struct RenderedGraphic {
    pub png_path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub offset_x: i32,
    pub offset_y: i32,
    pub pop_in_anim: bool,
}

static PARSED_FONTS: OnceLock<RwLock<HashMap<String, FontArc>>> = OnceLock::new();

fn load_font(family: &str, bold: bool) -> Option<FontArc> {
    let raw_path = resolve_raw_font_path(family, bold, false);
    let cache = PARSED_FONTS.get_or_init(|| RwLock::new(HashMap::new()));
    if let Some(f) = cache.read().get(&raw_path) {
        return Some(f.clone());
    }
    let bytes = std::fs::read(&raw_path).ok()?;
    let font = FontArc::try_from_vec(bytes).ok()?;
    cache.write().insert(raw_path, font.clone());
    Some(font)
}

pub fn graphics_cache_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local)
            .join("com.vektor.studio")
            .join("cache")
            .join("vektor_cache")
            .join("graphics");
    }
    std::env::temp_dir().join("vektor_cache").join("graphics")
}

/// Renders (or hits SHA-256 disk cache for) any native declarative graphic clip at 2x supersampling.
pub fn render_or_get_cached_graphic(
    spec: &ExportGraphicConfig,
    canvas_w: u32,
    canvas_h: u32,
) -> VektorResult<RenderedGraphic> {
    let dir = graphics_cache_dir();
    std::fs::create_dir_all(&dir)?;

    let hash = compute_spec_hash(spec, canvas_w, canvas_h);
    let png_path = dir.join(format!("{hash}.png"));

    let (out_w, out_h, offset_x, offset_y, pop_in) = compute_graphic_box(spec, canvas_w, canvas_h);

    // Instant cache hit: zero render time when unchanged!
    if std::fs::metadata(&png_path)
        .map(|m| m.is_file() && m.len() > 128)
        .unwrap_or(false)
    {
        return Ok(RenderedGraphic {
            png_path,
            width: out_w,
            height: out_h,
            offset_x,
            offset_y,
            pop_in_anim: pop_in,
        });
    }

    // Render at 2x supersampling for crisp edges, smooth strokes & soft glows, then box-downsample 2x2
    let ss_w = (out_w * 2).max(4);
    let ss_h = (out_h * 2).max(4);
    let mut hi = RgbaCanvas::new(ss_w, ss_h);

    match spec.template.as_str() {
        "pill-badge" => {
            if let Some(ref pill) = spec.pill {
                draw_pill_badge(&mut hi, pill, canvas_w as f32 * 2.0);
            }
        }
        "freeze-callout" => {
            if let Some(ref callout) = spec.callout {
                draw_freeze_callout(&mut hi, callout, canvas_w as f32 * 2.0, canvas_h as f32 * 2.0, offset_x as f32 * 2.0, offset_y as f32 * 2.0);
            }
        }
        "seam-divider" => {
            if let Some(ref div) = spec.divider {
                draw_seam_divider(&mut hi, div);
            }
        }
        "lower-third-pill" => {
            if let Some(ref lt) = spec.lower_third {
                draw_lower_third_pill(&mut hi, lt, canvas_w as f32 * 2.0, canvas_h as f32 * 2.0);
            }
        }
        _ => {}
    }

    let down = hi.downsample_2x();
    write_png_atomic(&png_path, out_w, out_h, &down)?;

    Ok(RenderedGraphic {
        png_path,
        width: out_w,
        height: out_h,
        offset_x,
        offset_y,
        pop_in_anim: pop_in,
    })
}

fn compute_spec_hash(spec: &ExportGraphicConfig, w: u32, h: u32) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"vektor_gfx_v1|");
    hasher.update(w.to_le_bytes());
    hasher.update(h.to_le_bytes());
    if let Ok(json) = serde_json::to_vec(spec) {
        hasher.update(&json);
    }
    let digest = hasher.finalize();
    format!("{:x}", digest)[..20].to_string()
}

fn compute_graphic_box(spec: &ExportGraphicConfig, cw: u32, ch: u32) -> (u32, u32, i32, i32, bool) {
    match spec.template.as_str() {
        "pill-badge" => {
            let pill = spec.pill.as_ref();
            let y_pos = pill.map(|p| p.y_position).unwrap_or(0.3833).clamp(0.05, 0.95);
            let x_pos = pill.map(|p| p.x_position).unwrap_or(0.5).clamp(0.1, 0.9);
            let pop = pill.map(|p| p.pop_in_anim).unwrap_or(true);
            let strip_w = (cw / 2) * 2;
            let strip_h = (((cw as f64 * 0.165).round() as u32).clamp(110, 260) / 2) * 2;
            let ox = ((x_pos - 0.5) * cw as f64).round() as i32;
            let oy = (y_pos * ch as f64 - strip_h as f64 * 0.5).round() as i32;
            (strip_w, strip_h, ox, oy, pop)
        }
        "seam-divider" => {
            let div = spec.divider.as_ref();
            let pos = div.map(|d| d.position).unwrap_or(0.3833).clamp(0.02, 0.98);
            let thickness = div.map(|d| d.height_px).unwrap_or(4.0).clamp(1.0, 24.0);
            let shadow = div.map(|d| d.shadow_px).unwrap_or(4.0).clamp(0.0, 24.0);
            let is_vert = div.map(|d| d.orientation == "vertical").unwrap_or(false);
            let pad = (shadow * 2.5 + 6.0).ceil() as u32;
            let band = (((thickness.ceil() as u32 + pad * 2).max(16)) / 2) * 2;
            if is_vert {
                let ox = (pos * cw as f64 - band as f64 * 0.5).round() as i32;
                (band, (ch / 2) * 2, ox, 0, false)
            } else {
                let oy = (pos * ch as f64 - band as f64 * 0.5).round() as i32;
                ((cw / 2) * 2, band, 0, oy, false)
            }
        }
        "freeze-callout" => {
            if let Some(panel) = spec.callout.as_ref().and_then(|c| c.panel_rect) {
                let px = (panel.x.clamp(0.0, 0.95) * cw as f64).round() as i32;
                let py = (panel.y.clamp(0.0, 0.95) * ch as f64).round() as i32;
                let pw = (((panel.w.clamp(0.05, 1.0) * cw as f64).round() as u32).min(cw) / 2) * 2;
                let ph = (((panel.h.clamp(0.05, 1.0) * ch as f64).round() as u32).min(ch) / 2) * 2;
                (pw.max(32), ph.max(32), px, py, false)
            } else {
                ((cw / 2) * 2, (ch / 2) * 2, 0, 0, false)
            }
        }
        "lower-third-pill" => {
            let lt = spec.lower_third.as_ref();
            let scale_h = (ch as f64 / 1080.0).clamp(0.4, 4.0);
            let has_sub = lt.map(|l| !l.subtitle.trim().is_empty()).unwrap_or(false);
            let title_fs = lt
                .map(|l| if l.title_size > 8.0 { l.title_size } else { 34.0 })
                .unwrap_or(34.0)
                * scale_h;
            let sub_fs = lt
                .map(|l| if l.subtitle_size > 8.0 { l.subtitle_size } else { 21.0 })
                .unwrap_or(21.0)
                * scale_h;
            let pill_h = if has_sub {
                title_fs * 1.25 + sub_fs * 1.25 + 34.0 * scale_h
            } else {
                title_fs * 1.28 + 32.0 * scale_h
            };
            let shadow_pad = (24.0 * scale_h).ceil();
            let box_h = ((((pill_h + shadow_pad * 2.0).ceil() as u32).clamp(64, ch / 2)) / 2) * 2;
            let box_w = (cw / 2) * 2;
            let bottom_margin = lt
                .map(|l| l.bottom_margin_px.clamp(0.0, 480.0))
                .unwrap_or(112.0)
                * scale_h;
            // Visual pill bottom sits at `ch - bottom_margin`
            let oy = ((ch as f64 - bottom_margin - pill_h - shadow_pad).round() as i32)
                .clamp(0, (ch.saturating_sub(box_h)) as i32);
            (box_w, box_h, 0, oy, false)
        }
        _ => ((cw / 2) * 2, (ch / 2) * 2, 0, 0, false),
    }
}

struct RgbaCanvas {
    w: u32,
    h: u32,
    data: Vec<u8>, // premultiplied-free straight RGBA
}

impl RgbaCanvas {
    fn new(w: u32, h: u32) -> Self {
        Self {
            w,
            h,
            data: vec![0u8; (w as usize) * (h as usize) * 4],
        }
    }

    #[inline]
    fn blend_pixel(&mut self, x: i32, y: i32, r: u8, g: u8, b: u8, a: f32) {
        if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 || a <= 0.001 {
            return;
        }
        let sa = a.clamp(0.0, 1.0);
        let idx = ((y as usize) * (self.w as usize) + (x as usize)) * 4;
        let da = self.data[idx + 3] as f32 / 255.0;
        let out_a = sa + da * (1.0 - sa);
        if out_a <= 1e-5 {
            return;
        }
        let inv = 1.0 - sa;
        let sr = r as f32;
        let sg = g as f32;
        let sb = b as f32;
        let dr = self.data[idx] as f32;
        let dg = self.data[idx + 1] as f32;
        let db = self.data[idx + 2] as f32;
        self.data[idx] = ((sr * sa + dr * da * inv) / out_a).clamp(0.0, 255.0) as u8;
        self.data[idx + 1] = ((sg * sa + dg * da * inv) / out_a).clamp(0.0, 255.0) as u8;
        self.data[idx + 2] = ((sb * sa + db * da * inv) / out_a).clamp(0.0, 255.0) as u8;
        self.data[idx + 3] = (out_a * 255.0).clamp(0.0, 255.0) as u8;
    }

    /// 2x2 premultiplied box downsample for crisp anti-aliasing with zero dark-fringe bleeding!
    fn downsample_2x(&self) -> Vec<u8> {
        let ow = self.w / 2;
        let oh = self.h / 2;
        let mut out = vec![0u8; (ow as usize) * (oh as usize) * 4];
        let stride = self.w as usize * 4;
        for y in 0..oh as usize {
            let row0 = (y * 2) * stride;
            let row1 = (y * 2 + 1) * stride;
            for x in 0..ow as usize {
                let c0 = x * 8;
                let offsets = [row0 + c0, row0 + c0 + 4, row1 + c0, row1 + c0 + 4];
                let mut pr = 0.0f32;
                let mut pg = 0.0f32;
                let mut pb = 0.0f32;
                let mut pa = 0.0f32;
                for &o in &offsets {
                    let a = self.data[o + 3] as f32 / 255.0;
                    pr += self.data[o] as f32 * a;
                    pg += self.data[o + 1] as f32 * a;
                    pb += self.data[o + 2] as f32 * a;
                    pa += a;
                }
                let dst = (y * ow as usize + x) * 4;
                if pa > 1e-4 {
                    out[dst] = (pr / pa).clamp(0.0, 255.0) as u8;
                    out[dst + 1] = (pg / pa).clamp(0.0, 255.0) as u8;
                    out[dst + 2] = (pb / pa).clamp(0.0, 255.0) as u8;
                    out[dst + 3] = ((pa * 0.25) * 255.0).clamp(0.0, 255.0) as u8;
                }
            }
        }
        out
    }
}

fn parse_hex_rgb(hex: &str, fallback: (u8, u8, u8)) -> (u8, u8, u8) {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&clean[0..2], 16),
            u8::from_str_radix(&clean[2..4], 16),
            u8::from_str_radix(&clean[4..6], 16),
        ) {
            return (r, g, b);
        }
    }
    fallback
}

/// Analytical Signed Distance Field for a rounded box centered at `(cx, cy)` with half-size `(hx, hy)` and corner radius `r`.
#[inline]
fn sd_rounded_box(px: f32, py: f32, cx: f32, cy: f32, hx: f32, hy: f32, r: f32) -> f32 {
    let qx = (px - cx).abs() - (hx - r);
    let qy = (py - cy).abs() - (hy - r);
    let out_d = (qx.max(0.0).hypot(qy.max(0.0))).max(0.0);
    let in_d = qx.max(qy).min(0.0);
    out_d + in_d - r
}

#[inline]
fn sd_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let pax = px - ax;
    let pay = py - ay;
    let bax = bx - ax;
    let bay = by - ay;
    let denom = (bax * bax + bay * bay).max(1e-6);
    let h = ((pax * bax + pay * bay) / denom).clamp(0.0, 1.0);
    (pax - bax * h).hypot(pay - bay * h)
}

#[inline]
fn point_in_triangle_sdf(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32, cx: f32, cy: f32) -> f32 {
    let d1 = sd_segment(px, py, ax, ay, bx, by);
    let d2 = sd_segment(px, py, bx, by, cx, cy);
    let d3 = sd_segment(px, py, cx, cy, ax, ay);
    let min_edge = d1.min(d2).min(d3);

    let cross = |x1: f32, y1: f32, x2: f32, y2: f32, x3: f32, y3: f32| {
        (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3)
    };
    let s1 = cross(px, py, ax, ay, bx, by);
    let s2 = cross(px, py, bx, by, cx, cy);
    let s3 = cross(px, py, cx, cy, ax, ay);
    let has_neg = s1 < 0.0 || s2 < 0.0 || s3 < 0.0;
    let has_pos = s1 > 0.0 || s2 > 0.0 || s3 > 0.0;
    let inside = !(has_neg && has_pos);
    if inside { -min_edge } else { min_edge }
}

fn measure_text_width(font: &FontArc, text: &str, scale_px: f32) -> f32 {
    let scaled = font.as_scaled(PxScale::from(scale_px));
    let mut x = 0.0f32;
    let mut prev = None;
    for ch in text.chars() {
        let gid = scaled.glyph_id(ch);
        if let Some(p) = prev {
            x += scaled.kern(p, gid);
        }
        x += scaled.h_advance(gid);
        prev = Some(gid);
    }
    x
}

/// Renders crisp outlined + shadowed TrueType text onto `canvas` at 2x resolution.
#[allow(clippy::too_many_arguments)]
fn draw_stroked_text(
    canvas: &mut RgbaCanvas,
    font: &FontArc,
    text: &str,
    start_x: f32,
    baseline_y: f32,
    scale_px: f32,
    fill_rgb: (u8, u8, u8),
    stroke_rgb: (u8, u8, u8),
    stroke_radius: i32,
    shadow_offset: i32,
) {
    let scaled = font.as_scaled(PxScale::from(scale_px));
    let mut pen_x = start_x;
    let mut prev = None;

    // Collect glyph coverage bitmaps first so stroke & shadow never overwrite neighboring glyphs' fill!
    struct GlyphMask {
        x0: i32,
        y0: i32,
        w: usize,
        h: usize,
        cov: Vec<f32>,
    }

    let mut masks = Vec::new();
    for ch in text.chars() {
        let gid = scaled.glyph_id(ch);
        if let Some(p) = prev {
            pen_x += scaled.kern(p, gid);
        }
        let glyph = gid.with_scale_and_position(
            PxScale::from(scale_px),
            ab_glyph::point(pen_x, baseline_y),
        );
        if let Some(outlined) = font.outline_glyph(glyph) {
            let bb = outlined.px_bounds();
            let w = (bb.max.x - bb.min.x).ceil().max(1.0) as usize;
            let h = (bb.max.y - bb.min.y).ceil().max(1.0) as usize;
            let mut cov = vec![0.0f32; w * h];
            outlined.draw(|gx, gy, c| {
                let ix = gx as usize;
                let iy = gy as usize;
                if ix < w && iy < h {
                    cov[iy * w + ix] = c;
                }
            });
            masks.push(GlyphMask {
                x0: bb.min.x.floor() as i32,
                y0: bb.min.y.floor() as i32,
                w,
                h,
                cov,
            });
        }
        pen_x += scaled.h_advance(gid);
        prev = Some(gid);
    }

    if masks.is_empty() {
        return;
    }

    // Build combined tight alpha buffer for exact morphological dilation stroke (zero overlapping seams!)
    let pad = (stroke_radius + shadow_offset.abs() + 4).max(4);
    let min_x = masks.iter().map(|m| m.x0).min().unwrap_or(0) - pad;
    let min_y = masks.iter().map(|m| m.y0).min().unwrap_or(0) - pad;
    let max_x = masks.iter().map(|m| m.x0 + m.w as i32).max().unwrap_or(0) + pad;
    let max_y = masks.iter().map(|m| m.y0 + m.h as i32).max().unwrap_or(0) + pad;
    let bw = (max_x - min_x).max(1) as usize;
    let bh = (max_y - min_y).max(1) as usize;

    let mut fill_buf = vec![0.0f32; bw * bh];
    for m in &masks {
        for my in 0..m.h {
            let dy = (m.y0 + my as i32 - min_y) as usize;
            let dst_row = dy * bw;
            let src_row = my * m.w;
            for mx in 0..m.w {
                let c = m.cov[src_row + mx];
                if c > 0.001 {
                    let dx = (m.x0 + mx as i32 - min_x) as usize;
                    let idx = dst_row + dx;
                    fill_buf[idx] = fill_buf[idx].max(c);
                }
            }
        }
    }

    // Circular dilation kernel for crisp black text stroke
    if stroke_radius > 0 {
        let r = stroke_radius;
        let r2 = (r * r) as f32;
        let mut offsets: Vec<(i32, i32)> = Vec::new();
        for oy in -r..=r {
            for ox in -r..=r {
                if (ox * ox + oy * oy) as f32 <= r2 + 0.5 {
                    offsets.push((ox, oy));
                }
            }
        }
        let mut stroke_buf = vec![0.0f32; bw * bh];
        for y in 0..bh {
            for x in 0..bw {
                let c = fill_buf[y * bw + x];
                if c <= 0.02 {
                    continue;
                }
                for &(ox, oy) in &offsets {
                    let nx = x as i32 + ox;
                    let ny = y as i32 + oy;
                    if nx >= 0 && ny >= 0 && (nx as usize) < bw && (ny as usize) < bh {
                        let di = ny as usize * bw + nx as usize;
                        if c > stroke_buf[di] {
                            stroke_buf[di] = c;
                        }
                    }
                }
            }
        }

        // Drop shadow underneath stroke
        if shadow_offset > 0 {
            for y in 0..bh {
                for x in 0..bw {
                    let a = stroke_buf[y * bw + x];
                    if a > 0.01 {
                        canvas.blend_pixel(
                            min_x + x as i32 + shadow_offset,
                            min_y + y as i32 + shadow_offset,
                            0,
                            0,
                            0,
                            a * 0.52,
                        );
                    }
                }
            }
        }

        // Stroke layer
        for y in 0..bh {
            for x in 0..bw {
                let a = stroke_buf[y * bw + x];
                if a > 0.01 {
                    canvas.blend_pixel(
                        min_x + x as i32,
                        min_y + y as i32,
                        stroke_rgb.0,
                        stroke_rgb.1,
                        stroke_rgb.2,
                        a,
                    );
                }
            }
        }
    }

    // Crisp colored fill layer
    for y in 0..bh {
        for x in 0..bw {
            let a = fill_buf[y * bw + x];
            if a > 0.01 {
                canvas.blend_pixel(
                    min_x + x as i32,
                    min_y + y as i32,
                    fill_rgb.0,
                    fill_rgb.1,
                    fill_rgb.2,
                    a,
                );
            }
        }
    }
}

fn draw_pill_badge(canvas: &mut RgbaCanvas, pill: &ExportPillBadgeGraphic, ref_w_2x: f32) {
    let font = load_font(&pill.font_family, true).or_else(|| load_font("Impact", true));
    let bg_rgb = parse_hex_rgb(&pill.bg_color, (19, 23, 34));
    let border_rgb = parse_hex_rgb(&pill.border_color, (250, 204, 21));
    let glow_rgb = pill
        .glow_color
        .as_deref()
        .map(|h| parse_hex_rgb(h, (255, 84, 54)));

    let segments: Vec<(&str, (u8, u8, u8))> = if pill.segments.is_empty() {
        vec![("VEKTOR PILL", (255, 255, 255))]
    } else {
        pill.segments
            .iter()
            .map(|s| (s.text.as_str(), parse_hex_rgb(&s.color, (255, 255, 255))))
            .collect()
    };

    let scale_k = (ref_w_2x / 2160.0).clamp(0.4, 4.0);
    let mut font_px = if pill.font_size > 8.0 {
        pill.font_size as f32 * 2.0 * scale_k
    } else {
        112.0 * scale_k
    };
    let max_text_w = canvas.w as f32 * 0.78;
    let pad_x = 92.0 * scale_k;
    let pad_y = 38.0 * scale_k;

    let joined_segments = |segs: &[(&str, (u8, u8, u8))]| -> String {
        let mut s = String::new();
        for (i, (txt, _)) in segs.iter().enumerate() {
            if i > 0
                && !s.ends_with(char::is_whitespace)
                && !txt.starts_with(char::is_whitespace)
            {
                s.push(' ');
            }
            s.push_str(txt);
        }
        s
    };
    let total_text_w = if let Some(ref f) = font {
        let joined = joined_segments(&segments);
        let mut w = measure_text_width(f, &joined, font_px);
        if w > max_text_w && w > 1.0 {
            let shrink = max_text_w / w;
            font_px = (font_px * shrink).max(40.0 * scale_k);
            w = measure_text_width(f, &joined, font_px);
        }
        w
    } else {
        canvas.w as f32 * 0.55
    };

    let pill_w = (total_text_w + pad_x * 2.0).min(canvas.w as f32 * 0.90);
    let pill_h = (font_px * 1.15 + pad_y * 2.0).min(canvas.h as f32 * 0.72);
    let cx = canvas.w as f32 * 0.5;
    let cy = canvas.h as f32 * 0.5;
    let hx = pill_w * 0.5;
    let hy = pill_h * 0.5;
    let radius = hy; // True capsule pill!
    let border_w = (pill.border_width_px as f32 * 2.0 * scale_k).clamp(4.0, 24.0);
    let glow_sigma = 24.0 * scale_k;
    let bg_a = pill.bg_alpha.clamp(0.1, 1.0) as f32;

    // 1. Analytical SDF pill + soft shadow/glow + crisp border
    for y in 0..canvas.h as i32 {
        let py = y as f32 + 0.5;
        for x in 0..canvas.w as i32 {
            let px = x as f32 + 0.5;
            let d = sd_rounded_box(px, py, cx, cy, hx, hy, radius);

            // Outer glow + drop shadow
            if d > -2.0 && d < glow_sigma * 3.0 {
                let d_sh = sd_rounded_box(px, py - 8.0 * scale_k, cx, cy, hx, hy, radius).max(0.0);
                let sh_a = (-d_sh / (glow_sigma * 0.95)).exp() * 0.42;
                canvas.blend_pixel(x, y, 0, 0, 0, sh_a);

                if let Some(grgb) = glow_rgb {
                    let g_a = (-d.max(0.0) / glow_sigma).exp() * 0.48;
                    canvas.blend_pixel(x, y, grgb.0, grgb.1, grgb.2, g_a);
                }
            }

            // Fill interior
            if d <= 1.0 {
                let fill_cov = (0.5 - d).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, bg_rgb.0, bg_rgb.1, bg_rgb.2, fill_cov * bg_a);
            }

            // Crisp border stroke
            let bd = (d + border_w * 0.5).abs() - border_w * 0.5;
            if bd <= 1.0 {
                let b_cov = (0.5 - bd).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, border_rgb.0, border_rgb.1, border_rgb.2, b_cov);
            }
        }
    }

    // 2. Multi-color bold stroked text centered inside pill
    if let Some(ref f) = font {
        let scaled = f.as_scaled(PxScale::from(font_px));
        let space_w = measure_text_width(f, " ", font_px);
        let seg_widths: Vec<f32> = segments
            .iter()
            .map(|(t, _)| measure_text_width(f, t, font_px))
            .collect();
        let mut sum_w: f32 = 0.0;
        for (idx, ((txt, _), sw)) in segments.iter().zip(seg_widths.iter()).enumerate() {
            sum_w += *sw;
            if idx + 1 < segments.len()
                && !txt.ends_with(char::is_whitespace)
                && !segments[idx + 1].0.starts_with(char::is_whitespace)
            {
                sum_w += space_w;
            }
        }
        let mut cursor_x = cx - sum_w * 0.5;
        let baseline_y = cy + (scaled.ascent() + scaled.descent()) * 0.42;
        let stroke_r = (6.0 * scale_k).round().max(3.0) as i32;
        let shadow_off = (4.0 * scale_k).round().max(2.0) as i32;

        for (idx, ((txt, rgb), sw)) in segments.iter().zip(seg_widths.iter()).enumerate() {
            draw_stroked_text(
                canvas,
                f,
                txt,
                cursor_x,
                baseline_y,
                font_px,
                *rgb,
                (0, 0, 0),
                stroke_r,
                shadow_off,
            );
            cursor_x += *sw;
            if idx + 1 < segments.len()
                && !txt.ends_with(char::is_whitespace)
                && !segments[idx + 1].0.starts_with(char::is_whitespace)
            {
                cursor_x += space_w;
            }
        }
    }
}

fn draw_freeze_callout(
    canvas: &mut RgbaCanvas,
    callout: &ExportFreezeCalloutGraphic,
    full_w_2x: f32,
    full_h_2x: f32,
    offset_x_2x: f32,
    offset_y_2x: f32,
) {
    let cw = canvas.w as f32;
    let ch = canvas.h as f32;
    let scale_k = (full_w_2x / 2160.0).clamp(0.4, 4.0);

    // Coordinate helper: if panel_rect is set, normalized coords map inside panel; else full canvas.
    let map_x = |nx: f64| -> f32 {
        if callout.panel_rect.is_some() {
            nx as f32 * cw
        } else {
            nx as f32 * full_w_2x - offset_x_2x
        }
    };
    let map_y = |ny: f64| -> f32 {
        if callout.panel_rect.is_some() {
            ny as f32 * ch
        } else {
            ny as f32 * full_h_2x - offset_y_2x
        }
    };
    let map_w = |nw: f64| -> f32 {
        if callout.panel_rect.is_some() { nw as f32 * cw } else { nw as f32 * full_w_2x }
    };
    let map_h = |nh: f64| -> f32 {
        if callout.panel_rect.is_some() { nh as f32 * ch } else { nh as f32 * full_h_2x }
    };

    // 1. Spotlight radial vignette + glowing oval ring
    if let Some(ref sp) = callout.spotlight {
        let ecx = map_x(sp.cx);
        let ecy = map_y(sp.cy);
        let erx = map_w(sp.rx).max(24.0);
        let ery = map_h(sp.ry).max(24.0);
        let dim_a = sp.dim_alpha.clamp(0.0, 0.92) as f32;

        let ring_rgb = callout
            .ring
            .as_ref()
            .map(|r| parse_hex_rgb(&r.color, (250, 204, 21)))
            .unwrap_or((250, 204, 21));
        let ring_glow_rgb = callout
            .ring
            .as_ref()
            .and_then(|r| r.glow_color.as_deref())
            .map(|h| parse_hex_rgb(h, (255, 84, 54)))
            .unwrap_or((255, 84, 54));
        let ring_w = callout
            .ring
            .as_ref()
            .map(|r| (r.width_px as f32 * 2.0 * scale_k).clamp(4.0, 36.0))
            .unwrap_or(16.0 * scale_k);
        let has_ring = callout.ring.is_some();
        let feather_px = 44.0 * scale_k;
        let glow_sigma = 24.0 * scale_k;

        for y in 0..canvas.h as i32 {
            let dy = (y as f32 + 0.5) - ecy;
            let ny = dy / ery;
            let ny2 = ny * ny;
            for x in 0..canvas.w as i32 {
                let dx = (x as f32 + 0.5) - ecx;
                let nx = dx / erx;
                let r_norm = (nx * nx + ny2).sqrt();
                // Approximate Euclidean distance to ellipse boundary in pixels
                let grad = ((nx / erx).hypot(ny / ery)).max(1e-5);
                let dist_px = (r_norm - 1.0) / grad;

                // Dark vignette outside spotlight ellipse
                if dim_a > 0.01 && dist_px > -feather_px * 0.5 {
                    let t = ((dist_px + feather_px * 0.5) / feather_px).clamp(0.0, 1.0);
                    let smooth = t * t * (3.0 - 2.0 * t);
                    canvas.blend_pixel(x, y, 4, 6, 12, dim_a * smooth);
                }

                if has_ring {
                    let ad = dist_px.abs();
                    // Soft glow around ring
                    if ad < glow_sigma * 3.0 {
                        let ga = (-(ad - ring_w * 0.4).max(0.0) / glow_sigma).exp() * 0.52;
                        canvas.blend_pixel(x, y, ring_glow_rgb.0, ring_glow_rgb.1, ring_glow_rgb.2, ga);
                    }
                    // Dark contrast outer outline around ring
                    let outline_half = ring_w * 0.5 + 5.0 * scale_k;
                    if ad <= outline_half + 1.0 {
                        let oc = (outline_half + 0.5 - ad).clamp(0.0, 1.0);
                        canvas.blend_pixel(x, y, 10, 12, 18, oc * 0.92);
                    }
                    // Bright ring stroke
                    let ring_half = ring_w * 0.5;
                    if ad <= ring_half + 1.0 {
                        let rc = (ring_half + 0.5 - ad).clamp(0.0, 1.0);
                        canvas.blend_pixel(x, y, ring_rgb.0, ring_rgb.1, ring_rgb.2, rc);
                    }
                }
            }
        }
    }

    // 2. Thick outlined directional arrow
    if let Some(ref arr) = callout.arrow {
        let ax = map_x(arr.from[0]);
        let ay = map_y(arr.from[1]);
        let bx = map_x(arr.to[0]);
        let by = map_y(arr.to[1]);
        let dx = bx - ax;
        let dy = by - ay;
        let len = dx.hypot(dy).max(1.0);
        let ux = dx / len;
        let uy = dy / len;
        let px_n = -uy;
        let py_n = ux;

        let shaft_half = (arr.width_px as f32 * scale_k).clamp(6.0, 32.0);
        let head_len = (shaft_half * 3.8).min(len * 0.55);
        let head_half_w = shaft_half * 2.35;
        let shaft_end_x = bx - ux * (head_len * 0.72);
        let shaft_end_y = by - uy * (head_len * 0.72);

        let base_x = bx - ux * head_len;
        let base_y = by - uy * head_len;
        let left_x = base_x + px_n * head_half_w;
        let left_y = base_y + py_n * head_half_w;
        let right_x = base_x - px_n * head_half_w;
        let right_y = base_y - py_n * head_half_w;

        let fill_rgb = parse_hex_rgb(&arr.color, (250, 204, 21));
        let outline_w = 6.0 * scale_k;

        let pad = (head_half_w + outline_w + 18.0) as i32;
        let min_x = (ax.min(bx).min(left_x).min(right_x) as i32 - pad).max(0);
        let max_x = (ax.max(bx).max(left_x).max(right_x) as i32 + pad).min(canvas.w as i32 - 1);
        let min_y = (ay.min(by).min(left_y).min(right_y) as i32 - pad).max(0);
        let max_y = (ay.max(by).max(left_y).max(right_y) as i32 + pad).min(canvas.h as i32 - 1);

        for y in min_y..=max_y {
            let py = y as f32 + 0.5;
            for x in min_x..=max_x {
                let px = x as f32 + 0.5;
                let d_shaft = sd_segment(px, py, ax, ay, shaft_end_x, shaft_end_y) - shaft_half;
                let d_head = point_in_triangle_sdf(px, py, bx, by, left_x, left_y, right_x, right_y);
                let d = d_shaft.min(d_head);

                if d <= outline_w + 10.0 {
                    // Subtle drop shadow
                    let d_sh = sd_segment(px - 5.0 * scale_k, py - 6.0 * scale_k, ax, ay, shaft_end_x, shaft_end_y) - shaft_half;
                    let d_hsh = point_in_triangle_sdf(px - 5.0 * scale_k, py - 6.0 * scale_k, bx, by, left_x, left_y, right_x, right_y);
                    let sh = d_sh.min(d_hsh);
                    if sh <= outline_w + 8.0 {
                        let sa = (1.0 - ((sh - outline_w).max(0.0) / (8.0 * scale_k))).clamp(0.0, 1.0) * 0.45;
                        canvas.blend_pixel(x, y, 0, 0, 0, sa);
                    }
                }
                if d <= outline_w + 1.0 {
                    let oc = (outline_w + 0.5 - d).clamp(0.0, 1.0);
                    canvas.blend_pixel(x, y, 10, 12, 18, oc);
                }
                if d <= 1.0 {
                    let fc = (0.5 - d).clamp(0.0, 1.0);
                    canvas.blend_pixel(x, y, fill_rgb.0, fill_rgb.1, fill_rgb.2, fc);
                }
            }
        }
    }

    // 3. Dark rounded callout card with top accent bar + crisp multi-line text
    if let Some(ref card) = callout.card {
        draw_callout_card(canvas, card, map_x(card.x), map_y(card.y), map_w(card.w), map_h(card.h), scale_k);
    }
}

fn draw_callout_card(
    canvas: &mut RgbaCanvas,
    card: &ExportCalloutCardSpec,
    x0: f32,
    y0: f32,
    w: f32,
    h: f32,
    scale_k: f32,
) {
    let cx = x0 + w * 0.5;
    let cy = y0 + h * 0.5;
    let hx = (w * 0.5).max(20.0);
    let hy = (h * 0.5).max(20.0);
    let radius = (28.0 * scale_k).min(hx * 0.4).min(hy * 0.4);
    let border_w = 8.0 * scale_k;
    let bg_rgb = parse_hex_rgb(&card.bg_color, (16, 20, 30));
    let border_rgb = parse_hex_rgb(&card.border_color, (250, 204, 21));
    let accent_rgb = parse_hex_rgb(&card.accent_color, (255, 84, 54));

    let pad = (36.0 * scale_k) as i32;
    let min_x = (x0 as i32 - pad).max(0);
    let max_x = ((x0 + w) as i32 + pad).min(canvas.w as i32 - 1);
    let min_y = (y0 as i32 - pad).max(0);
    let max_y = ((y0 + h) as i32 + pad).min(canvas.h as i32 - 1);

    // Top accent bar geometry inside card
    let bar_h = 10.0 * scale_k;
    let bar_y = y0 + 26.0 * scale_k;
    let bar_hx = (hx - 34.0 * scale_k).max(16.0);

    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            let d = sd_rounded_box(px, py, cx, cy, hx, hy, radius);

            if d > -2.0 && d < 36.0 * scale_k {
                let d_sh = sd_rounded_box(px, py - 10.0 * scale_k, cx, cy, hx, hy, radius).max(0.0);
                let sa = (-d_sh / (18.0 * scale_k)).exp() * 0.55;
                canvas.blend_pixel(x, y, 0, 0, 0, sa);
            }
            if d <= 1.0 {
                let cov = (0.5 - d).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, bg_rgb.0, bg_rgb.1, bg_rgb.2, cov * 0.94);
            }
            // Top accent strip
            let db = sd_rounded_box(px, py, cx, bar_y, bar_hx, bar_h * 0.5, bar_h * 0.5);
            if db <= 1.0 {
                let bc = (0.5 - db).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, accent_rgb.0, accent_rgb.1, accent_rgb.2, bc);
            }
            // Crisp border
            let bd = (d + border_w * 0.5).abs() - border_w * 0.5;
            if bd <= 1.0 {
                let cov = (0.5 - bd).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, border_rgb.0, border_rgb.1, border_rgb.2, cov);
            }
        }
    }

    if card.lines.is_empty() {
        return;
    }

    let font = load_font(&card.font_family, true).or_else(|| load_font("Impact", true));
    let Some(ref f) = font else { return };

    let content_top = bar_y + bar_h + 18.0 * scale_k;
    let content_bot = y0 + h - 22.0 * scale_k;
    let avail_h = (content_bot - content_top).max(40.0);
    let max_line_w = (w - 64.0 * scale_k).max(40.0);

    // Compute per-line font sizes with automatic shrink-to-fit
    let mut sizes: Vec<f32> = card
        .lines
        .iter()
        .enumerate()
        .map(|(i, l)| {
            let base = if l.size > 6.0 {
                l.size as f32 * 2.0 * scale_k
            } else if i == 0 {
                104.0 * scale_k
            } else if i == 1 {
                72.0 * scale_k
            } else {
                56.0 * scale_k
            };
            let mw = measure_text_width(f, &l.text, base);
            if mw > max_line_w && mw > 1.0 {
                (base * (max_line_w / mw)).max(28.0 * scale_k)
            } else {
                base
            }
        })
        .collect();

    let total_line_h: f32 = sizes.iter().map(|s| s * 1.24).sum();
    if total_line_h > avail_h && total_line_h > 1.0 {
        let ratio = avail_h / total_line_h;
        for s in &mut sizes {
            *s = (*s * ratio).max(24.0 * scale_k);
        }
    }

    let final_total_h: f32 = sizes.iter().map(|s| s * 1.24).sum();
    let mut cur_y = content_top + (avail_h - final_total_h) * 0.5;

    for (line, &fs) in card.lines.iter().zip(sizes.iter()) {
        let slot_h = fs * 1.24;
        let scaled = f.as_scaled(PxScale::from(fs));
        let tw = measure_text_width(f, &line.text, fs);
        let lx = cx - tw * 0.5;
        let baseline_y = cur_y + slot_h * 0.5 + (scaled.ascent() + scaled.descent()) * 0.40;
        let rgb = parse_hex_rgb(&line.color, (255, 255, 255));
        let stroke_r = (fs * 0.055).round().clamp(2.0, 7.0) as i32;
        draw_stroked_text(canvas, f, &line.text, lx, baseline_y, fs, rgb, (0, 0, 0), stroke_r, 3);
        cur_y += slot_h;
    }
}

fn draw_seam_divider(canvas: &mut RgbaCanvas, div: &ExportSeamDividerGraphic) {
    let rgb = parse_hex_rgb(&div.color, (250, 204, 21));
    let thickness = (div.height_px as f32 * 2.0).clamp(2.0, 48.0);
    let shadow = (div.shadow_px as f32 * 2.0).clamp(0.0, 48.0);
    let is_vert = div.orientation == "vertical";

    let center = if is_vert {
        canvas.w as f32 * 0.5
    } else {
        canvas.h as f32 * 0.5
    };
    let half_t = thickness * 0.5;

    for y in 0..canvas.h as i32 {
        for x in 0..canvas.w as i32 {
            let coord = if is_vert { x as f32 + 0.5 } else { y as f32 + 0.5 };
            let dist = (coord - center).abs();

            if shadow > 0.5 && dist <= half_t + shadow * 2.5 {
                let sd = (dist - half_t).max(0.0);
                let sa = (-sd / shadow.max(1.0)).exp() * 0.72;
                canvas.blend_pixel(x, y, 0, 0, 0, sa);
            }
            if dist <= half_t + 1.0 {
                let cov = (half_t + 0.5 - dist).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, rgb.0, rgb.1, rgb.2, cov);
            }
        }
    }
}

fn draw_lower_third_pill(
    canvas: &mut RgbaCanvas,
    lt: &ExportLowerThirdPillGraphic,
    canvas_w_2x: f32,
    canvas_h_2x: f32,
) {
    let scale_h = (canvas_h_2x / 2160.0).clamp(0.4, 4.0);
    let bold_font = load_font(&lt.font_family, true)
        .or_else(|| load_font("Segoe UI", true))
        .or_else(|| load_font("Arial", true));
    let reg_font = load_font(&lt.font_family, false)
        .or_else(|| load_font("Segoe UI", false))
        .or_else(|| bold_font.clone());

    let title = lt.title.trim();
    let subtitle = lt.subtitle.trim();
    let has_sub = !subtitle.is_empty();

    let mut title_px = if lt.title_size > 8.0 {
        lt.title_size as f32 * 2.0 * scale_h
    } else {
        68.0 * scale_h
    };
    let mut sub_px = if lt.subtitle_size > 8.0 {
        lt.subtitle_size as f32 * 2.0 * scale_h
    } else {
        42.0 * scale_h
    };

    let accent_w = 12.0 * scale_h;
    let accent_gap = 28.0 * scale_h;
    let pad_left = 34.0 * scale_h;
    let pad_right = 46.0 * scale_h;
    let pad_y = 28.0 * scale_h;
    let max_pill_w = canvas_w_2x * 0.86;
    let max_text_w = (max_pill_w - pad_left - accent_w - accent_gap - pad_right).max(160.0);

    let mut title_w = bold_font
        .as_ref()
        .map(|f| measure_text_width(f, title, title_px))
        .unwrap_or(title.len() as f32 * title_px * 0.55);
    if title_w > max_text_w && title_w > 1.0 {
        let k = max_text_w / title_w;
        title_px = (title_px * k).max(28.0 * scale_h);
        title_w = bold_font
            .as_ref()
            .map(|f| measure_text_width(f, title, title_px))
            .unwrap_or(max_text_w);
    }

    let mut sub_w = if has_sub {
        reg_font
            .as_ref()
            .map(|f| measure_text_width(f, subtitle, sub_px))
            .unwrap_or(subtitle.len() as f32 * sub_px * 0.52)
    } else {
        0.0
    };
    if has_sub && sub_w > max_text_w && sub_w > 1.0 {
        let k = max_text_w / sub_w;
        sub_px = (sub_px * k).max(22.0 * scale_h);
        sub_w = reg_font
            .as_ref()
            .map(|f| measure_text_width(f, subtitle, sub_px))
            .unwrap_or(max_text_w);
    }

    let content_w = title_w.max(sub_w).max(120.0 * scale_h);
    let pill_w = (pad_left + accent_w + accent_gap + content_w + pad_right).min(max_pill_w);
    let pill_h = if has_sub {
        (title_px * 1.22 + sub_px * 1.20 + pad_y * 2.0).min(canvas.h as f32 - 36.0 * scale_h)
    } else {
        (title_px * 1.24 + pad_y * 2.0).min(canvas.h as f32 - 36.0 * scale_h)
    };

    let is_center = lt.anchor.eq_ignore_ascii_case("bottom-center")
        || lt.anchor.eq_ignore_ascii_case("center");
    let margin_x = lt.margin_x.clamp(0.02, 0.35) as f32;
    let cx = if is_center {
        canvas.w as f32 * 0.5
    } else {
        margin_x * canvas.w as f32 + pill_w * 0.5
    };
    let cy = canvas.h as f32 * 0.5;
    let hx = pill_w * 0.5;
    let hy = pill_h * 0.5;
    let radius = (hy * 0.42).clamp(24.0 * scale_h, hy);

    let bg_rgb = parse_hex_rgb(&lt.bg_color, (15, 20, 32));
    let bg_a = lt.bg_alpha.clamp(0.2, 1.0) as f32;
    let accent_rgb = parse_hex_rgb(&lt.accent_color, (250, 204, 21));
    let title_rgb = parse_hex_rgb(&lt.title_color, (255, 255, 255));
    let sub_rgb = parse_hex_rgb(&lt.subtitle_color, (203, 213, 225));
    let border_rgb = lt
        .border_color
        .as_deref()
        .map(|h| parse_hex_rgb(h, (255, 255, 255)))
        .unwrap_or((255, 255, 255));
    let border_alpha = if lt.border_color.is_some() { 0.85f32 } else { 0.18f32 };
    let border_w = 3.0 * scale_h;

    let accent_cx = (cx - hx) + pad_left + accent_w * 0.5;
    let accent_hy = (hy - pad_y * 0.65).max(16.0 * scale_h);
    let accent_hx = accent_w * 0.5;
    let shadow_sigma = 18.0 * scale_h;

    let pad_bb = (shadow_sigma * 2.5 + 8.0) as i32;
    let min_x = ((cx - hx) as i32 - pad_bb).max(0);
    let max_x = ((cx + hx) as i32 + pad_bb).min(canvas.w as i32 - 1);
    let min_y = ((cy - hy) as i32 - pad_bb).max(0);
    let max_y = ((cy + hy) as i32 + pad_bb).min(canvas.h as i32 - 1);

    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            let d = sd_rounded_box(px, py, cx, cy, hx, hy, radius);
            if d > -2.0 && d < shadow_sigma * 2.5 {
                let d_sh = sd_rounded_box(px, py - 8.0 * scale_h, cx, cy, hx, hy, radius).max(0.0);
                let sa = (-d_sh / shadow_sigma).exp() * 0.48;
                canvas.blend_pixel(x, y, 0, 0, 0, sa);
            }
            if d <= 1.0 {
                let cov = (0.5 - d).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, bg_rgb.0, bg_rgb.1, bg_rgb.2, cov * bg_a);
            }
            let bd = (d + border_w * 0.5).abs() - border_w * 0.5;
            if bd <= 1.0 {
                let bc = (0.5 - bd).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, border_rgb.0, border_rgb.1, border_rgb.2, bc * border_alpha);
            }
            let da = sd_rounded_box(px, py, accent_cx, cy, accent_hx, accent_hy, accent_hx);
            if da <= 1.0 {
                let ac = (0.5 - da).clamp(0.0, 1.0);
                canvas.blend_pixel(x, y, accent_rgb.0, accent_rgb.1, accent_rgb.2, ac);
            }
        }
    }

    let text_x = (cx - hx) + pad_left + accent_w + accent_gap;
    if let Some(ref bf) = bold_font {
        let sc_t = bf.as_scaled(PxScale::from(title_px));
        if has_sub {
            let gap_y = 6.0 * scale_h;
            let total_h = title_px * 1.10 + gap_y + sub_px * 1.05;
            let top_y = cy - total_h * 0.5;
            let title_base = top_y + title_px * 0.52 + (sc_t.ascent() + sc_t.descent()) * 0.36;
            draw_stroked_text(
                canvas, bf, title, text_x, title_base, title_px, title_rgb, (0, 0, 0), 1, 2,
            );
            if let Some(ref rf) = reg_font {
                let sc_s = rf.as_scaled(PxScale::from(sub_px));
                let sub_base =
                    top_y + title_px * 1.10 + gap_y + sub_px * 0.48 + (sc_s.ascent() + sc_s.descent()) * 0.36;
                draw_stroked_text(
                    canvas, rf, subtitle, text_x, sub_base, sub_px, sub_rgb, (0, 0, 0), 0, 1,
                );
            }
        } else {
            let title_base = cy + (sc_t.ascent() + sc_t.descent()) * 0.40;
            draw_stroked_text(
                canvas, bf, title, text_x, title_base, title_px, title_rgb, (0, 0, 0), 1, 2,
            );
        }
    }
}

fn write_png_atomic(path: &Path, width: u32, height: u32, rgba: &[u8]) -> VektorResult<()> {
    let tmp = path.with_extension(format!("png.tmp_{}", uuid::Uuid::new_v4()));
    {
        let file = File::create(&tmp)?;
        let w = BufWriter::new(file);
        let mut encoder = png::Encoder::new(w, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| VektorError::ExportFailed(format!("PNG header error: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| VektorError::ExportFailed(format!("PNG encode error: {e}")))?;
    }
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::types::{
        ExportArrowSpec, ExportCalloutLine, ExportGraphicTextSegment, ExportRingSpec,
        ExportSpotlightSpec, ExportViewportMask,
    };

    #[test]
    fn renders_and_caches_2x_supersampled_pill_callout_and_divider() {
        let pill = ExportGraphicConfig {
            template: "pill-badge".into(),
            pill: Some(ExportPillBadgeGraphic {
                segments: vec![
                    ExportGraphicTextSegment { text: "DIKEJAR".into(), color: "#FFFFFF".into() },
                    ExportGraphicTextSegment { text: "POCONG 200 KM/H!!".into(), color: "#FACC15".into() },
                ],
                bg_color: "#131722".into(),
                bg_alpha: 0.95,
                border_color: "#FACC15".into(),
                border_width_px: 5.0,
                glow_color: Some("#FF5436".into()),
                y_position: 0.3833,
                x_position: 0.5,
                font_size: 0.0,
                font_family: "Arial Black".into(),
                pop_in_anim: true,
            }),
            callout: None,
            divider: None,
            lower_third: None,
        };
        let r1 = render_or_get_cached_graphic(&pill, 1080, 1920).unwrap();
        assert!(r1.png_path.is_file());
        assert_eq!(r1.width, 1080);
        assert!(r1.height >= 120 && r1.height <= 260);
        assert!(r1.pop_in_anim);
        // Second call should hit exact same cached file
        let r2 = render_or_get_cached_graphic(&pill, 1080, 1920).unwrap();
        assert_eq!(r1.png_path, r2.png_path);

        let callout = ExportGraphicConfig {
            template: "freeze-callout".into(),
            pill: None,
            callout: Some(ExportFreezeCalloutGraphic {
                source_clip_id: None,
                freeze_at_sec: Some(7.22),
                spotlight: Some(ExportSpotlightSpec {
                    cx: 0.69,
                    cy: 0.47,
                    rx: 0.13,
                    ry: 0.18,
                    dim_alpha: 0.58,
                }),
                ring: Some(ExportRingSpec {
                    color: "#FACC15".into(),
                    glow_color: Some("#FF5436".into()),
                    width_px: 8.0,
                }),
                card: Some(ExportCalloutCardSpec {
                    x: 0.04,
                    y: 0.18,
                    w: 0.46,
                    h: 0.21,
                    bg_color: "#10141E".into(),
                    border_color: "#FACC15".into(),
                    accent_color: "#FF5436".into(),
                    font_family: "Arial Black".into(),
                    lines: vec![
                        ExportCalloutLine { text: "DANU".into(), color: "#FACC15".into(), size: 0.0, bold: true },
                        ExportCalloutLine { text: "NONTON DOANG".into(), color: "#FFFFFF".into(), size: 0.0, bold: true },
                    ],
                }),
                arrow: Some(ExportArrowSpec {
                    from: [0.50, 0.29],
                    to: [0.56, 0.42],
                    color: "#FACC15".into(),
                    width_px: 10.0,
                }),
                panel_rect: Some(ExportViewportMask { x: 0.0, y: 0.3833, w: 1.0, h: 0.6167 }),
            }),
            divider: None,
            lower_third: None,
        };
        let rc = render_or_get_cached_graphic(&callout, 1080, 1920).unwrap();
        assert!(rc.png_path.is_file());
        assert_eq!(rc.width, 1080);
        assert!(rc.offset_y > 700);

        let div = ExportGraphicConfig {
            template: "seam-divider".into(),
            pill: None,
            callout: None,
            divider: Some(ExportSeamDividerGraphic {
                orientation: "horizontal".into(),
                position: 0.3833,
                height_px: 4.0,
                color: "#FACC15".into(),
                shadow_px: 4.0,
            }),
            lower_third: None,
        };
        let rd = render_or_get_cached_graphic(&div, 1080, 1920).unwrap();
        assert!(rd.png_path.is_file());
        assert_eq!(rd.width, 1080);
        assert!(rd.height <= 40);

        let lt = ExportGraphicConfig {
            template: "lower-third-pill".into(),
            pill: None,
            callout: None,
            divider: None,
            lower_third: Some(ExportLowerThirdPillGraphic {
                title: "Magic: The Gathering".into(),
                subtitle: "Alpha Edition · 1993".into(),
                accent_color: "#FACC15".into(),
                bg_color: "#0F1420".into(),
                bg_alpha: 0.92,
                title_color: "#FFFFFF".into(),
                subtitle_color: "#CBD5E1".into(),
                border_color: None,
                anchor: "bottom-left".into(),
                bottom_margin_px: 112.0,
                margin_x: 0.05,
                font_family: "Segoe UI".into(),
                title_size: 0.0,
                subtitle_size: 0.0,
            }),
        };
        let rlt = render_or_get_cached_graphic(&lt, 1920, 1080).unwrap();
        assert!(rlt.png_path.is_file());
        assert_eq!(rlt.width, 1920);
        assert!(rlt.offset_y + (rlt.height as i32) <= 1080);
        // Bottom edge stays safely above YouTube's 90px scrubber bar (offset_y + height - shadow_pad <= 990)
        assert!(rlt.offset_y + (rlt.height as i32) - 24 <= 990);
    }
}
