# 吃灰清仓 FavClear · Tauri 技术验证（spike）

这不是正式版，只验证桌面版最难的一条链路能不能在 Tauri 2 上跑通：

> 独立窗口打开 B站官方页扫码登录 → 注入脚本自动滚动收藏页 → 条目回传主窗口

验证通过就按 Tauri 做正式版；卡住（比如登录被风控、脚本注入或数据回传不稳定）就切 Electron，界面层代码可复用。

## 成功标准清单

在 Windows 上跑起来后，逐项确认：

- [ ] 点「打开B站登录页」，独立窗口打开 B站官方登录页，能扫码登录成功
- [ ] 关掉收集窗口再打开（或重启程序），仍是登录状态，不用重新扫码
- [ ] 打开自己的收藏夹页面，点「开始收集」，收集窗口自动慢速往下滚
- [ ] 主窗口日志持续更新，收集列表出现去重后的条目（标题、封面、BV号）
- [ ] 滚到底后状态变成「已到底」并自动停；中途点「停止」能立刻停
- [ ] 条目数量和收藏夹实际数量大致对得上（虚拟列表/懒加载下不漏太多）

任何一项失败，把主窗口日志截图发回来，再决定是修 Tauri 还是切 Electron。

## Windows 本地运行

前置安装（一次性）：

1. **Node.js** 20+：https://nodejs.org
2. **Rust**（rustup，默认 stable + MSVC 工具链）：https://rustup.rs
3. **Visual Studio Build Tools**：安装时勾选「使用 C++ 的桌面开发」
4. **WebView2 Runtime**：Win11 自带；Win10 一般也已随 Edge 安装，没有就去微软官网装 Evergreen 版

运行：

```powershell
cd favclear-spike
npm install
npm run dev
```

第一次编译 Rust 依赖要几分钟，属正常。打包安装包：

```powershell
npm run build
# 产物在 src-tauri\target\release\bundle\nsis\ 下，未签名，安装时 SmartScreen 提示点「仍要运行」
```

## GitHub Actions 构建

把本目录推到 GitHub 仓库（仓库名 `favclear`）后：

- 手动触发：仓库页 Actions → `build-windows` → Run workflow
- 或推到 `main` 分支自动构建
- 构建完在该次运行页面的 Artifacts 里下载 `favclear-spike-windows`，里面是 NSIS 安装包（未签名）

## 结构说明

```
src/                  主窗口界面（原生 HTML/JS，无构建步骤）
src-tauri/
  src/lib.rs          Rust 逻辑：建收集窗口、注入脚本、轮询回传、事件通知
  src/collector.js    注入 B站页面的收集脚本（滚动/扫描/去重/到底判定）
  capabilities/       权限：只有主窗口有 core 权限，收集窗口零权限
.github/workflows/    Windows 构建流水线
```

关键设计：

- **收集窗口是独立窗口**，避开 Tauri 单窗口多 webview 的不稳定特性
- **登录态持久化**：收集窗口使用单独的 `data_directory`（应用数据目录下的 `collector-profile`），就是一个独立的 WebView2 profile
- **数据回传不用 IPC**：收集窗口加载的是 bilibili.com 远程站点，刻意不给它任何 Tauri 权限、不开 remote 白名单；收集脚本把条目存在页面内队列，Rust 每秒用 `eval_with_callback` 读一次增量，再 emit 给主窗口
- **到底判定**：每轮记录页面高度与条数，连续 3 轮无变化且无加载指示判定到底；检测到登录页/验证码立即停
- **慢速滚动**：约一屏一次，间隔随机 0.8–1.5 秒

## 已知风险与切 Electron 的判断标准

| 风险 | 表现 | 判断 |
| --- | --- | --- |
| B站对 WebView2 登录风控 | 扫码后反复验证、登录不上 | 先换 UA/清 profile 重试；仍不行则此路不通，考虑 Electron 或浏览器扩展方案 |
| 收藏页虚拟列表漏收 | 条目数明显少于收藏夹总数 | 调滚动步长与等待；边滚边收已做，漏收严重说明页面结构需专门适配 |
| `eval_with_callback` 回传不稳 | 日志断续、条目丢失 | 这是 2.11 新增 API，若有问题先升级 Tauri；仍不行切 Electron |
| 平台改版 | 选择器失效、收不到条目 | 正式版把适配器独立成模块维护，spike 阶段不处理 |

## 隐私说明

- 登录只在 B站官方页面完成，本程序不做账号密码输入框，不接触、不保存你的密码
- 登录态（cookie 等）只存在本机应用数据目录的 `collector-profile` 里，删除该目录即退出登录
- 收集到的数据只显示在主窗口，不上传任何服务器；本程序没有自己的服务器
- 收集脚本只读取当前页面上可见的视频链接、标题和封面，不读取 cookie、不调用平台内部接口
