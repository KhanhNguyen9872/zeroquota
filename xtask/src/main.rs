use serde::Deserialize;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

#[derive(Debug, Deserialize)]
struct UpstreamLock {
    upstreams: BTreeMap<String, UpstreamEntry>,
    tools: BTreeMap<String, ToolEntry>,
}

#[derive(Debug, Deserialize)]
struct UpstreamEntry {
    repo: String,
    #[serde(rename = "ref")]
    git_ref: String,
    license: String,
    role: String,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct ToolEntry {
    version: String,
    #[serde(rename = "wingetId")]
    winget_id: Option<String>,
    role: String,
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("xtask must live inside workspace root")
        .to_path_buf()
}

fn load_lock(root: &Path) -> Result<UpstreamLock, String> {
    let lock_path = root.join("upstream.lock.json");
    let raw = fs::read_to_string(&lock_path)
        .map_err(|e| format!("failed reading {}: {e}", lock_path.display()))?;
    serde_json::from_str(&raw)
        .map_err(|e| format!("invalid {}: {e}", lock_path.display()))
}

fn host_target_triple() -> String {
    if let Ok(t) = env::var("TARGET") {
        if !t.trim().is_empty() {
            return t;
        }
    }
    let out = Command::new("rustc")
        .args(["-vV"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .unwrap_or_default();
    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("host:") {
            return rest.trim().to_string();
        }
    }
    if cfg!(windows) {
        "x86_64-pc-windows-msvc".to_string()
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "aarch64-apple-darwin".to_string()
        } else {
            "x86_64-apple-darwin".to_string()
        }
    } else if cfg!(target_arch = "aarch64") {
        "aarch64-unknown-linux-gnu".to_string()
    } else {
        "x86_64-unknown-linux-gnu".to_string()
    }
}

fn target_to_go_env(triple: &str) -> (&'static str, &'static str, &'static str) {
    let goarch = if triple.contains("aarch64") || triple.contains("arm64") {
        "arm64"
    } else if triple.starts_with("i686")
        || triple.starts_with("i586")
        || triple.starts_with("i386")
        || triple.contains("x86-")
        || triple == "x86"
    {
        "386"
    } else if triple.starts_with("armv7") || triple.starts_with("arm-") {
        "arm"
    } else {
        "amd64"
    };
    if triple.contains("windows") {
        ("windows", goarch, ".exe")
    } else if triple.contains("darwin") || triple.contains("apple") {
        ("darwin", goarch, "")
    } else {
        ("linux", goarch, "")
    }
}

fn run_cmd(cmd: &mut Command, label: &str) -> Result<(), String> {
    println!("[xtask] >> {label}");
    let status = cmd
        .status()
        .map_err(|e| format!("failed to spawn ({label}): {e}"))?;
    if !status.success() {
        return Err(format!("command failed ({label}) with status {status}"));
    }
    Ok(())
}

fn find_exiftool() -> Option<PathBuf> {
    let candidates = [
        env::var_os("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join("Programs").join("ExifTool").join("ExifTool.exe")),
        Some(PathBuf::from(r"C:\Program Files\ExifTool\ExifTool.exe")),
        Some(PathBuf::from(r"C:\Program Files (x86)\ExifTool\ExifTool.exe")),
    ];
    for bin in ["exiftool", "exiftool.exe"] {
        if let Ok(out) = Command::new(bin).arg("-ver").output() {
            if out.status.success() {
                return Some(PathBuf::from(bin));
            }
        }
    }
    for cand in candidates.into_iter().flatten() {
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn cmd_check_tools(root: &Path) -> Result<(), String> {
    let lock = load_lock(root)?;
    let mut missing = Vec::new();

    for (name, args) in [
        ("git", vec!["--version"]),
        ("go", vec!["version"]),
        ("cargo", vec!["--version"]),
        ("node", vec!["--version"]),
        ("pnpm", vec!["--version"]),
    ] {
        let exe = if cfg!(windows) && name == "pnpm" {
            "pnpm.cmd"
        } else {
            name
        };
        match Command::new(exe).args(&args).output() {
            Ok(out) if out.status.success() => {
                let first = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                println!("[xtask] OK  {name}: {first}");
            }
            _ => {
                println!("[xtask] MISS {name}");
                missing.push(name.to_string());
            }
        }
    }

    if let Some(et) = find_exiftool() {
        let ver = Command::new(&et)
            .arg("-ver")
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        println!("[xtask] OK  exiftool: {ver} ({})", et.display());
    } else {
        let hint = lock
            .tools
            .get("exiftool")
            .and_then(|t| t.winget_id.as_deref())
            .unwrap_or("OliverBetz.ExifTool");
        println!("[xtask] WARN exiftool not found (optional for build; install via: winget install -e --id {hint})");
    }

    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!("missing required tools: {}", missing.join(", ")))
    }
}

fn cmd_fetch(root: &Path, force: bool) -> Result<(), String> {
    let lock = load_lock(root)?;
    let vendor_dir = root.join(".vendor");
    fs::create_dir_all(&vendor_dir)
        .map_err(|e| format!("failed creating {}: {e}", vendor_dir.display()))?;

    let gotohp = lock
        .upstreams
        .get("gotohp")
        .ok_or_else(|| "upstream.lock.json missing 'gotohp' entry".to_string())?;
    let target = vendor_dir.join("gotohp");

    if target.exists() && force {
        println!("[xtask] Removing existing {}", target.display());
        fs::remove_dir_all(&target)
            .map_err(|e| format!("failed removing {}: {e}", target.display()))?;
    }

    if target.join(".git").exists() {
        let current = Command::new("git")
            .current_dir(&target)
            .args(["describe", "--tags", "--exact-match", "HEAD"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        if current == gotohp.git_ref {
            println!(
                "[xtask] gotohp already checked out at {} ({}) [{}]",
                gotohp.git_ref, gotohp.license, gotohp.role
            );
            return Ok(());
        }
        println!(
            "[xtask] Updating gotohp ref '{}' -> '{}'",
            current, gotohp.git_ref
        );
        run_cmd(
            Command::new("git")
                .current_dir(&target)
                .args(["fetch", "--depth", "1", "origin", "tag", &gotohp.git_ref]),
            "git fetch gotohp tag",
        )?;
        run_cmd(
            Command::new("git")
                .current_dir(&target)
                .args(["checkout", &gotohp.git_ref]),
            "git checkout gotohp tag",
        )?;
        return Ok(());
    }

    run_cmd(
        Command::new("git").args([
            "clone",
            "--depth",
            "1",
            "--branch",
            &gotohp.git_ref,
            &gotohp.repo,
            target.to_str().ok_or("non-utf8 path")?,
        ]),
        &format!("git clone {}@{}", gotohp.repo, gotohp.git_ref),
    )?;
    Ok(())
}

fn sidecar_path(root: &Path, triple: &str) -> PathBuf {
    let (_, _, ext) = target_to_go_env(triple);
    root.join("src-tauri")
        .join("binaries")
        .join(format!("gotohp-cli-{triple}{ext}"))
}

fn cmd_build_sidecar(root: &Path, target_override: Option<&str>) -> Result<(), String> {
    let gotohp_dir = root.join(".vendor").join("gotohp");
    if !gotohp_dir.join("go.mod").is_file() {
        println!("[xtask] .vendor/gotohp missing, fetching first...");
        cmd_fetch(root, false)?;
    }

    let host_triple = host_target_triple();
    let triple = target_override.unwrap_or(&host_triple);
    let (goos, goarch, _) = target_to_go_env(triple);
    let is_cross = triple != host_triple;
    let out = sidecar_path(root, triple);
    if let Some(parent) = out.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed creating {}: {e}", parent.display()))?;
    }

    let mut go_cmd = Command::new("go");
    go_cmd
        .current_dir(&gotohp_dir)
        .env("GOOS", goos)
        .env("GOARCH", goarch);
    if is_cross {
        go_cmd.env("CGO_ENABLED", "0");
    }
    run_cmd(
        go_cmd.args([
            "build",
            "-tags",
            "cli",
            "-trimpath",
            "-ldflags",
            "-s -w",
            "-o",
            out.to_str().ok_or("non-utf8 sidecar path")?,
            ".",
        ]),
        &format!("go build gotohp-cli ({goos}/{goarch}) -> {}", out.display()),
    )?;

    if !is_cross {
        let ver_out = Command::new(&out)
            .arg("version")
            .output()
            .map_err(|e| format!("failed running built sidecar: {e}"))?;
        if !ver_out.status.success() {
            return Err(format!(
                "sidecar version check failed: {}",
                String::from_utf8_lossy(&ver_out.stderr)
            ));
        }
        println!(
            "[xtask] Sidecar OK: {} ({})",
            out.display(),
            String::from_utf8_lossy(&ver_out.stdout).trim()
        );
    } else {
        println!("[xtask] Cross-compiled sidecar OK: {}", out.display());
    }
    Ok(())
}

fn pnpm_cmd() -> Command {
    if cfg!(windows) {
        Command::new("pnpm.cmd")
    } else {
        Command::new("pnpm")
    }
}

fn cmd_build(
    root: &Path,
    bundle: bool,
    target_override: Option<&str>,
    bundles_override: Option<&str>,
) -> Result<(), String> {
    cmd_fetch(root, false)?;
    cmd_build_sidecar(root, target_override)?;
    run_cmd(
        pnpm_cmd().current_dir(root).args(["run", "build"]),
        "pnpm run build",
    )?;
    if bundle {
        let mut cmd = pnpm_cmd();
        cmd.current_dir(root).args(["exec", "tauri", "build"]);
        let mut label = String::from("pnpm exec tauri build");
        if let Some(t) = target_override.filter(|s| !s.trim().is_empty()) {
            cmd.args(["--target", t]);
            label.push_str(&format!(" --target {t}"));
        }
        if let Some(b) = bundles_override.filter(|s| !s.trim().is_empty()) {
            cmd.args(["--bundles", b]);
            label.push_str(&format!(" --bundles {b}"));
        }
        run_cmd(&mut cmd, &label)?;
    } else {
        let mut cmd = Command::new("cargo");
        cmd.current_dir(root)
            .args(["build", "--release", "-p", "zeroquota", "--features", "custom-protocol"]);
        let mut label = String::from("cargo build --release -p zeroquota --features custom-protocol");
        if let Some(t) = target_override.filter(|s| !s.trim().is_empty()) {
            cmd.args(["--target", t]);
            label.push_str(&format!(" --target {t}"));
        }
        run_cmd(&mut cmd, &label)?;
        let host_triple = host_target_triple();
        let triple = target_override.unwrap_or(&host_triple);
        let src_sidecar = sidecar_path(root, triple);
        let (_, _, ext) = target_to_go_env(triple);
        let sidecar_name = format!("gotohp-cli{ext}");
        let dst_dir = if let Some(t) = target_override.filter(|s| !s.trim().is_empty()) {
            root.join("target").join(t).join("release")
        } else {
            root.join("target").join("release")
        };
        let dst_sidecar = dst_dir.join(sidecar_name);
        if src_sidecar.is_file() {
            fs::create_dir_all(&dst_dir).ok();
            fs::copy(&src_sidecar, &dst_sidecar)
                .map_err(|e| format!("failed staging sidecar to {}: {e}", dst_sidecar.display()))?;
            println!("[xtask] Staged sidecar: {}", dst_sidecar.display());
        }
    }
    Ok(())
}

fn print_help() {
    println!(
        "ZeroQuota build orchestrator (xtask)

Usage:
  cargo xtask check-tools                 Verify required local toolchain & ExifTool
  cargo xtask fetch [--force]             Shallow-clone pinned upstreams from upstream.lock.json into .vendor/
  cargo xtask build-sidecar [--target T]  Compile gotohp-cli sidecar into src-tauri/binaries/
  cargo xtask build [--bundle] [--target T] [--bundles B]
                                          Fetch, build sidecar, build frontend, build release binary or Tauri installers
  cargo xtask help                        Show this message"
    );
}

fn parse_flag_arg<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].as_str())
}

fn main() -> ExitCode {
    let root = repo_root();
    let args: Vec<String> = env::args().skip(1).collect();
    let sub = args.first().map(|s| s.as_str()).unwrap_or("help");

    let res = match sub {
        "check-tools" => cmd_check_tools(&root),
        "fetch" => cmd_fetch(&root, args.iter().any(|a| a == "--force")),
        "build-sidecar" => cmd_build_sidecar(&root, parse_flag_arg(&args, "--target")),
        "build" => cmd_build(
            &root,
            args.iter().any(|a| a == "--bundle"),
            parse_flag_arg(&args, "--target"),
            parse_flag_arg(&args, "--bundles"),
        ),
        "help" | "-h" | "--help" => {
            print_help();
            Ok(())
        }
        other => Err(format!("unknown subcommand: {other}\nRun 'cargo xtask help'")),
    };

    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("[xtask] ERROR: {msg}");
            ExitCode::FAILURE
        }
    }
}
