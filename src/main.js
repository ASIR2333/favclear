// 吃灰清仓 FavClear 正式版前端（原生 JS，无构建步骤）
(function () {
  "use strict";
  var tauri = window.__TAURI__;
  if (!tauri || !tauri.core) {
    document.body.innerHTML = "<p style='padding:40px;font-family:sans-serif'>请在 FavClear 应用内打开，不要直接用浏览器打开这个文件。</p>";
    return;
  }
  var invoke = tauri.core.invoke;
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---------- 平台判断（安卓隐藏标题栏、现在看唤起 App） ---------- */
  var isMobile = false;
  var loginUrl = "";
  function openExternal(url) {
    if (tauri.opener && tauri.opener.openUrl) return tauri.opener.openUrl(url);
    return Promise.reject(new Error("opener unavailable"));
  }
  invoke("platform").then(function (r) {
    isMobile = r && (r.os === "android" || r.os === "ios");
    if (isMobile) {
      document.body.classList.add("mobile");
      $("qr-hint").textContent = "点下面按钮去 B站 App 里确认登录，不用扫自己屏幕的码。";
    }
  }).catch(function () {});

  /* ---------- 窗口控制（自定义标题栏，仅桌面） ---------- */
  var win = tauri.window && tauri.window.getCurrentWindow ? tauri.window.getCurrentWindow() : null;
  if (win) {
    $("win-min").addEventListener("click", function () { win.minimize(); });
    $("win-max").addEventListener("click", function () { win.toggleMaximize(); });
    $("win-close").addEventListener("click", function () { win.close(); });
    document.querySelector(".titlebar").addEventListener("dblclick", function (e) {
      if (!e.target.closest(".win-btn")) win.toggleMaximize();
    });
  }

  /* ---------- 状态 ---------- */
  var CAP = 30;
  var items = []; // {bvid,title,cover,upper,favTime,duration,cat,status,keptUntil}
  var user = null;
  var activeCat = "全部";
  var pollTimer = null;
  var toastTimer = null;

  var CATEGORIES = [
    ["编程开发", ["编程", "代码", "python", "java", "前端", "后端", "算法", "开发", "程序", "css", "html", "javascript", "rust", "c++", "linux", "git", "数据库", "ai", "人工智能", "大模型"]],
    ["剪辑创作", ["剪辑", "pr", "ae", "达芬奇", "调色", "拍摄", "摄影", "vlog", "后期", "字幕", "封面", "设计", "ps", "figma", "绘画", "插画"]],
    ["学习成长", ["学习", "教程", "入门", "课程", "考试", "考研", "英语", "数学", "物理", "历史", "读书", "笔记", "方法", "技巧", "干货", "知识"]],
    ["美食生活", ["美食", "做饭", "菜谱", "烹饪", "烘焙", "探店", "吃播", "家常菜"]],
    ["健身健康", ["健身", "减肥", "瑜伽", "跑步", "锻炼", "增肌", "健康", "养生"]],
    ["数码测评", ["测评", "开箱", "评测", "手机", "电脑", "笔记本", "耳机", "数码", "装机"]],
    ["游戏娱乐", ["游戏", "攻略", "实况", "电竞", "原神", "王者", "steam"]],
    ["音乐影视", ["音乐", "歌曲", "翻唱", "电影", "剧集", "动漫", "番剧", "纪录片"]]
  ];
  function classify(title, intro) {
    var text = (title + " " + (intro || "")).toLowerCase();
    for (var i = 0; i < CATEGORIES.length; i++) {
      var kws = CATEGORIES[i][1];
      for (var j = 0; j < kws.length; j++) {
        if (text.indexOf(kws[j].toLowerCase()) !== -1) return CATEGORIES[i][0];
      }
    }
    return "未分类";
  }

  function nowSec() { return Math.floor(Date.now() / 1000); }
  function staleDays(it) {
    if (!it.favTime) return 0;
    return Math.max(0, Math.floor((nowSec() - it.favTime) / 86400));
  }
  function refreshKept() {
    var changed = false;
    items.forEach(function (it) {
      if (it.status === "kept" && it.keptUntil && it.keptUntil <= nowSec()) {
        it.status = "pending"; it.keptUntil = 0; changed = true;
      }
    });
    return changed;
  }
  function pendingItems() { return items.filter(function (it) { return it.status === "pending"; }); }
  function weeklyItems() {
    return pendingItems().slice().sort(function (a, b) { return (a.favTime || 0) - (b.favTime || 0); }).slice(0, 3);
  }

  var saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      invoke("save_state", { state: JSON.stringify({ items: items }) }).catch(function () {});
    }, 300);
  }

  /* ---------- 提示 ---------- */
  function toast(msg, actionLabel, actionFn) {
    var el = $("toast");
    el.innerHTML = "<span>" + esc(msg) + "</span>" + (actionLabel ? "<button id='toast-btn'>" + esc(actionLabel) + "</button>" : "");
    el.classList.remove("hidden");
    if (actionLabel) $("toast-btn").addEventListener("click", function () { hideToast(); actionFn && actionFn(); });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 5000);
  }
  function hideToast() { $("toast").classList.add("hidden"); }

  var modalCb = null;
  function confirmModal(title, text, okLabel, cb) {
    $("modal-title").textContent = title;
    $("modal-text").textContent = text;
    $("modal-ok").textContent = okLabel || "确定";
    $("modal-mask").classList.remove("hidden");
    modalCb = cb;
  }
  $("modal-cancel").addEventListener("click", function () { $("modal-mask").classList.add("hidden"); modalCb = null; });
  $("modal-ok").addEventListener("click", function () {
    $("modal-mask").classList.add("hidden");
    var cb = modalCb; modalCb = null;
    if (cb) cb();
  });

  function setStatus(msg, kind) {
    var el = $("import-status");
    el.textContent = msg || "";
    el.className = "status-line" + (kind ? " " + kind : "");
  }

  /* ---------- 渲染 ---------- */
  function renderStats() {
    var pending = pendingItems().length;
    var opened = items.filter(function (it) { return it.status === "opened"; }).length;
    var total = items.filter(function (it) { return it.status !== "deleted"; }).length;
    var el = $("stat-unprocessed");
    el.textContent = pending;
    el.parentElement.classList.toggle("over", pending > CAP);
    var bar = $("cap-bar");
    bar.style.width = Math.min(100, pending / CAP * 100) + "%";
    bar.classList.toggle("over", pending > CAP);
    var note = $("cap-note");
    if (pending > CAP) {
      note.textContent = "已超上限 " + (pending - CAP) + " 条，先清仓再收藏";
      note.classList.add("over");
    } else {
      note.textContent = "未处理上限 30 条，超了先清仓再收藏";
      note.classList.remove("over");
    }
    $("stat-rate").textContent = total ? Math.round(opened / total * 100) + "%" : "0%";
    $("stat-opened").textContent = "已打开 " + opened + " / 共 " + total + " 条";
  }

  function itemHtml(it, mode) {
    var days = staleDays(it);
    var meta = "<span class='cat'>" + esc(it.cat) + "</span>";
    if (it.upper) meta += "<span>" + esc(it.upper) + "</span>";
    if (mode === "queue" || mode === "weekly") {
      meta += days >= 30
        ? "<span class='stale'>已吃灰 " + days + " 天</span>"
        : "<span>收藏于 " + days + " 天前</span>";
    }
    if (it.status === "kept" && it.keptUntil) {
      var left = Math.max(0, Math.ceil((it.keptUntil - nowSec()) / 86400));
      meta += "<span class='kept'>再留 " + left + " 天后回队列</span>";
    }
    var actions = "";
    if (mode === "weekly" || mode === "queue") {
      actions =
        "<button class='btn btn-primary btn-small' data-act='open' data-bvid='" + esc(it.bvid) + "'>现在看</button>" +
        "<button class='btn btn-ghost btn-small' data-act='keep' data-bvid='" + esc(it.bvid) + "'>再留30天</button>" +
        "<button class='btn btn-danger-ghost btn-small' data-act='del' data-bvid='" + esc(it.bvid) + "'>删除</button>";
    } else {
      var badge = it.status === "opened" ? "<span class='done-badge'>✓ 已打开</span>"
        : it.status === "kept" ? "<span class='done-badge'>已留待看</span>"
        : "<span class='done-badge deleted'>已删除</span>";
      actions = badge +
        (it.status !== "deleted" ? "<button class='btn btn-ghost btn-small' data-act='open' data-bvid='" + esc(it.bvid) + "'>现在看</button>" : "") +
        "<button class='btn btn-text btn-small' data-act='restore' data-bvid='" + esc(it.bvid) + "'>恢复</button>";
    }
    var cover = it.cover ? "<img class='item-cover' src='" + esc(it.cover) + "' alt='' referrerpolicy='no-referrer' loading='lazy' />"
      : "<div class='item-cover'></div>";
    return "<div class='item" + (mode === "done" ? " done" : "") + "'>" + cover +
      "<div class='item-main'><div class='item-title'>" + esc(it.title) + "</div>" +
      "<div class='item-meta'>" + meta + "</div></div>" +
      "<div class='item-actions'>" + actions + "</div></div>";
  }

  function render() {
    refreshKept();
    renderStats();
    var has = items.length > 0;
    $("organize-empty").classList.toggle("hidden", has);
    $("organize-body").classList.toggle("hidden", !has);
    if (!has) return;

    var cats = ["全部"];
    items.forEach(function (it) { if (cats.indexOf(it.cat) === -1) cats.push(it.cat); });
    if (cats.indexOf(activeCat) === -1) activeCat = "全部";
    $("cat-chips").innerHTML = cats.map(function (c) {
      var n = c === "全部" ? items.length : items.filter(function (it) { return it.cat === c; }).length;
      return "<button class='chip" + (c === activeCat ? " active" : "") + "' data-cat='" + esc(c) + "'>" + esc(c) + " " + n + "</button>";
    }).join("");

    function inCat(it) { return activeCat === "全部" || it.cat === activeCat; }
    var weekly = weeklyItems().filter(inCat);
    var weeklyIds = {};
    weeklyItems().forEach(function (it) { weeklyIds[it.bvid] = true; });
    var queue = pendingItems()
      .filter(function (it) { return !weeklyIds[it.bvid] && inCat(it); })
      .sort(function (a, b) { return (a.favTime || 0) - (b.favTime || 0); });
    var done = items.filter(function (it) { return it.status !== "pending" && inCat(it); });

    $("weekly-list").innerHTML = weekly.length
      ? weekly.map(function (it) { return itemHtml(it, "weekly"); }).join("")
      : "<div class='card empty'>本周 3 条已处理完，或当前分类下没有待看的。</div>";
    $("queue-count").textContent = "共 " + queue.length + " 条";
    $("queue-list").innerHTML = queue.length
      ? queue.map(function (it) { return itemHtml(it, "queue"); }).join("")
      : "<div class='card empty'>清仓队列空了，收藏夹很干净。</div>";
    $("done-list").innerHTML = done.length
      ? done.map(function (it) { return itemHtml(it, "done"); }).join("")
      : "<div class='card empty'>还没有处理记录。</div>";
  }

  document.addEventListener("click", function (e) {
    var chip = e.target.closest("[data-cat]");
    if (chip) { activeCat = chip.getAttribute("data-cat"); render(); return; }
    var btn = e.target.closest("[data-act]");
    if (!btn) return;
    var bvid = btn.getAttribute("data-bvid");
    var it = items.filter(function (x) { return x.bvid === bvid; })[0];
    if (!it) return;
    var act = btn.getAttribute("data-act");
    if (act === "open") {
      var markOpened = function (msg) {
        if (it.status === "pending" || it.status === "kept") it.status = "opened";
        persist(); render();
        toast(msg);
      };
      if (isMobile) {
        openExternal("bilibili://video/" + bvid).then(function () {
          markOpened("已唤起 B站 App，算你看过了");
        }).catch(function () {
          openExternal("https://www.bilibili.com/video/" + bvid).then(function () {
            markOpened("已用网页打开，算你看过了");
          }).catch(function (err) { toast("打开失败：" + err); });
        });
      } else {
        invoke("open_video", { bvid: bvid }).then(function () {
          markOpened("已在浏览器打开，算你看过了");
        }).catch(function (err) { toast("打开失败：" + err); });
      }
    } else if (act === "keep") {
      it.status = "kept";
      it.keptUntil = nowSec() + 30 * 86400;
      persist(); render();
      toast("再留 30 天，到期自动回清仓队列");
    } else if (act === "del") {
      it.status = "deleted";
      persist(); render();
      toast("已删除", "撤销", function () { it.status = "pending"; persist(); render(); });
    } else if (act === "restore") {
      it.status = "pending"; it.keptUntil = 0;
      persist(); render();
    }
  });

  /* ---------- 导入 ---------- */
  function mergeImported(newItems) {
    var byId = {};
    items.forEach(function (it) { byId[it.bvid] = it; });
    var added = 0;
    newItems.forEach(function (raw) {
      if (byId[raw.bvid]) return;
      var it = {
        bvid: raw.bvid, title: raw.title, cover: raw.cover || "",
        upper: raw.upper || "", favTime: raw.favTime || 0,
        duration: raw.duration || 0,
        cat: classify(raw.title, raw.intro),
        status: "pending", keptUntil: 0
      };
      items.push(it);
      byId[it.bvid] = it;
      added++;
    });
    return added;
  }

  function doImport(fids, label) {
    var pending = pendingItems().length;
    var firstImport = items.length === 0;
    function run() {
      $("collect-empty").classList.add("hidden");
      $("collect-body").classList.remove("hidden");
      var totalAdded = 0, totalSkipped = 0, doneCount = 0;
      setStatus("正在拉取" + label + "…");
      var chain = Promise.resolve();
      fids.forEach(function (fid) {
        chain = chain.then(function () {
          return invoke("import_folder", { fid: fid }).then(function (res) {
            totalAdded += mergeImported(res.items || []);
            totalSkipped += res.skipped || 0;
            doneCount++;
            $("collect-count").textContent = items.length;
            $("collect-bar").style.width = Math.round(doneCount / fids.length * 100) + "%";
            $("collect-note").textContent = "已完成 " + doneCount + " / " + fids.length + " 个收藏夹，新增 " + totalAdded + " 条" + (totalSkipped ? "，跳过失效 " + totalSkipped + " 条" : "");
            persist(); render();
          });
        });
      });
      chain.then(function () {
        setStatus("导入完成：新增 " + totalAdded + " 条" + (totalSkipped ? "，跳过失效 " + totalSkipped + " 条" : "") + "，已自动分类排好。", "ok");
        document.getElementById("step-organize").scrollIntoView({ behavior: "smooth" });
      }).catch(function (err) {
        setStatus(String(err), "error");
      });
    }
    if (!firstImport && pending > CAP) {
      confirmModal(
        "未处理已超上限",
        "你还有 " + pending + " 条未处理（上限 30 条）。先清仓再导入，还是仍然导入？",
        "仍然导入",
        run
      );
    } else {
      run();
    }
  }

  function renderFolders(folders, container, withCheckbox) {
    if (!folders.length) {
      container.innerHTML = "<p class='card-text'>没有找到收藏夹。未登录只能查公开收藏夹，私密的请先扫码登录。</p>";
      return;
    }
    container.innerHTML = folders.map(function (f) {
      if (withCheckbox) {
        return "<label class='folder-row'><input type='checkbox' class='folder-check' value='" + f.id + "' />" +
          "<span class='folder-title'>" + esc(f.title) + "</span>" +
          "<span class='folder-count'>" + f.mediaCount + " 条</span></label>";
      }
      return "<div class='folder-row'><span class='folder-title'>" + esc(f.title) + "</span>" +
        "<span class='folder-count'>" + f.mediaCount + " 条</span>" +
        "<button class='btn btn-ghost btn-small' data-import-fid='" + f.id + "'>导入</button></div>";
    }).join("");
    container.querySelectorAll("[data-import-fid]").forEach(function (b) {
      b.addEventListener("click", function () {
        doImport([Number(b.getAttribute("data-import-fid"))], "收藏夹");
      });
    });
    if (withCheckbox) {
      container.querySelectorAll(".folder-check").forEach(function (c) {
        c.addEventListener("change", updateImportBtn);
      });
      updateImportBtn();
    }
  }
  function updateImportBtn() {
    var n = document.querySelectorAll(".folder-check:checked").length;
    var btn = $("btn-import-folders");
    btn.disabled = n === 0;
    btn.textContent = n ? "导入选中的 " + n + " 个收藏夹" : "导入选中的收藏夹";
  }
  $("folders-all").addEventListener("change", function (e) {
    document.querySelectorAll(".folder-check").forEach(function (c) { c.checked = e.target.checked; });
    updateImportBtn();
  });
  $("btn-import-folders").addEventListener("click", function () {
    var fids = Array.prototype.map.call(
      document.querySelectorAll(".folder-check:checked"),
      function (c) { return Number(c.value); }
    );
    if (fids.length) doImport(fids, fids.length + " 个收藏夹");
  });

  /* ---------- 登录 ---------- */
  function showUser(u) {
    user = u;
    $("login-out").classList.add("hidden");
    $("login-in").classList.remove("hidden");
    $("user-name").textContent = u.uname || "";
    if (u.face) $("user-face").src = u.face;
    setStatus("正在列出你的收藏夹…");
    invoke("list_folders", { mid: Number(u.mid) }).then(function (res) {
      $("folders-box").classList.remove("hidden");
      renderFolders(res.folders || [], $("folders-list"), true);
      setStatus("已列出 " + (res.folders || []).length + " 个收藏夹（含私密），勾选后导入。", "ok");
    }).catch(function (err) { setStatus("列收藏夹失败：" + err, "error"); });
  }
  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  function startLogin() {
    $("btn-login").disabled = true;
    $("qr-box").classList.remove("hidden");
    $("qr-status").textContent = "正在申请二维码…";
    invoke("qr_start").then(function (res) {
      loginUrl = res.url || "";
      $("btn-qr-open-app").classList.toggle("hidden", !isMobile);
      $("qr-svg").innerHTML = res.svg;
      $("qr-status").textContent = "等待扫码…";
      stopPoll();
      pollTimer = setInterval(function () {
        invoke("qr_poll").then(function (r) {
          if (r.status === "waiting") $("qr-status").textContent = "等待扫码…";
          else if (r.status === "scanned") $("qr-status").textContent = "已扫码，请在 B站 App 里确认登录";
          else if (r.status === "expired") { stopPoll(); $("qr-status").textContent = "二维码已过期，点重新获取"; }
          else if (r.status === "success") {
            stopPoll();
            $("qr-box").classList.add("hidden");
            $("btn-login").disabled = false;
            toast("登录成功");
            showUser(r.user);
          } else {
            $("qr-status").textContent = r.message || "登录异常，请重试";
          }
        }).catch(function () {
          $("qr-status").textContent = "轮询失败，正在重试…";
        });
      }, 2000);
    }).catch(function (err) {
      $("btn-login").disabled = false;
      $("qr-status").textContent = "申请二维码失败：" + err;
    });
  }
  $("btn-login").addEventListener("click", startLogin);
  $("btn-qr-open-app").addEventListener("click", function () {
    if (!loginUrl) { toast("二维码还没准备好，稍等一下"); return; }
    openExternal(loginUrl).catch(function () { toast("唤起 B站 App 失败，请用另一台设备扫码"); });
  });
  $("btn-qr-refresh").addEventListener("click", function () { stopPoll(); startLogin(); });
  $("btn-qr-cancel").addEventListener("click", function () {
    stopPoll();
    $("qr-box").classList.add("hidden");
    $("btn-login").disabled = false;
  });
  $("btn-logout").addEventListener("click", function () {
    invoke("logout").then(function () {
      user = null;
      $("login-in").classList.add("hidden");
      $("folders-box").classList.add("hidden");
      $("login-out").classList.remove("hidden");
      setStatus("已退出登录，登录态已清除。已导入的收藏保留。", "ok");
    });
  });

  /* ---------- 链接 / UID ---------- */
  $("btn-link").addEventListener("click", function () {
    var v = $("link-input").value.trim();
    if (!v) { setStatus("先粘贴收藏夹链接或输入 UID", "error"); return; }
    var fidMatch = v.match(/[?&](?:fid|ml)=(\d+)/) || v.match(/favlist\?[^#]*?(\d{5,})/);
    if (/^\d+$/.test(v)) {
      setStatus("正在查询 UID " + v + " 的公开收藏夹…");
      invoke("list_folders", { mid: Number(v) }).then(function (res) {
        renderFolders(res.folders || [], $("link-folders"), false);
        setStatus((res.folders || []).length ? "点收藏夹右侧的导入即可。" : "没查到公开收藏夹，私密的请扫码登录后导入。", (res.folders || []).length ? "ok" : "error");
      }).catch(function (err) { setStatus("查询失败：" + err, "error"); });
    } else if (fidMatch) {
      doImport([Number(fidMatch[1])], "收藏夹");
    } else if (/b23\.tv/.test(v)) {
      setStatus("短链暂时解析不了，请在 B站打开后复制完整收藏夹链接，或扫码登录直接导入。", "error");
    } else {
      setStatus("没认出这个链接。请粘贴收藏夹链接（含 fid 参数），或直接输入 UID。", "error");
    }
  });
  $("link-input").addEventListener("keydown", function (e) {
    if (e.key === "Enter") $("btn-link").click();
  });

  /* ---------- 启动 ---------- */
  invoke("load_state").then(function (res) {
    if (res && res.state) {
      try {
        var parsed = JSON.parse(res.state);
        if (parsed && Array.isArray(parsed.items)) items = parsed.items;
      } catch (e) { /* 状态损坏则从空开始 */ }
    }
    if (refreshKept()) persist();
    render();
    if (items.length) {
      $("collect-empty").classList.add("hidden");
      $("collect-body").classList.remove("hidden");
      $("collect-count").textContent = items.length;
      $("collect-bar").style.width = "100%";
      $("collect-note").textContent = "已恢复上次导入的 " + items.length + " 条";
    }
  }).catch(function () { render(); });

  invoke("session_status").then(function (res) {
    if (res && res.loggedIn && res.user) showUser(res.user);
  }).catch(function () {});
})();
