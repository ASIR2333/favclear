// 吃灰清仓 FavClear 正式版后端。
// 登录走 B站官方扫码 API：设备指纹 -> 申请二维码 -> 轮询 -> 捕获会话 Cookie 存本地。
// FavClear 不接触账号密码；会话 Cookie 只存本机 app data 目录，退出登录即清除。
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

struct QrSession {
    key: String,
    cookie: String,
}

#[derive(Default)]
struct AppState {
    qr: Mutex<Option<QrSession>>,
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(UA)
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))
}

fn app_file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取数据目录失败: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    Ok(dir.join(name))
}

fn read_session(app: &AppHandle) -> Option<Value> {
    let path = app_file(app, "session.json").ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn session_cookie(app: &AppHandle) -> Option<String> {
    read_session(app)?
        .get("cookie")?
        .as_str()
        .map(|s| s.to_string())
}

/// 把 "a=1; b=2" 形式的 Cookie 合并去重，后者覆盖前者。
fn merge_cookies(parts: &[&str]) -> String {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for part in parts {
        for kv in part.split(';') {
            let kv = kv.trim();
            if let Some((k, v)) = kv.split_once('=') {
                if !k.trim().is_empty() && !v.trim().is_empty() {
                    map.insert(k.trim().to_string(), v.trim().to_string());
                }
            }
        }
    }
    map.iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

async fn get_json(
    url: &str,
    cookie: Option<&str>,
    referer: &str,
) -> Result<(Value, Vec<String>), String> {
    let mut req = client()?
        .get(url)
        .header("Referer", referer)
        .header("Accept", "application/json, text/plain, */*");
    if let Some(c) = cookie {
        if !c.is_empty() {
            req = req.header("Cookie", c);
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("请求 B站接口失败: {e}"))?;
    let set_cookies: Vec<String> = resp
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or("").trim().to_string())
        .filter(|s| s.contains('='))
        .collect();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 B站接口响应失败: {e}"))?;
    Ok((body, set_cookies))
}

async fn fetch_user(cookie: &str) -> Result<Value, String> {
    let (body, _) = get_json(
        "https://api.bilibili.com/x/web-interface/nav",
        Some(cookie),
        "https://www.bilibili.com/",
    )
    .await?;
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    if data.get("isLogin").and_then(|v| v.as_bool()) == Some(true) {
        Ok(json!({
            "mid": data.get("mid").cloned().unwrap_or(Value::Null),
            "uname": data.get("uname").cloned().unwrap_or(json!("")),
            "face": data.get("face").cloned().unwrap_or(json!("")),
        }))
    } else {
        Err("登录态已失效，请重新扫码登录".to_string())
    }
}

/// 申请扫码登录二维码：先取设备指纹，再向 passport 申请二维码。
#[tauri::command]
async fn qr_start(state: State<'_, AppState>) -> Result<Value, String> {
    let (spi, _) = get_json(
        "https://api.bilibili.com/x/frontend/finger/spi",
        None,
        "https://www.bilibili.com/",
    )
    .await?;
    let b3 = spi.pointer("/data/b_3").and_then(|v| v.as_str()).unwrap_or("");
    let b4 = spi.pointer("/data/b_4").and_then(|v| v.as_str()).unwrap_or("");
    let finger = merge_cookies(&[&format!("buvid3={b3}"), &format!("buvid4={b4}")]);

    let (body, set_cookies) = get_json(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
        Some(&finger),
        "https://passport.bilibili.com/",
    )
    .await?;
    let url = body
        .pointer("/data/url")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            format!(
                "申请二维码失败: {}",
                body.get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知错误")
            )
        })?;
    let key = body
        .pointer("/data/qrcode_key")
        .and_then(|v| v.as_str())
        .ok_or("申请二维码失败: 响应缺少 qrcode_key")?
        .to_string();
    let cookie = merge_cookies(&[&finger, &set_cookies.join("; ")]);

    let code = qrcode::QrCode::new(url.as_bytes()).map_err(|e| format!("生成二维码失败: {e}"))?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(260, 260)
        .dark_color(qrcode::render::svg::Color("#101828"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build();

    if let Ok(mut guard) = state.qr.lock() {
        *guard = Some(QrSession { key, cookie });
    }
    Ok(json!({ "url": url, "svg": svg }))
}

/// 轮询扫码状态。成功时捕获会话 Cookie 存本地并返回用户信息。
#[tauri::command]
async fn qr_poll(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let (key, cookie) = {
        let guard = state.qr.lock().map_err(|_| "内部状态锁失败".to_string())?;
        match guard.as_ref() {
            Some(s) => (s.key.clone(), s.cookie.clone()),
            None => {
                return Ok(json!({ "status": "expired", "message": "二维码已失效，请重新获取" }))
            }
        }
    };
    let url = format!(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key={key}&source=main-fe-header"
    );
    let (body, set_cookies) = get_json(&url, Some(&cookie), "https://passport.bilibili.com/").await?;
    let inner_code = body.pointer("/data/code").and_then(|v| v.as_i64()).unwrap_or(-1);
    let message = body
        .pointer("/data/message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    match inner_code {
        86101 => Ok(json!({ "status": "waiting", "message": "等待扫码…" })),
        86090 => Ok(json!({ "status": "scanned", "message": "已扫码，请在 B站 App 里确认登录" })),
        86038 => Ok(json!({ "status": "expired", "message": "二维码已过期，请重新获取" })),
        0 => {
            let session = merge_cookies(&[&cookie, &set_cookies.join("; ")]);
            if !session.contains("SESSDATA=") {
                return Ok(json!({ "status": "error", "message": "登录成功但未拿到会话信息，请重试" }));
            }
            let user = fetch_user(&session).await?;
            let record = json!({
                "cookie": session,
                "mid": user.get("mid").cloned().unwrap_or(Value::Null),
                "uname": user.get("uname").cloned().unwrap_or(json!("")),
                "face": user.get("face").cloned().unwrap_or(json!("")),
            });
            let path = app_file(&app, "session.json")?;
            std::fs::write(&path, record.to_string())
                .map_err(|e| format!("保存登录态失败: {e}"))?;
            if let Ok(mut guard) = state.qr.lock() {
                *guard = None;
            }
            Ok(json!({ "status": "success", "message": "登录成功", "user": user }))
        }
        other => Ok(json!({
            "status": "error",
            "message": format!("登录状态异常（code {other}）{message}"),
        })),
    }
}

/// 启动时恢复登录态。
#[tauri::command]
async fn session_status(app: AppHandle) -> Result<Value, String> {
    match session_cookie(&app) {
        Some(cookie) => match fetch_user(&cookie).await {
            Ok(user) => Ok(json!({ "loggedIn": true, "user": user })),
            Err(_) => Ok(json!({ "loggedIn": false })),
        },
        None => Ok(json!({ "loggedIn": false })),
    }
}

#[tauri::command]
fn logout(app: AppHandle) -> Result<Value, String> {
    if let Ok(path) = app_file(&app, "session.json") {
        let _ = std::fs::remove_file(path);
    }
    Ok(json!({ "ok": true }))
}

/// 列出某 UID 的收藏夹。带登录 Cookie 时含私密收藏夹。
#[tauri::command]
async fn list_folders(app: AppHandle, mid: i64) -> Result<Value, String> {
    let cookie = session_cookie(&app);
    let url = format!("https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid={mid}");
    let (body, _) = get_json(&url, cookie.as_deref(), "https://www.bilibili.com/").await?;
    let list = body.pointer("/data/list").cloned().unwrap_or(Value::Null);
    if list.is_null() {
        return Ok(json!({ "folders": [] }));
    }
    let folders: Vec<Value> = list
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    json!({
                        "id": f.get("id").cloned().unwrap_or(Value::Null),
                        "title": f.get("title").cloned().unwrap_or(json!("")),
                        "mediaCount": f.get("media_count").cloned().unwrap_or(json!(0)),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "folders": folders }))
}

/// 分页拉取一个收藏夹的全部条目，失效条目跳过并计数。
#[tauri::command]
async fn import_folder(app: AppHandle, fid: i64) -> Result<Value, String> {
    let cookie = session_cookie(&app);
    let mut items: Vec<Value> = Vec::new();
    let mut skipped: i64 = 0;
    let mut pn: i64 = 1;
    loop {
        let url = format!(
            "https://api.bilibili.com/x/v3/fav/resource/list?media_id={fid}&pn={pn}&ps=20&order=mtime&type=0&tid=0&platform=web"
        );
        let (body, _) = get_json(&url, cookie.as_deref(), "https://www.bilibili.com/").await?;
        let code = body.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
        if code != 0 {
            let msg = body.get("message").and_then(|v| v.as_str()).unwrap_or("未知错误");
            return Err(format!(
                "拉取收藏夹失败（code {code}）：{msg}。若是私密收藏夹，请先扫码登录"
            ));
        }
        let medias = body.pointer("/data/medias").cloned().unwrap_or(Value::Null);
        if let Some(arr) = medias.as_array() {
            for m in arr {
                let title = m.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let bvid = m.get("bvid").and_then(|v| v.as_str()).unwrap_or("");
                if title == "已失效视频" || bvid.is_empty() {
                    skipped += 1;
                    continue;
                }
                items.push(json!({
                    "bvid": bvid,
                    "title": title,
                    "cover": m.get("cover").cloned().unwrap_or(json!("")),
                    "upper": m.pointer("/upper/name").cloned().unwrap_or(json!("")),
                    "favTime": m.get("fav_time").cloned().unwrap_or(json!(0)),
                    "duration": m.get("duration").cloned().unwrap_or(json!(0)),
                    "intro": m.get("intro").cloned().unwrap_or(json!("")),
                }));
            }
        }
        let has_more = body
            .pointer("/data/has_more")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !has_more || pn >= 200 {
            break;
        }
        pn += 1;
    }
    Ok(json!({ "items": items, "skipped": skipped }))
}

/// 用系统浏览器打开原视频（只允许 B站视频页）。
#[tauri::command]
fn open_video(bvid: String) -> Result<Value, String> {
    if bvid.is_empty()
        || !bvid.chars().all(|c| c.is_ascii_alphanumeric())
        || !bvid.starts_with("BV")
    {
        return Err("无效的视频编号".to_string());
    }
    let url = format!("https://www.bilibili.com/video/{bvid}");
    // 安卓/iOS 不走 shell，前端用 opener 插件唤起 B站 App（bilibili://），失败兜底网页
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        return Ok(json!({ "ok": true, "url": url, "appUrl": format!("bilibili://video/{bvid}") }));
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        #[cfg(target_os = "windows")]
        let result = std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn();
        #[cfg(target_os = "macos")]
        let result = std::process::Command::new("open").arg(&url).spawn();
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        let result = std::process::Command::new("xdg-open").arg(&url).spawn();
        result.map_err(|e| format!("打开浏览器失败: {e}"))?;
        Ok(json!({ "ok": true, "url": url }))
    }
}

/// 前端整理状态持久化（JSON 字符串存 app data）。
#[tauri::command]
fn save_state(app: AppHandle, state: String) -> Result<Value, String> {
    let path = app_file(&app, "state.json")?;
    std::fs::write(&path, state).map_err(|e| format!("保存状态失败: {e}"))?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn load_state(app: AppHandle) -> Result<Value, String> {
    let path = app_file(&app, "state.json")?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(json!({ "state": text })),
        Err(_) => Ok(json!({ "state": null })),
    }
}

/// 前端据此区分桌面/移动布局（安卓隐藏自定义标题栏、现在看唤起 App）。
#[tauri::command]
fn platform() -> Value {
    json!({ "os": std::env::consts::OS })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            platform,
            qr_start,
            qr_poll,
            session_status,
            logout,
            list_folders,
            import_folder,
            open_video,
            save_state,
            load_state
        ])
        .run(tauri::generate_context!())
        .expect("error while running FavClear");
}
