//! Cross-platform OS login auto-start helper (Windows Registry, macOS LaunchAgent, Linux XDG autostart).
//! Launches ZeroQuota with `--minimized` so it starts quietly inside the system tray.

#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::path::PathBuf;

#[cfg(windows)]
const WIN_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const WIN_VALUE_NAME: &str = "ZeroQuota";

fn current_exe_str() -> Result<String, String> {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| format!("cannot resolve executable path: {e}"))
}

#[cfg(windows)]
pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if enabled {
        let exe = current_exe_str()?;
        let val = format!("\"{exe}\" --minimized");
        let out = Command::new("reg")
            .args([
                "add",
                WIN_RUN_KEY,
                "/v",
                WIN_VALUE_NAME,
                "/t",
                "REG_SZ",
                "/d",
                &val,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("failed invoking reg.exe: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "reg add failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
    } else {
        let _ = Command::new("reg")
            .args(["delete", WIN_RUN_KEY, "/v", WIN_VALUE_NAME, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    Ok(())
}

#[cfg(windows)]
pub fn is_auto_start_enabled() -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    Command::new("reg")
        .args(["query", WIN_RUN_KEY, "/v", WIN_VALUE_NAME])
        .creation_flags(0x0800_0000)
        .output()
        .is_ok_and(|o| o.status.success())
}

#[cfg(target_os = "macos")]
fn launch_agent_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("HOME env var missing")?;
    Ok(PathBuf::from(home)
        .join("Library")
        .join("LaunchAgents")
        .join("com.khanhnguyen9872.zeroquota.plist"))
}

#[cfg(target_os = "macos")]
pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    let path = launch_agent_path()?;
    if enabled {
        let exe = current_exe_str()?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.khanhnguyen9872.zeroquota</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>--minimized</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#
        );
        std::fs::write(&path, plist).map_err(|e| e.to_string())?;
    } else if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn is_auto_start_enabled() -> bool {
    launch_agent_path().is_ok_and(|p| p.is_file())
}

#[cfg(target_os = "linux")]
fn desktop_entry_path() -> Result<PathBuf, String> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .ok_or("cannot determine XDG_CONFIG_HOME or HOME")?;
    Ok(base.join("autostart").join("zeroquota.desktop"))
}

#[cfg(target_os = "linux")]
pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    let path = desktop_entry_path()?;
    if enabled {
        let exe = current_exe_str()?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let entry = format!(
            "[Desktop Entry]\nType=Application\nName=ZeroQuota\nExec=\"{exe}\" --minimized\nX-GNOME-Autostart-enabled=true\nTerminal=false\n"
        );
        std::fs::write(&path, entry).map_err(|e| e.to_string())?;
    } else if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn is_auto_start_enabled() -> bool {
    desktop_entry_path().is_ok_and(|p| p.is_file())
}
