//! Fetches and parses detailed Google One storage quota breakdown (Drive, Gmail, Photos, Family),
//! active subscription plan info, pricing, and expiration/renewal timestamp from
//! `https://one.google.com/storage`.

use reqwest::header::USER_AGENT;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceQuotaItem {
    pub code: i64,
    pub name: String,
    pub bytes: i64,
    pub label: String,
    pub percent: f64,
    pub color_hex: String,
    pub manage_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyMemberQuota {
    pub name: String,
    pub email: String,
    pub bytes: i64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleOnePlan {
    pub plan_name: String,
    pub sku_id: String,
    pub tier_label: String,
    pub price_label: Option<String>,
    pub expires_at_sec: Option<i64>,
    pub benefits: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDetails {
    pub account_email: String,
    pub owner_name: Option<String>,
    pub total_bytes: i64,
    pub total_label: String,
    pub used_bytes: i64,
    pub used_label: String,
    pub remaining_bytes: i64,
    pub remaining_label: String,
    pub services: Vec<ServiceQuotaItem>,
    pub family_members: Vec<FamilyMemberQuota>,
    pub plan: Option<GoogleOnePlan>,
    pub source: String,
    pub fetched_at_ms: i64,
}

fn parse_i64(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Some(Value::String(s)) => s.replace([',', ' '], "").parse::<i64>().ok(),
        _ => None,
    }
}

fn parse_f64(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.parse::<f64>().ok(),
        _ => None,
    }
}

fn parse_str(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str()).map(|s| s.to_string())
}

fn idx(v: &Value, i: usize) -> Option<&Value> {
    v.as_array().and_then(|a| a.get(i))
}

fn format_bytes_human(bytes: i64) -> String {
    if bytes <= 0 {
        return "0 B".to_string();
    }
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut val = bytes as f64;
    let mut i = 0;
    while val >= 1024.0 && i < units.len() - 1 {
        val /= 1024.0;
        i += 1;
    }
    if i == 0 || val >= 10.0 {
        format!("{val:.1} {}", units[i])
    } else {
        format!("{val:.2} {}", units[i])
    }
}

fn rgb_to_hex(rgb: Option<&Value>, code: i64) -> String {
    if let Some(arr) = rgb.and_then(|v| v.as_array()) {
        if arr.len() >= 3 {
            let chan = |c: Option<&Value>, default: f64| -> u8 {
                let f = c.and_then(|x| x.as_f64()).unwrap_or(default);
                (f.clamp(0.0, 1.0) * 255.0).round() as u8
            };
            let r = chan(arr.first(), 0.0);
            let g = chan(arr.get(1), 0.62);
            let b = chan(arr.get(2), 0.73);
            return format!("#{r:02X}{g:02X}{b:02X}");
        }
    }
    match code {
        2 => "#4285F4".to_string(), // Drive
        4 => "#EA4335".to_string(), // Gmail
        3 => "#FBBC04".to_string(), // Photos
        5 => "#009EBB".to_string(), // Family
        _ => "#10B981".to_string(),
    }
}

/// Bracket-aware extraction of all `AF_initDataCallback({key: 'ds:...', ... data: [...]})` JSON arrays.
fn extract_af_callbacks(html: &str) -> BTreeMap<String, Value> {
    let mut map = BTreeMap::new();
    let marker = "AF_initDataCallback({";
    let mut search_from = 0usize;
    while let Some(rel) = html[search_from..].find(marker) {
        let start = search_from + rel + marker.len();
        search_from = start;

        let slice = &html[start..];
        let key_start = match slice.find("key:") {
            Some(i) => i + 4,
            None => continue,
        };
        let after_key = slice[key_start..].trim_start();
        let quote = match after_key.chars().next() {
            Some(q @ ('\'' | '"')) => q,
            _ => continue,
        };
        let key_body = &after_key[1..];
        let key_end = match key_body.find(quote) {
            Some(i) => i,
            None => continue,
        };
        let key = key_body[..key_end].to_string();

        let data_idx = match slice.find("data:") {
            Some(i) => i + 5,
            None => continue,
        };
        let data_slice = slice[data_idx..].trim_start();
        if !data_slice.starts_with('[') {
            continue;
        }

        // Scan matching brackets while respecting JSON strings and escapes
        let bytes = data_slice.as_bytes();
        let mut depth = 0i32;
        let mut in_str = false;
        let mut escaped = false;
        let mut end_pos = None;
        for (idx_b, &b) in bytes.iter().enumerate() {
            if in_str {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    in_str = false;
                }
            } else {
                match b {
                    b'"' => in_str = true,
                    b'[' => depth += 1,
                    b']' => {
                        depth -= 1;
                        if depth == 0 {
                            end_pos = Some(idx_b + 1);
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
        if let Some(end) = end_pos {
            if let Ok(val) = serde_json::from_str::<Value>(&data_slice[..end]) {
                map.insert(key, val);
            }
        }
    }
    map
}

fn find_sku_expiry(val: &Value, sku_id: &str) -> Option<i64> {
    match val {
        Value::Array(arr) => {
            // Pattern seen live: [[orderId, skuId, token], [unixSec, nanos]]
            if arr.len() >= 2 {
                let first_str = serde_json::to_string(&arr[0]).unwrap_or_default();
                if first_str.contains(sku_id) {
                    if let Some(ts_arr) = arr[1].as_array() {
                        if let Some(sec) = parse_i64(ts_arr.first()) {
                            if (1_700_000_000..=2_500_000_000).contains(&sec) {
                                return Some(sec);
                            }
                        }
                    }
                }
            }
            for child in arr {
                if let Some(found) = find_sku_expiry(child, sku_id) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn find_sku_offer(val: &Value, sku_id: &str) -> Option<(String, Option<String>, Vec<String>)> {
    match val {
        Value::Array(arr) => {
            // Live offer entry pattern: [[bytes, tier], periodType, [micros, priceStr, cur], [..., skuId, pkg, skuDetailsJson, ...], tierLabel, priceLabel, [benefits...]]
            if arr.len() >= 7 {
                if let Some(meta) = arr.get(3).and_then(|v| v.as_array()) {
                    if meta.get(1).and_then(|v| v.as_str()) == Some(sku_id) {
                        let details_json = meta.get(3).and_then(|v| v.as_str()).unwrap_or("");
                        let name = serde_json::from_str::<Value>(details_json)
                            .ok()
                            .and_then(|d| parse_str(d.get("name")))
                            .unwrap_or_else(|| "Google One".to_string());
                        let price_label = parse_str(arr.get(5));
                        let benefits = arr
                            .get(6)
                            .and_then(|v| v.as_array())
                            .map(|list| {
                                list.iter()
                                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                    .collect()
                            })
                            .unwrap_or_default();
                        return Some((name, price_label, benefits));
                    }
                }
            }
            for child in arr {
                if let Some(found) = find_sku_offer(child, sku_id) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

/// Parses detailed quota & Google One subscription data from `https://one.google.com/storage` HTML.
pub fn parse_google_one_storage_html(email: &str, html: &str) -> Option<QuotaDetails> {
    let callbacks = extract_af_callbacks(html);
    let ds1 = callbacks.get("ds:1")?;

    let total_bytes = idx(ds1, 0).and_then(|a| parse_i64(idx(a, 0))).unwrap_or(0);
    if total_bytes <= 0 {
        return None;
    }
    let total_label = idx(ds1, 0)
        .and_then(|a| parse_str(idx(a, 1)))
        .unwrap_or_else(|| format_bytes_human(total_bytes));

    let owner_name = idx(ds1, 1).and_then(|a| parse_str(idx(a, 0)));

    let mut services = Vec::new();
    if let Some(svc_arr) = idx(ds1, 2).and_then(|v| v.as_array()) {
        for s in svc_arr {
            let code = parse_i64(idx(s, 0)).unwrap_or(0);
            let bytes = idx(s, 1).and_then(|b| parse_i64(idx(b, 0))).unwrap_or(0);
            let label = idx(s, 1)
                .and_then(|b| parse_str(idx(b, 1)))
                .unwrap_or_else(|| format_bytes_human(bytes));
            let name = parse_str(idx(s, 2)).unwrap_or_else(|| format!("Service {code}"));
            let color_hex = rgb_to_hex(idx(s, 4), code);
            let percent = parse_f64(idx(s, 5)).unwrap_or_else(|| {
                if total_bytes > 0 {
                    (bytes as f64 / total_bytes as f64) * 100.0
                } else {
                    0.0
                }
            });
            let manage_url = idx(s, 7).and_then(|u| parse_str(idx(u, 2)));
            services.push(ServiceQuotaItem {
                code,
                name,
                bytes,
                label,
                percent,
                color_hex,
                manage_url,
            });
        }
    }

    let mut family_members = Vec::new();
    if let Some(fam_arr) = idx(ds1, 3).and_then(|v| v.as_array()) {
        for m in fam_arr {
            let name = parse_str(idx(m, 0)).unwrap_or_default();
            let bytes = idx(m, 2).and_then(|b| parse_i64(idx(b, 0))).unwrap_or(0);
            let label = idx(m, 2)
                .and_then(|b| parse_str(idx(b, 1)))
                .unwrap_or_else(|| format_bytes_human(bytes));
            let mem_email = parse_str(idx(m, 7)).unwrap_or_default();
            if !name.is_empty() || !mem_email.is_empty() {
                family_members.push(FamilyMemberQuota {
                    name,
                    email: mem_email,
                    bytes,
                    label,
                });
            }
        }
    }

    let used_bytes = idx(ds1, 4).and_then(|a| parse_i64(idx(a, 0))).unwrap_or_else(|| {
        services.iter().map(|s| s.bytes).sum()
    });
    let used_label = idx(ds1, 4)
        .and_then(|a| parse_str(idx(a, 1)))
        .unwrap_or_else(|| format_bytes_human(used_bytes));

    let remaining_bytes = idx(ds1, 13)
        .and_then(|a| parse_i64(idx(a, 0)))
        .unwrap_or_else(|| (total_bytes - used_bytes).max(0));
    let remaining_label = idx(ds1, 13)
        .and_then(|a| parse_str(idx(a, 1)))
        .unwrap_or_else(|| format_bytes_human(remaining_bytes));

    // Active Google One SKU from ds:0
    let mut plan: Option<GoogleOnePlan> = None;
    if let Some(ds0) = callbacks.get("ds:0") {
        let active_entry = idx(ds0, 0).and_then(|a| idx(a, 0));
        if let Some(sku_id) = active_entry.and_then(|e| parse_str(idx(e, 0))) {
            let tier_label = active_entry
                .and_then(|e| parse_str(idx(e, 8)))
                .unwrap_or_else(|| total_label.clone());
            let mut plan_name = format!("Google One ({tier_label})");
            let mut price_label = None;
            let mut benefits = Vec::new();
            let mut expires_at_sec = None;

            for v in callbacks.values() {
                if expires_at_sec.is_none() {
                    expires_at_sec = find_sku_expiry(v, &sku_id);
                }
                if price_label.is_none() {
                    if let Some((n, p, b)) = find_sku_offer(v, &sku_id) {
                        plan_name = n;
                        price_label = p;
                        benefits = b;
                    }
                }
            }

            plan = Some(GoogleOnePlan {
                plan_name,
                sku_id,
                tier_label,
                price_label,
                expires_at_sec,
                benefits,
            });
        }
    }

    Some(QuotaDetails {
        account_email: email.to_string(),
        owner_name,
        total_bytes,
        total_label,
        used_bytes,
        used_label,
        remaining_bytes,
        remaining_label,
        services,
        family_members,
        plan,
        source: "google_one".to_string(),
        fetched_at_ms: chrono::Utc::now().timestamp_millis(),
    })
}

pub async fn fetch_google_one_quota_details(
    http: &reqwest::Client,
    email: &str,
) -> Result<QuotaDetails, String> {
    let resp = http
        .get("https://one.google.com/storage")
        .header(USER_AGENT, CHROME_UA)
        .send()
        .await
        .map_err(|e| format!("failed fetching Google One storage: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Google One returned HTTP {}", resp.status()));
    }
    let html = resp.text().await.map_err(|e| e.to_string())?;
    parse_google_one_storage_html(email, &html)
        .ok_or_else(|| "Could not parse Google One storage breakdown (session may be expired)".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_google_one_storage_html() {
        let html = r#"
<script>AF_initDataCallback({key: 'ds:0', hash: '1', data:[[["g1.2tb.ai.3months_eft",null,null,null,null,"GEN_AI_2_TB","VN",null,"5 TB"]],[[["g1.2tb.ai.3months_eft"]]],1], sideChannel: {}});</script>
<script>AF_initDataCallback({key: 'ds:1', hash: '2', data:[["5497558138880","5 TB"],["Operator",null],[[2,["24243175674","22,57 GB"],"Google Drive","desc",[0.2588,0.5215,0.9568],"0.44",0.004,[null,null,"https://drive.google.com/drive/quota"]],[4,["2405436543","2,24 GB"],"Gmail","desc",[0.9176,0.2627,0.2078],"0.04",0.0004,[null,null,"https://mail.google.com"]],[3,["0","0 GB"],"Google Photos","desc",[0.9843,0.7372,0.0156],"0",null,[null,null,"https://photos.google.com"]]],[["Alice",null,["4393617479","4,09 GB"],1,null,[1795536863,0],123,"alice@gmail.com"]],["31042229696","28,91 GB"],null,null,null,null,null,null,null,null,["5466515909184","4,97 TB"]], sideChannel: {}});</script>
<script>AF_initDataCallback({key: 'ds:4', hash: '3', data:[[["5497558138880","5 TB"],2,["489000000000","489.000 ₫","VND"],["20000000","g1.2tb.ai.3months_eft","com.google.android.apps.subscriptions.red","{\"name\":\"Google AI Pro (5 TB)\"}"],"5 TB","489.000 ₫ / tháng",["5 TB shared","Family sharing"]],[["bifdlliimdphkbkclladpika","g1.2tb.ai.3months_eft","tok"],[1865692990,220000000]]], sideChannel: {}});</script>
"#;
        let parsed = parse_google_one_storage_html("op@gmail.com", html).unwrap();
        assert_eq!(parsed.owner_name.as_deref(), Some("Operator"));
        assert_eq!(parsed.total_bytes, 5_497_558_138_880);
        assert_eq!(parsed.services.len(), 3);
        assert_eq!(parsed.services[0].name, "Google Drive");
        assert_eq!(parsed.services[1].name, "Gmail");
        assert_eq!(parsed.family_members.len(), 1);
        assert_eq!(parsed.family_members[0].email, "alice@gmail.com");
        let plan = parsed.plan.unwrap();
        assert_eq!(plan.plan_name, "Google AI Pro (5 TB)");
        assert_eq!(plan.price_label.as_deref(), Some("489.000 ₫ / tháng"));
        assert_eq!(plan.expires_at_sec, Some(1_865_692_990));
        assert_eq!(plan.benefits.len(), 2);
    }
}
