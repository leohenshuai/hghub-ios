#!/usr/bin/env bash
set -euo pipefail

pnpm tauri ios init --ci
# 确保 iOS Info.plist（含 ~iphone / ~ipad 变体）支持横竖屏切换及 ATS
for plist in $(find src-tauri/gen/apple -name "Info.plist" 2>/dev/null); do
  for key in "UISupportedInterfaceOrientations" "UISupportedInterfaceOrientations~iphone" "UISupportedInterfaceOrientations~ipad"; do
    /usr/libexec/PlistBuddy -c "Delete :${key}" "$plist" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :${key} array" "$plist"
    /usr/libexec/PlistBuddy -c "Add :${key}:0 string UIInterfaceOrientationPortrait" "$plist"
    /usr/libexec/PlistBuddy -c "Add :${key}:1 string UIInterfaceOrientationLandscapeLeft" "$plist"
    /usr/libexec/PlistBuddy -c "Add :${key}:2 string UIInterfaceOrientationLandscapeRight" "$plist"
  done
  /usr/libexec/PlistBuddy -c "Delete :NSAppTransportSecurity" "$plist" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity dict" "$plist"
  # ATS 只放开 WebView 内容与媒体两项，不再全开 NSAllowsArbitraryLoads：
  # 播放走 WKWebView，远程内容经本地代理（hg:/127.0.0.1/hg.localhost）进入，
  # CSP 也未放行任何远程 http 主机；插件的远程抓取走 Rust reqwest，不经
  # Apple URL Loading System，不受 ATS 管辖。无原生 AVPlayer 直连远程流。
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsArbitraryLoadsInWebContent bool true" "$plist"
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsArbitraryLoadsForMedia bool true" "$plist"
done
