// 吃灰清仓 FavClear — B站收藏页收集脚本（spike）
// 由 Rust 通过 initialization_script 注入到收集窗口的每个页面，
// 也会在点「开始收集」时再 eval 一次兜底。只在 bilibili.com 域名下工作，
// 其他页面（含子 frame）直接退出，保证任意页面注入都安全。
(function () {
  "use strict";
  try {
    if (window.top !== window.self) return; // 只跑主 frame
    if (!/(^|\.)bilibili\.com$/.test(location.hostname)) return;
    if (window.__favclear && window.__favclear.__installed) return;

    var queue = []; // 待回传的增量条目
    var seen = Object.create(null); // bvid -> true，页内去重
    var timer = null;

    var state = {
      running: false,
      done: false,
      blocked: null, // 阻塞原因（登录失效 / 验证码等）
      total: 0, // 本页累计收集条数（去重后）
      rounds: 0, // 已滚动轮次
      stableRounds: 0, // 高度与条数连续无变化的轮次
      pageHeight: 0,
      url: location.href,
      title: document.title,
    };

    function cleanText(s) {
      return (s || "").replace(/\s+/g, " ").trim();
    }

    function findTitle(a) {
      var t = cleanText(a.getAttribute("title"));
      if (t) return t;
      var img = a.querySelector("img[alt]");
      if (img && cleanText(img.getAttribute("alt"))) return cleanText(img.getAttribute("alt"));
      // 收藏页卡片结构多变：向上找卡片容器，再找里面的标题类元素
      var card = a;
      for (var i = 0; i < 5 && card.parentElement; i++) {
        card = card.parentElement;
        var el = card.querySelector(
          '[class*="title"], [class*="Title"], h3, .bili-video-card__info--tit'
        );
        if (el && cleanText(el.textContent)) return cleanText(el.textContent);
      }
      return cleanText(a.textContent).slice(0, 120);
    }

    function findCover(a) {
      var img = a.querySelector("img");
      if (!img && a.parentElement) {
        var card = a;
        for (var i = 0; i < 4 && card.parentElement && !img; i++) {
          card = card.parentElement;
          img = card.querySelector("img");
        }
      }
      if (!img) return "";
      var src =
        img.currentSrc ||
        img.getAttribute("src") ||
        img.getAttribute("data-src") ||
        img.getAttribute("data-original") ||
        "";
      if (src.indexOf("//") === 0) src = "https:" + src;
      return src;
    }

    function scan() {
      var added = 0;
      var links = document.querySelectorAll('a[href*="/video/BV"]');
      for (var i = 0; i < links.length; i++) {
        var a = links[i];
        var href = a.href || "";
        var m = href.match(/\/video\/(BV[0-9A-Za-z]+)/);
        if (!m) continue;
        var bvid = m[1];
        if (seen[bvid]) continue;
        seen[bvid] = true;
        queue.push({
          bvid: bvid,
          title: findTitle(a) || bvid,
          cover: findCover(a),
          url: "https://www.bilibili.com/video/" + bvid,
        });
        added++;
      }
      state.total += added;
      return added;
    }

    function hasLoadingIndicator() {
      var els = document.querySelectorAll(
        '[class*="loading"], [class*="Loading"], [class*="spinner"], [class*="load-more"], [class*="loadMore"]'
      );
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var style = window.getComputedStyle(el);
        if (style.display !== "none" && style.visibility !== "hidden" && el.offsetParent !== null) {
          return true;
        }
      }
      return false;
    }

    function detectBlocked() {
      var href = location.href;
      if (/passport\.bilibili\.com/.test(href) || /\/login/.test(location.pathname)) {
        return "当前在登录页：请先扫码登录，再打开收藏页开始收集";
      }
      var bodyText = (document.body && document.body.innerText) || "";
      if (/请完成验证|滑动验证|验证码|安全验证|人机验证/.test(bodyText.slice(0, 4000))) {
        return "页面出现验证码/安全验证，已停止收集，请手动完成验证后再试";
      }
      if (/登录后查看|请先登录|未登录/.test(bodyText.slice(0, 2000)) && state.total === 0) {
        return "页面提示需要登录，请先登录再收集";
      }
      return null;
    }

    function pageHeight() {
      var d = document.documentElement;
      var b = document.body;
      return Math.max(
        d ? d.scrollHeight : 0,
        b ? b.scrollHeight : 0,
        d ? d.offsetHeight : 0
      );
    }

    function step() {
      if (!state.running) return;
      try {
        var blocked = detectBlocked();
        if (blocked) {
          state.blocked = blocked;
          state.running = false;
          return;
        }
        var beforeHeight = pageHeight();
        var added = scan();
        // 慢速滚动约一屏，模拟真人浏览节奏
        window.scrollBy({ top: Math.floor(window.innerHeight * 0.9), behavior: "smooth" });
        state.rounds++;
        var wait = 800 + Math.floor(Math.random() * 700); // 0.8–1.5s
        timer = setTimeout(function () {
          if (!state.running) return;
          var addedAfter = scan();
          var afterHeight = pageHeight();
          state.pageHeight = afterHeight;
          var loading = hasLoadingIndicator();
          if (added + addedAfter === 0 && afterHeight === beforeHeight && !loading) {
            state.stableRounds++;
          } else {
            state.stableRounds = 0;
          }
          // 连续 3 轮高度与条数无变化且无加载指示 → 判定到底
          if (state.stableRounds >= 3) {
            state.done = true;
            state.running = false;
            return;
          }
          // 安全上限：最多滚 400 轮，防止异常页面无限滚动
          if (state.rounds >= 400) {
            state.done = true;
            state.blocked = "已达到 400 轮滚动上限，自动停止";
            state.running = false;
            return;
          }
          step();
        }, wait);
      } catch (e) {
        state.blocked = "收集脚本异常：" + (e && e.message ? e.message : String(e));
        state.running = false;
      }
    }

    window.__favclear = {
      __installed: true,
      start: function () {
        if (state.running) return "already-running";
        state.running = true;
        state.done = false;
        state.blocked = null;
        state.stableRounds = 0;
        state.url = location.href;
        step();
        return "started";
      },
      stop: function () {
        state.running = false;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        return "stopped";
      },
      // Rust 轮询调用：返回 JSON 字符串并清空增量队列
      drain: function () {
        var items = queue;
        queue = [];
        state.url = location.href;
        state.title = document.title;
        return JSON.stringify({ items: items, state: state });
      },
      state: state,
    };
  } catch (e) {
    // 注入失败绝不能影响 B站页面本身
  }
})();
