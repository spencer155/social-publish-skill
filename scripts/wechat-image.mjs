// 微信视频号图文（图片动态）发布主流程（零第三方依赖，走 WorkBuddy 自带 Node 22 内置能力）
// 前置：先跑 ensure-wechat.mjs 确保浏览器就绪且视频号已登录。
// 流程：直连图文发表页 → 穿透 iframe 传图片 → 填图文标题/图文描述 → 可选发表。
// 默认不发表；只有显式 --publish 才点"发表"按钮。
//
//   node.sh wechat-image.mjs --images 图1.png 图2.png --title "标题"
//                            [--note 描述 | --notef file.txt] [--tags a,b] [--publish]

import { CDP, findPageTab, sleep } from "./cdp.mjs";
import { findFileInputMulti, findElementMulti, visualFallback } from "./fallback.mjs";
import { existsSync, readFileSync, statSync } from "node:fs";

const HOME_URL = "https://channels.weixin.qq.com/platform";
const IMAGE_URL = "https://channels.weixin.qq.com/platform/post/finderNewLifeCreate";
const MAX_IMAGES = 18;      // 视频号官方限制：最多 18 张
const MAX_BYTES = 20 * 1024 * 1024; // 单张不超过 20MB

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
const log = (m) => console.log("[wechat-image] " + m);

if (!args.images.length) {
  console.error("用法: node.sh wechat-image.mjs --images <图片...> --title <标题> [--note 描述] [--tags a,b] [--publish]");
  process.exit(1);
}
if (args.images.length > MAX_IMAGES) {
  console.error(`视频号图文最多 ${MAX_IMAGES} 张图片，当前 ${args.images.length} 张`);
  process.exit(1);
}
for (const img of args.images) {
  if (!existsSync(img)) { console.error("图片不存在:", img); process.exit(1); }
  if (statSync(img).size > MAX_BYTES) { console.error("单张图片超过 20MB:", img); process.exit(1); }
}

// 视频号用独立标签（channels.weixin.qq.com），新建时导航到首页
const tab = await findPageTab("channels.weixin.qq.com", HOME_URL);
const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
await cdp.send("Page.enable");
await cdp.enableDom();

// 仅在"打开上传页"的导航阶段自动接受 beforeunload 提示；
// 表单就绪后立刻关闭，任何后续弹窗（尤其发表确认）都不会被自动确认。
let autoAcceptDialogs = true;
cdp.on("Page.javascriptDialogOpening", (p) => {
  if (!autoAcceptDialogs) {
    log("检测到页面弹窗，未自动处理（请人工确认）: " + (p.message || "").slice(0, 80));
    return;
  }
  log("导航阶段弹窗，自动确认以继续: " + (p.message || "").slice(0, 80));
  cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
});

// 在指定 frame 中找元素并模拟真实鼠标点击（Vue/weui 组件对真实事件最稳）
async function realClickInFrames(expression) {
  for (const frameId of await cdp.listFrames()) {
    let rect = null;
    try {
      rect = await cdp.evaluateInFrame(frameId, `(() => {
        const el = ${expression};
        if (!el || el.offsetParent === null) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
    } catch {}
    if (!rect) continue;
    const off = await cdp.getFrameOffset(frameId);
    const X = rect.x + (off?.x || 0), Y = rect.y + (off?.y || 0);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: X, y: Y, button: "none" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: X, y: Y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: X, y: Y, button: "left", clickCount: 1 });
    return { frameId, x: X, y: Y };
  }
  return null;
}

try {
  // 0. 登录态检测：被跳到 login.html 或存在微信二维码 iframe 视为未登录
  const notLogged = async () => {
    const u = await cdp.evaluate("location.href");
    if (u.includes("login.html")) return true;
    const hasQrFrame = await cdp.evaluate(`(() => { try { return [...document.querySelectorAll('iframe')].some(f => (f.src||'').includes('qrconnect')); } catch { return false; } })()`);
    return !!hasQrFrame;
  };
  if (await notLogged()) {
    log("视频号未登录，请先运行 ensure-wechat.mjs 扫码后再发布。");
    process.exitCode = 2;
    process.exit(2);
  }

  // 1. 直连图文发表页（实测可正常挂载表单；编辑器在 micro/content iframe 内）
  log("打开视频号图文发表页…");
  await cdp.send("Page.navigate", { url: IMAGE_URL });
  await sleep(4500);
  if (await notLogged()) { log("视频号登录已失效，请重新扫码。"); process.exitCode = 2; process.exit(2); }

  // 直连偶尔会被弹回首页：此时点首页卡片 iframe 的「最近图文」→「发表图文」
  let url = await cdp.evaluate("location.href");
  if (!url.includes("/post/finderNewLifeCreate")) {
    log("被弹回首页，尝试点击「发表图文」…");
    for (const frameId of await cdp.listFrames()) {
      try {
        await cdp.evaluateInFrame(frameId, `(() => {
          const a=[...document.querySelectorAll('a')].find(e=>(e.innerText||'').trim()==='最近图文');
          if(a) a.click(); return !!a;
        })()`);
      } catch {}
    }
    await sleep(1200);
    await realClickInFrames(`[...document.querySelectorAll('button')].find(e => (e.innerText||'').trim() === '发表图文' && e.offsetParent !== null)`);
    await sleep(4000);
    url = await cdp.evaluate("location.href");
  }

  // 2. 等图文表单挂载：多策略降级找 file input（跨 frame / shadow DOM）
  log("等待图文上传表单加载…");
  let inputHit = null;
  for (let i = 0; i < 40; i++) {
    url = await cdp.evaluate("location.href");
    inputHit = await findFileInputMulti(cdp, "image");
    if (inputHit) break;
    await sleep(1000);
  }
  if (!inputHit) {
    const v = await visualFallback(cdp, "wx-image-input", "视频号图文：找不到图片上传框，当前URL=" + url);
    log(`未找到图片上传框，已截图并导出可点击元素清单，停在降级点。截图=${v.shot}`);
    process.exitCode = 9; process.exit(9);
  }
  // 表单已就绪：此后不再自动确认任何弹窗，发表环节的确认权完全留给用户
  autoAcceptDialogs = false;

  // 3. 穿透 iframe 直传图片（核心：系统文件对话框不出现）
  log(`上传 ${args.images.length} 张图片（CDP 直传）…`);
  await cdp.send("DOM.setFileInputFiles", { files: args.images, backendNodeId: inputHit.backendNodeId });
  log(`图片已提交上传 (frame=${inputHit.frameId})`);
  await sleep(2500);

  // 4. 关掉可能遮挡的弹窗（切换视频号 / 引导提示），不自动做实名验证
  const dismissDialog = `(() => {
    const sel = ['.changeAccount-dialog button', '.common-dialog button', '.weui-desktop-dialog__close-btn'];
    for (const s of sel) {
      const b = [...document.querySelectorAll(s)].find(x => /取消|关闭|×|我知道了/.test((x.innerText||'').trim()) || String(x.className).includes('close'));
      if (b) { b.click(); return true; }
    }
    document.querySelectorAll('.mask').forEach(e => e.remove());
    return false;
  })()`;
  for (const frameId of await cdp.listFrames()) { try { await cdp.evaluateInFrame(frameId, dismissDialog); } catch {} }

  // 5. 填图文标题（22 字符内；原生 setter + input/change 绕过 Vue 受控组件）
  if (args.title) {
    let filled = false;
    for (const frameId of await cdp.listFrames()) {
      try {
        filled = await cdp.evaluateInFrame(frameId, `(() => {
          const el = document.querySelector('input[placeholder*="填写标题"]');
          if (!el) return false;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, ${JSON.stringify(args.title)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
        if (filled) break;
      } catch {}
    }
    log(filled ? "图文标题已填: " + args.title : "未找到图文标题输入框");
  }

  // 6. 填图文描述（div.input-editor，用 execCommand 让编辑器识别为原生输入）
  let note = args.note || "";
  if (args.tags.length) note = (note ? note + "\n" : "") + args.tags.map(t => "#" + t).join(" ");
  if (note) {
    let filled = false;
    for (const frameId of await cdp.listFrames()) {
      try {
        filled = await cdp.evaluateInFrame(frameId, `(() => {
          const el = document.querySelector('div.input-editor');
          if (!el) return false;
          el.focus();
          const lines = ${JSON.stringify(note)}.split('\\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]) document.execCommand('insertText', false, lines[i]);
            if (i < lines.length - 1) document.execCommand('insertLineBreak');
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        if (filled) break;
      } catch {}
    }
    log(filled ? "图文描述已填" : "未找到图文描述编辑区");
  }
  await sleep(800);

  // 7. 等"发表"按钮可用（weui 用 class weui-desktop-btn_disabled 表示禁用，不是 disabled 属性）
  const btnExpr = `[...document.querySelectorAll('button')].find(e => (e.innerText||'').trim() === '发表' && e.offsetParent !== null)`;
  let btnState = { found: false, disabled: true };
  for (let i = 0; i < 60; i++) {
    for (const frameId of await cdp.listFrames()) {
      try {
        const s = await cdp.evaluateInFrame(frameId, `(() => {
          const b = ${btnExpr};
          if (!b) return null;
          const cls = String(b.className || '');
          return { found: true, disabled: b.disabled || cls.includes('disabled') };
        })()`);
        if (s) { btnState = s; break; }
      } catch {}
    }
    if (btnState.found && !btnState.disabled) break;
    await sleep(1000);
  }
  if (!btnState.found) {
    const hit = await findElementMulti(cdp, { texts: ["发表"] });
    if (hit) { btnState = { found: true, disabled: hit.disabled, via: "fallback", x: hit.x, y: hit.y }; log("发表按钮经降级定位: (" + hit.x + "," + hit.y + ")"); }
  }
  log("发表按钮: " + JSON.stringify(btnState));

  if (args.publish) {
    if (!btnState.found) { await visualFallback(cdp, "wx-image-publish", "视频号图文：找不到发表按钮"); log("发表按钮未找到，停在降级点（未发表）。"); process.exitCode = 9; process.exit(9); }
    if (btnState.disabled) { log("发表按钮不可用，未发表。请检查图片/标题是否合规。"); process.exitCode = 4; process.exit(4); }
    log("点击发表…");
    if (btnState.via === "fallback") {
      await cdp.clickAt(btnState.x, btnState.y);
    } else {
      const clicked = await realClickInFrames(btnExpr);
      if (!clicked) log("真实鼠标点击未命中，改用 DOM click");
      if (!clicked) {
        for (const frameId of await cdp.listFrames()) {
          try { if (await cdp.evaluateInFrame(frameId, `(() => { const b = ${btnExpr}; if (b) { b.click(); return true; } return false; })()`)) break; } catch {}
        }
      }
    }
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const u = await cdp.evaluate("location.href");
      if (!u.includes("/post/finderNewLifeCreate")) { log("✅ 发表成功，页面已离开图文发表页: " + u); break; }
      if (i === 19) log("已点发表但未检测到跳转，请手动确认。当前: " + u);
    }
  } else {
    log("✅ 已上传并填写完毕，停在发表前（未发表）。加 --publish 才会发表。");
  }
} catch (e) {
  console.error("[wechat-image] 出错:", e.message);
  process.exitCode = 1;
} finally {
  cdp.close();
}
