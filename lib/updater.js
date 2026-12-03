// Pi Web Desktop — 内置 pi-web 服务的自动更新
// 设计: 启动时先用本地(内置)版本秒开, 后台比对上游 @agegr/pi-web 版本,
//       有新版本则装到暂存目录 -> 原子切换 -> 重启服务, 全程不打断会话。
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const { spawn } = require("child_process");

const PKG_NAME = "@agegr/pi-web";
const PKG_PATH_FRAGMENT = path.join("node_modules", "@agegr", "pi-web");
// 依次尝试的源: 官方 registry -> 国内镜像
const DEFAULT_REGISTRIES = [
  "https://registry.npmjs.org",
  "https://registry.npmmirror.com",
];
const METADATA_ACCEPT = "application/vnd.npm.install-v1+json";

// ---------------------------------------------------------------------------
// 版本工具
// ---------------------------------------------------------------------------
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(
    String(v || "").trim()
  );
  if (!m) return null;
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : [],
  };
}

// 返回 -1 / 0 / 1 (无法解析时按 0 处理, 即视为相同)
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return String(a) === String(b) ? 0 : 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  // 正式版 > 预发布版
  if (!pa.pre.length && pb.pre.length) return 1;
  if (pa.pre.length && !pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) > Number(y) ? 1 : -1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 安装目录探测
// ---------------------------------------------------------------------------
function readPackageJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// 读取某个 pi-web 安装目录的版本号(支持: npm 安装树 / 内置 server 目录)
function readInstalledVersion(dir) {
  if (!dir) return null;
  const nested = readPackageJson(path.join(dir, PKG_PATH_FRAGMENT, "package.json"));
  if (nested && nested.version) return nested.version;
  const root = readPackageJson(path.join(dir, "package.json"));
  if (root && root.name === PKG_NAME && root.version) return root.version;
  // 内置 server 目录: package.json 也是 @agegr/pi-web
  if (root && root.version && fs.existsSync(path.join(dir, "bin", "pi-web.js"))) {
    return root.version;
  }
  return null;
}

function isValidInstall(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, "bin", "pi-web.js")) ||
    fs.existsSync(path.join(dir, PKG_PATH_FRAGMENT, "bin", "pi-web.js"))
  );
}

// ---------------------------------------------------------------------------
// registry 查询
// ---------------------------------------------------------------------------
function httpJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https:") ? https : http;
    const req = mod.get(
      url,
      {
        headers: { accept: METADATA_ACCEPT, "user-agent": "pi-web-desktop" },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          raw += c;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

// 依次探测候选源, 返回 { registry, version }
async function fetchLatestVersion(registries, timeoutMs = 8000) {
  const errors = [];
  for (const reg of registries) {
    const base = reg.replace(/\/+$/, "");
    try {
      const meta = await httpJson(
        `${base}/${PKG_NAME.replace("/", "%2F")}`,
        timeoutMs
      );
      const tags = meta["dist-tags"] || {};
      const version = tags.latest;
      if (version) return { registry: base, version };
      errors.push(`${base}: 无 dist-tags.latest`);
    } catch (err) {
      errors.push(`${base}: ${err.message}`);
    }
  }
  throw new Error(`无法查询上游版本 (${errors.join("; ")})`);
}

// ---------------------------------------------------------------------------
// npm 安装
// ---------------------------------------------------------------------------
// 定位随包的 npm: 打包后在 resources/npm, 开发时用 vendor/npm
function resolveNpm({ resourcesPath, appRoot, isPackaged }) {
  const candidates = [];
  if (isPackaged) candidates.push(path.join(resourcesPath, "npm"));
  candidates.push(path.join(appRoot, "vendor", "npm"));
  candidates.push(path.join(appRoot, "node_modules", "npm"));
  for (const dir of candidates) {
    const cli = path.join(dir, "bin", "npm-cli.js");
    if (fs.existsSync(cli)) return { cli, dir };
  }
  return null;
}

function installStaging({
  stagingDir,
  version,
  registry,
  npm,
  execPath,
  cacheDir,
  env,
  onSpawn,
  onLog,
}) {
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.writeFileSync(
    path.join(stagingDir, "package.json"),
    `${JSON.stringify(
      {
        name: "pi-web-runtime",
        private: true,
        version: "0.0.0",
        description: "pi-web runtime installed by Pi Web Desktop",
        dependencies: { [PKG_NAME]: version },
      },
      null,
      2
    )}\n`
  );

  const args = [
    "install",
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--progress=false",
    `--loglevel=${process.env.PI_WEB_UPDATE_VERBOSE ? "http" : "warn"}`,
    `--registry=${registry}`,
  ];
  const childEnv = {
    ...env,
    ELECTRON_RUN_AS_NODE: "1",
    npm_config_registry: registry,
    npm_config_cache: cacheDir,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_progress: "false",
    npm_config_update_notifier: "false",
    npm_config_include: "prod",
    NO_COLOR: "1",
    LC_ALL: "C",
  };

  return new Promise((resolve, reject) => {
    const child = spawn(execPath, [npm.cli, ...args], {
      cwd: stagingDir,
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    onSpawn?.(child);
    child.stdout.on("data", (d) => onLog(String(d).trimEnd()));
    child.stderr.on("data", (d) => onLog(String(d).trimEnd()));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm install 退出码 ${code}`));
    });
  });
}

// ---------------------------------------------------------------------------
// 目录操作
// ---------------------------------------------------------------------------
function rmrf(target) {
  for (let i = 0; i < 3; i += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
      return true;
    } catch {
      // 被占用/杀软扫描中: 稍等再试
      const until = Date.now() + 400;
      while (Date.now() < until) {
        /* 简单阻塞等待, 仅用于后台清理 */
      }
    }
  }
  // 后台清理失败不影响主流程
  return !fs.existsSync(target);
}

// 目录改名: Windows 上刚退出的进程可能还占着文件句柄, 需要重试
function renameWithRetry(from, to, attempts = 10) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (!["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(err.code)) {
        break;
      }
      const until = Date.now() + 300;
      while (Date.now() < until) {
        /* 阻塞等待句柄释放 */
      }
    }
  }
  throw lastErr;
}

function move(from, to) {
  try {
    renameWithRetry(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    // 跨盘: 先复制再删原目录
    fs.cpSync(from, to, { recursive: true, force: true });
    if (!rmrf(from)) throw new Error(`复制后无法删除原目录: ${from}`);
  }
}

// ---------------------------------------------------------------------------
// Updater
// ---------------------------------------------------------------------------
class Updater {
  /**
   * @param {object} opts
   * @param {string} opts.runtimeDir  用户级安装目录 (可写)
   * @param {string} opts.seedDir     随包内置目录 (只读)
   * @param {string} opts.cacheDir    npm 缓存目录
   * @param {string} opts.logFile     更新日志
   * @param {string[]} [opts.registries]
   * @param {(msg:string)=>void} [opts.onStatus] 状态变化回调 (用于托盘菜单)
   * @param {()=>Promise<void>} opts.beforeSwap 停服
   * @param {()=>Promise<void>} opts.afterSwap  用新目录重启服务
   */
  constructor(opts) {
    this.opts = opts;
    this.registries = (
      process.env.PI_WEB_REGISTRY
        ? [process.env.PI_WEB_REGISTRY]
        : opts.registries || DEFAULT_REGISTRIES
    ).map((r) => r.replace(/\/+$/, ""));
    this.child = null;
    this.running = false;
    this.status = "idle"; // idle | checking | updating | ready | skipped | failed
    this.message = "";
  }

  log(msg) {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      fs.appendFileSync(this.opts.logFile, line);
    } catch {
      /* ignore */
    }
    console.log(`[updater] ${msg}`);
  }

  setStatus(status, message) {
    this.status = status;
    this.message = message || "";
    try {
      this.opts.onStatus?.(this);
    } catch {
      /* ignore */
    }
  }

  // 启动时清理上次中断留下的暂存/备份目录
  cleanLeftovers() {
    const { runtimeDir } = this.opts;
    const staging = `${runtimeDir}.new`;
    const backup = `${runtimeDir}.old`;
    if (fs.existsSync(backup)) {
      // 上次切换中途失败: 正常目录缺失则回滚
      if (!isValidInstall(runtimeDir)) {
        this.log(`回滚: 用备份目录恢复 ${runtimeDir}`);
        try {
          move(backup, runtimeDir);
        } catch (err) {
          this.log(`回滚失败: ${err.message}`);
        }
      }
      if (fs.existsSync(backup)) rmrf(backup);
    }
    if (fs.existsSync(staging)) {
      this.log(`清理未完成的暂存安装 ${staging}`);
      rmrf(staging);
    }
  }

  // 退出时中止正在跑的 npm install (暂存目录下次启动会被清理)
  abort() {
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        /* ignore */
      }
      this.child = null;
    }
  }

  // 版本号: 优先用户安装, 否则内置
  currentVersion() {
    const { runtimeDir, seedDir } = this.opts;
    if (isValidInstall(runtimeDir)) {
      const v = readInstalledVersion(runtimeDir);
      if (v) return { version: v, source: "runtime" };
    }
    const v = readInstalledVersion(seedDir);
    return { version: v, source: "bundled" };
  }

  /**
   * 检查并按需更新。调用方需保证:
   * - 当前服务由本进程拉起 (否则 beforeSwap/afterSwap 不应执行)
   * - 同一启动周期内只调用一次
   */
  async checkAndUpdate({ canSwap }) {
    if (this.running) return { skipped: "already-running" };
    this.running = true;
    const { runtimeDir, seedDir, cacheDir, onLog } = this.opts;
    const log = (m) => this.log(m);

    try {
      this.setStatus("checking", "正在检查更新");
      const current = this.currentVersion();
      log(`当前版本: ${current.version || "未知"} (来源: ${current.source})`);

      const latest = await fetchLatestVersion(this.registries);
      log(`上游版本: ${latest.version} (源: ${latest.registry})`);

      if (
        current.version &&
        compareVersions(latest.version, current.version) <= 0
      ) {
        this.setStatus("ready", `已是最新 v${current.version}`);
        log("无需更新");
        this.running = false;
        return { updated: false, version: current.version };
      }

      if (!canSwap) {
        this.setStatus("skipped", `有新版 v${latest.version}(服务非本程序启动, 跳过)`);
        log("服务不是本程序拉起的, 跳过自动更新");
        this.running = false;
        return { updated: false, skipped: "not-owner" };
      }

      const npm = resolveNpm({
        resourcesPath: this.opts.resourcesPath,
        appRoot: this.opts.appRoot,
        isPackaged: this.opts.isPackaged,
      });
      if (!npm) {
        this.setStatus("failed", "缺少内置 npm, 无法更新");
        log("未找到内置 npm, 无法自动更新");
        this.running = false;
        return { updated: false, skipped: "no-npm" };
      }

      // 内置版本已经是上游最新时, 仍然装到用户目录以便后续增量更新
      this.setStatus("updating", `正在更新 ${current.version || "?"} → ${latest.version}`);
      log(`开始安装 pi-web@${latest.version} 到 ${runtimeDir}.new`);

      const staging = `${runtimeDir}.new`;
      const backup = `${runtimeDir}.old`;
      rmrf(staging);
      await installStaging({
        stagingDir: staging,
        version: latest.version,
        registry: latest.registry,
        npm,
        execPath: process.execPath,
        cacheDir,
        env: process.env,
        onLog: (line) => {
          if (line) log(line);
        },
      });

      const staged = path.join(staging, PKG_PATH_FRAGMENT, "bin", "pi-web.js");
      if (!fs.existsSync(staged)) {
        throw new Error("安装结果缺少 bin/pi-web.js");
      }
      log(`安装完成, 暂存目录就绪: ${staging}`);

      // ---- 原子切换 (顺序很关键: 先停服才能改目录名, Windows 上运行中的文件会把目录钉住) ----
      this.setStatus("updating", `重启服务 (v${latest.version})`);
      let backupMade = false;
      try {
        await this.opts.beforeSwap?.();

        rmrf(backup);
        if (fs.existsSync(runtimeDir)) {
          move(runtimeDir, backup);
          backupMade = true;
        }
        log("旧版本已让位, 切换新版本目录");
        move(staging, runtimeDir);

        if (!isValidInstall(runtimeDir)) {
          // 极端情况: 新目录不可用 -> 回滚
          rmrf(runtimeDir);
          if (backupMade) move(backup, runtimeDir);
          backupMade = false;
          throw new Error("新版本目录校验失败, 已回滚");
        }
      } catch (err) {
        log(`切换失败: ${err.message}`);
        if (backupMade && !isValidInstall(runtimeDir) && fs.existsSync(backup)) {
          try {
            move(backup, runtimeDir);
            backupMade = false;
          } catch (e2) {
            log(`回滚失败: ${e2.message}`);
          }
        }
        // 无论换没换成, 都要把服务重新拉起来(用当前目录)
        try {
          await this.opts.afterSwap?.();
        } catch (e3) {
          log(`恢复服务失败: ${e3.message}`);
        }
        throw err;
      }

      log(`已切换到 v${latest.version}, 重启服务`);
      await this.opts.afterSwap?.();
      rmrf(backup);
      log("更新完成");
      this.setStatus("ready", `已更新到 v${latest.version}`);
      this.running = false;
      return { updated: true, version: latest.version };
    } catch (err) {
      // 装到一半/切换失败: 暂存树不可用, 直接清掉(下次启动重新装)
      try {
        const staging = `${this.opts.runtimeDir}.new`;
        if (fs.existsSync(staging)) rmrf(staging);
      } catch {
        /* ignore */
      }
      this.log(`更新失败: ${err.message}`);
      this.setStatus("failed", `更新失败: ${err.message}`);
      this.running = false;
      return { updated: false, error: String(err.message || err) };
    } finally {
      this.running = false;
    }
  }
}

module.exports = {
  Updater,
  compareVersions,
  readInstalledVersion,
  isValidInstall,
  fetchLatestVersion,
  DEFAULT_REGISTRIES,
  PKG_NAME,
};
