//! Native adapter contract for a user-initiated, isolated first-party login.
use crate::{network::Network, PluginError, Result};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use url::Url;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginConditions {
    pub url_prefix: Option<String>,
    #[serde(default)]
    pub cookie_names: Vec<String>,
    /// Opt-in native user confirmation, never a substitute for URL/Cookie checks.
    #[serde(default)]
    pub manual: bool,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub url: String,
    pub title: Option<String>,
    pub done_when: LoginConditions,
    #[serde(default = "default_timeout")]
    pub timeout_sec: u64,
}
fn default_timeout() -> u64 {
    300
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginCompletion {
    pub final_url: String,
    /// First-party session granted to the application. Only the network layer consumes it.
    pub cookies: Vec<Value>,
}

/// Register only after platform capability checks. Implementations close their window on
/// cancellation (including timeout) and never expose the application bridge to web content.
/// The adapter observes a main-frame navigation or a change in cookie state after opening.
pub trait WebLoginProvider: Send + Sync {
    /// Advertise only when the adapter enforces a native completion gesture.
    fn supports_manual_completion(&self) -> bool { false }
    fn open(
        &self,
        plugin_id: String,
        request: std::sync::Arc<LoginRequest>,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, Result<LoginCompletion>>;
}

impl LoginRequest {
    pub(crate) fn parse(v: Value, net: &Network) -> Result<Self> {
        let request: Self =
            serde_json::from_value(v).map_err(|_| PluginError::invalid("网页登录参数无效"))?;
        let start = net.target(&request.url)?;
        if start.scheme() != "https"
            || !(1..=600).contains(&request.timeout_sec)
            || request
                .title
                .as_ref()
                .is_some_and(|s| s.chars().count() > 60)
            || request
                .done_when
                .cookie_names
                .iter()
                .any(|s| s.is_empty() || s.chars().any(|c| c.is_control() || ";= ".contains(c)))
            || (request.done_when.url_prefix.is_none() && request.done_when.cookie_names.is_empty())
        {
            return Err(PluginError::invalid(
                "网页登录需要有效的 HTTPS 地址、完成条件和超时",
            ));
        }
        if let Some(raw) = &request.done_when.url_prefix {
            if net.target(raw)?.origin() != start.origin() {
                return Err(PluginError::invalid("完成地址须与起始页同源"));
            }
        }
        Ok(request)
    }
    pub fn matches_page(&self, page: &Url) -> bool {
        let start = Url::parse(&self.url).expect("validated login URL");
        if page.origin() != start.origin() {
            return false;
        }
        self.done_when.url_prefix.as_ref().is_none_or(|prefix| {
            let prefix = Url::parse(prefix).expect("validated completion URL");
            let path = prefix.path();
            page.path() == path
                || page
                    .path()
                    .strip_prefix(path)
                    .is_some_and(|tail| path.ends_with('/') || tail.starts_with('/'))
        })
    }

    pub fn matches_cookies(&self, cookies: &[Value]) -> bool {
        self.done_when
            .cookie_names
            .iter()
            .all(|name| cookies.iter().any(|c| c["name"].as_str() == Some(name)))
    }

    pub(crate) fn commit(&self, result: LoginCompletion, net: &Network) -> Result<String> {
        let url = net.target(&result.final_url)?;
        if !self.matches_page(&url) || !self.matches_cookies(&result.cookies) {
            return Err(PluginError::new("AUTH_INVALID", "站点尚未满足登录完成条件"));
        }
        net.replace_web_login(&self.url, &result.final_url, result.cookies)?;
        Ok(result.final_url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(manual: Option<Value>) -> Value {
        let mut value = json!({
            "url": "https://accounts.example.invalid/login",
            "doneWhen": {
                "urlPrefix": "https://accounts.example.invalid/account",
                "cookieNames": ["session"]
            }
        });
        if let Some(manual) = manual {
            value["doneWhen"]["manual"] = manual;
        }
        value
    }

    #[test]
    fn old_requests_keep_automatic_completion_and_timeout() {
        for manual in [None, Some(json!(false))] {
            let parsed: LoginRequest = serde_json::from_value(request(manual)).unwrap();
            assert!(!parsed.done_when.manual);
            assert_eq!(parsed.timeout_sec, 300);
        }
    }

    #[test]
    fn manual_completion_still_requires_original_page_and_cookies() {
        let parsed: LoginRequest = serde_json::from_value(request(Some(json!(true)))).unwrap();
        assert!(parsed.done_when.manual);
        assert!(parsed.matches_page(&Url::parse("https://accounts.example.invalid/account/me").unwrap()));
        for url in ["https://accounts.example.invalid/accounting", "https://other.example.invalid/account", "http://accounts.example.invalid/account"] {
            assert!(!parsed.matches_page(&Url::parse(url).unwrap()));
        }
        assert!(!parsed.matches_cookies(&[]));
        assert!(parsed.matches_cookies(&[json!({"name": "session"})]));
    }

    #[test]
    fn manual_completion_rejects_non_boolean_values() {
        for manual in [json!(null), json!(1), json!("true"), json!({})] {
            assert!(serde_json::from_value::<LoginRequest>(request(Some(manual))).is_err());
        }
    }
}
