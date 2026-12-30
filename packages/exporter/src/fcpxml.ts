import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface FcpxmlClipRef {
  id: string;
  name: string;
  localPath: string;
  sourceDurationSec: number;
  trimStartSec: number;
  trimEndSec: number;
  hasAudio: boolean;
  width: number;
  height: number;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toRational(seconds: number, fps = 30): string {
  const frames = Math.max(1, Math.round(seconds * fps));
  return `${frames * 100}/${fps * 100}s`;
}

/**
 * Generates Final Cut Pro XML 1.10 (.fcpxml) referencing untouched original
 * master files via file:// URLs.
 */
export function buildFcpxml(opts: {
  title: string;
  width: number;
  height: number;
  fps?: number;
  clips: FcpxmlClipRef[];
}): string {
  const fps = opts.fps ?? 30;
  const formatId = 'r1';

  const uniqueAssets = new Map<string, { assetRefId: string; clip: FcpxmlClipRef }>();
  let nextRef = 2;
  for (const clip of opts.clips) {
    if (!uniqueAssets.has(clip.localPath)) {
      uniqueAssets.set(clip.localPath, { assetRefId: `r${nextRef++}`, clip });
    }
  }

  const assetEntries = [...uniqueAssets.values()]
    .map(({ assetRefId, clip }) => {
      const srcUrl = pathToFileURL(clip.localPath).href;
      const baseName = path.basename(clip.localPath);
      const totalDur = Math.max(clip.sourceDurationSec || clip.trimEndSec, clip.trimEndSec, 1);
      return `    <asset id="${assetRefId}" name="${escapeXml(baseName)}" src="${escapeXml(srcUrl)}" start="0s" duration="${toRational(totalDur, fps)}" hasVideo="1" hasAudio="${clip.hasAudio ? '1' : '0'}" format="${formatId}">
      <media-rep kind="original-media" src="${escapeXml(srcUrl)}"/>
    </asset>`;
    })
    .join('\n');

  let timelineOffset = 0;
  const spineEntries = opts.clips
    .map((clip) => {
      const entry = uniqueAssets.get(clip.localPath)!;
      const durSec = Math.max(0.2, clip.trimEndSec - clip.trimStartSec);
      const node = `            <asset-clip ref="${entry.assetRefId}" offset="${toRational(timelineOffset, fps)}" name="${escapeXml(clip.name)}" start="${toRational(clip.trimStartSec, fps)}" duration="${toRational(durSec, fps)}" format="${formatId}"/>`;
      timelineOffset += durSec;
      return node;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="${formatId}" name="FFVideoFormat${opts.height}p${fps}" frameDuration="${100}/${fps * 100}s" width="${opts.width}" height="${opts.height}"/>
${assetEntries}
  </resources>
  <library>
    <event name="Pixel Media Exports">
      <project name="${escapeXml(opts.title)}">
        <sequence format="${formatId}" duration="${toRational(timelineOffset, fps)}" tcStart="0s" tcFormat="NDF">
          <spine>
${spineEntries}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}
