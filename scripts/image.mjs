// 抖音图文发布主流程（零第三方依赖，走 WorkBuddy 自带 Node 22 内置能力）
// 前置：先跑 ensure.mjs 确保浏览器就绪且已登录。
// 流程：上传图片(CDP setFileInputFiles 直传，系统文件框不出现) → 填标题/正文 → 可选发布。
// 默认不发布；只有显式 --publish 才点发布按钮。
//
//   node.sh image.mjs --images /path/a.png /path/b.png --title "标题"
//                       [--note 正文 | --notef file.txt] [--tags a,b] [--publish]

import { CDP, findPageTab, sleep } from "./cdp.mjs";
import { findFileInputMulti, findElementMulti, visualFallback } from "./fallback.mjs";
import { existsSync, readFileSync } from "node:fs";

function parseArgs(argv) {
  const o = { images: [], title: "", note: "", tags: [], publish: false, cdpPort: 9222 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--images") { while (argv[++i] && !argv[i].startsWith("--")) o.images.push(argv[i]); i--; }
    else if (a === "--title") o.title = argv[++i] || "";
    else if (a === "--note") o.note = argv[++i] || "";
    else if (a === "--notef") { const f = argv[++i]; o.note = f && existsSync(f) ? readFileSync(f, "utf8") : ""; }
    else if (a === "--tags") o.tags = (argv[++i] || "").split(",").filter(Boolean);
    else if (a === "--publish") o.publish = true;
    else if (a === "--cdp-port") o.cdpPort = Number(argv[++i] || 9222);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
process.env.CDP_PORT = String(args.cdpPort);
const log = (m) => console.log("[douyin] " + m);

if (!args.images.length) {
  console.error("用法: node.sh image.mjs --images <图片...> --title <标题> [--note 正文] [--tags a,b] [--publish]");
  process.exit(1);
}
for (const img of args.images) {
  if (!existsSync(img)) { console.error("图片不存在:", img); process.exit(1); }
}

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

  // 1. 回到上传页并切到图文 tab
  log("打开图文上传页…");
  await cdp.evaluate(`location.assign('https://creator.douyin.com/creator-micro/content/upload?default-tab=3')`);
  await sleep(3000);
  const tabClicked = await cdp.evaluate(`(()=>{
    const els=[...document.querySelectorAll("*")].filter(e=>e.textContent?.trim()==="发布图文"&&e.children.length===0);
    if(!els[0]) return false; els[0].click(); return true;
  })()`);
  if (!tabClicked) log("未找到「发布图文」tab（可能已在图文页），继续检测上传框…");
  await sleep(1200);

  // 2. 等图片上传框出现：多策略降级（精确→放宽→shadow DOM→跨 frame）
  let inputHit = null;
  for (let i = 0; i < 20; i++) {
    inputHit = await findFileInputMulti(cdp, "image");
    if (inputHit) break;
    await sleep(500);
  }
  if (!inputHit) {
    const v = await visualFallback(cdp, "dy-image-input", "抖音图文：找不到图片上传框");
    log(`未找到图片上传输入框，已截图并导出可点击元素清单，停在降级点（未上传、未发布）。截图=${v.shot}`);
    process.exitCode = 9; process.exit(9);
  }

  // 3. CDP 直传图片（核心：系统文件对话框不出现）
  log(`上传 ${args.images.length} 张图片（CDP 直传）…`);
  await cdp.send("DOM.setFileInputFiles", { files: args.images, backendNodeId: inputHit.backendNodeId });
  log(`图片已提交上传 (frame=${inputHit.frameId})`);

  // 4. 轮询进入图文编辑页
  let url = "";
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    url = await cdp.evaluate("location.href");
    if (url.includes("/post/") || url.includes("/post/image")) break;
  }
  if (!url.includes("/post/")) { log("等待编辑页超时，当前 URL: " + url); process.exitCode = 3; process.exit(3); }

  // 5. 填标题（原生 setter + input 事件，绕过 React 受控组件）
  if (args.title) {
    await cdp.evaluate(`(() => {
      const el = document.querySelector('input[placeholder*="标题"]');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(args.title)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    log("标题已填: " + args.title);
  }

  // 6. 填正文（contenteditable，支持话题标签）
  let note = args.note || "";
  if (args.tags.length) note = (note ? note + " " : "") + args.tags.map(t => "#" + t).join(" ");
  if (note) {
    await cdp.evaluate(`(() => {
      const el = document.querySelector('div[contenteditable="true"]');
      if (!el) return false;
      el.focus();
      el.innerHTML = ${JSON.stringify(note)}.replace(/\\n/g, '<br>');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    log("正文已填");
  }
  await sleep(800);

  // 7. 定位发布按钮：DOM 精确 → 多策略文本/选择器降级 → 截图视觉兜底
  let btn = await cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent?.trim() === '发布');
    return b ? { found: true, disabled: b.disabled, via: 'dom' } : { found: false };
  })()`);
  if (!btn.found) {
    const hit = await findElementMulti(cdp, { texts: ["发布"], selectors: ["button[type=submit]"] });
    if (hit) { btn = { found: true, disabled: hit.disabled, via: "fallback", x: hit.x, y: hit.y }; log("发布按钮经降级定位: (" + hit.x + "," + hit.y + ")"); }
  }
  log("发布按钮: " + JSON.stringify(btn));

  if (args.publish) {
    if (!btn.found) { await visualFallback(cdp, "dy-image-publish", "抖音图文：找不到发布按钮"); log("发布按钮未找到，停在降级点（未发布）。"); process.exitCode = 9; process.exit(9); }
    if (btn.disabled) { log("发布按钮不可用，未发布。请检查标题/图片是否合规。"); process.exitCode = 4; process.exit(4); }
    log("点击发布…");
    if (btn.via === "fallback") await cdp.clickAt(btn.x, btn.y);
    else await cdp.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent?.trim()==='发布'); b?.click(); return !!b; })()`);
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      const u = await cdp.evaluate("location.href");
      if (u.includes("/content/manage")) { log("✅ 发布成功，已跳转作品管理页"); break; }
      if (i === 14) log("已点发布但未检测到跳转，请手动确认。当前: " + u);
    }
  } else {
    log("✅ 已上传并填写完毕，停在发布前（未发布）。加 --publish 才会发布。");
  }
} catch (e) {
  console.error("[douyin] 出错:", e.message);
  process.exitCode = 1;
} finally {
  cdp.close();
}
