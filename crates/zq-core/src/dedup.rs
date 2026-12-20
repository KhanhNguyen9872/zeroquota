use rayon::prelude::*;
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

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
