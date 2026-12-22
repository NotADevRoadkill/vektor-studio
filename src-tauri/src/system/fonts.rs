use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFontInfo {
    pub family: String,
    pub regular_path: String,
    pub bold_path: Option<String>,
    pub italic_path: Option<String>,
    pub bold_italic_path: Option<String>,
}

static FONT_CACHE: OnceLock<Vec<SystemFontInfo>> = OnceLock::new();

/// Scans Windows font registry (HKLM + HKCU) once and caches the family -> .ttf/.otf map.
pub fn discover_system_fonts() -> Vec<SystemFontInfo> {
    FONT_CACHE.get_or_init(scan_system_fonts_uncached).clone()
}

fn scan_system_fonts_uncached() -> Vec<SystemFontInfo> {
    let mut map: BTreeMap<String, SystemFontInfo> = BTreeMap::new();

    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;

        let win_fonts = PathBuf::from(r"C:\Windows\Fonts");
        let user_fonts = std::env::var("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join(r"Microsoft\Windows\Fonts"))
            .unwrap_or_else(|_| win_fonts.clone());

        for (root, base_dir) in [
            (RegKey::predef(HKEY_LOCAL_MACHINE), win_fonts.as_path()),
            (RegKey::predef(HKEY_CURRENT_USER), user_fonts.as_path()),
        ] {
            let Ok(key) = root.open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts") else {
                continue;
            };
            for item in key.enum_values().flatten() {
                let (raw_name, raw_val) = item;
                let file_str = raw_val.to_string();
                let ext = Path::new(&file_str)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|s| s.to_lowercase())
                    .unwrap_or_default();
                if !matches!(ext.as_str(), "ttf" | "otf") {
                    continue;
                }

                let full_path = if Path::new(&file_str).is_absolute() {
                    PathBuf::from(&file_str)
                } else {
                    base_dir.join(&file_str)
                };
                if !full_path.is_file() {
                    continue;
                }
                let path_str = full_path.to_string_lossy().replace('\\', "/");

                let (family, is_bold, is_italic) = parse_registry_font_name(&raw_name);
                if family.is_empty() {
                    continue;
                }

                let entry = map.entry(family.clone()).or_insert_with(|| SystemFontInfo {
                    family,
                    regular_path: path_str.clone(),
                    bold_path: None,
                    italic_path: None,
                    bold_italic_path: None,
                });

                match (is_bold, is_italic) {
                    (true, true) => entry.bold_italic_path = Some(path_str),
                    (true, false) => entry.bold_path = Some(path_str),
                    (false, true) => entry.italic_path = Some(path_str),
                    (false, false) => entry.regular_path = path_str,
                }
            }
        }
    }

    map.into_values().collect()
}

/// Resolves a CSS/display font family + bold/italic flags to a raw filesystem path (.ttf/.otf).
pub fn resolve_raw_font_path(family: &str, bold: bool, italic: bool) -> String {
    let primary = family
        .split(',')
        .next()
        .unwrap_or(family)
        .trim()
        .trim_matches(|c| c == '"' || c == '\'');

    let primary_lc = primary.to_lowercase();
    let fonts = FONT_CACHE.get_or_init(scan_system_fonts_uncached);

    // 1. Exact family match
    if let Some(found) = fonts.iter().find(|f| f.family.to_lowercase() == primary_lc) {
        return pick_variant(found, bold, italic).to_string();
    }

    // 2. Prefix / substring match
    if let Some(found) = fonts
        .iter()
        .find(|f| f.family.to_lowercase().contains(&primary_lc))
    {
        return pick_variant(found, bold, italic).to_string();
    }

    // 3. Curated aliases for web fonts when not locally installed in Windows Fonts
    let alias = match primary_lc.as_str() {
        "inter" | "system-ui" | "sans-serif" => "segoe ui",
        "jetbrains mono" | "monospace" => "consolas",
        "serif" => "georgia",
        "display" | "condensed" | "arial black" => "impact",
        _ => "segoe ui",
    };
    if let Some(found) = fonts.iter().find(|f| f.family.to_lowercase() == alias) {
        return pick_variant(found, bold, italic).to_string();
    }

    // 4. Hard fallback
    for candidate in [
        "C:/Windows/Fonts/ariblk.ttf",
        "C:/Windows/Fonts/impact.ttf",
        "C:/Windows/Fonts/segoeuib.ttf",
        "C:/Windows/Fonts/segoeui.ttf",
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/arial.ttf",
    ] {
        if Path::new(candidate).is_file() {
            return candidate.to_string();
        }
    }
    "C:/Windows/Fonts/arial.ttf".to_string()
}

/// Resolves a CSS/display font family + bold/italic flags to an escaped FFmpeg `fontfile` path.
pub fn resolve_ffmpeg_font_path(family: &str, bold: bool, italic: bool) -> String {
    escape_ffmpeg_font_path(&resolve_raw_font_path(family, bold, italic))
}

fn pick_variant(font: &SystemFontInfo, bold: bool, italic: bool) -> &str {
    match (bold, italic) {
        (true, true) => font
            .bold_italic_path
            .as_deref()
            .or(font.bold_path.as_deref())
            .or(font.italic_path.as_deref())
            .unwrap_or(&font.regular_path),
        (true, false) => font.bold_path.as_deref().unwrap_or(&font.regular_path),
        (false, true) => font.italic_path.as_deref().unwrap_or(&font.regular_path),
        (false, false) => &font.regular_path,
    }
}

fn escape_ffmpeg_font_path(path: &str) -> String {
    path.replace('\\', "/").replace(':', "\\:")
}

fn parse_registry_font_name(raw: &str) -> (String, bool, bool) {
    let stripped = raw
        .replace("(TrueType)", "")
        .replace("(OpenType)", "")
        .trim()
        .to_string();

    let mut is_bold = false;
    let mut is_italic = false;
    let mut base = stripped.clone();

    for suffix in [
        " Bold Italic",
        " Bold Oblique",
        " SemiBold Italic",
        " Demi Bold Italic",
    ] {
        if base.ends_with(suffix) {
            base = base.trim_end_matches(suffix).trim().to_string();
            is_bold = true;
            is_italic = true;
            return (base, is_bold, is_italic);
        }
    }
    for suffix in [" Bold", " SemiBold", " Demi Bold"] {
        if base.ends_with(suffix) {
            base = base.trim_end_matches(suffix).trim().to_string();
            is_bold = true;
            return (base, is_bold, is_italic);
        }
    }
    for suffix in [" Italic", " Oblique"] {
        if base.ends_with(suffix) {
            base = base.trim_end_matches(suffix).trim().to_string();
            is_italic = true;
            return (base, is_bold, is_italic);
        }
    }
    for suffix in [" Regular", " Normal"] {
        if base.ends_with(suffix) {
            base = base.trim_end_matches(suffix).trim().to_string();
            break;
        }
    }
    (base, is_bold, is_italic)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_registry_font_styles_cleanly() {
        assert_eq!(
            parse_registry_font_name("Arial Bold Italic (TrueType)"),
            ("Arial".into(), true, true)
        );
        assert_eq!(
            parse_registry_font_name("Georgia Bold (TrueType)"),
            ("Georgia".into(), true, false)
        );
        assert_eq!(
            parse_registry_font_name("Impact (TrueType)"),
            ("Impact".into(), false, false)
        );
    }
}
