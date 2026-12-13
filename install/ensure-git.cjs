'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } = require('node:fs');
const { join } = require('node:path');

const version = '2.56.1.2';
const url = 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-' + version + '-64-bit.zip';
const digest = 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28';
const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function works(file) {
  const result = spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  return result.status === 0 && /^git version /m.test(result.stdout);
}

function shell(script, env) {
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " + script],
    { env: { ...process.env, ...env }, windowsHide: true, timeout: 120000, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Windows could not configure MinGit for this user.');
}

function install(root, dest) {
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(root, 'setup-'));
  try {
    const zip = join(tmp, 'MinGit.zip');
    const files = join(tmp, 'files');
    console.log('Downloading Git for Windows (MinGit) for this user...');
    const download = spawnSync(join(system, 'curl.exe'), [
      '--fail', '--location', '--proto', '=https', '--connect-timeout', '20', '--max-time', '300',
      '--retry', '2', '--retry-max-time', '360', '--output', zip, url,
    ], { stdio: 'inherit', windowsHide: true, timeout: 680000 });
    if (download.status !== 0) throw new Error('MinGit download failed. Check GitHub access and run setup again.');
    if (createHash('sha256').update(readFileSync(zip)).digest('hex') !== digest) throw new Error('MinGit SHA-256 mismatch.');
    shell('Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:PIA_ZIP, $env:PIA_FILES)',
      { PIA_ZIP: zip, PIA_FILES: files });
    if (!works(join(files, 'cmd', 'git.exe'))) throw new Error('MinGit did not pass its startup check.');
    renameSync(files, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function ensureGit() {
  if (works('git.exe')) return;
  const root = join(process.env.LOCALAPPDATA, 'ProductImageAnnotation', 'tools');
  const dest = join(root, 'MinGit-' + version);
  const bin = join(dest, 'cmd');
  if (bin.includes(';')) throw new Error('Cannot register a Git path containing a semicolon.');
  if (!existsSync(dest)) install(root, dest);
  if (!works(join(bin, 'git.exe'))) throw new Error('The local MinGit installation is incomplete.');
  // Preserve unexpanded entries, their order and the registry type. Notify Explorer for future launches.
  shell(String.raw`
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  $old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if (($old -split ';') -notcontains $env:PIA_BIN) {
    $kind = if ($old) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $sep = if ($old -and !$old.EndsWith(';')) { ';' } else { '' }
    $key.SetValue('Path', ($old + $sep + $env:PIA_BIN), $kind)
  }
} finally { $key.Dispose() }
Add-Type -Namespace ProductImage -Name EnvironmentChange -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr wnd, uint msg, System.IntPtr wParam, string value, uint flags, uint timeout, out System.IntPtr result);
'@
$result = [IntPtr]::Zero
[void][ProductImage.EnvironmentChange]::SendMessageTimeout([IntPtr]65535, 26, [IntPtr]::Zero, 'Environment', 2, 2000, [ref]$result)
`, { PIA_BIN: bin });
  process.env.PATH = bin + ';' + process.env.PATH;
  if (!works('git.exe')) throw new Error('MinGit was installed but could not start from PATH.');
  console.log('MinGit ready for this Windows user.');
}

module.exports = { ensureGit };
