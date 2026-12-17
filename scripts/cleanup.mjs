// 临时素材清理工具（零第三方依赖）
// 只处理 ~/.workbuddy/social-publish-tmp/（兼容读取旧目录 ~/.workbuddy/douyin-publish-tmp/）
// —— URL 下载的图片/视频、降级截图都在这里。你自己电脑上的本地文件永远不碰。
//   默认：只列出，不删除
//   --confirm：把列出的文件移入废纸篓 ~/.Trash（可恢复，不是永久删除）
//   --all：连同降级截图一起清理（默认只清 URL 下载的素材，保留截图便于排查）

import { existsSync, readdirSync, statSync, renameSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { TMP_DIR, LEGACY_TMP_DIR } from "./fallback.mjs";

const argv = process.argv.slice(2);
const confirm = argv.includes("--confirm");
const all = argv.includes("--all");
const TRASH = join(homedir(), ".Trash");
const TMP_DIRS = [TMP_DIR, LEGACY_TMP_DIR].filter((d) => existsSync(d));

if (!TMP_DIRS.length) {
  console.log("[cleanup] 临时目录不存在，无需清理: " + TMP_DIR + " / " + LEGACY_TMP_DIR);
  process.exit(0);
}

// 只取普通文件；降级截图默认保留
const entries = TMP_DIRS.flatMap((dir) => readdirSync(dir).map((name) => {
  const p = join(dir, name);
  let st = null;
  try { st = statSync(p); } catch {}
  return st && st.isFile() ? { name, path: p, size: st.size, isShot: /^fallback-/.test(name), dir } : null;
})).filter(Boolean).filter((e) => all || !e.isShot);

if (!entries.length) {
  console.log("[cleanup] 没有可清理的临时素材" + (all ? "" : "（降级截图已保留，加 --all 可一起清理）") + "。");
  process.exit(0);
}

for (const dir of TMP_DIRS) console.log("[cleanup] 临时目录: " + dir);
console.log("[cleanup] 以下文件属于「临时保留」，" + (confirm ? "将移入废纸篓：" : "仅列出（加 --confirm 才清理）："));
for (const e of entries) {
  console.log(`  - ${e.name}  (${(e.size / 1024).toFixed(1)} KB)${e.isShot ? "  [降级截图]" : ""}`);
}

if (!confirm) {
  console.log("[cleanup] 未做任何改动。确认清理请重跑并加 --confirm。");
  process.exit(0);
}

// 移入废纸篓：同名文件加时间戳后缀，绝不覆盖
mkdirSync(TRASH, { recursive: true });
let moved = 0;
for (const e of entries) {
  let dest = join(TRASH, e.name);
  if (existsSync(dest)) dest = join(TRASH, `${Date.now()}-${basename(e.name)}`);
  try { renameSync(e.path, dest); moved++; console.log("[cleanup] 已移入废纸篓: " + e.name); }
  catch (err) { console.error("[cleanup] 无法移动 " + e.name + ": " + err.message); }
}
console.log(`[cleanup] 完成：${moved}/${entries.length} 个文件已移入废纸篓（可从废纸篓恢复）。`);
