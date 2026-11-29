//! Native diagnostics bridge. `shared` means UIKit accepted presentation, NOT that
//! the user saved/shared the file. No diagnostic contents are logged here.
//! Exports are private cache files, eligible for cleanup after 24h. The latest
//! presented export stays protected until another succeeds or the app restarts.
//! At most 16 generated files / 64 MiB are retained; a full recent cache fails
//! explicitly rather than deleting a file a share extension may still be using.

#[cfg(any(target_os = "ios", test))]
mod files {
    use std::{
        fs::{self, OpenOptions},
        io::Write,
        path::{Path, PathBuf},
        sync::{atomic::{AtomicU64, Ordering}, Mutex},
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    pub const MAX_BYTES: usize = 4 * 1024 * 1024;
    const MAX_FILES: usize = 16;
    const KEEP_FOR: Duration = Duration::from_secs(24 * 60 * 60);
    const PREFIX: &str = "hghub-diagnostics-";
    static NEXT: AtomicU64 = AtomicU64::new(0);
    static FILE_LOCK: Mutex<()> = Mutex::new(());
    static SHARED_FILE: Mutex<Option<PathBuf>> = Mutex::new(None);

    pub fn protect_shared(path: &Path) {
        // Protect the latest accepted share even if its sheet stays open >24h.
        *SHARED_FILE.lock().unwrap_or_else(|e| e.into_inner()) = Some(path.to_path_buf());
    }

    pub fn validate_text(text: &str) -> Result<(), String> {
        if text.len() > MAX_BYTES {
            return Err("Diagnostics text exceeds the 4 MiB UTF-8 limit".into());
        }
        Ok(())
    }

    pub fn validate_filename(name: &str) -> Result<(), String> {
        // Deliberately a basename, not a path; also reject Windows separators,
        // hidden files, controls, ambiguous whitespace and dot-dot anywhere.
        if name.len() > 128 || !name.ends_with(".txt") || name.len() <= 4
            || name.starts_with('.') || name.contains("..") || name.trim() != name
            || !name.chars().all(|c| c.is_alphanumeric() || "-_. ".contains(c))
        {
            return Err("Filename must be a safe .txt basename (at most 128 UTF-8 bytes)".into());
        }
        Ok(())
    }

    fn generated_name(name: &str, now: SystemTime) -> Result<String, String> {
        let stamp = now.duration_since(UNIX_EPOCH)
            .map_err(|_| "System clock is unavailable")?.as_nanos();
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        Ok(format!("{PREFIX}{stamp:032x}-{sequence:016x}-{name}"))
    }

    fn is_generated(name: &str) -> bool {
        let Some(rest) = name.strip_prefix(PREFIX) else { return false };
        let mut parts = rest.splitn(3, '-');
        let stamp = parts.next().unwrap_or_default();
        let sequence = parts.next().unwrap_or_default();
        let basename = parts.next().unwrap_or_default();
        stamp.len() == 32 && sequence.len() == 16
            && stamp.bytes().chain(sequence.bytes()).all(|b| b.is_ascii_hexdigit())
            && validate_filename(basename).is_ok()
    }

    pub fn prepare(cache: &Path, text: &str, filename: &str) -> Result<PathBuf, String> {
        validate_text(text)?;
        validate_filename(filename)?;
        let _lock = FILE_LOCK.lock().map_err(|_| "Diagnostics cache is busy")?;
        fs::create_dir_all(cache).map_err(|_| "Cannot create app cache")?;
        let cache = cache.canonicalize().map_err(|_| "Cannot resolve app cache")?;
        let dir = cache.join("diagnostics-export");
        match fs::create_dir(&dir) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err("Cannot create diagnostics cache".into()),
        }
        let metadata = fs::symlink_metadata(&dir).map_err(|_| "Cannot inspect diagnostics cache")?;
        if !metadata.is_dir() || metadata.file_type().is_symlink()
            || dir.canonicalize().map_err(|_| "Cannot resolve diagnostics cache")? != dir
        {
            return Err("Diagnostics cache must be a real directory inside app cache".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                .map_err(|_| "Cannot protect diagnostics cache")?;
        }
        let now = SystemTime::now();
        let protected = SHARED_FILE.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut retained = 0;
        for entry in fs::read_dir(&dir).map_err(|_| "Cannot read diagnostics cache")? {
            let entry = entry.map_err(|_| "Cannot inspect diagnostics export")?;
            let name = entry.file_name();
            if !name.to_str().is_some_and(is_generated) { continue; }
            let meta = fs::symlink_metadata(entry.path()).map_err(|_| "Cannot inspect diagnostics export")?;
            // Never follow links, recurse, or remove unrelated files/directories.
            if !meta.is_file() || meta.file_type().is_symlink() { continue; }
            let expired = meta.modified().ok().and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age >= KEEP_FOR);
            if expired && protected.as_ref() != Some(&entry.path()) {
                fs::remove_file(entry.path()).map_err(|_| "Cannot clean old diagnostics export")?;
            } else {
                retained += 1;
            }
        }
        if retained >= MAX_FILES {
            return Err("Diagnostics export cache is full; try again after older exports expire".into());
        }
        // create_new handles collisions across restarts/processes without overwrite.
        for _ in 0..32 {
            let path = dir.join(generated_name(filename, now)?);
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = match options.open(&path) {
                Ok(file) => file,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err("Cannot create diagnostics export".into()),
            };
            if file.write_all(text.as_bytes()).and_then(|_| file.sync_all()).is_err() {
                drop(file);
                let _ = fs::remove_file(&path);
                return Err("Cannot write diagnostics export".into());
            }
            return Ok(path);
        }
        Err("Cannot allocate a unique diagnostics export".into())
    }
}

#[tauri::command]
pub async fn diagnostics_copy_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        files::validate_text(&text)?;
        ios::on_main(&app, move || unsafe { ios::copy(&text) }).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, text);
        Err("Native diagnostics clipboard is unsupported on this platform".into())
    }
}

#[tauri::command]
pub async fn diagnostics_export_text(
    app: tauri::AppHandle,
    text: String,
    filename: String,
) -> Result<String, String> {
    #[cfg(target_os = "ios")]
    {
        use tauri::Manager;
        files::validate_text(&text)?;
        files::validate_filename(&filename)?;
        let cache = app.path().app_cache_dir().map_err(|_| "App cache is unavailable")?;
        let path = files::prepare(&cache, &text, &filename)?;
        let result = ios::export(&app, path.clone()).await;
        if result.is_err() {
            // Only our just-created file, never a caller-supplied path.
            let _ = std::fs::remove_file(path);
        }
        result
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, text, filename);
        Err("Native diagnostics export is unsupported on this platform".into())
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use std::{ffi::c_void, path::PathBuf};
    use objc2::{
        class, msg_send, Encode, Encoding, MainThreadMarker,
        rc::{autoreleasepool, Retained}, runtime::AnyObject,
    };
    use tauri::Manager;
    use tokio::sync::oneshot;

    pub async fn on_main<T: Send + 'static>(
        app: &tauri::AppHandle,
        action: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (send, receive) = oneshot::channel();
        app.run_on_main_thread(move || {
            let result = autoreleasepool(|_| {
                if MainThreadMarker::new().is_none() {
                    return Err("Diagnostics requires the main thread".into());
                }
                action()
            });
            let _ = send.send(result);
        }).map_err(|_| "Cannot dispatch native diagnostics to the main thread")?;
        receive.await.map_err(|_| "Native diagnostics callback was closed")?
    }

    // Owned +1 from alloc/init; init consumes alloc even when it returns nil.
    // Explicit length preserves embedded NUL and all valid Rust UTF-8.
    unsafe fn ns_string(text: &str) -> Result<Retained<AnyObject>, String> {
        let allocated: *mut AnyObject = msg_send![class!(NSString), alloc];
        if allocated.is_null() { return Err("Cannot allocate native text".into()); }
        let initialized: *mut AnyObject = msg_send![allocated,
            initWithBytes: text.as_ptr().cast::<c_void>(),
            length: text.len(), encoding: 4usize]; // NSUTF8StringEncoding
        Retained::from_raw(initialized).ok_or_else(|| "Cannot create native text".into())
    }

    unsafe fn require_foreground() -> Result<(), String> {
        let app: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
        if app.is_null() { return Err("Native application is unavailable".into()); }
        let state: isize = msg_send![app, applicationState];
        if state != 0 { return Err("Bring the app to the foreground and try again".into()); }
        Ok(())
    }

    pub unsafe fn copy(text: &str) -> Result<(), String> {
        require_foreground()?;
        let text = ns_string(text)?;
        let pasteboard: Option<Retained<AnyObject>> = msg_send![class!(UIPasteboard), generalPasteboard];
        let pasteboard = pasteboard.ok_or("Native clipboard is unavailable")?;
        let _: () = msg_send![&*pasteboard, setString: &*text];
        Ok(())
    }

    pub async fn export(app: &tauri::AppHandle, path: PathBuf) -> Result<String, String> {
        let owner = app.clone();
        let (send, receive) = oneshot::channel();
        // with_webview is itself dispatched by Tauri. Await BOTH dispatch and
        // the real UIKit result; an accepted queue entry alone is not success.
        on_main(app, move || {
            let window = owner.get_webview_window("main").ok_or("Main WebView is unavailable")?;
            window.with_webview(move |webview| {
                let result = autoreleasepool(|_| {
                    if MainThreadMarker::new().is_none() {
                        return Err("Diagnostics requires the main thread".into());
                    }
                    // Raw UIKit objects never cross this main-thread callback.
                    unsafe { present(webview.inner().cast(), &path) }
                });
                let _ = send.send(result);
            }).map_err(|_| "Cannot access the native WebView".to_string())
        }).await?;
        receive.await.map_err(|_| "Native export callback was closed")?
    }

    // Match CoreGraphics' C ABI without adding a dependency. These encodings
    // follow objc2's encode_core_graphics example (CGFloat varies by pointer size).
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
    // A literal nil Objective-C block, NOT an object pointer/void pointer encoding.
    // Only nil is constructed; no block allocation or lifetime is involved.
    #[repr(transparent)]
    struct NilBlock(*const c_void);
    unsafe impl Encode for NilBlock {
        const ENCODING: Encoding = Encoding::Block;
    }

    unsafe fn present(wk: *mut AnyObject, path: &std::path::Path) -> Result<String, String> {
        require_foreground()?;
        if wk.is_null() { return Err("Native WebView is unavailable".into()); }
        // Resolve the actual WebView's UIWindow, never UIApplication.keyWindow.
        let window: *mut AnyObject = msg_send![wk, window];
        if window.is_null() { return Err("WebView is not attached to a window".into()); }
        let hidden: bool = msg_send![window, isHidden];
        let scene: *mut AnyObject = msg_send![window, windowScene];
        if hidden || scene.is_null() { return Err("WebView window is not visible".into()); }
        let state: isize = msg_send![scene, activationState];
        if state != 0 { return Err("WebView scene is not foreground-active".into()); }
        let root: *mut AnyObject = msg_send![window, rootViewController];
        if root.is_null() { return Err("Native root view controller is unavailable".into()); }
        let mut presenter = root;
        let mut ready = false;
        for _ in 0..32 {
            let presenting: bool = msg_send![presenter, isBeingPresented];
            let dismissing: bool = msg_send![presenter, isBeingDismissed];
            let transition: *mut AnyObject = msg_send![presenter, transitionCoordinator];
            let sharing: bool = msg_send![presenter, isKindOfClass: class!(UIActivityViewController)];
            let alert: bool = msg_send![presenter, isKindOfClass: class!(UIAlertController)];
            if presenting || dismissing || !transition.is_null() || sharing || alert {
                return Err("Native presenter is busy; dismiss the current sheet and try again".into());
            }
            let presented: *mut AnyObject = msg_send![presenter, presentedViewController];
            if !presented.is_null() { presenter = presented; continue; }
            let navigation: bool = msg_send![presenter, isKindOfClass: class!(UINavigationController)];
            let tabs: bool = msg_send![presenter, isKindOfClass: class!(UITabBarController)];
            let child: *mut AnyObject = if navigation {
                msg_send![presenter, visibleViewController]
            } else if tabs {
                msg_send![presenter, selectedViewController]
            } else { std::ptr::null_mut() };
            if !child.is_null() && child != presenter { presenter = child; continue; }
            ready = true;
            break;
        }
        if !ready { return Err("Cannot resolve a stable native presenter".into()); }
        let view: *mut AnyObject = msg_send![presenter, viewIfLoaded];
        if view.is_null() { return Err("Native presenter view is unavailable".into()); }
        let attached: *mut AnyObject = msg_send![view, window];
        if attached != window { return Err("Native presenter is not in the WebView window".into()); }
        let path_text = path.to_str().ok_or("Diagnostics cache path is not UTF-8")?;
        let path_text = ns_string(path_text)?;
        let url: Option<Retained<AnyObject>> = msg_send![class!(NSURL), fileURLWithPath: &*path_text];
        let url = url.ok_or("Cannot create diagnostics file URL")?;
        let items: Retained<AnyObject> = msg_send![class!(NSArray), arrayWithObject: &*url];
        let allocated: *mut AnyObject = msg_send![class!(UIActivityViewController), alloc];
        if allocated.is_null() { return Err("Cannot allocate native share sheet".into()); }
        let initialized: *mut AnyObject = msg_send![allocated,
            initWithActivityItems: &*items, applicationActivities: std::ptr::null::<AnyObject>()];
        let activity = Retained::from_raw(initialized).ok_or("Cannot create native share sheet")?;
        let popover: *mut AnyObject = msg_send![&*activity, popoverPresentationController];
        if !popover.is_null() {
            let bounds: CGRect = msg_send![view, bounds];
            let rect = CGRect {
                origin: CGPoint { x: bounds.origin.x + bounds.size.width / 2.0,
                    y: bounds.origin.y + bounds.size.height / 2.0 },
                size: CGSize { width: 1.0, height: 1.0 },
            };
            let _: () = msg_send![popover, setSourceView: view];
            let _: () = msg_send![popover, setSourceRect: rect];
            let _: () = msg_send![popover, setPermittedArrowDirections: 0usize];
        }
        let _: () = msg_send![presenter, presentViewController: &*activity,
            animated: true, completion: NilBlock(std::ptr::null())];
        // UIKit may forward presentation to a container ancestor. Check the
        // actual presenting controller rather than assuming it is `presenter`.
        let actual: *mut AnyObject = msg_send![&*activity, presentingViewController];
        if actual.is_null() {
            return Err("Native share sheet presentation was refused".into());
        }
        let accepted: *mut AnyObject = msg_send![actual, presentedViewController];
        if accepted != Retained::as_ptr(&activity).cast_mut() {
            return Err("Native share sheet presentation was refused".into());
        }
        // UIKit now retains activity/items/URL. The file remains in cache for
        // share extensions; no deletion on dismissal and no claim of saving.
        super::files::protect_shared(path);
        Ok("shared".into())
    }
}

#[cfg(test)]
mod tests {
    use super::files::*;
    use std::{fs, path::PathBuf, sync::atomic::{AtomicU64, Ordering}};

    struct Cache(PathBuf);
    impl Cache {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!("hghub-diagnostics-test-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Cache {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn validates_utf8_byte_limit_not_character_count() {
        assert!(validate_text("").is_ok());
        assert!(validate_text(&"a".repeat(MAX_BYTES)).is_ok());
        assert!(validate_text(&"a".repeat(MAX_BYTES + 1)).is_err());
        assert!(validate_text(&"中".repeat(MAX_BYTES / 3 + 1)).is_err());
    }

    #[test]
    fn rejects_paths_and_ambiguous_filenames() {
        for name in ["", ".txt", "../log.txt", "a/../b.txt", "a/b.txt", "a\\b.txt",
            "/tmp/log.txt", "C:log.txt", ".hidden.txt", "a..b.txt", "log.json",
            "log.TXT", " log.txt", "log.txt ", "log\n.txt", "log\0.txt"] {
            assert!(validate_filename(name).is_err(), "unexpected basename accepted");
        }
        assert!(validate_filename(&format!("{}.txt", "a".repeat(125))).is_err());
        for name in ["diagnostics.txt", "HGhub-logs_2026.01.txt", "诊断日志.txt"] {
            assert!(validate_filename(name).is_ok());
        }
    }

    #[test]
    fn exports_are_unique_confined_and_preserve_exact_text() {
        let cache = Cache::new();
        let text = "日志\nembedded\0NUL\n";
        let a = prepare(&cache.0, text, "logs.txt").unwrap();
        let b = prepare(&cache.0, "second", "logs.txt").unwrap();
        assert_ne!(a, b);
        assert_eq!(a.parent().unwrap(), cache.0.canonicalize().unwrap().join("diagnostics-export"));
        assert_eq!(fs::read(&a).unwrap(), text.as_bytes());
        assert!(a.file_name().unwrap().to_str().unwrap().ends_with("-logs.txt"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&a).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(a.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
    }

    #[test]
    fn bounded_cache_expires_only_own_files() {
        let cache = Cache::new();
        let old = prepare(&cache.0, "old", "logs.txt").unwrap();
        let dir = old.parent().unwrap();
        let unrelated = dir.join("unrelated.txt");
        fs::write(&unrelated, "keep").unwrap();
        // Even an old .txt file is not ours without our exact generated prefix.
        let times = fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH);
        fs::File::open(&old).unwrap().set_times(times.clone()).unwrap();
        fs::File::open(&unrelated).unwrap().set_times(times).unwrap();
        let first = prepare(&cache.0, "new", "logs.txt").unwrap();
        assert!(!old.exists());
        assert!(first.exists());
        assert!(unrelated.exists());
        for _ in 1..16 { prepare(&cache.0, "new", "logs.txt").unwrap(); }
        assert!(prepare(&cache.0, "overflow", "logs.txt").is_err());
        assert!(first.exists()); // Never evict a recent/in-use share.
    }

    #[test]
    fn keeps_latest_presented_file_even_after_expiry() {
        let cache = Cache::new();
        let old = prepare(&cache.0, "in use", "logs.txt").unwrap();
        protect_shared(&old);
        let times = fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH);
        fs::File::open(&old).unwrap().set_times(times).unwrap();
        let newer = prepare(&cache.0, "newer", "logs.txt").unwrap();
        assert!(old.exists());
        protect_shared(&newer);
        prepare(&cache.0, "newest", "logs.txt").unwrap();
        assert!(!old.exists());
        assert!(newer.exists());
    }

    #[test]
    #[cfg(unix)]
    fn rejects_symlinked_export_directory() {
        let cache = Cache::new();
        let outside = Cache::new();
        std::os::unix::fs::symlink(&outside.0, cache.0.join("diagnostics-export")).unwrap();
        assert!(prepare(&cache.0, "must not escape", "logs.txt").is_err());
        assert_eq!(fs::read_dir(&outside.0).unwrap().count(), 0);
    }
}
