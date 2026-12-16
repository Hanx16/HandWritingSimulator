"""Check the portable archive before publishing it, without running the app."""
from pathlib import Path
import hashlib
import json
import sys
import zipfile

root = Path(__file__).resolve().parents[1]
profiles = 'resources/models/profiles/'
expected = {
    'AI_PROMPT.md': 'AI_PROMPT.md',
    'PLOT_PROMPT.md': 'docs/PLOT_PROMPT.md',
    '使用指南.md': 'docs/USER_GUIDE.md',
    'LICENSE.txt': 'LICENSE',
    profiles+'builtin_kaiti.json': 'models/release_profiles/builtin_kaiti.json',
    'resources/assets/paper_ruled.png': 'assets/paper_ruled.png',
    'resources/icon.ico': 'desktop/icon.ico',
    'resources/experiments/priors/makemeahanzi/graphics.txt': 'experiments/priors/makemeahanzi/graphics.txt',
}

def check(archive):
    version = json.loads((root/'desktop/package.json').read_text(encoding='utf-8'))['version']
    if archive.name != f'HandWritingSimulator-{version}-win.zip':
        raise ValueError('Unexpected archive name')
    with zipfile.ZipFile(archive) as z:
        for name in ['HandWritingSimulator.exe','resources/UpdateWorker.exe','resources/app.asar','resources/engine/render_v2/render_v2.exe',
                     'resources/experiments/priors/makemeahanzi/APL/english/ARPHICPL.TXT']:
            if not z.getinfo(name).file_size:
                raise ValueError(name)
        managed = json.loads(z.read('program-files.json'))
        if sorted(managed) != sorted(i.filename for i in z.infolist() if not i.is_dir()):
            raise ValueError('Incomplete program file inventory')
        for name,source in expected.items():
            if z.read(name) != (root/source).read_bytes():
                raise ValueError(name)
        for info in z.infolist():
            if info.is_dir() or info.filename in expected:
                continue
            name = info.filename.lower()
            if (name.startswith('resources/models/') or
                set(name.split('/')) & {'userdata','jobs','capture_data','output','data','work','testsets'} or
                name.endswith(('.png','.jpg','.jpeg','.webp','.svg','.pdf','.jsonl','.sqlite','.db','.ttf',
                               '.otf','.woff','.pt','.pth','.npz','.npy','.safetensors','.log'))):
                raise ValueError('Unexpected data in archive: '+name)
    with archive.open('rb') as f:
        print(hashlib.file_digest(f,'sha256').hexdigest()+'  '+archive.name)

if __name__ == '__main__':
    check(Path(sys.argv[1]))
