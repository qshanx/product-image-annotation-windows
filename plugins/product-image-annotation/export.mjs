import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

function suggestedName(name) {
  const base = name.replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '-')
    .replace(/^[.\s-]+|[.\s]+$/g, '');
  const stem = Array.from(base).slice(0, 50).join('') || '商品图';
  return (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(stem) ? '_' : '') + stem + '-修改图.png';
}

// All scripts are constant. Paths are data, never interpolated as commands.
async function ps(script, file = '') {
  const exe = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = `$ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    ` + script;
  const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-STA', '-Command', command], {
    windowsHide: true, env: { ...process.env, PRODUCT_EXPORT_NAME: file }, timeout: 165000,
  });
  return stdout.trimEnd();
}

async function downloads() {
  if (!windows) return path.join(homedir(), 'Downloads');
  return await ps(String.raw`
    $folders = Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction SilentlyContinue
    if ($folders) { $folders.GetValue('{374DE290-123F-4565-9164-39C4925E467B}') }
  `) || path.join(homedir(), 'Downloads');
}

async function choose(name) {
  if (windows) return ps(`
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.SaveFileDialog
    $dialog.Filter = 'PNG (*.png)|*.png'
    $dialog.DefaultExt = 'png'
    $dialog.FileName = $env:PRODUCT_EXPORT_NAME
    $dialog.OverwritePrompt = $false
    try {
      switch ($dialog.ShowDialog()) {
        OK { $dialog.FileName }
        Cancel { 'CANCEL' }
        default { throw 'No selection' }
      }
    } finally { $dialog.Dispose() }
  `, name);
  const { stdout } = await run('/usr/bin/osascript', ['-e', `
    on run argv
      try
        set targetFile to choose file name with prompt "另存终稿" default name (item 1 of argv)
        return POSIX path of targetFile
      on error number -128
        return "CANCEL"
      end try
    end run`, name], { timeout: 165000 });
  return stdout.trimEnd();
}

async function launch(file, reveal) {
  if (!windows) return run('/usr/bin/open', reveal ? ['-R', file] : [file], { timeout: 10000 });
  return ps(reveal ? String.raw`
    Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList ('/select,"' + $env:PRODUCT_EXPORT_NAME + '"')
  ` : 'Start-Process -FilePath $env:PRODUCT_EXPORT_NAME', file);
}

function validPath(file) {
  return typeof file === 'string' && path.isAbsolute(file) && !/[\p{Cc}]/u.test(file) &&
    (!windows || /^[a-z]:\\[^:*?"<>|]+$/i.test(file));
}

async function readRegular(file, size) {
  const info = await lstat(file);
  if (!info.isFile() || info.size !== size) throw new Error('文件不完整或指向其他文件。');
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return await fd.readFile();
  } finally { await fd.close(); }
}

async function lastCopy(receipt, bytes) {
  try {
    const info = await lstat(receipt);
    if (!info.isFile() || info.size > 32768) return;
    const file = await readFile(receipt, 'utf8');
    if (validPath(file) && /\.png$/i.test(file) && await realpath(file) === file &&
        (await readRegular(file, bytes.length)).equals(bytes)) return file;
  } catch { /* The user may have moved or deleted their copy. */ }
}

// A save receipt binds a native open/reveal request to the exact file we wrote.
const vectors = new Map();
const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
export async function openVector(thread, token, action) {
  const saved = vectors.get(token);
  if (!thread || thread !== saved?.thread || saved.expires < Date.now() || !['open','reveal'].includes(action))
    throw Error('保存凭据已失效，请重新保存。');
  const {file,size,digest} = saved;
  const bytes = await readRegular(file, size).catch(() => null);
  if (!bytes || fingerprint(bytes) !== digest || await realpath(file) !== file)
    throw Error('刚保存的文件已移动或更改，请核对路径或重新保存。');
  try { await launch(file, action === 'reveal'); }
  catch { throw Error('系统无法打开，请复制路径后手动查找。'); }
}

export async function exportVector(name, bytes, format, thread) {
  if (!['svg','pdf','eps'].includes(format)) throw Error('不支持该矢量格式。');
  const file = suggestedName(name).replace(/-修改图\.png$/, '-矢量.' + format);
  const saved = await save(path.join(await downloads(), file), bytes, true, '.' + format);
  const token = randomUUID();
  if (vectors.size >= 64) vectors.delete(vectors.keys().next().value);
  vectors.set(token, {thread, file:saved, size:bytes.length, digest:fingerprint(bytes), expires:Date.now()+3600000});
  return {path:saved, token};
}

async function save(file, bytes, numberDuplicates, extension = '.png') {
  const folder = path.dirname(file);
  if (numberDuplicates && folder === path.join(homedir(), 'Downloads')) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  if (!(await lstat(folder)).isDirectory()) throw new Error('请另选一个实际文件夹保存。');
  const dir = await realpath(folder);
  const base = path.basename(file).replace(/\.(png|svg|pdf|eps)$/i, '');
  for (let i = 0; i < (numberDuplicates ? 1000 : 1); i++) {
    const target = path.join(dir, base + (i ? ' (' + i + ')' : '') + extension);
    const fd = await open(target, 'wx', 0o600).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!fd) continue;
    try {
      await fd.writeFile(bytes);
      await fd.sync();
      if (!(await readRegular(target, bytes.length)).equals(bytes)) throw new Error('终稿核对失败，请换个位置重试。');
      return target;
    } catch (error) {
      const original = await fd.stat();
      const current = await lstat(target).catch(() => undefined);
      if (current?.ino === original.ino && current.dev === original.dev) await unlink(target).catch(() => {});
      throw error;
    } finally { await fd.close(); }
  }
  throw new Error('同名文件已存在，请换个文件名。原文件未覆盖。');
}

export async function exportFinal(job, action) {
  if (!job.result) throw new Error('终稿还未生成。');
  const receipt = path.join(job.dir, 'last-export.txt');
  const source = path.join(job.dir, '修改终稿.png');
  if (!(await lstat(job.dir)).isDirectory()) throw new Error('原单目录异常，请重新打开这单。');
  const bytes = await readRegular(source, job.result.size).catch(() => undefined);
  if (!bytes?.subarray(0, png.length).equals(png) || !bytes.subarray(-pngEnd.length).equals(pngEnd)) throw new Error('未能读取原单的完整 PNG 终稿，请检查文件或访问权限。');
  if (action === 'source') return { status: 'source', path: source };
  if (action === 'open' || action === 'reveal') {
    const file = await lastCopy(receipt, bytes) || source;
    try { await launch(file, action === 'reveal'); }
    catch { throw new Error('系统未能打开，请复制文件路径后手动打开。'); }
    return { status: action === 'open' ? 'opened' : 'revealed', path: file };
  }
  if (action !== 'save' && action !== 'saveAs') throw new Error('未知的终稿操作。');
  const name = suggestedName(job.name);
  let file;
  try { file = action === 'save' ? path.join(await downloads(), name) : await choose(name); }
  catch { throw new Error('无法确认保存位置，请重试或打开原单终稿。'); }
  if (file === 'CANCEL') return { status: 'cancelled', path: '' };
  if (!validPath(file)) throw new Error('未取得有效的本机保存位置，请重新选择。');
  let saved;
  try { saved = await save(file, bytes, action === 'save'); }
  catch (error) {
    if (!error.code) throw error;
    if (error.code === 'ENOSPC') throw new Error('磁盘空间不足，请清理后重试或保存到其他位置。');
    throw new Error('保存失败，请检查文件名、文件夹与写入权限，或选择其他位置另存。');
  }
  const tmp = receipt + '.' + randomUUID();
  try {
    await writeFile(tmp, saved, { flag: 'wx', mode: 0o600 });
    await rename(tmp, receipt);
  } catch { await unlink(tmp).catch(() => {}); }
  return { status: 'saved', path: saved };
}


export async function exportSet(members, labels) {
  const base = await downloads();
  if (!path.isAbsolute(base)) throw Error('无法确认下载文件夹。');
  if (base === path.join(homedir(),'Downloads')) await mkdir(base,{recursive:true});
  const name = suggestedName(members[0].name).replace(/-修改图\.png$/, '-套图');
  let folder;
  for (let i=0;i<500;i++) {
    const target=path.join(base,name+(i?' ('+i+')':''));
    try { await mkdir(target,{mode:0o700});folder=target;break; }
    catch(e) { if(e.code!=='EEXIST')throw e; }
  }
  if (!folder) throw Error('同名套图太多，请整理下载文件夹。');
  const copied=[];
  try {
    for (const [i,member] of members.entries()) {
      const source=await exportFinal(member,'source');
      const file=path.join(folder,String(i+1).padStart(2,'0')+'-'+labels[i]+'.png');
      const bytes=await readRegular(source.path,member.result.size);
      await save(file,bytes,false);
      copied.push(file);
    }
    return {status:'saved',folder:path.basename(folder),count:copied.length,path:folder};
  } catch {
    for(const file of copied)await unlink(file).catch(()=>{});
    await rmdir(folder).catch(()=>{});
    throw Error('套图未完整保存。原单保留，请检查磁盘空间与下载权限。');
  }
}
