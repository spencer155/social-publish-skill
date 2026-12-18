# 抖音 / 微信视频号发布 — 技术原理与踩坑记录

## 核心机制

用 CDP（Chrome DevTools Protocol）的 `DOM.setFileInputFiles` 直接把本地图片路径塞进
`<input type=file>`，等价于 Playwright 的 `set_input_files`。系统文件对话框**不出现**，
因此不需要 macOS 辅助功能/屏幕录制权限，也不需要模拟鼠标坐标、按键、处理中文路径。

这与开源项目 `dreammis/social-auto-upload` 思路同源，但用 Node 内置 WebSocket 直连 CDP，
零第三方依赖、零安装。

## 浏览器实例约定

- 独立的 Chrome 实例，带 `--remote-debugging-port=9222`
- `--user-data-dir=~/.workbuddy/douyin-profile`（持久目录，登录态不随重启丢失）
- 与用户日常 Chrome 完全隔离（不同 profile、不同窗口、不同登录态）
- 登录态绑定本机 keychain，换机器需重新扫码一次

## 关键踩坑（务必遵守）

1. **不能用 WorkBuddy 内置浏览器**：它没有 CDP 端口、没有文件上传接口、不能执行 JS，
   正是这些限制导致最初只能去戳 macOS 原生文件对话框，走不通。必须用带调试端口的独立 Chrome。
2. **用户系统 Chrome 也不行**：主 Chrome 没开调试端口；且它的登录态加密绑定 keychain，
   直接复制 profile 文件会因密钥对不上而失效。要用隔离实例自己扫码登录。
3. **系统事件走 AppleScript 会被沙箱拦**（报 -10004）。底层 `AXIsProcessTrusted()` 可能是 true，
   但 `System Events` 路径被拦。真正可靠的是 Swift + CGEvent，不过 CDP 方案完全绕开了这条弯路。
4. **CGEvent 坐标不翻转**：macOS Quartz 用顶左原点（不是从左下），这是之前坐标点击总偏行的根因。
   CDP 方案不再需要坐标点击。
5. **标题用原生 setter + input 事件**：直接 `el.value = x` 不会被 React/Vue 受控组件识别，
   必须用 `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set` 再派发 input/change。
6. **正文用 `div[contenteditable=true]`**：innerHTML 写入后派发 input 事件，换行转 `<br>`。
7. **发布确认靠 URL 轮询**：抖音上传后等 `/post/`、发布后等 `/content/manage`；视频号发布后等 URL 离开 `/post/create`。不要靠固定 sleep 猜时间。
8. **对外发布必须用户确认**：默认不加 `--publish`，只上传填写停在发布前；用户明确同意才点发布。
9. **视频号编辑器在 iframe 内，且 file input 用 DOM.querySelector 跨不过去**：CDP 的 `DOM.getDocument/DOM.querySelector` 不跨 frame（含 OOPIF），`pierce:true` 也拿不到 iframe 内的 input。可靠做法（已固化到 `cdp.mjs` 的 `setFileInputFilesInFrames`）：在目标 frame 上下文用 `Runtime.evaluate` 拿元素 `objectId` → `DOM.describeNode({objectId})` 换 `backendNodeId` → `DOM.setFileInputFiles({backendNodeId, files})`。backendNodeId 是全局的，跨 iframe 有效。
10. **视频号入口**：实测直连 `channels.weixin.qq.com/platform/post/create` 能正常挂载表单（有 file input）；部分环境会被弹回首页，此时需点首页"发表视频"按钮（在 iframe 内，且 Vue 只认真实鼠标事件，用 `Input.dispatchMouseEvent` 点，坐标要加 iframe 视口偏移）。
11. **iframe JS 执行**：`Runtime.evaluate` 只在默认上下文执行，跨 iframe 必须用 `contextId`（由 `Runtime.executionContextCreated` 事件建立 frameId→contextId 映射，见 cdp.mjs 的 `contexts`）。
12. **视频号登录态与抖音独立**：同一浏览器/profile，但抖音扫码 ≠ 视频号登录。视频号用微信扫码登录视频号助手，登录页二维码在跨域 iframe（qrconnect），JS 读不到 src，直接 `Page.captureScreenshot` 截整页最稳（见 ensure-wechat.mjs）。
13. **视频号图文入口藏得深**：首页卡片 iframe（`micro/content/iframe/post-card.html`）默认 tab 是「最近视频」，只有「发表视频」按钮；点「最近图文」后按钮变成「发表图文」，点击后主页面跳 `/platform/post/finderNewLifeCreate`。直连该 URL 实测可正常挂载表单，因此脚本优先直连，被弹回首页才走"最近图文 → 发表图文"点击兜底。
14. **有草稿的 create 页导航会卡死**：`location.assign` 触发 `beforeunload` 确认弹窗时，`Runtime.evaluate` 的响应会永远 pending（探查时卡了 4 分钟）。改用 `Page.navigate`，并监听 `Page.javascriptDialogOpening` 自动 `Page.handleJavaScriptDialog({accept:true})` 收掉弹窗。
15. **weui 按钮的禁用是 class 不是属性**：`weui-desktop-btn_disabled`，`b.disabled` 恒为 false。判断按钮可用要看 className 是否含 `disabled`。
16. **视频号图文限制**：最多 18 张、单张 ≤20MB、标题 22 字符内；脚本在上传前做本地校验（数量/大小），避免传到一半被页面拒掉。

17. **CDP 命令必须有超时**：弹窗阻塞时 `Runtime.evaluate` 会永久 pending，脚本静默挂死。`cdp.mjs` 的 `send()` 默认 20s 超时（`CDP_TIMEOUT_MS` 可覆盖），失败明确报错退出，绝不靠自动关弹窗去解锁 —— 那可能误确认发表。
18. **截图识别按钮的落地方式**：零依赖 Node 不能自己做 OCR/视觉识别，所以降级做成"机器截图 + AI 看图"：`visualFallback()` 截整页图并 dump 可点击元素的 `{text, x, y, disabled, frameId}`，AI 看截图后用 `click.mjs --x/--y` 或 `--text` 点击。坐标清单只保留**当前视口内**可见元素（`r.right>0 && r.bottom>0 && r.left<innerWidth && r.top<innerHeight`，再加 iframe 偏移），否则会出现 `-139707` 这类滚动区外元素误导定位。视口外的按钮用 `--text`，让 `findElementMulti` 内部先 `scrollIntoView` 再算坐标。
19. **降级点击发布按钮必须加锁**：`click.mjs` 中 `FINAL_PUBLISH = /^(发布|发表)$/`，无 `--confirm-publish` 直接 `exit 2`；入口按钮（发表视频/发表图文/发布图文 tab）不受限。否则视觉降级会成为绕过发布确认的后门。
20. **封面弹窗有两个 file input，必须选对**：抖音 `div.dy-creator-content-modal` 内，左侧「AI 生成参考图」和帧选择区「上传封面」各有 `input.semi-upload-hidden-input`，还各带一个 `-replace` 兄弟。若用 `.first` 会塞进 AI 参考图槽 → 真封面没设上、检测一直转、「完成」永远 disabled。正确做法：按 `.semi-upload:has(.semi-upload-drag-area-main-text) input.semi-upload-hidden-input` 精确定位帧选择区那个，取不到再退而求其次取最后一个。
21. **封面区要先 hover 才出现入口**：抖音封面区默认只显示图，hover 后浮现「编辑封面/选择封面/设置封面」文字；且抖音自定义组件对普通 `click()` 常静默无效，需用真实鼠标事件（CDP `Input.dispatchMouseEvent`）并校验弹窗是否真出现，失败重试。
22. **封面「完成」解禁 + 二次确认**：抖音封面图上传后需等图片处理（约 3s），「完成」按钮在 `semi-button-disabled` 期间点击无效，要轮询到解禁；点「完成」后可能再弹「确定完成？」二次确认（`.semi-modal-content` 里的确定/仍然完成），要处理并校验弹窗真正关闭才返回成功。
23. **视频号封面是 4:3 横版动态封面**：入口 `div.horizontal-cover-wrap`，弹窗 `div.weui-desktop-dialog` 标题含「编辑视频号动态封面」；上传 input 在 `.single-cover-uploader-wrap input[type=file]`；点「确认」后可能弹「裁剪封面图」要再点「确定」。用 backendNodeId 穿透 iframe 设置文件。
24. **封面失败不阻断发布闸**：`--cover` 是可选项，设置失败只降级截图 + 醒目提示，不抛异常、不自动发布，仍停在发布前——因为封面失败不该连带丢掉已填好的标题/描述；由 agent/用户看图后决定手动设置还是忽略。

## 安全约定（文件 / 控件 / 发布）

- **本地文件永不删**：四个脚本都只读用户传入的路径（`existsSync` + `statSync` 校验），源码里没有任何 `unlink`/`rmSync`。用户本地文件永远不动。
- **URL 下载的素材只是临时保留**：从网址下载的图片/视频统一放进 `~/.workbuddy/social-publish-tmp/`（旧目录 `~/.workbuddy/douyin-publish-tmp/` 仍兼容读取）。`cleanup.mjs` 默认只列清单不改动；用户明确同意后 `--confirm` 把文件移入 `~/.Trash`（可恢复，绝不永久删除）；`--all` 连降级截图一起清。
- **上传控件**：一律按 DOM 节点查找，等价 Playwright `set_input_files`，不点系统文件对话框、不发模拟按键。
  - 多策略入口：`fallback.mjs` 的 `findFileInputMulti(cdp, acceptHint)`（精确 accept → 放宽 → shadow DOM 穿透，跨 frame）拿到 `backendNodeId` → `DOM.setFileInputFiles`。
  - 普通控件：`findElementMulti(cdp, {selectors, texts, placeholders})`（CSS → 精确文本 → 包含文本 → placeholder，跨 frame，坐标含 iframe 偏移）。
- **找不到控件时的分层降级**：
  - ① 多策略 DOM（见上），脚本自动执行。
  - ② 仍失败 → `visualFallback()` 截整页图 + 导出当前视口内可点击元素坐标清单到临时目录，以 `exit 9` 停止（未上传、未发布），不再用旧的 exit 5/3。
  - ③ agent 看图后 `click.mjs --x/--y`（视口内）或 `--text "按钮文本"`（视口外，自动滚动定位）；`--list` 列最近坐标清单。
  - 不降级到系统文件弹窗、不盲点其它元素。任何 CDP 命令卡住：20s 超时报错、`exit 1`。
- **发布确认**：默认不发布，只有显式 `--publish` 才点"发布/发表"；agent 必须先把上传结果、标题、描述展示给用户，得到明确同意后才可加 `--publish` 重跑。`wechat-image.mjs` 的自动 dialog 处理只在导航阶段开启，表单就绪即关闭，发表环节的确认权完全留给用户。降级点击同样受约束：`click.mjs` 对文本精确等于"发布/发表"的按钮强制 `--confirm-publish`，入口按钮（发表视频/发表图文/发布图文 tab）不触发该锁。

## 登录态失效处理

页面出现"扫码登录/请登录"时，运行 `ensure.mjs`，它会把二维码截到
`~/.workbuddy/douyin-profile/login-qrcode.png`，展示给用户扫码即可。扫码后登录态持久化到该 profile。

## 图文 vs 视频的差异（抖音）

| 项 | 图文（image.mjs） | 视频（video.mjs） |
|---|---|---|
| 上传页 | `upload?default-tab=3`，需点"发布图文" | `upload`（默认即视频 tab，无需参数） |
| 上传输入框 | `input[type=file][accept*=image]`（multiple） | `input[type=file][accept*=video]`（单个） |
| 标题框 | `input[placeholder*="标题"]`（"添加作品标题"） | `input[placeholder*="填写作品标题"]`（排除付费场景标题） |
| 描述框 | `div[contenteditable="true"]` | 同左 |
| 编辑页 URL | `/content/post/image` 或含 `/post/` | `/content/post/video?enter_from=publish_page` |
| 上传耗时 | 几秒 | 视频大+转码，较慢；发布按钮转码完成前可能 disabled |
| 发布成功 URL | `/content/manage` | 同左 |

## 选择器速查

**通用**
- 发布按钮：`button` 中 textContent 精确等于"发布"
- 描述框：`div[contenteditable="true"]`

**图文**
- 上传输入框：`input[type=file][accept*=image]`
- 标题框：`input[placeholder*="标题"]`
- 图文 tab：文本精确等于"发布图文"的叶子节点

**视频（抖音）**
- 上传输入框：`input[type=file][accept*=video]`
- 标题框：`input[placeholder*="填写作品标题"]`（另有"请输入付费场景下的视频标题"需排除）
- 封面区：`[class*="cover-"] img`（hover 后浮现「编辑封面/选择封面/设置封面」）
- 封面弹窗：`div.dy-creator-content-modal`
- 封面上传 input（真封面，避开 AI 参考图）：`.semi-upload:has(.semi-upload-drag-area-main-text) input.semi-upload-hidden-input`
- 封面完成按钮：弹窗内 textContent 精确等于「完成」，禁用时 class 含 `semi-button-disabled`

**视频号（`wechat.mjs`，编辑器在 `micro/content/post/create` iframe 内）**
- 上传页：`/platform/post/create`（create）；首页 `/platform`
- 上传输入框：`input[type=file]`（accept 含 `video`，multiple）—— 需用 backendNodeId 穿透 iframe 设置
- 视频描述编辑区（主文案）：`div.input-editor`（内容用 `document.execCommand('insertText')` 逐行写）
- 短标题：`input[placeholder="填写短标题有机会获得更多流量"]`
- 发表按钮：`button` 中 textContent 精确等于"发表"（`div.form-btns button`）
- 遮挡弹窗：`.changeAccount-dialog` / `.common-dialog` / `.mask`（脚本会尝试关闭）
- 封面入口：`div.horizontal-cover-wrap`（4:3 动态封面）；弹窗 `div.weui-desktop-dialog` 标题含「编辑视频号动态封面」
- 封面上传 input：`.single-cover-uploader-wrap input[type=file]`（backendNodeId 穿透 iframe）
- 封面确认：弹窗内「确认」→ 可能再弹「确定」（裁剪封面图）
- 成功判定：URL 不再含 `/post/create`
- 发表视频入口（被弹回首页时）：iframe 内 textContent="发表视频" 的 `button.weui-desktop-btn`（需真实鼠标事件点击，坐标加 iframe 偏移）

**视频号图文（`wechat-image.mjs`，编辑器在 `micro/content/post/finderNewLifeCreate` iframe 内）**
- 上传页：`/platform/post/finderNewLifeCreate`（可直连）；首页卡片 iframe：`micro/content/iframe/post-card.html`
- 图片上传框：`input[type=file][accept="image/*"][multiple]`（隐藏元素，需 backendNodeId 穿透 iframe 设置）
- 图文标题：`input[placeholder="填写标题, 22个字符内"]`（原生 setter + input/change）
- 图文描述：`div.input-editor`（`document.execCommand('insertText')` 逐行写）
- 发表按钮：`button` 中 innerText 精确等于"发表"（`weui-desktop-btn_primary`，禁用时为 `weui-desktop-btn_disabled`）
- 其它按钮：`保存草稿` / `手机预览`（基础版不用）
- 兜底入口（被弹回首页时）：iframe 内点 `a`「最近图文」→ 真实鼠标点 `button`「发表图文」（坐标加 iframe 偏移）
- 成功判定：URL 不再含 `/post/finderNewLifeCreate`
