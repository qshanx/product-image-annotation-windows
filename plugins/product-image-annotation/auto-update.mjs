// Codex owns installation. Only a verified, compatible UI can be activated in place.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const market = 'product-image-preview';
const name = 'product-image-annotation';
const windows = process.platform === 'win32';
const expected = 'https://github.com/qshanx/product-image-annotation-' + (windows ? 'windows' : 'mac');
// App Server may omit CODEX_HOME from a plugin process. Verify the host's
// plugin-data layout and, below, its matching versioned cache before using it.
const dataParent = path.dirname(process.env.PRODUCT_IMAGE_DATA || '');
const dataHome = path.resolve(dataParent, '../../..');
const fromHost = path.relative(path.join(dataHome, 'plugins', 'data', 'agent-plugins'), dataParent) === '';
const home = process.env.CODEX_HOME || (fromHost ? dataHome : path.join(homedir(), '.codex'));
const cache = path.join(home, 'plugins', 'cache', market, name);
const folder = path.dirname(fileURLToPath(import.meta.url));
// The service keeps running after Codex retires its directory during a canvas swap.
const { version: serviceVersion } = JSON.parse(await readFile(path.join(folder, 'plugin.json'), 'utf8'));
let checkedVersion;
let status = 'unknown';
let connected = false;
let nextCheck = 0;

async function codexPath() {
  const candidates = windows
    ? [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')]
    : ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
       '/Applications/Codex.app/Contents/Resources/codex'];
  if (windows && process.env.LOCALAPPDATA) {
    const bin = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    candidates.push(path.join(bin, 'codex.exe'));
    for (const entry of await readdir(bin, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) candidates.push(path.join(bin, entry.name, 'codex.exe'));
    }
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (path.isAbsolute(dir)) candidates.push(path.join(dir, windows ? 'codex.exe' : 'codex'));
  }
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && (await stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  if (windows && process.env.SystemRoot) {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object { Join-Path $_.InstallLocation 'app\\resources\\codex.exe' }",
    ], { cwd: home, windowsHide: true, timeout: 10000 });
    for (const file of stdout.trim().split(/\r?\n/)) {
      if (path.isAbsolute(file) && (await stat(file).catch(() => null))?.isFile()) return file;
    }
  }
  throw Error('Codex CLI unavailable');
}

async function installedPlugin() {
  const executable = await codexPath();
  const env = { ...process.env, CODEX_HOME: home, GIT_TERMINAL_PROMPT: '0' };
  if (windows && env.LOCALAPPDATA) {
    const git = path.join(env.LOCALAPPDATA, 'ProductImageAnnotation', 'tools', 'MinGit-2.56.1.2', 'cmd');
    const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
    env[key] = [env[key], git].filter(Boolean).join(path.delimiter);
  }
  const cli = async (...args) => {
    const { stdout } = await run(executable, ['plugin', ...args, '--json'], {
      cwd: home, windowsHide: true, timeout: 60000, env,
    });
    return JSON.parse(stdout);
  };
  const listing = await cli('list', '--marketplace', market);
  const plugin = listing.installed.find(entry => entry.pluginId === name + '@' + market);
  return { plugin, cli };
}

async function refresh(version) {
  const { plugin, cli } = await installedPlugin();
  if (!plugin || !plugin.installed) return 'unknown';
  if (!plugin.enabled) return 'disabled';
  const source = plugin.marketplaceSource;
  if (source?.sourceType === 'local' && source.source) return 'local';
  if (source?.sourceType !== 'git' || typeof source.source !== 'string') return 'unknown';
  const url = source.source.replace(/\/$/, '').replace(/\.git$/, '');
  if (url !== expected || (source.ref && source.ref !== 'main')) return 'other';
  // Some CLI versions omit the ref even for an explicitly pinned branch.
  const sourcePath = plugin.source?.path;
  if (!sourcePath || !path.isAbsolute(sourcePath) || path.basename(sourcePath) !== name ||
      path.basename(path.dirname(sourcePath)) !== 'plugins') return 'unknown';
  const head = await readFile(path.resolve(sourcePath, '../../.git/HEAD'), 'utf8').catch(() => '');
  if (!head.trim()) return 'unknown';
  if (head.trim() !== 'ref: refs/heads/main') return 'other';
  connected = true;
  if (plugin.version !== version) return 'pending';
  const result = await cli('marketplace', 'upgrade', market);
  if (result.errors?.length || !result.selectedMarketplaces?.includes(market)) {
    throw Error('Codex could not refresh this marketplace');
  }
  // Codex returns an empty upgradedRoots array if the Git snapshot is unchanged.
  const root = result.upgradedRoots?.[0] ? path.join(result.upgradedRoots[0], 'plugins', name) : plugin.source.path;
  const manifest = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8'));
  if (manifest.name !== name || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw Error('Invalid marketplace response');
  return manifest.version === version ? 'current' : 'pending';
}

export function checkForUpdate(version, manual = false) {
  if (status === 'checking' || (!manual && checkedVersion === version && Date.now() < nextCheck)) return;
  if (path.relative(path.join(cache, serviceVersion), folder) !== '') return;
  checkedVersion = version;
  status = 'checking';
  connected = false;
  void refresh(version).then(value => { status = value; }, () => {
    status = connected ? 'offline' : 'unavailable';
  }).finally(() => {
    nextCheck = Date.now() + (status === 'current' || status === 'pending' ? 10 : 5) * 60000;
  });
}

export function updateStatus() { return status; }

// Capture the service contract at startup. Codex can retire the old directory
// before the user finishes editing. No new backend module is imported here.
const serviceFiles = ['mcp.json', 'backend.mjs', 'auto-update.mjs', 'local-edit.mjs', 'trade.mjs', 'trade-chat.mjs', 'skills/read-1688-product/scripts/offer.mjs', 'product-detail.mjs', 'prompts.mjs', 'export.mjs', 'vector.mjs',
  'design-reference.mjs', 'design-render.mjs', 'design-libs/psd.cjs', 'design-libs/pdfium.cjs', 'design-libs/pdfium.wasm'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const service = await Promise.all(serviceFiles.map(async file => hash(await readFile(path.join(folder, file)))));

async function systemGit() {
  if (!windows) return '/usr/bin/git';
  const local = process.env.LOCALAPPDATA;
  const candidates = [
    local && path.join(local, 'ProductImageAnnotation', 'tools', 'MinGit-2.56.1.2', 'cmd'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'cmd'),
    local && path.join(local, 'Programs', 'Git', 'cmd'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd'),
  ];
  for (const dir of candidates) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, 'git.exe');
    if ((await stat(file).catch(() => null))?.isFile()) return file;
  }
  throw Error('找不到 Git，请检查 Codex 更新源');
}

async function trustedReader(plugin) {
  const source = plugin.marketplaceSource;
  const root = plugin.source?.path;
  if (source?.sourceType !== 'git' || source.source?.replace(/\/$/, '').replace(/\.git$/, '') !== expected ||
      (source.ref && source.ref !== 'main') || !root || !path.isAbsolute(root) ||
      path.basename(root) !== name || path.basename(path.dirname(root)) !== 'plugins') throw Error('非正式更新源');
  const executable = await systemGit();
  const env = windows ? { SystemRoot: process.env.SystemRoot, PATH: path.dirname(executable) } : { PATH: '/usr/bin:/bin' };
  const git = async (...args) => (await run(executable, args, {
    windowsHide: true,
    cwd: path.resolve(root, '../..'), timeout: 5000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
  })).stdout;
  const head = (await git('rev-parse', 'HEAD')).toString().trim();
  if ((await git('symbolic-ref', 'HEAD')).toString().trim() !== 'refs/heads/main' ||
      (await git('remote', 'get-url', 'origin')).toString().trim().replace(/\.git$/, '') !== expected ||
      (await git('rev-parse', 'refs/remotes/origin/main')).toString().trim() !== head) throw Error('更新源未同步');
  return file => git('cat-file', 'blob', head + ':plugins/' + name + '/' + file);
}

export async function installedCanvas(target, current) {
  if (path.relative(cache, path.dirname(folder)) || !/^\d+\.\d+\.\d+$/.test(target) ||
      target.localeCompare(current, 'en', { numeric: true }) <= 0) throw Error('不可切换到指定版本');
  const { plugin } = await installedPlugin();
  if (!plugin?.installed || !plugin.enabled || plugin.version !== target) throw Error('安装尚未完成');
  const trusted = await trustedReader(plugin);
  const contents = await Promise.all([...serviceFiles, 'plugin.json', '画布预览.html', 'annotation.js'].map(async file => {
    const bytes = await readFile(path.join(cache, target, file));
    const original = await trusted(file);
    // Git for Windows can check out LF blobs as CRLF. Only accept the exact
    // bytes from Git or their deterministic checkout representation.
    if (!bytes.equals(original) && !(windows && !file.endsWith('.wasm') && bytes.equals(Buffer.from(original.toString('utf8').replace(/\r?\n/g, '\r\n')))))
      throw Error('更新文件校验失败');
    return bytes;
  }));
  const [manifest, template, script] = contents.slice(service.length).map(bytes => bytes.toString('utf8'));
  const info = JSON.parse(manifest);
  if (info.name !== name || info.version !== target || !script.includes("const version = '" + target + "';") ||
      !template.includes('<script src="./annotation.js" defer></script>')) throw Error('画布版本不匹配');
  if (!service.every((digest, index) => digest === hash(contents[index]))) return null;
  return { version: target, template, script };
}
