// Pi Web Desktop — Windows 资源管理器右键菜单集成
// 作用: 在文件夹(及文件夹空白处)的右键菜单里加一项「用 Pi Web 打开」,
//       点击后以该目录启动 Pi Web (`Pi Web.exe --open-dir "<目录>"`)。
// 实现: 只写 HKCU\Software\Classes (当前用户, 不需要管理员权限),
//       关掉开关 / 卸载时自动清理。macOS 无对应能力(见 README)。
"use strict";

const { app } = require("electron");
const { spawnSync } = require("child_process");

const VERB = "PiWeb";
const MENU_LABEL = "用 Pi Web 打开";

// 右键目标:
// - Directory\shell          选中文件夹后右键
// - Directory\Background\shell 在文件夹空白处右键
// 注意 reg.exe 需要完整根键 (HKCU\...), 不能省
const TARGETS = [
  { key: `HKCU\\Software\\Classes\\Directory\\shell\\${VERB}`, token: "%1" },
  {
    key: `HKCU\\Software\\Classes\\Directory\\Background\\shell\\${VERB}`,
    token: "%V",
  },
];

function isSupported() {
  return process.platform === "win32";
}

function reg(args) {
  const res = spawnSync("reg", args, { windowsHide: true, encoding: "utf8" });
  return {
    ok: res.status === 0,
    stderr: (res.stderr || "").trim(),
    stdout: (res.stdout || "").trim(),
  };
}

// 注册表里保存的命令行: 打包后直接调 exe; 开发模式带上 app 目录让 Electron 认
function launchCommand(token) {
  const parts = [`"${process.execPath}"`];
  if (!app.isPackaged) parts.push(`"${app.getAppPath()}"`);
  parts.push(`--open-dir "${token}"`);
  return parts.join(" ");
}

// 当前是否已注册(两个 verb 键都在才算完整)
function isInstalled() {
  if (!isSupported()) return false;
  return TARGETS.every((t) => reg(["query", t.key]).ok);
}

function install() {
  if (!isSupported()) return { ok: false, error: "当前平台不支持该功能" };
  const icon = `"${process.execPath}",0`;
  for (const target of TARGETS) {
    const base = reg(["add", target.key, "/ve", "/d", MENU_LABEL, "/f"]);
    if (!base.ok) {
      return { ok: false, error: base.stderr || "写入注册表失败" };
    }
    const iconRes = reg(["add", target.key, "/v", "Icon", "/d", icon, "/f"]);
    if (!iconRes.ok) {
      return { ok: false, error: iconRes.stderr || "写入图标失败" };
    }
    const cmd = reg([
      "add",
      `${target.key}\\command`,
      "/ve",
      "/d",
      launchCommand(target.token),
      "/f",
    ]);
    if (!cmd.ok) {
      return { ok: false, error: cmd.stderr || "写入启动命令失败" };
    }
  }
  return { ok: true };
}

function uninstall() {
  if (!isSupported()) return { ok: true };
  for (const target of TARGETS) {
    // 键不存在时 reg 返回非 0, 视为已清理
    reg(["delete", target.key, "/f"]);
  }
  return { ok: !isInstalled() };
}

module.exports = {
  VERB,
  MENU_LABEL,
  isSupported,
  isInstalled,
  install,
  uninstall,
  launchCommand,
};
