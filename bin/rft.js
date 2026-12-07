#!/usr/bin/env node
// rft 启动 shim：把参数交给 postinstall 下到 vendor/ 的真实二进制。
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const pkg = require("../package.json");
const exe = process.platform === "win32" ? "rft.exe" : "rft";
const bin = path.join(__dirname, "..", "vendor", exe);

if (!fs.existsSync(bin)) {
  console.error(
    `rft: binary not installed (${bin}).\n` +
    `  reinstall: npm rebuild ${pkg.name}\n` +
    `  or:        npm i -g ${pkg.name}@latest`
  );
  process.exit(1);
}

const r = spawnSync(bin, process.argv.slice(2), { stdio: "inherit" });
if (r.error) {
  console.error("rft:", r.error.message);
  process.exit(1);
}
if (r.signal) {
  // 被信号打断时按 shell 惯例以 128+signo 退出，别把 Ctrl+C 伪装成普通失败。
  process.kill(process.pid, r.signal);
} else {
  process.exit(r.status === null ? 1 : r.status);
}
