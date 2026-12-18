// 微信视频号视频发布主流程（零第三方依赖，走 WorkBuddy 自带 Node 22 内置能力）
// 前置：先跑 ensure-wechat.mjs 确保浏览器就绪且视频号已登录。
// 流程：首页点"发表视频"进 create 页 → 穿透 iframe 传视频 → 填标题/描述 → 可选发表。
// 默认不发表；只有显式 --publish 才点"发表"按钮。
//
//   node.sh wechat.mjs --video /path/a.mp4 --title "标题"
//                      [--note 描述 | --notef file.txt] [--short 短标题] [--tags a,b] [--publish]

import { CDP, findPageTab, sleep } from "./cdp.mjs";
import { findFileInputMulti, findElementMulti, visualFallback } from "./fallback.mjs";
import { setWechatCover } from "./cover.mjs";
import { existsSync, readFileSync } from "node:fs";

const HOME_URL = "https://channels.weixin.qq.com/platform";
const CREATE_URL = "https://channels.weixin.qq.com/platform/post/create";

function parseArgs(argv) {
  const o = { video: "", title: "", note: "", short: "", tags: [], cover: "", publish: false, cdpPort: 9222 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--video") o.video = argv[++i] || "";
    else if (a === "--title") o.title = argv[++i] || "";
    else if (a === "--note") o.note = argv[++i] || "";
    else if (a === "--notef") { const f = argv[++i]; o.note = f && existsSync(f) ? readFileSync(f, "utf8") : ""; }
    else if (a === "--short") o.short = argv[++i] || "";
    else if (a === "--tags") o.tags = (argv[++i] || "").split(",").filter(Boolean);
    else if (a === "--cover" || a === "--thumbnail") o.cover = argv[++i] || "";
    else if (a === "--publish") o.publish = true;
    else if (a === "--cdp-port") o.cdpPort = Number(argv[++i] || 9222);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
process.env.CDP_PORT = String(args.cdpPort);
const log = (m) => console.log("[wechat] " + m);

if (!args.video) {
  console.error("用法: node.sh wechat.mjs --video <视频路径> --title <标题> [--note 描述] [--short 短标题] [--tags a,b] [--cover 封面图] [--publish]");
  process.exit(1);
}
if (!existsSync(args.video)) { console.error("视频不存在:", args.video); process.exit(1); }
if (args.cover && !existsSync(args.cover)) { console.error("封面图不存在:", args.cover); process.exit(1); }

// 视频号用独立标签（channels.weixin.qq.com），新建时导航到首页
const tab = await findPageTab("channels.weixin.qq.com", HOME_URL);
const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
await cdp.send("Page.enable");
await cdp.enableDom();

try {
  // 0. 登录态检测：被跳到 login.html 或存在微信二维码 iframe 视为未登录
  let url = await cdp.evaluate("location.href");
  const notLogged = async () => {
    const u = await cdp.evaluate("location.href");
    if (u.includes("login.html")) return true;
    const hasQrFrame = await cdp.evaluate(`(() => { try { return [...document.querySelectorAll('iframe')].some(f => (f.src||'').includes('qrconnect')); } catch { return false; } })()`);
    return !!hasQrFrame;
  };
  if (url.includes("login.html") || await notLogged()) {
    log("视频号未登录，请先运行 ensure-wechat.mjs 扫码后再发布。");
    process.exitCode = 2;
    process.exit(2);
  }

  // 1. 打开 create 页（实测直连可正常挂载表单；部分环境需从首页点"发表视频"）
  log("打开视频号上传页…");
  await cdp.evaluate(`location.assign(${JSON.stringify(CREATE_URL)})`);
  await sleep(4500);
  if (await notLogged()) { log("视频号登录已失效，请重新扫码。"); process.exitCode = 2; process.exit(2); }
  url = await cdp.evaluate("location.href");
  // 若被弹回首页，尝试点"发表视频"按钮（用真实鼠标事件， Vue 才认）
  if (!url.includes("/post/create")) {
    log("被弹回首页，尝试点击「发表视频」…");
    let clicked = false;
    for (const frameId of await cdp.listFrames()) {
      const rect = await cdp.evaluateInFrame(frameId, `(() => {
        const b = [...document.querySelectorAll('button')].find(x => (x.innerText||'').trim() === '发表视频' && x.offsetParent !== null);
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width/2, y: r.top + r.height/2 };
      })()`);
      if (rect) {
        // iframe 内坐标需要加上 iframe 在视口的偏移
        const off = await cdp.getFrameOffset(frameId);
        const X = rect.x + (off?.x || 0), Y = rect.y + (off?.y || 0);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: X, y: Y, button: "none" });
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: X, y: Y, button: "left", clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: X, y: Y, button: "left", clickCount: 1 });
        clicked = true;
        break;
      }
    }
    if (clicked) { await sleep(3500); url = await cdp.evaluate("location.href"); }
  }

  // 2. 等 create 页表单挂载：多策略降级找 file input（跨 frame / shadow DOM）
  log("等待上传表单加载…");
  let inputHit = null;
  for (let i = 0; i < 40; i++) {
    url = await cdp.evaluate("location.href");
    inputHit = await findFileInputMulti(cdp, "video");
    if (inputHit) break;
    await sleep(1000);
  }
  if (!inputHit) {
    const v = await visualFallback(cdp, "wx-video-input", "视频号视频：找不到上传框，当前URL=" + url);
    log(`未找到视频上传框，已截图并导出可点击元素清单，停在降级点。截图=${v.shot}`);
    process.exitCode = 9; process.exit(9);
  }

  // 3. 穿透 iframe 直传视频
  log("上传视频（CDP 直传，视频较大时请耐心等待）…");
  await cdp.send("DOM.setFileInputFiles", { files: [args.video], backendNodeId: inputHit.backendNodeId });
  log(`视频已提交上传 (frame=${inputHit.frameId})`);

  // 4. 关掉可能遮挡的"切换视频号"弹窗 / 等实名验证（基础版：仅尝试关闭，不自动验证）
  await sleep(2000);
  const dismissDialog = `(() => {
    const sel = ['.changeAccount-dialog button', '.common-dialog button', '.weui-desktop-dialog__close-btn'];
    for (const s of sel) {
      const b = [...document.querySelectorAll(s)].find(x => /取消|关闭|×/.test((x.innerText||'').trim()) || String(x.className).includes('close'));
      if (b) { b.click(); return true; }
    }
    document.querySelectorAll('.mask').forEach(e => e.remove());
    return false;
  })()`;
  const frames4 = await cdp.listFrames();
  for (const frameId of frames4) { try { await cdp.evaluateInFrame(frameId, dismissDialog); } catch {} }

  // 5. 填标题/描述到主编辑区 div.input-editor（视频号描述就是大编辑区）
  // 用户 --title 作为主体文案；--note 追加到下一行；--tags 转 #话题
  let body = args.title || "";
  if (args.note) body += "\n" + args.note;
  if (args.tags.length) body += "\n" + args.tags.map(t => "#" + t).join(" ");
  if (body) {
    let filled = false;
    for (const frameId of await cdp.listFrames()) {
      try {
        filled = await cdp.evaluateInFrame(frameId, `(() => {
          const el = document.querySelector('div.input-editor');
          if (!el) return false;
          el.focus();
          const lines = ${JSON.stringify(body)}.split('\\n');
          // 逐行插入：文本 + Enter，让编辑器识别为原生输入
          for (let i=0;i<lines.length;i++) {
            if (lines[i]) document.execCommand('insertText', false, lines[i]);
            if (i<lines.length-1) document.execCommand('insertLineBreak');
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        if (filled) break;
      } catch {}
    }
    log(filled ? "标题/描述已填" : "未找到描述编辑区，文案未填");
  }

  // 6. 填短标题（可选）
  if (args.short) {
    for (const frameId of await cdp.listFrames()) {
      try {
        const ok = await cdp.evaluateInFrame(frameId, `(() => {
          const el = document.querySelector('input[placeholder="填写短标题有机会获得更多流量"]');
          if (!el) return false;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, ${JSON.stringify(args.short)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
        if (ok) { log("短标题已填: " + args.short); break; }
      } catch {}
    }
  }

  // 6.5 可选封面（--cover）：在发表前设置；失败只降级截图提示，不阻断发表闸、不自动发表
  if (args.cover) {
    log("设置视频号封面: " + args.cover);
    let r;
    try { r = await setWechatCover(cdp, args.cover); }
    catch (e) { r = { ok: false, reason: e.message }; }
    if (r.ok) {
      log("✅ 封面已设置");
    } else {
      log("⚠️ 封面设置失败: " + r.reason + "（封面为可选项，视频仍停在发表前；可截图后手动设置）");
      await visualFallback(cdp, "wx-video-cover", "视频号封面设置失败: " + r.reason);
    }
  }

  // 7. 等"发表"按钮可用（视频转码完成前 disabled）
  log("等待视频上传完成（发表按钮可用）…");
  let btnState = { found: false };
  for (let i = 0; i < 120; i++) {
    for (const frameId of await cdp.listFrames()) {
      try {
        const s = await cdp.evaluateInFrame(frameId, `(() => {
          const b = [...document.querySelectorAll('button')].find(x => (x.innerText||'').trim() === '发表' && x.offsetParent !== null);
          if (!b) return null;
          const cls = String(b.className||'');
          return { found: true, disabled: b.disabled || cls.includes('disabled') };
        })()`);
        if (s) { btnState = s; break; }
      } catch {}
    }
    if (btnState.found && !btnState.disabled) break;
    if (i % 15 === 0 && i > 0) log(`  仍在上传/转码中（已等 ${i}s）…`);
    await sleep(1000);
  }
  if (!btnState.found) {
    const hit = await findElementMulti(cdp, { texts: ["发表"] });
    if (hit) { btnState = { found: true, disabled: hit.disabled, via: "fallback", x: hit.x, y: hit.y }; log("发表按钮经降级定位: (" + hit.x + "," + hit.y + ")"); }
  }
  log("发表按钮: " + JSON.stringify(btnState));

  if (args.publish) {
    if (!btnState.found) { await visualFallback(cdp, "wx-video-publish", "视频号视频：找不到发表按钮"); log("发表按钮未找到，停在降级点（未发表）。"); process.exitCode = 9; process.exit(9); }
    if (btnState.disabled) { log("发表按钮不可用，未发表。检查视频是否传完、是否需实名验证。"); process.exitCode = 4; process.exit(4); }
    log("点击发表…");
    if (btnState.via === "fallback") {
      await cdp.clickAt(btnState.x, btnState.y);
    } else {
      for (const frameId of await cdp.listFrames()) {
        try {
          const ok = await cdp.evaluateInFrame(frameId, `(() => {
            const b = [...document.querySelectorAll('button')].find(x => (x.innerText||'').trim() === '发表' && x.offsetParent !== null);
            if (b) { b.click(); return true; } return false;
          })()`);
          if (ok) break;
        } catch {}
      }
    }
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const u = await cdp.evaluate("location.href");
      if (!u.includes("/post/create")) { log("✅ 发表成功，页面已离开上传页: " + u); break; }
      if (i === 19) log("已点发表但未检测到跳转，请手动确认。当前: " + u);
    }
  } else {
    log("✅ 已上传并填写完毕，停在发表前（未发表）。加 --publish 才会发表。");
  }
} catch (e) {
  console.error("[wechat] 出错:", e.message);
  process.exitCode = 1;
} finally {
  cdp.close();
}
