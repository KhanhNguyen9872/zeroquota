export interface TimezoneOption {
  iana: string;
  offsetHours: number;
  label: string;
}

function formatGmtOffset(hours: number): string {
  if (hours === 0) return "GMT+0";
  return hours > 0 ? `GMT+${hours}` : `GMT${hours}`;
}

export const TIMEZONE_OPTIONS: TimezoneOption[] = [
  { iana: "Pacific/Honolulu", offsetHours: -10, label: "Pacific/Honolulu (GMT-10)" },
  { iana: "America/Anchorage", offsetHours: -9, label: "America/Anchorage (GMT-9)" },
  { iana: "America/Los_Angeles", offsetHours: -8, label: "America/Los_Angeles (GMT-8)" },
  { iana: "America/Denver", offsetHours: -7, label: "America/Denver (GMT-7)" },
  { iana: "America/Chicago", offsetHours: -6, label: "America/Chicago (GMT-6)" },
  { iana: "America/New_York", offsetHours: -5, label: "America/New_York (GMT-5)" },
  { iana: "America/Toronto", offsetHours: -5, label: "America/Toronto (GMT-5)" },
  { iana: "America/Halifax", offsetHours: -4, label: "America/Halifax (GMT-4)" },
  { iana: "America/Sao_Paulo", offsetHours: -3, label: "America/Sao_Paulo (GMT-3)" },
  { iana: "UTC", offsetHours: 0, label: "UTC (GMT+0)" },
  { iana: "Europe/London", offsetHours: 0, label: "Europe/London (GMT+0)" },
  { iana: "Europe/Paris", offsetHours: 1, label: "Europe/Paris (GMT+1)" },
  { iana: "Europe/Berlin", offsetHours: 1, label: "Europe/Berlin (GMT+1)" },
  { iana: "Europe/Athens", offsetHours: 2, label: "Europe/Athens (GMT+2)" },
  { iana: "Europe/Moscow", offsetHours: 3, label: "Europe/Moscow (GMT+3)" },
  { iana: "Asia/Dubai", offsetHours: 4, label: "Asia/Dubai (GMT+4)" },
  { iana: "Asia/Karachi", offsetHours: 5, label: "Asia/Karachi (GMT+5)" },
  { iana: "Asia/Kolkata", offsetHours: 5, label: "Asia/Kolkata (GMT+5)" },
  { iana: "Asia/Dhaka", offsetHours: 6, label: "Asia/Dhaka (GMT+6)" },
  { iana: "Asia/Ho_Chi_Minh", offsetHours: 7, label: "Asia/Ho_Chi_Minh (GMT+7)" },
  { iana: "Asia/Bangkok", offsetHours: 7, label: "Asia/Bangkok (GMT+7)" },
  { iana: "Asia/Jakarta", offsetHours: 7, label: "Asia/Jakarta (GMT+7)" },
  { iana: "Asia/Singapore", offsetHours: 8, label: "Asia/Singapore (GMT+8)" },
  { iana: "Asia/Shanghai", offsetHours: 8, label: "Asia/Shanghai (GMT+8)" },
  { iana: "Asia/Hong_Kong", offsetHours: 8, label: "Asia/Hong_Kong (GMT+8)" },
  { iana: "Asia/Taipei", offsetHours: 8, label: "Asia/Taipei (GMT+8)" },
  { iana: "Asia/Tokyo", offsetHours: 9, label: "Asia/Tokyo (GMT+9)" },
  { iana: "Asia/Seoul", offsetHours: 9, label: "Asia/Seoul (GMT+9)" },
  { iana: "Australia/Sydney", offsetHours: 10, label: "Australia/Sydney (GMT+10)" },
  { iana: "Pacific/Auckland", offsetHours: 12, label: "Pacific/Auckland (GMT+12)" },
];

export function detectOsTimezone(): TimezoneOption {
  let iana = "";
  let offsetHours = 0;
  try {
    iana = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    offsetHours = Math.round(-new Date().getTimezoneOffset() / 60);
  } catch {
    offsetHours = 7;
  }
  const exact = TIMEZONE_OPTIONS.find((z) => z.iana === iana);
  if (exact) return exact;
  if (iana) {
    return {
      iana,
      offsetHours,
      label: `${iana} (${formatGmtOffset(offsetHours)})`,
    };
  }
  const byOff = TIMEZONE_OPTIONS.find((z) => z.offsetHours === offsetHours);
  return (
    byOff || {
      iana: `Etc/GMT${offsetHours <= 0 ? `+${Math.abs(offsetHours)}` : `-${offsetHours}`}`,
      offsetHours,
      label: `System (${formatGmtOffset(offsetHours)})`,
    }
  );
}

/**
 * Returns the full timezone list with the user's current OS timezone guaranteed present
 * and resolves the currently selected IANA option from saved settings.
 */
export function resolveTimezoneOptions(
  savedName?: string,
  savedOffsetHours?: number
): { options: TimezoneOption[]; selectedIana: string; osTz: TimezoneOption } {
  const osTz = detectOsTimezone();
  const options = [...TIMEZONE_OPTIONS];
  if (!options.some((o) => o.iana === osTz.iana)) {
    options.unshift(osTz);
  }

  const trimmed = (savedName || "").trim();
  if (trimmed) {
    const match = options.find((o) => o.iana === trimmed);
    if (match) return { options, selectedIana: match.iana, osTz };
    const off = typeof savedOffsetHours === "number" ? savedOffsetHours : osTz.offsetHours;
    const custom: TimezoneOption = {
      iana: trimmed,
      offsetHours: off,
      label: `${trimmed} (${formatGmtOffset(off)})`,
    };
    options.unshift(custom);
    return { options, selectedIana: custom.iana, osTz };
  }

  // No saved IANA name yet -> match OS timezone if offset agrees, else match first zone with that offset
  if (savedOffsetHours == null || savedOffsetHours === osTz.offsetHours) {
    return { options, selectedIana: osTz.iana, osTz };
  }
  const byOffset = options.find((o) => o.offsetHours === savedOffsetHours);
  if (byOffset) return { options, selectedIana: byOffset.iana, osTz };

  const fallback: TimezoneOption = {
    iana: `UTC${savedOffsetHours >= 0 ? "+" : ""}${savedOffsetHours}`,
    offsetHours: savedOffsetHours,
    label: `UTC (${formatGmtOffset(savedOffsetHours)})`,
  };
  options.unshift(fallback);
  return { options, selectedIana: fallback.iana, osTz };
}
