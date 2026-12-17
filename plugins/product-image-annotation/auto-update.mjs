// Codex owns the marketplace and installation. Never load downloaded code into a running edit.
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

async function refresh(version) {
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
  if (status === 'checking' || (!manual && Date.now() < nextCheck)) return;
  if (path.relative(path.join(cache, version), folder) !== '') return;
  status = 'checking';
  connected = false;
  void refresh(version).then(value => { status = value; }, () => {
    status = connected ? 'offline' : 'unavailable';
  }).finally(() => {
    nextCheck = Date.now() + (status === 'current' || status === 'pending' ? 60 : 5) * 60000;
  });
}

export function updateStatus() { return status; }
