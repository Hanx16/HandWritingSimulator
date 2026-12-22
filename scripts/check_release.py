"""Check the portable archive before publishing it, without running the app."""
from pathlib import Path
import hashlib
from itertools import zip_longest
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
    'resources/experiments/priors/makemeahanzi/COPYING': 'experiments/priors/makemeahanzi/COPYING',
    'resources/experiments/priors/makemeahanzi/APL/english/ARPHICPL.TXT': 'experiments/priors/makemeahanzi/APL/english/ARPHICPL.TXT',
}

def check_prior(z):
    path = 'experiments/priors/makemeahanzi/graphics.txt'
    with (root/path).open('rb') as source, z.open('resources/'+path) as packed:
        for i, (original, compact) in enumerate(zip_longest(source, packed)):
            if not original or not compact:
                raise ValueError('Prior length mismatch')
            item, actual = json.loads(original), json.loads(compact)
            if i == 0 and 'Arphic Public License' not in actual.pop('_notice', ''):
                raise ValueError('Missing prior modification notice')
            if actual != {k: item[k] for k in ('character', 'medians')}:
                raise ValueError(f'Prior mismatch on line {i+1}')

def check(archive):
    version = json.loads((root/'desktop/package.json').read_text(encoding='utf-8'))['version']
    if archive.name != f'HandWritingSimulator-{version}-win.zip':
        raise ValueError('Unexpected archive name')
    with zipfile.ZipFile(archive) as z:
        check_prior(z)
        if z.testzip() or any(
            name in z.namelist()
            for name in ('chrome_100_percent.pak','icudtl.dat','node.exe','libEGL.dll','resources/engine/render_v2/hws_inference.dll')
        ) or any('/_internal/' in n or n.lower().endswith(('python312.dll','python3.dll')) for n in z.namelist()):
            raise ValueError('Corrupt archive or obsolete runtime')
        for file in ('train_pipeline.py','split_a_cvae.py','split_b_unseen.py'):
            if z.read('resources/training/'+file) != (root/'experiments'/file).read_bytes():
                raise ValueError(file)
        for name in ['HandWritingSimulator.exe','resources/UpdateWorker.exe','resources/app.asar','resources/engine/render_v2/render_v2.exe',
                     'resources/engine/render_v2/THIRD_PARTY.txt',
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
    archive = Path(sys.argv[1])
    if sys.argv[2:3] == ['--pack']:
        folder = Path(sys.argv[3])
        with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
            for file in folder.rglob('*'):
                if file.is_file():
                    z.write(file, file.relative_to(folder).as_posix())
    check(archive)
