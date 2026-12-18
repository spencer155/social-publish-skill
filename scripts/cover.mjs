// 视频封面设置模块（零第三方依赖，走 WorkBuddy 自带 Node 22 内置能力）
// 由 video.mjs（抖音）/ wechat.mjs（视频号）在视频上传后、发布前调用。
// 只接受本地图片路径；从网址下载的封面由 agent 先存到临时目录再传入。
// 关键坑（来自实机踩坑）：
//   抖音封面弹窗 div.dy-creator-content-modal 里有两个 file input：
//     ① 左侧「AI 生成参考图」(.semi-upload-drag-area-custom) —— 不要塞这里
//     ② 帧选择区「上传封面」(.semi-upload-drag-area-main-text) —— 才是真封面
//   必须按 main-text 容器精确定位，取不到再退而求其次取最后一个 input。
//   视频号封面入口在 div.horizontal-cover-wrap（4:3 动态封面），弹窗是 weui-desktop-dialog，
//   上传 input 在 .single-cover-uploader-wrap 内，上传后可能弹「裁剪封面图」需再点确定。
// 失败不抛异常：返回 {ok:false, reason}，由调用方决定是否截图降级；绝不自动发布。

import { sleep } from "./cdp.mjs";
import { findElementMulti } from "./fallback.mjs";

// 在任意 frame 内执行「返回一个元素」的表达式，拿到它的 backendNodeId（供 setFileInputFiles 跨 iframe 使用）
async function findNodeBackend(cdp, expression) {
  for (const frameId of await cdp.listFrames()) {
    try {
      const r = await cdp.send("Runtime.evaluate", {
        expression,
        contextId: cdp.contexts.get(frameId),
      });
      if (!r.result?.objectId) continue;
      const d = await cdp.send("DOM.describeNode", { objectId: r.result.objectId });
      if (d.node?.backendNodeId) return { frameId, backendNodeId: d.node.backendNodeId };
    } catch {}
  }
  return null;
}

// 弹窗是否还开着
async function dialogOpen(cdp, selector) {
  return !!(await findElementMulti(cdp, { selectors: [selector], visibleOnly: true }));
}

// ——————————————— 抖音 ———————————————
export async function setDouyinCover(cdp, coverPath) {
  // 0) 清掉 shepherd 新手引导浮层，否则会拦截封面点击
  try {
    await cdp.evaluate(`(() => { document.querySelectorAll('.shepherd-element,.shepherd-modal-overlay-container').forEach(e=>e.remove()); return true; })()`);
  } catch {}

  // 1) 找封面区并 hover，让「编辑封面/选择封面/设置封面」入口浮现
  let area = null;
  for (const s of ['[class*="cover-"] img', '[class*="cover"] img', '[class*="cover-"]']) {
    area = await findElementMulti(cdp, { selectors: [s] });
    if (area) break;
  }
  if (!area) return { ok: false, reason: "找不到封面区域（可能视频仍在转码）" };
  try {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: area.x, y: area.y, button: "none" });
  } catch {}
  await sleep(600);

  // 2) 点击入口打开弹窗；抖音组件对静默 click 常无效，用真实鼠标事件（clickAt）并校验弹窗是否出现
  let opened = false;
  for (let attempt = 0; attempt < 5 && !opened; attempt++) {
    const trigger = await findElementMulti(cdp, { texts: ["编辑封面", "选择封面", "设置封面"] }) || area;
    await cdp.clickAt(trigger.x, trigger.y);
    await sleep(1200);
    opened = await dialogOpen(cdp, "div.dy-creator-content-modal");
  }
  if (!opened) return { ok: false, reason: "封面弹窗未打开" };

  // 3) 精确定位「上传封面」的 input，避开 AI 参考图 input（塞错槽位会导致「完成」永远禁用）
  const inputExpr = `(() => {
    const d = document.querySelector('div.dy-creator-content-modal'); if (!d) return null;
    return d.querySelector('.semi-upload:has(.semi-upload-drag-area-main-text) input.semi-upload-hidden-input')
      || [...d.querySelectorAll('input.semi-upload-hidden-input')].pop()
      || d.querySelector('input[type=file]') || null;
  })()`;
  const inp = await findNodeBackend(cdp, inputExpr);
  if (!inp) return { ok: false, reason: "封面弹窗内找不到上传 input" };
  await cdp.send("DOM.setFileInputFiles", { files: [coverPath], backendNodeId: inp.backendNodeId });
  await sleep(3000);

  // 4) 等「完成」按钮解禁并点击（封面图处理完成前 disabled）
  let done = null;
  for (let i = 0; i < 30; i++) {
    done = await findElementMulti(cdp, { rootSelector: "div.dy-creator-content-modal", texts: ["完成"] });
    if (done && !done.disabled) break;
    await sleep(500);
  }
  if (!done) return { ok: false, reason: "找不到封面「完成」按钮" };
  if (done.disabled) return { ok: false, reason: "封面「完成」按钮一直禁用（图片可能未处理完）" };

  for (let attempt = 0; attempt < 4; attempt++) {
    await cdp.clickAt(done.x, done.y);
    await sleep(1200);
    if (!(await dialogOpen(cdp, "div.dy-creator-content-modal"))) return { ok: true };

    // 点「完成」后可能有二次确认（如未设横封面时问「确定完成？」）
    const confirm = await findElementMulti(cdp, {
      rootSelector: ".semi-modal-content",
      texts: ["确定", "确认", "仍然完成", "仍要完成", "继续"],
    });
    if (confirm) { await cdp.clickAt(confirm.x, confirm.y); await sleep(1000); }
    if (!(await dialogOpen(cdp, "div.dy-creator-content-modal"))) return { ok: true };

    done = await findElementMulti(cdp, { rootSelector: "div.dy-creator-content-modal", texts: ["完成"] });
    if (!done) break;
  }
  return { ok: false, reason: "点「完成」后封面弹窗仍未关闭，可能未生效" };
}

// ——————————————— 微信视频号 ———————————————
export async function setWechatCover(cdp, coverPath) {
  // 1) 等横版封面入口出现（4:3 视频号动态封面），视频转码完成前可能没有
  let entry = null;
  for (let i = 0; i < 30; i++) {
    entry = await findElementMulti(cdp, {
      selectors: ["div.horizontal-cover-wrap", 'div[class*="cover-wrap"]'],
    });
    if (entry) break;
    await sleep(500);
  }
  if (!entry) return { ok: false, reason: "找不到视频号封面入口（4:3 横版）" };
  await cdp.clickAt(entry.x, entry.y);
  await sleep(1200);

  // 2) 等封面弹窗
  let dialog = null;
  for (let i = 0; i < 12; i++) {
    dialog = await findElementMulti(cdp, {
      rootSelector: "div.weui-desktop-dialog",
      texts: ["编辑视频号动态封面", "编辑动态封面", "编辑封面"],
    });
    if (dialog) break;
    await sleep(500);
  }
  if (!dialog) return { ok: false, reason: "视频号封面弹窗未打开" };

  // 3) 弹窗内找上传 input（避开其它 dialog）
  const inputExpr = `(() => {
    const ds = [...document.querySelectorAll('div.weui-desktop-dialog')];
    const d = ds.find(x => /封面/.test((x.innerText||''))) || ds[0]; if (!d) return null;
    return d.querySelector('.single-cover-uploader-wrap input[type=file]')
      || d.querySelector('input[type=file]') || null;
  })()`;
  const inp = await findNodeBackend(cdp, inputExpr);
  if (!inp) return { ok: false, reason: "封面弹窗内找不到上传 input" };
  await cdp.send("DOM.setFileInputFiles", { files: [coverPath], backendNodeId: inp.backendNodeId });
  await sleep(2500);

  // 4) 点「确认」保存主弹窗
  let confirm = null;
  for (let i = 0; i < 12; i++) {
    confirm = await findElementMulti(cdp, { rootSelector: "div.weui-desktop-dialog", texts: ["确认", "确定"] });
    if (confirm && !confirm.disabled) break;
    await sleep(500);
  }
  if (!confirm) return { ok: false, reason: "封面「确认」按钮找不到" };
  await cdp.clickAt(confirm.x, confirm.y);
  await sleep(1000);

  // 5) 可能弹「裁剪封面图」，再点一次确定
  const crop = await findElementMulti(cdp, {
    rootSelector: "div.weui-desktop-dialog",
    texts: ["确定"],
  });
  if (crop && !crop.disabled) { await cdp.clickAt(crop.x, crop.y); await sleep(1000); }
  return { ok: true };
}
