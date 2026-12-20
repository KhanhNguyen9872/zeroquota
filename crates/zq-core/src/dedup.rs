use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::db::{Database, PhotoRecord};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub kind: String,
    pub signature: String,
    pub items: Vec<PhotoRecord>,
}

pub fn sha1_file_hex(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha1::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn sha1_files_parallel(paths: &[PathBuf]) -> Vec<(PathBuf, std::io::Result<String>)> {
    paths
        .par_iter()
        .map(|p| (p.clone(), sha1_file_hex(p)))
        .collect()
}

/// Computes a 64-bit difference hash (dHash) for perceptual near-duplicate detection.
pub fn compute_dhash(path: &Path) -> Option<u64> {
    let img = image::open(path).ok()?;
    let gray = img.grayscale().resize_exact(9, 8, image::imageops::FilterType::Triangle).to_luma8();
    let mut hash: u64 = 0;
    let mut bit = 0;
    for y in 0..8 {
        for x in 0..8 {
            let left = gray.get_pixel(x, y)[0];
            let right = gray.get_pixel(x + 1, y)[0];
            if left > right {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }
    Some(hash)
}

pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

pub fn find_duplicates_in_db(db: &Database, max_hamming: u32) -> Result<Vec<DuplicateGroup>, crate::db::DbError> {
    let mut groups = Vec::new();

    // 1. Exact SHA-1 duplicates
    for (hash, items) in db.list_sha1_duplicates()? {
        groups.push(DuplicateGroup {
            kind: "sha1".to_string(),
            signature: hash,
            items,
        });
    }

    // 2. Perceptual dHash near-duplicates
    let all = db.query_photos(&crate::db::PhotoFilter {
        limit: Some(2000),
        ..Default::default()
    })?;
    let mut with_dhash: Vec<(u64, PhotoRecord)> = Vec::new();
    for item in all.items {
        if let Some(hex_s) = &item.dhash_hex {
            if let Ok(val) = u64::from_str_radix(hex_s, 16) {
                with_dhash.push((val, item));
            }
        }
    }
    let mut visited = vec![false; with_dhash.len()];
    for i in 0..with_dhash.len() {
        if visited[i] {
            continue;
        }
        let mut cluster = vec![with_dhash[i].1.clone()];
        visited[i] = true;
        for j in (i + 1)..with_dhash.len() {
            if visited[j] {
                continue;
            }
            if hamming_distance(with_dhash[i].0, with_dhash[j].0) <= max_hamming {
                visited[j] = true;
                cluster.push(with_dhash[j].1.clone());
            }
        }
        if cluster.len() > 1 {
            groups.push(DuplicateGroup {
                kind: "dhash".to_string(),
                signature: format!("{:016x}", with_dhash[i].0),
                items: cluster,
            });
        }
    }

    Ok(groups)
}

/// Finds exact duplicate local files inside a directory using parallel SHA-1.
pub fn find_local_duplicates(paths: &[PathBuf]) -> HashMap<String, Vec<PathBuf>> {
    let hashed = sha1_files_parallel(paths);
    let mut map: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for (path, res) in hashed {
        if let Ok(h) = res {
            map.entry(h).or_default().push(path);
        }
    }
    map.retain(|_, v| v.len() > 1);
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_dhash_and_hamming() {
        assert_eq!(hamming_distance(0b1010, 0b1010), 0);
        assert_eq!(hamming_distance(0b1010, 0b1001), 2);
    }

    #[test]
    fn test_sha1_file_hex() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("hello.bin");
        std::fs::write(&p, b"zeroquota").unwrap();
        let h1 = sha1_file_hex(&p).unwrap();
        let h2 = sha1_file_hex(&p).unwrap();
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 40);
    }
}
