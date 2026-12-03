// Pi Web Desktop — Electron 主进程
// 职责: 内嵌启动 pi-web 服务(子进程), 打开窗口, 托盘驻留, 生命周期管理,
//       启动时后台跟随上游 agegr/pi-web 自动更新服务。
"use strict";

const { app, BrowserWindow, Tray, Menu, dialog, shell, nativeImage, nativeTheme } = require("electron");
const { spawn } = require("child_process");
const http = require("http");
const net = require("net");
const path = require("path");
const fs = require("fs");

const { Updater, isValidInstall, readInstalledVersion } = require("./lib/updater");

const DEFAULT_PORT = Number(process.env.PI_WEB_PORT) || 30141;
const APP_URL_HOST = "127.0.0.1";
const UPDATE_DELAY_MS = 3000;

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------
function resourcesDir() {
  return app.isPackaged ? process.resourcesPath : __dirname;
}

// 随包内置的 pi-web (只读, 作为离线兜底 + 首次启动秒开)
function seedServerDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "pi-web")
    : process.env.PI_WEB_SERVER_DIR || path.join(__dirname, "server");
}

// 自动更新落地目录 (用户级可写, 版本高于内置时优先使用)
function runtimeDir() {
  return path.join(app.getPath("userData"), "pi-web");
}

function iconDir() {
  return path.join(resourcesDir(), "build");
}

function logDir() {
  return app.getPath("userData");
}

function logFile() {
  return path.join(logDir(), "pi-web-server.log");
}

function updateLogFile() {
  return path.join(logDir(), "pi-web-update.log");
}

// 实际运行的服务目录: 用户级安装(更新过)优先, 否则内置
function resolveServerDir() {
  if (process.env.PI_WEB_SERVER_DIR) return process.env.PI_WEB_SERVER_DIR;
  const runtime = runtimeDir();
  if (isValidInstall(runtime)) return runtime;
  return seedServerDir();
}

// pi-web 入口: 兼容两种目录布局
// - 用户级安装(npm 树): <dir>/node_modules/@agegr/pi-web/bin/pi-web.js
// - 随包内置(扁平): <dir>/bin/pi-web.js
function serverBin(serverDir) {
  const nested = path.join(
    serverDir,
    "node_modules",
    "@agegr",
    "pi-web",
    "bin",
    "pi-web.js"
  );
  if (fs.existsSync(nested)) return nested;
  return path.join(serverDir, "bin", "pi-web.js");
}

// ---------------------------------------------------------------------------
// 端口工具
// ---------------------------------------------------------------------------
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, APP_URL_HOST, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function portResponds(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: APP_URL_HOST, port, path: "/", timeout: 1000 },
      (res) => {
        res.resume();
        resolve(true);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    setTimeout(() => {
      req.destroy();
      resolve(false);
    }, timeoutMs);
  });
}

// 端口是否空闲(未被监听)
function isPortFree(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: APP_URL_HOST, port });
    sock.once("connect", () => {
      sock.destroy();
      resolve(false);
    });
    sock.once("error", () => resolve(true));
    setTimeout(() => {
      sock.destroy();
      resolve(true);
    }, 1500);
  });
}

async function waitPortFree(port, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isPortFree(port)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 轮询等待服务就绪
function waitForServer(port, timeoutMs = 40000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      http
        .get({ host: APP_URL_HOST, port, path: "/", timeout: 2000 }, (res) => {
          res.resume();
          resolve();
        })
        .on("error", () => {
          if (Date.now() - started > timeoutMs) {
            reject(new Error(`服务启动超时 (${timeoutMs}ms)`));
          } else {
            setTimeout(tryOnce, 250);
          }
        })
        .on("timeout", function () {
          this.destroy();
        });
    };
    tryOnce();
  });
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
let mainWindow = null;
let tray = null;
let serverProcess = null;
let serverLogStream = null;
let serverPort = DEFAULT_PORT;
let quitting = false;
let intentionalStop = false;
let updater = null;

// ---------------------------------------------------------------------------
// 服务生命周期
// ---------------------------------------------------------------------------
function stopServer() {
  return new Promise((resolve) => {
    if (!serverProcess) {
      resolve();
      return;
    }
    const child = serverProcess;
    const pid = child.pid;
    serverProcess = null;
    intentionalStop = true;
    let settled = false;
    // pi-web 入口会再拉一个 next 子进程, 光杀包装进程不够:
    // 必须把进程树整个干掉, 并等端口真正释放(否则旧 .node 文件仍被占用, 换目录会 EACCES)
    const finish = async () => {
      if (settled) return;
      settled = true;
      try {
        if (pid) {
          spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        }
      } catch {
        /* ignore */
      }
      await waitPortFree(serverPort, 8000);
      resolve();
    };
    child.once("exit", () => setTimeout(finish, 200));
    try {
      child.kill(); // SIGTERM
    } catch {
      finish();
    }
    setTimeout(finish, 2500);
  });
}

function startServer(port, dirOverride) {
  return new Promise((resolve, reject) => {
    const serverDir = dirOverride || resolveServerDir();
    const bin = serverBin(serverDir);

    if (!fs.existsSync(bin)) {
      reject(
        new Error(
          `未找到 pi-web 服务入口: ${bin}\n请确认服务包已就位 (开发模式: ./server)`
        )
      );
      return;
    }

    try {
      serverLogStream = fs.createWriteStream(logFile(), { flags: "a" });
      serverLogStream.write(
        `\n===== ${new Date().toISOString()} 启动服务 (port=${port}, dir=${serverDir}) =====\n`
      );
    } catch {
      serverLogStream = null;
    }

    // ELECTRON_RUN_AS_NODE=1 让 Electron 以纯 Node 模式运行 pi-web 入口,
    // 打包后无需另外携带 node.exe
    // cwd 固定为用户主目录: 服务拉起的子进程(如扩展里跑 npm install)不该写进可能被替换的安装树
    intentionalStop = false;
    serverProcess = spawn(
      process.execPath,
      [bin, "--no-open", "-p", String(port)],
      {
        cwd: app.getPath("home"),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    serverProcess.stdout.on("data", (d) => {
      if (serverLogStream) serverLogStream.write(d);
    });
    serverProcess.stderr.on("data", (d) => {
      if (serverLogStream) serverLogStream.write(d);
    });

    serverProcess.on("error", (err) => {
      reject(new Error(`服务进程启动失败: ${err.message}`));
    });

    serverProcess.on("exit", (code, signal) => {
      if (serverLogStream) {
        serverLogStream.write(
          `===== ${new Date().toISOString()} 服务退出 code=${code} signal=${signal} =====\n`
        );
      }
      serverProcess = null;
      // 非主动退出时提示
      if (!quitting && !intentionalStop && mainWindow && !mainWindow.isDestroyed()) {
        dialog.showErrorBox(
          "Pi Web 服务异常退出",
          `pi-web 服务进程已退出 (code=${code})。\n日志: ${logFile()}`
        );
      }
    });

    waitForServer(port)
      .then(() => resolve(port))
      .catch(reject);
  });
}

// 更新后重启服务并刷新窗口
async function restartService() {
  await stopServer();
  await waitPortFree(serverPort);
  try {
    await startServer(serverPort);
  } catch (err) {
    // 新版本启动失败: 退到内置版本继续服务, 不至于让应用打不开
    console.error(`[pi-web-desktop] 新版本启动失败: ${err.message}`);
    await startServer(serverPort, seedServerDir());
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.reload();
  }
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 940,
    minHeight: 600,
    title: "Pi Web",
    icon: themeIconPath(),
    autoHideMenuBar: true,
    backgroundColor: "#0b1220",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.loadURL(`http://${APP_URL_HOST}:${serverPort}`);

  // 外部链接用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(`http://${APP_URL_HOST}:${serverPort}`)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  // 关闭窗口 → 隐藏到托盘, 服务继续跑(会话不中断)
  mainWindow.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.on("page-title-updated", (e, title) => {
    e.preventDefault();
    mainWindow.setTitle(`Pi Web — ${title}`);
  });
}

// ---------------------------------------------------------------------------
// 托盘
// ---------------------------------------------------------------------------
// 图标随系统主题切换: build/dark/ 存在且为深色主题时优先用它
function themeIconPath() {
  const dir = iconDir();
  const light = path.join(dir, "icon.png");
  const dark = path.join(dir, "dark", "icon.png");
  try {
    if (nativeTheme.shouldUseDarkColors && fs.existsSync(dark)) return dark;
  } catch {}
  return fs.existsSync(light) ? light : fs.existsSync(dark) ? dark : light;
}

// 服务版本描述: 用户级安装(已更新) / 内置
function serviceVersionLabel() {
  const runtime = runtimeDir();
  if (isValidInstall(runtime)) {
    const v = readInstalledVersion(runtime);
    return v ? `服务 v${v} (已更新)` : "服务 (用户安装)";
  }
  const v = readInstalledVersion(seedServerDir());
  return v ? `服务 v${v} (内置)` : "服务 (内置)";
}

function updateMenuLabel() {
  if (!updater) return "检查 pi-web 更新";
  if (updater.status === "checking") return "正在检查更新…";
  if (updater.status === "updating") {
    return updater.message || "正在更新…";
  }
  if (updater.status === "failed") return `更新失败(查看日志)`;
  return "检查 pi-web 更新";
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: "打开 Pi Web",
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          createWindow();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: "在浏览器中打开",
      click: () => shell.openExternal(`http://${APP_URL_HOST}:${serverPort}`),
    },
    { type: "separator" },
    { label: serviceVersionLabel(), enabled: false },
    {
      label: updateMenuLabel(),
      enabled: !updater || (!updater.running && updater.status !== "checking"),
      click: () => runUpdateCheck({ manual: true }),
    },
    {
      label: "打开更新日志",
      click: () => {
        try {
          if (!fs.existsSync(updateLogFile())) fs.writeFileSync(updateLogFile(), "");
          shell.openPath(updateLogFile());
        } catch {
          /* ignore */
        }
      },
    },
    { type: "separator" },
    {
      label: "退出",
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
  tray.setToolTip(`Pi Web — ${serviceVersionLabel()}`);
}

function createTray() {
  const iconPath = themeIconPath();
  tray = new Tray(fs.existsSync(iconPath) ? iconPath : appIconFallback());
  tray.setToolTip(`Pi Web — ${serviceVersionLabel()}`);
  tray.setContextMenu(buildTrayMenu());
  tray.on("click", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function appIconFallback() {
  // 无自定义图标时: 生成一个纯色方块作为兜底
  return nativeImage.createFromDataURL(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAFUlEQVR4nGNkYPj/n4EIwDiq0dQGAJl1Av0gZsxUAAAAAElFTkSuQmCC"
  );
}

// ---------------------------------------------------------------------------
// 自动更新 (跟随上游 agegr/pi-web)
// ---------------------------------------------------------------------------
function createUpdater() {
  updater = new Updater({
    runtimeDir: runtimeDir(),
    seedDir: seedServerDir(),
    cacheDir: path.join(app.getPath("userData"), "npm-cache"),
    logFile: updateLogFile(),
    resourcesPath: process.resourcesPath,
    appRoot: __dirname,
    isPackaged: app.isPackaged,
    onStatus: () => refreshTrayMenu(),
    // 只有本程序拉起的服务才能安全地停/起
    canSwap: () => Boolean(serverProcess),
    // 换树前停服, 换树后用新目录重启
    beforeSwap: () => stopServer(),
    afterSwap: () => restartService(),
  });
  updater.cleanLeftovers();
  return updater;
}

async function runUpdateCheck({ manual = false } = {}) {
  if (!updater) return;
  if (updater.running) return;
  const result = await updater.checkAndUpdate({
    canSwap: Boolean(serverProcess),
  });
  if (!manual) return;
  if (result.updated) {
    dialog.showMessageBox({
      type: "info",
      title: "pi-web 已更新",
      message: `pi-web 已更新到 v${result.version}`,
      detail: "服务已重启, 窗口已刷新。",
    });
  } else if (result.error) {
    dialog.showMessageBox({
      type: "warning",
      title: "pi-web 更新失败",
      message: result.error,
      detail: `日志: ${updateLogFile()}`,
    });
  } else if (result.skipped === "not-owner") {
    dialog.showMessageBox({
      type: "info",
      title: "pi-web 未更新",
      message: "当前 30141 端口上的服务不是由 Pi Web 拉起的, 已跳过自动更新。",
    });
  } else {
    dialog.showMessageBox({
      type: "info",
      title: "pi-web 已是最新",
      message: `当前 v${result.version} 已是上游最新版本。`,
    });
  }
}

// ---------------------------------------------------------------------------
// 应用生命周期
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId("dev.piweb.desktop");

    createUpdater();

    // 1. 端口策略: 优先默认 30141; 已被其他 pi-web 实例占用则复用; 否则换空闲端口
    try {
      if (await isPortFree(DEFAULT_PORT)) {
        serverPort = DEFAULT_PORT;
        await startServer(serverPort);
      } else if (await portResponds(DEFAULT_PORT)) {
        serverPort = DEFAULT_PORT;
      } else {
        serverPort = await getFreePort();
        await startServer(serverPort);
      }
    } catch (err) {
      dialog.showErrorBox("Pi Web 启动失败", String(err.message || err));
      app.exit(1);
      return;
    }

    createWindow();
    createTray();

    // 启动就绪后打印日志便于排查
    console.log(`[pi-web-desktop] 服务就绪: http://${APP_URL_HOST}:${serverPort}`);

    // 2. 窗口显示后再静默检查更新, 不拖慢启动
    setTimeout(() => {
      runUpdateCheck({ manual: false }).catch(() => {});
    }, UPDATE_DELAY_MS);
  });

  app.on("before-quit", () => {
    quitting = true;
    try {
      updater?.abort?.();
    } catch {
      /* ignore */
    }
    stopServer();
  });

  app.on("window-all-closed", () => {
    // 托盘驻留模式: 不自动退出 (macOS 之外也保持)
  });

  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });
}
