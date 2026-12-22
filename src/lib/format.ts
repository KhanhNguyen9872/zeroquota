export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatSpeedLimit(kbps: number): string {
  if (!kbps || kbps <= 0) return "";
  if (kbps >= 1024) {
    const mb = kbps / 1024;
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1).replace(/\.0$/, "")} MB/s`;
  }
  return `${Math.round(kbps)} KB/s`;
}

export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatDate(ms: number, lang: "en" | "vi" = "en"): string {
  if (!ms || ms <= 0) return lang === "vi" ? "Không rõ ngày" : "Unknown date";
  return new Date(ms).toLocaleString(lang === "vi" ? "vi-VN" : "en-GB", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDayHeading(ms: number, lang: "en" | "vi" = "en"): string {
  if (!ms || ms <= 0) return lang === "vi" ? "Không rõ ngày" : "Unknown Date";
  const d = new Date(ms);
  const now = new Date();
  const startOf = (dt: Date) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diffDays === 0) return lang === "vi" ? "Hôm nay" : "Today";
  if (diffDays === 1) return lang === "vi" ? "Hôm qua" : "Yesterday";
  return d.toLocaleDateString(lang === "vi" ? "vi-VN" : "en-GB", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function sizedThumbUrl(base: string, width = 360, height = 360): string {
  if (!base) return "";
  if (base.includes("=")) return base;
  return `${base}=w${width}-h${height}-c-no`;
}
