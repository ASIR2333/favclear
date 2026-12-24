// 吃灰清仓 FavClear spike 主窗口逻辑（原生 JS，无构建步骤）
// 通过 withGlobalTauri 暴露的 window.__TAURI__ 调 Rust 命令、听 Rust 事件。
(function () {
  "use strict";

  var logEl = document.getElementById("log");
  var itemsEl = document.getElementById("items");
  var emptyEl = document.getElementById("empty");
  var statTotal = document.getElementById("stat-total");
  var statState = document.getElementById("stat-state");
  var resultNote = document.getElementById("result-note");
  var seen = Object.create(null);
  var total = 0;

  function log(msg) {
    var time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    logEl.textContent += "[" + time + "] " + msg + "\n";
    logEl.scrollTop = logEl.scrollHeight;
  }

  var tauri = window.__TAURI__;
  if (!tauri || !tauri.core) {
    log("未检测到 Tauri 环境：请用 npm run dev 启动，不要直接用浏览器打开这个文件。");
    return;
  }
  var invoke = tauri.core.invoke;
  var listen = tauri.event.listen;

  function call(cmd, args) {
    return invoke(cmd, args || {})
      .then(function (msg) { if (msg) log(msg); })
      .catch(function (err) { log("出错：" + err); });
  }

  document.getElementById("btn-login").addEventListener("click", function () {
    call("open_collector", { url: "https://passport.bilibili.com/login" });
  });

  document.getElementById("btn-fav").addEventListener("click", function () {
    var url = document.getElementById("fav-url").value.trim();
    if (!url) {
      log("先把你的收藏夹链接粘贴到输入框（登录后在 B站个人空间打开收藏夹，复制地址栏链接），或直接在收集窗口里手动进收藏夹页面。");
      return;
    }
    call("open_collector", { url: url });
  });

  document.getElementById("btn-start").addEventListener("click", function () {
    call("start_collect");
  });
  document.getElementById("btn-stop").addEventListener("click", function () {
    call("stop_collect");
  });
  document.getElementById("btn-clear").addEventListener("click", function () {
    seen = Object.create(null);
    total = 0;
    itemsEl.innerHTML = "";
    emptyEl.style.display = "";
    statTotal.textContent = "0";
    resultNote.textContent = "去重后的条目会出现在这里";
    log("列表已清空");
  });

  function addItems(items) {
    var added = 0;
    items.forEach(function (item) {
      if (!item || !item.bvid || seen[item.bvid]) return;
      seen[item.bvid] = true;
      total++;
      added++;
      var li = document.createElement("li");
      var img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      if (item.cover) img.src = item.cover;
      var meta = document.createElement("div");
      meta.className = "meta";
      var title = document.createElement("div");
      title.className = "title";
      title.textContent = item.title || item.bvid;
      title.title = title.textContent;
      var sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = item.bvid + " · " + (item.url || "");
      meta.appendChild(title);
      meta.appendChild(sub);
      var check = document.createElement("span");
      check.className = "check";
      check.textContent = "✓";
      li.appendChild(img);
      li.appendChild(meta);
      li.appendChild(check);
      itemsEl.appendChild(li);
    });
    if (added > 0) {
      emptyEl.style.display = "none";
      statTotal.textContent = String(total);
      resultNote.textContent = "已收集 " + total + " 条（去重后）";
      log("收到 " + added + " 条新条目，累计 " + total + " 条");
    }
  }

  listen("collect-items", function (event) {
    if (Array.isArray(event.payload)) addItems(event.payload);
  });

  var lastStatusText = "";
  listen("collect-status", function (event) {
    var p = event.payload || {};
    if (typeof p.message === "string") {
      log(p.message);
      return;
    }
    // 页面状态对象：{running, done, blocked, total, rounds, stableRounds, url, ...}
    var text;
    if (p.blocked) text = "已阻塞";
    else if (p.done) text = "已到底";
    else if (p.running) text = "收集中";
    else text = "已停止";
    statState.textContent = text;
    var detail =
      text +
      " · 页面累计 " + (p.total || 0) + " 条" +
      " · 第 " + (p.rounds || 0) + " 轮" +
      (p.blocked ? " · " + p.blocked : "");
    if (detail !== lastStatusText) {
      lastStatusText = detail;
      log(detail);
    }
  });

  log("主窗口就绪。先点「打开B站登录页」扫码登录，再打开收藏页点「开始收集」。");
})();
