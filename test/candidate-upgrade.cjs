'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');


const catalog = 'product-image-preview';
const plugin = 'product-image-annotation';
const pluginId = plugin + '@' + catalog;
const server = 'product_image_annotation';
const remote = 'https://github.com/qshanx/product-image-annotation-windows.git';
const project = path.resolve(__dirname, '..');
const currentVersion = '0.4.42';
const expected = process.env.EXPECTED_VERSION;
const sharp = require('../plugins/product-image-annotation/node_modules/sharp');

function exec(command, args, opts = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300000, ...opts });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
const codex = (...args) => exec('codex.exe', args);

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
  await fs.mkdir(profile, { recursive: true });
  process.env.CODEX_HOME = profile;
  const refs=exec('git',['ls-remote','--exit-code',remote,'refs/tags/v0.4.42','refs/heads/codex/windows-0443-1688-trade']);
  assert.ok(refs.includes("529d2d56617073718c011a879c616605ab7c2080\trefs/tags/v0.4.42"));
  assert.ok(refs.includes("1637dfff14d49377080f97c69a627383a444b3a8\trefs/heads/codex/windows-0443-1688-trade"));
  console.log('Installing the verified 0.4.42 baseline from GitHub into a temporary profile.');
  codex('plugin','marketplace','add',remote,'--ref','v0.4.42');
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

  const base = '529d2d56617073718c011a879c616605ab7c2080';
  const state = { fixture, profile, threadId, jobId, before, outputHash, base };
  await verifyRecord(state, currentVersion);
  await fs.writeFile(recordFile, JSON.stringify(state));
  console.log('Baseline 0.4.42 verified. Synthetic job, resume and PNG passed.');
}

async function verifyStartup() {
  const state = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  const { base, profile, fixture, outputHash } = state;
  process.env.CODEX_HOME = profile;
  assert.equal(base,'529d2d56617073718c011a879c616605ab7c2080');
  assert.equal(path.dirname(profile), fixture);
  assert.ok(path.resolve(fixture).toLowerCase().startsWith((path.resolve(tmpdir())+path.sep).toLowerCase()));
  const config = path.join(profile, 'config.toml');
  const text = await fs.readFile(config,'utf8');
  assert.ok(text.includes(remote));
  const branch='codex/windows-0443-1688-trade';
  const newRef='ref = "' + branch + '"';
  const oldRef='ref = "v0.4.42"';
  assert.ok(text.includes(oldRef) || text.includes(newRef),'Expected temporary test profile');
  await fs.writeFile(config,text.replace(oldRef,newRef));
  console.log('Candidate test branch '+branch+' configured only in the temporary profile.');
  const started=Date.now();
  const host = await startAppServer(fixture);
  try {
    const manifest = path.join(profile, 'plugins', 'cache', catalog, plugin, expected, 'plugin.json');
    const updateDeadline = Date.now() + 120000;
    while (!await fs.stat(manifest).then(() => true, () => false)) {
      assert.ok(Date.now() < updateDeadline, 'Automatic cache refresh did not install ' + expected);
      await sleep(1000);
    }
    assert.equal(JSON.parse(await fs.readFile(manifest, 'utf8')).version, expected);
    console.log('Candidate appeared in cache after '+Math.round((Date.now()-started)/1000)+' seconds');
    for (const name of ['trade.mjs','backend.mjs','annotation.js','画布预览.html','plugin.json']) {
      const norm = async name => (await fs.readFile(name,'utf8')).replaceAll('\r\n','\n');
      assert.equal(getSha(await norm(path.join(path.dirname(manifest),name))),getSha(await norm(path.join(project,'plugins',plugin,name))),name);
    }
  } finally {
    await host.close();
  }
  await verifyRecord(state, expected);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, from: currentVersion, to: expected,
    candidateBranch: true, migrated: false, startupUpdate: true, priorRecordIdentical: true, priorDownloadSHA256: outputHash }));
}

(process.argv[2] === 'prepare' ? prepare() : verifyStartup()).catch(error => { console.error(error); process.exitCode = 1; });
