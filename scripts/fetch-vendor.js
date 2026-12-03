// 下载并解包一份 npm 到 vendor/npm (随应用打包, 供启动时自动更新 pi-web 使用)
// 用法: node scripts/fetch-vendor.js   (或 npm run vendor)
// 幂等: 已存在则跳过; 加 --force 强制重下。
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// npm 10.x: 不会像 11.7+ 那样默认拦下依赖的 install 脚本
// (pi-web / node-pty 需要 postinstall, 否则终端与原生模块装不全)
const NPM_VERSION = "10.9.11";
const REGISTRY = process.env.PI_NPM_REGISTRY || "https://registry.npmjs.org";
const vendorRoot = path.join(__dirname, "..", "vendor");
const target = path.join(vendorRoot, "npm");

function log(msg) {
  console.log(`[fetch-vendor] ${msg}`);
}

async function download(url) {
  // 优先用系统 curl (快); 否则回退到 Node 的 fetch
  const tmp = path.join(vendorRoot, `npm-${NPM_VERSION}.tgz`);
  try {
    const r = require("child_process").spawnSync(
      process.platform === "win32" ? "curl.exe" : "curl",
      ["-fsSL", "--retry", "3", "--max-time", "1800", "-o", tmp, url],
      { stdio: "ignore" }
    );
    if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 100000) {
      const buf = fs.readFileSync(tmp);
      fs.rmSync(tmp, { force: true });
      return buf;
    }
  } catch {
    /* 忽略, 走 fetch */
  }
  // undici(fetch): Node 核心 https 在本机对大文件会卡住, undici 稳定
  const res = await fetch(url, {
    headers: { "user-agent": "pi-web-desktop-build" },
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} @ ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// 极简 tar 解包(只处理 ustar/pax 常规项, 足够解 npm 包)
function extractTar(buffer, destDir) {
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const readStr = (start, len) => {
      const raw = header.subarray(start, start + len);
      const end = raw.indexOf(0);
      return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
    };
    const name = readStr(0, 100);
    const sizeRaw = readStr(124, 12).trim();
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    const typeflag = String.fromCharCode(header[156] || 48);
    const prefix = readStr(345, 155);
    const mode = parseInt(readStr(100, 8).trim() || "644", 8);

    offset += 512;
    const body = buffer.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeflag === "x" || typeflag === "g") {
      // pax 扩展头: 取 path= 一项
      const text = body.toString("utf8");
      const m = /(?:^|\n)\d+ path=([^\n]*)/.exec(text);
      if (m) paxPath = m[1];
      continue;
    }
    if (typeflag === "L") {
      paxPath = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    let fullName = paxPath || (prefix ? `${prefix}/${name}` : name);
    paxPath = null;
    if (!fullName) continue;
    // 去掉顶层 "package/"
    const rel = fullName.replace(/^\.?\/?package\/?/, "");
    if (!rel) continue;
    const outPath = path.join(destDir, rel);

    if (typeflag === "5" || rel.endsWith("/")) {
      fs.mkdirSync(outPath, { recursive: true });
      continue;
    }
    if (typeflag === "2") {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      try {
        fs.symlinkSync(body.toString("utf8"), outPath);
      } catch {
        /* 忽略无法创建的符号链接 */
      }
      continue;
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, body, { mode: mode & 0o111 ? 0o755 : 0o644 });
  }
}

async function main() {
  const force = process.argv.includes("--force");
  if (fs.existsSync(path.join(target, "bin", "npm-cli.js")) && !force) {
    log(`已存在 vendor/npm (v${NPM_VERSION}), 跳过`);
    return;
  }
  fs.mkdirSync(vendorRoot, { recursive: true });
  fs.rmSync(target, { recursive: true, force: true });

  const url = `${REGISTRY.replace(/\/+$/, "")}/npm/-/npm-${NPM_VERSION}.tgz`;
  log(`下载 ${url}`);
  const tgz = await download(url);
  log(`下载完成 ${(tgz.length / 1024 / 1024).toFixed(1)} MB, 解包中…`);
  extractTar(zlib.gunzipSync(tgz), target);
  if (!fs.existsSync(path.join(target, "bin", "npm-cli.js"))) {
    throw new Error("解包后未找到 bin/npm-cli.js");
  }
  log(`完成: vendor/npm (npm v${NPM_VERSION})`);
}

main().catch((err) => {
  console.error(`[fetch-vendor] 失败: ${err.message}`);
  process.exit(1);
});
