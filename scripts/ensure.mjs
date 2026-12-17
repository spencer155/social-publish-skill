// 自愈式浏览器管理：确保有一个带 CDP 调试端口、已登录抖音的隔离 Chrome 实例
// 1) 持久 profile 从旧 /tmp 目录自动迁移到 ~/.workbuddy/douyin-profile
// 2) 9222 端口没起时用持久 profile 自动拉起 Chrome
// 3) 检测登录态；未登录时用 CDP 抓二维码存到 assets/login-qrcode.png 供扫码
// 输出：一行 JSON，字段 ready / loggedIn / needScan / qrcode / url / message

import { CDP, findPageTab, sleep } from "./cdp.mjs";
import { existsSync, mkdirSync, copyFileSync, cpSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const PORT = Number(process.env.CDP_PORT || 9222);
const HOME = homedir();
const PROFILE = join(HOME, ".workbuddy", "douyin-profile");
const OLD_PROFILE = "/tmp/douyin-cdp-profile";
const QRCODE = join(HOME, ".workbuddy", "douyin-profile", "login-qrcode.png");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const UPLOAD_URL = "https://creator.douyin.com/creator-micro/content/upload";

const out = (o) => console.log(JSON.stringify(o));

async function ping() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

// 把旧 /tmp profile 的登录态迁到持久目录（整目录平移，保留 Cookies + Local State）
function migrateProfile() {
  if (existsSync(PROFILE)) return;
  if (!existsSync(OLD_PROFILE)) return;
  try {
    mkdirSync(PROFILE, { recursive: true });
    cpSync(OLD_PROFILE, PROFILE, { recursive: true, force: true });
  } catch (e) {
    // 迁移失败不致命，继续用空 profile 走扫码流程
  }
}

// 后台拉起带调试端口的隔离 Chrome（detached，不阻塞调用方）
function launchChrome() {
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    "--no-sandbox", "--disable-gpu", "--disable-software-rasterizer",
    "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    UPLOAD_URL,
  ];
  try {
    const child = spawn(CHROME, args, { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch { return false; }
}

async function waitPort(maxMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (await ping()) return true;
    await sleep(500);
  }
  return false;
}

// 检查页面登录态；未登录则抓二维码
async function checkLogin() {
  let tab;
  try { tab = await findPageTab("douyin.com"); } catch { return { loggedIn: false, needScan: true, url: "" }; }
  const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  // 若不在抖音域或空白页，导航到上传页
  let url = await cdp.evaluate("location.href");
  if (!url.includes("douyin.com")) {
    await cdp.evaluate(`location.assign(${JSON.stringify(UPLOAD_URL)})`);
    await sleep(3000);
  }
  const state = await cdp.evaluate(`(() => {
    const txt = document.body?.innerText?.slice(0, 600) || "";
    return {
      url: location.href,
      logged: !!document.querySelector('[class*=avatar]') && !/扫码登录|请登录|登录后/.test(txt),
      scanHint: /扫码登录|扫码|请登录/.test(txt),
    };
  })()`);
  let qrcode = null;
  if (!state.logged) {
    // 确保停留在有二维码的登录页
    await cdp.evaluate(`location.assign("https://creator.douyin.com/")`);
    await sleep(2500);
    try {
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      const { writeFileSync } = await import("node:fs");
      writeFileSync(QRCODE, Buffer.from(shot.data, "base64"));
      qrcode = QRCODE;
    } catch { /* 截图失败不致命 */ }
  }
  cdp.close();
  return { loggedIn: state.logged, needScan: !state.logged, qrcode, url: state.url };
}

// ---- 主流程 ----
migrateProfile();
if (!(await ping())) {
  launchChrome();
  if (!(await waitPort())) {
    out({ ready: false, loggedIn: false, needScan: false, message: "Chrome 启动失败，请手动启动或检查权限" });
    process.exit(0);
  }
}
const login = await checkLogin();
out({ ready: true, ...login, profile: PROFILE, message: login.loggedIn ? "浏览器就绪且已登录" : "浏览器就绪但未登录，需扫码" });
