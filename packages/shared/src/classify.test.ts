import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyAspectRatio,
  classifyPath,
  getInsta360PrimarySiblingName,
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

  it('shouldIgnoreDir respects extraIgnoreDirNames without hardcoding studio folders', () => {
    assert.equal(shouldIgnoreDir('.Spotlight-V100'), true);
    assert.equal(shouldIgnoreDir('Backup.sparsebundle'), true);
    assert.equal(shouldIgnoreDir('CustomScratch'), false);
    assert.equal(shouldIgnoreDir('CustomScratch', ['CustomScratch']), true);
  });

  it('shouldIgnoreFile skips sidecars and accepts supported media', () => {
    assert.equal(shouldIgnoreFile('._IMG_001.JPG'), true);
    assert.equal(shouldIgnoreFile('VID_001.lrv'), true);
    assert.equal(shouldIgnoreFile('VID_001.insv'), false);
    assert.equal(shouldIgnoreFile('DSC001.ARW'), false);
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
