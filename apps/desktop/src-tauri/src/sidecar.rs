use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_DAEMON_HOST: &str = "127.0.0.1";
pub const DEFAULT_DAEMON_PORT: u16 = 18789;

static FALLBACK_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarConfig {
    pub daemon_host: String,
    pub daemon_port: u16,
    pub socket_path: String,
    pub boot_token: String,
}

impl Default for SidecarConfig {
    fn default() -> Self {
        Self {
            daemon_host: DEFAULT_DAEMON_HOST.to_string(),
            daemon_port: DEFAULT_DAEMON_PORT,
            socket_path: String::new(),
            boot_token: generate_boot_token(),
        }
    }
}

impl SidecarConfig {
    pub fn http_url(&self) -> String {
        format!("http://{}:{}", self.daemon_host, self.daemon_port)
    }

    pub fn ws_url(&self) -> String {
        format!("ws://{}:{}", self.daemon_host, self.daemon_port)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkIntent {
    Install {
        kind: String,
        id: String,
        source: Option<String>,
        scope: Option<String>,
    },
    OAuthCallback {
        code: String,
        state: String,
    },
}

fn fill_random_bytes(buf: &mut [u8; 32]) {
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
            if file.read_exact(buf).is_ok() {
                return;
            }
        }
    }

    // Fallback PRNG seeded from monotonic-ish wall clock, pid, and atomic counter.
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9e37_79b9_7f4a_7c15);
    let pid = std::process::id() as u64;
    let seq = FALLBACK_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut state = nanos ^ (pid << 32) ^ seq.wrapping_mul(0xbf58_476d_1ce4_e5b9);

    for chunk in buf.chunks_exact_mut(8) {
        state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        chunk.copy_from_slice(&z.to_le_bytes());
    }
}

/// Generates a 64-character lowercase hexadecimal boot token from 32 random bytes.
pub fn generate_boot_token() -> String {
    let mut bytes = [0u8; 32];
    fill_random_bytes(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Probes whether a TCP daemon is accepting connections on `host:port`.
pub fn probe_daemon_tcp(host: &str, port: u16, timeout_ms: u64) -> bool {
    let timeout = Duration::from_millis(timeout_ms.max(1));
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    for addr in addrs {
        if TcpStream::connect_timeout(&addr, timeout).is_ok() {
            return true;
        }
    }
    false
}

fn contains_unsafe_chars(s: &str) -> bool {
    s.chars().any(|c| c.is_control()) || s.contains("..")
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err("incomplete percent-encoding sequence".to_string());
                }
                let hi = hex_val(bytes[i + 1])
                    .ok_or_else(|| "invalid hex digit in percent-encoding".to_string())?;
                let lo = hex_val(bytes[i + 2])
                    .ok_or_else(|| "invalid hex digit in percent-encoding".to_string())?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| "invalid UTF-8 in percent-encoded component".to_string())
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && !id.contains("..")
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '_' | '.' | '/' | '-'))
}

fn get_param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .rev()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

/// Parses and validates a `harness://` deep-link URI.
pub fn parse_deep_link(uri: &str) -> Result<DeepLinkIntent, String> {
    if contains_unsafe_chars(uri) {
        return Err("deep link contains disallowed control characters or path traversal".to_string());
    }
    let rest = uri
        .strip_prefix("harness://")
        .ok_or_else(|| "deep link must use the harness:// scheme".to_string())?;

    let without_fragment = rest.split('#').next().unwrap_or(rest);
    let (raw_route, raw_query) = match without_fragment.split_once('?') {
        Some((r, q)) => (r, q),
        None => (without_fragment, ""),
    };
    let route = raw_route.trim_end_matches('/');

    let mut params = Vec::new();
    for pair in raw_query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let key = percent_decode(raw_k)?;
        let val = percent_decode(raw_v)?;
        if contains_unsafe_chars(&key) || contains_unsafe_chars(&val) {
            return Err(
                "decoded query parameter contains control characters or path traversal".to_string(),
            );
        }
        params.push((key, val));
    }

    match route {
        "install" => {
            let kind = get_param(&params, "kind")
                .or_else(|| get_param(&params, "type"))
                .ok_or_else(|| "missing required 'kind' parameter".to_string())?;
            if !matches!(
                kind,
                "plugin" | "agent" | "skill" | "mcp" | "bundle" | "marketplace"
            ) {
                return Err(format!("invalid install kind '{kind}'"));
            }

            let id = get_param(&params, "id")
                .ok_or_else(|| "missing required 'id' parameter".to_string())?;
            if !is_valid_id(id) {
                return Err(format!("invalid install id '{id}'"));
            }

            let source = match get_param(&params, "source") {
                Some("") | None => None,
                Some(s) => Some(s.to_string()),
            };

            let scope = match get_param(&params, "scope") {
                None => None,
                Some(s) if matches!(s, "user" | "project" | "local") => Some(s.to_string()),
                Some(s) => return Err(format!("invalid install scope '{s}'")),
            };

            Ok(DeepLinkIntent::Install {
                kind: kind.to_string(),
                id: id.to_string(),
                source,
                scope,
            })
        }
        "oauth/callback" => {
            let code = get_param(&params, "code")
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "missing required 'code' parameter".to_string())?;
            let state = get_param(&params, "state")
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "missing required 'state' parameter".to_string())?;

            Ok(DeepLinkIntent::OAuthCallback {
                code: code.to_string(),
                state: state.to_string(),
            })
        }
        other => Err(format!("unsupported deep link route '{other}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn generate_boot_token_is_64_lowercase_hex_and_unique() {
        let t1 = generate_boot_token();
        let t2 = generate_boot_token();
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert!(t1.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert!(t2.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_ne!(t1, t2);
    }

    #[test]
    fn probe_daemon_tcp_detects_active_and_closed_ports() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();

        assert!(probe_daemon_tcp("127.0.0.1", port, 500));

        drop(listener);
        assert!(!probe_daemon_tcp("127.0.0.1", port, 200));
    }

    #[test]
    fn parse_deep_link_parses_valid_install_intents() {
        let intent = parse_deep_link(
            "harness://install?kind=plugin&id=formatter%40acme&source=https%3A%2F%2Fexample.com%2Freg.json&scope=project",
        )
        .expect("valid plugin install");

        assert_eq!(
            intent,
            DeepLinkIntent::Install {
                kind: "plugin".to_string(),
                id: "formatter@acme".to_string(),
                source: Some("https://example.com/reg.json".to_string()),
                scope: Some("project".to_string()),
            }
        );

        for kind in ["plugin", "agent", "skill", "mcp", "bundle", "marketplace"] {
            let uri = format!("harness://install?kind={kind}&id=my_item-1.0/sub");
            let parsed = parse_deep_link(&uri).expect("valid kind");
            assert_eq!(
                parsed,
                DeepLinkIntent::Install {
                    kind: kind.to_string(),
                    id: "my_item-1.0/sub".to_string(),
                    source: None,
                    scope: None,
                }
            );
        }

        let aliased = parse_deep_link(
            "harness://install?type=plugin&id=formatter%40acme&scope=user",
        )
        .expect("type= alias should match kind=");
        assert_eq!(
            aliased,
            DeepLinkIntent::Install {
                kind: "plugin".to_string(),
                id: "formatter@acme".to_string(),
                source: None,
                scope: Some("user".to_string()),
            }
        );

        for scope in ["user", "project", "local"] {
            let uri = format!("harness://install?kind=skill&id=lint&scope={scope}");
            let parsed = parse_deep_link(&uri).expect("valid scope");
            assert_eq!(
                parsed,
                DeepLinkIntent::Install {
                    kind: "skill".to_string(),
                    id: "lint".to_string(),
                    source: None,
                    scope: Some(scope.to_string()),
                }
            );
        }
    }

    #[test]
    fn parse_deep_link_parses_oauth_callback_with_percent_and_plus_decoding() {
        let intent = parse_deep_link(
            "harness://oauth/callback?code=code%2F123%2B456%3D&state=session+state+ok",
        )
        .expect("valid oauth callback");

        assert_eq!(
            intent,
            DeepLinkIntent::OAuthCallback {
                code: "code/123+456=".to_string(),
                state: "session state ok".to_string(),
            }
        );
    }

    #[test]
    fn parse_deep_link_rejects_non_harness_scheme() {
        assert!(parse_deep_link("https://install?kind=plugin&id=foo").is_err());
        assert!(parse_deep_link("http://oauth/callback?code=a&state=b").is_err());
        assert!(parse_deep_link("").is_err());
    }

    #[test]
    fn parse_deep_link_rejects_invalid_kind_scope_and_missing_fields() {
        assert!(parse_deep_link("harness://install?kind=invalid&id=foo").is_err());
        assert!(parse_deep_link("harness://install?id=foo").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=bad%20id!").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=foo&scope=global").is_err());
        assert!(parse_deep_link("harness://oauth/callback?code=abc").is_err());
        assert!(parse_deep_link("harness://oauth/callback?state=xyz").is_err());
        assert!(parse_deep_link("harness://oauth/callback?code=&state=xyz").is_err());
        assert!(parse_deep_link("harness://oauth/callback?code=abc&state=").is_err());
        assert!(parse_deep_link("harness://unknown?kind=plugin&id=foo").is_err());
    }

    #[test]
    fn parse_deep_link_rejects_path_traversal_and_control_chars() {
        assert!(parse_deep_link("harness://install?kind=plugin&id=../secret").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=foo&source=%2e%2e/bar").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=foo\r\n").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=foo\0bar").is_err());
        assert!(parse_deep_link("harness://install?kind=plugin&id=foo%00bar").is_err());
        assert!(parse_deep_link("harness://oauth/callback?code=a%0Ab&state=xyz").is_err());
    }
}
