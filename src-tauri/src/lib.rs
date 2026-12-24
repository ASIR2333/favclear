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
    #[cfg(all(
        not(target_os = "windows"),
        not(target_os = "macos"),
        not(target_os = "android"),
        not(target_os = "ios")
    ))]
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

fn valid_bvid(bvid: &str) -> bool {
    !bvid.is_empty()
        && bvid.len() <= 20
        && bvid.chars().all(|c| c.is_ascii_alphanumeric())
        && bvid.starts_with("BV")
}

/// 补取单个视频的分区（tname/tid）与自带标签。失败返回 ok:false，不阻塞导入。
/// 并发与节流由前端控制（4 路并行调用本命令）。
#[tauri::command]
async fn fetch_meta(app: AppHandle, bvid: String) -> Result<Value, String> {
    if !valid_bvid(&bvid) {
        return Ok(json!({ "bvid": bvid, "ok": false }));
    }
    let cookie = session_cookie(&app);
    let referer = format!("https://www.bilibili.com/video/{bvid}");
    let mut tname = String::new();
    let mut tid: i64 = 0;
    let mut tags: Vec<String> = Vec::new();
    let view_url = format!("https://api.bilibili.com/x/web-interface/view?bvid={bvid}");
    if let Ok((body, _)) = get_json(&view_url, cookie.as_deref(), &referer).await {
        if body.get("code").and_then(|v| v.as_i64()) == Some(0) {
            tname = body
                .pointer("/data/tname")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            tid = body.pointer("/data/tid").and_then(|v| v.as_i64()).unwrap_or(0);
        }
    }
    let tag_url = format!("https://api.bilibili.com/x/tag/archive/tags?bvid={bvid}");
    if let Ok((body, _)) = get_json(&tag_url, cookie.as_deref(), &referer).await {
        if body.get("code").and_then(|v| v.as_i64()) == Some(0) {
            if let Some(arr) = body.get("data").and_then(|v| v.as_array()) {
                for t in arr {
                    if let Some(name) = t.get("tag_name").and_then(|v| v.as_str()) {
                        let name = name.trim();
                        if !name.is_empty() && tags.len() < 12 {
                            tags.push(name.to_string());
                        }
                    }
                }
            }
        }
    }
    let ok = !tname.is_empty() || !tags.is_empty();
    Ok(json!({ "bvid": bvid, "ok": ok, "tname": tname, "tid": tid, "tags": tags }))
}

/// AI 分类（BYOK）：本地直连用户配置的 OpenAI 兼容服务商，不经任何自有服务器。
/// API Key 由前端从本地状态传入，只用于本次请求头，不落日志。
#[tauri::command]
async fn ai_chat(
    base_url: String,
    api_key: String,
    model: String,
    system: String,
    user: String,
) -> Result<Value, String> {
    let base = base_url.trim().trim_end_matches('/');
    let local_http = base.starts_with("http://localhost") || base.starts_with("http://127.0.0.1");
    if !base.starts_with("https://") && !local_http {
        return Err("Base URL 必须是 https 地址（本地服务可用 http://localhost）".to_string());
    }
    if api_key.trim().is_empty() {
        return Err("还没填 API Key".to_string());
    }
    if model.trim().is_empty() {
        return Err("还没填模型名".to_string());
    }
    let url = format!("{base}/chat/completions");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", api_key.trim()))
        .header("Content-Type", "application/json")
        .json(&json!({
            "model": model.trim(),
            "temperature": 0,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user }
            ]
        }))
        .send()
        .await
        .map_err(|e| format!("请求 AI 服务商失败: {e}"))?;
    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 AI 响应失败（HTTP {status}）: {e}"))?;
    if !status.is_success() {
        let msg = body
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("未知错误");
        return Err(format!("AI 服务商返回 HTTP {status}：{msg}"));
    }
    let content = body
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .ok_or("AI 响应里没有内容")?
        .to_string();
    Ok(json!({ "content": content }))
}

/// 解析抖音分享链接：跟随短链跳转，尽量取标题/封面。失败不阻塞，返回已知的 id/url。
#[tauri::command]
async fn resolve_douyin(url: String) -> Result<Value, String> {
    let u = url.trim();
    let host_ok = u.starts_with("https://v.douyin.com/")
        || u.starts_with("https://www.douyin.com/")
        || u.starts_with("https://www.iesdouyin.com/");
    if !host_ok {
        return Err("只支持抖音链接（v.douyin.com / www.douyin.com）".to_string());
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;
    let resp = client
        .get(u)
        .header("Accept", "text/html,application/xhtml+xml")
        .send()
        .await
        .map_err(|e| format!("打开抖音链接失败: {e}"))?;
    let final_url = resp.url().to_string();
    let id = extract_douyin_id(&final_url).or_else(|| extract_douyin_id(u));
    let html = resp.text().await.unwrap_or_default();
    let title = og_meta(&html, "og:title").unwrap_or_default();
    let cover = og_meta(&html, "og:image").unwrap_or_default();
    Ok(json!({
        "id": id.unwrap_or_default(),
        "url": final_url,
        "title": title,
        "cover": cover,
    }))
}

fn extract_douyin_id(url: &str) -> Option<String> {
    for marker in ["/video/", "/note/", "modal_id=", "aweme_id="] {
        if let Some(pos) = url.find(marker) {
            let rest = &url[pos + marker.len()..];
            let id: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if id.len() >= 10 {
                return Some(id);
            }
        }
    }
    None
}

fn og_meta(html: &str, prop: &str) -> Option<String> {
    let needle = format!("property=\"{prop}\"");
    let pos = html.find(&needle)?;
    let tail = &html[pos..];
    let cpos = tail.find("content=\"")? + "content=\"".len();
    let rest = &tail[cpos..];
    let end = rest.find('"')?;
    let v = rest[..end].trim().to_string();
    if v.is_empty() {
        None
    } else {
        Some(v.replace("&amp;", "&").replace("&quot;", "\""))
    }
}

/// 抖音收集脚本：注入抖音官方网页，慢速自动滚动、增量收集收藏条目。
/// 只读页面上已渲染的链接/标题/封面，不碰账号密码；验证码/登录失效停下交还用户。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const DOUYIN_COLLECTOR_JS: &str = r###"
(function () {
  if (window.__favclearDouyin) return;
  var state = { queue: [], seen: {}, status: "idle", message: "", running: false, rounds: 0, still: 0, lastCount: 0, lastHeight: 0 };
  function clean(s) { return (s || "").replace(/\s+/g, " ").trim(); }
  function scan() {
    var added = 0;
    var links = document.querySelectorAll('a[href*="/video/"], a[href*="/note/"]');
    links.forEach(function (a) {
      var m = (a.getAttribute("href") || "").match(/\/(?:video|note)\/(\d{10,})/);
      if (!m || state.seen[m[1]]) return;
      var img = a.querySelector("img");
      var title = clean(img && img.alt) || clean(a.innerText).slice(0, 120);
      var card = a.closest("li") || a.parentElement;
      if (!title && card) title = clean(card.innerText).slice(0, 120);
      if (!title) return;
      state.seen[m[1]] = true;
      state.queue.push({
        id: m[1],
        title: title,
        cover: img ? (img.src || "") : "",
        url: "https://www.douyin.com/video/" + m[1]
      });
      added++;
    });
    return added;
  }
  function blocked() {
    var t = document.body ? document.body.innerText : "";
    if (/验证码|滑块|安全验证|请完成验证/.test(t)) return "页面出现验证码，已停止收集，请手动完成验证后再点开始收集";
    if (/扫码登录|手机号登录|验证码登录/.test(t) && !document.querySelector('a[href*="/video/"]')) return "还没登录，请先扫码登录抖音，再进入收藏页点开始收集";
    return "";
  }
  function scrollStep() {
    if (!state.running) return;
    var msg = blocked();
    if (msg) { state.running = false; state.status = "blocked"; state.message = msg; render(); return; }
    var added = scan();
    var h = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
    var total = Object.keys(state.seen).length;
    if (added === 0 && total === state.lastCount && h === state.lastHeight) state.still++;
    else state.still = 0;
    state.lastCount = total; state.lastHeight = h;
    state.rounds++;
    if (state.still >= 3) {
      state.running = false; state.status = "done";
      state.message = "已到底，共收集 " + total + " 条，已回传 FavClear";
      render(); return;
    }
    if (state.rounds >= 400) {
      state.running = false; state.status = "done";
      state.message = "已达滚动上限，共收集 " + total + " 条";
      render(); return;
    }
    window.scrollBy(0, Math.round(window.innerHeight * 0.85));
    var scrollers = document.querySelectorAll("div");
    for (var i = 0; i < scrollers.length; i++) {
      var el = scrollers[i];
      if (el.scrollHeight > el.clientHeight + 200 && el.clientHeight > window.innerHeight * 0.5) {
        el.scrollTop += Math.round(el.clientHeight * 0.85);
      }
    }
    state.message = "正在收集…已找到 " + total + " 条（第 " + state.rounds + " 轮）";
    render();
    setTimeout(scrollStep, 900 + Math.random() * 700);
  }
  var panel = null;
  function render() {
    if (!panel) return;
    var el = panel.querySelector(".fc-msg");
    if (el) el.textContent = state.message || "登录后进入「我的收藏」，点开始收集";
    var btn = panel.querySelector(".fc-start");
    if (btn) btn.textContent = state.running ? "停止收集" : "开始收集";
  }
  function mount() {
    if (!document.body || document.getElementById("favclear-panel")) return;
    panel = document.createElement("div");
    panel.id = "favclear-panel";
    panel.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483647;background:#14263e;color:#fff;border-radius:14px;padding:16px 18px;width:280px;font-family:sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.35)";
    panel.innerHTML = "<div style='font-weight:700;font-size:15px;margin-bottom:6px'>★ 吃灰清仓 FavClear</div>" +
      "<div class='fc-msg' style='font-size:13px;line-height:1.6;opacity:.9;margin-bottom:12px'>登录后进入「我的收藏」，点开始收集</div>" +
      "<button class='fc-start' style='width:100%;padding:10px;border:none;border-radius:9px;background:#f5b921;color:#2b1f00;font-weight:700;font-size:14px;cursor:pointer'>开始收集</button>" +
      "<a href='https://www.douyin.com/user/self?showTab=favorite_collection' style='display:block;text-align:center;margin-top:10px;color:#f5b921;font-size:13px;text-decoration:none'>去我的收藏页 →</a>";
    document.body.appendChild(panel);
    panel.querySelector(".fc-start").addEventListener("click", function () {
      if (state.running) {
        state.running = false; state.status = "stopped";
        state.message = "已停止，已收集 " + Object.keys(state.seen).length + " 条";
        render(); return;
      }
      state.running = true; state.status = "running"; state.still = 0; state.rounds = 0;
      state.message = "正在收集…";
      render(); scrollStep();
    });
    render();
  }
  window.__favclearDouyin = {
    drain: function () {
      var items = state.queue; state.queue = [];
      return JSON.stringify({ items: items, status: state.status, message: state.message, total: Object.keys(state.seen).length });
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
  setInterval(mount, 2000);
})();
"###;

/// 桌面端打开抖音官方网页收集窗口（独立登录态目录，不给远程页面任何 IPC 权限）。
#[tauri::command]
fn open_douyin_collector(app: AppHandle) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = &app;
        return Err("安卓端暂不支持应用内抖音收集，请用下方粘贴分享链接导入".to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if let Some(win) = app.get_webview_window("douyin") {
            let _ = win.show();
            let _ = win.set_focus();
            return Ok(json!({ "ok": true, "reused": true }));
        }
        let profile = app_file(&app, "douyin-profile")?;
        let url: tauri::Url = "https://www.douyin.com/user/self?showTab=favorite_collection"
            .parse()
            .map_err(|e| format!("抖音地址无效: {e}"))?;
        tauri::WebviewWindowBuilder::new(&app, "douyin", tauri::WebviewUrl::External(url))
            .title("抖音收藏收集 · 吃灰清仓 FavClear")
            .inner_size(1180.0, 820.0)
            .user_agent(UA)
            .data_directory(profile)
            .initialization_script(DOUYIN_COLLECTOR_JS)
            .build()
            .map_err(|e| format!("打开抖音收集窗口失败: {e}"))?;
        Ok(json!({ "ok": true, "reused": false }))
    }
}

/// 主窗口轮询取回抖音收集结果（eval 读页面队列，远程页面无 IPC）。
#[tauri::command]
async fn douyin_drain(app: AppHandle) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = &app;
        return Ok(json!({ "open": false, "items": [], "status": "unsupported" }));
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let win = match app.get_webview_window("douyin") {
            Some(w) => w,
            None => return Ok(json!({ "open": false, "items": [], "status": "closed" })),
        };
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        win.eval_with_callback(
            "window.__favclearDouyin ? window.__favclearDouyin.drain() : JSON.stringify({items:[],status:'loading',message:'页面加载中…',total:0})",
            move |result| {
                let _ = tx.send(result);
            },
        )
        .map_err(|e| format!("读取抖音收集结果失败: {e}"))?;
        let raw = tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(std::time::Duration::from_secs(3))
                .unwrap_or_else(|_| "{}".to_string())
        })
        .await
        .map_err(|e| format!("读取抖音收集结果失败: {e}"))?;
        // eval 返回值是 JSON 编码的字符串，drain 本身又返回 JSON 字符串，需解两层
        let inner: String = serde_json::from_str(&raw).unwrap_or(raw);
        let mut parsed: Value = serde_json::from_str(&inner).unwrap_or_else(|_| json!({}));
        if let Some(obj) = parsed.as_object_mut() {
            obj.insert("open".to_string(), json!(true));
        }
        Ok(parsed)
    }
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
            load_state,
            fetch_meta,
            ai_chat,
            resolve_douyin,
            open_douyin_collector,
            douyin_drain
        ])
        .run(tauri::generate_context!())
        .expect("error while running FavClear");
}
