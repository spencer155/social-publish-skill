// 视觉降级后的兜底点击工具（零第三方依赖）
// 当 DOM 多策略查找失败、已通过 fallback.mjs 截图 + dump 出坐标清单后，
// AI 看图识别目标按钮位置，再用本脚本按坐标或文本点击。
//
//   node.sh click.mjs --x 640 --y 480 [--target douyin.com]
//   node.sh click.mjs --text "发表" [--target channels.weixin.qq.com] [--confirm-publish]
//   node.sh click.mjs --list                # 列出最近一次降级 dump 的可点击元素
//
// 安全锁：目标是「发布 / 发表」（最终发布按钮）时，必须带 --confirm-publish，
//         即 AI 已向用户展示内容并获得明确同意；否则拒绝点击。
//         "发表视频 / 发表图文 / 发布图文 tab" 属于入口按钮，不触发该锁。

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CDP, findPageTab, CDP_PORT } from "./cdp.mjs";
import { findElementMulti, TMP_DIR, LEGACY_TMP_DIR } from "./fallback.mjs";

function parseArgs(argv) {
  const o = { x: null, y: null, text: "", selector: "", target: "douyin.com", confirm: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--x") o.x = Number(argv[++i]);
    else if (a === "--y") o.y = Number(argv[++i]);
    else if (a === "--text") o.text = argv[++i] || "";
    else if (a === "--selector") o.selector = argv[++i] || "";
    else if (a === "--target") o.target = argv[++i] || "douyin.com";
    else if (a === "--confirm-publish") o.confirm = true;
    else if (a === "--list") o.list = true;
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
const log = (m) => console.log("[click] " + m);

// --list：读最近的降级 dump，按坐标列出可点击元素，便于 AI 不看图也能定位
if (args.list) {
  try {
    const candidates = [TMP_DIR, LEGACY_TMP_DIR].filter(existsSync).flatMap((dir) =>
      readdirSync(dir).filter((f) => /^fallback-.*\.json$/.test(f)).map((f) => {
        const p = join(dir, f);
        let mtime = 0;
        try { mtime = statSync(p).mtimeMs; } catch {}
        return { path: p, mtime };
      })
    ).sort((a, b) => a.mtime - b.mtime);
    if (!candidates.length) { console.log("[click] 暂无降级 dump，先跑发布脚本触发降级或先截图。"); process.exit(0); }
    const latest = candidates[candidates.length - 1].path;
    const dump = JSON.parse(readFileSync(latest, "utf8"));
    console.log("[click] 来源: " + latest + "  URL: " + dump.url);
    for (const it of dump.clickables || []) {
      console.log(`  [${it.tag}] (${it.x},${it.y}) ${it.disabled ? "[禁用] " : ""}${it.text || "(无文本)"}  <${it.selector}>`);
    }
  } catch (e) { console.error("[click] 读取 dump 失败: " + e.message); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
}

if ((args.x == null || args.y == null) && !args.text && !args.selector) {
  console.error("用法: node.sh click.mjs --x <坐标> --y <坐标> [--target douyin.com]  或 --text \"按钮文本\"");
  console.error("      node.sh click.mjs --list");
  process.exit(1);
}

// 安全锁：最终发布按钮必须显式确认（文本精确为 发布/发表）
const FINAL_PUBLISH = /^(发布|发表)$/;
const targetText = args.text.trim();
if (FINAL_PUBLISH.test(targetText) && !args.confirm) {
  console.error("[click] 拒绝：目标是最终发布按钮，必须带 --confirm-publish（需先向用户展示内容并获明确同意）。");
  process.exit(2);
}

const tab = await findPageTab(args.target);
const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
await cdp.send("Page.enable");
await cdp.enableDom();

try {
  let X = args.x, Y = args.y;
  if (args.text || args.selector) {
    const hit = await findElementMulti(cdp, {
      texts: args.text ? [args.text] : [],
      selectors: args.selector ? [args.selector] : [],
    });
    if (!hit) { console.error("[click] 未找到目标控件: " + (args.text || args.selector)); process.exitCode = 3; process.exit(3); }
    if (FINAL_PUBLISH.test(hit.text) && !args.confirm) {
      console.error("[click] 拒绝：命中的是最终发布按钮，必须带 --confirm-publish。");
      process.exitCode = 2; process.exit(2);
    }
    X = hit.x; Y = hit.y;
    log(`文本/选择器命中 [${hit.text}] frame=${hit.frameId} → (${X},${Y})`);
  }
  log(`坐标点击 (${X}, ${Y})`);
  const r = await cdp.clickAt(X, Y);
  log("✅ 已点击: " + JSON.stringify(r));
} catch (e) {
  console.error("[click] 出错: " + e.message);
  process.exitCode = 1;
} finally {
  cdp.close();
}
