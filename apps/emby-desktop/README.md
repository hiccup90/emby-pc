# Emby Desktop（重写原型）

本文记录已确认的产品范围、当前实现状态，以及本地和 Windows CI 的验证方式。应用仍处于 prototype 阶段：已接入 Emby 登录、影库、详情、播放与进度上报，UI 通过 libmpv 播放真实媒体。2026-11-09 已在 Windows 实机连真实 Emby 服务器走过一轮验收清单，结果见“当前实现状态”里的验证范围。

2026-12-30 的第一批完善（播放协议与选源、外挂字幕与样式、快捷键/OSD、倍速、片尾提示、多选筛选、缓存与懒加载、窗口置顶/托盘、设置版本化）已通过本地构建与单测，尚未在 Windows 实机验收；验收点见“第一批完善（2026-12-30）的新增验收点”。

2026-12-31 新增“响度归一化”设置（默认关闭，可选 -16/-18/-20 LUFS，用 mpv/ffmpeg 的 `loudnorm` 滤镜处理解码后的音频）。本地构建、单测与 mock 设置页交互已通过，同样待 Windows 实机验收；验收点见“响度归一化（2026-12-31）的验收点”。

## 产品要求（已确认）

- 应用已并入 `main`；旧 Qt 项目归档在 tag `archive/qt-final`。
- 目标平台为 Windows 10/11；产品只支持 Emby。
- UI 使用 React + TypeScript + Tauri 2；播放引擎使用 libmpv。
- 首版范围：登录、媒体库浏览（含多选筛选）、媒体详情、播放与暂停、seek、音量、倍速、续播/进度，音轨与字幕（内嵌/外挂、延迟、样式、首选语言）、可选响度归一化、片尾提示，以及窗口置顶与最小化到托盘。
- 不做下载、直播、音乐或弹幕。播放器 control bar 应美观且可隐藏；不要求控件覆盖视频画面。
- Dolby Vision 暂不做。尽量使用 mpv 默认行为和配置；HDR10 是否属于首版要求尚未确认，不在此作额外保证。
- 不迁移旧配置或凭据；新应用使用新的配置命名空间。

## 架构边界（当前实现）

- Tauri 2 负责窗口、IPC 和生命周期；React 负责界面与播放控件；`src-tauri/crates/emby-mpv` 负责动态加载 `libmpv-2.dll` 并管理 mpv 实例。
- libmpv 通过 `--wid` 嵌入主窗口内的 Win32 子窗口 `EmbyVideoHost`；前端通过 `video_sync` 同步视频区域的坐标、尺寸和 DPI。
- Tauri 命令包括 `video_sync`、`player_open`、`player_set_paused`、`player_seek`、`player_set_volume`、`player_set_muted`、`player_set_track`、`player_set_speed`、`player_set_delay`、`player_stop`、`player_toggle_fullscreen`、`player_subscribe`；播放状态快照通过 Tauri Channel 推送。
- Emby 能力由 `src-tauri/crates/emby-api` 提供：登录、会话持久化、视图与条目查询、`PlaybackInfo`、进度上报和图片 URL。`src-tauri/src/emby.rs` 暴露 Tauri 命令：
  - 会话：`emby_login`、`emby_logout`、`emby_session_boot`
  - 浏览：`emby_views`、`emby_items`（可选 `genreIds`/`tagIds`/`years`/`officialRatings`/`enableTotalRecordCount`）、`emby_library_filters`、`emby_item`、`emby_resume`、`emby_similar`、`emby_person_items`
  - 播放：`emby_playback_target`、`emby_report_playback`
  - 修改：`emby_set_played`、`emby_set_favorite`、`emby_delete_info`、`emby_delete_items`、`emby_remote_search`、`emby_remote_search_apply`
  - 其它：`emby_image_url`（只给没有条目数据的单张图：演员头像、播放器 logo）、`settings_get`/`settings_set`

  条目查询的响应已带 `posterUrl` / `thumbUrl` / `backdropUrl` / `parentBackdropUrl`（演员带 `imageUrl`），URL 由 Rust 一次生成，前端不再逐张请求。access token 不作为命令返回值下发前端，应用自己的日志也不写它；同源播放和图片 URL 仍通过 `api_key` 查询参数携带它，因此 libmpv 文件日志默认关闭（见“如何测试播放”末尾）。
- HWND 层叠和控制条窗口已在 Windows 实机上正常工作（见“当前实现状态”里的验证范围）；多显示器、不同 DPI 缩放下的行为仍需实机确认，不应把当前原型结构当作最终定案。

## 当前实现状态

- 前端播放层位于 `src/player/`：`contract.ts`、`tauri.ts`、`usePlayer.ts`、`useVideoSync.ts`、`PlayerPage.tsx`。
- 控制条是独立的透明窗口 `controls`（`controls.html`；代码在 `src/controls/` 和 `src-tauri/src/overlay.rs`），叠在视频底部。播放中 2.5 秒无操作自动隐藏，鼠标在视频上移动或点击时重新出现；音轨/字幕菜单在控制条上方展开。
- mpv 子窗口会吞掉鼠标事件，所以“点击视频激活窗口”和“双击视频切换全屏”由 `overlay.rs` 的光标轮询线程实现，不依赖网页里的点击事件。
- 界面位于 `src/screens/`（登录、影库、详情、搜索、演员、设置）并由 `src/emby/` 调用 Tauri 命令：登录页提交服务器地址、用户名和密码；影库展示服务器返回的视图、条目和“继续观看”；详情页的播放按钮调用 `emby_playback_target`，拿到直链后交给播放页。
- 影库工具栏的“筛选”支持类型/流派、年份、分级、标签以及未看/收藏（组内 OR、组间 AND），先勾选再“应用”。筛选选项来自 `emby_library_filters`（`/Genres`、`/Tags`、`/Years`、`/OfficialRatings`；单个端点 404/405/501 时该组为空）；条目查询带 `GenreIds`/`TagIds`/`Years`/`OfficialRatings` 与 `Filters=IsUnplayed,IsFavorite`，`OfficialRatings` 在 Rust 侧由逗号转为 `|`。每个视图的排序、类型与筛选保存在设置里。
- 数据请求集中到 `src/emby/`：列表/详情/首页/搜索使用带作用域的内存 SWR 缓存（约 30 秒新鲜度，按 server+user 隔离，退出登录清空）；详情与列表先显示缓存再后台刷新，刷新失败保留旧内容并提示；离开播放页或修改已看/收藏后失效用户态缓存。首页各库行用 IntersectionObserver 接近视口才加载，并请求 `EnableTotalRecordCount=false`；主窗口数据请求经全局队列限制为 6 并发。页面滚动位置沿用原有恢复逻辑。
- 剧集列表按季、集顺序分页读取，详情页和播放器共享当前登录期间的结果。普通播放以服务器最新续播点为准；明确选择“重新播放”时从头开始。音轨、字幕和片头缓存按服务器、用户和剧集或影片隔离。
- 播放源只接受 `SupportsDirectPlay` 或 `SupportsDirectStream` 的源（非远程 DirectPlay → DirectStream → 远程 DirectPlay），优先 `DirectStreamUrl`，缺失时按 Emby Web 规则拼 static URL；`absolutize` 会去掉 base path 与路径里重复的 `/emby`。`PlaybackInfo` 带续播 `StartTimeTicks`、`MaxStreamingBitrate=200000000`、`EnableDirect*` 与 `EnableTranscoding=false`，DeviceProfile 声明 `SubtitleProfiles`（文本 External、图形 Embed）。需要转码的条目仍会提示无法直接播放（转码未做）。
- 播放中每 10 秒上报一次进度；暂停/继续、seek、切轨、播放结束和离开播放页也会按顺序上报。`PlayMethod` 取自选源（DirectPlay/DirectStream），stop/ended 不再带 `EventName`，并上报 `AudioStreamIndex`/`SubtitleStreamIndex`/`PlaybackRate`。切集不等待旧报告的网络响应；关闭主窗口时最多等 1.5 秒，但 stop/ended 会在发送前同步写入 WebView 的 localStorage（`emby.pendingPlaybackReports`，最多 20 条、保留 7 天、按 `itemId|playSessionId` 去重），登录或启动恢复会话成功后后台补报：只处理同一服务器/用户，`LastPlayedDate` 不早于停止时间（2 秒容差）视为已记录而丢弃，404/`invalid_request` 丢弃，网络/鉴权失败保留并中止本批。待补报记录不包含 token。
- 播放器字幕来自所选媒体源的 `SubtitleStreams`：文本外挂字幕（`DeliveryUrl` 或回退的 Subtitle 流 URL，带同源 `api_key`）在 `file-loaded` 后以 `sub-add` 载入并保留原来的 `sid`；内嵌轨由 mpv `ff-index` 映射回 Emby 索引，外挂轨用请求中的 `index`。菜单优先显示 `sub-add` 的标题并标“外挂”。轨道选择优先级为条目记忆 > 设置的首选语言 > mpv 默认（`off` 表示关闭）；只有手动切轨才写入条目记忆，自动选择不写入。切轨后由快照的 `audioStreamIndex`/`subtitleStreamIndex` 变化触发一次进度上报。
- 字幕样式（字号、颜色、描边、背景、位置）来自设置，仅在字段有值时映射为 mpv 初始选项（`sub-font-size`、`sub-color`、`sub-border-size`、`sub-back-color` + `sub-border-style=background-box`、`sub-pos`），并插在用户 `mpv.conf` 之前，用户配置仍最高优先。mpv 0.40 的 `sub-border-style` 合法值为 `outline-and-shadow|opaque-box|background-box`（没有 `background`）。不显式设置 `sub-ass-override`（沿用默认 scale，ASS 样式不被强制覆盖）。
- 响度归一化来自设置（关闭 / -16 / -18 / -20 LUFS，默认关闭）。开启时在会话初始选项里注入 `af=lavfi=[loudnorm=I=<目标>:TP=-1.5:LRA=11]`，位于用户 `mpv.conf` 之前；`mpv.conf` 里的 `af` 会整体替换它。它处理解码后的全部音频（HE-AAC/AC-3、2.0/5.1 同样生效），目标数值越大整体越响；关闭时不注入任何 `af`，保持原始动态。需要带 ffmpeg `libavfilter` 的完整 `libmpv`（仓库固定的 Windows 构建包含）；若 DLL 缺少 `loudnorm`，开启后音频滤镜初始化失败、无法播放该条目，需换回完整 DLL 或关闭该设置。它与画质、字幕样式一起构成会话键，切换档位会重建会话（中断当前播放）。
- 快捷键由 `src/player/keymap.ts` 统一，主窗口与控制条共用：Space 播放/暂停；←/→ 10 秒、Shift+←/→ 30 秒；↑/↓ 音量 ±5；M 静音；F/F11 全屏；Esc 返回或先关菜单/帮助；A 循环音轨；L 循环字幕（含关闭）；PgUp/PgDn 上/下一章；[ ] 倍速 ±0.25；Alt+A / Alt+Shift+A 音频延迟 ±0.1 秒；Alt+S / Alt+Shift+S 字幕延迟 ±0.1 秒；F1 / ? 打开快捷键帮助。输入框、菜单或按钮聚焦时忽略非 Esc；帮助打开时其它键不响应。操作反馈用 OSD（2 秒），OSD 与帮助渲染在控制条容器之外，控制条淡出后仍可见；帮助面板打开时通过 `overlay_set_expanded` + extra rect 暴露全窗口命中区域。
- 倍速 0.5–3×（0.25 步进）只在本会话生效，进入下一集继承、应用重启回到 1×；字幕延迟与音频延迟范围为 ±10 秒（菜单按 ±0.1 秒调整），切换条目时归零。片尾提示基于媒体源章节的 `CreditsStart`：进入片尾显示一次 OSD，控制条持续提示“已进入片尾”，当前为剧集且存在下一集时显示“下一集”按钮；不自动跳过，自动下一集仍只由“自动播放下一集”设置控制。
- 窗口：启动即创建系统托盘（左键显示主窗口，菜单“显示主窗口 / 退出”）。设置中的“最小化到托盘”默认关闭；开启后关闭主窗口会改为隐藏到托盘，从托盘菜单退出。隐藏时控制条窗口 `suspend`，恢复显示时 `resume` 并重新对齐视频；置顶在启动与保存设置时应用。
- 会话持久化在 Tauri `app_config_dir()` 下的 `session.json`。服务器地址会归一化：没有 scheme 时补 `http://`，并去掉尾部 `/`。Windows 上用当前用户 DPAPI 加密整个 JSON；非 Windows 构建为明文。收到 401 才清除会话；403 视为 token 有效但权限不足；启动 probe 遇 404 保留 session，只退出登录，避免代理路径或服务器变更误删凭据。
- 本地设置位于同目录的 `settings.json`，保存时写 `version: 2`。读取按字段容错：单个字段失效只回退该字段默认值，不会整份丢弃；旧文件自动升级。字段包括画质档、自动下一集、跳过片头、响度归一化、每页条目数、视图模式、每个视图的查询与筛选、窗口置顶、最小化到托盘、首选音轨/字幕语言、字幕样式。设置页的“字幕样式”每项可单独勾选“自定义”，未勾选即用 mpv 默认；样式与响度归一化在下次创建会话时生效，样式、画质或响度归一化变化会重建会话（会中断当前播放）。
- 仅同源播放 URL 会追加 Emby 的 `api_key`；外部直链保留原签名。不向 mpv 注入 header。API 请求不跨源跟随重定向，以免转发登录信息；使用反向代理时请直接填写最终服务器地址（包括正确的协议、端口和路径）。
- 验证范围：
  - Windows CI（见下文）每次运行 `cargo test --workspace`、`tauri build --no-bundle`（`beforeBuildCommand` 会跑 `tsc -b` 和 `vite build`）。前端逻辑可在本地运行 `pnpm test`，界面可用 `pnpm dev:mock` 在浏览器里走查。
  - 2026-11-09 在 Windows 实机连真实 Emby 服务器走过一轮验收清单，发现 4 个问题：点视频不激活窗口、双击视频不切全屏、展开音轨/字幕菜单闪屏、控制条显示时窗口边角无法缩放。均已在 `5f2bebe` 修复并复测通过。
  - 2026-12-30 本批本地验证：`pnpm build`、`pnpm test`（2 项）、`cargo test --workspace`（`emby-api` 15、根包 7、`emby-mpv` 6）和 `cargo check --target x86_64-pc-windows-gnu --tests` 均通过；Windows 实机尚未验证。前端交互另用无头 Chromium 在 controls preview 中走查了帮助、倍速菜单、字幕延迟、片尾提示与 OSD；`cargo fmt` 未安装，未运行格式化。

## 如何测试播放

以下步骤是 Windows 实机验收清单，不是已验证结果。若还没有可用 artifact，先按“Windows CI”一节手动触发一次构建。

1. 从 GitHub Actions 页面直接下载 artifact（`emby-desktop.exe` 单文件，不用解压）。当前 `gh run download` 仍按 zip 解压，对单文件 artifact 会报错；完整包仍是 zip，仍可用它下载。

   默认 artifact 是单个 `emby-desktop.exe`（未压缩，约 12 MB；之前的 zip 约 3.9 MB）。第一次安装还需要 `libmpv-2.dll`：手动触发时勾选 `bundle_libmpv`（命令行加 `-f bundle_libmpv=true`），会另外产出含 exe 和 DLL 的 zip 包 `emby-desktop-windows-x64-full-<sha>`。
2. 确认 `emby-desktop.exe` 与 `libmpv-2.dll` 位于同一目录，两者缺一不可。libmpv 版本没变时，之后更新只需替换 exe。
3. 运行 `emby-desktop.exe`。构建未签名，Windows 可能弹出 SmartScreen 提示；仅在确认产物来自本项目 CI 后继续。
4. 启动后进入登录页，填写服务器地址（如 `https://<server>` 或 `<host>:<port>`；省略 scheme 时按 `http://` 处理）、用户名和密码，点击登录。登录成功后会话写入 `session.json`；若提示登录失效，需要重新登录。
5. 在影库选择条目（也可从“继续观看”进入），打开详情页并点击播放。应用会向服务器请求直链，目前只请求 DirectPlay/DirectStream；需要转码的条目会提示无法直接播放。
6. 观察视频是否出现在黑色视频区域，并检查播放/暂停、seek、音量、静音、音轨/字幕切换，以及控制条收起后能否找回。同时观察续播是否从上次位置开始，以及 Emby 服务端是否记录了进度（均待实测）。

### 第一批完善（2026-12-30）的新增验收点

本地构建与单测已通过；以下逐项待 Windows 实机确认。

1. **播放协议与选源**：播放后检查 Emby 面板的播放方式（DirectPlay/DirectStream）与进度；暂停、seek、切轨、自然结束、离开播放页后记录正确。断网时退出播放，再联网登录，应补报旧位置；若其他设备之后已更新进度，不应被旧记录覆盖。
2. **外挂字幕**：给一集放 sidecar `.srt`/`.ass`，播放页字幕菜单应出现带“外挂”标记的轨道并可切换；字幕延迟菜单/快捷键 ±0.1 秒生效；设置首选字幕语言后新条目自动选中；用 `mpv.conf` 覆盖设置中的字号/颜色（`mpv.conf` 应优先）。ASS 特效不被强制覆盖；图形字幕不出现重复或错乱。
3. **字幕样式**：设置里开启字号/颜色/描边/背景/位置若干项，重新播放后生效；背景色开启时使用背景框；默认项不改变原有表现。
4. **快捷键与 OSD**：在主窗口和控制条窗口各测一次 Space、←/→、Shift+←/→、↑/↓、M、F/F11、A、L、PgUp/PgDn、`[` `]`、Alt+A/Alt+Shift+A、Alt+S/Alt+Shift+S、F1/?；输入框/菜单聚焦时非 Esc 不触发；帮助打开时其它键不响应、Esc/? 关闭；OSD 在控制条淡出后仍可见。重点确认 WebView2 是否抢占 F11/Alt 组合键。
5. **倍速**：菜单与控制条按钮设 0.5–3×，OSD 显示；进入下一集继承倍速；应用重启回到 1×。
6. **片尾**：用带 `CreditsStart` 的剧集/影片，播到片尾应出现提示；剧集有下一集时点“下一集”生效；自动下一集仍只由设置控制；拖回片尾前会重置提示。
7. **窗口**：设置里开关置顶并重启确认；开启“最小化到托盘”后，关闭主窗口不退出且托盘可恢复；托盘菜单“退出”应完成清理并退出；隐藏/恢复后视频与控制条位置正确；最小化到托盘时播放继续。
8. **筛选**：媒体库“筛选”中按流派/年份/分级/标签多选（组内 OR、组间 AND），叠加未看/收藏、排序与类型；应用/清除全部/关闭后焦点恢复；刷新后该视图的筛选保持；无选项或接口失败时有可理解提示。
9. **缓存与懒加载**：返回已访问的影库/详情先显示旧数据（30 秒内可接受），后台刷新失败保留旧内容并提示；离开播放页或改已看/收藏后相关条目刷新；首页向下滚动才加载后续行；同时请求不超过 6 个；滚动位置恢复仍可用。
10. **设置升级**：用旧版 `settings.json` 启动，旧字段不丢、新字段用默认；手工改坏一个字段只回退该字段；保存后 `version` 为 2。

若没有画面或播放失败：

- libmpv 文件日志默认关闭。需要时在 PowerShell 里设置环境变量，再从同一个窗口启动（`1`、`true`、`yes`、`on` 都可以）：

  ```powershell
  $env:EMBY_MPV_LOG = "1"
  .\emby-desktop.exe
  ```

  日志写到 `%TEMP%\emby-desktop\mpv-<pid>.log`，是判断 mpv 加载和播放错误的主要依据。它包含完整播放 URL，也就包含 `api_key`：用完删掉，发给别人前先删掉 `api_key=` 后面的值。
- 若界面提示“播放器组件缺失或无法加载”，先确认 `libmpv-2.dll` 与 exe 同目录；也可用环境变量 `EMBY_MPV_DLL` 指向 DLL 的绝对路径。
- 实机验收记录见“当前实现状态”里的验证范围；上面的步骤用于复测和收集新问题。

### 响度归一化（2026-12-31）的验收点

本地构建、单测与 mock 设置页交互已通过；以下待 Windows 实机确认。

1. 在“设置 → 播放 → 响度归一化”选 `-18`，播放低响度片源（如《茶馆》-27.4 LUFS、《三国》-23.1 LUFS）：整体应明显变大声，对白清楚、无持续削波或爆音，声画同步正常；改选“关闭”后重新播放应恢复原始音量；`-16` 应比 `-18` 更响、`-20` 更轻。
2. 播放中切换档位会重建会话（当前播放中断，之后按新档生效）；应用重启后设置保留。
3. `mpv.conf` 里写 `af=lavfi=[dynaudnorm]` 应替换应用注入的 `af`（效果以 `mpv.conf` 为准）；不写 `af` 时，播放器的音轨切换、字幕延迟、倍速等行为不受影响。

### 调整 mpv 参数（mpv.conf）

播放参数可以在不改代码的情况下覆盖。在 `%APPDATA%\com.ember.emby-desktop\mpv.conf` 里一行写一个 `name=value`（`#` 或 `;` 开头是注释，行首 `--` 可省略）。mpv 实例在应用启动后的第一次播放时创建并读取这个文件，改完参数要重启应用才生效：

```
# 例：HDR 直通（用回 libplacebo 渲染器）
vo=gpu-next

# 例：进一步压低核显占用
profile=fast
```

默认值是 `hwdec=auto-safe`、`profile=fast`（低开销缩放/关闭抖动，核显上明显省 GPU）、`audio-display=no`；渲染器用 mpv 自己的默认值。内置参数见 `crates/emby-mpv/src/options.rs` 的 `base_options`；同名参数以 mpv.conf 为准，比如想要更好的缩放效果可以写 `scale=lanczos`、`dither=fruit`。设置页的字幕样式与响度归一化同样作为初始选项插在用户 mpv.conf 之前，首选音轨/字幕语言在播放页选择轨道时应用；如果 `mpv.conf` 里也写了同名参数（包括 `af`，它会整体替换响度归一化注入的滤镜），以 `mpv.conf` 为准。写错的语法会在启动日志里列出行号，不会影响播放。

## 本地开发命令

在 `apps/emby-desktop/` 中：

```sh
pnpm install
pnpm dev
pnpm build
pnpm tauri dev
```

- `pnpm test` 使用 Node 自带测试工具和 Vite 加载实际 TypeScript 模块，通过模拟 Tauri IPC 只检查长剧集分页和播放进度上报顺序；不需要运行 Emby 或 libmpv。
- `pnpm dev` 只启动 Vite，浏览器中为 UI 预览，播放命令不会发送，控件仅更新本地假状态。
- `pnpm dev:mock` 在浏览器里模拟 Tauri IPC（`src/dev/mockTauri.ts`），用一个虚构的 Emby 影库跑完整主窗口：登录、影库、详情、播放页都能点。URL 参数（文件头部也有同一份列表）：
  - `?session=none` 登录页（密码 `wrong` 会失败）、`?session=expire` 播放中掉 token
  - `?boot=unreachable|storage_error|token_rejected` 启动失败态
  - `?state=loading|error|empty` 媒体库请求挂起 / 失败 / 为空
  - `?resume=none` 无继续观看、`?posters=none` 无图
  - `?home=loading|error` 首页行级挂起 / 失败、`?settings=slow` 设置延迟、`?actions=error` 删除/识别失败
  - `?longtitle=1` 首部剧换成 15 字中文片名（长标题排版）

  这个模块只在 `--mode mock` 下加载，正式构建不包含。
- `pnpm build` 执行 `tsc -b && vite build`。
- `pnpm tauri dev` 需要本机 Rust/Tauri 工具链；原生视频嵌入仅在 Windows 可用。
- Rust 测试本地可跑（用 `~/.cargo/bin/cargo`；PATH 中的 cargo 版本太旧）；Windows 构建仍以 CI 为准：

  ```sh
  cd src-tauri
  ~/.cargo/bin/cargo test --workspace
  ~/.cargo/bin/cargo check --target x86_64-pc-windows-gnu --tests
  ```

## Windows CI（仅手动触发）

workflow 为 `.github/workflows/emby-desktop-windows.yml`，只配置了 `workflow_dispatch`，提交不会自动触发。手动启动命令：

```sh
gh workflow run emby-desktop-windows.yml --ref "$(git branch --show-current)"
```

- 运行环境：`windows-2022`、Node 20、pnpm 9.15.4（`pnpm-lock.yaml` 已入库）、Rust stable MSVC x64。
- 构建步骤包括 `cargo test --workspace` 和 `pnpm tauri build --no-bundle`（`beforeBuildCommand` 跑 `tsc -b` + `vite build`）；不产 MSI。
- 只有勾选 `bundle_libmpv` 时才下载固定版本 libmpv `20261108`、校验 SHA-256 并把 `libmpv-2.dll` 复制到 exe 同目录；默认 exe-only 构建不跑这些步骤。
- 默认 artifact `emby-desktop.exe` 是单文件（`archive:false`，直接下载，未压缩约 12 MB，保留 3 天）；加 `-f bundle_libmpv=true` 时另外产出 `emby-desktop-windows-x64-full-<sha>`（zip，exe + `libmpv-2.dll`，约 49 MB，保留 1 天）。CI 通过只说明能编译、单测通过，不代表播放已验收。
- libmpv 来自 GPLv2+ 构建，分发 exe 与 DLL 前需确认许可证合规。

## 待验证与未决事项

- 2026-12-30 批次全部待 Windows 实机验收：播放协议与选源/补报、外挂字幕与样式、快捷键/OSD/帮助、倍速、片尾提示、多选筛选、缓存与懒加载、托盘/置顶，逐项见“第一批完善（2026-12-30）的新增验收点”。
- 响度归一化：在当前 Windows libmpv 上确认 `loudnorm` 可用（HE-AAC 2.0 与 AC-3 5.1 各测一集），听感提升且不削波；确认与 5.1 降混、音轨切换、字幕/音频延迟和倍速共存；开启后的 CPU 占用；播放中切换档位会重建会话。逐项见“响度归一化（2026-12-31）的验收点”。
- 托盘与窗口：关闭到托盘/从托盘恢复/托盘退出、置顶、隐藏到托盘时播放继续、恢复后视频与控制条位置，以及托盘退出时的退出时序（mpv 应在父窗口销毁前完成清理）。
- F11、Alt+A、Alt+S 是否被 WebView2 或系统抢占；外挂字幕用真实 Emby 带 `api_key` 的 URL 做 `sub-add`；字幕样式在真实 mpv 上的渲染（ASS/SSA 不被强制覆盖、SRT 与图形字幕分别验证）；图形字幕不经转码时的表现。
- 片尾 `CreditsStart` 的覆盖情况：Emby 未提供该标记时只按章节处理/不显示；没有下一集的电影不应出现“下一集”。
- 弱网/断网下 `emby.pendingPlaybackReports` 的重放时序与 `LastPlayedDate` 比对，以及与其他设备更新进度的先后关系。
- 缓存作用域与失效：切换账号/服务器、修改已看/收藏、播放结束后的刷新；首页懒加载在真实网络下的请求节奏；筛选端点经反向代理子路径时的表现（单个端点 404/405/501 时其它组仍正常）。
- 需要转码的条目、多音轨转码与 HLS 仍不支持（转码 HLS 不在本批范围）。
- Windows 实机验证多显示器与不同 DPI 缩放、最小化/还原、控制条隐藏时的点击穿透，以及这些情况下控制条的位置与找回。2026-11-09 已确认：视频嵌入与播放、点击视频激活窗口、双击切换全屏、控制条显示时的边角缩放、音轨/字幕菜单展开不闪屏。2026-11-10 起控制条窗口固定为展开高度，菜单收起改用窗口区域（SetWindowRgn）裁剪，不再缩放窗口；选择音轨/字幕后不闪、收起状态下点控制条上方的视频仍能激活窗口，这两点待实机确认。
- 用真实 Emby 服务器验证登录、直链和图片加载，包括 https 与自签名证书场景；同时用真实 Emby 直链验证播放、seek、音轨/字幕切换，并确认硬解是否生效（`hwdec-current`）。
- 验证 `emby_playback_target` 返回的 `startSeconds` 是否按上次进度续播。
- 验证播放中每 10 秒、暂停/继续、seek、结束和离开页面时的进度上报，是否被 Emby 面板正确记录。
- 验证多用户登录、登出后切换账号或服务器时会话是否隔离，旧会话是否被正确清除。
- 在 Windows 实机验证 DPAPI 加密会话的读写、删除及清理失败时的登录提示。
- 验证退出时序：关闭窗口和其他应用退出路径触发时，mpv 应在父窗口销毁前完成清理。
- 实机评估内存与 GPU 使用情况。
- HDR10 是否纳入首版仍待确认；Dolby Vision 暂不做，不据此推定其他 HDR 能力。
