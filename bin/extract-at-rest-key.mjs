#!/usr/bin/env node
/**
 * WorkBuddy 桌面端 at-rest 密钥一次性提取脚本（macOS / Windows / Linux）。
 *
 * 背景：WorkBuddy macOS 客户端把登录态文件（workbuddy-desktop.info）中的
 * accessToken / refreshToken 等字段用 AES-256-GCM 加密，密钥
 * （bootstrap.atRestSecretKey）只存在于 WorkBuddy 客户端进程内部
 * （原生模块 workbuddyStorage.loggerGet()）。本脚本通过 Node Inspector
 * 在 WorkBuddy 主进程上下文里调用该原生 API，取出密钥并保存到
 *   ~/.workbuddy-account-hub/at-rest-key
 * 供 WorkBuddy Account Hub（Tauri/Rust）解密登录态使用。
 *
 * 原理：
 *   1. 以 `--inspect-brk` 启动第二个 WorkBuddy 实例（暂停在裸 V8 上下文，
 *      需发送 Runtime.runIfWaitingForDebugger 才会继续）；
 *   2. 放行后高频轮询 `typeof process`，在「Node 环境就绪、单实例锁退出之前」
 *      的窗口期内抢到主进程上下文；
 *   3. 调用 process._linkedBinding('electron_browser_workbuddy_storage').loggerGet()
 *      拿到 bootstrap，取 atRestSecretKey；
 *   4. 校验 SHA-256(SHA-256(secret)) 前 16 hex == ~/.workbuddy/keyblob 的
 *      slot.protectorKeyId（确认密钥与本机匹配）；
 *   5. 写入密钥文件（0600 权限）。
 *
 * 用法：node bin/extract-at-rest-key.mjs   （macOS 需 Node ≥ 21，内置 WebSocket/fetch）
 * Windows / Linux：自动找 Electron 主程序（版本化布局 versions\<ver>\*-app.exe、/opt/WorkBuddy/workbuddy），
 * 用 ELECTRON_RUN_AS_NODE=1 跑 -e 取 loggerGet()；也可用 WORKBUDDY_APP_EXECUTABLE 指定。
 * 说明：全程只会短暂启动一个被断点暂停的 WorkBuddy 第二实例，不会影响正在运行的客户端。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const APP = "/Applications/WorkBuddy.app/Contents/MacOS/Electron";
const KEY_OUT = path.join(os.homedir(), ".workbuddy-account-hub", "at-rest-key");
const KEYBLOB = path.join(os.homedir(), ".workbuddy", "keyblob");
const PORT = 9231;

function fail(msg) {
  console.error("✗ " + msg);
  process.exit(1);
}

function snippet(text, max = 160) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max) + "…";
}

/**
 * Electron 主程序特征：同目录有 resources/app.asar 或 icudtl.dat。
 * Windows 版本化安装的根目录有一个 .NET 启动器 WorkBuddy.exe，它不是 Electron；
 * 对它执行 ELECTRON_RUN_AS_NODE / -e 只会打出 activation-log 并返回 0（issue #2）。
 */
function looksLikeElectron(exe) {
  const dir = path.dirname(exe);
  return fs.existsSync(path.join(dir, "resources", "app.asar")) || fs.existsSync(path.join(dir, "icudtl.dat"));
}

function electronCandidates() {
  const env = process.env;
  const list = [];
  const explicit = (env.WORKBUDDY_APP_EXECUTABLE ?? "").trim();
  if (explicit) list.push({ path: explicit, trusted: true });

  if (process.platform === "win32") {
    const bases = [env.LOCALAPPDATA, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]
      .map(v => (v ?? "").trim()).filter(Boolean);
    const subdirs = [["Programs", "WorkBuddy"], ["WorkBuddy"], ["Programs", "WorkBuddyAI"], ["WorkBuddyAI"]];
    const seen = new Set();
    for (const base of bases) {
      for (const sub of subdirs) {
        const root = path.join(base, ...sub);
        if (seen.has(root)) continue;
        seen.add(root);
        // 1) 版本化布局：versions\<ver>\WorkBuddy(-app)?.exe（按版本号倒序，activation.record 指的放最前）
        const versionsDir = path.join(root, "versions");
        let versions = [];
        try {
          versions = fs.readdirSync(versionsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
        } catch {}
        let current;
        try {
          const m = /\b(\d+\.\d+\.\d+(?:\.\d+)?)\b/.exec(fs.readFileSync(path.join(root, "activation.record"), "utf8"));
          current = m?.[1];
        } catch {}
        versions.sort((a, b) => (a === current ? -1 : b === current ? 1 : b.localeCompare(a, undefined, { numeric: true })) );
        for (const v of versions) {
          for (const name of ["WorkBuddy-app.exe", "WorkBuddyAI-app.exe"]) {
            const exe = path.join(versionsDir, v, name);
            if (fs.existsSync(exe)) list.push({ path: exe, trusted: true });
          }
        }
        // 2) legacy 根目录（必须过 Electron 特征校验）
        for (const name of ["WorkBuddy.exe", "WorkBuddyAI.exe"]) {
          const exe = path.join(root, name);
          if (fs.existsSync(exe) && looksLikeElectron(exe)) list.push({ path: exe, trusted: false });
        }
      }
    }
  } else if (process.platform === "linux") {
    for (const exe of ["/opt/WorkBuddy/workbuddy", "/opt/WorkBuddyAI/workbuddy", "/opt/workbuddy/workbuddy", path.join(os.homedir(), ".local/bin/workbuddy")]) {
      if (fs.existsSync(exe)) list.push({ path: exe, trusted: false });
    }
  }
  return list.filter((c, i, all) => all.findIndex(x => x.path === c.path) === i);
}

function verifyAndSave(secret) {
  const got = crypto.createHash("sha256").update(crypto.createHash("sha256").update(secret, "utf8").digest()).digest("hex").slice(0, 16);
  let want;
  try {
    want = JSON.parse(fs.readFileSync(KEYBLOB, "utf8"))?.slots?.[0]?.protectorKeyId;
  } catch {}
  if (want && got !== want) {
    console.error(`! 密钥校验不一致（算得 ${got}，keyblob 期望 ${want}）—— 可能不是本机的密钥`);
    return false;
  }
  if (want) console.log(`✓ 密钥校验通过（protectorKeyId=${got}）`);
  fs.mkdirSync(path.dirname(KEY_OUT), { recursive: true });
  fs.writeFileSync(KEY_OUT, secret + "\n", { mode: 0o600 });
  console.log(`✓ 已写入 ${KEY_OUT}`);
  return true;
}

/** Windows / Linux：直接以 ELECTRON_RUN_AS_NODE=1 跑主程序的 -e，拿 loggerGet() 的 JSON。 */
async function extractViaNodeMode() {
  const candidates = electronCandidates();
  if (candidates.length === 0) {
    fail("没有找到 WorkBuddy 的 Electron 主程序。\n"
      + "  请把环境变量 WORKBUDDY_APP_EXECUTABLE 指向真正的主程序后重试：\n"
      + "    Windows 版本化安装：<安装目录>\\versions\\<版本>\\WorkBuddy-app.exe（不是根目录的 WorkBuddy.exe）\n"
      + "    Linux 系统包：/opt/WorkBuddy/workbuddy");
  }
  const source = "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}"
    + "catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}";
  const failures = [];
  for (const candidate of candidates) {
    if (!candidate.trusted && !looksLikeElectron(candidate.path)) {
      failures.push(`${candidate.path}：缺少 Electron 特征（resources/app.asar、icudtl.dat），跳过`);
      continue;
    }
    console.log(`… 尝试 ${candidate.path}`);
    const out = spawnSync(candidate.path, ["-e", source], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (out.error || (out.status !== 0 && out.status !== null)) {
      failures.push(`${candidate.path}：${snippet(out.stderr || out.error?.message || `exit=${out.status}`)}`);
      continue;
    }
    const payload = (out.stdout ?? "").trim();
    if (!payload) {
      failures.push(`${candidate.path}：stdout 为空${out.stderr ? `（stderr：${snippet(out.stderr)}）` : ""}`);
      continue;
    }
    let secret;
    try {
      let parsed = JSON.parse(payload);
      if (typeof parsed === "string") parsed = JSON.parse(parsed);
      secret = parsed?.atRestSecretKey;
    } catch {
      failures.push(`${candidate.path}：输出不是 JSON（stdout 前 160 字节：${snippet(payload)}）—— 可能是 .NET 启动器而不是 Electron 主程序`);
      continue;
    }
    if (!secret) {
      failures.push(`${candidate.path}：payload 里没有 atRestSecretKey`);
      continue;
    }
    if (verifyAndSave(secret)) {
      console.log("完成。扩展现在可以解密桌面端登录态；也可以把该值放到 WORKBUDDY_AT_REST_KEY。");
      return;
    }
    process.exitCode = 1;
    return;
  }
  fail("没能从桌面端取到 at-rest 密钥：\n  · " + failures.join("\n  · "));
}

if (process.platform !== "darwin") {
  // Windows / Linux：不需要 macOS 的 inspector 流程，直接走 ELECTRON_RUN_AS_NODE 自动探测（issue #2、#3）
  await extractViaNodeMode();
  process.exit(process.exitCode ?? 0);
}

if (!fs.existsSync(APP)) {
  console.error(`未找到 WorkBuddy: ${APP}`);
  console.error("  可用 WORKBUDDY_APP_EXECUTABLE 指向主程序，或 /wb key 查看扩展探测过的路径。");
  process.exit(1);
}

// ---------- 1. 启动带 inspector 的第二实例 ----------
const child = spawn(APP, [`--inspect-brk=${PORT}`], {
  stdio: "ignore",
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "" },
  detached: false,
});

const cleanExit = (code) => {
  try { child.kill("SIGKILL"); } catch {}
  process.exit(code);
};
process.on("SIGINT", () => cleanExit(130));

// 等 inspector 端口就绪
async function waitInspector() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      return (await r.json()).find((x) => x.webSocketDebuggerUrl);
    } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  fail("inspector 端口未就绪（15s 超时）");
}

try {
  const target = await waitInspector();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });

  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    try {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    } catch {}
  });
  const send = (method, params) => new Promise((res) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalE = async (expr, ms = 8000) => {
    const r = await Promise.race([
      send("Runtime.evaluate", { expression: expr, returnByValue: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("evaluate 超时")), ms)),
    ]);
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate 异常");
    return r.result?.result?.value;
  };

  // ---------- 2. 放行 + 抢窗口期 ----------
  await send("Debugger.enable", {});
  await new Promise((r) => setTimeout(r, 300));
  await send("Runtime.runIfWaitingForDebugger", {});

  let ready = false;
  for (let i = 0; i < 1500; i++) {
    try {
      if ((await evalE("typeof process", 1000)) === "object") { ready = true; break; }
    } catch {}
  }
  if (!ready) fail("主进程上下文始终未就绪（process 不可用），提取中止");

  // ---------- 3. 调原生 loggerGet ----------
  const raw = await evalE(`(() => {
    const b = process._linkedBinding('electron_browser_workbuddy_storage');
    const v = b.loggerGet();
    if (v && typeof v.then === 'function') return v.then(x => JSON.stringify(x));
    return JSON.stringify(v);
  })()`);
  const bootstrap = JSON.parse(JSON.parse(raw));

  const secret = bootstrap.atRestSecretKey;
  if (!secret) fail("bootstrap 中没有 atRestSecretKey（客户端版本可能变化，需重新逆向）");

  // ---------- 4. 与本机 keyblob 校验 ----------
  const kb = JSON.parse(fs.readFileSync(KEYBLOB, "utf8"));
  const want = kb?.slots?.[0]?.protectorKeyId;
  const got = crypto.createHash("sha256").update(crypto.createHash("sha256").update(secret, "utf8").digest()).digest("hex").slice(0, 16);
  if (want && got !== want) fail(`密钥与本机不匹配（算得 ${got}，keyblob 期望 ${want}）`);
  console.log(`✓ 密钥校验通过（protectorKeyId=${got}）`);

  // ---------- 5. 落盘（0600） ----------
  fs.mkdirSync(path.dirname(KEY_OUT), { recursive: true });
  fs.writeFileSync(KEY_OUT, secret + "\n", { mode: 0o600 });
  console.log(`✓ 已写入 ${KEY_OUT}`);
  console.log("WorkBuddy Account Hub 现在可以读取 macOS 加密登录态了。");
  ws.close();
  cleanExit(0);
} catch (e) {
  fail(e?.message || String(e));
}
