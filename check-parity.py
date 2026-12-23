"""Build the same release proof in both repositories, then check it on each host."""
import argparse
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROOF = 'paired-release.json'


def snapshot(repo):
    root = repo/'plugins/product-image-annotation'
    version = json.loads((root/'plugin.json').read_text(encoding='utf-8'))['version']
    windows = (repo/'Connect-Codex-GitHub-Updates.cmd').is_file()
    command = './bin/node.exe' if windows else './bin/node'
    result = {}
    for file in sorted(root.rglob('*')):
        path = file.relative_to(root)
        if path.parts[0] in ('bin','node_modules') or not file.is_file():
            continue
        data = file.read_bytes()
        if file.suffix != '.wasm':
            data = data.replace(b'\r\n', b'\n')
        if path.as_posix() == 'mcp.json':
            mcp = json.loads(data)
            server = mcp['mcpServers']['product_image_annotation']
            if server['command'] != command or not (root/command).is_file():
                raise SystemExit('插件运行时与安装平台不匹配')
            server['command'] = './bin/node'
            data = json.dumps(mcp,sort_keys=True).encode()
        result[path.as_posix()] = hashlib.sha256(data).hexdigest()
    missing = {'mcp.json', 'backend.mjs', 'annotation.js', '画布预览.html', 'vector.mjs', 'skills/product-image-workbench/SKILL.md'} - result.keys()
    if missing:
        raise SystemExit('发布文件缺失 '+', '.join(sorted(missing)))
    if "const version = '"+version+"';" not in (root/'annotation.js').read_text(encoding='utf-8'):
        raise SystemExit('画布与插件版本不一致')
    return windows, {'version':version,'files':result}


def compare(current,other):
    left, right = current['files'],other['files']
    delta = sorted(k for k in left.keys() | right.keys() if left.get(k)!=right.get(k))
    if current['version'] != other['version'] or delta:
        raise SystemExit('双端功能未同步，请核对版本与文件 '+', '.join(delta))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='校验两端版本、入口及全部业务文件。')
    parser.add_argument('--pair',type=Path,help='指向另一端源码。两端一致后同时生成校验清单。')
    target = parser.parse_args().pair
    windows, current = snapshot(HERE)
    if target:
        other_windows, other = snapshot(target)
        if windows == other_windows:
            raise SystemExit('请指定另一操作系统的发布仓库')
        compare(current, other)
        for repo in (HERE,target):
            (repo/PROOF).write_text(json.dumps(current,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
    else:
        compare(current,json.loads((HERE/PROOF).read_text(encoding='utf-8')))
