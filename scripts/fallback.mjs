// 控件查找降级模块（零第三方依赖）
// 分层策略：① 多策略 DOM 查找（精确 selector → 放宽条件 → 文本/placeholder 匹配 → shadow DOM 穿透，跨所有 frame）
//           ② 全部失败 → 截整页图 + dump 所有可见可点击元素的「文本 + 全局坐标」→ 交 AI 看图识别
//           ③ AI 看图后用 click.mjs 按坐标/文本点击（发布按钮强制要求用户确认）
// 重要：降级只是「换一种方式找同一个控件」，绝不盲点、绝不绕过发布确认。

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// 统一的临时素材 / 降级截图目录：URL 下载的素材与查找失败的截图都放这里，用完可清理
// 新目录为 social-publish-tmp；旧目录 douyin-publish-tmp 仅作兼容读取，不再写入。
export const TMP_DIR = join(homedir(), ".workbuddy", "social-publish-tmp");
export const LEGACY_TMP_DIR = join(homedir(), ".workbuddy", "douyin-publish-tmp");

export function ensureTmpDir() {
  mkdirSync(TMP_DIR, { recursive: true });
  return TMP_DIR;
}

// ① 多策略找 file input：先按 accept 精确，再放宽到任意 file input，含 shadow DOM 穿透。
// 返回 { frameId, backendNodeId } 或 null；拿到 backendNodeId 后由 cdp.setFileInputFiles 设置文件。
export async function findFileInputMulti(cdp, acceptHint = "") {
  const frames = await cdp.listFrames();
  const build = (hint) => `(() => {
    const hitAmong = (all) => ${hint
      ? `all.find(e => (e.accept || '').toLowerCase().includes(${JSON.stringify(hint)})) || null`
      : `all[0] || null`};
    const direct = hitAmong([...document.querySelectorAll('input[type=file]')]);
    if (direct) return direct;
    // 穿透 open shadow root
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) {
          const inner = hitAmong([...el.shadowRoot.querySelectorAll('input[type=file]')]);
          if (inner) return inner;
          const deep = walk(el.shadowRoot);
          if (deep) return deep;
        }
      }
      return null;
    };
    return walk(document);
  })()`;

  // 先精确后放宽，避免把错误类型的 input（如 video）塞成 image
  const attempts = acceptHint ? [build(acceptHint), build("")] : [build("")];
  for (const expr of attempts) {
    for (const frameId of frames) {
      try {
        const r = await cdp.send("Runtime.evaluate", {
          expression: expr,
          contextId: cdp.contexts.get(frameId),
        });
        if (!r.result?.objectId) continue;
        const d = await cdp.send("DOM.describeNode", { objectId: r.result.objectId });
        const backendNodeId = d.node?.backendNodeId;
        if (!backendNodeId) continue;
        return { frameId, backendNodeId };
      } catch {}
    }
  }
  return null;
}

// ① 多策略找普通控件（按钮 / 输入框 / 编辑区）：CSS 选择器 → 精确文本 → 包含文本 → placeholder。
// 返回 { frameId, x, y, text, disabled } 或 null。坐标为含 iframe 偏移的全局视口坐标。
export async function findElementMulti(cdp, opts = {}) {
  const { selectors = [], texts = [], placeholders = [], visibleOnly = true, rootSelector = "" } = opts;
  const expr = `(() => {
    // rootSelector：把查找限定在某个容器内（如封面弹窗 div.dy-creator-content-modal），
    // 避免命中页面上同名的其它按钮；容器不存在时退化为整个 document。
    const root = ${rootSelector ? `document.querySelector(${JSON.stringify(rootSelector)}) || document` : `document`};
    const vis = (el) => ${visibleOnly
      ? `(() => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; })()`
      : `true`};
    const css = ${JSON.stringify(selectors)};
    const texts = ${JSON.stringify(texts)};
    const phs = ${JSON.stringify(placeholders)};
    let el = null;
    for (const s of css) { try { const e = root.querySelector(s); if (e && vis(e)) { el = e; break; } } catch {} }
    if (!el && texts.length) {
      const cands = [...root.querySelectorAll('button,a,[role=button],div,span')];
      for (const t of texts) {
        const hit = cands.find(e => (e.innerText || '').trim() === t && vis(e))
                 || cands.find(e => (e.innerText || '').trim().includes(t) && vis(e));
        if (hit) { el = hit; break; }
      }
    }
    if (!el && phs.length) {
      for (const p of phs) {
        const hit = [...root.querySelectorAll('input,textarea')].find(e => (e.placeholder || '').includes(p) && vis(e));
        if (hit) { el = hit; break; }
      }
    }
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    const f = window.frameElement ? window.frameElement.getBoundingClientRect() : { left: 0, top: 0 };
    return {
      x: Math.round(r.left + r.width / 2 + f.left),
      y: Math.round(r.top + r.height / 2 + f.top),
      text: (el.innerText || el.value || el.placeholder || '').trim().slice(0, 60),
      disabled: !!(el.disabled || String(el.className || '').includes('disabled'))
    };
  })()`;

  for (const frameId of await cdp.listFrames()) {
    try {
      const v = await cdp.evaluateInFrame(frameId, expr);
      if (v && typeof v === "object") return { frameId, ...v };
    } catch {}
  }
  return null;
}

// ② 视觉兜底：截整页图 + dump 可见可点击元素坐标清单，打印给 AI 看的降级提示。
// 调用方随后应 exit 专用退出码 9，由 agent 看图并决定下一步，绝不自行盲点。
export async function visualFallback(cdp, label, reason = "") {
  ensureTmpDir();
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const shot = join(TMP_DIR, `fallback-${label}-${ts}.png`);
  const data = await cdp.captureScreenshot("png");
  writeFileSync(shot, Buffer.from(data, "base64"));

  let url = "";
  try { url = await cdp.evaluate("location.href"); } catch {}
  const clickables = await cdp.dumpClickables();
  const dump = join(TMP_DIR, `fallback-${label}-${ts}.json`);
  writeFileSync(dump, JSON.stringify({ label, reason, url, time: new Date().toISOString(), clickables }, null, 2));

  console.error(`[降级] DOM 多策略查找仍未找到「${label}」${reason ? "：" + reason : ""}`);
  console.error(`[降级] 整页截图: ${shot}`);
  console.error(`[降级] 可点击元素坐标清单: ${dump}（当前视口内 ${clickables.length} 个）`);
  console.error("[降级] 请 AI 查看截图识别目标按钮：视口内用 click.mjs --x/--y，视口外/看不到时用 --text \"按钮文本\"（会自动滚动定位）。");
  console.error("[降级] 涉及发布必须先取得用户确认，click.mjs 对「发布/发表」强制要求 --confirm-publish。");
  return { shot, dump, clickables, url };
}
