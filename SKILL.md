---
name: social-publish
description: 测试占位
detail: 占位
agent_created: true
---
---
name: social-publish
description: 发布内容到抖音或微信视频号创作者中心。当用户要求"发抖音图文""发布图文笔记""把图片发到抖音""发抖音视频""上传视频到抖音""发视频号""发布到微信视频号""把视频发视频号""发视频号图文""微信图文/图片动态"或任何向抖音/视频号账号发布图文/视频内容的需求时使用。自动管理一个隔离的、已登录的浏览器实例，上传图片或视频、填写标题和描述；默认停在发布前等待用户确认，确认后才真正发布。
agent_created: true
---

# social-publish · 抖音 / 微信视频号发布

> 旧名 `douyin-publish` 已迁移到本 Skill；旧的 `~/.workbuddy/skills/douyin-publish/` 仅作为兼容入口保留。
> 浏览器登录 profile 继续使用历史路径 `~/.workbuddy/douyin-profile`，避免已有登录态失效。

## 用途

把本地**图片或视频**发布到抖音（`creator.douyin.com`）或微信视频号（`channels.weixin.qq.com`）创作者中心。核心价值：
用户无需装 Python、无需配环境、无需系统权限，说一句话即可完成上传和填写。

底层用 CDP 的 `DOM.setFileInputFiles` 直接给文件输入框塞文件，系统文件对话框不出现，
比模拟点击/按键稳定得多。视频号编辑器在 iframe 内，用 objectId→backendNodeId 穿透。
技术原理与踩坑见 `references/troubleshooting.md`。

## 平台 + 内容类型判断（重要）

根据用户意图选脚本，全部共用 `cdp.mjs`，浏览器/profile 也共用（同一个隔离实例）：

| 平台 | 用户意图关键词 | 脚本 | 登录检测 | 参数 |
|---|---|---|---|---|
| 抖音 | 图片 / 图文 / 图文笔记 / 照片 | `image.mjs` | `ensure.mjs` | `--images <图1> <图2> …`（可多张） |
| 抖音 | 视频 / 短片 / mp4 / 发抖音视频 | `video.mjs` | `ensure.mjs` | `--video <视频>`（单个） |
| 微信视频号 | 视频 / 短片 / mp4 / 发视频号 | `wechat.mjs` | `ensure-wechat.mjs` | `--video <视频>`（单个） |
| 微信视频号 | 图文 / 图片 / 图片动态 / 照片 | `wechat-image.mjs` | `ensure-wechat.mjs` | `--images <图1> <图2> …`（最多 18 张） |

- 平台判断：出现"视频号/微信视频号/视频号助手" → 视频号；否则默认抖音。
- 内容判断："图片/图/图文/照片/图片动态"+ 图片文件 → 图文；"视频/mp4"+ 视频文件 → 视频。两个平台用同一套判断。
- 四个脚本都只做**基础上传 + 标题/描述**（可选话题标签），视频额外支持自定义封面 `--cover`；不做定时、合集、位置、挂链等高级设置。
- 两个平台登录态**互相独立**：抖音扫码 ≠ 视频号登录，各自首次都要登一次（微信扫视频号助手）；同一平台图文和视频共用登录态。

## 运行环境（重要）

- **只用 WorkBuddy 自带的 Node 22**，脚本统一通过 `scripts/node.sh` 执行，它会定位内置 node。
  不要假设系统 PATH 里有 node，也不要 npm install（本项目零第三方依赖）。
- 所有命令在 `scripts/` 目录下执行（脚本间用相对路径 import）。

## 使用流程

### 第 1 步：确保浏览器就绪 + 对应平台已登录

抖音：
```bash
cd <skill-dir>/scripts && bash node.sh ensure.mjs
```
视频号：
```bash
cd <skill-dir>/scripts && bash node.sh ensure-wechat.mjs
```

输出一行 JSON。据 `loggedIn` 分支：

- `loggedIn: true` → 进入第 2 步。
- `needScan: true` → 把 `qrcode` 指向的图片用 present_files 展示给用户扫码：
  - 抖音 → "请用抖音 App 扫码登录"
  - 视频号 → "请用微信扫一扫登录视频号助手"
  用户确认登录后再跑一次对应的 ensure。
- `ready: false` → 浏览器未启动。抖音先跑一次 `ensure.mjs` 会自愈拉起；视频号依赖同一实例已起。

登录态都存在 `~/.workbuddy/douyin-profile`，各自扫码一次后长期复用；换机器需重新扫码。

### 第 2 步：上传并填写（默认不发布）

**抖音图文**（`image.mjs`）：
```bash
bash node.sh image.mjs --images "图1路径" "图2路径" --title "标题" --note "正文"
```

**抖音视频**（`video.mjs`）：
```bash
bash node.sh video.mjs --video "视频路径.mp4" --title "标题" --note "描述" --cover "封面图.png"
```

**微信视频号视频**（`wechat.mjs`）：
```bash
bash node.sh wechat.mjs --video "视频路径.mp4" --title "标题" --note "描述" --cover "封面图.png"
```

`--cover` 是可选的自定义封面（本地图片路径，也接受别名 `--thumbnail`）。不传则用平台默认封面。
封面只接受本地文件；用户给网址时先按上文下载到临时目录再传入。封面设置失败只降级截图提示，
**不阻断**发布闸、不自动发布——此时停在发布前，可看图后手动设置封面。

**微信视频号图文**（`wechat-image.mjs`）：
```bash
bash node.sh wechat-image.mjs --images "图1路径" "图2路径" --title "标题" --note "描述"
```

参数：

| 参数 | 适用 | 说明 |
|---|---|---|
| `--images` | 抖音图文 / 视频号图文 | 一个或多个图片路径（必填），png/jpg/jpeg/webp；视频号最多 18 张、单张 ≤20MB |
| `--video` | 抖音视频 / 视频号视频 | 单个视频路径（必填），mp4/mov/webm 等 |
| `--title` | 通用 | 作品标题/描述（必填）；视频号图文标题 22 字符内 |
| `--note` | 通用 | 正文/追加描述，可选 |
| `--notef` | 通用 | 正文/描述从文本文件读，可选 |
| `--tags` | 通用 | 话题标签，逗号分隔，自动加 `#`，可选 |
| `--short` | 视频号视频 | 短标题（6~16 字），可选 |
| `--cover` / `--thumbnail` | 抖音视频 / 视频号视频 | 自定义封面图的本地路径，可选；不传用平台默认封面 |
| `--publish` | 通用 | 加上才真正点击发表；不加则停在发布前 |
| `--cdp-port` | 通用 | CDP 端口，默认 9222 |

`--title` 落到各平台的位置略有差异：抖音图文/视频 → 作品标题输入框；视频号视频 → 描述编辑区（主体文案）；
视频号图文 → "图文标题"输入框，`--note`/`--tags` → "图文描述"编辑区。

脚本会打印每一步状态。默认停在发布前，此时向用户展示：已上传的内容、标题、描述，
并**明确询问是否发布**。这是对外可见操作，未经用户确认不得发布。

### 第 3 步：用户确认后发布

用户明确说"发布"后，重新执行一次带 `--publish` 的命令：

```bash
bash node.sh image.mjs  --images "..." --title "..." --publish
bash node.sh video.mjs  --video "..." --title "..." --publish
bash node.sh wechat.mjs       --video "..."  --title "..." --publish
bash node.sh wechat-image.mjs --images "..." --title "..." --publish
```

判定成功：抖音轮询到 `/content/manage`；视频号视频轮询到 URL 离开 `/post/create`；
视频号图文轮询到 URL 离开 `/post/finderNewLifeCreate`。

### 降级处理（脚本退出码 9）

脚本找不到控件时会先做多策略 DOM 降级，仍失败则截图 + 导出坐标清单，以退出码 9 停止（未上传、未发布）。此时 agent 应：

1. 把降级输出的截图路径用 present_files 展示，自己看图识别目标按钮。
2. 可跑 `bash node.sh click.mjs --list` 读最近一次坐标清单（文本 + 全局坐标 + 是否禁用）。
3. 视口内按钮用 `click.mjs --x <x> --y <y>`；视口外或看不清用 `click.mjs --text "按钮文本"`（自动滚动定位）。
4. 若目标是最终"发布/发表"，必须先向用户展示已上传内容、标题、描述并获明确同意，才加 `--confirm-publish`。
5. 若确认页面结构改版，读 `references/troubleshooting.md` 的选择器速查，修正脚本后重跑。

## 交互准则

- 用户给出图片/视频 URL 时，先用 `curl -L` 下载到本地（存工作区，避免中文文件名，必要时改名），
  再传给 `--images`（图）或 `--video`（视频）。
- 标题/描述缺失时先向用户询问，不要臆造。
- **本地文件永不删；URL 素材只是临时保留**：脚本只读用户给的路径，从不 `unlink`/`rm`，用户本地文件永远不动。从网址下载的素材一律存到统一临时目录 `~/.workbuddy/social-publish-tmp/`，属**临时保留**；旧目录 `~/.workbuddy/douyin-publish-tmp/` 仍会被清理脚本兼容读取。清理时先跑 `bash node.sh cleanup.mjs` 看清单，用户明确同意后再加 `--confirm` 移入废纸篓（`--all` 连降级截图一起清）；绝不永久删除。
- **上传控件的查找与失败处理（分层降级）**：全部按 DOM 节点找，不点系统文件框、不模拟快捷键。
  - 第 ① 层 多策略 DOM：精确 selector → 放宽 accept → 文本/placeholder 匹配 → shadow DOM 穿透，跨所有 frame（`fallback.mjs` 的 `findFileInputMulti` / `findElementMulti`）。
  - 第 ② 层 视觉兜底：全部失败后 `visualFallback()` 截整页图 + 导出「当前视口内可见可点击元素的文本 + 全局坐标」JSON 到临时目录，打印路径并以退出码 9 结束（此时未上传、未发布）。agent 必须用 present_files 展示截图给用户/自己看图识别。
  - 第 ③ 层 坐标/文本点击：视口内按钮 `bash node.sh click.mjs --x <x> --y <y>`；视口外或看不清用 `--text "按钮文本"`（内部自动滚动定位）。`click.mjs --list` 可列最近坐标清单。降级点击只找同一个控件，绝不盲点其它元素。
  - 抖音上传框轮询 20×0.5s、视频号 40×1s；`cdp.mjs` 所有命令 20s 超时，避免弹窗卡死脚本。
- **发布前务必确认，绝不自动发布**：四个脚本默认不加 `--publish`，只上传填写、停在发布前；必须先向用户展示内容并得到明确同意，才可加 `--publish` 重跑。视频号图文仅在"打开上传页"的导航阶段自动确认 beforeunload 提示，表单就绪后立即关闭，后续弹窗（含发表确认）一律不碰。
- **降级绝不绕过发布确认**：`click.mjs` 对文本精确等于"发布/发表"的最终按钮强制要求 `--confirm-publish`（=已向用户展示内容并获明确同意）；"发表视频/发表图文/发布图文 tab"是入口按钮，不触发该锁。脚本走到降级退出码 9 时一律停手，等 agent/用户决定下一步。
- 视频比图文上传/转码慢，发表按钮在转码完成前可能 disabled；脚本会等待按钮可用。
- 视频号可能弹"切换视频号"对话框遮挡表单，脚本会尝试关闭；若遇"实名验证"弹窗需用户在浏览器里手动完成。
- 视频号图文入口较隐蔽：首页卡片 iframe 里点「最近图文」才出现「发表图文」；脚本优先直连 `/post/finderNewLifeCreate`（实测可挂载），被弹回首页才走该点击兜底。
- 若页面结构变化导致选择器失效，读 `references/troubleshooting.md` 的"选择器速查"再调整脚本。

## 资源

- `scripts/node.sh` — 定位 WorkBuddy 自带 Node，所有脚本的入口
- `scripts/ensure.mjs` — 浏览器自愈启动 + profile 持久化 + 抖音登录检测/二维码
- `scripts/ensure-wechat.mjs` — 视频号登录检测/二维码（共用浏览器实例）
- `scripts/image.mjs` — 抖音图文发布（图片 → 标题/正文 → 可选发布）
- `scripts/video.mjs` — 抖音视频发布（视频 → 标题/描述 → 可选发布）
- `scripts/cover.mjs` — 视频封面设置（抖音 `dy-creator-content-modal` / 视频号 `weui-desktop-dialog`，避开 AI 参考图 input；失败返回原因不抛异常）
- `scripts/wechat.mjs` — 微信视频号视频发布（穿透 iframe 传视频 → 标题/描述 → 可选封面 → 可选发表）
- `scripts/wechat-image.mjs` — 微信视频号图文发布（穿透 iframe 传图片 → 图文标题/描述 → 可选发表）
- `scripts/cdp.mjs` — 零依赖 CDP 客户端（`evaluate` / `evaluateInFrame` / `setFileInputFiles` / `setFileInputFilesInFrames` / `clickAt` / `captureScreenshot` / `dumpClickables`）
- `scripts/fallback.mjs` — 多策略 DOM 降级查找 + 截图/坐标清单视觉兜底；定义临时目录 `TMP_DIR`
- `scripts/click.mjs` — 看图后按坐标/文本兜底点击；`--list` 列最近坐标清单；发布按钮强制确认锁
- `scripts/cleanup.mjs` — 临时素材清理（默认只列；`--confirm` 移废纸篓；`--all` 含降级截图）
- `references/troubleshooting.md` — 技术原理、踩坑记录、选择器速查
