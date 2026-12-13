'use strict';

const { cpSync, mkdtempSync, existsSync, readFileSync, readdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { basename, join } = require('node:path');

const marketplace = 'product-image-preview';
const pluginName = 'product-image-annotation';
const pluginId = pluginName + '@' + marketplace;
const publishedSource = 'https://github.com/qshanx/product-image-annotation-windows.git';
const branch = 'main';

function run(program, args, { capture = false, timeout = 120000 } = {}) {
  const result = spawnSync(program, args, {
    encoding: 'utf8', timeout, windowsHide: true,
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Command failed: ' + basename(program) + ' ' + args.slice(0, 3).join(' '));
  return result.stdout;
}

function findCodex() {
  const candidates = ['codex.exe'];
  const local = process.env.LOCALAPPDATA;
  if (local) {
    const runtime = join(local, 'OpenAI', 'Codex', 'bin');
    if (existsSync(runtime)) {
      const releases = readdirSync(runtime, { withFileTypes: true });
      for (const release of releases) {
        if (release.isDirectory()) candidates.push(join(runtime, release.name, 'codex.exe'));
      }
      candidates.push(join(runtime, 'codex.exe'));
    }
    candidates.push(join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
  }
  const isCodex = file => {
    const result = spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
    return result.status === 0 && /^codex-cli\s/m.test(result.stdout ?? '');
  };
  const installed = candidates.find(isCodex);
  if (installed) return installed;

  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const store = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object { Join-Path $_.InstallLocation 'app\\resources\\codex.exe' }",
  ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (store.status === 0) return store.stdout.trim().split(/\r?\n/).filter(Boolean).find(isCodex);
}

function sameGitSource(left, right) {
  const normalize = url => url.replace(/\/$/, '').replace(/\.git$/, '').toLowerCase();
  return normalize(left) === normalize(right);
}

function verifyOldSource(oldRoot) {
  const catalog = join(oldRoot, '.agents', 'plugins', 'marketplace.json');
  if (existsSync(catalog)) {
    const { name, plugins } = JSON.parse(readFileSync(catalog, 'utf8'));
    if (name === marketplace && plugins?.length === 1 && plugins[0].name === pluginName) return catalog;
  }
  throw new Error('Cannot verify the existing local marketplace. Keep or restore the old extracted folder, then retry.');
}

function verifyInstall(codex, type) {
  const { installed } = JSON.parse(run(codex, ['plugin', 'list', '--marketplace', marketplace, '--json'], { capture: true }));
  const plugin = installed.find(item => item.name === pluginName);
  if (!plugin?.enabled || !plugin.version || plugin.marketplaceSource?.sourceType !== type) {
    throw new Error('Plugin is missing, disabled or registered to an unexpected source. Check Codex Plugins.');
  }
  console.log('Installed product-image-annotation v' + plugin.version + ' (' + type + '), enabled.');
}

function migrate(codex, source = publishedSource, localOnly = false) {
  const { marketplaces } = JSON.parse(run(codex, ['plugin', 'marketplace', 'list', '--json'], { capture: true }));
  const old = marketplaces.find(entry => entry.name === marketplace)?.marketplaceSource;
  if (old?.sourceType === 'git' && !sameGitSource(old.source, source)) {
    throw new Error('An unrelated Git marketplace already uses this name.');
  }
  if (old && old.sourceType !== 'git' && old.sourceType !== 'local') {
    throw new Error('An unsupported marketplace already uses this name.');
  }
  if (old?.sourceType === 'local') verifyOldSource(old.source);
  if (localOnly && old?.sourceType === 'git') {
    throw new Error('Git updates are already configured. Install Git for Windows and retry. Your existing plugin was kept.');
  }
  if (localOnly) {
    const root = join(__dirname, '..');
    verifyOldSource(root);
    source = mkdtempSync(join(process.env.LOCALAPPDATA, 'ProductImageAnnotation-'));
    for (const name of ['.agents', 'plugins']) cpSync(join(root, name), join(source, name), { recursive: true });
    const node = join(source, 'plugins', pluginName, 'bin', 'node.exe');
    if (!existsSync(node)) cpSync(join(root, 'bin', 'node.exe'), node);
  } else {
    require('./ensure-git.cjs').ensureGit();
    process.env.GIT_TERMINAL_PROMPT = '0';
    run('git', ['ls-remote', '--exit-code', source, 'refs/heads/' + branch], { capture: true });
  }
  if (old?.sourceType === 'git') {
    run(codex, ['plugin', 'marketplace', 'upgrade', marketplace]);
    run(codex, ['plugin', 'add', pluginId]);
    verifyInstall(codex, 'git');
    return;
  }
  if (old) run(codex, ['plugin', 'marketplace', 'remove', marketplace]);
  let added = false;
  try {
    run(codex, ['plugin', 'marketplace', 'add', source, ...(localOnly ? [] : ['--ref', branch])]);
    added = true;
    run(codex, ['plugin', 'add', pluginId]);
    verifyInstall(codex, localOnly ? 'local' : 'git');
  } catch (error) {
    if (old) {
      try {
        if (added) run(codex, ['plugin', 'marketplace', 'remove', marketplace]);
        run(codex, ['plugin', 'marketplace', 'add', old.source]);
        run(codex, ['plugin', 'add', pluginId]);
        console.error('Restored the previous local marketplace.');
      } catch (restoreError) {
        console.error('Could not restore previous marketplace: ' + restoreError.message);
      }
    }
    throw error;
  }
}

if (require.main === module) {
  try {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 is required.');
    const codex = findCodex();
    if (!codex) throw new Error('Codex CLI was not found. Open the Windows Codex app once, then retry.');
    const localOnly = process.argv.includes('--local');
    migrate(codex, publishedSource, localOnly);
    console.log(localOnly
      ? 'Local install complete. Exit and reopen Codex. Run setup without --local for automatic updates.'
      : 'GitHub update source connected. Exit and reopen Codex. Existing edits use the same plugin ID.');
  } catch (error) {
    console.error(error.message);
    console.error('Automatic updates were not confirmed. Check GitHub access and run setup again.');
    process.exitCode = 1;
  }
}
module.exports = { migrate };
