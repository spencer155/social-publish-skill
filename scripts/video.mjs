// 抖音视频发布主流程（零第三方依赖，走 WorkBuddy 自带 Node 22 内置能力）
// 前置：先跑 ensure.mjs 确保浏览器就绪且已登录。
// 流程：上传视频(CDP setFileInputFiles 直传，系统文件框不出现) → 等待转码 → 填标题/描述 → 可选发布。
// 默认不发布；只有显式 --publish 才点发布按钮。
//
//   node.sh video.mjs --video /path/a.mp4 --title "标题"
//                     [--note 描述 | --notef file.txt] [--tags a,b] [--publish]

import { CDP, findPageTab, sleep } from "./cdp.mjs";
import { findFileInputMulti, findElementMulti, visualFallback } from "./fallback.mjs";
import { setDouyinCover } from "./cover.mjs";
import { existsSync, readFileSync } from "node:fs";

function parseArgs(argv) {
  const o = { video: "", title: "", note: "", tags: [], cover: "", publish: false, cdpPort: 9222 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--video") o.video = argv[++i] || "";
    else if (a === "--title") o.title = argv[++i] || "";
    else if (a === "--note") o.note = argv[++i] || "";
    else if (a === "--notef") { const f = argv[++i]; o.note = f && existsSync(f) ? readFileSync(f, "utf8") : ""; }
    else if (a === "--tags") o.tags = (argv[++i] || "").split(",").filter(Boolean);
    else if (a === "--cover" || a === "--thumbnail") o.cover = argv[++i] || "";
    else if (a === "--publish") o.publish = true;
    else if (a === "--cdp-port") o.cdpPort = Number(argv[++i] || 9222);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
process.env.CDP_PORT = String(args.cdpPort);
const log = (m) => console.log("[douyin-video] " + m);

if (!args.video) {
  console.error("用法: node.sh video.mjs --video <视频路径> --title <标题> [--note 描述] [--tags a,b] [--cover 封面图] [--publish]");
  process.exit(1);
}
if (!existsSync(args.video)) { console.error("视频不存在:", args.video); process.exit(1); }
if (args.cover && !existsSync(args.cover)) { console.error("封面图不存在:", args.cover); process.exit(1); }

const tab = await findPageTab("douyin.com");
const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
await cdp.send("Page.enable");
await cdp.enableDom();

try {
  // 0. 登录态复检（幂等，防止用户中途掉登录）
  const pre = await cdp.evaluate(`(() => {
    const t = document.body?.innerText?.slice(0,600) || "";
    return { logged: !!document.querySelector('[class*=avatar]') && !/扫码登录|请登录/.test(t) };
  })()`);
  if (!pre.logged) {
    log("未登录，请先运行 ensure.mjs 扫码后再发布。");
    process.exitCode = 2;
    process.exit(2);
  }

  // 1. 打开视频上传页（默认就是"发布视频"tab，无需 default-tab 参数）
  log("打开视频上传页…");
  await cdp.evaluate(`location.assign('https://creator.douyin.com/creator-micro/content/upload')`);
  await sleep(3000);
  // 等待 video file input 出现：多策略降级
  let inputHit = null;
  for (let i = 0; i < 20; i++) {
    inputHit = await findFileInputMulti(cdp, "video");
    if (inputHit) break;
    await sleep(500);
  }
  if (!inputHit) {
    const v = await visualFallback(cdp, "dy-video-input", "抖音视频：找不到视频上传框");
    log(`未找到视频上传输入框，已截图并导出可点击元素清单，停在降级点（未上传、未发布）。截图=${v.shot}`);
    process.exitCode = 9; process.exit(9);
  }

  // 2. CDP 直传视频（核心：系统文件对话框不出现）
  log("上传视频（CDP 直传，视频较大时请耐心等待）…");
  await cdp.send("DOM.setFileInputFiles", { files: [args.video], backendNodeId: inputHit.backendNodeId });
  log(`视频已提交上传 (frame=${inputHit.frameId})`);

  // 3. 轮询进入视频编辑页（URL 含 /post/video 或 publish）
  let url = "";
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    url = await cdp.evaluate("location.href");
    if (url.includes("/post/video") || url.includes("/post/") || url.includes("publish?enter_from")) break;
  }
  if (!url.includes("/post/") && !url.includes("publish")) { log("等待编辑页超时，当前 URL: " + url); process.exitCode = 3; process.exit(3); }
  log("已进入视频编辑页");

  // 4. 填标题（精确匹配主标题框，排除"付费场景标题"）
  if (args.title) {
    const ok = await cdp.evaluate(`(() => {
      const el = document.querySelector('input[placeholder*="填写作品标题"]') || [...document.querySelectorAll('input')].find(e=>(e.placeholder||'').includes('作品标题'));
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(args.title)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    log(ok ? "标题已填: " + args.title : "未找到标题框，标题未填");
  }

  // 5. 填描述（contenteditable，支持话题标签）
  let note = args.note || "";
  if (args.tags.length) note = (note ? note + " " : "") + args.tags.map(t => "#" + t).join(" ");
  if (note) {
    const ok = await cdp.evaluate(`(() => {
      const el = document.querySelector('div[contenteditable="true"]');
      if (!el) return false;
      el.focus();
      el.innerHTML = ${JSON.stringify(note)}.replace(/\\n/g, '<br>');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    log(ok ? "描述已填" : "未找到描述框，描述未填");
  }
  await sleep(1000);

  // 5.5 可选封面（--cover）：在发布前设置；失败只降级截图提示，不阻断发布闸、不自动发布
  if (args.cover) {
    log("设置视频封面: " + args.cover);
    let r;
    try { r = await setDouyinCover(cdp, args.cover); }
    catch (e) { r = { ok: false, reason: e.message }; }
    if (r.ok) {
      log("✅ 封面已设置");
    } else {
      log("⚠️ 封面设置失败: " + r.reason + "（封面为可选项，视频仍停在发布前；可截图后手动设置）");
      await visualFallback(cdp, "dy-video-cover", "抖音封面设置失败: " + r.reason);
    }
  }

  // 6. 定位发布按钮：DOM → 多策略降级 → 截图兜底（等转码完成期间反复找）
  let btn = { found: false };
  for (let i = 0; i < 15; i++) {
    btn = await cdp.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent?.trim() === '发布');
      return b ? { found: true, disabled: b.disabled, via: 'dom' } : { found: false };
    })()`);
    if (btn.found) break;
    await sleep(1000);
  }
  if (!btn.found) {
    const hit = await findElementMulti(cdp, { texts: ["发布"], selectors: ["button[type=submit]"] });
    if (hit) { btn = { found: true, disabled: hit.disabled, via: "fallback", x: hit.x, y: hit.y }; log("发布按钮经降级定位: (" + hit.x + "," + hit.y + ")"); }
  }
  log("发布按钮: " + JSON.stringify(btn));

  if (args.publish) {
    if (!btn.found) { await visualFallback(cdp, "dy-video-publish", "抖音视频：找不到发布按钮"); log("发布按钮未找到，停在降级点（未发布）。"); process.exitCode = 9; process.exit(9); }
    if (btn.disabled) { log("发布按钮不可用（可能视频仍在上传/转码中），未发布。"); process.exitCode = 4; process.exit(4); }
    log("点击发布…");
    if (btn.via === "fallback") await cdp.clickAt(btn.x, btn.y);
    else await cdp.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent?.trim()==='发布'); b?.click(); return !!b; })()`);
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const u = await cdp.evaluate("location.href");
      if (u.includes("/content/manage")) { log("✅ 发布成功，已跳转作品管理页"); break; }
      if (i === 19) log("已点发布但未检测到跳转，请手动确认。当前: " + u);
    }
  } else {
    log("✅ 已上传并填写完毕，停在发布前（未发布）。加 --publish 才会发布。");
  }
} catch (e) {
  console.error("[douyin-video] " + e.message);
  process.exitCode = 1;
} finally {
  cdp.close();
}
