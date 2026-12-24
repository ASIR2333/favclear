// 吃灰清仓 FavClear — Tauri 2 技术验证（spike）
//
// 验证链路：独立窗口打开 B站官方页扫码登录 → 注入 collector.js 自动滚动收藏页
// → Rust 轮询 eval_with_callback 读取页面内队列 → emit 事件回主窗口。
//
// 安全设计：收集窗口加载 bilibili.com 远程站点，capabilities 里只有 main 窗口，
// 没有给 collector 窗口任何权限、也没有 remote 白名单，远程页拿不到 Tauri IPC。
// 数据回传只走 Rust 主动 eval 读取，不依赖页面调用任何本地接口。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const COLLECTOR_LABEL: &str = "collector";
const MAIN_LABEL: &str = "main";
const COLLECTOR_JS: &str = include_str!("collector.js");
// 普通桌面浏览器 UA，避免 WebView2 默认 UA 被平台区别对待
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
    (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0";

/// 收集轮询的代际计数：start/stop 都递增，旧轮询线程发现代际变化就退出。
#[derive(Default)]
struct CollectState {
    generation: AtomicU64,
}

fn emit_status(app: &AppHandle, message: impl Into<String>) {
    let _ = app.emit_to(
        MAIN_LABEL,
        "collect-status",
        serde_json::json!({ "message": message.into() }),
    );
}

fn validate_bilibili_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|e| format!("链接格式不对：{e}"))?;
    if parsed.scheme() != "https" {
        return Err("只允许 https 链接".to_string());
    }
    let host = parsed.host_str().unwrap_or_default();
    if host != "bilibili.com" && !host.ends_with(".bilibili.com") {
        return Err(format!("spike 阶段只打开 bilibili.com 的页面，收到的是 {host}"));
    }
    Ok(parsed)
}

/// 打开（或聚焦并导航）收集窗口。async 命令避免 Windows 上同步建窗死锁。
#[tauri::command]
async fn open_collector(app: AppHandle, url: String) -> Result<String, String> {
    let target = validate_bilibili_url(&url)?;

    if let Some(window) = app.get_webview_window(COLLECTOR_LABEL) {
        window
            .navigate(target.clone())
            .map_err(|e| format!("导航失败：{e}"))?;
        let _ = window.show();
        let _ = window.set_focus();
        // initialization_script 会在每次导航时自动注入，这里再 eval 一次兜底
        let _ = window.eval(COLLECTOR_JS);
        emit_status(&app, format!("收集窗口已打开：{target}"));
        return Ok(format!("已打开 {target}"));
    }

    // 登录态持久化：给收集窗口单独的 data_directory（WebView2 profile），
    // 关掉重开仍保持登录；退出登录 = 删除这个目录（正式版再做按钮）。
    let profile_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录：{e}"))?
        .join("collector-profile");
    std::fs::create_dir_all(&profile_dir).map_err(|e| format!("创建登录态目录失败：{e}"))?;

    let window = WebviewWindowBuilder::new(
        &app,
        COLLECTOR_LABEL,
        WebviewUrl::External(target.clone()),
    )
    .title("B站 · 吃灰清仓收集窗口")
    .inner_size(1180.0, 820.0)
    .min_inner_size(900.0, 600.0)
    .data_directory(profile_dir)
    .user_agent(USER_AGENT)
    .initialization_script(COLLECTOR_JS)
    .build()
    .map_err(|e| format!("创建收集窗口失败：{e}"))?;

    let _ = window.set_focus();
    emit_status(&app, format!("收集窗口已创建：{target}"));
    Ok(format!("已打开 {target}"))
}

/// 解析 eval_with_callback 回来的字符串。
/// drain() 返回 JSON 字符串，eval 结果又被 JSON 序列化一层，所以通常是双层编码；
/// 这里两层都尝试解，解不开就返回 None。
fn parse_drain_payload(raw: &str) -> Option<serde_json::Value> {
    if let Ok(inner) = serde_json::from_str::<String>(raw) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&inner) {
            return Some(value);
        }
    }
    serde_json::from_str::<serde_json::Value>(raw).ok()
}

fn spawn_polling(app: AppHandle, generation: u64) {
    std::thread::spawn(move || {
        let mut missing_rounds = 0u32;
        loop {
            std::thread::sleep(Duration::from_secs(1));

            let state = app.state::<CollectState>();
            if state.generation.load(Ordering::SeqCst) != generation {
                return; // 已被 stop 或新的 start 取代
            }

            let Some(window) = app.get_webview_window(COLLECTOR_LABEL) else {
                emit_status(&app, "收集窗口已关闭，停止轮询");
                return;
            };

            let app_for_callback = app.clone();
            let js = "window.__favclear ? window.__favclear.drain() : null";
            let result = window.eval_with_callback(js, move |raw: String| {
                let Some(payload) = parse_drain_payload(&raw) else {
                    return;
                };
                if let Some(items) = payload.get("items") {
                    if items.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
                        let _ = app_for_callback.emit_to(MAIN_LABEL, "collect-items", items.clone());
                    }
                }
                if let Some(page_state) = payload.get("state") {
                    let _ = app_for_callback
                        .emit_to(MAIN_LABEL, "collect-status", page_state.clone());
                    let done = page_state
                        .get("done")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let blocked = page_state
                        .get("blocked")
                        .map(|v| !v.is_null())
                        .unwrap_or(false);
                    if done || blocked {
                        // 让轮询线程下一轮自查代际后退出
                        let state = app_for_callback.state::<CollectState>();
                        if state.generation.load(Ordering::SeqCst) == generation {
                            state.generation.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                }
            });

            match result {
                Ok(()) => missing_rounds = 0,
                Err(e) => {
                    missing_rounds += 1;
                    if missing_rounds >= 5 {
                        emit_status(&app, format!("连续读取收集窗口失败，停止轮询：{e}"));
                        return;
                    }
                }
            }
        }
    });
}

#[tauri::command]
async fn start_collect(app: AppHandle) -> Result<String, String> {
    let Some(window) = app.get_webview_window(COLLECTOR_LABEL) else {
        return Err("收集窗口还没打开，先点「打开B站登录页」或「打开我的收藏页」".to_string());
    };
    // 先确保脚本在当前页面里（导航后 initialization_script 已注入，这里兜底），再启动
    window
        .eval(COLLECTOR_JS)
        .map_err(|e| format!("注入收集脚本失败：{e}"))?;
    window
        .eval("window.__favclear && window.__favclear.start()")
        .map_err(|e| format!("启动收集失败：{e}"))?;

    let state = app.state::<CollectState>();
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    spawn_polling(app.clone(), generation);
    emit_status(&app, "开始收集：收集窗口将自动慢速滚动");
    Ok("已开始收集".to_string())
}

#[tauri::command]
async fn stop_collect(app: AppHandle) -> Result<String, String> {
    let state = app.state::<CollectState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window(COLLECTOR_LABEL) {
        let _ = window.eval("window.__favclear && window.__favclear.stop()");
    }
    emit_status(&app, "已停止收集");
    Ok("已停止".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(CollectState::default())
        .invoke_handler(tauri::generate_handler![
            open_collector,
            start_collect,
            stop_collect
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
