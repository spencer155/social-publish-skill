// 视频号专用：确保浏览器就绪且视频号已登录（与抖音共用同一个隔离 profile 和 9222 端口）
// 登录态判断：被跳到 login.html 或页面存在微信 qrconnect 二维码 iframe = 未登录
// 未登录时截整页二维码到 wechat-qrcode.png（二维码在跨域 iframe，JS 读不到 src，直接截图最稳）
// 输出一行 JSON：ready / loggedIn / needScan / qrcode / url / message

import { CDP, findPageTab, sleep } from "./cdp.mjs";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.CDP_PORT || 9222);
const HOME_URL = "https://channels.weixin.qq.com/platform";
const QRCODE = join(homedir(), ".workbuddy", "douyin-profile", "wechat-qrcode.png");
const out = (o) => console.log(JSON.stringify(o));

async function ping() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

if (!(await ping())) {
  out({ ready: false, loggedIn: false, needScan: false, message: "浏览器未启动，请先运行 ensure.mjs 或 ensure-wechat 前确保 9222 端口可用" });
  process.exit(0);
}

let tab;
try {
  tab = await findPageTab("channels.weixin.qq.com", HOME_URL);
} catch {
  out({ ready: false, loggedIn: false, needScan: false, message: "无法连接视频号标签页" });
  process.exit(0);
}

const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
await cdp.send("Page.enable");

// 导航到视频号首页
let url = await cdp.evaluate("location.href");
if (!url.includes("channels.weixin.qq.com")) {
  await cdp.evaluate(`location.assign(${JSON.stringify(HOME_URL)})`);
  await sleep(4500);
}

// 判断登录态
const state = await cdp.evaluate(`(() => {
  let hasQrFrame = false;
  try { hasQrFrame = [...document.querySelectorAll('iframe')].some(f => (f.src||'').includes('qrconnect')); } catch {}
  return {
    url: location.href,
    hasQrFrame,
    isLogin: location.href.includes('login.html'),
    bodyHead: (document.body?.innerText||'').slice(0,200)
  };
})()`);

const loggedIn = !state.isLogin && !state.hasQrFrame;
let qrcode = null;
if (!loggedIn) {
  // 停留登录页，截整页二维码（含跨域 iframe 的二维码）
  await sleep(1500);
  try {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(QRCODE, Buffer.from(shot.data, "base64"));
    qrcode = QRCODE;
  } catch {}
}
cdp.close();

out({
  ready: true,
  loggedIn,
  needScan: !loggedIn,
  qrcode,
  url: state.url,
  message: loggedIn ? "视频号已登录" : "视频号未登录，请扫码（微信扫一扫登录视频号助手）"
});
