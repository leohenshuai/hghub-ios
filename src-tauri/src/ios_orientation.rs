//! Request rotation through UIKit's public scene API, without locking sensor rotation.
use block2::RcBlock;
use objc2::{msg_send, rc::{autoreleasepool, Retained}, runtime::{AnyClass, AnyObject}, sel};
use std::{sync::{Arc, Mutex}, time::Duration};
use tokio::sync::oneshot;

async fn on_scene<T: Send + 'static>(
    window: &tauri::WebviewWindow,
    action: impl FnOnce(&AnyObject) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = oneshot::channel();
    // Tauri runs this closure on the main thread. No UIKit object crosses the boundary.
    window.with_webview(move |webview| {
        let result = autoreleasepool(|_| unsafe {
            let view = webview.inner() as *mut AnyObject;
            if view.is_null() { return Err("播放窗口尚未就绪".into()); }
            let native_window: *mut AnyObject = msg_send![&*view, window];
            if native_window.is_null() { return Err("播放窗口尚未显示".into()); }
            let scene: *mut AnyObject = msg_send![&*native_window, windowScene];
            if scene.is_null() {
                return Err("当前窗口不支持主动旋转，请手动转动设备".into());
            }
            action(&*scene)
        });
        let _ = send.send(result);
    }).map_err(|error| error.to_string())?;
    receive.await.map_err(|_| "屏幕方向请求已取消".to_owned())?
}

pub async fn set_orientation(window: tauri::WebviewWindow, landscape: bool) -> Result<(), String> {
    // UIInterfaceOrientationMask: portrait = 1 << 1, landscape = (1 << 3) | (1 << 4).
    // Exit requests portrait but leaves the controller's allowed orientations unchanged.
    let mask: usize = if landscape { (1 << 3) | (1 << 4) } else { 1 << 1 };
    let failure = Arc::new(Mutex::new(None::<String>));
    let callback_failure = failure.clone();
    on_scene(&window, move |scene| unsafe {
        let Some(class) = AnyClass::get(c"UIWindowSceneGeometryPreferencesIOS") else {
            return Err("主动切换屏幕方向需要 iOS 16 或更新版本，请手动转动设备".into());
        };
        let supported: bool = msg_send![scene, respondsToSelector: sel!(requestGeometryUpdateWithPreferences:errorHandler:)];
        if !supported {
            return Err("当前系统不支持主动旋转，请手动转动设备".into());
        }
        let allocated: *mut AnyObject = msg_send![class, alloc];
        if allocated.is_null() { return Err("无法创建屏幕方向请求".into()); }
        let preferences: *mut AnyObject = msg_send![allocated, initWithInterfaceOrientations: mask];
        let preferences = Retained::from_raw(preferences)
            .ok_or_else(|| "无法初始化屏幕方向请求".to_owned())?;
        let handler = RcBlock::new(move |_error: *mut AnyObject| {
            *callback_failure.lock().unwrap() = Some("系统未允许切换屏幕方向，请手动转动设备".into());
        });
        let _: () = msg_send![scene, requestGeometryUpdateWithPreferences: &*preferences, errorHandler: &*handler];
        Ok(())
    }).await?;

    // UIKit only provides a failure callback. Observe the actual orientation rather
    // than report a successful rotation as soon as the request is dispatched.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Some(message) = failure.lock().unwrap().take() { return Err(message); }
            let orientation: isize = on_scene(&window, |scene| unsafe {
                Ok(msg_send![scene, interfaceOrientation])
            }).await?;
            if (landscape && matches!(orientation, 3 | 4)) || (!landscape && orientation == 1) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.map_err(|_| "屏幕方向尚未改变，请手动转动设备".to_owned())?
}
