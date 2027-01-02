#!/usr/bin/env node
// 下载并安装对应平台的 rft 二进制到 vendor/。
//
// 包内 `rft` 段由 build/npmpack 在发布前写入：
//   rft.brand         品牌 id（与包内 CDN / 文档一致，见品牌表）
//   rft.downloadBase  下载根（**不含**版本目录），形如 https://<品牌 CDN>/client/cli/download
//   rft.platforms     本版本实际发布的平台（如 ["win32-x64", "darwin-arm64"]）
//
// 下载布局与安装脚本一致（单品牌发布后的真实布局）：
//   <downloadBase>/<brand>/v<version>/renderfarmtool_<version>_<brand>_<goos>_<goarch>.<ext>
// 旧版本回落（单品牌改造之前）：
//   <downloadBase>/v<version>/renderfarmtool_<version>_<goos>_<goarch>.<ext>
//
// 环境变量：
//   RFT_VERSION=...         覆盖版本（默认 package.json 的 version）
//   RFT_BRAND=...           覆盖品牌（默认包内 rft.brand）
//   RFT_DOWNLOAD_BASE=...   覆盖下载根。★ 只允许 https，且主机必须是包内
//                           rft.downloadBase 的**同一个官方主机**（可换路径/版本目录）。
//                           安装器会把下载到的东西当可执行文件跑，所以明文 http、
//                           本地文件路径、第三方镜像一律拒绝 —— 要离线安装用
//                           RFT_SKIP_DOWNLOAD=1 后自行放置二进制。
//   RFT_SKIP_DOWNLOAD=1     只装包装层（离线/CI，不下载二进制）
//   RFT_FORCE_DOWNLOAD=1    忽略"同版本已安装"标记，强制重下
//   RFT_STATS=1             显式开启安装统计（**默认关闭**）。开启后也只上报
//                           版本/平台 + 随机安装 ID，不采集 MAC、主机名、账号。
//   RFT_STATS_URL=...       覆盖统计服务根（同样只允许官方主机的 https 地址）
//   RFT_STATS_TOKEN=...     统计接口令牌（服务端配置了 api_token 时才需要）
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const { spawnSync } = require("child_process");

const pkg = require("./package.json");
const meta = pkg.rft || {};
const VERSION = String(process.env.RFT_VERSION || meta.releaseVersion || pkg.version || "").replace(/^v/, "");
const BRAND = String(process.env.RFT_BRAND || meta.brand || "").trim();

if (process.env.RFT_SKIP_DOWNLOAD === "1") {
  console.log("rft: RFT_SKIP_DOWNLOAD=1, skipping binary download");
  process.exit(0);
}

// 版本与品牌必须显式：0.0.0 是模板占位，放过去只会得到一个 404。
if (!/^\d+\.\d+\.\d+([-.+].*)?$/.test(VERSION) || VERSION === "0.0.0") {
  fail(`package version ${JSON.stringify(VERSION)} is not a release version; ` +
    "build a publishable package with `make npm-pack BRAND=... VERSION=...`");
}
if (!/^[a-z0-9-]+$/.test(BRAND)) {
  fail(`invalid brand ${JSON.stringify(BRAND)}`);
}

// 发布矩阵：键是 npm 的 os-cpu，值是 Go 的 GOOS/GOARCH 与归档后缀。
// linux/arm64 明确不发布（见 docs/AGENT_DISTRIBUTION.md 的平台矩阵）。
const PLATFORMS = {
  "win32-x64": { goos: "windows", goarch: "amd64", ext: ".zip" },
  "darwin-x64": { goos: "darwin", goarch: "amd64", ext: ".tar.gz" },
  "darwin-arm64": { goos: "darwin", goarch: "arm64", ext: ".tar.gz" },
  "linux-x64": { goos: "linux", goarch: "amd64", ext: ".tar.gz" },
};

function fail(msg) {
  console.error(`rft: install failed: ${msg}`);
  process.exit(1);
}

function platformKey() {
  return `${process.platform}-${process.arch}`;
}

function platformInfo() {
  const key = platformKey();
  const info = PLATFORMS[key];
  if (!info) {
    const supported = Object.keys(PLATFORMS).join(", ");
    fail(`unsupported platform ${key} (supported: ${supported})`);
  }
  const published = Array.isArray(meta.platforms) && meta.platforms.length > 0
    ? meta.platforms
    : null;
  if (published && published.indexOf(key) < 0) {
    fail(`this package does not ship ${key} (published: ${published.join(", ")}); ` +
      `install another version or use the CDN install script`);
  }
  return Object.assign({ key: key }, info);
}

// 存档名：当前单品牌布局优先，旧布局（无品牌段）作回落。
function archiveNames(p) {
  return [
    `renderfarmtool_${VERSION}_${BRAND}_${p.goos}_${p.goarch}${p.ext}`,
    `renderfarmtool_${VERSION}_${p.goos}_${p.goarch}${p.ext}`,
  ];
}

// 官方下载根（包内元数据）：品牌隔离的锚点，生产包由 build/npmpack 写入品牌 CDN。
function officialBase() {
  return String(meta.downloadBase || "").trim();
}

// officialHost 官方下载根的主机名；不是合法 https 地址时返回空串。
function officialHost() {
  const raw = officialBase();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return "";
    return u.hostname.toLowerCase();
  } catch (err) {
    return "";
  }
}

// checkOfficialURL 校验一个下载/统计地址：必须 https，且与包内官方根同主机。
//
// ★ 为什么这么严：postinstall 会把下载到的归档解压后当 `rft` 执行，放开
//   http/file/第三方主机等于把"任意代码执行"做成一个环境变量（平台审核要求）。
//   同主机换路径仍然允许 —— 那是内网反代（保持官方域名）与灰度目录的用法。
function checkOfficialURL(raw, what) {
  const host = officialHost();
  if (!host) {
    fail("package metadata has no valid https rft.downloadBase; " +
      "rebuild the package with `make npm-pack BRAND=<brand> VERSION=<version>`");
  }
  let u;
  try {
    u = new URL(raw);
  } catch (err) {
    fail(`${what} is not an absolute URL: ${JSON.stringify(raw)}`);
  }
  if (u.protocol !== "https:") {
    fail(`refusing ${what} ${raw}: only https:// is allowed ` +
      "(the installer executes what it downloads)");
  }
  if (u.hostname.toLowerCase() !== host) {
    fail(`refusing ${what} ${raw}: only the official host ${host} is allowed; ` +
      "for offline/CI use RFT_SKIP_DOWNLOAD=1 and place the binary yourself");
  }
}

// 下载根：官方根，或用 RFT_DOWNLOAD_BASE 在**同一官方主机**上换目录。
function downloadBase() {
  const base = (process.env.RFT_DOWNLOAD_BASE || officialBase()).trim();
  if (!base) {
    fail("package metadata has no rft.downloadBase and RFT_DOWNLOAD_BASE is not set; " +
      "rebuild the package with `make npm-pack BRAND=<brand> VERSION=<version>`");
  }
  checkOfficialURL(base, "RFT_DOWNLOAD_BASE");
  return base.replace(/\/+$/, "");
}

// 统计服务根：env > 由下载根推导（`.../download` → `.../statistic`）。
// 同样只认官方主机；推导不出来就静默跳过上报，绝不猜一个地址。
function statsBase() {
  const explicit = String(process.env.RFT_STATS_URL || "").trim();
  if (explicit) {
    checkOfficialURL(explicit, "RFT_STATS_URL");
    return explicit.replace(/\/+$/, "");
  }
  const base = downloadBase();
  if (!/\/download$/.test(base)) return "";
  return base.replace(/\/download$/, "/statistic");
}

function joinURL(base, ...parts) {
  const tail = parts.map((p) => String(p).replace(/^\/+|\/+$/g, "")).join("/");
  return `${base.replace(/\/+$/, "")}/${tail}`;
}

// 版本目录候选：env 直接指到 v<版本> 目录时只用它；否则当前布局优先 + 旧扁平布局回落。
function versionDirs(base) {
  if (/\/v\d+\.\d+\.\d+([-.+][^/]*)?$/.test(base)) return [base];
  return [joinURL(base, BRAND, `v${VERSION}`), joinURL(base, `v${VERSION}`)];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGet(url, redirects) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error("too many redirects"));
    const req = https.get(url, { headers: { "User-Agent": `rft-npm/${VERSION}` } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(httpGet(next, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        const err = new Error(`GET ${url} -> HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        return reject(err);
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.setTimeout(60000, () => req.destroy(new Error(`GET ${url} timed out`)));
    req.on("error", reject);
  });
}

async function fetchBuffer(target) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await httpGet(target, 0);
    } catch (err) {
      lastErr = err;
      // 404/403 是确定性失败，重试没有意义。
      if (err.statusCode === 404 || err.statusCode === 403) break;
      if (attempt < 3) await sleep(500 * attempt);
    }
  }
  throw lastErr;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

// 解析 SHA256SUMS：`<hex>  <file>`（兼容 `*file` 与 Windows 换行）。
function parseSums(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) out[path.basename(m[2].trim())] = m[1].toLowerCase();
  }
  return out;
}

function extract(archive, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const q = (s) => "'" + s.replace(/'/g, "''") + "'";
  let r;
  if (process.platform === "win32") {
    // Windows 10 1803+ 自带 bsdtar，能直接解 zip；失败再退回 PowerShell。
    r = spawnSync("tar", ["-xf", archive, "-C", dest], { stdio: "inherit" });
    if (r.status !== 0) {
      r = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command",
          `Expand-Archive -LiteralPath ${q(archive)} -DestinationPath ${q(dest)} -Force`],
        { stdio: "inherit" }
      );
    }
  } else {
    r = spawnSync("tar", ["-xzf", archive, "-C", dest], { stdio: "inherit" });
  }
  if (r.status !== 0) {
    throw new Error(`failed to extract ${path.basename(archive)} (no usable tar/unzip on this machine)`);
  }
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, ent.name);
    const to = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      copyDir(from, to);
    } else if (ent.isFile()) {
      fs.copyFileSync(from, to);
      if (process.platform !== "win32") {
        const mode = fs.statSync(from).mode;
        if (mode & 0o111) fs.chmodSync(to, 0o755);
      }
    }
    // 符号链接一律跳过：发行包里不应有，也不该让安装器把文件写到包外。
  }
}

// 安装统计（旁路）：**默认关闭**，只有显式 `RFT_STATS=1` 才上报，失败一律静默。
//
// ★ 隐私约束（平台审核要求）：不采集网卡 MAC、主机名、账号等任何可识别信息。
//   只上报版本/平台 + 一个随机安装 ID —— 它用于"同一台机器重复安装"去重，
//   与机器指纹无关，换机/重装都会变。
function randomInstallID() {
  return "rft-" + crypto.randomBytes(16).toString("hex");
}

function statsEnabled() {
  return process.env.RFT_STATS === "1";
}

function reportInstall(p, installID) {
  if (!statsEnabled() || process.env.RFT_DRY_RUN === "1") return;

  const root = statsBase();
  if (!root) return; // 品牌站点没有推导出统计根时跳过，不伪造地址
  const payload = JSON.stringify({
    event_id: "install-" + crypto.randomBytes(8).toString("hex"),
    install_id: installID,
    cli_version: VERSION,
    platform: p.goos,
    arch: p.goarch,
  });
  const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) };
  if (process.env.RFT_STATS_TOKEN) headers["X-Stats-Token"] = process.env.RFT_STATS_TOKEN;

  try {
    const req = https.request(
      `${root}/api/install.php`,
      { method: "POST", headers: headers, timeout: 3000 },
      (res) => { res.resume(); }
    );
    req.on("error", () => {});
    req.on("timeout", () => { req.destroy(); });
    req.write(payload);
    req.end();
  } catch (err) {
    // 统计永远不该影响安装。
  }
}

function binName() {
  return process.platform === "win32" ? "rft.exe" : "rft";
}

function helperName() {
  return process.platform === "win32" ? "rft-update-helper.exe" : "rft-update-helper";
}

function vendorDir() {
  return path.join(__dirname, "vendor");
}

function markerPath() {
  return path.join(vendorDir(), ".rft-install.json");
}

// 同版本同品牌且二进制还在 → postinstall 重跑（npm rebuild）时不必再下一遍。
function alreadyInstalled(p) {
  if (process.env.RFT_FORCE_DOWNLOAD === "1") return false;
  try {
    const m = JSON.parse(fs.readFileSync(markerPath(), "utf8"));
    return m.version === VERSION && m.brand === BRAND && m.platform === p.key &&
      fs.existsSync(path.join(vendorDir(), binName()));
  } catch (err) {
    return false;
  }
}

// 在候选目录里找一个同时具备「SHA256SUMS 条目」与「可下载归档」的组合。
// 校验和是必需的：内网镜像缺清单时宁可失败，也不要装一个来路不明的二进制。
async function resolveArchive(p, base) {
  const names = archiveNames(p);
  const dirs = versionDirs(base);
  const tried = [];

  for (const dir of dirs) {
    const sumsURL = joinURL(dir, "SHA256SUMS");
    let sums;
    try {
      sums = parseSums((await fetchBuffer(sumsURL)).toString("utf8"));
    } catch (err) {
      tried.push(`${sumsURL} (${err.message})`);
      continue;
    }
    for (const name of names) {
      const want = sums[name];
      if (!want) continue;
      const url = joinURL(dir, name);
      try {
        const archive = await fetchBuffer(url);
        const got = sha256(archive);
        if (got !== want) {
          throw new Error(`sha256 mismatch: got ${got}, want ${want}`);
        }
        return { url: url, name: name, archive: archive, sha256: got };
      } catch (err) {
        tried.push(`${url} (${err.message})`);
      }
    }
    tried.push(`${dir} (SHA256SUMS has no entry for ${names.join(" / ")})`);
  }

  throw new Error(
    `no release archive for ${BRAND} ${VERSION} on ${p.key}\n` +
    `  tried:\n    ${tried.join("\n    ")}\n` +
    "  hints: check RFT_VERSION / RFT_DOWNLOAD_BASE, or install with the CDN script " +
    "(install.ps1 / install.sh)"
  );
}

async function main() {
  const p = platformInfo();
  const base = downloadBase();
  const vendor = vendorDir();
  const bin = path.join(vendor, binName());
  // 本次安装的随机 ID（写进安装标记；统计上报只带它，不带任何机器指纹）。
  const installID = randomInstallID();

  if (alreadyInstalled(p)) {
    console.log(`rft: ${VERSION} (${BRAND}, ${p.key}) already installed at ${bin}`);
    return;
  }

  console.log(`rft: downloading ${BRAND} ${VERSION} for ${p.key} from ${base}`);
  const resolved = await resolveArchive(p, base);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rft-npm-"));
  try {
    const arc = path.join(tmp, resolved.name);
    fs.writeFileSync(arc, resolved.archive);
    const out = path.join(tmp, "out");
    fs.mkdirSync(out, { recursive: true });
    extract(arc, out);

    const staged = path.join(tmp, "vendor");
    fs.mkdirSync(staged, { recursive: true });
    const wanted = [binName(), helperName()];
    for (const f of wanted) {
      const src = path.join(out, f);
      if (!fs.existsSync(src)) continue;
      fs.copyFileSync(src, path.join(staged, f));
      if (process.platform !== "win32") fs.chmodSync(path.join(staged, f), 0o755);
    }
    if (!fs.existsSync(path.join(staged, binName()))) {
      throw new Error(`archive ${resolved.name} has no ${binName()} at its root`);
    }
    // 随包插件（引擎）必须一起装：rft 按「可执行文件同级 plugins/」找随包插件，
    // 只复制 rft 会让首次上传直接 E_ENGINE_MISSING（没有传输引擎）。
    const plugins = path.join(out, "plugins");
    if (fs.existsSync(plugins)) {
      copyDir(plugins, path.join(staged, "plugins"));
    } else {
      console.warn("rft: release archive has no plugins/ (no transfer engine bundled)");
    }
    // skills 同理：`rft mcp serve` 与 `rft agent install --skills` 默认找 <exe>/skills。
    const skills = path.join(out, "skills");
    if (fs.existsSync(skills)) copyDir(skills, path.join(staged, "skills"));
    const readme = path.join(out, "README.txt");
    if (fs.existsSync(readme)) fs.copyFileSync(readme, path.join(staged, "README.txt"));

    fs.writeFileSync(path.join(staged, ".rft-install.json"), JSON.stringify({
      version: VERSION,
      brand: BRAND,
      platform: p.key,
      archive: resolved.name,
      sha256: resolved.sha256,
      source: resolved.url,
      install_id: installID,
      installed_at: new Date().toISOString(),
    }, null, 2) + "\n");

    // 先完整落到临时目录，再整体替换 vendor：中途失败不会留下半个安装。
    try {
      fs.rmSync(vendor, { recursive: true, force: true });
    } catch (err) {
      throw new Error(
        `cannot replace ${vendor}: ${err.message}\n` +
        "  hint: stop the running daemon first (rft daemon stop), then rerun npm install/rebuild"
      );
    }
    try {
      fs.renameSync(staged, vendor);
    } catch (err) {
      if (err.code !== "EXDEV") throw err;
      // 临时目录与安装目录不同盘（Windows 上 %TEMP% 在 C: 很常见），rename 不允许时退回复制。
      copyDir(staged, vendor);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`rft: installed to ${bin}`);
  reportInstall(p, installID);
}

main().catch((err) => {
  fail(err && err.message ? err.message : String(err));
});
