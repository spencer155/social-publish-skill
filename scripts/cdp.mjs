// 零依赖 CDP 客户端：Node 22 内置 WebSocket，直接连 Chrome 调试端口
// 这套连接器的核心优势：用 CDP 的 DOM.setFileInputFiles / Runtime.evaluate
// 直接操作页面，等价于 Playwright 的 set_input_files，绕开 macOS 系统文件对话框。

export const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const UPLOAD_URL = "https://creator.douyin.com/creator-micro/content/upload";
// 单条 CDP 命令的超时：页面弹窗/卡顿时 evaluate 会永久 pending，必须有上限，
// 否则脚本会静默挂死（且绝不能靠自动关弹窗去"解锁"，那可能误确认发布）。
const CDP_TIMEOUT_MS = Number(process.env.CDP_TIMEOUT_MS || 20000);

// 从调试端口拿到页面级 webSocketDebuggerUrl
// newUrl：找不到匹配标签时新建标签要导航到的地址（视频号传微信地址，抖音用默认）
export async function findPageTab(urlMatch = "douyin.com", newUrl = UPLOAD_URL) {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const tabs = await res.json();
  let tab = tabs.find((t) => t.type === "page" && t.url.includes(urlMatch));
  if (!tab) {
    // 没有匹配标签就新建一个，导航到指定地址
    const res2 = await fetch(
      `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(newUrl)}`,
      { method: "PUT" }
    );
    tab = await res2.json();
  }
  return tab;
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.contexts = new Map(); // frameId -> contextId（Runtime 执行上下文）
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method && this.handlers.has(msg.method)) {
        this.handlers.get(msg.method)(msg.params);
      }
      // 自动维护执行上下文映射（用于跨 iframe 执行 JS）
      if (msg.method === "Runtime.executionContextCreated") {
        const c = msg.params.context;
        if (c?.auxData?.frameId && c.auxData.isDefault) this.contexts.set(c.auxData.frameId, c.id);
      } else if (msg.method === "Runtime.executionContextDestroyed") {
        for (const [f, id] of this.contexts) if (id === msg.params.executionContextId) this.contexts.delete(f);
      } else if (msg.method === "Runtime.executionContextsCleared") {
        this.contexts.clear();
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP ${method} 超时（${CDP_TIMEOUT_MS}ms），页面可能被弹窗阻塞或已卡顿`));
        }
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    this.handlers.set(method, fn);
  }

  // 在页面上下文执行 JS，返回 JSON 值
  async evaluate(expression, { awaitPromise = true } = {}) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error("JS异常: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }

  async enableDom() {
    await this.send("DOM.enable");
    await this.send("Runtime.enable");
  }

  // 等价 Playwright set_input_files：直接给 file input 设置本地文件
  // 支持单张/多张；系统文件对话框不会出现
  async setFileInputFiles(selector, files) {
    await this.enableDom();
    const { root } = await this.send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await this.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new Error("找不到文件输入框: " + selector);
    await this.send("DOM.setFileInputFiles", { files, nodeId });
    return true;
  }

  // 穿透 iframe 找 file input 并设置文件（视频号编辑器在 iframe 内，OOPIF 尤其需要）
  // 可靠做法：在目标 frame 上下文用 Runtime.evaluate 拿元素 objectId，
  // 再 DOM.describeNode 换 backendNodeId，最后 setFileInputFiles({backendNodeId})。
  // CDP 的 DOM.querySelector 不能跨 frame，但 backendNodeId 是全局的，这条路对同进程/跨进程 iframe 都有效。
  // acceptHint 用于在多个 input 中按 accept 属性筛选（如 "video" / "image"），留空取第一个。
  async setFileInputFilesInFrames(selector, files, acceptHint = "") {
    const frames = await this.listFrames();
    let lastErr = null;
    for (const frameId of frames) {
      const ctxId = this.contexts.get(frameId);
      try {
        // 在该 frame 上下文找到 input 的 JS 表达式
        const expr = acceptHint
          ? `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => (e.accept||'').toLowerCase().includes(${JSON.stringify(acceptHint)})) || null`
          : `document.querySelector(${JSON.stringify(selector)})`;
        const r = await this.send("Runtime.evaluate", { expression: expr, contextId: ctxId });
        if (!r.result?.objectId) continue;
        const d = await this.send("DOM.describeNode", { objectId: r.result.objectId });
        const backendNodeId = d.node?.backendNodeId;
        if (!backendNodeId) continue;
        await this.send("DOM.setFileInputFiles", { files, backendNodeId });
        return { ok: true, frameId, backendNodeId };
      } catch (e) { lastErr = e; }
    }
    throw new Error("所有 frame 中都找不到文件输入框" + (lastErr ? ": " + lastErr.message : ""));
  }

  // 列出主 frame + 所有子 frame 的 frameId（通过 Page.getFrameTree）
  async listFrames() {
    await this.send("Page.enable");
    const { frameTree } = await this.send("Page.getFrameTree");
    const ids = [];
    const walk = (node) => {
      if (node?.frame?.id) ids.push(node.frame.id);
      (node?.childFrames || []).forEach(walk);
    };
    walk(frameTree);
    return ids;
  }

  // 获取某个 iframe 在主视口中的偏移（用于把 iframe 内坐标换算成全局视口坐标）
  async getFrameOffset(frameId) {
    try {
      // 在 frame 自己上下文里，window.frameElement 指向宿主 iframe 元素，
      // 其 getBoundingClientRect 即为该 iframe 在宿主视口中的偏移。
      const r = await this.send("Runtime.evaluate", {
        expression: `(() => { const f = window.frameElement; if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.left, y: r.top }; })()`,
        contextId: this.contexts.get(frameId),
        returnByValue: true,
      });
      return r.result?.value || { x: 0, y: 0 };
    } catch { return { x: 0, y: 0 }; }
  }

  // 在指定 frame 的上下文里执行 JS，返回结果值
  // 依赖 enableDom() 已调用（Runtime.enable 会推送 executionContextCreated 事件建立映射）
  async evaluateInFrame(frameId, expression) {
    let ctxId = this.contexts.get(frameId);
    // 映射还没建立时短暂等待
    if (ctxId == null) {
      await sleep(150);
      ctxId = this.contexts.get(frameId);
    }
    const params = { expression, returnByValue: true, awaitPromise: true, userGesture: true };
    if (ctxId != null) params.contextId = ctxId;
    const r = await this.send("Runtime.evaluate", params);
    if (r.exceptionDetails) return null; // 该 frame 执行失败，交给调用方继续尝试其它 frame
    return r.result.value;
  }

  // ——— 降级查找 / 视觉兜底所需的底层能力 ———

  // 全局视口坐标点击：截图识别按钮后按坐标点（真正按下，Vue/weui 都认）
  async clickAt(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return { x, y };
  }

  // 截取当前视口，返回 base64 PNG 字符串（写文件交给上层处理）
  async captureScreenshot(format = "png") {
    const r = await this.send("Page.captureScreenshot", { format, captureBeyondViewport: false });
    return r.data;
  }

  // 遍历所有 frame，dump 出当前可见的可点击元素：文本 + 全局坐标 + 可用状态。
  // 供 AI 看截图后定位按钮，或由 click.mjs 按文本/坐标兜底点击。
  async dumpClickables() {
    const out = [];
    for (const frameId of await this.listFrames()) {
      let items = null;
      try {
        items = await this.evaluateInFrame(frameId, `(() => {
          const sels = 'button, a[href], input, [role=button], [contenteditable=true], .weui-desktop-btn';
          const els = [...document.querySelectorAll(sels)];
          const vis = els.filter(el => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            // 只要当前视口内真正可见的，避免清单里出现滚动区外/负坐标元素误导看图定位
            return r.width > 0 && r.height > 0
              && r.right > 0 && r.bottom > 0
              && r.left < innerWidth && r.top < innerHeight
              && st.visibility !== 'hidden' && st.display !== 'none';
          }).slice(0, 150);
          return vis.map(el => {
            const r = el.getBoundingClientRect();
            const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.title || '').trim().slice(0, 60);
            let sel = el.tagName.toLowerCase();
            if (el.id) sel += '#' + el.id;
            else if (typeof el.className === 'string' && el.className.trim()) sel += '.' + el.className.trim().split(new RegExp(String.fromCharCode(92) + 's+')).slice(0, 2).join('.');
            return {
              tag: el.tagName.toLowerCase(),
              text,
              selector: sel,
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              w: Math.round(r.width),
              h: Math.round(r.height),
              disabled: !!(el.disabled || String(el.className || '').includes('disabled'))
            };
          });
        })()`);
      } catch {}
      if (!Array.isArray(items)) continue;
      const off = await this.getFrameOffset(frameId);
      const ox = off?.x || 0, oy = off?.y || 0;
      for (const it of items) out.push({ ...it, frameId, x: it.x + ox, y: it.y + oy });
    }
    return out;
  }

  close() {
    this.ws.close();
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
