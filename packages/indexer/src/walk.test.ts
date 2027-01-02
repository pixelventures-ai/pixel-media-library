import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { discoverMediaFiles, takenByScan } from './walk.js';

let dir: string;
let root: string;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'walk-')));
  root = path.join(dir, 'media');
  await fs.mkdir(root);
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

async function make(...files: string[]): Promise<void> {
  for (const file of files) {
    const [name, size = '1'] = file.split('#');
    const full = path.join(root, name!);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, 'x'.repeat(Number(size)));
  }
}

/** What the scan takes. The watcher asks file by file, and has to come to the same answer. */
async function taken(ignoreDirNames: string[] = [], at = root): Promise<string[]> {
  const walk = await discoverMediaFiles([at], ignoreDirNames);
  const files = walk.files.map((f) => path.relative(root, f.filePath)).sort();
  const every = (await fs.readdir(at, { recursive: true, withFileTypes: true }))
    .filter((e) => !e.isDirectory() && realpathSync(e.parentPath) === e.parentPath) // Node follows linked folders
    .map((e) => path.join(e.parentPath, e.name));
  const byFile = takenByScan(every, [at], ignoreDirNames).map((f) => path.relative(root, f));
  assert.deepEqual(byFile.sort(), files, 'the watcher and the scan disagree');
  return files;
}

const leftOut = async (ignoreDirNames: string[] = []) =>
  Object.fromEntries((await discoverMediaFiles([root], ignoreDirNames)).notMedia);

describe('kinds of files', () => {
  it('takes every kind of photo and video, whatever the case of its ending', async () => {
    const kinds =
      'mp4 mov mkv m4v insv avi mts m2ts webm 3gp wmv mpg mpeg jpg jpeg png webp heic insp arw dng tif tiff gif bmp psd avif jp2 heif cr2 cr3 nef raf orf rw2 pef srw gpr';
    const files = kinds.split(' ').map((kind, i) => `a.${i % 2 ? kind : kind.toUpperCase()}`);
    await make(...files);
    assert.deepEqual(await taken(), files.sort());
  });

  it('counts documents, sound and program files', async () => {
    await make('a.pdf', 'b.pdf', 'song.mp3', 'tool.js', 'Makefile', '._a.jpg', '.DS_Store');
    assert.deepEqual(await taken(), []);
    assert.deepEqual(await leftOut(), {
      '.pdf': 2,
      '.mp3': 1,
      '.js': 1,
      '"Makefile"': 1,
      '._ (written by macOS)': 1,
      '".DS_Store"': 1,
    });
  });
});

describe('small previews that a camera saves', () => {
  it('are left out when the original is elsewhere on the drive, if the name has the date and time', async () => {
    const taken1 = ['Trip/day 1/VID_20260117_142834_00_045.insv', 'Trip/DJI_20260828140857_0111_D.MP4', 'Trip/DJI_0001.MP4'];
    await make(
      ...taken1,
      'Camera/LRV/LRV_20260117_142834_01_045.lrv',
      'Camera/DJI_20260828140857_0111_D.LRF',
      'Camera/DJI_0001.LRF', // Cameras use this name again and again, so it may be another recording
      'Camera/LRV/LRV_20260117_142834_01_046.lrv', // Another part, whose original is nowhere
    );
    assert.deepEqual(await taken(), [...taken1, 'Camera/DJI_0001.LRF', 'Camera/LRV/LRV_20260117_142834_01_046.lrv'].sort());
    assert.equal((await leftOut())['small preview of an original elsewhere on the drive'], 2);
  });

  it('are left out next to their original, whatever the camera calls it', async () => {
    const originals = ['DJI_0001.MP4', 'GX010123.MP4', 'GH020124.MP4', 'IMG_7.CR2', 'VID_20260117_142834_00_045.insv'];
    await make(
      ...originals,
      'DJI_0001.LRF',
      'DJI_0001.THM',
      'GL010123.LRV',
      'GX010123.THM',
      'GL020124.LRV',
      'IMG_7.THM',
      'LRV_20260117_142834_01_045.lrv',
    );
    assert.deepEqual(await taken(), originals.sort());
    assert.equal((await leftOut())['small preview next to its original'], 7);
  });

  it('are taken when the original is not there', async () => {
    await make('DJI_0001.LRF', 'GL010123.LRV', 'IMG_7.THM', 'LRV_20260117_142834_01_045.lrv');
    assert.equal((await taken()).length, 4);
  });

  it('are taken once: the small video, not the small picture of it', async () => {
    await make('GL010123.LRV', 'GX010123.THM', 'DJI_0001.LRF', 'DJI_0001.THM');
    assert.deepEqual(await taken(), ['DJI_0001.LRF', 'GL010123.LRV']);
  });

  it('do not count a photo of the same name as the original of a video', async () => {
    await make('DJI_0001.JPG', 'DJI_0001.LRF');
    assert.deepEqual(await taken(), ['DJI_0001.JPG', 'DJI_0001.LRF']);
  });

  it('may be in a folder called LRV, which is looked through like any other', async () => {
    await make('GX010123.MP4', 'DJI_0001.MP4');
    await make('LRV/GL010123.LRV', 'LRV/DJI_0001.MP4', 'LRV/GL010999.LRV', 'LRV/other.mp4');
    assert.deepEqual(await taken(), ['DJI_0001.MP4', 'GX010123.MP4', 'LRV/GL010999.LRV', 'LRV/other.mp4']);
  });
});

describe('the second lens of a 360 recording', () => {
  it('is left out next to the first, and taken alone', async () => {
    await make('VID_20260117_142834_00_045.insv', 'VID_20260117_142834_10_045.insv', 'VID_20260117_150000_10_046.insv');
    assert.deepEqual(await taken(), ['VID_20260117_142834_00_045.insv', 'VID_20260117_150000_10_046.insv']);
  });
});

describe('folders', () => {
  it('counts links and does not follow them', async () => {
    await make('a.jpg', 'deep/b.jpg');
    await fs.symlink(path.join(root, 'a.jpg'), path.join(root, 'link.jpg'));
    await fs.symlink(path.join(root, 'deep'), path.join(root, 'linked'));
    assert.deepEqual(await taken(), ['a.jpg', 'deep/b.jpg']);
    assert.deepEqual(await leftOut(), { 'link (not followed)': 2 });
  });

  it('looks into hidden folders and folders of editing programs', async () => {
    const files = ['.hidden/a.jpg', 'JianyingPro Presets/b.jpg', '.hidden/deep/er/c.mp4'];
    await make(...files);
    assert.deepEqual(await taken(), files.sort());
  });

  it('leaves out what is not data: folders of the system, the Trash, disk images, code', async () => {
    await make(
      ...['.Trashes/501', '.Trash', '.Trash-1000', '$RECYCLE.BIN', '.Spotlight-V100', '.fseventsd'].map((d) => `${d}/a.jpg`),
      ...['.DocumentRevisions-V100', '.TemporaryItems', 'System Volume Information'].map((d) => `${d}/a.jpg`),
      ...['Backup.sparsebundle/bands', '.git', 'node_modules/x'].map((d) => `${d}/a.jpg`),
      'keep.jpg',
    );
    assert.deepEqual(await taken(), ['keep.jpg']);
    assert.equal((await leftOut())['folder ".git"'], 1);
  });

  it('leaves out the folders a person lists, and counts the photos and videos in them', async () => {
    await make('a.jpg', 'Scratch/b.jpg', 'Scratch/deep/c.mp4', 'Scratch/notes.pdf', 'x/cache/d.jpg', 'x/cache/DJI_1.MP4');
    await make('x/cache/DJI_1.LRF', 'Scratch/.Trash/e.jpg');
    assert.deepEqual(await taken(['scratch', 'Cache']), ['a.jpg']);
    const { ignored } = await discoverMediaFiles([root], ['scratch', 'Cache']);
    assert.deepEqual(Object.fromEntries(ignored), {
      Scratch: { photo: 1, video: 1 },
      cache: { photo: 1, video: 1 },
    });
  });
});

describe('a Photos library', () => {
  const lib = 'Trip.photoslibrary';
  const id = (n: number) => `${n}AAAAAAA-1111-2222-3333-444444444444`;

  it('gives its originals, and the largest version of a photo whose original is not on the Mac', async () => {
    await make(
      `${lib}/originals/0/${id(0)}.heic`,
      `${lib}/originals/0/${id(0)}_3.mov`,
      `${lib}/resources/derivatives/0/${id(0)}_1_105_c.jpeg#50`,
      `${lib}/resources/derivatives/1/${id(1)}_1_105_c.jpeg#50`,
      `${lib}/resources/derivatives/1/${id(1)}_1_102_o.jpeg#90`,
      `${lib}/resources/derivatives/masters/1/${id(1)}_4_5005_c.jpeg#10`,
      `${lib}/resources/renders/0/${id(0)}_1_201_a.jpeg#70`,
      `${lib}/scopes/syndication/originals/5/${id(5)}.jpeg`,
      `${lib}/scopes/syndication/resources/derivatives/5/${id(5)}_1_105_c.jpeg`,
      `${lib}/database/search/thumb.png`,
    );
    assert.deepEqual(await taken(), [
      `${lib}/originals/0/${id(0)}.heic`,
      `${lib}/originals/0/${id(0)}_3.mov`,
      `${lib}/resources/derivatives/1/${id(1)}_1_102_o.jpeg`,
      `${lib}/scopes/syndication/originals/5/${id(5)}.jpeg`,
    ]);
    assert.equal((await leftOut())['copy made by Photos'], 6);
  });

  it('gives what others shared with the person, which is in a folder of its own', async () => {
    for (const shared of ['resources/cloudsharing', 'scopes/cloudsharing']) {
      await make(
        `${lib}/${shared}/data/170/${id(9)}/${id(0)}.JPG`,
        `${lib}/${shared}/data/170/${id(9)}/${id(1)}.medium.MP4`,
        `${lib}/${shared}/resources/derivatives/masters/0/${id(0)}_4_5005_c.jpeg`,
        `${lib}/${shared}/resources/derivatives/masters/1/${id(1)}_4_5005_c.jpeg`,
        `${lib}/${shared}/resources/derivatives/masters/2/${id(2)}_4_5005_c.jpeg`,
      );
      assert.deepEqual(await taken(), [
        `${lib}/${shared}/data/170/${id(9)}/${id(0)}.JPG`,
        `${lib}/${shared}/data/170/${id(9)}/${id(1)}.medium.MP4`,
        `${lib}/${shared}/resources/derivatives/masters/2/${id(2)}_4_5005_c.jpeg`,
      ]);
      await fs.rm(path.join(root, lib), { recursive: true });
    }
  });

  it('takes no small version when its originals cannot be opened, because they may be there', async () => {
    await make(`${lib}/originals/0/${id(0)}.heic`, `${lib}/resources/derivatives/0/${id(0)}_1_105_c.jpeg`);
    const closed = path.join(root, lib, 'originals/0');
    await fs.chmod(closed, 0);
    try {
      const walk = await discoverMediaFiles([root], []);
      assert.deepEqual(walk.files, []);
      assert.deepEqual(walk.unopened, [closed]);
    } finally {
      await fs.chmod(closed, 0o755);
    }
  });

  it('gives the originals of an older library, without its small versions', async () => {
    await make(`${lib}/Masters/2014/05/IMG_1.JPG`, `${lib}/resources/derivatives/0/IMG_1_mini.jpg`, `${lib}/Thumbnails/a.jpg`);
    assert.deepEqual(await taken(), [`${lib}/Masters/2014/05/IMG_1.JPG`]);
  });

  it('works the same when the library itself is the media folder', async () => {
    await make(`${lib}/originals/0/${id(0)}.heic`, `${lib}/resources/derivatives/0/${id(0)}_1_105_c.jpeg`);
    assert.deepEqual(await taken([], path.join(root, lib)), [`${lib}/originals/0/${id(0)}.heic`]);
  });
});

describe('a Final Cut or iMovie library', () => {
  it('gives the original media, not what the program made of it', async () => {
    await make(
      'Film.fcpbundle/Day 1/Original Media/a.mov',
      'Film.fcpbundle/Day 1/Original Media/Cards/Render Files/b.mov',
      'Film.fcpbundle/Day 1/Render Files/High Quality Media/c.mov',
      'Film.fcpbundle/Day 1/Render Files/Thumbnail Media/c.jpg',
      'Film.fcpbundle/Day 1/Transcoded Media/Proxy Media/a.mov',
      'Film.fcpbundle/Day 1/Analysis Files/d.mov',
      'Home.imovielibrary/Event/Original Media/e.mov',
      'Home.imovielibrary/Event/Render Files/f.mov',
    );
    assert.deepEqual(await taken(), [
      'Film.fcpbundle/Day 1/Original Media/Cards/Render Files/b.mov',
      'Film.fcpbundle/Day 1/Original Media/a.mov',
      'Home.imovielibrary/Event/Original Media/e.mov',
    ]);
    assert.equal((await leftOut())['copy made by Final Cut or iMovie'], 5);
  });
});
