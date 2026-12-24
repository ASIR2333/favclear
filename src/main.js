// 吃灰清仓 FavClear 前端（原生 JS，无构建步骤）
// 分类以视频自带信息为准：B站分区(tname)为主分类、标签+标题细化子分类；
// 无分区才退回标题/话题关键词。可选 AI（BYOK）结合标题+分区+标签重分类。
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
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ---------- 平台判断 ---------- */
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
      $("douyin-hint").textContent = "安卓端暂不支持应用内打开抖音收集，请用下方粘贴分享文本导入：在抖音里点分享→复制链接，粘到下面即可，多条可以一起粘。";
      $("btn-douyin-collect").classList.add("hidden");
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
  // item: {id, platform, bvid, title, cover, upper, favTime, duration,
  //        tname, tid, tags[], cat, sub, catSource, url, status, keptUntil}
  var items = [];
  var user = null;
  var activeCat = "全部";
  var pollTimer = null;
  var toastTimer = null;
  var ai = { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "", model: "gpt-4o-mini" };

  /* ---------- 分类：分区为主，标签/标题细化 ---------- */
  var PARTITIONS = ["动画", "番剧", "国创", "音乐", "舞蹈", "游戏", "知识", "科技", "运动", "汽车",
    "生活", "美食", "动物圈", "鬼畜", "时尚", "资讯", "娱乐", "影视", "纪录片", "电影", "电视剧"];
  // 子分类细化：标签/标题命中即标子分类（不改变主分类）
  var SUB_RULES = [
    ["编程开发", ["编程", "代码", "python", "java", "前端", "后端", "算法", "程序员", "css", "html", "javascript", "rust", "c++", "linux", "git", "数据库", "爬虫", "开发"]],
    ["AI", ["ai", "人工智能", "大模型", "chatgpt", "gpt", "机器学习", "深度学习", "aigc", "智能体"]],
    ["学习考试", ["学习", "教程", "入门", "课程", "考试", "考研", "英语", "数学", "物理", "化学", "历史", "读书", "笔记", "四六级", "公务员"]],
    ["科普", ["科普", "冷知识", "原理", "为什么", "揭秘", "涨知识"]],
    ["剪辑创作", ["剪辑", "pr", "ae", "达芬奇", "调色", "拍摄", "摄影", "vlog", "后期", "字幕", "封面", "运镜"]],
    ["设计绘画", ["设计", "ps", "figma", "绘画", "插画", "板绘", "ui", "排版", "字体"]],
    ["数码测评", ["测评", "开箱", "评测", "手机", "电脑", "笔记本", "耳机", "数码", "装机", "显卡", "相机"]],
    ["美食做法", ["美食", "做饭", "菜谱", "烹饪", "烘焙", "家常菜", "下饭", "探店", "吃播"]],
    ["健身健康", ["健身", "减肥", "瑜伽", "跑步", "锻炼", "增肌", "健康", "养生", "体态"]],
    ["游戏攻略", ["攻略", "实况", "电竞", "原神", "王者荣耀", "steam", "通关", "boss"]],
    ["音乐翻唱", ["翻唱", "歌曲", "钢琴", "吉他", "唱歌", "bgm", "纯音乐"]],
    ["影视解说", ["解说", "影评", "电影解说", "电视剧", "美剧", "韩剧"]],
    ["搞笑", ["搞笑", "沙雕", "整活", "名场面", "鬼畜"]],
    ["萌宠", ["猫", "狗", "萌宠", "宠物", "熊猫"]],
    ["旅行", ["旅行", "旅游", "自驾", "攻略游", "打卡", "城市"]],
    ["财经", ["财经", "股票", "基金", "投资", "赚钱", "副业", "商业"]],
    ["情感", ["情感", "恋爱", "心理", "治愈", "人生", "成长"]]
  ];
  // 无分区时的退回规则：关键词 -> 主分类（与分区名对齐）
  var FALLBACK_RULES = [
    ["知识", ["编程", "代码", "python", "java", "学习", "教程", "课程", "考试", "科普", "历史", "数学", "英语", "读书", "ai", "人工智能", "大模型", "算法", "开发"]],
    ["科技", ["测评", "开箱", "手机", "电脑", "数码", "装机", "显卡", "软件", "工具", "app"]],
    ["美食", ["美食", "做饭", "菜谱", "烹饪", "烘焙", "探店", "吃播", "家常菜"]],
    ["运动", ["健身", "减肥", "瑜伽", "跑步", "锻炼", "增肌", "篮球", "足球"]],
    ["游戏", ["游戏", "攻略", "实况", "电竞", "原神", "王者", "steam"]],
    ["音乐", ["音乐", "歌曲", "翻唱", "钢琴", "吉他", "唱歌"]],
    ["影视", ["电影", "电视剧", "解说", "影评", "纪录片", "美剧", "韩剧"]],
    ["动画", ["动漫", "番剧", "动画", "二次元"]],
    ["生活", ["vlog", "日常", "生活", "旅行", "旅游", "家居", "装修", "萌宠", "猫", "狗"]],
    ["娱乐", ["搞笑", "沙雕", "整活", "综艺", "明星"]],
    ["时尚", ["穿搭", "美妆", "化妆", "护肤", "时尚"]],
    ["汽车", ["汽车", "开车", "新能源车", "试驾"]]
  ];
  function matchRules(rules, text) {
    var t = (" " + text + " ").toLowerCase();
    for (var i = 0; i < rules.length; i++) {
      var kws = rules[i][1];
      for (var j = 0; j < kws.length; j++) {
        if (t.indexOf(kws[j].toLowerCase()) !== -1) return rules[i][0];
      }
    }
    return "";
  }
  function hashtagsOf(title) {
    var out = [];
    var re = /#([^\s#，。！？、,.!?;；:：]+)/g, m;
    while ((m = re.exec(title || "")) !== null) out.push(m[1]);
    return out;
  }
  // 给一条重新算分类（AI 分类的条目除非 force 不覆盖）
  function classifyItem(it, force) {
    if (it.catSource === "ai" && !force) return;
    var tags = it.tags || [];
    var text = it.title + " " + tags.join(" ");
    it.sub = matchRules(SUB_RULES, text);
    if (it.tname) {
      it.cat = it.tname;
      it.catSource = "partition";
    } else {
      var fb = matchRules(FALLBACK_RULES, text);
      it.cat = fb || "未分类";
      it.catSource = fb ? (it.platform === "douyin" ? "hashtag" : "title") : "none";
    }
  }
  function basisText(it) {
    var parts = [];
    if (it.catSource === "ai") parts.push("AI 分类");
    else if (it.catSource === "partition") parts.push("分区「" + it.tname + "」");
    else if (it.catSource === "hashtag") parts.push("话题/标题");
    else if (it.catSource === "title") parts.push("标题关键词");
    if (it.tags && it.tags.length) parts.push("标签 " + it.tags.slice(0, 3).join(" / "));
    return parts.join(" · ");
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
      invoke("save_state", { state: JSON.stringify({ items: items, ai: ai }) }).catch(function () {});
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
    var catLabel = it.cat + (it.sub && it.sub !== it.cat ? " · " + it.sub : "");
    var meta = "<span class='platform " + esc(it.platform) + "'>" + (it.platform === "douyin" ? "抖音" : "B站") + "</span>";
    meta += "<span class='cat'>" + esc(catLabel) + "</span>";
    var basis = basisText(it);
    if (basis) meta += "<span class='" + (it.catSource === "ai" ? "src-ai" : "basis") + "'>" + esc(basis) + "</span>";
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
        "<button class='btn btn-primary btn-small' data-act='open' data-id='" + esc(it.id) + "'>现在看</button>" +
        "<button class='btn btn-ghost btn-small' data-act='keep' data-id='" + esc(it.id) + "'>再留30天</button>" +
        "<button class='btn btn-danger-ghost btn-small' data-act='del' data-id='" + esc(it.id) + "'>删除</button>";
    } else {
      var badge = it.status === "opened" ? "<span class='done-badge'>✓ 已打开</span>"
        : it.status === "kept" ? "<span class='done-badge'>已留待看</span>"
        : "<span class='done-badge deleted'>已删除</span>";
      actions = badge +
        (it.status !== "deleted" ? "<button class='btn btn-ghost btn-small' data-act='open' data-id='" + esc(it.id) + "'>现在看</button>" : "") +
        "<button class='btn btn-text btn-small' data-act='restore' data-id='" + esc(it.id) + "'>恢复</button>";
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

    var counts = {};
    items.forEach(function (it) { counts[it.cat] = (counts[it.cat] || 0) + 1; });
    var cats = Object.keys(counts).sort(function (a, b) {
      var ia = PARTITIONS.indexOf(a), ib = PARTITIONS.indexOf(b);
      if (a === "未分类") return 1;
      if (b === "未分类") return -1;
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return counts[b] - counts[a];
    });
    if (activeCat !== "全部" && !counts[activeCat]) activeCat = "全部";
    $("cat-chips").innerHTML = ["全部"].concat(cats).map(function (c) {
      var n = c === "全部" ? items.length : counts[c];
      return "<button class='chip" + (c === activeCat ? " active" : "") + "' data-cat='" + esc(c) + "'>" + esc(c) + " " + n + "</button>";
    }).join("");

    function inCat(it) { return activeCat === "全部" || it.cat === activeCat; }
    var weeklyAll = weeklyItems();
    var weekly = weeklyAll.filter(inCat);
    var weeklyIds = {};
    weeklyAll.forEach(function (it) { weeklyIds[it.id] = true; });
    var queue = pendingItems()
      .filter(function (it) { return !weeklyIds[it.id] && inCat(it); })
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

  function openItem(it) {
    var markOpened = function (msg) {
      if (it.status === "pending" || it.status === "kept") it.status = "opened";
      persist(); render();
      toast(msg);
    };
    if (it.platform === "douyin") {
      var vid = it.id.replace(/^douyin:/, "");
      var web = it.url || ("https://www.douyin.com/video/" + vid);
      if (isMobile && /^\d+$/.test(vid)) {
        openExternal("snssdk1128://aweme/detail/" + vid).then(function () {
          markOpened("已唤起抖音 App，算你看过了");
        }).catch(function () {
          openExternal(web).then(function () { markOpened("已用网页打开，算你看过了"); })
            .catch(function (err) { toast("打开失败：" + err); });
        });
      } else {
        openExternal(web).then(function () { markOpened("已打开抖音视频，算你看过了"); })
          .catch(function (err) { toast("打开失败：" + err); });
      }
      return;
    }
    if (isMobile) {
      openExternal("bilibili://video/" + it.bvid).then(function () {
        markOpened("已唤起 B站 App，算你看过了");
      }).catch(function () {
        openExternal("https://www.bilibili.com/video/" + it.bvid).then(function () {
          markOpened("已用网页打开，算你看过了");
        }).catch(function (err) { toast("打开失败：" + err); });
      });
    } else {
      invoke("open_video", { bvid: it.bvid }).then(function () {
        markOpened("已在浏览器打开，算你看过了");
      }).catch(function (err) { toast("打开失败：" + err); });
    }
  }

  document.addEventListener("click", function (e) {
    var chip = e.target.closest("[data-cat]");
    if (chip) { activeCat = chip.getAttribute("data-cat"); render(); return; }
    var btn = e.target.closest("[data-act]");
    if (!btn) return;
    var id = btn.getAttribute("data-id");
    var it = items.filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    var act = btn.getAttribute("data-act");
    if (act === "open") openItem(it);
    else if (act === "keep") {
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

  /* ---------- 补分区/标签（4 路并发 + 节流，失败跳过） ---------- */
  var enriching = false;
  function enrichMeta(list, onProgress) {
    var targets = list.filter(function (it) {
      return it.platform === "bilibili" && it.bvid && !it.metaDone;
    });
    if (!targets.length) return Promise.resolve(0);
    var idx = 0, done = 0, got = 0;
    function worker() {
      if (idx >= targets.length) return Promise.resolve();
      var it = targets[idx++];
      return invoke("fetch_meta", { bvid: it.bvid }).then(function (res) {
        if (res && res.ok) {
          it.tname = res.tname || "";
          it.tid = res.tid || 0;
          it.tags = res.tags || [];
          got++;
        }
        it.metaDone = true;
        classifyItem(it, false);
      }).catch(function () {
        it.metaDone = true;
      }).then(function () {
        done++;
        if (onProgress) onProgress(done, targets.length);
        return sleep(120).then(worker);
      });
    }
    var workers = [];
    for (var i = 0; i < Math.min(4, targets.length); i++) workers.push(worker());
    return Promise.all(workers).then(function () { return got; });
  }
  function showCollect(count, pct, note) {
    $("collect-empty").classList.add("hidden");
    $("collect-body").classList.remove("hidden");
    $("collect-count").textContent = count;
    if (pct != null) $("collect-bar").style.width = pct + "%";
    if (note) $("collect-note").textContent = note;
  }

  /* ---------- B站导入 ---------- */
  function mergeImported(newItems) {
    var byId = {};
    items.forEach(function (it) { byId[it.id] = it; });
    var addedItems = [];
    newItems.forEach(function (raw) {
      var id = "bilibili:" + raw.bvid;
      if (byId[id]) return;
      var it = {
        id: id, platform: "bilibili", bvid: raw.bvid, title: raw.title,
        cover: raw.cover || "", upper: raw.upper || "", favTime: raw.favTime || 0,
        duration: raw.duration || 0, tname: "", tid: 0, tags: [], metaDone: false,
        cat: "未分类", sub: "", catSource: "none", url: "",
        status: "pending", keptUntil: 0
      };
      classifyItem(it, false);
      items.push(it);
      byId[id] = it;
      addedItems.push(it);
    });
    return addedItems;
  }

  function guardCap(run) {
    var pending = pendingItems().length;
    if (items.length > 0 && pending > CAP) {
      confirmModal(
        "未处理已超上限",
        "你还有 " + pending + " 条未处理（上限 30 条）。先清仓再导入，还是仍然导入？",
        "仍然导入",
        run
      );
    } else run();
  }

  function doImport(fids, label) {
    guardCap(function () {
      var addedItems = [], totalSkipped = 0, doneCount = 0;
      setStatus("正在拉取" + label + "…");
      showCollect(items.length, 0, "正在拉取收藏夹…");
      var chain = Promise.resolve();
      fids.forEach(function (fid) {
        chain = chain.then(function () {
          return invoke("import_folder", { fid: fid }).then(function (res) {
            addedItems = addedItems.concat(mergeImported(res.items || []));
            totalSkipped += res.skipped || 0;
            doneCount++;
            showCollect(items.length, Math.round(doneCount / fids.length * 60),
              "已完成 " + doneCount + " / " + fids.length + " 个收藏夹，新增 " + addedItems.length + " 条" +
              (totalSkipped ? "，跳过失效 " + totalSkipped + " 条" : ""));
            persist(); render();
          });
        });
      });
      chain.then(function () {
        setStatus("正在读取分区/标签 0/" + addedItems.length + "（按视频自带信息分类）…");
        return enrichMeta(addedItems, function (done, total) {
          setStatus("正在读取分区/标签 " + done + "/" + total + "（按视频自带信息分类）…");
          showCollect(items.length, 60 + Math.round(done / total * 40),
            "正在读取分区/标签 " + done + "/" + total);
          if (done % 10 === 0) render();
        });
      }).then(function () {
        persist(); render();
        showCollect(items.length, 100, "导入完成，新增 " + addedItems.length + " 条，已按分区/标签分类");
        setStatus("导入完成：新增 " + addedItems.length + " 条" +
          (totalSkipped ? "，跳过失效 " + totalSkipped + " 条" : "") +
          "，已按视频自带分区与标签分类。", "ok");
        document.getElementById("step-organize").scrollIntoView({ behavior: "smooth" });
      }).catch(function (err) {
        setStatus(String(err), "error");
      });
    });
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

  /* ---------- B站登录 ---------- */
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

  /* ---------- 抖音 ---------- */
  function mergeDouyin(rawList) {
    var byId = {};
    items.forEach(function (it) { byId[it.id] = it; });
    var added = 0;
    rawList.forEach(function (raw) {
      var vid = String(raw.id || "");
      var id = "douyin:" + (vid || raw.url || raw.title);
      if (byId[id]) return;
      var title = (raw.title || "").trim() || "抖音视频 " + vid;
      var it = {
        id: id, platform: "douyin", bvid: "", title: title,
        cover: raw.cover || "", upper: raw.upper || "",
        favTime: raw.favTime || nowSec(), duration: 0,
        tname: "", tid: 0, tags: hashtagsOf(title), metaDone: true,
        cat: "未分类", sub: "", catSource: "none",
        url: raw.url || (vid ? "https://www.douyin.com/video/" + vid : ""),
        status: "pending", keptUntil: 0
      };
      classifyItem(it, false);
      items.push(it);
      byId[id] = it;
      added++;
    });
    return added;
  }

  var douyinTimer = null, douyinAdded = 0;
  function stopDouyinPoll() { if (douyinTimer) { clearInterval(douyinTimer); douyinTimer = null; } }
  $("btn-douyin-collect").addEventListener("click", function () {
    guardCap(function () {
      invoke("open_douyin_collector").then(function () {
        douyinAdded = 0;
        $("douyin-status").textContent = "收集窗口已打开：扫码登录 → 进入我的收藏 → 点右下角「开始收集」";
        stopDouyinPoll();
        var idleRounds = 0;
        douyinTimer = setInterval(function () {
          invoke("douyin_drain").then(function (res) {
            if (!res || !res.open) {
              idleRounds++;
              if (idleRounds > 3) {
                stopDouyinPoll();
                $("douyin-status").textContent = douyinAdded
                  ? "收集窗口已关闭，本次新增 " + douyinAdded + " 条抖音收藏"
                  : "收集窗口已关闭";
                persist(); render();
              }
              return;
            }
            idleRounds = 0;
            var n = mergeDouyin(res.items || []);
            if (n) {
              douyinAdded += n;
              showCollect(items.length, null, "抖音已收集新增 " + douyinAdded + " 条");
              persist(); render();
            }
            if (res.message) $("douyin-status").textContent = res.message + "（本次新增 " + douyinAdded + " 条）";
            if (res.status === "done" || res.status === "blocked" || res.status === "stopped") {
              // 收集结束/被拦：再取一轮尾巴数据后停轮询
              setTimeout(function () {
                invoke("douyin_drain").then(function (r2) {
                  douyinAdded += mergeDouyin((r2 && r2.items) || []);
                  persist(); render();
                }).catch(function () {});
                stopDouyinPoll();
              }, 1600);
            }
          }).catch(function () {});
        }, 1500);
      }).catch(function (err) {
        $("douyin-status").textContent = String(err);
      });
    });
  });

  // 粘贴分享文本：多条一起解析，标题取链接前的文字，#话题 进标签
  function parseDouyinPaste(text) {
    var urlRe = /https?:\/\/(?:v\.douyin\.com\/[A-Za-z0-9_-]+\/?|www\.douyin\.com\/(?:video|note)\/\d+[^\s，。！？]*)|https?:\/\/www\.iesdouyin\.com\/share\/video\/\d+[^\s，。！？]*/g;
    var out = [], m, lastEnd = 0;
    while ((m = urlRe.exec(text)) !== null) {
      var before = text.slice(lastEnd, m.index)
        .replace(/复制此链接[^，。]*[，。]?/g, "")
        .replace(/打开抖音[^，。]*[，。]?/g, "")
        .replace(/\d+\.\d+\s*[A-Za-z]{2,}\s*:\//g, "")
        .trim();
      var lines = before.split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
      var title = lines.length ? lines[lines.length - 1] : "";
      var idMatch = m[0].match(/\/(?:video|note)\/(\d{10,})/);
      out.push({ url: m[0], title: title, id: idMatch ? idMatch[1] : "" });
      lastEnd = m.index + m[0].length;
    }
    return out;
  }
  $("btn-douyin-paste").addEventListener("click", function () {
    var text = $("douyin-paste").value.trim();
    if (!text) { toast("先粘贴抖音分享文本"); return; }
    var parsed = parseDouyinPaste(text);
    if (!parsed.length) { toast("没识别到抖音链接，请粘贴分享口令或视频链接"); return; }
    guardCap(function () {
      $("btn-douyin-paste").disabled = true;
      $("douyin-status").textContent = "正在解析 " + parsed.length + " 条抖音链接…";
      var idx = 0;
      function next() {
        if (idx >= parsed.length) {
          var added = mergeDouyin(parsed);
          $("btn-douyin-paste").disabled = false;
          $("douyin-paste").value = "";
          $("douyin-status").textContent = "导入完成，新增 " + added + " 条抖音收藏（重复的已跳过）";
          showCollect(items.length, 100, "抖音粘贴导入新增 " + added + " 条");
          persist(); render();
          document.getElementById("step-organize").scrollIntoView({ behavior: "smooth" });
          return;
        }
        var p = parsed[idx++];
        // 短链或缺标题时尝试解析，失败保留粘贴到的信息
        if (!p.id || !p.title) {
          invoke("resolve_douyin", { url: p.url }).then(function (res) {
            if (res) {
              if (res.id) p.id = res.id;
              if (!p.title && res.title) p.title = res.title;
              if (res.cover) p.cover = res.cover;
              if (res.url) p.url = res.url;
            }
          }).catch(function () {}).then(function () {
            $("douyin-status").textContent = "正在解析 " + idx + "/" + parsed.length + "…";
            next();
          });
        } else next();
      }
      next();
    });
  });

  /* ---------- AI（BYOK） ---------- */
  var AI_PRESETS = {
    openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    deepseek: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
    qwen: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-turbo" },
    custom: { baseUrl: "", model: "" }
  };
  function syncAiForm() {
    $("ai-provider").value = ai.provider || "custom";
    $("ai-base").value = ai.baseUrl || "";
    $("ai-key").value = ai.apiKey || "";
    $("ai-model").value = ai.model || "";
  }
  function readAiForm() {
    ai.provider = $("ai-provider").value;
    ai.baseUrl = $("ai-base").value.trim();
    ai.apiKey = $("ai-key").value.trim();
    ai.model = $("ai-model").value.trim();
    persist();
  }
  ["ai-base", "ai-key", "ai-model"].forEach(function (id) {
    $(id).addEventListener("change", readAiForm);
  });
  $("ai-provider").addEventListener("change", function () {
    var p = AI_PRESETS[$("ai-provider").value];
    if (p && $("ai-provider").value !== "custom") {
      $("ai-base").value = p.baseUrl;
      if (!$("ai-model").value.trim() || Object.keys(AI_PRESETS).some(function (k) { return AI_PRESETS[k].model === $("ai-model").value.trim(); })) {
        $("ai-model").value = p.model;
      }
    }
    readAiForm();
  });
  function aiStatus(msg) { $("ai-status").textContent = msg || ""; }
  function aiCall(system, user) {
    readAiForm();
    if (!ai.apiKey) return Promise.reject(new Error("还没填 API Key，先在上面填好再试"));
    if (!ai.baseUrl) return Promise.reject(new Error("还没填 Base URL"));
    if (!ai.model) return Promise.reject(new Error("还没填模型名"));
    return invoke("ai_chat", {
      baseUrl: ai.baseUrl, apiKey: ai.apiKey, model: ai.model,
      system: system, user: user
    }).then(function (res) { return res.content; });
  }
  $("btn-ai-test").addEventListener("click", function () {
    aiStatus("正在测试连接…");
    $("btn-ai-test").disabled = true;
    aiCall("你是连接测试助手。", "只回复两个字：正常").then(function (content) {
      aiStatus("连接正常，模型回复：" + String(content).slice(0, 40));
    }).catch(function (err) {
      aiStatus("连接失败：" + err);
    }).then(function () { $("btn-ai-test").disabled = false; });
  });

  $("btn-ai-classify").addEventListener("click", function () {
    var targets = items.filter(function (it) { return it.status !== "deleted"; });
    if (!targets.length) { aiStatus("还没有收藏，先导入再 AI 分类"); return; }
    readAiForm();
    if (!ai.apiKey) { aiStatus("还没填 API Key。填好后 AI 会结合标题+分区+标签重新分类；不填则保持分区/标签规则分类。"); return; }
    var allowed = PARTITIONS.slice();
    items.forEach(function (it) { if (allowed.indexOf(it.cat) === -1 && it.cat !== "未分类") allowed.push(it.cat); });
    var batches = [];
    for (var i = 0; i < targets.length; i += 30) batches.push(targets.slice(i, i + 30));
    $("btn-ai-classify").disabled = true;
    var doneBatches = 0, changed = 0;
    var chain = Promise.resolve();
    batches.forEach(function (batch) {
      chain = chain.then(function () {
        aiStatus("AI 分类中…第 " + (doneBatches + 1) + "/" + batches.length + " 批");
        var lines = batch.map(function (it, i) {
          return i + ". 标题：" + it.title +
            (it.tname ? "｜分区：" + it.tname : "") +
            (it.tags && it.tags.length ? "｜标签：" + it.tags.join("、") : "") +
            "｜平台：" + (it.platform === "douyin" ? "抖音" : "B站");
        }).join("\n");
        var system = "你是视频收藏分类助手。只能从给定主分类里选，可另给一个简短子分类。只输出 JSON 数组，不要解释。";
        var userPrompt = "主分类候选：" + allowed.join("、") + "\n\n逐条分类下面 " + batch.length +
          " 条视频，输出 JSON 数组，元素格式 {\"i\":序号,\"cat\":\"主分类\",\"sub\":\"子分类或空字符串\"}，序号与输入一致，不要遗漏。\n\n" + lines;
        return aiCall(system, userPrompt).then(function (content) {
          var m = String(content).match(/\[[\s\S]*\]/);
          if (!m) throw new Error("AI 返回的不是 JSON 数组");
          var arr = JSON.parse(m[0]);
          arr.forEach(function (r) {
            var it = batch[Number(r.i)];
            if (!it || !r.cat) return;
            it.cat = String(r.cat).trim() || it.cat;
            it.sub = r.sub ? String(r.sub).trim() : "";
            it.catSource = "ai";
            changed++;
          });
          doneBatches++;
          persist(); render();
        });
      });
    });
    chain.then(function () {
      aiStatus("AI 分类完成，已更新 " + changed + " 条（条目上标注 AI 分类）");
    }).catch(function (err) {
      aiStatus("AI 分类失败：" + err + "。已完成的批次保留，其余保持原分类。");
    }).then(function () { $("btn-ai-classify").disabled = false; });
  });

  /* ---------- 重新分类（旧数据补分区/标签） ---------- */
  $("btn-reclassify").addEventListener("click", function () {
    if (!items.length) { aiStatus("还没有收藏，先导入"); return; }
    if (enriching) return;
    enriching = true;
    $("btn-reclassify").disabled = true;
    // 强制重取：清掉 metaDone 与 AI 标记，按分区/标签重分
    items.forEach(function (it) {
      if (it.platform === "bilibili") it.metaDone = false;
      if (it.catSource === "ai") it.catSource = "none";
      classifyItem(it, true);
    });
    render();
    var total = items.filter(function (it) { return it.platform === "bilibili"; }).length;
    aiStatus("正在补取分区/标签 0/" + total + "…");
    enrichMeta(items, function (done, t) {
      aiStatus("正在补取分区/标签 " + done + "/" + t + "…");
      if (done % 10 === 0) render();
    }).then(function (got) {
      items.forEach(function (it) { classifyItem(it, true); });
      persist(); render();
      aiStatus("重新分类完成：补到分区/标签 " + got + "/" + total + " 条，已按分区为主、标签细化重分。");
    }).catch(function (err) {
      aiStatus("重新分类失败：" + err);
    }).then(function () {
      enriching = false;
      $("btn-reclassify").disabled = false;
    });
  });

  /* ---------- 启动：恢复状态并迁移旧数据 ---------- */
  invoke("load_state").then(function (res) {
    if (res && res.state) {
      try {
        var parsed = JSON.parse(res.state);
        if (parsed && Array.isArray(parsed.items)) items = parsed.items;
        if (parsed && parsed.ai) ai = Object.assign(ai, parsed.ai);
      } catch (e) { /* 状态损坏则从空开始 */ }
    }
    var migrated = false;
    items.forEach(function (it) {
      if (!it.id) {
        it.platform = it.platform || "bilibili";
        it.id = it.platform + ":" + (it.bvid || it.title);
        migrated = true;
      }
      if (!it.platform) { it.platform = "bilibili"; migrated = true; }
      if (!it.tags) it.tags = [];
      if (it.tname === undefined) it.tname = "";
      if (it.metaDone === undefined) it.metaDone = !!it.tname;
      if (!it.catSource) { classifyItem(it, false); migrated = true; }
    });
    syncAiForm();
    if (refreshKept() || migrated) persist();
    render();
    if (items.length) {
      showCollect(items.length, 100, "已恢复上次导入的 " + items.length + " 条");
      var missing = items.filter(function (it) { return it.platform === "bilibili" && !it.metaDone; }).length;
      if (missing) {
        aiStatus("有 " + missing + " 条旧数据还没分区/标签，点「重新分类」补取后按分区重分。");
      }
    }
  }).catch(function () { syncAiForm(); render(); });

  invoke("session_status").then(function (res) {
    if (res && res.loggedIn && res.user) showUser(res.user);
  }).catch(function () {});
})();
