'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { migrate } = require('../install/migrate.cjs');

const catalog = 'product-image-preview';
const plugin = 'product-image-annotation';
const pluginId = plugin + '@' + catalog;
const server = 'product_image_annotation';
const remote = 'https://github.com/qshanx/product-image-annotation-windows.git';
const project = path.resolve(__dirname, '..');
const currentVersion = require('../plugins/product-image-annotation/plugin.json').version;
const expected = process.env.EXPECTED_VERSION;
const sharp = require('../plugins/product-image-annotation/node_modules/sharp');

function exec(command, args, opts = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120000, ...opts });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
const codex = (...args) => exec('codex.exe', args);
const revision = () => exec('git', ['ls-remote', '--exit-code', remote, 'refs/heads/main']).split(/\s/)[0];
const getSha = bytes => createHash('sha256').update(bytes).digest('hex');

async function startAppServer(cwd) {
  const child = spawn('codex.exe', ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const diagnostics = [];
  const pending = new Map();
  const closed = new Promise(resolve => child.once('close', resolve));
  let id = 0;
  child.stderr.on('data', chunk => diagnostics.push(chunk.toString()));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const event = JSON.parse(line);
    const entry = pending.get(event.id);
    if (!entry) return;
    pending.delete(event.id);
    clearTimeout(entry.timer);
    if (event.error) entry.reject(new Error(event.error.message));
    else entry.resolve(event.result);
  });
  function rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const nextId = ++id;
      const timer = setTimeout(() => {
        pending.delete(nextId);
        reject(new Error(method + ' timed out. ' + diagnostics.slice(-2).join('')));
      }, 45000);
      pending.set(nextId, { timer, resolve, reject });
      child.stdin.write(JSON.stringify({ id: nextId, method, params }) + '\n');
    });
  }
  async function close() {
    child.stdin.end();
    await Promise.race([closed, sleep(3500)]);
    if (child.exitCode === null) child.kill();
    await closed;
    lines.close();
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'windows-plugin-upgrade-test', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    return { rpc, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function tool(host, threadId, name, args = {}) {
  const result = await host.rpc('mcpServer/tool/call', { threadId, server, tool: name, arguments: args });
  assert.ok(!result.isError, result.content[0]?.text);
  return result;
}

async function checkVersion(host, threadId, version) {
  const status = (await host.rpc('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' })).data;
  assert.equal(status.find(entry => entry.name === server)?.serverInfo?.version, version);
}

const recordFile = path.join(process.env.RUNNER_TEMP || tmpdir(), 'annotation-windows-upgrade.json');

async function verifyRecord({ fixture, threadId, jobId, before, outputHash }, version) {
  const host = await startAppServer(fixture);
  try {
    await host.rpc('thread/resume', { threadId });
    await checkVersion(host, threadId, version);
    const after = (await tool(host, threadId, 'get_product_image_edit', { id: jobId })).structuredContent;
    assert.deepEqual(after, before);
    const download = (await tool(host, threadId, 'get_product_image_edit_asset', { id: jobId, asset: 'result', mode: 'download' })).content[0].resource;
    assert.equal(getSha(Buffer.from(download.blob, 'base64')), outputHash);
  } finally {
    await host.close();
  }
}

async function prepare() {
  assert.equal(process.platform, 'win32');
  assert.ok(expected && expected !== currentVersion, 'Dispatch at the old version before publishing the expected update.');
  const fixture = await fs.mkdtemp(path.join(tmpdir(), 'codex-plugin-windows-'));
  const profile = path.join(fixture, 'codex-profile');
  const oldSource = path.join(fixture, 'old-local-package');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(oldSource);
  process.env.CODEX_HOME = profile;
  for (const name of ['.agents', 'plugins']) {
    await fs.cp(path.join(project, name), path.join(oldSource, name), { recursive: true });
  }
  codex('plugin', 'marketplace', 'add', oldSource);
  codex('plugin', 'add', pluginId);
  const threadNote = '保留历史记录的测试批注';
  const jobId = randomUUID();
  let host = await startAppServer(fixture);
  let threadId;
  let before;
  let outputHash;
  try {
    threadId = (await host.rpc('thread/start', { cwd: fixture, ephemeral: false })).thread.id;
    await host.rpc('thread/inject_items', {
      threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: threadNote }] }],
    });
    await checkVersion(host, threadId, currentVersion);
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#1544bf' } }).png().toBuffer();
    await tool(host, threadId, 'prepare_product_image_edit', {
      id: jobId, source: png.toString('base64'), name: '本地记录验收.png', instruction: threadNote,
      annotations: JSON.stringify([{ tool: 'rectangle', points: [[0, 0], [1, 1]], text: '' }]),
    });
    await tool(host, threadId, 'set_product_image_edit_status', { id: jobId, status: 'submitted' });
    const inputs = (await tool(host, threadId, 'read_product_image_edit', { id: jobId })).structuredContent;
    const candidatePath = path.join(path.dirname(inputs.files['source.png']), 'candidate.png');
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#36a36f' } }).png().toFile(candidatePath);
    const { output } = (await tool(host, threadId, 'finish_product_image_edit', { id: jobId, candidatePath })).structuredContent;
    outputHash = getSha(await fs.readFile(output));
    before = (await tool(host, threadId, 'get_product_image_edit', { id: jobId })).structuredContent;
    assert.equal(before.status, 'complete');
  } finally {
    await host.close();
  }

  exec(process.execPath, [path.join(project, 'install', 'migrate.cjs')], { stdio: ['ignore','pipe','inherit'] });
  const bin = path.join(process.env.LOCALAPPDATA, 'ProductImageAnnotation', 'tools', 'MinGit-2.56.1.2', 'cmd');
  process.env.PATH += ';' + bin;
  const base = revision();
  assert.equal(base, '7970b94a599f2778482291a9d85a7e9115ed8363');
  console.log('Installer automatically provided MinGit, registered the GitHub source and enabled the plugin.');
  const state = { fixture, profile, threadId, jobId, before, outputHash, base };
  await verifyRecord(state, currentVersion);
  await fs.writeFile(recordFile, JSON.stringify(state));
  console.log('Local migration passed with unchanged prior record and PNG.');
}

async function verifyStartup() {
  const state = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  const { base, profile, fixture, outputHash } = state;
  process.env.CODEX_HOME = profile;
  const deadline = Date.now() + 8 * 60 * 1000;
  while (revision() === base) {
    assert.ok(Date.now() < deadline, 'No GitHub update arrived.');
    await sleep(5000);
  }
  const host = await startAppServer(fixture);
  try {
    const manifest = path.join(profile, 'plugins', 'cache', catalog, plugin, expected, 'plugin.json');
    const updateDeadline = Date.now() + 120000;
    while (!await fs.stat(manifest).then(() => true, () => false)) {
      assert.ok(Date.now() < updateDeadline, 'Automatic cache refresh did not install ' + expected);
      await sleep(1000);
    }
    assert.equal(JSON.parse(await fs.readFile(manifest, 'utf8')).version, expected);
  } finally {
    await host.close();
  }
  await verifyRecord(state, expected);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, from: currentVersion, to: expected,
    migrated: true, startupUpdate: true, priorRecordIdentical: true, priorDownloadSHA256: outputHash }));
}

(process.argv[2] === 'prepare' ? prepare() : verifyStartup()).catch(error => { console.error(error); process.exitCode = 1; });
