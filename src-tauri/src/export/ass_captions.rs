use crate::export::types::{ExportCaption, ExportCaptionStyle, ExportWordTiming};
use std::path::Path;

/// Converts `#RRGGBB` hex + opacity (0..1) into ASS `&HAABBGGRR` color tag.
fn hex_to_ass_color(hex: &str, alpha_01: f64) -> String {
    let clean = hex.trim().trim_start_matches('#');
    let (r, g, b) = if clean.len() == 6 {
        (
            u8::from_str_radix(&clean[0..2], 16).unwrap_or(255),
            u8::from_str_radix(&clean[2..4], 16).unwrap_or(255),
            u8::from_str_radix(&clean[4..6], 16).unwrap_or(255),
        )
    } else {
        (255, 255, 255)
    };
    // ASS alpha is inverted: 00 = opaque, FF = transparent
    let a = ((1.0 - alpha_01.clamp(0.0, 1.0)) * 255.0).round() as u8;
    format!("&H{a:02X}{b:02X}{g:02X}{r:02X}")
}

/// Converts `#RRGGBB` into inline ASS `\c&HBBGGRR&` override tag.
fn hex_to_ass_inline(hex: &str) -> String {
    let clean = hex.trim().trim_start_matches('#');
    let (r, g, b) = if clean.len() == 6 {
        (
            u8::from_str_radix(&clean[0..2], 16).unwrap_or(255),
            u8::from_str_radix(&clean[2..4], 16).unwrap_or(255),
            u8::from_str_radix(&clean[4..6], 16).unwrap_or(255),
        )
    } else {
        (255, 255, 255)
    };
    format!("&H{b:02X}{g:02X}{r:02X}&")
}

fn format_ass_time(sec: f64) -> String {
    let cs = (sec.max(0.0) * 100.0).round() as u64;
    let h = cs / 360000;
    let m = (cs % 360000) / 6000;
    let s = (cs % 6000) / 100;
    let c = cs % 100;
    format!("{h}:{m:02}:{s:02}.{c:02}")
}

fn escape_ass_text(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('{', "\\{")
        .replace('}', "\\}")
        .replace('\n', "\\N")
}

/// Returns true if two adjacent words form an atomic numeric time/room/unit pair
/// (e.g. "2 AM", "3 AM", "Room 404", "Door 404", "Key 404", "Floor 13", "Rule 3")
/// that must never be split across caption pills or wrapped across lines.
pub fn is_atomic_caption_pair(prev: &str, next: &str) -> bool {
    let p_clean = prev
        .trim()
        .trim_matches(|c: char| !c.is_alphanumeric() && c != ':' && c != '#')
        .to_lowercase();
    let n_clean = next
        .trim()
        .trim_matches(|c: char| !c.is_alphanumeric() && c != ':' && c != '#' && c != '/')
        .to_lowercase();

    if p_clean.is_empty() || n_clean.is_empty() {
        return false;
    }

    // 1. Numeric time + AM/PM/timezone ("2 AM", "3 AM", "12:00 AM", "3:30 PM")
    let p_is_time_num = p_clean.chars().all(|c| c.is_ascii_digit() || c == ':')
        && p_clean.chars().any(|c| c.is_ascii_digit());
    if p_is_time_num
        && matches!(
            n_clean.as_str(),
            "am" | "pm" | "wib" | "wita" | "wit" | "km/h" | "mph" | "fps" | "hz" | "db" | "ms"
                | "sec" | "min" | "hr" | "hrs" | "hour" | "hours" | "day" | "days" | "night"
                | "nights" | "percent"
        )
    {
        return true;
    }

    // 2. Room/Door/Key/Rule/Floor/Shift label + numeric ID ("Room 404", "Door 404", "Key 404")
    let n_trimmed = n_clean.trim_start_matches('#');
    let n_is_num_id = !n_trimmed.is_empty()
        && n_trimmed.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
        && n_trimmed.chars().all(|c| c.is_ascii_alphanumeric());
    if n_is_num_id
        && matches!(
            p_clean.as_str(),
            "room" | "door" | "key" | "floor" | "level" | "unit" | "apt" | "suite" | "gate"
                | "cell" | "ward" | "hall" | "cam" | "camera" | "tape" | "log" | "file" | "rule"
                | "step" | "part" | "ep" | "episode" | "chapter" | "scene" | "day" | "night"
                | "shift" | "no" | "number" | "#"
        )
    {
        return true;
    }

    false
}

/// Joins words for ASS rendering, inserting ASS hard space `\h` between atomic pairs
/// ("2\hAM", "Room\h404") so libass never breaks them across lines.
fn join_words_preserving_atomic_pairs(raw_words: &[String], rendered: &[String]) -> String {
    let mut out = String::new();
    for i in 0..rendered.len() {
        if i > 0 {
            if is_atomic_caption_pair(&raw_words[i - 1], &raw_words[i]) {
                out.push_str("\\h");
            } else {
                out.push(' ');
            }
        }
        out.push_str(&rendered[i]);
    }
    out
}

/// Applies atomic pair non-breaking `\h` protection to plain cue text.
fn protect_atomic_pairs_in_text(text: &str) -> String {
    let raw: Vec<String> = text.split_whitespace().map(|s| s.to_string()).collect();
    if raw.len() < 2 {
        return escape_ass_text(text);
    }
    let escaped: Vec<String> = raw.iter().map(|w| escape_ass_text(w)).collect();
    join_words_preserving_atomic_pairs(&raw, &escaped)
}

/// Generates approximate word-level timings when a caption cue only has plain SRT text.
fn derive_word_timings(cue: &ExportCaption) -> Vec<ExportWordTiming> {
    if !cue.words.is_empty() {
        return cue.words.clone();
    }
    let raw_words: Vec<&str> = cue.text.split_whitespace().collect();
    if raw_words.is_empty() {
        return Vec::new();
    }
    let total_chars: usize = raw_words.iter().map(|w| w.chars().count().max(1)).sum();
    let dur = (cue.end_sec - cue.start_sec).max(0.1);
    let mut cur = cue.start_sec;
    let mut out = Vec::with_capacity(raw_words.len());
    for (idx, w) in raw_words.iter().enumerate() {
        let weight = w.chars().count().max(1) as f64 / total_chars.max(1) as f64;
        let w_dur = (dur * weight).max(0.04);
        let end = if idx + 1 == raw_words.len() {
            cue.end_sec
        } else {
            (cur + w_dur).min(cue.end_sec)
        };
        let emphasis = w.ends_with('!') || w.ends_with('?') || (w.len() >= 3 && w.chars().all(|c| !c.is_lowercase()));
        out.push(ExportWordTiming {
            word: (*w).to_string(),
            start_sec: cur,
            end_sec: end.max(cur + 0.03),
            emphasis,
        });
        cur = end;
    }
    out
}

/// Compiles Vektor captions + viral style preset into a complete Advanced SubStation Alpha (.ass)
/// script for a specific chunk window `[range_start, range_end]`.
/// Single-pass `libass` runs at 100+ FPS on Ryzen 3 5300U with word-level color pops,
/// spring scale bounce, tilt, stroke, drop shadow, and exact 9:16 Shorts safe margins!
pub fn compile_ass_script(
    captions: &[ExportCaption],
    style: &ExportCaptionStyle,
    play_res_x: u32,
    play_res_y: u32,
    range_start: f64,
    range_end: f64,
) -> Option<String> {
    let total_dur = (range_end - range_start).max(0.05);
    let is_portrait = play_res_y > play_res_x;

    let visible_cues: Vec<&ExportCaption> = captions
        .iter()
        .filter(|c| !c.text.trim().is_empty())
        .filter(|c| c.end_sec > range_start + 0.005 && c.start_sec < range_end - 0.005)
        .collect();

    if visible_cues.is_empty() {
        return None;
    }

    let preset = style.preset.as_str();
    let (default_font, default_size, default_outline, default_shadow, default_border_style, uppercase, default_highlight) =
        match preset {
            "hormozi-pop" => (
                "Impact",
                if is_portrait { 82.0 } else { 64.0 },
                6.5,
                4.0,
                1,
                true,
                "#FACC15",
            ),
            "hyper-meme" => (
                "Impact",
                if is_portrait { 90.0 } else { 70.0 },
                7.5,
                5.0,
                1,
                true,
                "#FACC15",
            ),
            "podcast-minimal" => (
                "Segoe UI",
                if is_portrait { 52.0 } else { 44.0 },
                3.0,
                3.0,
                1,
                false,
                "#22D3EE",
            ),
            _ => (
                // clean-auto
                "Segoe UI",
                if is_portrait { 54.0 } else { 42.0 },
                2.0,
                0.0,
                3, // Opaque box pill
                false,
                "#FACC15",
            ),
        };

    let res_scale = if is_portrait {
        (play_res_y as f64 / 1920.0).clamp(0.35, 2.5)
    } else {
        (play_res_y as f64 / 1080.0).clamp(0.35, 2.5)
    };
    let font_name = if style.font_family.trim().is_empty() {
        default_font
    } else {
        style.font_family.as_str()
    };
    let raw_font_size = if style.font_size > 10.0 {
        style.font_size
    } else {
        default_size
    };
    let font_size = ((raw_font_size * res_scale).round() as u32).max(16);
    let scaled_outline = (default_outline * res_scale).max(1.0);
    let scaled_shadow = if default_shadow > 0.01 {
        (default_shadow * res_scale).max(0.5)
    } else {
        0.0
    };

    let primary_hex = if style.primary_color.trim().is_empty() {
        "#FFFFFF"
    } else {
        style.primary_color.as_str()
    };
    let highlight_hex = if style.highlight_color.trim().is_empty() {
        default_highlight
    } else {
        style.highlight_color.as_str()
    };
    let outline_hex = if style.outline_color.trim().is_empty() {
        "#000000"
    } else {
        style.outline_color.as_str()
    };

    let primary_ass = hex_to_ass_color(primary_hex, 1.0);
    let secondary_ass = hex_to_ass_color(highlight_hex, 1.0);
    let outline_ass = if default_border_style == 3 {
        hex_to_ass_color("#0A0C10", 0.78)
    } else {
        hex_to_ass_color(outline_hex, 1.0)
    };
    let back_ass = hex_to_ass_color("#000000", 0.72);

    // Safe horizontal margins (leave right-side room for YouTube Shorts / TikTok icons in 9:16!)
    let margin_l = if is_portrait { (play_res_x as f64 * 0.08).round() as u32 } else { (play_res_x as f64 * 0.06).round() as u32 };
    let margin_r = if is_portrait { (play_res_x as f64 * 0.14).round() as u32 } else { (play_res_x as f64 * 0.06).round() as u32 };
    let y_frac = style.y_position.clamp(0.12, 0.94);
    let margin_v = ((1.0 - y_frac) * play_res_y as f64).round().max(32.0) as u32;

    let mut ass = String::with_capacity(4096);
    ass.push_str("[Script Info]\n");
    ass.push_str("ScriptType: v4.00+\n");
    ass.push_str(&format!("PlayResX: {play_res_x}\n"));
    ass.push_str(&format!("PlayResY: {play_res_y}\n"));
    ass.push_str("WrapStyle: 2\n");
    ass.push_str("ScaledBorderAndShadow: yes\n\n");

    ass.push_str("[V4+ Styles]\n");
    ass.push_str("Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n");
    ass.push_str(&format!(
        "Style: Default,{font_name},{font_size},{primary_ass},{secondary_ass},{outline_ass},{back_ass},-1,0,0,0,100,100,0,0,{default_border_style},{scaled_outline:.1},{scaled_shadow:.1},2,{margin_l},{margin_r},{margin_v},1\n\n"
    ));

    ass.push_str("[Events]\n");
    ass.push_str("Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n");

    let base_inline = hex_to_ass_inline(primary_hex);
    let hl_inline = hex_to_ass_inline(highlight_hex);
    let meme_palette = [
        hex_to_ass_inline(highlight_hex),
        hex_to_ass_inline("#FF5436"),
        hex_to_ass_inline("#4ADE80"),
        hex_to_ass_inline("#22D3EE"),
    ];

    let is_word_animated = matches!(preset, "hormozi-pop" | "hyper-meme" | "podcast-minimal");

    for (cue_idx, cue) in visible_cues.iter().enumerate() {
        let words = derive_word_timings(cue);
        if !is_word_animated || words.is_empty() {
            let st = (cue.start_sec - range_start).max(0.0);
            let en = (cue.end_sec - range_start).min(total_dur);
            if en <= st + 0.01 {
                continue;
            }
            let txt_raw = if uppercase || style.uppercase {
                cue.text.to_uppercase()
            } else {
                cue.text.clone()
            };
            let escaped = protect_atomic_pairs_in_text(&txt_raw);
            ass.push_str(&format!(
                "Dialogue: 0,{},{},Default,,0,0,0,,{{\\fad(80,80)}}{escaped}\n",
                format_ass_time(st),
                format_ass_time(en)
            ));
            continue;
        }

        // Emit one clean ASS Dialogue per spoken word window so the active word pops in color & scale!
        for (wi, active_w) in words.iter().enumerate() {
            let raw_s = active_w.start_sec;
            let raw_e = if wi + 1 < words.len() {
                words[wi + 1].start_sec.max(active_w.end_sec)
            } else {
                cue.end_sec.max(active_w.end_sec)
            };
            let st = (raw_s - range_start).max(0.0);
            let en = (raw_e - range_start).min(total_dur);
            if en <= st + 0.005 {
                continue;
            }

            let mut line_tags = String::new();
            if preset == "hyper-meme" {
                let tilt = if (cue_idx + wi) % 2 == 0 { -2.8 } else { 2.8 };
                let pop_s = if active_w.emphasis { 126 } else { 114 };
                line_tags.push_str(&format!(
                    "{{\\frz{tilt:.1}\\fscx{pop_s}\\fscy{pop_s}\\t(0,90,\\fscx100\\fscy100)}}"
                ));
            } else if preset == "hormozi-pop" {
                line_tags.push_str("{\\fscx112\\fscy112\\t(0,85,\\fscx100\\fscy100)}");
            }

            let mut rendered_words = Vec::with_capacity(words.len());
            for (j, w) in words.iter().enumerate() {
                let txt_w = if uppercase || style.uppercase {
                    w.word.to_uppercase()
                } else {
                    w.word.clone()
                };
                let esc = escape_ass_text(&txt_w);
                if j == wi {
                    let active_col = if preset == "hyper-meme" {
                        &meme_palette[(cue_idx + wi) % meme_palette.len()]
                    } else {
                        &hl_inline
                    };
                    if preset == "hyper-meme" && w.emphasis {
                        rendered_words.push(format!("{{\\c{active_col}\\fscx125\\fscy125}}{esc}{{\\c{base_inline}\\fscx100\\fscy100}}"));
                    } else {
                        rendered_words.push(format!("{{\\c{active_col}}}{esc}{{\\c{base_inline}}}"));
                    }
                } else {
                    rendered_words.push(esc);
                }
            }

            let raw_words_for_join: Vec<String> = words.iter().map(|w| w.word.clone()).collect();
            ass.push_str(&format!(
                "Dialogue: 0,{},{},Default,,0,0,0,,{}{}\n",
                format_ass_time(st),
                format_ass_time(en),
                line_tags,
                join_words_preserving_atomic_pairs(&raw_words_for_join, &rendered_words)
            ));
        }
    }

    Some(ass)
}

/// Escapes a Windows file path for FFmpeg's `ass=filename='...'` filtergraph syntax.
pub fn escape_ass_filter_path(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .replace(':', "\\:")
        .replace('\'', "\\'")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_word_level_ass_for_all_presets_with_chunk_offset() {
        let cues = vec![ExportCaption {
            id: "c1".into(),
            start_sec: 5.0,
            end_sec: 7.0,
            text: "NO WAY BRO!".into(),
            words: vec![
                ExportWordTiming { word: "NO".into(), start_sec: 5.0, end_sec: 5.6, emphasis: false },
                ExportWordTiming { word: "WAY".into(), start_sec: 5.6, end_sec: 6.2, emphasis: false },
                ExportWordTiming { word: "BRO!".into(), start_sec: 6.2, end_sec: 7.0, emphasis: true },
            ],
        }];

        for preset in ["clean-auto", "hormozi-pop", "hyper-meme", "podcast-minimal"] {
            let style = ExportCaptionStyle {
                preset: preset.into(),
                ..Default::default()
            };
            let ass = compile_ass_script(&cues, &style, 1080, 1920, 4.0, 8.0).unwrap();
            assert!(ass.contains("PlayResX: 1080"));
            assert!(ass.contains("PlayResY: 1920"));
            assert!(ass.contains("0:00:01.00")); // shifted 5.0 - 4.0 = 1.0s
            if preset == "hyper-meme" {
                assert!(ass.contains("\\frz"));
                assert!(ass.contains("\\fscx125"));
            }
            if preset == "hormozi-pop" {
                assert!(ass.contains("Impact"));
                assert!(ass.contains("\\c&H"));
            }
        }
    }

    #[test]
    fn keeps_atomic_time_and_room_pairs_unbreakable_in_ass() {
        assert!(is_atomic_caption_pair("2", "AM"));
        assert!(is_atomic_caption_pair("3", "AM."));
        assert!(is_atomic_caption_pair("Room", "404"));
        assert!(is_atomic_caption_pair("Door", "404!"));
        assert!(is_atomic_caption_pair("Key", "404"));
        assert!(!is_atomic_caption_pair("Hello", "world"));

        let cues = vec![ExportCaption {
            id: "c1".into(),
            start_sec: 0.0,
            end_sec: 2.0,
            text: "At 3 AM check Room 404".into(),
            words: vec![
                ExportWordTiming { word: "At".into(), start_sec: 0.0, end_sec: 0.3, emphasis: false },
                ExportWordTiming { word: "3".into(), start_sec: 0.3, end_sec: 0.6, emphasis: false },
                ExportWordTiming { word: "AM".into(), start_sec: 0.6, end_sec: 0.9, emphasis: false },
                ExportWordTiming { word: "check".into(), start_sec: 0.9, end_sec: 1.2, emphasis: false },
                ExportWordTiming { word: "Room".into(), start_sec: 1.2, end_sec: 1.6, emphasis: false },
                ExportWordTiming { word: "404".into(), start_sec: 1.6, end_sec: 2.0, emphasis: true },
            ],
        }];
        let style = ExportCaptionStyle {
            preset: "clean-auto".into(),
            ..Default::default()
        };
        let ass = compile_ass_script(&cues, &style, 1080, 1920, 0.0, 2.0).unwrap();
        assert!(ass.contains("3\\hAM"), "Expected non-breaking space in 3 AM: {ass}");
        assert!(ass.contains("Room\\h404"), "Expected non-breaking space in Room 404: {ass}");
    }
}
