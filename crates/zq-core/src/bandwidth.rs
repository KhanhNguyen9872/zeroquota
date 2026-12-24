use base64::Engine;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
}

/// Global shared async token-bucket rate limiter.
/// `bytes_per_sec == 0` means no limit (zero-lock fast path).
pub struct BandwidthLimiter {
    bytes_per_sec: AtomicU64,
    total_bytes: AtomicU64,
    bucket: Mutex<TokenBucket>,
}

impl Default for BandwidthLimiter {
    fn default() -> Self {
        Self::new(0)
    }
}

impl BandwidthLimiter {
    pub fn new(limit_kbps: u64) -> Self {
        let bps = limit_kbps.saturating_mul(1024);
        Self {
            bytes_per_sec: AtomicU64::new(bps),
            total_bytes: AtomicU64::new(0),
            bucket: Mutex::new(TokenBucket {
                tokens: 0.0,
                last_refill: Instant::now(),
            }),
        }
    }

    /// Records transferred bytes for live network speed telemetry without throttling.
    #[inline]
    pub fn record(&self, bytes: usize) {
        if bytes > 0 {
            self.total_bytes.fetch_add(bytes as u64, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn total_bytes(&self) -> u64 {
        self.total_bytes.load(Ordering::Relaxed)
    }

    pub fn set_limit_kbps(&self, limit_kbps: u64) {
        let bps = limit_kbps.saturating_mul(1024);
        self.bytes_per_sec.store(bps, Ordering::Relaxed);
    }

    pub fn limit_kbps(&self) -> u64 {
        self.bytes_per_sec.load(Ordering::Relaxed) / 1024
    }

    pub fn is_limited(&self) -> bool {
        self.bytes_per_sec.load(Ordering::Relaxed) > 0
    }

    /// Waits if necessary so aggregate throughput across all callers stays within `bytes_per_sec`.
    pub async fn consume(&self, mut remaining: usize) {
        if remaining == 0 {
            return;
        }
        if self.bytes_per_sec.load(Ordering::Relaxed) == 0 {
            self.total_bytes
                .fetch_add(remaining as u64, Ordering::Relaxed);
            return;
        }
        while remaining > 0 {
            let rate = self.bytes_per_sec.load(Ordering::Relaxed);
            if rate == 0 {
                self.total_bytes
                    .fetch_add(remaining as u64, Ordering::Relaxed);
                return;
            }
            // Slice large chunks so live setting changes (e.g. removing the cap) take effect within ~250ms.
            let slice_cap = ((rate / 4).max(16 * 1024) as usize).min(remaining);
            remaining -= slice_cap;
            self.total_bytes
                .fetch_add(slice_cap as u64, Ordering::Relaxed);

            let wait = {
                let mut b = self.bucket.lock().await;
                let now = Instant::now();
                let elapsed = now.saturating_duration_since(b.last_refill).as_secs_f64();
                b.last_refill = now;

                let rate_f = rate as f64;
                let max_burst = (rate_f * 0.25).max(32.0 * 1024.0);
                b.tokens = (b.tokens + elapsed * rate_f).min(max_burst);
                b.tokens -= slice_cap as f64;

                if b.tokens < 0.0 {
                    Some(Duration::from_secs_f64((-b.tokens) / rate_f))
                } else {
                    None
                }
            };

            if let Some(d) = wait {
                if !d.is_zero() {
                    tokio::time::sleep(d).await;
                }
            }
        }
    }
}

/// Manages global download & upload bandwidth limiters plus an embedded loopback HTTP CONNECT
/// proxy used to throttle `gotohp-cli` sidecar upload connections transparently.
pub struct BandwidthManager {
    pub download: Arc<BandwidthLimiter>,
    pub upload: Arc<BandwidthLimiter>,
    upstream_proxy: Arc<RwLock<Option<String>>>,
    proxy_addr: Mutex<Option<SocketAddr>>,
}

impl Default for BandwidthManager {
    fn default() -> Self {
        Self::new(0, 0, None)
    }
}

impl BandwidthManager {
    pub fn new(download_kbps: u64, upload_kbps: u64, upstream_proxy: Option<String>) -> Self {
        let cleaned = upstream_proxy
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            download: Arc::new(BandwidthLimiter::new(download_kbps)),
            upload: Arc::new(BandwidthLimiter::new(upload_kbps)),
            upstream_proxy: Arc::new(RwLock::new(cleaned)),
            proxy_addr: Mutex::new(None),
        }
    }

    pub fn apply_settings(&self, download_kbps: u64, upload_kbps: u64, proxy_url: &str) {
        self.download.set_limit_kbps(download_kbps);
        self.upload.set_limit_kbps(upload_kbps);
        let cleaned = (!proxy_url.trim().is_empty()).then(|| proxy_url.trim().to_string());
        if let Ok(mut guard) = self.upstream_proxy.write() {
            *guard = cleaned;
        }
    }

    /// Returns the `--proxy` URL `gotohp-cli` should use for uploads.
    /// Always routes through the embedded loopback `127.0.0.1` HTTP proxy (unless an unsupported
    /// `socks*` or `https://` upstream proxy is configured) so live upload and download bytes are
    /// metered in real time even when `upload_limit_kbps == 0`.
    pub async fn effective_upload_proxy(&self, configured_proxy: Option<&str>) -> Option<String> {
        self.effective_upload_proxy_tracked(configured_proxy).await.0
    }

    /// Same as [`effective_upload_proxy`], also returning whether traffic is routed through the
    /// local loopback proxy (so callers never double-count post-exit bytes).
    pub async fn effective_upload_proxy_tracked(
        &self,
        configured_proxy: Option<&str>,
    ) -> (Option<String>, bool) {
        let cfg = configured_proxy
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        // Always keep upstream proxy synced so clearing it in Settings takes effect immediately.
        if let Ok(mut guard) = self.upstream_proxy.write() {
            *guard = cfg.clone();
        }
        // Only chain over plain HTTP proxies; bypass local CONNECT proxy for SOCKS/HTTPS upstream proxies.
        if let Some(ref p) = cfg {
            let low = p.to_ascii_lowercase();
            if low.starts_with("socks") || low.starts_with("https://") {
                return (cfg, false);
            }
        }
        match self.ensure_upload_proxy().await {
            Ok(addr) => (Some(format!("http://{addr}")), true),
            Err(e) => {
                tracing::warn!("failed starting local upload proxy: {e}");
                (cfg, false)
            }
        }
    }

    async fn ensure_upload_proxy(&self) -> Result<SocketAddr, std::io::Error> {
        let mut guard = self.proxy_addr.lock().await;
        if let Some(addr) = *guard {
            return Ok(addr);
        }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let upload_limiter = self.upload.clone();
        let download_limiter = self.download.clone();
        let upstream_proxy = self.upstream_proxy.clone();

        tokio::spawn(async move {
            loop {
                let Ok((socket, _peer)) = listener.accept().await else {
                    break;
                };
                let up_lim = upload_limiter.clone();
                let dl_lim = download_limiter.clone();
                let up = upstream_proxy.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle_proxy_conn(socket, up_lim, dl_lim, up).await {
                        tracing::debug!("upload proxy conn closed: {e}");
                    }
                });
            }
        });

        *guard = Some(addr);
        Ok(addr)
    }
}

async fn relay_proxy_streams(
    client_stream: TcpStream,
    upstream: TcpStream,
    upload_limiter: Arc<BandwidthLimiter>,
    download_limiter: Arc<BandwidthLimiter>,
) {
    let (mut c_read, mut c_write) = client_stream.into_split();
    let (mut u_read, mut u_write) = upstream.into_split();

    let c_to_u = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = c_read.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            upload_limiter.consume(n).await;
            u_write.write_all(&buf[..n]).await?;
        }
        let _ = u_write.shutdown().await;
        Ok::<(), std::io::Error>(())
    };

    let u_to_c = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = u_read.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            download_limiter.record(n);
            c_write.write_all(&buf[..n]).await?;
        }
        let _ = c_write.shutdown().await;
        Ok::<(), std::io::Error>(())
    };

    let _ = tokio::join!(c_to_u, u_to_c);
}

async fn handle_proxy_conn(
    client: TcpStream,
    upload_limiter: Arc<BandwidthLimiter>,
    download_limiter: Arc<BandwidthLimiter>,
    upstream_proxy: Arc<RwLock<Option<String>>>,
) -> Result<(), std::io::Error> {
    let _ = client.set_nodelay(true);
    let mut reader = BufReader::new(client);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).await?;
    if n == 0 {
        return Ok(());
    }

    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 3 {
        let mut s = reader.into_inner();
        let _ = s.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1];

    // Drain client proxy headers until empty line
    let mut raw_headers = Vec::new();
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await?;
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        raw_headers.push(line);
    }

    let upstream_cfg = upstream_proxy.read().ok().and_then(|g| g.clone());

    if method.eq_ignore_ascii_case("CONNECT") {
        let mut upstream = match connect_target(target, upstream_cfg.as_deref()).await {
            Ok(s) => s,
            Err(e) => {
                let mut s = reader.into_inner();
                let _ = s.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                return Err(e);
            }
        };
        let _ = upstream.set_nodelay(true);

        // Reply 200 Connection Established to client, preserving any already-buffered TLS bytes
        let buffered = reader.buffer().to_vec();
        let mut client_stream = reader.into_inner();
        client_stream
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        if !buffered.is_empty() {
            upload_limiter.consume(buffered.len()).await;
            upstream.write_all(&buffered).await?;
        }

        relay_proxy_streams(client_stream, upstream, upload_limiter, download_limiter).await;
        return Ok(());
    }

    // Fallback for plain HTTP proxy requests (e.g. `POST http://host/path HTTP/1.1`)
    let parsed = url::Url::parse(target).map_err(|e| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("invalid proxy url: {e}"))
    })?;
    let host = parsed.host_str().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing host in proxy url")
    })?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    let target_addr = format!("{host}:{port}");
    let mut upstream = connect_target(&target_addr, upstream_cfg.as_deref()).await?;
    let _ = upstream.set_nodelay(true);

    let mut path_and_query = parsed.path().to_string();
    if let Some(q) = parsed.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }
    let mut forward_req = format!("{method} {path_and_query} {}\r\n", parts[2]);
    for h in &raw_headers {
        if !h.to_ascii_lowercase().starts_with("proxy-") {
            forward_req.push_str(h);
        }
    }
    forward_req.push_str("\r\n");
    upload_limiter.consume(forward_req.len()).await;
    upstream.write_all(forward_req.as_bytes()).await?;

    let buffered = reader.buffer().to_vec();
    let client_stream = reader.into_inner();
    if !buffered.is_empty() {
        upload_limiter.consume(buffered.len()).await;
        upstream.write_all(&buffered).await?;
    }

    relay_proxy_streams(client_stream, upstream, upload_limiter, download_limiter).await;
    Ok(())
}

async fn connect_target(
    target_addr: &str,
    upstream_proxy: Option<&str>,
) -> Result<TcpStream, std::io::Error> {
    let Some(proxy_str) = upstream_proxy.map(str::trim).filter(|s| !s.is_empty()) else {
        return TcpStream::connect(target_addr).await;
    };
    let parsed = url::Url::parse(proxy_str).map_err(|e| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("invalid upstream proxy URL: {e}"),
        )
    })?;
    let p_host = parsed.host_str().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing upstream proxy host")
    })?;
    let p_port = parsed.port_or_known_default().unwrap_or(8080);
    let mut stream = TcpStream::connect(format!("{p_host}:{p_port}")).await?;

    let mut req = format!("CONNECT {target_addr} HTTP/1.1\r\nHost: {target_addr}\r\n");
    if !parsed.username().is_empty() || parsed.password().is_some() {
        let user = crate::urlencoding_decode(parsed.username());
        let pass = parsed
            .password()
            .map(crate::urlencoding_decode)
            .unwrap_or_default();
        let cred = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"));
        req.push_str(&format!("Proxy-Authorization: Basic {cred}\r\n"));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await?;
    if !status_line.contains(" 200") {
        return Err(std::io::Error::other(format!(
            "upstream proxy CONNECT rejected: {}",
            status_line.trim()
        )));
    }
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }
    Ok(reader.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_bandwidth_limiter_zero_is_instant() {
        let lim = BandwidthLimiter::new(0);
        let t0 = Instant::now();
        lim.consume(50 * 1024 * 1024).await;
        assert!(t0.elapsed() < Duration::from_millis(50));
    }

    #[tokio::test]
    async fn test_bandwidth_limiter_caps_aggregate_throughput() {
        // 256 KB/s cap; consuming 128 KB total across 2 concurrent tasks should take ~250ms-550ms
        // (minus initial 0.25s burst = 64 KB -> remaining 64 KB takes ~250ms).
        let lim = Arc::new(BandwidthLimiter::new(256));
        let t0 = Instant::now();
        let l1 = lim.clone();
        let l2 = lim.clone();
        let h1 = tokio::spawn(async move {
            for _ in 0..4 {
                l1.consume(16 * 1024).await;
            }
        });
        let h2 = tokio::spawn(async move {
            for _ in 0..4 {
                l2.consume(16 * 1024).await;
            }
        });
        let _ = tokio::join!(h1, h2);
        let elapsed = t0.elapsed();
        assert!(
            elapsed >= Duration::from_millis(180),
            "expected throttled duration >= 180ms, got {:?}",
            elapsed
        );
    }

    #[tokio::test]
    async fn test_upload_throttle_proxy_connect_roundtrip() {
        // Spin up a dummy echo server as target
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo_listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = echo_listener.accept().await {
                let mut buf = vec![0u8; 4096];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if s.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            }
        });

        let mgr = BandwidthManager::new(0, 512, None);
        let proxy_url = mgr.effective_upload_proxy(None).await.unwrap();
        let proxy_addr = proxy_url.strip_prefix("http://").unwrap();

        let mut client = TcpStream::connect(proxy_addr).await.unwrap();
        let connect_req = format!("CONNECT {echo_addr} HTTP/1.1\r\nHost: {echo_addr}\r\n\r\n");
        client.write_all(connect_req.as_bytes()).await.unwrap();

        let mut reader = BufReader::new(client);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.contains("200"), "unexpected proxy status: {line}");
        let mut blank = String::new();
        reader.read_line(&mut blank).await.unwrap();

        let mut stream = reader.into_inner();
        let payload = b"hello-zeroquota-throttled-upload";
        stream.write_all(payload).await.unwrap();
        let mut echoed = vec![0u8; payload.len()];
        stream.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, payload);
    }

    #[tokio::test]
    async fn test_uncapped_upload_proxy_meters_live_tx_and_rx() {
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo_listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = echo_listener.accept().await {
                let mut buf = vec![0u8; 64 * 1024];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if s.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            }
        });

        let mgr = BandwidthManager::new(0, 0, Some("http://stale-proxy:8080".into()));
        let (proxy_url, used_local) = mgr.effective_upload_proxy_tracked(None).await;
        assert!(used_local, "expected uncapped mode to meter via local proxy");
        assert!(mgr.upstream_proxy.read().unwrap().is_none(), "expected stale proxy cleared");

        let (socks_url, socks_local) = mgr
            .effective_upload_proxy_tracked(Some("socks5://127.0.0.1:1080"))
            .await;
        assert!(!socks_local);
        assert_eq!(socks_url.as_deref(), Some("socks5://127.0.0.1:1080"));
        let _ = mgr.effective_upload_proxy_tracked(None).await;

        let (https_url, https_local) = mgr
            .effective_upload_proxy_tracked(Some("https://proxy.example:8443"))
            .await;
        assert!(!https_local);
        assert_eq!(https_url.as_deref(), Some("https://proxy.example:8443"));
        let _ = mgr.effective_upload_proxy_tracked(None).await;

        let proxy_addr = proxy_url.unwrap().strip_prefix("http://").unwrap().to_string();
        let mut client = TcpStream::connect(&proxy_addr).await.unwrap();
        let connect_req = format!("CONNECT {echo_addr} HTTP/1.1\r\nHost: {echo_addr}\r\n\r\n");
        client.write_all(connect_req.as_bytes()).await.unwrap();

        let mut reader = BufReader::new(client);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.contains("200"), "unexpected proxy status: {line}");
        let mut blank = String::new();
        reader.read_line(&mut blank).await.unwrap();

        let mut stream = reader.into_inner();
        let payload = vec![0x42u8; 512 * 1024];
        stream.write_all(&payload).await.unwrap();
        let mut echoed = vec![0u8; payload.len()];
        stream.read_exact(&mut echoed).await.unwrap();
        assert_eq!(echoed.len(), payload.len());
        // Connection is still open; live counters must already reflect full transfer.
        assert!(
            mgr.upload.total_bytes() >= payload.len() as u64,
            "expected live tx >= {}, got {}",
            payload.len(),
            mgr.upload.total_bytes()
        );
        assert!(
            mgr.download.total_bytes() >= payload.len() as u64,
            "expected live rx >= {}, got {}",
            payload.len(),
            mgr.download.total_bytes()
        );
    }
}
