//! Isolated, user-operated first-party login. Never reuse the Tauri WebView/configuration.
//! Only plain Rust data and an opaque ID cross the main-thread boundary.
use hghub_hpp::{network_policy::parse_target, web_login::LoginRequest};
use serde_json::Value;

fn same_origin(start: &str, page: &str) -> bool {
    match (parse_target(start), parse_target(page)) {
        (Ok(start), Ok(page)) => start.scheme() == "https" && start.origin() == page.origin(),
        _ => false,
    }
}

// The first-party restriction applies to the page itself. Embedded frames (e.g. a
// site's human-verification widget) load like in any browser so the user can
// complete them; they never change the page or cookie origin that is accepted.
fn allowed_navigation(start: &str, url: &str, main_frame: bool) -> bool {
    if main_frame { return same_origin(start, url); }
    matches!(url, "about:blank" | "about:srcdoc")
        || parse_target(url).is_ok_and(|url| url.scheme() == "https")
}

fn valid_request(request: &LoginRequest) -> bool {
    same_origin(&request.url, &request.url)
        && (1..=600).contains(&request.timeout_sec)
        && (request.done_when.url_prefix.is_some() || !request.done_when.cookie_names.is_empty())
        && request.done_when.url_prefix.as_ref().is_none_or(|p| same_origin(&request.url, p))
}

// RFC 6265 scope matching, before cookies leave the private WebKit store. Keep
// hostOnly separate: NSHTTPCookie's raw leading dot denotes a domain cookie.
fn cookie_matches(page: &str, cookie: &Value, now: u64) -> bool {
    let Ok(page) = parse_target(page) else { return false };
    let (Some(domain), Some(path), Some(host_only), Some(secure)) = (
        cookie["domain"].as_str(), cookie["path"].as_str(),
        cookie["hostOnly"].as_bool(), cookie["secure"].as_bool(),
    ) else { return false };
    let host = page.host_str().unwrap_or("");
    !domain.is_empty() && path.starts_with('/')
        && (host == domain || !host_only && host.ends_with(&format!(".{domain}")))
        && (page.path() == path || page.path().starts_with(path)
            && (path.ends_with('/') || page.path().as_bytes().get(path.len()) == Some(&b'/')))
        && (!secure || page.scheme() == "https")
        && cookie["expiresAt"].as_u64().is_none_or(|expiry| expiry > now)
}

fn can_complete(request: &LoginRequest, finishes: u64, page: &str, cookies: &[Value]) -> bool {
    // The initial guest page often creates CLIPSHARE. It is NOT proof of login.
    // Automatic mode requires a subsequent finished main-frame navigation.
    // Manual mode may use the first stable page; the caller enforces epoch confirmation.
    (finishes > 1 || request.done_when.manual && finishes > 0) && same_origin(&request.url, page)
        && parse_target(page).is_ok_and(|page| request.matches_page(&page))
        && request.matches_cookies(cookies)
}

#[cfg(target_os = "ios")]
pub use native::IosLogin;

#[cfg(target_os = "ios")]
mod native {
    use super::*;
    use block2::{Block, RcBlock};
    use futures_util::future::BoxFuture;
    use hghub_hpp::{web_login::{LoginCompletion, WebLoginProvider}, PluginError, Result};
    use objc2::{class, msg_send, sel, Encode, Encoding, MainThreadMarker,
        rc::{autoreleasepool, Retained}, runtime::{AnyClass, AnyObject, ClassBuilder, Sel}};
    use std::{cell::RefCell, ffi::c_void, sync::{Arc, OnceLock, atomic::{AtomicU64, Ordering}},
        time::{Duration, SystemTime, UNIX_EPOCH}};
    use tauri::Manager;
    use tokio::sync::oneshot;
    use tokio_util::sync::CancellationToken;

    pub struct IosLogin(tauri::AppHandle);
    static NEXT: AtomicU64 = AtomicU64::new(1);
    thread_local! { static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) }; }

    struct Session {
        id: u64,
        request: Arc<LoginRequest>,
        cancel: CancellationToken,
        view: Retained<AnyObject>,
        sheet: Retained<AnyObject>,
        delegate: Retained<AnyObject>,
        epoch: u64,
        finishes: u64,
        page_ready: bool,
        reading: Option<u64>,
        confirmed_epoch: Option<u64>,
        confirm_next_navigation: bool,
        result: Option<Result<LoginCompletion>>,
    }
    fn error() -> PluginError { PluginError::internal("iOS 网页登录窗口不可用") }

    async fn on_main<T: Send + 'static>(
        app: &tauri::AppHandle,
        action: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (send, receive) = oneshot::channel();
        app.run_on_main_thread(move || {
            let result = autoreleasepool(|_| {
                if MainThreadMarker::new().is_none() { return Err(error()); }
                action()
            });
            let _ = send.send(result);
        }).map_err(|_| error())?;
        receive.await.map_err(|_| error())?
    }

    impl IosLogin {
        pub async fn detect(app: &tauri::AppHandle) -> Option<Self> {
            let supported = on_main(app, || unsafe {
                let Some(store) = AnyClass::get(c"WKWebsiteDataStore") else { return Ok(false) };
                let Some(cookies) = AnyClass::get(c"WKHTTPCookieStore") else { return Ok(false) };
                let private: bool = msg_send![store, respondsToSelector: sel!(nonPersistentDataStore)];
                let jar: bool = msg_send![store, instancesRespondToSelector: sel!(httpCookieStore)];
                let read: bool = msg_send![cookies, instancesRespondToSelector: sel!(getAllCookies:)];
                let modal: bool = msg_send![class!(UIViewController), instancesRespondToSelector: sel!(setModalInPresentation:)];
                Ok(private && jar && read && modal && AnyClass::get(c"WKWebView").is_some()
                    && delegate_class().is_ok())
            }).await.unwrap_or(false);
            supported.then(|| Self(app.clone()))
        }
    }
    impl WebLoginProvider for IosLogin {
        fn supports_manual_completion(&self) -> bool { true }
        fn open(&self, _: String, request: Arc<LoginRequest>, cancel: CancellationToken)
            -> BoxFuture<'static, Result<LoginCompletion>> {
            let app = self.0.clone();
            Box::pin(async move {
                if !valid_request(&request) { return Err(PluginError::invalid("网页登录需要同源 HTTPS 地址和完成条件")); }
                let id = NEXT.fetch_add(1, Ordering::Relaxed);
                let (mut send, receive) = oneshot::channel();
                // Independent owner: the host may DROP open() on timeout/cancellation.
                // A dropped receiver, host cancellation or our own deadline all dismiss
                // only this ID's sheet. A queued begin also checks the lifetime token.
                tokio::spawn(async move {
                    let lifetime = cancel.child_token();
                    let result = tokio::select! { biased;
                        _ = lifetime.cancelled() => Err(PluginError::cancelled()),
                        _ = send.closed() => Err(PluginError::cancelled()),
                        _ = tokio::time::sleep(Duration::from_secs(request.timeout_sec)) => Err(PluginError::timeout()),
                        result = async {
                            begin(&app, id, request, lifetime.clone()).await?;
                            loop {
                                if let Some(result) = on_main(&app, move || unsafe { poll(id) }).await? { break result; }
                                tokio::time::sleep(Duration::from_millis(300)).await;
                            }
                        } => result,
                    };
                    lifetime.cancel();
                    let closed = on_main(&app, move || { unsafe { dismiss(id); } Ok(()) }).await;
                    let _ = send.send(closed.and(result));
                });
                receive.await.map_err(|_| error())?
            })
        }
    }

    async fn begin(app: &tauri::AppHandle, id: u64, request: Arc<LoginRequest>, cancel: CancellationToken) -> Result<()> {
        let owner = app.clone();
        let (send, receive) = oneshot::channel();
        on_main(app, move || {
            let window = owner.get_webview_window("main").ok_or_else(error)?;
            window.with_webview(move |webview| {
                let result = autoreleasepool(|_| {
                    if MainThreadMarker::new().is_none() { return Err(error()); }
                    if cancel.is_cancelled() { return Err(PluginError::cancelled()); }
                    unsafe { present(webview.inner().cast(), id, request, cancel) }
                });
                let _ = send.send(result);
            }).map_err(|_| error())
        }).await?;
        receive.await.map_err(|_| error())?
    }

    unsafe fn ns_string(text: &str) -> Result<Retained<AnyObject>> {
        let raw: *mut AnyObject = msg_send![class!(NSString), alloc];
        if raw.is_null() { return Err(error()); }
        let raw: *mut AnyObject = msg_send![raw, initWithBytes: text.as_ptr().cast::<c_void>(),
            length: text.len(), encoding: 4usize];
        Retained::from_raw(raw).ok_or_else(error)
    }
    unsafe fn text(value: *mut AnyObject) -> Result<String> {
        if value.is_null() { return Err(error()); }
        let count: usize = msg_send![value, lengthOfBytesUsingEncoding: 4usize];
        if count > 65536 { return Err(error()); }
        if count == 0 { return Ok(String::new()); }
        let bytes: *const std::ffi::c_char = msg_send![value, UTF8String];
        if bytes.is_null() { return Err(error()); }
        String::from_utf8(std::slice::from_raw_parts(bytes.cast::<u8>(), count).to_vec()).map_err(|_| error())
    }
    unsafe fn page_url(view: &AnyObject) -> Result<String> {
        let url: *mut AnyObject = msg_send![view, URL];
        if url.is_null() { return Err(error()); }
        text(msg_send![url, absoluteString])
    }
    unsafe fn load(view: &AnyObject, url: &str) -> Result<()> {
        let text = ns_string(url)?;
        let url: Option<Retained<AnyObject>> = msg_send![class!(NSURL), URLWithString: &*text];
        let url = url.ok_or_else(error)?;
        let req: Option<Retained<AnyObject>> = msg_send![class!(NSURLRequest), requestWithURL: &*url];
        let req = req.ok_or_else(error)?;
        let navigation: *mut AnyObject = msg_send![view, loadRequest: &*req];
        if navigation.is_null() { return Err(error()); }
        Ok(())
    }

    #[cfg(target_pointer_width = "64")]
    type CGFloat = f64;
    #[cfg(target_pointer_width = "32")]
    type CGFloat = f32;
    #[repr(C)]
    struct CGPoint { x: CGFloat, y: CGFloat }
    #[repr(C)]
    struct CGSize { width: CGFloat, height: CGFloat }
    #[repr(C)]
    struct CGRect { origin: CGPoint, size: CGSize }
    unsafe impl Encode for CGPoint {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[CGFloat::ENCODING, CGFloat::ENCODING]);
    }
    unsafe impl Encode for CGSize {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[CGFloat::ENCODING, CGFloat::ENCODING]);
    }
    unsafe impl Encode for CGRect {
        const ENCODING: Encoding = Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
    }

    unsafe fn presenter(wk: *mut AnyObject) -> Result<*mut AnyObject> {
        if wk.is_null() { return Err(error()); }
        let app: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
        let state: isize = msg_send![app, applicationState];
        if state != 0 { return Err(error()); }
        // Resolve the actual Tauri WebView's scene, never a global keyWindow.
        let window: *mut AnyObject = msg_send![wk, window];
        if window.is_null() { return Err(error()); }
        let hidden: bool = msg_send![window, isHidden];
        let scene: *mut AnyObject = msg_send![window, windowScene];
        if hidden || scene.is_null() { return Err(error()); }
        let active: isize = msg_send![scene, activationState];
        if active != 0 { return Err(error()); }
        let mut controller: *mut AnyObject = msg_send![window, rootViewController];
        for _ in 0..32 {
            if controller.is_null() { return Err(error()); }
            let presented: *mut AnyObject = msg_send![controller, presentedViewController];
            let transition: *mut AnyObject = msg_send![controller, transitionCoordinator];
            let presenting: bool = msg_send![controller, isBeingPresented];
            let dismissing: bool = msg_send![controller, isBeingDismissed];
            // Do not cover an unrelated sheet, and never dismiss it on failure.
            if !presented.is_null() || !transition.is_null() || presenting || dismissing {
                return Err(PluginError::new("RATE_LIMITED", "请先关闭当前原生弹窗"));
            }
            let navigation: bool = msg_send![controller, isKindOfClass: class!(UINavigationController)];
            let tabs: bool = msg_send![controller, isKindOfClass: class!(UITabBarController)];
            let child: *mut AnyObject = if navigation { msg_send![controller, visibleViewController] }
                else if tabs { msg_send![controller, selectedViewController] }
                else { return Ok(controller) };
            controller = child;
        }
        Err(error())
    }

    unsafe fn present(wk: *mut AnyObject, id: u64, request: Arc<LoginRequest>, cancel: CancellationToken) -> Result<()> {
        if SESSION.with(|cell| cell.borrow().is_some()) {
            return Err(PluginError::new("RATE_LIMITED", "请先关闭当前网页登录窗口"));
        }
        let presenter = presenter(wk)?;
        let config: Retained<AnyObject> = msg_send![class!(WKWebViewConfiguration), new];
        let store: Retained<AnyObject> = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
        let _: () = msg_send![&*config, setWebsiteDataStore: &*store];
        // A fresh content controller has NO Tauri/application message handlers,
        // initialization scripts or injected credentials. Site JS/CAPTCHA run normally.
        let content: Retained<AnyObject> = msg_send![class!(WKUserContentController), new];
        let _: () = msg_send![&*config, setUserContentController: &*content];
        let raw: *mut AnyObject = msg_send![class!(WKWebView), alloc];
        if raw.is_null() { return Err(error()); }
        let zero = CGRect { origin: CGPoint { x: 0., y: 0. }, size: CGSize { width: 0., height: 0. } };
        let view: *mut AnyObject = msg_send![raw, initWithFrame: zero, configuration: &*config];
        let view = Retained::from_raw(view).ok_or_else(error)?;
        let delegate: Retained<AnyObject> = msg_send![delegate_class()?, new];
        let _: () = msg_send![&*view, setNavigationDelegate: &*delegate];
        let _: () = msg_send![&*view, setAllowsLinkPreview: false];
        let root: Retained<AnyObject> = msg_send![class!(UIViewController), new];
        let _: () = msg_send![&*root, setView: &*view];
        // Native chrome, not site-controlled HTML. Ignore the untrusted request title.
        let origin = parse_target(&request.url).map_err(|_| error())?.origin().ascii_serialization();
        let title = ns_string(&origin)?;
        let _: () = msg_send![&*root, setTitle: &*title];
        let item: *mut AnyObject = msg_send![&*root, navigationItem];
        let close_title = ns_string("关闭")?;
        let allocated: *mut AnyObject = msg_send![class!(UIBarButtonItem), alloc];
        if allocated.is_null() { return Err(error()); }
        let close: *mut AnyObject = msg_send![allocated, initWithTitle: &*close_title,
            style: 0isize, target: &*delegate, action: sel!(closeLogin:)];
        let close = Retained::from_raw(close).ok_or_else(error)?;
        let _: () = msg_send![item, setRightBarButtonItem: &*close];
        if request.done_when.manual {
            let prompt = ns_string("独立临时窗口，请重新登录并完成站点验证，再点“完成”确认会话")?;
            let _: () = msg_send![item, setPrompt: &*prompt];
        }
        if request.done_when.manual || request.done_when.url_prefix.is_some() {
            let done_title = ns_string("完成")?;
            let allocated: *mut AnyObject = msg_send![class!(UIBarButtonItem), alloc];
            if allocated.is_null() { return Err(error()); }
            let done: *mut AnyObject = msg_send![allocated, initWithTitle: &*done_title,
                style: 0isize, target: &*delegate, action: sel!(finishLogin:)];
            let done = Retained::from_raw(done).ok_or_else(error)?;
            let _: () = msg_send![item, setLeftBarButtonItem: &*done];
        }
        let allocated: *mut AnyObject = msg_send![class!(UINavigationController), alloc];
        if allocated.is_null() { return Err(error()); }
        let sheet: *mut AnyObject = msg_send![allocated, initWithRootViewController: &*root];
        let sheet = Retained::from_raw(sheet).ok_or_else(error)?;
        // Form sheet, not popover: safe on iPad without sourceView/sourceRect.
        let _: () = msg_send![&*sheet, setModalPresentationStyle: 2isize];
        // A visible close action is the sole interactive dismissal path.
        let _: () = msg_send![&*sheet, setModalInPresentation: true];
        let start = request.url.clone();
        SESSION.with(|cell| *cell.borrow_mut() = Some(Session {
            id, request, cancel, view: view.clone(), sheet: sheet.clone(), delegate,
            epoch: 0, finishes: 0, page_ready: false, reading: None,
            confirmed_epoch: None, confirm_next_navigation: false, result: None,
        }));
        let completion = RcBlock::new(|| {});
        let _: () = msg_send![presenter, presentViewController: &*sheet, animated: false, completion: &*completion];
        let attached: *mut AnyObject = msg_send![&*sheet, presentingViewController];
        if attached.is_null() { dismiss(id); return Err(error()); }
        if let Err(e) = load(&view, &start) { dismiss(id); return Err(e); }
        Ok(())
    }

    unsafe fn dismiss(id: u64) {
        let session = SESSION.with(|cell| {
            let mut state = cell.borrow_mut();
            if state.as_ref().is_some_and(|s| s.id == id) { state.take() } else { None }
        });
        if let Some(session) = session {
            // Remove state before messaging UIKit/WebKit: callbacks may be reentrant.
            let _: () = msg_send![&*session.view, setNavigationDelegate: std::ptr::null_mut::<AnyObject>()];
            let _: () = msg_send![&*session.view, stopLoading];
            let owner: *mut AnyObject = msg_send![&*session.sheet, presentingViewController];
            if !owner.is_null() {
                let presented: *mut AnyObject = msg_send![owner, presentedViewController];
                if std::ptr::eq(presented, &*session.sheet) {
                    // Dismiss our exact sheet AND its own child picker, never an
                    // unrelated modal that may have replaced it on this presenter.
                    let completion = RcBlock::new(|| {});
                    let _: () = msg_send![owner, dismissViewControllerAnimated: false, completion: &*completion];
                }
            }
            // All retained objects, including the private data store, die on main.
        }
    }

    // No Objective-C sends in these state mutations. Old delegate/block callbacks
    // cannot affect a replacement session, even if WebKit delivers them late.
    fn mutate<R>(this: &AnyObject, action: impl FnOnce(&mut Session) -> R) -> Option<R> {
        if MainThreadMarker::new().is_none() { return None; }
        SESSION.with(|cell| {
            let mut state = cell.try_borrow_mut().ok()?;
            let s = state.as_mut()?;
            if !std::ptr::eq(&*s.delegate, this) { return None; }
            Some(action(s))
        })
    }
    unsafe extern "C-unwind" fn close(this: &AnyObject, _: Sel, _: *mut AnyObject) {
        if let Some(cancel) = mutate(this, |s| s.cancel.clone()) { cancel.cancel(); }
    }
    unsafe fn completion_prompt(sheet: &AnyObject, message: &str) {
        let controller: *mut AnyObject = msg_send![sheet, topViewController];
        if controller.is_null() { return; }
        let item: *mut AnyObject = msg_send![controller, navigationItem];
        if item.is_null() { return; }
        if let Ok(prompt) = ns_string(message) {
            let _: () = msg_send![item, setPrompt: &*prompt];
        }
    }
    unsafe extern "C-unwind" fn finish(this: &AnyObject, _: Sel, _: *mut AnyObject) {
        let Some((view, sheet, request, ready, cancelled)) = mutate(this, |s|
            (s.view.clone(), s.sheet.clone(), s.request.clone(), s.finishes > 0,
             s.cancel.is_cancelled())) else { return };
        if cancelled || !ready { return; }
        if request.done_when.manual {
            let loading: bool = msg_send![&*view, isLoading];
            if loading || !mutate(this, |s| s.page_ready).unwrap_or(false) { return; }
            let Ok(page) = page_url(&view) else { return };
            if !same_origin(&request.url, &page) { return; }
            if let Some(url) = request.done_when.url_prefix.as_deref() {
                if !same_origin(&request.url, url) { return; }
                // This native gesture authorizes exactly the next navigation epoch.
                // Refresh the configured index only AFTER the user finishes site steps.
                mutate(this, |s| { s.confirm_next_navigation = true; s.confirmed_epoch = None; s.result = None; });
                completion_prompt(&sheet, "正在刷新完成页并核对会话；不代表邮箱或内容权限已验证");
                if let Err(e) = load(&view, url) {
                    mutate(this, |s| { s.confirm_next_navigation = false; s.result = Some(Err(e)); });
                }
            } else {
                // Cookie-only requests check the stable current page, still at this epoch.
                mutate(this, |s| s.confirmed_epoch = Some(s.epoch));
            }
            return;
        }
        // Legacy behavior: native gesture can take '/' to the configured index.
        if let Some(url) = request.done_when.url_prefix.as_deref() {
            if same_origin(&request.url, url) {
                if let Err(e) = load(&view, url) { mutate(this, |s| s.result = Some(Err(e))); }
            }
        }
    }
    unsafe extern "C-unwind" fn action_policy(this: &AnyObject, _: Sel, _: *mut AnyObject,
        action: *mut AnyObject, decision: &Block<dyn Fn(isize)>) {
        let start = mutate(this, |s| s.request.url.clone());
        let allowed = start.is_some_and(|start| {
            if action.is_null() { return false; }
            let frame: *mut AnyObject = msg_send![action, targetFrame];
            // Reject new windows, external schemes and cross-origin page navigations.
            if frame.is_null() { return false; }
            let main_frame: bool = msg_send![frame, isMainFrame];
            let request: *mut AnyObject = msg_send![action, request];
            if request.is_null() { return false; }
            let url: *mut AnyObject = msg_send![request, URL];
            if url.is_null() { return false; }
            text(msg_send![url, absoluteString]).is_ok_and(|url| allowed_navigation(&start, &url, main_frame))
        });
        decision.call((if allowed { 1 } else { 0 },));
    }
    unsafe extern "C-unwind" fn response_policy(this: &AnyObject, _: Sel, _: *mut AnyObject,
        response: *mut AnyObject, decision: &Block<dyn Fn(isize)>) {
        let start = mutate(this, |s| s.request.url.clone());
        let allowed = start.is_some_and(|start| {
            if response.is_null() { return false; }
            let display: bool = msg_send![response, canShowMIMEType];
            if !display { return false; } // No downloads in the authentication sheet.
            let main_frame: bool = msg_send![response, isForMainFrame];
            let response: *mut AnyObject = msg_send![response, response];
            if response.is_null() { return false; }
            let url: *mut AnyObject = msg_send![response, URL];
            if url.is_null() { return false; }
            text(msg_send![url, absoluteString]).is_ok_and(|url| allowed_navigation(&start, &url, main_frame))
        });
        decision.call((if allowed { 1 } else { 0 },));
    }
    unsafe extern "C-unwind" fn started(this: &AnyObject, _: Sel, _: *mut AnyObject, _: *mut AnyObject) {
        mutate(this, |s| {
            s.epoch = s.epoch.saturating_add(1);
            s.confirmed_epoch = if std::mem::take(&mut s.confirm_next_navigation) { Some(s.epoch) } else { None };
            s.page_ready = false;
            s.reading = None;
            if s.result.as_ref().is_some_and(|r| r.is_ok()) { s.result = None; }
        });
    }
    unsafe extern "C-unwind" fn finished(this: &AnyObject, _: Sel, _: *mut AnyObject, _: *mut AnyObject) {
        mutate(this, |s| { s.finishes = s.finishes.saturating_add(1); s.page_ready = true; });
    }
    unsafe extern "C-unwind" fn failed(this: &AnyObject, _: Sel, _: *mut AnyObject,
        _: *mut AnyObject, failure: *mut AnyObject) {
        if !failure.is_null() {
            let code: isize = msg_send![failure, code];
            if code == -999 { return; } // Policy cancellation / replaced navigation.
        }
        mutate(this, |s| s.result = Some(Err(PluginError::new("NETWORK", "登录页面加载失败"))));
    }
    fn delegate_class() -> Result<&'static AnyClass> {
        static CLASS: OnceLock<Option<&'static AnyClass>> = OnceLock::new();
        CLASS.get_or_init(|| unsafe {
            let mut builder = ClassBuilder::new(c"HGhubIsolatedLoginDelegate", class!(NSObject))?;
            let protocol = objc2::runtime::AnyProtocol::get(c"WKNavigationDelegate")?;
            builder.add_protocol(protocol);
            builder.add_method(sel!(closeLogin:), close as unsafe extern "C-unwind" fn(_, _, _));
            builder.add_method(sel!(finishLogin:), finish as unsafe extern "C-unwind" fn(_, _, _));
            builder.add_method(sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
                action_policy as unsafe extern "C-unwind" fn(_, _, _, _, _));
            builder.add_method(sel!(webView:decidePolicyForNavigationResponse:decisionHandler:),
                response_policy as unsafe extern "C-unwind" fn(_, _, _, _, _));
            builder.add_method(sel!(webView:didStartProvisionalNavigation:),
                started as unsafe extern "C-unwind" fn(_, _, _, _));
            builder.add_method(sel!(webView:didFinishNavigation:),
                finished as unsafe extern "C-unwind" fn(_, _, _, _));
            builder.add_method(sel!(webView:didFailNavigation:withError:),
                failed as unsafe extern "C-unwind" fn(_, _, _, _, _));
            builder.add_method(sel!(webView:didFailProvisionalNavigation:withError:),
                failed as unsafe extern "C-unwind" fn(_, _, _, _, _));
            Some(builder.register())
        }).as_ref().copied().ok_or_else(error)
    }

    unsafe fn poll(id: u64) -> Result<Option<Result<LoginCompletion>>> {
        let snapshot = SESSION.with(|cell| {
            let mut state = cell.borrow_mut();
            let s = state.as_mut().filter(|s| s.id == id)?;
            Some((s.view.clone(), s.sheet.clone(), s.request.clone(), s.epoch,
                s.finishes, s.page_ready, s.reading, s.confirmed_epoch, s.result.take()))
        });
        let Some((view, sheet, request, epoch, finishes, ready, reading, confirmed, result)) = snapshot
            else { return Ok(Some(Err(PluginError::cancelled()))); };
        let loading: bool = msg_send![&*view, isLoading];
        let page = page_url(&view).ok();
        if let Some(result) = result {
            match result {
                Ok(done) if !loading && page.as_deref() == Some(done.final_url.as_str())
                    && (!request.done_when.manual || confirmed == Some(epoch)) => return Ok(Some(Ok(done))),
                Err(e) => return Ok(Some(Err(e))),
                _ => (), // Navigation changed after the asynchronous cookie snapshot.
            }
        }
        let attached: *mut AnyObject = msg_send![&*sheet, presentingViewController];
        if attached.is_null() { return Ok(Some(Err(PluginError::cancelled()))); }
        if loading || !ready || finishes < 1 || !request.done_when.manual && finishes < 2 || reading.is_some()
            || request.done_when.manual && confirmed != Some(epoch) { return Ok(None); }
        let Some(page) = page.filter(|page| same_origin(&request.url, page)
            && parse_target(page).is_ok_and(|url| request.matches_page(&url))) else { return Ok(None) };
        SESSION.with(|cell| {
            if let Some(s) = cell.borrow_mut().as_mut().filter(|s| s.id == id) { s.reading = Some(epoch); }
        });
        let config: *mut AnyObject = msg_send![&*view, configuration];
        let store: *mut AnyObject = msg_send![config, websiteDataStore];
        let jar: *mut AnyObject = msg_send![store, httpCookieStore];
        if jar.is_null() { return Err(error()); }
        // WebKit COPIES this block; captures are owned, 'static Rust data only.
        // No retained UIKit/WebKit object can escape into a Send future/closure.
        let block = RcBlock::new(move |cookies: *mut AnyObject| {
            autoreleasepool(|_| {
                if MainThreadMarker::new().is_some() { unsafe { cookie_reply(id, epoch, &page, cookies); } }
            });
        });
        let _: () = msg_send![jar, getAllCookies: &*block];
        Ok(None)
    }

    unsafe fn cookie_fields(cookie: *mut AnyObject) -> Result<Value> {
        if cookie.is_null() { return Err(error()); }
        let name = text(msg_send![cookie, name])?;
        let value = text(msg_send![cookie, value])?;
        let raw_domain = text(msg_send![cookie, domain])?;
        let path = text(msg_send![cookie, path])?;
        let secure: bool = msg_send![cookie, isSecure];
        let http_only: bool = msg_send![cookie, isHTTPOnly];
        let session: bool = msg_send![cookie, isSessionOnly];
        let date: *mut AnyObject = msg_send![cookie, expiresDate];
        let expiry = if session || date.is_null() { None } else {
            let seconds: f64 = msg_send![date, timeIntervalSince1970];
            if !seconds.is_finite() || seconds * 1000. >= u64::MAX as f64 { return Err(error()); }
            Some((seconds.max(0.) * 1000.) as u64)
        };
        Ok(serde_json::json!({"name":name, "value":value,
            "domain":raw_domain.trim_start_matches('.').to_ascii_lowercase(),
            "hostOnly":!raw_domain.starts_with('.'), "path":path,
            "secure":secure, "httpOnly":http_only, "expiresAt":expiry}))
    }
    unsafe fn cookie_reply(id: u64, epoch: u64, page: &str, array: *mut AnyObject) {
        let snapshot = SESSION.with(|cell| {
            let mut state = cell.borrow_mut();
            let s = state.as_mut().filter(|s| s.id == id && s.epoch == epoch && s.reading == Some(epoch)
                && (!s.request.done_when.manual || s.confirmed_epoch == Some(epoch)))?;
            s.reading = None;
            Some((s.view.clone(), s.request.clone(), s.finishes, s.page_ready, s.cancel.clone()))
        });
        let Some((view, request, finishes, ready, cancel)) = snapshot else { return };
        if cancel.is_cancelled() || !ready { return; }
        let loading: bool = msg_send![&*view, isLoading];
        if loading || page_url(&view).ok().as_deref() != Some(page) || !same_origin(&request.url, page) { return; }
        let result = (|| {
            if array.is_null() { return Err(error()); }
            let count: usize = msg_send![array, count];
            if count > 3000 { return Err(PluginError::invalid("网页登录 Cookie 数量超限")); }
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| error())?.as_millis();
            let now = u64::try_from(now).map_err(|_| error())?;
            let mut cookies = Vec::new();
            for index in 0..count {
                let cookie: *mut AnyObject = msg_send![array, objectAtIndex: index];
                let cookie = cookie_fields(cookie)?;
                if cookie_matches(page, &cookie, now) { cookies.push(cookie); }
            }
            Ok(can_complete(&request, finishes, page, &cookies)
                .then(|| LoginCompletion { final_url: page.to_owned(), cookies }))
        })();
        if request.done_when.manual && matches!(&result, Ok(None)) {
            let sheet = SESSION.with(|cell| cell.borrow().as_ref()
                .filter(|s| s.id == id && s.epoch == epoch).map(|s| s.sheet.clone()));
            if let Some(sheet) = sheet {
                completion_prompt(&sheet, "尚未满足会话条件，请在临时窗口重新登录后再点“完成”");
            }
        }
        SESSION.with(|cell| {
            if let Some(s) = cell.borrow_mut().as_mut().filter(|s| s.id == id && s.epoch == epoch) {
                match result {
                    Ok(Some(done)) => s.result = Some(Ok(done)),
                    Err(e) => s.result = Some(Err(e)),
                    Ok(None) => { if s.request.done_when.manual { s.confirmed_epoch = None; } },
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hghub_hpp::web_login::LoginConditions;
    use serde_json::json;

    fn request() -> LoginRequest {
        LoginRequest { url: "https://www.example.com/login.php".into(), title: None,
            done_when: LoginConditions { url_prefix: Some("https://www.example.com/index.php".into()),
                cookie_names: vec!["CLIPSHARE".into()], manual: false }, timeout_sec: 300 }
    }
    fn cookie(domain: &str, host_only: bool, path: &str) -> Value {
        json!({"name":"CLIPSHARE", "value":"test-only", "domain":domain, "hostOnly":host_only,
            "path":path, "secure":true, "httpOnly":true, "expiresAt":null})
    }
    #[test]
    fn https_origin_is_exact_and_has_no_embedded_credentials() {
        let start = "https://www.example.com/login.php";
        assert!(same_origin(start, "https://www.example.com:443/index.php"));
        for bad in ["http://www.example.com/index.php", "https://www.example.com:444/index.php",
            "https://example.com/index.php", "https://www.example.com.evil.test/index.php",
            "https://user:secret@www.example.com/index.php", "javascript:alert(1)", "tauri://localhost"] {
            assert!(!same_origin(start, bad));
        }
    }
    #[test]
    fn only_embedded_frames_may_be_cross_origin() {
        let start = "https://www.example.com/login.php";
        let widget = "https://challenges.example.net/widget";
        assert!(!allowed_navigation(start, widget, true));
        assert!(allowed_navigation(start, widget, false));
        assert!(allowed_navigation(start, "about:blank", false));
        assert!(!allowed_navigation(start, "about:blank", true));
        for bad in ["http://challenges.example.net/widget", "tauri://localhost", "javascript:alert(1)"] {
            assert!(!allowed_navigation(start, bad, false));
        }
    }
    #[test]
    fn cookie_scope_expiry_and_security_are_preserved() {
        let page = "https://www.example.com/account/profile";
        let c = cookie("www.example.com", true, "/account");
        assert!(cookie_matches(page, &c, 100));
        assert!(!cookie_matches("https://www.example.com/accounting", &c, 100));
        assert!(!cookie_matches("https://www.example.com/", &c, 100));
        assert!(!cookie_matches("http://www.example.com/account", &c, 100));
        assert!(!cookie_matches(page, &cookie("example.com", true, "/"), 100));
        assert!(cookie_matches(page, &cookie("example.com", false, "/"), 100));
        assert!(!cookie_matches(page, &cookie("evil.test", false, "/"), 100));
        assert!(!cookie_matches("https://badexample.com/", &cookie("example.com", false, "/"), 100));
        let mut expired = c.clone();
        expired["expiresAt"] = json!(100);
        assert!(!cookie_matches(page, &expired, 100));
        expired["expiresAt"] = json!(101);
        assert!(cookie_matches(page, &expired, 100));
        assert_eq!(c["httpOnly"], true);
        assert_eq!(c["secure"], true);
        assert!(c["expiresAt"].is_null());
    }
    #[test]
    fn guest_cookie_initial_load_and_unrelated_pages_never_complete() {
        let r = request();
        let cookies = vec![cookie("www.example.com", true, "/")];
        assert!(valid_request(&r));
        assert!(!can_complete(&r, 1, "https://www.example.com/index.php", &cookies));
        assert!(!can_complete(&r, 2, &r.url, &cookies));
        assert!(!can_complete(&r, 2, "https://www.example.com/", &cookies));
        assert!(!can_complete(&r, 2, "https://www.example.com/index.php-evil", &cookies));
        assert!(!can_complete(&r, 2, "https://mirror.example.com/index.php", &cookies));
        assert!(!can_complete(&r, 2, "https://www.example.com/index.php", &[]));
        assert!(can_complete(&r, 2, "https://www.example.com/index.php", &cookies));
        let mut invalid = request();
        invalid.done_when.url_prefix = Some("https://evil.test/index.php".into());
        assert!(!valid_request(&invalid));
    }
}
