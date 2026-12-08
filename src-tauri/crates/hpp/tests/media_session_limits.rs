use hghub_hpp::PluginManager;
use serde_json::json;
use std::sync::Arc;

#[tokio::test]
async fn image_sessions_leave_capacity_for_playback_and_refresh() {
    const ID: &str = "fixture.session-limits";
    let dir = tempfile::tempdir().unwrap();
    let manager = Arc::new(PluginManager::with_mode(dir.path().into(), Some(false)).unwrap());
    let source = r#"
export const meta = {id: 'fixture.session-limits', name: 'Session limits', version: '1.0.0', protocol: 1};
export default () => ({media: {
    getDetail({id}) { return {id, title: id, playlists: [{id: 'main', episodes: []}]}; },
    resolvePlayback() { return {streams: [{url: 'https://media.example/video.mp4', format: 'progressive'}]}; },
}});
"#;
    let installed = manager
        .import_code(source.into(), None, false)
        .await
        .unwrap();
    assert_eq!(installed.status, "ready");

    let prepare_image = || {
        manager.prepare_assets(ID, vec![json!("https://media.example/cover.jpg")])
    };
    let prepare_playback = |reason: &str, request_id: String| {
        manager.prepare_media(
            ID,
            json!({"mediaId":"video","episodeId":"one","reason":reason}),
            0,
            None,
            request_id,
        )
    };

    // An inactive next-episode session must not consume an image slot.
    let preloaded = prepare_playback("preload", "next".into()).await.unwrap();
    assert!(!manager.sessions.has_playback());
    let mut images = Vec::new();
    for _ in 0..48 {
        images.push(prepare_image().await.unwrap());
    }
    assert_eq!(prepare_image().await.unwrap_err().code, "RATE_LIMITED");

    // Check that releasing an image frees its slot while playback stays prepared.
    manager.sessions.release(images[0]["sessionId"].as_str().unwrap());
    let image = prepare_image().await.unwrap();

    let mut playback = Vec::new();
    for index in 0..15 {
        playback.push(
            prepare_playback("play", format!("play-{index}"))
                .await
                .unwrap(),
        );
    }
    assert!(matches!(
        prepare_playback("play", "overflow".into()).await,
        Err(error) if error.code == "RATE_LIMITED"
    ));

    // A replacement uses the same slot, even when no new session can be admitted.
    let refreshed = manager
        .refresh_media(&playback[0].session_id, playback[0].version, "refresh".into())
        .await
        .unwrap();
    assert_eq!(refreshed.session_id, playback[0].session_id);
    assert_eq!(refreshed.version, playback[0].version + 1);

    // Image admission must also respect the global limit below its own cap.
    manager.sessions.release(image["sessionId"].as_str().unwrap());
    let extra_playback = prepare_playback("play", "extra".into()).await.unwrap();
    assert_eq!(prepare_image().await.unwrap_err().code, "RATE_LIMITED");
    manager.sessions.release(&extra_playback.session_id);
    assert!(prepare_image().await.is_ok());

    manager.sessions.release(&preloaded.session_id);
}
