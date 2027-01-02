import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyAspectRatio,
  classifyPath,
  getInsta360PrimarySiblingName,
  getMediaType,
  isRawPhoto,
  previewOriginalStems,
  shouldIgnoreDir,
  shouldIgnoreFile,
} from './classify.js';

describe('classifyPath & ignore rules', () => {
  it('defaults to tagging only personal segment as personal (no studio hardcoding)', () => {
    const personal = classifyPath('/Volumes/Drive', '/Volumes/Drive/Personal/Trip/clip.mp4');
    assert.equal(personal.collection, 'personal');
    assert.equal(personal.projectFolder, 'Personal');

    const other = classifyPath('/Volumes/Drive', '/Volumes/Drive/ClientProjects/Trip/clip.mp4');
    assert.equal(other.collection, 'business');
    assert.equal(other.projectFolder, 'ClientProjects');
  });

  it('applies custom personalPathSegments and unwrapRules when provided', () => {
    const opts = {
      personalPathSegments: ['personal', 'private'],
      unwrapRules: [{ prefixSegments: ['Archive', 'Media'] }],
    };

    const priv = classifyPath('/Volumes/Drive', '/Volumes/Drive/Archive/private/Ski/clip.mp4', opts);
    assert.equal(priv.collection, 'personal');

    const unwrapped = classifyPath(
      '/Volumes/Drive',
      '/Volumes/Drive/Archive/Media/Coastal Shoot/Day 2/clip.mp4',
      opts,
    );
    assert.equal(unwrapped.collection, 'business');
    assert.equal(unwrapped.projectFolder, 'Coastal Shoot');
    assert.equal(unwrapped.subFolder, 'Archive/Media/Day 2');

    const unwrappedRoot = classifyPath(
      '/Volumes/Drive',
      '/Volumes/Drive/Archive/Media/Coastal Shoot/clip.mp4',
      opts,
    );
    assert.equal(unwrappedRoot.projectFolder, 'Coastal Shoot');
    assert.equal(unwrappedRoot.subFolder, 'Archive/Media');
  });

  it('shouldIgnoreDir leaves out only folders without data, and the ones a person lists', () => {
    for (const name of ['.Spotlight-V100', '.Trashes', '.git', 'node_modules', 'Backup.sparsebundle', '']) {
      assert.equal(shouldIgnoreDir(name), true, name);
    }
    for (const name of ['CustomScratch', '.hidden', 'LRV', 'JianyingPro Presets', 'Trip.photoslibrary', 'Film.fcpbundle']) {
      assert.equal(shouldIgnoreDir(name), false, name);
    }
    assert.equal(shouldIgnoreDir('CustomScratch', ['customscratch']), true);
  });

  it('shouldIgnoreFile leaves out what is not a photo or video', () => {
    for (const name of ['._IMG_001.JPG', '.DS_Store', 'notes.pdf', 'song.mp3', '']) assert.equal(shouldIgnoreFile(name), true, name);
    for (const name of ['VID_001.insv', 'DSC001.ARW', 'GL010001.LRV']) assert.equal(shouldIgnoreFile(name), false, name);
  });

  it('getMediaType knows every photo and video, and the small previews of cameras', () => {
    assert.equal(getMediaType('a.AVI'), 'video');
    assert.equal(getMediaType('a.lrv'), 'video');
    assert.equal(getMediaType('a.THM'), 'photo');
    assert.equal(getMediaType('a.gif'), 'photo');
    assert.equal(getMediaType('a.pdf'), null);
    assert.equal(isRawPhoto('a.NEF'), true);
    assert.equal(isRawPhoto('a.tif'), false);
  });

  it('previewOriginalStems gives the names a camera uses for the original', () => {
    assert.deepEqual(previewOriginalStems('DJI_0001.LRF'), ['dji_0001']);
    assert.deepEqual(previewOriginalStems('GL010123.LRV'), ['gl010123', 'gx010123', 'gh010123']);
    assert.deepEqual(previewOriginalStems('LRV_20260117_142834_01_045.lrv'), [
      'lrv_20260117_142834_01_045',
      'vid_20260117_142834_00_045',
      'vid_20260117_142834_10_045',
    ]);
  });

  it('getInsta360PrimarySiblingName pairs _10_ with _00_', () => {
    assert.equal(
      getInsta360PrimarySiblingName('VID_20260117_142834_10_045.insv'),
      'VID_20260117_142834_00_045.insv',
    );
    assert.equal(getInsta360PrimarySiblingName('VID_20260117_142834_00_045.insv'), null);
  });

  it('classifyAspectRatio identifies 16:9, 9:16, and 360', () => {
    assert.equal(classifyAspectRatio(3840, 2160, false), '16:9');
    assert.equal(classifyAspectRatio(1080, 1920, false), '9:16');
    assert.equal(classifyAspectRatio(5760, 2880, true), '360');
  });
});
