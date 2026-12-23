import type { QuotaDetails, StorageQuota } from "./types";

export interface ReconciledQuotaBar {
  totalBytes: number;
  usedBytes: number;
  stale: boolean;
  segments: Array<{
    code: number;
    name: string;
    bytes: number;
    label: string;
    colorHex: string;
  }>;
}

/**
 * Reconciles cached Google One `quotaDetails` service segments against live `quota` RPC totals
 * so the colored storage bar never lags behind the `X / Y GB` label after scans or reclaims,
 * never renders zero-byte services, and never blames Drive/Family drift on Google Photos.
 */
export function resolveQuotaBar(
  quota: StorageQuota,
  quotaDetails: QuotaDetails | null
): ReconciledQuotaBar {
  const totalBytes = quota.totalAvailable || quotaDetails?.totalBytes || 0;
  const liveUsed = Math.max(0, quota.totalUsed || 0);
  if (!quotaDetails || quotaDetails.totalBytes <= 0 || quotaDetails.services.length === 0) {
    return {
      totalBytes,
      usedBytes: liveUsed > 0 ? liveUsed : Math.max(0, quotaDetails?.usedBytes || 0),
      stale: false,
      segments: [],
    };
  }
  const threshold = Math.max(10 * 1024 * 1024, liveUsed * 0.01);
  const stale = liveUsed > 0 && Math.abs(liveUsed - quotaDetails.usedBytes) > threshold;
  if (!stale) {
    const clean = quotaDetails.services
      .filter((s) => s.bytes > 0)
      .map((s) => ({
        code: s.code,
        name: s.name,
        bytes: s.bytes,
        label: formatBytes(s.bytes),
        colorHex: s.colorHex,
      }));
    return {
      totalBytes,
      usedBytes: quotaDetails.usedBytes > 0 ? quotaDetails.usedBytes : liveUsed,
      stale: false,
      segments: clean,
    };
  }

  const photosBytes = Math.max(0, quota.usedByGphotos || 0);
  const existingPhotos = quotaDetails.services.find((s) => s.code === 3);
  const nonPhotos = quotaDetails.services
    .filter((s) => s.code !== 3 && s.bytes > 0)
    .map((s) => ({ ...s, bytes: Math.max(0, s.bytes) }));

  const targetNonPhotos = Math.max(0, liveUsed - photosBytes);
  const nonPhotosSum = nonPhotos.reduce((acc, s) => acc + s.bytes, 0);

  let reconciledNonPhotos = nonPhotos;
  if (nonPhotosSum > 0 && targetNonPhotos >= 0) {
    const scale = targetNonPhotos / nonPhotosSum;
    reconciledNonPhotos = nonPhotos
      .map((s) => ({ ...s, bytes: Math.max(0, Math.round(s.bytes * scale)) }))
      .filter((s) => s.bytes > 0);
  } else if (nonPhotosSum === 0 && targetNonPhotos > 0) {
    reconciledNonPhotos = [];
  }

  const raw: Array<{
    code: number;
    name: string;
    bytes: number;
    colorHex: string;
  }> = [...reconciledNonPhotos];

  if (photosBytes > 0) {
    raw.push({
      code: 3,
      name: existingPhotos?.name || "Google Photos",
      bytes: photosBytes,
      colorHex: existingPhotos?.colorHex || "#FBBC04",
    });
  }

  // Keep original service ordering (Drive, Gmail, Photos, Family, ...)
  const order = new Map<number, number>();
  quotaDetails.services.forEach((s, i) => order.set(s.code, i));
  raw.sort((a, b) => (order.get(a.code) ?? 999) - (order.get(b.code) ?? 999));

  return {
    totalBytes,
    usedBytes: liveUsed,
    stale: true,
    segments: raw
      .filter((s) => s.bytes > 0)
      .map((s) => ({
        code: s.code,
        name: s.name,
        bytes: s.bytes,
        label: formatBytes(s.bytes),
        colorHex: s.colorHex,
      })),
  };
}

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
