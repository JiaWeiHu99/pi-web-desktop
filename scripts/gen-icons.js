// 生成 Windows 图标: 浅色版 (build/) + 深色版 (build/dark/)
// 源文件: build/icon-src/pi-logo-on-light.svg (官方 pi logo)
// 用法: npm run icons   或   node scripts/gen-icons.js
"use strict";
const { execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");

if (process.platform !== "win32") {
  console.error("gen-icons: 目前只支持 Windows (依赖 System.Drawing via PowerShell)");
  process.exit(1);
}

const script = path.join(__dirname, "..", "build", "gen-pi-icon.ps1");
const svg = path.join(__dirname, "..", "build", "icon-src", "pi-logo-on-light.svg");
if (!fs.existsSync(svg)) {
  console.error(`gen-icons: 缺少 logo 源文件 ${svg}`);
  process.exit(1);
}

for (const variant of ["light", "dark"]) {
  console.log(`--- ${variant} ---`);
  execFileSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
    { stdio: "inherit", env: { ...process.env, PI_ICON_VARIANT: variant } }
  );
}
