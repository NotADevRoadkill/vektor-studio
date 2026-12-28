use crate::error::VektorResult;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub cache_dir: String,
    pub used_bytes: u64,
    pub max_bytes: u64,
    pub file_count: usize,
}

#[derive(Debug, Clone)]
pub struct CacheManager {
    pub root: PathBuf,
    pub max_bytes: u64,
}

impl CacheManager {
    pub fn default_root() -> PathBuf {
        #[cfg(windows)]
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local)
                .join("com.vektor.studio")
                .join("cache")
                .join("vektor_cache");
        }
        std::env::temp_dir().join("vektor_cache")
    }

    pub fn new(root: PathBuf, max_mb: u64) -> VektorResult<Self> {
        fs::create_dir_all(root.join("proxies"))?;
        fs::create_dir_all(root.join("peaks"))?;
        fs::create_dir_all(root.join("sprites"))?;
        fs::create_dir_all(root.join("graphics"))?;
        fs::create_dir_all(root.join("mattes"))?;
        fs::create_dir_all(root.join("render3d"))?;
        Ok(Self {
            root,
            max_bytes: max_mb * 1024 * 1024,
        })
    }

    pub fn proxy_path(&self, content_hash: &str) -> PathBuf {
        self.root.join("proxies").join(format!("{content_hash}_720p.mp4"))
    }

    pub fn peaks_path(&self, content_hash: &str) -> PathBuf {
        self.root.join("peaks").join(format!("{content_hash}.peaks"))
    }

    pub fn sprite_path(&self, content_hash: &str, ext: &str) -> PathBuf {
        self.root.join("sprites").join(format!("{content_hash}.{ext}"))
    }

    pub fn graphic_path(&self, spec_hash: &str) -> PathBuf {
        self.root.join("graphics").join(format!("{spec_hash}.png"))
    }

    pub fn resolve_subdir_file(&self, subdir: &str, filename: &str) -> Option<PathBuf> {
        if !matches!(subdir, "proxies" | "peaks" | "sprites" | "graphics" | "mattes") {
            return None;
        }
        // Prevent path traversal
        if filename.contains("..") || filename.contains('/') || filename.contains('\\') {
            return None;
        }
        let path = self.root.join(subdir).join(filename);
        if path.is_file() {
            Some(path)
        } else {
            None
        }
    }

    pub fn stats(&self) -> CacheStats {
        let entries = self.collect_files();
        let used_bytes: u64 = entries.iter().map(|(_, sz, _)| *sz).sum();
        CacheStats {
            cache_dir: self.root.to_string_lossy().to_string(),
            used_bytes,
            max_bytes: self.max_bytes,
            file_count: entries.len(),
        }
    }

    /// Evicts oldest files (by modified time) until disk usage is within `max_bytes`.
    pub fn enforce_budget(&self, protected_paths: &[PathBuf]) -> VektorResult<u64> {
        let mut files = self.collect_files();
        let mut total: u64 = files.iter().map(|(_, sz, _)| *sz).sum();
        if total <= self.max_bytes {
            return Ok(0);
        }

        // Oldest first
        files.sort_by_key(|(_, _, mtime)| *mtime);

        let mut freed = 0u64;
        for (path, size, _) in files {
            if total <= self.max_bytes {
                break;
            }
            if protected_paths.iter().any(|p| p == &path) {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                total = total.saturating_sub(size);
                freed += size;
            }
        }
        Ok(freed)
    }

    pub fn clear_all(&self) -> VektorResult<u64> {
        let files = self.collect_files();
        let mut freed = 0u64;
        for (path, size, _) in files {
            if fs::remove_file(&path).is_ok() {
                freed += size;
            }
        }
        Ok(freed)
    }

    fn collect_files(&self) -> Vec<(PathBuf, u64, SystemTime)> {
        let mut out = Vec::new();
        for sub in ["proxies", "peaks", "sprites", "graphics"] {
            let dir = self.root.join(sub);
            if let Ok(rd) = fs::read_dir(&dir) {
                for entry in rd.flatten() {
                    let p = entry.path();
                    if p.is_file() {
                        if let Ok(meta) = entry.metadata() {
                            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                            out.push((p, meta.len(), mtime));
                        }
                    }
                }
            }
        }
        out
    }

    pub fn ensure_valid_file(path: &Path) -> bool {
        fs::metadata(path).map(|m| m.is_file() && m.len() > 64).unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn lru_eviction_respects_budget_and_protected_files() {
        let tmp = std::env::temp_dir().join(format!("vektor_cache_test_{}", uuid::Uuid::new_v4()));
        let mgr = CacheManager::new(tmp.clone(), 0).unwrap();
        let mgr = CacheManager {
            root: mgr.root,
            max_bytes: 1500,
        };

        let p1 = mgr.proxy_path("old_clip");
        let p2 = mgr.proxy_path("mid_clip");
        let p3 = mgr.proxy_path("new_clip");

        fs::write(&p1, vec![1u8; 1000]).unwrap();
        thread::sleep(Duration::from_millis(25));
        fs::write(&p2, vec![2u8; 1000]).unwrap();
        thread::sleep(Duration::from_millis(25));
        fs::write(&p3, vec![3u8; 1000]).unwrap();

        let freed = mgr.enforce_budget(&[p3.clone()]).unwrap();
        assert!(freed >= 2000);
        assert!(!p1.exists());
        assert!(!p2.exists());
        assert!(p3.exists());

        let _ = fs::remove_dir_all(&tmp);
    }
}
