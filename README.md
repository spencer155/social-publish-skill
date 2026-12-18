# social-publish-skill

抖音 / 微信视频号半自动发布 Skill，适配 WorkBuddy。把本地图片或视频上传到创作者中心，自动填写标题和描述，**默认停在发布前等待人工确认**。

> 旧仓库名 `douyin-publish-skill`、旧 Skill 名 `douyin-publish` 已迁移到 `social-publish`；GitHub 旧仓库地址会自动跳转到新地址，旧的本地入口保留为兼容说明。浏览器登录 profile 仍用历史路径 `~/.workbuddy/douyin-profile`，避免重新扫码。

支持四种组合：

- 抖音图文
- 抖音视频
- 微信视频号图文（图片动态）
- 微信视频号视频

## 特性

- **零第三方依赖**：只用 Node 22 内置的 `WebSocket` / `fs` / `crypto`，不用 `npm install`。
- **不用系统文件框**：通过 CDP `DOM.setFileInputFiles` 直接给 `<input type=file>` 塞文件，等价于 Playwright 的 `set_input_files`。
- **登录态持久**：独立 Chrome 实例 + 持久 profile（默认 `~/.workbuddy/douyin-profile`），扫码一次，长期复用；不影响日常浏览器。
- **跨域 iframe 穿透**：视频号编辑器在 OOPIF 内，通过 `objectId → backendNodeId` 穿透设置文件。
- **视频自定义封面**：`--cover` 给抖音/视频号视频上传本地封面图，避开抖音 AI 参考图槽位；封面可选、失败不阻断发布。
- **分层降级**：多策略 DOM 查找 → 截图 + 可点击元素坐标清单 → 按坐标/文本点击。
- **发布安全锁**：默认不发布；只有显式 `--publish` 才点发布按钮，视觉降级点击也同样要求确认。

## 环境与前提

- 已验证：**macOS + Google Chrome + WorkBuddy**。其他系统需要能启动带 `--remote-debugging-port` 的 Chrome，并可能要调整 `scripts/ensure.mjs` 中的 Chrome 路径。
- WorkBuddy 自带 Node 22；脚本统一用 `scripts/node.sh` 定位运行环境，用户**不需要自己装 Node / Python**。
- 首次使用需要扫码登录：抖音用抖音 App 扫，视频号用微信扫。两个平台登录态互相独立。

## 安装

在 WorkBuddy 的 skills 目录中克隆本仓库：

```bash
mkdir -p ~/.workbuddy/skills
git clone https://github.com/spencer155/social-publish-skill.git ~/.workbuddy/skills/social-publish
```

然后**完全退出并重新打开 WorkBuddy**，技能自动生效。

也可以直接下载 ZIP，解压后把 `social-publish` 文件夹放到 `~/.workbuddy/skills/` 下。

放好后应能看到：

```text
~/.workbuddy/skills/social-publish/SKILL.md
```

## 使用方式

### 对 WorkBuddy 说一句话

```text
把这几张图片发到抖音图文，标题写「今天的好消息」，正文写「分享给大家～」
把这个视频发到抖音：/Users/me/视频.mp4，标题写「我的第一条视频」
把这几张图片发到视频号图文，标题写「今天的好消息」
把这个视频发到视频号：/Users/me/视频.mp4，标题写「欢迎关注」
```

图片 URL 也可以直接给，WorkBuddy 会先下载到临时目录。视频一次发一条；视频号图文最多 18 张、单张不超过 20MB，标题 22 字符内。

### 命令行（供调试）

所有命令在 `scripts/` 目录下执行：

```bash
cd ~/.workbuddy/skills/social-publish/scripts

# 1) 确保浏览器就绪并登录
bash node.sh ensure.mjs           # 抖音
bash node.sh ensure-wechat.mjs    # 视频号

# 2) 上传并填写（默认不发布）
bash node.sh image.mjs --images "图1.png" "图2.png" --title "标题" --note "正文"
bash node.sh video.mjs --video "视频.mp4" --title "标题" --note "描述" --cover "封面图.png"
bash node.sh wechat-image.mjs --images "图1.png" --title "标题" --note "描述"
bash node.sh wechat.mjs --video "视频.mp4" --title "标题" --note "描述" --cover "封面图.png"

# 3) 人工确认后，才加 --publish 重跑同一条命令
bash node.sh image.mjs --images "图1.png" --title "标题" --publish
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--images <路径...>` | 一个或多个图片路径（图文） |
| `--video <路径>` | 单个视频路径 |
| `--title <文本>` | 标题 |
| `--note <文本>` / `--notef <文件>` | 正文/描述 |
| `--tags a,b` | 话题标签，逗号分隔 |
| `--short <文本>` | 视频号视频短标题（6~16 字） |
| `--cover <路径>` / `--thumbnail` | 视频自定义封面的本地图片路径，可选；不传用平台默认封面 |
| `--cdp-port <端口>` | CDP 端口，默认 9222 |
| `--publish` | 真正点击发布；不加则停在发布前 |

`--title` 的落点：抖音图文/视频 → 作品标题；视频号视频 → 描述编辑区；视频号图文 → 图文标题框。`--note` / `--tags` 写入描述区。

## 安全约定

- **本地文件永不删除**：四个发布脚本只读用户传入的路径，不调用 `unlink` / `rmSync`。
- **URL 素材只是临时保留**：下载到 `~/.workbuddy/social-publish-tmp/`；旧目录 `~/.workbuddy/douyin-publish-tmp/` 仍会被兼容清理。运行 `bash node.sh cleanup.mjs` 先看清单，用户确认后加 `--confirm` 才移入废纸篓；`--all` 连降级截图一起清。
- **控件一律按 DOM 查找**：不点系统文件框、不模拟快捷键。找不到时先多策略 DOM 降级，仍失败则截图 + 导出当前视口可点击元素坐标，以退出码 9 停止。
- **封面可选、失败不发布**：`--cover` 设置失败只降级截图 + 醒目提示，不抛异常、不自动发布，仍停在发布前；已填好的标题/描述不丢失。
- **发布前必须确认**：默认只上传填写，不点发布。`click.mjs` 对文本精确等于「发布/发表」的最终按钮强制要求 `--confirm-publish`，防止视觉降级绕过确认。

## 目录结构

```text
SKILL.md                    技能入口：平台/类型判断与调用流程
README.md                   本说明
references/troubleshooting.md 技术原理、踩坑记录、选择器速查
scripts/node.sh             定位 WorkBuddy 自带 Node 22
scripts/ensure.mjs          浏览器自愈启动、抖音登录检测
scripts/ensure-wechat.mjs   视频号登录检测
scripts/image.mjs           抖音图文
scripts/video.mjs           抖音视频
scripts/wechat-image.mjs    视频号图文
scripts/wechat.mjs          视频号视频
scripts/cdp.mjs             零依赖 CDP 客户端
scripts/cover.mjs           视频封面设置（抖音/视频号，失败返回原因不阻断）
scripts/fallback.mjs        多策略 DOM 降级 + 截图/坐标清单
scripts/click.mjs           按坐标/文本兜底点击（发布需确认）
scripts/cleanup.mjs         临时素材清理（进废纸篓）
```

## License

MIT © 2026 spencer155
