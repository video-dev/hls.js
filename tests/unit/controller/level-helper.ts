import { config as chaiConfig, expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import AudioStreamController from '../../../src/controller/audio-stream-controller';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { Fragment, Part } from '../../../src/loader/fragment';
import { LevelDetails } from '../../../src/loader/level-details';
import { LoadStats } from '../../../src/loader/load-stats';
import M3U8Parser from '../../../src/loader/m3u8-parser';
import { Level } from '../../../src/types/level';
import { PlaylistLevelType } from '../../../src/types/loader';
import { AttrList } from '../../../src/utils/attr-list';
import {
  adjustSlidingStart,
  alignStream,
} from '../../../src/utils/discontinuities';
import {
  addSliding,
  adjustSliding,
  alignSliding,
  computeReloadInterval,
  fragmentTimingChanged,
  mapFragmentIntersection,
  mapPartIntersection,
  mergeDetails,
  updateFragPTSDTS,
} from '../../../src/utils/level-helper';
import { logger } from '../../../src/utils/logger';
import type { MediaFragment } from '../../../src/loader/fragment';
import type {
  ComponentAPI,
  NetworkComponentAPI,
} from '../../../src/types/component-api';
import type {
  AudioPlaylistType,
  MediaAttributes,
  MediaPlaylist,
} from '../../../src/types/media-playlist';

use(sinonChai);
chaiConfig.truncateThreshold = 0;

type HlsTestable = Omit<Hls, 'networkControllers' | 'coreComponents'> & {
  coreComponents: ComponentAPI[];
  networkControllers: NetworkComponentAPI[];
};

// Hls instance with only the main and audio stream controllers (and latency controller) running
function createStreamControllerTestHls(): HlsTestable {
  const hls = new Hls({
    // debug: true,
  }) as unknown as HlsTestable;
  for (let i = hls.networkControllers.length; i--; ) {
    const component = hls.networkControllers[i];
    if (
      component !== (hls as any).streamController &&
      !(component instanceof AudioStreamController)
    ) {
      component.destroy();
      hls.networkControllers.splice(i, 1);
    }
  }
  hls.coreComponents.forEach(
    (component) =>
      component !== (hls as any).latencyController && component.destroy(),
  );
  hls.coreComponents.length = 0;
  return hls;
}

// Details of another player: a change counter of their own, as the playlist loader gives the details it loads
const withCounter = (details: LevelDetails, timing = { changes: 0 }) => {
  details.fragmentTiming = timing;
  return details;
};

const generatePlaylist = (sequenceNumbers, offset = 0, duration = 5) => {
  const playlist = new LevelDetails('');
  playlist.startSN = sequenceNumbers[0];
  playlist.endSN = sequenceNumbers[sequenceNumbers.length - 1];
  playlist.targetduration = duration + 1;
  playlist.averagetargetduration = duration;
  playlist.fragments = sequenceNumbers.map((n, i) => {
    const frag = new Fragment(PlaylistLevelType.MAIN, '');
    frag.sn = n;
    frag.setStart(i * 5 + offset);
    frag.duration = duration;
    return frag;
  });
  return playlist;
};

const getIteratedSequence = (oldPlaylist, newPlaylist) => {
  const actual: number[] = [];
  mapFragmentIntersection(oldPlaylist, newPlaylist, (oldFrag, newFrag) => {
    if (oldFrag.sn !== newFrag.sn) {
      throw new Error('Expected old frag and new frag to have the same SN');
    }
    actual.push(newFrag.sn as number);
  });
  return actual;
};

const getFragmentSequenceNumbers = (details: LevelDetails) =>
  details.fragments
    .map((f: MediaFragment | null) => `${f?.sn}-${f?.cc}`)
    .join(',');

describe('LevelHelper Tests', function () {
  let sandbox;
  beforeEach(function () {
    sandbox = sinon.createSandbox();
    // Parsed details get the change counter of their playlist type, as the playlist loader of one player gives them
    const timings: Record<string, { changes: number }> = {};
    const parseLevelPlaylist = M3U8Parser.parseLevelPlaylist;
    sandbox
      .stub(M3U8Parser, 'parseLevelPlaylist')
      .callsFake((...args: Parameters<typeof parseLevelPlaylist>) =>
        withCounter(
          parseLevelPlaylist(...args),
          (timings[args[3]] ||= { changes: 0 }),
        ),
      );
  });

  afterEach(function () {
    sandbox.restore();
  });

  describe('mapSegmentIntersection', function () {
    it('iterates over the intersection of the fragment arrays', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5]);
      const newPlaylist = generatePlaylist([3, 4, 5, 6, 7]);
      const actual = getIteratedSequence(oldPlaylist, newPlaylist);
      expect(actual).to.deep.equal([3, 4, 5]);
    });

    it('can iterate with one overlapping fragment', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5]);
      const newPlaylist = generatePlaylist([5, 6, 7, 8, 9]);
      const actual = getIteratedSequence(oldPlaylist, newPlaylist);
      expect(actual).to.deep.equal([5]);
    });

    it('can iterate over the entire segment array', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3]);
      const newPlaylist = generatePlaylist([1, 2, 3]);
      const actual = getIteratedSequence(oldPlaylist, newPlaylist);
      expect(actual).to.deep.equal([1, 2, 3]);
    });

    it('can iterate when overlapping happens at the start of the old playlist', function () {
      const oldPlaylist = generatePlaylist([5, 6, 7, 8]);
      const newPlaylist = generatePlaylist([3, 4, 5, 6]);
      const actual = getIteratedSequence(oldPlaylist, newPlaylist);
      expect(actual).to.deep.equal([5, 6]);
    });

    it('never executes the callback if no intersection exists', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5]);
      const newPlaylist = generatePlaylist([10, 11, 12]);
      const actual = getIteratedSequence(oldPlaylist, newPlaylist);
      expect(actual).to.deep.equal([]);
    });
  });

  describe('mapPartIntersection', function () {
    it('finds overlapping parts and executes callback for each', function () {
      const oldFrags = generatePlaylist([1, 2, 3]).fragments;
      const newFrags = generatePlaylist([2, 3, 4]).fragments;
      const attr = new AttrList('DURATION=1');
      const oldParts: Part[] = [
        new Part(attr, oldFrags[1], '', 0),
        new Part(attr, oldFrags[1], '', 1),
        new Part(attr, oldFrags[1], '', 2),
        new Part(attr, oldFrags[2], '', 0),
        new Part(attr, oldFrags[2], '', 1),
        new Part(attr, oldFrags[2], '', 2),
      ];
      const newParts: Part[] = [
        new Part(attr, newFrags[1], '', 0),
        new Part(attr, newFrags[1], '', 1),
        new Part(attr, newFrags[1], '', 2),
        new Part(attr, newFrags[2], '', 0),
        new Part(attr, newFrags[2], '', 1),
        new Part(attr, newFrags[2], '', 2),
      ];
      const intersectionFn = sinon.spy();
      mapPartIntersection(oldParts, newParts, intersectionFn);
      expect(intersectionFn).to.have.been.calledThrice;
      expect(intersectionFn.firstCall).to.have.been.calledWith(
        oldParts[3],
        newParts[0],
      );
      expect(intersectionFn.secondCall).to.have.been.calledWith(
        oldParts[4],
        newParts[1],
      );
      expect(intersectionFn.thirdCall).to.have.been.calledWith(
        oldParts[5],
        newParts[2],
      );
    });

    it('does not read beyond the old parts array', function () {
      const oldFrags = generatePlaylist([1]).fragments;
      const attr = new AttrList('DURATION=1');
      const oldParts: Part[] = [new Part(attr, oldFrags[0], '', 0)];
      const newParts: Part[] = [new Part(attr, oldFrags[0], '', 0)];

      const guardedOldParts = new Proxy(oldParts, {
        get(target, property, receiver) {
          if (property === String(target.length)) {
            throw new Error('Out-of-bounds part access');
          }
          return Reflect.get(target, property, receiver);
        },
      });

      const intersectionFn = sinon.spy();
      expect(() =>
        mapPartIntersection(guardedOldParts, newParts, intersectionFn),
      ).not.to.throw();
      expect(intersectionFn).to.have.been.calledOnce;
    });
  });

  describe('adjustSliding', function () {
    // generatePlaylist creates fragments with a duration of 5 seconds
    it('adds the start time of the first comment segment to all other segment', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3]); // start times: 0, 5, 10
      const newPlaylist = generatePlaylist([3, 4, 5]);
      adjustSliding(oldPlaylist, newPlaylist);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([10, 15, 20]);
    });

    it('applies expected sliding when no common segments exist', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3]);
      const newPlaylist = generatePlaylist([5, 6, 7]);
      adjustSliding(oldPlaylist, newPlaylist);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([20, 25, 30]);
    });

    it('applies minimal sliding when segments meet but do not overlap', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3]);
      const newPlaylist = generatePlaylist([4, 5, 6]);
      adjustSliding(oldPlaylist, newPlaylist);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([15, 20, 25]);
    });

    it('aligns playlists with fragments already offset by timelineOffset', function () {
      const timelineOffset = 100;
      const oldPlaylist = generatePlaylist([1, 2, 3], timelineOffset);
      const newPlaylist = generatePlaylist([3, 4, 5], timelineOffset);
      adjustSliding(oldPlaylist, newPlaylist);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([110, 115, 120]);
    });

    it('does not use media sequence numbers to align a different playlist', function () {
      // SN 3 is at 12 in the other playlist, but sequence numbers are not comparable across playlists
      const otherPlaylist = generatePlaylist([1, 2, 3], 2);
      const newPlaylist = generatePlaylist([3, 4, 5]);
      adjustSliding(otherPlaylist, newPlaylist, false);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([2, 7, 12]);
      expect(newPlaylist.alignedSliding).to.be.false;
    });

    it('does not move a positioned playlist when aligning with a different playlist', function () {
      const otherPlaylist = generatePlaylist([1, 2, 3], 2);
      const newPlaylist = generatePlaylist([3, 4, 5], 10);
      expect(adjustSliding(otherPlaylist, newPlaylist, false)).to.equal(0);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([10, 15, 20]);
    });

    it('overlaps a positioned playlist that does not overlap a different playlist', function () {
      const otherPlaylist = generatePlaylist([1, 2, 3], 2);
      const newPlaylist = generatePlaylist([3, 4, 5], 100);
      adjustSliding(otherPlaylist, newPlaylist, false);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([2, 7, 12]);
    });

    it('overlaps a playlist offset by timelineOffset with a different playlist', function () {
      const otherPlaylist = generatePlaylist([1, 2, 3], 102);
      const newPlaylist = generatePlaylist([3, 4, 5], 100);
      newPlaylist.appliedTimelineOffset = 100;
      adjustSliding(otherPlaylist, newPlaylist, false);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([102, 107, 112]);
    });
  });

  describe('alignStream', function () {
    it('does not add sliding twice when aligning with main after the last loaded rendition (#8236)', function () {
      const lastLoadedRendition = generatePlaylist([3, 4, 5], 10);
      const mainPlaylist = generatePlaylist([3, 4, 5], 10);
      const newPlaylist = generatePlaylist([4, 5, 6]);
      alignStream(lastLoadedRendition, newPlaylist, logger);
      expect(newPlaylist.fragmentStart).to.equal(10);
      alignStream(mainPlaylist, newPlaylist, logger);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([10, 15, 20]);
    });

    it('keeps the position from the last update when aligning a refreshed playlist with main (#8236)', function () {
      // mergeDetails positions the refresh using the last update of the same playlist
      const lastUpdate = generatePlaylist([1, 2, 3], 2);
      const mainPlaylist = generatePlaylist([2, 3, 4], 5);
      const newPlaylist = generatePlaylist([2, 3, 4]);
      mergeDetails(lastUpdate, newPlaylist, logger);
      expect(newPlaylist.fragmentStart).to.equal(7);
      alignStream(mainPlaylist, newPlaylist, logger);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([7, 12, 17]);
    });
  });

  describe('mergeDetails', function () {
    it('does not shift segments filled in from the last update when merging a delta playlist without PTS', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:6,
fileSequence0.ts
#EXTINF:6,
fileSequence1.ts
#EXTINF:6,
fileSequence2.ts
#EXTINF:6,
fileSequence3.ts
#EXTINF:6,
fileSequence4.ts`;
      const deltaUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-SKIP:SKIPPED-SEGMENTS=2
#EXTINF:6,
fileSequence3.ts
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts`;
      const details1 = parseLevelPlaylist(playlist);
      // Last update positioned at 10s
      addSliding(details1, 10);
      const details2 = parseLevelPlaylist(deltaUpdate);
      mergeDetails(details1, details2, logger);
      expect(details2.playlistParsingError).to.be.null;
      expect(details2.alignedSliding).to.be.false;
      const actual = details2.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([16, 22, 28, 34, 40]);
    });

    it('transfers start times where segments overlap, and extrapolates the start of any new segment', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4]); // start times: 0, 5, 10, 15
      const newPlaylist = generatePlaylist([2, 3, 4, 5]);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([5, 10, 15, 20]);
      expect(newPlaylist.playlistParsingError).to.be.null;
    });

    it('carries a gap set on a fragment to the refreshed playlist', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4]);
      oldPlaylist.fragments[1].gap = true;
      const newPlaylist = generatePlaylist([2, 3, 4, 5]);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      expect(newPlaylist.fragments.map((f) => !!f.gap)).to.deep.equal([
        true,
        false,
        false,
        false,
      ]);
    });

    it('aligns cc to the previous playlist when a discontinuity rolls out with no overlap', function () {
      const oldPlaylist = parseLevelPlaylist(`#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:1
#EXTINF:6,
1.mp4
#EXTINF:6,
2.mp4
#EXT-X-DISCONTINUITY
#EXTINF:6,
3.mp4
#EXTINF:6,
4.mp4
#EXT-X-DISCONTINUITY
#EXTINF:6,
5.mp4
#EXTINF:6,
6.mp4
`);
      const newPlaylist = parseLevelPlaylist(`#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:9
#EXTINF:6,
9.mp4
#EXTINF:6,
10.mp4
#EXTINF:6,
11.mp4
#EXTINF:6,
12.mp4
#EXTINF:6,
13.mp4
#EXTINF:6,
14.mp4
`);
      expect(getFragmentSequenceNumbers(oldPlaylist), 'old parsed').to.equal(
        '1-0,2-0,3-1,4-1,5-2,6-2',
      );
      expect(getFragmentSequenceNumbers(newPlaylist), 'new parsed').to.equal(
        '9-0,10-0,11-0,12-0,13-0,14-0',
      );

      mergeDetails(oldPlaylist, newPlaylist, logger);

      expect(getFragmentSequenceNumbers(newPlaylist), 'merged').to.equal(
        '9-2,10-2,11-2,12-2,13-2,14-2',
      );
      expect(newPlaylist).to.include({ startCC: 2, endCC: 2 });
    });

    it('applies expected sliding when there is no segment overlap', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3]);
      const newPlaylist = generatePlaylist([5, 6, 7]);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([20, 25, 30]);
      expect(newPlaylist.playlistParsingError).to.be.null;
    });

    it('matches start when the new playlist starts before the old', function () {
      const oldPlaylist = generatePlaylist([3, 4, 5]);
      oldPlaylist.fragments.forEach((f) => {
        f.addStart(10);
      });
      const newPlaylist = generatePlaylist([1, 2, 3]);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      const actual = newPlaylist.fragments.map((f) => f.start);
      expect(actual).to.deep.equal([10, 15, 20]);
      expect(newPlaylist.playlistParsingError).to.be.null;
    });

    it('merges delta playlist updates', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const newPlaylist = generatePlaylist([10, 11, 12]);
      newPlaylist.skippedSegments = 7;
      newPlaylist.startSN = 3;
      // @ts-ignore
      newPlaylist.fragments.unshift(null, null, null, null, null, null, null);
      const merged = generatePlaylist([3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 10);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      expect(newPlaylist.deltaUpdateFailed).to.equal(false);
      expect(newPlaylist.fragments.length).to.equal(merged.fragments.length);
      newPlaylist.fragments.forEach((frag, i) => {
        expect(
          frag,
          `Fragment sn: ${frag.sn} does not match expected:
actual: ${JSON.stringify(frag)}
expect: ${JSON.stringify(merged.fragments[i])}`,
        ).to.deep.equal(merged.fragments[i]);
      });
      expect(newPlaylist.playlistParsingError).to.be.null;
    });

    it('marks failed delta playlist updates', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5, 6, 7, 8]);
      const newPlaylist = generatePlaylist([10, 11, 12]);
      newPlaylist.skippedSegments = 5;
      newPlaylist.startSN = 5;
      // @ts-ignore
      newPlaylist.fragments.unshift(null, null, null, null, null);
      // FIXME: An expected offset of 50 would be preferred, but there is nothing to sync playlist start with
      const merged = generatePlaylist([10, 11, 12], 0);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      expect(newPlaylist.deltaUpdateFailed).to.equal(true);
      expect(newPlaylist.fragments.length).to.equal(3);
      newPlaylist.fragments.forEach((frag, i) => {
        expect(
          frag,
          `Fragment sn: ${frag.sn} does not match expected:
actual: ${JSON.stringify(frag)}
expect: ${JSON.stringify(merged.fragments[i])}`,
        ).to.deep.equal(merged.fragments[i]);
      });
      expect(newPlaylist.playlistParsingError).to.be.null;
    });

    it('keeps PTS timing when only segments skipped by a delta update have PTS', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:6,
fileSequence0.ts
#EXTINF:6,
fileSequence1.ts
#EXTINF:6,
fileSequence2.ts
#EXTINF:6,
fileSequence3.ts
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts`;
      const deltaUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts`;
      const details1 = parseLevelPlaylist(playlist);
      // Segment 1 was loaded: its media runs 0.5s longer than its EXTINF
      updateFragPTSDTS(
        details1,
        details1.fragments[1],
        6,
        12.5,
        6,
        12.5,
        false,
        logger,
      );
      expect(details1.PTSKnown).to.be.true;
      const details2 = parseLevelPlaylist(deltaUpdate);
      mergeDetails(details1, details2, logger);
      expect(details2.playlistParsingError).to.be.null;
      expect(details2.deltaUpdateFailed).to.be.false;
      expect(details2.PTSKnown).to.be.true;
      expect(details2.alignedSliding).to.be.true;
      expect(details2.fragments.map((f) => f.sn)).to.deep.equal([
        1, 2, 3, 4, 5, 6,
      ]);
      expect(details2.fragments[0]).to.equal(details1.fragments[1]);
      expect(details2.fragments[0].startPTS).to.equal(6);
      expect(details2.fragments[0].endPTS).to.equal(12.5);
      expect(details2.fragments.map((f) => f.start)).to.deep.equal([
        6, 12.5, 18.5, 24.5, 30.5, 36.5,
      ]);
      expect(details2.fragments.map((f) => f.duration)).to.deep.equal([
        6.5, 6, 6, 6, 6, 6,
      ]);
    });

    it('does not keep PTSKnown when no segment skipped by a delta update has PTS any more', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      // PTS was known from a fragment that has since left the playlist
      oldPlaylist.PTSKnown = oldPlaylist.alignedSliding = true;
      const newPlaylist = generatePlaylist([10, 11, 12]);
      newPlaylist.skippedSegments = 7;
      newPlaylist.startSN = 3;
      // @ts-ignore
      newPlaylist.fragments.unshift(null, null, null, null, null, null, null);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      expect(newPlaylist.deltaUpdateFailed).to.equal(false);
      expect(newPlaylist.PTSKnown).to.be.false;
      expect(newPlaylist.alignedSliding).to.be.false;
    });

    it('fills in segments skipped by a delta update without intersecting them again', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const newPlaylist = generatePlaylist([10, 11, 12]);
      newPlaylist.skippedSegments = 7;
      newPlaylist.startSN = 3;
      // @ts-ignore
      newPlaylist.fragments.unshift(null, null, null, null, null, null, null);
      const intersectionFn = sinon.spy();
      expect(
        mapFragmentIntersection(oldPlaylist, newPlaylist, intersectionFn),
      ).to.equal(true);
      for (let i = 0; i < 7; i++) {
        expect(newPlaylist.fragments[i]).to.equal(oldPlaylist.fragments[i + 2]);
      }
      // Only segment 10 is in both playlists without having been skipped
      expect(intersectionFn).to.have.been.calledOnce;
      expect(intersectionFn.firstCall.args[0]).to.equal(
        oldPlaylist.fragments[9],
      );
      expect(intersectionFn.firstCall.args[1]).to.equal(
        newPlaylist.fragments[7],
      );
      expect(intersectionFn.firstCall.args[2]).to.equal(7);
    });

    it('reports skipped segments the previous playlist does not have', function () {
      const oldPlaylist = generatePlaylist([3, 4, 5, 6, 7, 8, 9, 10]);
      const newPlaylist = generatePlaylist([10, 11, 12]);
      newPlaylist.skippedSegments = 7;
      newPlaylist.startSN = 3;
      // @ts-ignore
      newPlaylist.fragments.unshift(null, null, null, null, null, null, null);
      expect(
        mapFragmentIntersection(oldPlaylist, newPlaylist, () => {}),
      ).to.equal(true);
      const missing = generatePlaylist([10, 11, 12]);
      missing.skippedSegments = 8;
      missing.startSN = 2;
      // @ts-ignore
      missing.fragments.unshift(null, null, null, null, null, null, null, null);
      expect(mapFragmentIntersection(oldPlaylist, missing, () => {})).to.equal(
        false,
      );
      expect(missing.fragments[0]).to.equal(null);
      expect(missing.fragments[1]).to.equal(oldPlaylist.fragments[0]);
    });

    it('gives segments added by a delta update the init segment of the skipped segments', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3, 4, 5]);
      const oldInitSegment = new Fragment(PlaylistLevelType.MAIN, '');
      oldInitSegment.sn = 'initSegment';
      oldInitSegment.relurl = 'init.mp4';
      oldPlaylist.fragments.forEach((frag) => {
        frag.initSegment = oldInitSegment;
      });
      const newPlaylist = generatePlaylist([5, 6, 7]);
      newPlaylist.skippedSegments = 3;
      newPlaylist.startSN = 2;
      // @ts-ignore
      newPlaylist.fragments.unshift(null, null, null);
      mergeDetails(oldPlaylist, newPlaylist, logger);
      expect(newPlaylist.deltaUpdateFailed).to.equal(false);
      expect(newPlaylist.fragments.map((f) => f.sn)).to.deep.equal([
        2, 3, 4, 5, 6, 7,
      ]);
      newPlaylist.fragments.forEach((frag) => {
        expect(
          frag.initSegment,
          `Fragment sn: ${frag.sn} does not have correct initSegment`,
        ).to.equal(oldInitSegment);
      });
    });

    describe('delta updates against the equivalent full update', function () {
      // Media playlist with segments msn..last, the first `skipped` replaced by EXT-X-SKIP, a discontinuity before
      // each sn in `discos`, and LL-HLS parts (2 s each, 3 per segment) on the last `partSegments` segments plus a
      // part and preload hint of the next one
      const livePlaylist = (
        msn: number,
        skipped: number,
        last: number,
        discos: number[],
        partSegments = 0,
      ) => {
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=200,PART-HOLD-BACK=6.0
${partSegments ? '#EXT-X-PART-INF:PART-TARGET=2\n' : ''}#EXT-X-MEDIA-SEQUENCE:${msn}
#EXT-X-DISCONTINUITY-SEQUENCE:${discos.filter((sn) => sn <= msn).length}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        for (let sn = msn + skipped; sn <= last; sn++) {
          if (discos.includes(sn) && sn > msn) {
            m3u8 += '#EXT-X-DISCONTINUITY\n';
          }
          if (sn > last - partSegments) {
            for (let p = 0; p < 3; p++) {
              m3u8 += `#EXT-X-PART:DURATION=2,URI="segment${sn}.${p}.m4s"${p ? '' : ',INDEPENDENT=YES'}\n`;
            }
          }
          m3u8 += `#EXTINF:6,\nsegment${sn}.m4s\n`;
        }
        if (partSegments) {
          m3u8 += `#EXT-X-PART:DURATION=2,URI="segment${last + 1}.0.m4s",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="segment${last + 1}.1.m4s"
`;
        }
        return parseLevelPlaylist(m3u8);
      };
      const loadPTS = (details: LevelDetails, sn: number, offset: number) => {
        const frag = details.fragments[sn - details.startSN];
        updateFragPTSDTS(
          details,
          frag,
          frag.start + offset,
          frag.start + offset + 6.25,
          frag.start + offset,
          frag.start + offset + 6.25,
          false,
          logger,
        );
      };
      const timing = (details: LevelDetails) =>
        details.fragments
          .concat(details.fragmentHint ? [details.fragmentHint] : [])
          .map((f) => [f.sn, f.start, f.duration, f.cc]);

      it('matches a full update with a discontinuity inside the skipped range', function () {
        const discos = [104, 107];
        const run = (delta: boolean) => {
          const details = livePlaylist(100, 0, 112, discos);
          loadPTS(details, 102, 0.03);
          loadPTS(details, 105, -0.02);
          const update = livePlaylist(101, delta ? 9 : 0, 113, discos);
          mergeDetails(details, update, logger);
          expect(update.playlistParsingError).to.be.null;
          return update;
        };
        const delta = run(true);
        const full = run(false);
        expect(delta.skippedSegments).to.equal(9);
        expect(delta.deltaUpdateFailed).to.equal(false);
        expect(timing(delta)).to.deep.equal(timing(full));
        expect(delta.fragments.map((f) => f.cc)).to.deep.equal([
          0, 0, 0, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2,
        ]);
        expect([delta.startCC, delta.endCC]).to.deep.equal([
          full.startCC,
          full.endCC,
        ]);
        expect([delta.PTSKnown, delta.alignedSliding]).to.deep.equal([
          full.PTSKnown,
          full.alignedSliding,
        ]);
      });

      it('matches a full update with LL-HLS parts and a preload hint', function () {
        const run = (delta: boolean) => {
          const details = livePlaylist(100, 0, 110, [106], 2);
          loadPTS(details, 104, 0.02);
          details.partList!.forEach((part, i) => {
            part.stats.loaded = 1000 + i;
          });
          const update = livePlaylist(101, delta ? 8 : 0, 111, [106], 2);
          mergeDetails(details, update, logger);
          expect(update.playlistParsingError).to.be.null;
          return update;
        };
        const delta = run(true);
        const full = run(false);
        expect(delta.skippedSegments).to.equal(8);
        expect(delta.deltaUpdateFailed).to.equal(false);
        expect(timing(delta)).to.deep.equal(timing(full));
        const parts = (details: LevelDetails) =>
          details.partList!.map((p) => [
            p.fragment.sn,
            p.index,
            p.start,
            p.stats.loaded,
          ]);
        expect(parts(delta)).to.deep.equal(parts(full));
        // parts of segment 110 carried their stats over from the previous playlist
        expect(
          delta
            .partList!.filter((p) => p.fragment.sn === 110)
            .map((p) => p.stats.loaded),
        ).to.deep.equal([1003, 1004, 1005]);
      });

      // Fragment timing and PTS. A full update gives listed segments new fragment objects, which do not carry
      // `deltaPTS` over, so it is left out.
      const ptsTiming = (details: LevelDetails) =>
        details.fragments
          .concat(details.fragmentHint ? [details.fragmentHint] : [])
          .map((f) => [
            f.sn,
            f.start,
            f.duration,
            f.startPTS,
            f.endPTS,
            f.maxStartPTS,
            f.minEndPTS,
          ]);
      // Loads a segment with audio and video: they start and end at different times
      const loadMuxed = (
        details: LevelDetails,
        sn: number,
        frag = details.fragments[sn - details.startSN],
      ) => {
        const start = frag.start;
        updateFragPTSDTS(
          details,
          frag,
          start,
          start + 6,
          start,
          start + 6,
          false,
          logger,
        );
        updateFragPTSDTS(
          details,
          frag,
          start + 0.02,
          start + 6.04,
          start + 0.02,
          start + 6.04,
          false,
          logger,
        );
        return frag;
      };

      it('matches a full update when a muxed segment loaded inside the skipped range is the only one with PTS', function () {
        const run = (delta: boolean) => {
          const details = livePlaylist(100, 0, 112, []);
          const first = livePlaylist(101, 9, 113, []);
          mergeDetails(details, first, logger);
          const loaded = loadMuxed(first, 105);
          expect(loaded.minEndPTS).to.be.below(loaded.endPTS!);
          const update = livePlaylist(102, delta ? 9 : 0, 114, []);
          mergeDetails(first, update, logger);
          return update;
        };
        const delta = run(true);
        const full = run(false);
        expect(delta.skippedSegments).to.equal(9);
        expect(ptsTiming(delta)).to.deep.equal(ptsTiming(full));
        expect([delta.PTSKnown, delta.alignedSliding]).to.deep.equal([
          true,
          true,
        ]);
      });

      it('matches a full update when the first segment loaded kept its start at 0', function () {
        const run = (delta: boolean) => {
          const details = livePlaylist(100, 0, 112, []);
          const frag = details.fragments[0];
          updateFragPTSDTS(details, frag, 10, 16.25, 10, 16.25, false, logger);
          expect(frag.start).to.equal(0);
          const update = livePlaylist(100, delta ? 9 : 0, 113, []);
          mergeDetails(details, update, logger);
          return update;
        };
        const delta = run(true);
        const full = run(false);
        expect(delta.skippedSegments).to.equal(9);
        expect(ptsTiming(delta)).to.deep.equal(ptsTiming(full));
        expect(delta.fragments[0].start).to.equal(10);
      });

      it('merges a segment listed before EXT-X-SKIP like the segments after it', function () {
        const run = (skipped: number) => {
          const details = livePlaylist(100, 0, 112, []);
          loadPTS(details, 101, 0.03);
          let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:101
#EXTINF:6,
segment101.m4s
`;
          if (skipped) {
            m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
          }
          for (let sn = 102 + skipped; sn <= 113; sn++) {
            m3u8 += `#EXTINF:6,\nsegment${sn}.m4s\n`;
          }
          const update = parseLevelPlaylist(m3u8);
          mergeDetails(details, update, logger);
          return update;
        };
        const delta = run(8);
        const full = run(0);
        expect(delta.skippedSegments).to.equal(8);
        expect(delta.deltaUpdateFailed).to.equal(false);
        expect(delta.fragments[0].startPTS).to.be.a('number');
        expect(ptsTiming(delta)).to.deep.equal(ptsTiming(full));
      });

      it('leaves segments skipped after a segment listed before EXT-X-SKIP without the init segment that one lists', function () {
        const details = livePlaylist(100, 0, 112, []);
        const update = parseLevelPlaylist(`#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:101
#EXT-X-MAP:URI="main.mp4"
#EXTINF:6,
segment101.m4s
#EXT-X-SKIP:SKIPPED-SEGMENTS=8
#EXTINF:6,
segment110.m4s
#EXTINF:6,
segment111.m4s
#EXTINF:6,
segment112.m4s
`);
        mergeDetails(details, update, logger);
        expect(update.skippedSegments).to.equal(8);
        expect(update.deltaUpdateFailed).to.equal(false);
        // No segment of the previous playlist has an init segment: the skipped ones keep none
        expect(
          update.fragments.map((f) => f.initSegment?.relurl ?? null),
        ).to.deep.equal([
          'main.mp4',
          ...Array(8).fill(null),
          'main.mp4',
          'main.mp4',
          'main.mp4',
        ]);
      });

      it('positions skipped segments from PTS that reached a fragment through the previous playlist', function () {
        const details = livePlaylist(100, 0, 112, []);
        const first = livePlaylist(101, 9, 113, []);
        mergeDetails(details, first, logger);
        // A segment loaded from the previous playlist is parsed after the update: its PTS go to the previous
        // playlist, which shares the fragment with the update that skipped it
        const loaded = loadMuxed(details, 105);
        expect(first.fragments[4]).to.equal(loaded);
        const update = livePlaylist(102, 9, 114, []);
        mergeDetails(first, update, logger);
        expect(update.skippedSegments).to.equal(9);
        expect([update.PTSKnown, update.alignedSliding]).to.deep.equal([
          true,
          true,
        ]);
        // The timing a merge that intersects every skipped segment gives
        expect(
          update.fragments.map((f) => [f.sn, f.start, f.duration]),
        ).to.deep.equal([
          [102, 12, 6],
          [103, 18, 6],
          [104, 24, 6],
          [105, 30, 6.039999999999999],
          [106, 36.04, 6],
          [107, 42.04, 6],
          [108, 48.04, 6],
          [109, 54.04, 6],
          [110, 60.04, 6],
          [111, 66.03999999999999, 6],
          [112, 72.03999999999999, 6],
          [113, 78.03999999999999, 6],
          [114, 84.03999999999999, 6],
        ]);
      });

      it('positions skipped segments from PTS that reached a fragment through unrelated details', function () {
        const details = livePlaylist(100, 0, 112, []);
        const first = livePlaylist(101, 9, 113, []);
        mergeDetails(details, first, logger);
        // Details that do not come from the previous playlist get one of its fragments with PTS
        const other = livePlaylist(100, 0, 112, []);
        const loaded = loadMuxed(other, 105, details.fragments[5]);
        expect(first.fragments[4]).to.equal(loaded);
        expect(other.fragments[5]).to.equal(loaded);
        const update = livePlaylist(102, 9, 114, []);
        mergeDetails(first, update, logger);
        expect(update.skippedSegments).to.equal(9);
        expect([update.PTSKnown, update.alignedSliding]).to.deep.equal([
          true,
          true,
        ]);
        // The timing a merge that intersects every skipped segment gives
        expect(
          update.fragments.map((f) => [f.sn, f.start, f.duration]),
        ).to.deep.equal([
          [102, 12, 6],
          [103, 18, 6],
          [104, 24, 6],
          [105, 30, 6.039999999999999],
          [106, 36.04, 6],
          [107, 42.04, 6],
          [108, 48.04, 6],
          [109, 54.04, 6],
          [110, 60.04, 6],
          [111, 66.03999999999999, 6],
          [112, 72.03999999999999, 6],
          [113, 78.03999999999999, 6],
          [114, 84.03999999999999, 6],
        ]);
      });

      it('positions skipped segments from PTS that reached a fragment through details merged into twice', function () {
        const other = livePlaylist(100, 0, 112, []);
        const first = livePlaylist(101, 9, 113, []);
        mergeDetails(other, first, logger);
        // Merged again from another playlist: the update keeps the first playlist's skipped fragments
        const details = livePlaylist(100, 0, 112, []);
        mergeDetails(details, first, logger);
        // The first playlist is updated again: the next update holds the same skipped fragments
        const next = livePlaylist(101, 9, 113, []);
        mergeDetails(other, next, logger);
        const loaded = loadMuxed(first, 105);
        expect(next.fragments[4]).to.equal(loaded);
        const update = livePlaylist(102, 9, 114, []);
        mergeDetails(next, update, logger);
        expect(update.skippedSegments).to.equal(9);
        expect([update.PTSKnown, update.alignedSliding]).to.deep.equal([
          true,
          true,
        ]);
        // The timing a merge that intersects every skipped segment gives
        expect(
          update.fragments.map((f) => [f.sn, f.start, f.duration]),
        ).to.deep.equal([
          [102, 12, 6],
          [103, 18, 6],
          [104, 24, 6],
          [105, 30, 6.039999999999999],
          [106, 36.04, 6],
          [107, 42.04, 6],
          [108, 48.04, 6],
          [109, 54.04, 6],
          [110, 60.04, 6],
          [111, 66.03999999999999, 6],
          [112, 72.03999999999999, 6],
          [113, 78.03999999999999, 6],
          [114, 84.03999999999999, 6],
        ]);
      });

      it('positions skipped segments from PTS a first merge gave details merged into twice', function () {
        const details = livePlaylist(100, 0, 112, []);
        loadMuxed(details, 105);
        const first = livePlaylist(101, 0, 113, []);
        mergeDetails(details, first, logger);
        expect(first.PTSKnown).to.equal(true);
        // Merged again from a playlist without PTS: segment 105 keeps the PTS the first merge gave it
        const other = livePlaylist(100, 0, 112, []);
        mergeDetails(other, first, logger);
        const update = livePlaylist(102, 9, 114, []);
        mergeDetails(first, update, logger);
        expect([update.PTSKnown, update.alignedSliding]).to.deep.equal([
          true,
          true,
        ]);
        expect(
          update.fragments.map((f) => [f.sn, f.start, f.duration]),
        ).to.deep.equal([
          [102, 12, 6],
          [103, 18, 6],
          [104, 24, 6],
          [105, 30, 6.039999999999999],
          [106, 36.04, 6],
          [107, 42.04, 6],
          [108, 48.04, 6],
          [109, 54.04, 6],
          [110, 60.04, 6],
          [111, 66.03999999999999, 6],
          [112, 72.03999999999999, 6],
          [113, 78.03999999999999, 6],
          [114, 84.03999999999999, 6],
        ]);
      });

      it('positions skipped segments from PTS a listed segment got through other details before the merge', function () {
        const details = livePlaylist(100, 0, 112, []);
        loadMuxed(details, 105);
        const first = livePlaylist(101, 0, 113, []);
        // Segment 113 of the update is buffered against the previous playlist, which does not list it, before the
        // update is merged
        const listed = first.fragments[12];
        const start = listed.start + 0.7;
        updateFragPTSDTS(
          details,
          listed,
          start,
          start + 6,
          start,
          start + 6,
          false,
          logger,
        );
        expect(listed.startPTS).to.equal(start);
        mergeDetails(details, first, logger);
        const update = livePlaylist(102, 12, 114, []);
        mergeDetails(first, update, logger);
        expect(update.skippedSegments).to.equal(12);
        // The timing a merge that intersects every skipped segment gives: the walk goes back from segment 113
        expect(
          update.fragments.map((f) => [f.sn, f.start, f.duration]),
        ).to.deep.equal([
          [102, 12, 6],
          [103, 18, 6],
          [104, 24, 6],
          [105, 30, 6.039999999999992],
          [106, 36.03999999999999, 6],
          [107, 42.03999999999999, 6],
          [108, 48.03999999999999, 6],
          [109, 54.03999999999999, 6],
          [110, 60.03999999999999, 6],
          [111, 66.03999999999999, 6],
          [112, 72.03999999999999, 0.6600000000000108],
          [113, 72.7, 6],
          [114, 78.7, 6],
        ]);
      });

      it('points skipped segments at the init segment when another level pointed one of them at its own', function () {
        const withMap = (msn: number, skipped: number, last: number) => {
          let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:${msn}
#EXT-X-MAP:URI="main.mp4"
`;
          if (skipped) {
            m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
          }
          for (let sn = msn + skipped; sn <= last; sn++) {
            m3u8 += `#EXTINF:6,\nsegment${sn}.m4s\n`;
          }
          return parseLevelPlaylist(m3u8);
        };
        const details = withMap(100, 0, 112);
        const first = withMap(101, 9, 113);
        mergeDetails(details, first, logger);
        // A segment of this level is buffered against details of another level, whose update points it at that
        // level's init segment
        const other = withMap(100, 0, 112);
        const frag = first.fragments[4];
        updateFragPTSDTS(
          other,
          frag,
          frag.start,
          frag.start + 6,
          frag.start,
          frag.start + 6,
          false,
          logger,
        );
        const otherUpdate = withMap(101, 9, 113);
        mergeDetails(other, otherUpdate, logger);
        expect(frag.initSegment).to.equal(otherUpdate.fragments[0].initSegment);
        const update = withMap(102, 9, 114);
        mergeDetails(first, update, logger);
        const init = update.fragments[0].initSegment;
        expect(update.fragments.every((f) => f.initSegment === init)).to.equal(
          true,
        );
      });

      it('keeps what a failed delta update learns from the skipped segments it filled in', function () {
        const details = livePlaylist(100, 0, 112, []);
        const loaded = loadMuxed(details, 103);
        // segments 98 and 99 are not in the previous playlist
        const update = livePlaylist(98, 10, 114, []);
        mergeDetails(details, update, logger);
        expect(update.deltaUpdateFailed).to.equal(true);
        expect(update.startSN).to.equal(108);
        expect([update.PTSKnown, update.alignedSliding]).to.deep.equal([
          true,
          true,
        ]);
        // the loaded segment is the one with PTS: its timing is recomputed from its own PTS
        expect(loaded.maxStartPTS).to.equal(loaded.startPTS);
        expect(loaded.minEndPTS).to.equal(loaded.endPTS);
      });

      it('does not look for PTS in skipped segments once none of them can have it', function () {
        const details = livePlaylist(100, 0, 112, []);
        const first = livePlaylist(101, 9, 113, []);
        mergeDetails(details, first, logger);
        const reads = first.fragments.slice(1, 9).map((frag) => {
          const count = { reads: 0 };
          let value = frag.startPTS;
          Object.defineProperty(frag, 'startPTS', {
            configurable: true,
            get: () => {
              count.reads++;
              return value;
            },
            set: (pts) => {
              value = pts;
            },
          });
          return count;
        });
        const second = livePlaylist(102, 9, 114, []);
        mergeDetails(first, second, logger);
        expect(second.skippedSegments).to.equal(9);
        expect(second.PTSKnown).to.equal(false);
        expect(reads).to.deep.equal(reads.map(() => ({ reads: 0 })));
      });

      // Media playlist with segments msn..last, the first `skipped` replaced by EXT-X-SKIP, an EXT-X-MAP before each
      // sn in `maps` (with a discontinuity unless it is the first segment), and segments before the first map without one
      const mapPlaylist = (
        msn: number,
        skipped: number,
        last: number,
        maps: Record<number, string>,
      ) => {
        const discos = Object.keys(maps)
          .map(Number)
          .filter((sn) => sn > Math.min(...Object.keys(maps).map(Number)));
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:${msn}
#EXT-X-DISCONTINUITY-SEQUENCE:${discos.filter((sn) => sn <= msn).length}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        // the map in effect for the first listed segment
        const first = msn + skipped;
        const inEffect = Object.keys(maps)
          .map(Number)
          .filter((sn) => sn < first)
          .pop();
        for (let sn = first; sn <= last; sn++) {
          if (discos.includes(sn) && sn > msn) {
            m3u8 += '#EXT-X-DISCONTINUITY\n';
          }
          const map =
            maps[sn] ??
            (sn === first && inEffect !== undefined
              ? maps[inEffect]
              : undefined);
          if (map) {
            m3u8 += `#EXT-X-MAP:URI="${map}"\n`;
          }
          m3u8 += `#EXTINF:6,\nsegment${sn}.m4s\n`;
        }
        return parseLevelPlaylist(m3u8);
      };
      // Which fragments share one init segment object: the index of the first fragment holding the same object
      const initSharing = (details: LevelDetails) => {
        const frags = details.fragments.concat(
          details.fragmentHint ? [details.fragmentHint] : [],
        );
        const inits = frags.map((f) => f.initSegment);
        return frags.map((f) => {
          const init = f.initSegment;
          return init
            ? [f.sn, init.relurl, inits.indexOf(init)]
            : [f.sn, null, -1];
        });
      };
      // Loads `first` in full, then applies each update (as [msn, last]) as a delta or as a full playlist
      const runInitUpdates = (
        maps: Record<number, string>,
        first: [number, number],
        updates: [number, number, number][],
        delta: boolean,
      ) => {
        let details = mapPlaylist(first[0], 0, first[1], maps);
        return updates.map(([msn, skipped, last]) => {
          const update = mapPlaylist(msn, delta ? skipped : 0, last, maps);
          mergeDetails(details, update, logger);
          expect(update.playlistParsingError).to.be.null;
          expect(update.deltaUpdateFailed).to.not.equal(true);
          details = update;
          return initSharing(update);
        });
      };

      it('shares init segments like a full update when a skipped range holds an earlier map with the same URI', function () {
        // main.mp4, then an ad with its own init segment, then main.mp4 again from a new EXT-X-MAP tag
        const maps = { 100: 'main.mp4', 104: 'ad.mp4', 107: 'main.mp4' };
        const updates: [number, number, number][] = [
          [101, 9, 113],
          [102, 9, 114],
          [103, 9, 115],
        ];
        const delta = runInitUpdates(maps, [100, 112], updates, true);
        const full = runInitUpdates(maps, [100, 112], updates, false);
        delta.forEach((sharing, i) => {
          expect(sharing, `update ${i}`).to.deep.equal(full[i]);
        });
      });

      it('shares init segments like a full update when a map first appears in the skipped range', function () {
        // segments without a map, then a discontinuity and a map
        const maps = { 105: 'init.mp4' };
        const updates: [number, number, number][] = [
          [101, 8, 112],
          [102, 8, 113],
        ];
        const delta = runInitUpdates(maps, [100, 111], updates, true);
        const full = runInitUpdates(maps, [100, 111], updates, false);
        delta.forEach((sharing, i) => {
          expect(sharing, `update ${i}`).to.deep.equal(full[i]);
        });
      });

      it('shares init segments like a full update when the map returns after another one inside the tail', function () {
        const maps = { 100: 'main.mp4', 108: 'ad.mp4', 111: 'main.mp4' };
        const updates: [number, number, number][] = [
          [101, 6, 112],
          [102, 6, 113],
          [103, 6, 114],
          [104, 6, 115],
        ];
        const delta = runInitUpdates(maps, [100, 111], updates, true);
        const full = runInitUpdates(maps, [100, 111], updates, false);
        delta.forEach((sharing, i) => {
          expect(sharing, `update ${i}`).to.deep.equal(full[i]);
        });
      });

      it('shares init segments like a full update when merges alone keep an earlier map with the same URI listed', function () {
        // segment 107 gets a new init segment object for main.mp4 while the previous playlist ends with the ad
        const maps = { 100: 'main.mp4', 104: 'ad.mp4', 107: 'main.mp4' };
        const updates: [number, number, number][] = [
          [100, 5, 106],
          [100, 6, 107],
          [100, 7, 108],
        ];
        const delta = runInitUpdates(maps, [100, 105], updates, true);
        const full = runInitUpdates(maps, [100, 105], updates, false);
        delta.forEach((sharing, i) => {
          expect(sharing, `update ${i}`).to.deep.equal(full[i]);
        });
      });

      it('shares init segments like a full update when the fragments hold too many to list', function () {
        const maps: Record<number, string> = {};
        for (let sn = 100; sn < 140; sn++) {
          maps[sn] = `init${sn}.mp4`;
        }
        const updates: [number, number, number][] = [
          [101, 38, 141],
          [102, 38, 142],
        ];
        const delta = runInitUpdates(maps, [100, 140], updates, true);
        const full = runInitUpdates(maps, [100, 140], updates, false);
        delta.forEach((sharing, i) => {
          expect(sharing, `update ${i}`).to.deep.equal(full[i]);
        });
      });

      // Counts reads and writes of a fragment's initSegment
      const watchInit = (frag: MediaFragment) => {
        const count = { reads: 0, writes: 0 };
        let value = frag.initSegment;
        Object.defineProperty(frag, 'initSegment', {
          configurable: true,
          get: () => {
            count.reads++;
            return value;
          },
          set: (init) => {
            count.writes++;
            value = init;
          },
        });
        return count;
      };

      [
        { name: 'with one map', maps: { 100: 'main.mp4' } },
        { name: 'without maps', maps: {} },
      ].forEach(
        ({ name, maps }: { name: string; maps: Record<number, string> }) => {
          it(`leaves skipped segments alone once no init segment of theirs can change, ${name}`, function () {
            const details = mapPlaylist(100, 0, 112, maps);
            // the first delta update after a full playlist checks every segment once
            const first = mapPlaylist(101, 9, 113, maps);
            mergeDetails(details, first, logger);
            const second = mapPlaylist(102, 9, 114, maps);
            const watched = first.fragments.slice(1, 9).map(watchInit);
            mergeDetails(first, second, logger);
            expect(second.skippedSegments).to.equal(9);
            expect(watched).to.deep.equal(
              watched.map(() => ({ reads: 0, writes: 0 })),
            );
            const full = mapPlaylist(102, 0, 114, maps);
            mergeDetails(first, full, logger);
            expect(initSharing(second)).to.deep.equal(initSharing(full));
          });
        },
      );

      it('lists the init segment of a fragment that PTS alignment puts into a playlist', function () {
        // two EXT-X-MAP tags with the same URI: two init segment objects
        const maps = { 100: 'main.mp4', 109: 'main.mp4' };
        const details = mapPlaylist(100, 0, 112, maps);
        const first = mapPlaylist(101, 7, 113, maps);
        mergeDetails(details, first, logger);
        // segment 108 of the full playlist, loaded across the reload, still holds the first init segment object
        const loaded = details.fragments[8];
        expect(loaded.initSegment).to.not.equal(first.fragments[7].initSegment);
        updateFragPTSDTS(
          first,
          loaded,
          loaded.start,
          loaded.start + 6,
          loaded.start,
          loaded.start + 6,
          false,
          logger,
        );
        expect(first.fragments[7]).to.equal(loaded);
        expect(first.fragmentMarks?.inits).to.include(loaded.initSegment);
        // the next delta update skips segment 108 and points it at the current init segment, as a full update does
        const second = mapPlaylist(102, 7, 114, maps);
        mergeDetails(first, second, logger);
        expect(second.skippedSegments).to.equal(7);
        expect(initSharing(second).map(([, , first]) => first)).to.deep.equal(
          second.fragments.map(() => 0),
        );
      });
    });

    it('merges initSegments', function () {
      const oldPlaylist = generatePlaylist([1, 2, 3]);
      const oldInitSegment = new Fragment(PlaylistLevelType.MAIN, '');
      oldInitSegment.sn = 'initSegment';
      oldInitSegment.relurl = 'init.mp4';
      oldPlaylist.fragments.forEach((frag) => {
        frag.initSegment = oldInitSegment;
      });
      oldPlaylist.fragmentHint = new Fragment(
        PlaylistLevelType.MAIN,
        '',
      ) as MediaFragment;
      oldPlaylist.fragmentHint.sn = 4;
      oldPlaylist.fragmentHint.initSegment = oldInitSegment;

      const newPlaylist = generatePlaylist([2, 3, 4]);
      const newInitSegment = new Fragment(PlaylistLevelType.MAIN, '');
      newInitSegment.sn = 'initSegment';
      newInitSegment.relurl = 'init.mp4';
      newPlaylist.fragments.forEach((frag) => {
        frag.initSegment = newInitSegment;
      });
      newPlaylist.fragmentHint = new Fragment(
        PlaylistLevelType.MAIN,
        '',
      ) as MediaFragment;
      newPlaylist.fragmentHint.sn = 5;
      newPlaylist.fragmentHint.initSegment = newInitSegment;

      mergeDetails(oldPlaylist, newPlaylist, logger);

      newPlaylist.fragments.forEach((frag, i) => {
        expect(
          frag.initSegment,
          `Fragment sn: ${frag.sn} does not have correct initSegment`,
        ).to.equal(oldInitSegment);
      });
      expect(
        newPlaylist.fragmentHint.initSegment,
        'fragmentHint does not have correct initSegment',
      ).to.equal(oldInitSegment);
      expect(newPlaylist.playlistParsingError).to.be.null;
    });

    it('handles delta Playlist updates with merged program date time and skipped date ranges', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-MEDIA-SEQUENCE:3
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36.0,CAN-SKIP-DATERANGES=YES,CAN-BLOCK-RELOAD=YES,HOLDBACK=18,PART-HOLDBACK=3
#EXTINF:6,
fileSequence3.ts
#EXT-X-DATERANGE:ID="one",START-DATE="2024-02-29T12:00:04.000Z"
#EXT-X-MAP:URI="map.ts\
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"
#EXT-X-PROGRAM-DATE-TIME:2024-02-29T12:00:06.000Z
#EXTINF:6,
fileSequence4.ts
#EXT-X-BITRATE:2000
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2024-02-29T12:01:00.000Z
#EXTINF:6,
fileSequence5.ts
#EXT-X-DATERANGE:ID="two",START-DATE="2024-02-29T12:00:10.000Z"
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXT-X-DATERANGE:ID="three",START-DATE="2024-02-29T12:01:04.000Z"`;
      const playlistUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-MEDIA-SEQUENCE:4
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36.0,CAN-SKIP-DATERANGES=YES,CAN-BLOCK-RELOAD=YES,HOLDBACK=18,PART-HOLDBACK=3
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXT-X-DATERANGE:ID="three",START-DATE="2024-02-29T12:01:04.000Z"
#EXTINF:6,
fileSequence11.ts
#EXT-X-DATERANGE:ID="four",START-DATE="2024-02-29T12:02:04.000Z"`;
      const details = parseLevelPlaylist(playlist);
      const detailsUpdated = parseLevelPlaylist(playlistUpdate);
      mergeDetails(details, detailsUpdated, logger);
      expect(details.hasProgramDateTime, 'details.hasProgramDateTime').to.be
        .true;
      expect(details.dateRanges, 'one')
        .to.have.property('one')
        .which.has.property('tagAnchor')
        .which.equals(details.fragments[1].ref)
        .which.has.property('sn')
        .which.equals(4);
      expect(details.dateRanges, 'two')
        .to.have.property('two')
        .which.has.property('tagAnchor')
        .which.equals(details.fragments[1].ref)
        .which.has.property('sn')
        .which.equals(4);
      expect(details.dateRanges, 'three')
        .to.have.property('three')
        .which.has.property('tagAnchor')
        .which.equals(details.fragments[2].ref)
        .which.has.property('sn')
        .which.equals(5);
      expect(details.dateRanges.one!.startTime).to.equal(4);
      expect(details.dateRanges.two!.startTime).to.equal(10);
      expect(details.dateRanges.three!.startTime).to.equal(16);
      expect(details.dateRanges.one!.tagOrder, 'one.tagOrder').to.equal(0);
      expect(details.dateRanges.two!.tagOrder, 'two.tagOrder').to.equal(1);
      expect(details.dateRanges.three!.tagOrder, 'three.tagOrder').to.equal(2);
      expect(
        detailsUpdated.hasProgramDateTime,
        'detailsUpdated.hasProgramDateTime',
      ).to.be.true;
      expect(detailsUpdated.dateRanges, 'one updated')
        .to.have.property('one')
        .which.has.property('tagAnchor')
        .which.equals(detailsUpdated.fragments[0].ref)
        .which.has.property('sn')
        .which.equals(4);
      expect(detailsUpdated.dateRanges, 'two updated')
        .to.have.property('two')
        .which.has.property('tagAnchor')
        .which.equals(detailsUpdated.fragments[0].ref)
        .which.has.property('sn')
        .which.equals(4);
      expect(detailsUpdated.dateRanges, 'three updated')
        .to.have.property('three')
        .which.has.property('tagAnchor')
        .which.equals(detailsUpdated.fragments[1].ref)
        .which.has.property('sn')
        .which.equals(5);
      expect(detailsUpdated.dateRanges, 'four')
        .to.have.property('four')
        .which.has.property('tagAnchor')
        .which.has.property('sn')
        .which.equals(5);
      expect(detailsUpdated.dateRanges.one!.startTime).to.equal(4);
      expect(detailsUpdated.dateRanges.two!.startTime).to.equal(10);
      expect(detailsUpdated.dateRanges.three!.startTime).to.equal(16);
      expect(detailsUpdated.dateRanges.four!.startTime).to.equal(76);
      expect(
        detailsUpdated.dateRanges.one!.tagOrder,
        'one.tagOrder updated',
      ).to.equal(0);
      expect(
        detailsUpdated.dateRanges.two!.tagOrder,
        'two.tagOrder updated',
      ).to.equal(1);
      expect(
        detailsUpdated.dateRanges.three!.tagOrder,
        'three.tagOrder updated',
      ).to.equal(2);
      expect(
        detailsUpdated.dateRanges.four!.tagOrder,
        'four.tagOrder',
      ).to.equal(3);
      expect(detailsUpdated.playlistParsingError).to.be.null;
    });

    it('merges delta Playlist DateRanges whose IDs match Object.prototype properties', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-MEDIA-SEQUENCE:3
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36.0,CAN-SKIP-DATERANGES=YES,CAN-BLOCK-RELOAD=YES,HOLDBACK=18,PART-HOLDBACK=3
#EXTINF:6,
fileSequence3.ts
#EXT-X-DATERANGE:ID="toString",START-DATE="2024-02-29T12:00:04.000Z"
#EXT-X-MAP:URI="map.ts"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"
#EXT-X-PROGRAM-DATE-TIME:2024-02-29T12:00:06.000Z
#EXTINF:6,
fileSequence4.ts
#EXT-X-BITRATE:2000
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2024-02-29T12:01:00.000Z
#EXTINF:6,
fileSequence5.ts
#EXT-X-DATERANGE:ID="constructor",START-DATE="2024-02-29T12:00:10.000Z"
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXT-X-DATERANGE:ID="__proto__",START-DATE="2024-02-29T12:01:04.000Z"`;
      const playlistUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-MEDIA-SEQUENCE:4
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36.0,CAN-SKIP-DATERANGES=YES,CAN-BLOCK-RELOAD=YES,HOLDBACK=18,PART-HOLDBACK=3
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXT-X-DATERANGE:ID="__proto__",START-DATE="2024-02-29T12:01:04.000Z"
#EXTINF:6,
fileSequence11.ts
#EXT-X-DATERANGE:ID="hasOwnProperty",START-DATE="2024-02-29T12:02:04.000Z"`;
      const details = parseLevelPlaylist(playlist);
      const detailsUpdated = parseLevelPlaylist(playlistUpdate);
      mergeDetails(details, detailsUpdated, logger);
      expect(detailsUpdated.playlistParsingError).to.be.null;
      expect(Object.keys(detailsUpdated.dateRanges).sort()).to.deep.equal([
        '__proto__',
        'constructor',
        'hasOwnProperty',
        'toString',
      ]);
      const dateRange = (id: string) => detailsUpdated.dateRanges[id]!;
      expect(dateRange('toString').startTime).to.equal(4);
      expect(dateRange('constructor').startTime).to.equal(10);
      expect(dateRange('__proto__').startTime).to.equal(16);
      expect(dateRange('hasOwnProperty').startTime).to.equal(76);
    });

    it('handles delta Playlist updates with discontinuities', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-DISCONTINUITY-SEQUENCE:0
#EXTINF:6,
fileSequence0.ts
#EXTINF:6,
fileSequence1.ts
#EXT-X-DISCONTINUITY
#EXTINF:6,
fileSequence2.ts
#EXTINF:6,
fileSequence3.ts
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts`;
      const deltaUpdate1 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-DISCONTINUITY-SEQUENCE:0
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXTINF:6,
fileSequence3.ts
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts`;
      const deltaUpdate2 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-DISCONTINUITY-SEQUENCE:0
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts`;
      const deltaUpdate3 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:3
#EXT-X-DISCONTINUITY-SEQUENCE:1
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXTINF:6,
fileSequence11.ts
#EXT-X-DISCONTINUITY
#EXTINF:6,
fileSequence12.ts`;
      const details1 = parseLevelPlaylist(playlist);
      const details2 = parseLevelPlaylist(deltaUpdate1);
      const details3 = parseLevelPlaylist(deltaUpdate2);
      const details4 = parseLevelPlaylist(deltaUpdate3);

      expect(details1, 'details1').to.include({
        live: true,
        canSkipUntil: 36,
        totalduration: 60,
        startSN: 0,
        endSN: 9,
        fragmentStart: 0,
        lastPartSn: 9,
        lastPartIndex: -1,
        fragmentHint: undefined,
        startCC: 0,
        endCC: 1,
      });

      expect(details2, 'details2 before merging').to.include({
        live: true,
        skippedSegments: 3,
        canSkipUntil: 36,
        totalduration: 60,
        startSN: 0,
        endSN: 9,
        lastPartSn: 9,
        lastPartIndex: -1,
        fragmentHint: undefined,
        startCC: 0,
        endCC: 0, // end CC reflects delta details until merged with previous
      });
      expect(details2.fragments, 'details2 parsed fragments').to.have.lengthOf(
        10,
      );

      expect(details3, 'details3 before merging').to.include({
        live: true,
        skippedSegments: 3,
        canSkipUntil: 36,
        totalduration: 60,
        startSN: 1,
        endSN: 10,
        lastPartSn: 10,
        lastPartIndex: -1,
        fragmentHint: undefined,
        startCC: 0,
        endCC: 0, // end CC reflects delta details until merged with previous
      });
      expect(details3.fragments, 'details3 parsed fragments').to.have.lengthOf(
        10,
      );
      expect(details4, 'details4 before merging').to.include({
        live: true,
        skippedSegments: 3,
        totalduration: 60,
        startSN: 3,
        endSN: 12,
        lastPartSn: 12,
        lastPartIndex: -1,
        fragmentHint: undefined,
        startCC: 1,
        endCC: 2,
      });
      expect(details4.fragments, 'details4 parsed fragments').to.have.lengthOf(
        10,
      );

      // This delta update had no changes from the last (same end SN)
      details2.reloaded(details1);
      expect(details2, 'details2 reloaded').to.include({
        misses: 1,
        advanced: false,
        updated: false,
      });
      // discontinuity sequence numbers (frag.cc) should be carried over
      mergeDetails(details1, details2, logger);
      const mergedSequence1 = getFragmentSequenceNumbers(details2);
      expect(
        details2,
        `details2 merged with details1 (${mergedSequence1})`,
      ).to.include({
        skippedSegments: 3,
        deltaUpdateFailed: false,
        startSN: 0,
        endSN: 9,
        startCC: 0,
        endCC: 1,
      });
      expect(mergedSequence1).to.equal(
        '0-0,1-0,2-1,3-1,4-1,5-1,6-1,7-1,8-1,9-1',
      );
      expect(details2.playlistParsingError).to.be.null;

      // This delta update added and removed one segment
      details3.reloaded(details2);
      expect(details3, 'details3 reloaded').to.include({
        misses: 0,
        advanced: true,
        updated: true,
      });

      // discontinuity sequence numbers (frag.cc) should be carried over
      mergeDetails(details2, details3, logger);
      const mergedSequence2 = getFragmentSequenceNumbers(details3);
      expect(
        details3,
        `details3 merged with details2 (${mergedSequence2})`,
      ).to.include({
        skippedSegments: 3,
        deltaUpdateFailed: false,
        startSN: 1,
        endSN: 10,
        startCC: 0,
        endCC: 1,
      });
      expect(mergedSequence2).to.equal(
        '1-0,2-1,3-1,4-1,5-1,6-1,7-1,8-1,9-1,10-1',
      );
      expect(details3.playlistParsingError).to.be.null;

      // This delta update added and removed two segments with a discontinuity at the last segment
      details4.reloaded(details3);
      expect(details4, 'details4 reloaded').to.include({
        misses: 0,
        advanced: true,
        updated: true,
      });

      // discontinuity sequence numbers (frag.cc) should be carried over
      mergeDetails(details3, details4, logger);
      const mergedSequence3 = getFragmentSequenceNumbers(details4);
      expect(
        details4,
        `details4 merged with details3 (${mergedSequence3})`,
      ).to.include({
        skippedSegments: 3,
        deltaUpdateFailed: false,
        startSN: 3,
        endSN: 12,
        startCC: 1,
        endCC: 2,
      });
      expect(mergedSequence3).to.equal(
        '3-1,4-1,5-1,6-1,7-1,8-1,9-1,10-1,11-1,12-2',
      );
      expect(details4.playlistParsingError).to.be.null;
    });

    it('handles delta Playlist updates with discontinuities and parts', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,PART-HOLD-BACK=3.0
#EXT-X-MEDIA-SEQUENCE:101
#EXT-X-DISCONTINUITY-SEQUENCE:10
#EXTINF:6,
fileSequence1.m4s
#EXT-X-DISCONTINUITY
#EXTINF:6,
fileSequence2.m4s
#EXTINF:6,
fileSequence3.m4s
#EXTINF:6,
fileSequence4.m4s
#EXTINF:6,
fileSequence5.m4s
#EXTINF:6,
fileSequence6.m4s
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.1.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.2.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.3.m4s"
#EXTINF:6,
fileSequence7.m4s
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.1.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.2.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.3.m4s"`;
      const deltaUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,PART-HOLD-BACK=3.0
#EXT-X-MEDIA-SEQUENCE:102
#EXT-X-DISCONTINUITY-SEQUENCE:10
#EXT-X-DISCONTINUITY
#EXT-X-SKIP:SKIPPED-SEGMENTS=4
#EXTINF:6,
fileSequence6.m4s
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.1.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.2.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.3.m4s"
#EXTINF:6,
fileSequence7.m4s
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.1.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.2.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.3.m4s"
#EXTINF:6,
fileSequence8.m4s
#EXT-X-DISCONTINUITY
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence9.1.m4s"`;
      const deltaUpdateIncrementDisco = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,PART-HOLD-BACK=3.0
#EXT-X-MEDIA-SEQUENCE:102
#EXT-X-DISCONTINUITY-SEQUENCE:11
#EXT-X-SKIP:SKIPPED-SEGMENTS=4
#EXTINF:6,
fileSequence6.m4s
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.1.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.2.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence7.3.m4s"
#EXTINF:6,
fileSequence7.m4s
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.1.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.2.m4s"
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence8.3.m4s"
#EXTINF:6,
fileSequence8.m4s
#EXT-X-DISCONTINUITY
#EXT-X-PART:DURATION=2,URI="ll.m4s?segment=fileSequence9.1.m4s"`;
      const details1 = parseLevelPlaylist(playlist);
      const details2 = parseLevelPlaylist(deltaUpdate);
      const details3 = parseLevelPlaylist(deltaUpdateIncrementDisco);
      expect(details1, 'details1').to.include({
        live: true,
        canSkipUntil: 24,
        totalduration: 48,
        startSN: 101,
        endSN: 107,
        fragmentStart: 0,
        lastPartSn: 108,
        lastPartIndex: 2,
        startCC: 10,
        endCC: 11,
      });

      expect(
        details2,
        'delta w/o disco seq incremented before merging',
      ).to.include({
        live: true,
        skippedSegments: 4,
        canSkipUntil: 24,
        totalduration: 44,
        startSN: 102,
        endSN: 108,
        lastPartSn: 109,
        lastPartIndex: 0,
        startCC: 10,
        endCC: 12,
      });
      expect(
        details2.fragments,
        'delta w/o disco seq incremented fragments',
      ).to.have.lengthOf(7);

      expect(
        details3,
        'delta w/ disco seq incremented before merging',
      ).to.include({
        live: true,
        skippedSegments: 4,
        canSkipUntil: 24,
        totalduration: 44,
        startSN: 102,
        endSN: 108,
        lastPartSn: 109,
        lastPartIndex: 0,
        startCC: 11, // w/ disco-sequence incremented
        endCC: 12, // end CC reflects delta details until merged with previous
      });
      expect(
        details3.fragments,
        'delta w/ disco seq incremented fragments',
      ).to.have.lengthOf(7);

      // This delta update does not increment discontinuity-sequence (discontinuity tag would appear before first segment)
      details2.reloaded(details1);
      expect(details2, 'delta w/o disco seq incremented reloaded').to.include({
        misses: 0,
        advanced: true,
        updated: true,
      });
      // discontinuity sequence numbers (frag.cc) should be carried over
      mergeDetails(details1, details2, logger);
      const mergedSequence1 = getFragmentSequenceNumbers(details2);
      expect(
        details2,
        `delta w/o disco seq incremented merged (${mergedSequence1})`,
      ).to.include({
        skippedSegments: 4,
        deltaUpdateFailed: false,
        startSN: 102,
        endSN: 108,
        startCC: 10, // w/o disco-sequence incremented
        endCC: 11,
      });
      expect(details2.fragments[0]).to.include({ sn: 102, cc: 11 });
      expect(details2.fragmentHint).to.include({ sn: 109, cc: 12 });
      expect(mergedSequence1).to.equal(
        '102-11,103-11,104-11,105-11,106-11,107-11,108-11',
      );
      expect(details2.playlistParsingError).to.be.null;

      // This delta update does not increment discontinuity-sequence (discontinuity tag would appear before first segment)
      details3.reloaded(details1);
      expect(details3, 'delta w/ disco seq incremented reloaded').to.include({
        misses: 0,
        advanced: true,
        updated: true,
      });
      // discontinuity sequence numbers (frag.cc) should be carried over
      mergeDetails(details1, details3, logger);
      const mergedSequence2 = getFragmentSequenceNumbers(details3);
      expect(
        details3,
        `delta w/ disco seq incremented merged (${mergedSequence2})`,
      ).to.include({
        skippedSegments: 4,
        deltaUpdateFailed: false,
        startSN: 102,
        endSN: 108,
        startCC: 11, // w/ disco-sequence incremented
        endCC: 11,
      });
      expect(details3.fragments[0]).to.include({ sn: 102, cc: 11 });
      expect(details3.fragmentHint).to.include({ sn: 109, cc: 12 });
      expect(mergedSequence2).to.equal(
        '102-11,103-11,104-11,105-11,106-11,107-11,108-11',
      );
      expect(details3.playlistParsingError).to.be.null;
    });

    it('handles delta Playlist updates with discontinuities and parts and no sequence change (missing PDT)', function () {
      const playlist = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:3
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3.126000,CAN-SKIP-UNTIL=20.0
#EXT-X-PART-INF:PART-TARGET=1.000000
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-DISCONTINUITY-SEQUENCE:0
#EXT-X-DATERANGE:ID="nmss-daterange",START-DATE="2025-05-22T07:59:38.809Z"

#EXT-X-MAP:URI="720p_0_0.m4s"
#EXTINF:2.500000,
720p_0.m4v
#EXTINF:2.500000,
720p_1.m4v
#EXTINF:2.500000,
720p_2.m4v
#EXTINF:2.184667,
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="720p_0_1.m4s
#EXTINF:2.500000,
720p_3.m4v 
#EXTINF:2.500000,
720p_4.m4v
#EXTINF:2.500000,
720p_5.m4v
#EXTINF:2.500000,
720p_6.m4v
#EXTINF:2.500000,
720p_7.m4v
#EXTINF:2.500000,
720p_8.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_9_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_9_1.m4v"
#EXT-X-PART:DURATION=0.500000,URI="720p_9_2.m4v"
#EXTINF:2.500000,
720p_9.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_10_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_10_1.m4v"
#EXT-X-PART:DURATION=0.500000,URI="720p_10_2.m4v"
#EXTINF:2.500000,
720p_10.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_11_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_11_1.m4v"
#EXT-X-PART:DURATION=0.500000,URI="720p_11_2.m4v"
#EXTINF:2.500000,
720p_11.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_12_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_12_0.m4v"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="720p_12_2.m4v"`;
      const deltaUpdate = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:3
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3.126000,CAN-SKIP-UNTIL=20.0
#EXT-X-PART-INF:PART-TARGET=1.000000
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-DISCONTINUITY-SEQUENCE:0
#EXT-X-DATERANGE:ID="nmss-daterange",START-DATE="2025-05-22T07:59:38.809Z"
#EXT-X-SKIP:SKIPPED-SEGMENTS=4

#EXT-X-MAP:URI="720p_0_1.m4s"
720p_4.m4v
#EXTINF:2.500000,
720p_5.m4v
#EXTINF:2.500000,
720p_6.m4v
#EXTINF:2.500000,
720p_7.m4v
#EXTINF:2.500000,
720p_8.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_9_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_9_1.m4v"
#EXT-X-PART:DURATION=0.500000,URI="720p_9_2.m4v"
#EXTINF:2.500000,
720p_9.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_10_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_10_1.m4v"
#EXT-X-PART:DURATION=0.500000,URI="720p_10_2.m4v"
#EXTINF:2.500000,
720p_10.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_11_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_11_1.m4v"
#EXT-X-PART:DURATION=0.500000,URI="720p_11_2.m4v"
#EXTINF:2.500000,
720p_11.m4v
#EXT-X-PART:DURATION=1.000000,URI="720p_12_0.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.000000,URI="720p_12_0.m4v"
#EXT-X-PART:DURATION=1.000000,URI="720p_12_0.m4v"
#EXTINF:2.500000,
720p_12.m4v
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="720p_13_0.m4`;

      const details1 = parseLevelPlaylist(playlist);
      const details2 = parseLevelPlaylist(deltaUpdate);
      expect(details1, 'details1').to.include({
        live: true,
        canSkipUntil: 20,
        totalduration: 32,
        startSN: 0,
        endSN: 11,
        fragmentStart: 0,
        lastPartSn: 12,
        lastPartIndex: 1,
        startCC: 0,
        endCC: 1,
      });

      expect(
        details2,
        'delta w/o disco seq incremented before merging',
      ).to.include({
        live: true,
        skippedSegments: 4,
        canSkipUntil: 20,
        totalduration: 32,
        startSN: 0,
        endSN: 12,
        lastPartSn: 12,
        lastPartIndex: 2,
        startCC: 0,
        endCC: 0, // endCC of delta playlist will not be incremented until merged
      });
      expect(
        details2.fragments,
        'delta w/o disco seq incremented fragments',
      ).to.have.lengthOf(13);

      // This delta update does not increment discontinuity-sequence (discontinuity tag would appear before first segment)
      details2.reloaded(details1);
      expect(details2, 'delta w/o disco seq incremented reloaded').to.include({
        misses: 0,
        advanced: true,
        updated: true,
      });
      // discontinuity sequence numbers (frag.cc) should be carried over
      mergeDetails(details1, details2, logger);
      const mergedSequence1 = getFragmentSequenceNumbers(details2);
      expect(
        details2,
        `delta w/o disco seq incremented merged (${mergedSequence1})`,
      ).to.include({
        skippedSegments: 4,
        deltaUpdateFailed: false,
        startSN: 0,
        endSN: 12,
        startCC: 0,
        endCC: 1, // incremented after merging
      });
      expect(details2.fragmentHint).to.include({ sn: 13, cc: 1 });
      expect(mergedSequence1).to.equal(
        '0-0,1-0,2-0,3-1,4-1,5-1,6-1,7-1,8-1,9-1,10-1,11-1,12-1',
      );
      expect(details2.playlistParsingError).to.be.null;
    });

    it('handles delta Playlist updates with multiple skip tags and removed date ranges', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:3
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36.0,CAN-SKIP-DATERANGES=YES,CAN-BLOCK-RELOAD=YES,HOLDBACK=18,PART-HOLDBACK=3
#EXT-X-PROGRAM-DATE-TIME:2019-04-29T19:52:19.060Z
#EXT-X-DATERANGE:ID="d0",START-DATE="2019-04-29T19:52:20.000Z",DURATION=0
#EXT-X-DATERANGE:ID="d1",START-DATE="2019-04-29T19:52:21.000Z",DURATION=1
#EXT-X-DATERANGE:ID="d2",START-DATE="2019-04-29T19:52:22.000Z",DURATION=2
#EXT-X-DATERANGE:ID="d3",START-DATE="2019-04-29T19:52:23.000Z",DURATION=3
#EXT-X-DATERANGE:ID="d4",START-DATE="2019-04-29T19:52:24.000Z",DURATION=4
#EXTINF:6,
fileSequence3.ts
#EXTINF:6,
fileSequence4.ts
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts
#EXTINF:6,
fileSequence7.ts
#EXTINF:6,
fileSequence8.ts
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXTINF:6,
fileSequence11.ts
#EXTINF:6,
fileSequence12.ts
#EXTINF:6,
fileSequence13.ts
#EXTINF:6,
fileSequence14.ts
#EXTINF:6,
fileSequence15.ts
#EXTINF:6,
fileSequence16.ts
#EXTINF:6,
fileSequence17.ts`;
      const playlistUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:3
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36.0,CAN-SKIP-DATERANGES=YES,CAN-BLOCK-RELOAD=YES,HOLDBACK=18,PART-HOLDBACK=3
#EXT-X-DATERANGE:ID="d3",START-DATE="2019-04-29T19:52:23.000Z",DURATION=3
#EXT-X-DATERANGE:ID="d5",START-DATE="2019-04-29T19:52:25.000Z",DURATION=5
#EXT-X-DATERANGE:ID="d6",START-DATE="2019-04-29T19:52:26.000Z",DURATION=6
#EXT-X-SKIP:SKIPPED-SEGMENTS=2,RECENTLY-REMOVED-DATERANGES="d1	d4"
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts
#EXT-X-SKIP:SKIPPED-SEGMENTS=2,RECENTLY-REMOVED-DATERANGES="d0"
#EXTINF:6,
fileSequence9.ts
#EXTINF:6,
fileSequence10.ts
#EXTINF:6,
fileSequence11.ts
#EXTINF:6,
fileSequence12.ts
#EXTINF:6,
fileSequence13.ts
#EXTINF:6,
fileSequence14.ts
#EXTINF:6,
fileSequence15.ts
#EXTINF:6,
fileSequence16.ts
#EXTINF:6,
fileSequence17.ts
#EXTINF:6,
fileSequence18.ts`;
      const details = parseLevelPlaylist(playlist);
      const detailsUpdated = parseLevelPlaylist(playlistUpdate);
      mergeDetails(details, detailsUpdated, logger);
      expect(details.hasProgramDateTime, 'details.hasProgramDateTime').to.be
        .true;
      expect(
        Object.keys(details.dateRanges),
        'first playlist daterange ids',
      ).to.have.deep.equal(['d0', 'd1', 'd2', 'd3', 'd4']);
      expect(details.dateRanges.d2!.startTime).to.equal(2.94);
      expect(details.dateRanges.d3!.startTime).to.equal(3.94);
      expect(
        detailsUpdated.hasProgramDateTime,
        'detailsUpdated.hasProgramDateTime',
      ).to.be.true;
      expect(
        detailsUpdated.recentlyRemovedDateranges,
        'removed daterange ids',
      ).to.deep.equal(['d1', 'd4', 'd0']);
      expect(
        Object.keys(detailsUpdated.dateRanges),
        'delta playlist merged daterange ids',
      ).to.have.deep.equal(['d2', 'd3', 'd5', 'd6']);
      expect(detailsUpdated.dateRanges, 'd2 updated')
        .to.have.property('d2')
        .which.has.property('tagAnchor')
        .which.equals(detailsUpdated.fragments[0].ref)
        .which.has.property('sn')
        .which.equals(3);
      expect(detailsUpdated.dateRanges.d2!.startTime).to.equal(2.94);
      expect(detailsUpdated.dateRanges.d3!.startTime).to.equal(3.94);
      // Multiple #EXT-X-SKIP tags are not allowed
      expect(detailsUpdated.playlistParsingError).to.include({
        message: `#EXT-X-SKIP must not appear more than once (#EXT-X-SKIP:SKIPPED-SEGMENTS=2,RECENTLY-REMOVED-DATERANGES="d0")`,
      });
    });

    it('handles delta Playlist updates when EXT-X-SKIP is declared before EXT-X-MEDIA-SEQUENCE', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:6,
fileSequence100.ts
#EXTINF:6,
fileSequence101.ts
#EXTINF:6,
fileSequence102.ts
#EXTINF:6,
fileSequence103.ts
#EXTINF:6,
fileSequence104.ts
#EXTINF:6,
fileSequence105.ts
#EXTINF:6,
fileSequence106.ts
#EXTINF:6,
fileSequence107.ts
#EXTINF:6,
fileSequence108.ts
#EXTINF:6,
fileSequence109.ts`;
      const deltaUpdate1 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:6,
fileSequence103.ts
#EXTINF:6,
fileSequence104.ts
#EXTINF:6,
fileSequence105.ts
#EXTINF:6,
fileSequence106.ts
#EXTINF:6,
fileSequence107.ts
#EXTINF:6,
fileSequence108.ts
#EXTINF:6,
fileSequence109.ts
#EXTINF:6,
fileSequence110.ts`;
      const deltaUpdate2 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXT-X-MEDIA-SEQUENCE:102
#EXTINF:6,
fileSequence105.ts
#EXTINF:6,
fileSequence106.ts
#EXTINF:6,
fileSequence107.ts
#EXTINF:6,
fileSequence108.ts
#EXTINF:6,
fileSequence109.ts
#EXTINF:6,
fileSequence110.ts
#EXTINF:6,
fileSequence111.ts
#EXTINF:6,
fileSequence112.ts`;
      const details1 = parseLevelPlaylist(playlist);
      const details2 = parseLevelPlaylist(deltaUpdate1);
      const details3 = parseLevelPlaylist(deltaUpdate2);

      expect(details2.playlistParsingError, 'details2 parsing error').to.be
        .null;
      expect(details2, 'details2 before merging').to.include({
        live: true,
        skippedSegments: 3,
        startSN: 100,
        endSN: 110,
      });
      expect(details2.fragments, 'details2 parsed fragments').to.have.lengthOf(
        11,
      );
      expect(details2.fragments[0]).to.equal(null);
      expect(details2.fragments[2]).to.equal(null);
      expect(details2.fragments[3]?.sn).to.equal(103);

      mergeDetails(details1, details2, logger);
      expect(details2, 'details2 merged with details1').to.include({
        deltaUpdateFailed: false,
        startSN: 100,
        endSN: 110,
      });
      expect(details2.playlistParsingError).to.be.null;
      details2.fragments.forEach((frag, i) => {
        expect(frag, `details2.fragments[${i}]`).to.not.equal(null);
        expect(frag.sn, `details2.fragments[${i}].sn`).to.equal(100 + i);
        expect(frag.relurl, `details2.fragments[${i}].relurl`).to.equal(
          `fileSequence${100 + i}.ts`,
        );
      });

      mergeDetails(details2, details3, logger);
      expect(details3, 'details3 merged with details2').to.include({
        deltaUpdateFailed: false,
        startSN: 102,
        endSN: 112,
      });
      expect(details3.playlistParsingError).to.be.null;
      details3.fragments.forEach((frag, i) => {
        expect(frag, `details3.fragments[${i}]`).to.not.equal(null);
        expect(frag.sn, `details3.fragments[${i}].sn`).to.equal(102 + i);
        expect(frag.relurl, `details3.fragments[${i}].relurl`).to.equal(
          `fileSequence${102 + i}.ts`,
        );
      });
    });

    it('detects media sequence mismatch on delta updates when EXT-X-SKIP is declared before EXT-X-MEDIA-SEQUENCE', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:6,
fileSequence100.ts
#EXTINF:6,
fileSequence101.ts
#EXTINF:6,
fileSequence102.ts
#EXTINF:6,
fileSequence103.ts
#EXTINF:6,
fileSequence104.ts
#EXTINF:6,
fileSequence105.ts`;
      // The sequence numbering of this delta update does not match the
      // previous playlist (fileSequence104 was at 104, now at 105)
      const deltaUpdate = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=36
#EXT-X-SKIP:SKIPPED-SEGMENTS=3
#EXT-X-MEDIA-SEQUENCE:102
#EXTINF:6,
fileSequence104.ts
#EXTINF:6,
fileSequence105.ts
#EXTINF:6,
fileSequence106.ts`;
      const details1 = parseLevelPlaylist(playlist);
      const details2 = parseLevelPlaylist(deltaUpdate);

      expect(details2.playlistParsingError, 'details2 parsing error').to.be
        .null;
      mergeDetails(details1, details2, logger);
      expect(details2.playlistParsingError?.message).to.match(
        /^media sequence mismatch 105:/,
      );
    });

    it('does not add more sliding when LevelDetails arguments are the same object', function () {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:3
#EXTINF:6,
fileSequence5.ts
#EXTINF:6,
fileSequence6.ts`;
      const details = parseLevelPlaylist(playlist);
      adjustSlidingStart(10, details);
      expect(details.fragmentStart).to.equal(10);
      mergeDetails(details, details, logger);
      expect(details.fragmentStart).to.equal(10);
    });

    it('aligns discontinuities based on media sequence number', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:26
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_26.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_27.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_28.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_29.m4s
#EXTINF:2.000,
video_30.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_31.m4s`;
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:28
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_28.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_29.m4s
#EXTINF:2.000,
video_30.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_31.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_32.m4s`;
      const oldPlaylist = parseLevelPlaylist(playlist1);
      const newPlaylist = parseLevelPlaylist(playlist2);

      expect(oldPlaylist).to.include({
        startSN: 26,
        startCC: 0,
        endCC: 4,
      });
      expect(newPlaylist).to.include({
        startSN: 28,
        startCC: 0,
        endCC: 3,
      });

      mergeDetails(oldPlaylist, newPlaylist, logger);

      expect(newPlaylist.playlistParsingError).to.be.null;
      expect(newPlaylist).to.include({
        startSN: 28,
        startCC: 1,
        endCC: 5,
      });

      const mergedSequence = getFragmentSequenceNumbers(newPlaylist);
      expect(mergedSequence).to.equal('28-2,29-3,30-3,31-4,32-5');
    });

    it('aligns discontinuities based on media sequence number (#7163)', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="getMP4InitFragment.mp4"
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:25.166Z
#EXTINF:1.875,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821492057832144523283530704043374
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:27.155Z
#EXTINF:1.73,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821497009592301664805164162363767
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:28.696Z
#EXTINF:1.698,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821501961352458806326677392019605
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:30.387Z
#EXTINF:1.742,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821506913112615947848230969811191
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:32.335Z
#EXTINF:1.685,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821511864872773089369853347903342`;
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="getMP4InitFragment.mp4"
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:27.155Z
#EXTINF:1.73,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821497009592301664805164162363767
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:28.696Z
#EXTINF:1.698,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821501961352458806326677392019605
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:30.387Z
#EXTINF:1.742,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821506913112615947848230969811191
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:32.335Z
#EXTINF:1.685,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821511864872773089369853347903342
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2025-04-08T14:20:33.806Z
#EXTINF:1.677,
getMP4MediaFragment.mp4?FragmentNumber=91343852333398821516816632930230891347979802607`;
      const oldPlaylist = parseLevelPlaylist(playlist1);
      const newPlaylist = parseLevelPlaylist(playlist2);

      expect(oldPlaylist).to.include({
        startSN: 0,
        startCC: 0,
        endCC: 5,
      });
      expect(newPlaylist).to.include({
        startSN: 1,
        startCC: 0,
        endCC: 5,
      });

      mergeDetails(oldPlaylist, newPlaylist, logger);

      expect(newPlaylist.playlistParsingError).to.be.null;
      expect(newPlaylist).to.include({
        startSN: 1,
        startCC: 1,
        endCC: 6,
      });

      const mergedSequence = getFragmentSequenceNumbers(newPlaylist);
      expect(mergedSequence).to.equal('1-2,2-3,3-4,4-5,5-6');
    });
  });

  describe('updateFragPTSDTS', function () {
    const segmentCount = 40;
    const buildPlaylist = () => {
      let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:3
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MEDIA-SEQUENCE:100
`;
      for (let i = 0; i < segmentCount; i++) {
        if (i === 20) {
          m3u8 += '#EXT-X-DISCONTINUITY\n';
        }
        m3u8 += `#EXTINF:6,\nsegment${i}.ts\n`;
      }
      return parseLevelPlaylist(m3u8 + '#EXT-X-ENDLIST');
    };
    // Buffers a fragment the way stream controllers do: one update per elementary stream
    const bufferFragment = (
      details: LevelDetails,
      index: number,
      jitter: number,
    ) => {
      const frag = details.fragments[index];
      const startPTS = frag.start + jitter;
      updateFragPTSDTS(
        details,
        frag,
        startPTS,
        startPTS + 6.02 + jitter,
        startPTS,
        startPTS + 6.02 + jitter,
        false,
        logger,
      );
      updateFragPTSDTS(
        details,
        frag,
        startPTS + 0.01,
        startPTS + 5.98,
        startPTS + 0.01,
        startPTS + 5.98,
        false,
        logger,
      );
    };
    const timing = (details: LevelDetails) =>
      details.fragments.map((f) => [f.start, f.duration]);

    it('aligns fragments as a walk over every fragment would, in any buffering order', function () {
      const details = buildPlaylist();
      const reference = withCounter(buildPlaylist());
      // sequential, seek ahead, seek back, across the discontinuity, last and first segment
      const order = [5, 6, 7, 8, 30, 31, 32, 2, 3, 21, 20, 19, 39, 0, 10, 9];
      order.forEach((index, step) => {
        const jitter = ((step * 7) % 5) * 0.013 - 0.02;
        bufferFragment(details, index, jitter);
        // the reference's markers never hold, so every reference update walks all fragments
        fragmentTimingChanged(reference);
        bufferFragment(reference, index, jitter);
        expect(timing(details), `after buffering index ${index}`).to.deep.equal(
          timing(reference),
        );
      });
      expect(details.fragmentMarks?.alignedSN).to.equal(109);
    });

    it('stops aligning at fragments a previous alignment already positioned', function () {
      const details = buildPlaylist();
      bufferFragment(details, 10, 0.03);
      const first = details.fragments[0];
      const last = details.fragments[segmentCount - 1];
      const firstStart = sinon.spy(first, 'setStart');
      const lastStart = sinon.spy(last, 'setStart');
      bufferFragment(details, 11, 0.01);
      bufferFragment(details, 12, -0.01);
      expect(firstStart).to.not.have.been.called;
      expect(lastStart).to.have.been.called;
      // Media timing that matches the last alignment leaves every other fragment as it is
      const frag = details.fragments[13];
      const update = () =>
        updateFragPTSDTS(
          details,
          frag,
          frag.start,
          frag.start + 6,
          frag.start,
          frag.start + 6,
          false,
          logger,
        );
      update();
      firstStart.resetHistory();
      lastStart.resetHistory();
      update();
      expect(firstStart).to.not.have.been.called;
      expect(lastStart).to.not.have.been.called;
    });

    it('walks every fragment again after an app moves a fragment with setStart or setDuration', function () {
      ['setStart', 'setDuration'].forEach((setter) => {
        // `reference` walks every fragment: its counter changes before each walk
        const [details, reference] = [buildPlaylist(), buildPlaylist()];
        withCounter(reference);
        const run = (d: LevelDetails, full: boolean) => {
          const update = (sn: number, jitter: number) => {
            if (full) {
              fragmentTimingChanged(d);
            }
            bufferFragment(d, sn, jitter);
          };
          update(10, 0.03);
          update(11, 0.01);
          const moved = d.fragments[2];
          if (setter === 'setStart') {
            moved.setStart(moved.start + 1);
          } else {
            moved.setDuration(moved.duration + 1);
          }
          const firstStart = sinon.spy(d.fragments[0], 'setStart');
          update(13, 0);
          // The walk reaches the first fragment
          expect(firstStart, setter).to.have.been.called;
          return d.fragments.map((f) => [f.start, f.duration]);
        };
        expect(run(details, false), setter).to.deep.equal(run(reference, true));
      });
    });

    // Live playlist updates and buffered fragments, each checked against a reference that walks every fragment.
    // After a delta update that carries the last alignment over, a walk over every fragment from the fragment it
    // started from must change nothing.
    const runLiveUpdates = (o: {
      muxed: boolean;
      extinf: number;
      zeroDuration?: number[];
      updates: [number, number, number, number[]][];
    }) => {
      const livePlaylist = (msn: number, skipped: number, last: number) => {
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:7
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        for (let sn = msn + skipped; sn <= last; sn++) {
          const extinf = o.zeroDuration?.includes(sn) ? 0 : o.extinf;
          m3u8 += `#EXTINF:${extinf},\nsegment${sn}.ts\n`;
        }
        return parseLevelPlaylist(m3u8);
      };
      const buffer = (details: LevelDetails, sn: number, jitter: number) => {
        const frag = details.fragments[sn - details.startSN];
        const start = frag.start + jitter;
        // a segment without duration has no media duration either
        const end = frag.duration ? start + frag.duration + 0.02 : start;
        updateFragPTSDTS(details, frag, start, end, start, end, false, logger);
        if (o.muxed) {
          // the second elementary stream of a muxed segment starts and ends slightly differently
          updateFragPTSDTS(
            details,
            frag,
            start + 0.011,
            end - 0.023,
            start + 0.011,
            end - 0.023,
            false,
            logger,
          );
        }
      };
      let details: LevelDetails | undefined;
      let reference: LevelDetails | undefined;
      const referenceTiming = { changes: 0 };
      const carried: (number | undefined)[] = [];
      o.updates.forEach(([msn, skipped, last, buffered], step) => {
        const next = livePlaylist(msn, skipped, last);
        const nextReference = withCounter(
          livePlaylist(msn, skipped, last),
          referenceTiming,
        );
        if (details && reference) {
          mergeDetails(details, next, logger);
          fragmentTimingChanged(reference);
          mergeDetails(reference, nextReference, logger);
          expect(next.deltaUpdateFailed).to.equal(false);
          carried.push(next.fragmentMarks?.alignedSN);
          if (next.fragmentMarks?.alignedSN !== undefined) {
            // Fragments after alignedEndSN were listed by the update: the alignment did not position them
            const end =
              next.fragmentMarks?.alignedEndSN === undefined
                ? next.fragments.length
                : next.fragmentMarks?.alignedEndSN - next.startSN + 1;
            const before = timing(next).slice(0, end);
            const anchor =
              next.fragments[next.fragmentMarks?.alignedSN - next.startSN];
            fragmentTimingChanged(next);
            alignSliding(next, anchor, 0);
            expect(
              timing(next).slice(0, end),
              `walk after update ${step}`,
            ).to.deep.equal(before);
          }
        }
        details = next;
        reference = nextReference;
        buffered.forEach((sn, i) => {
          const jitter = ((step + i) % 3) * 0.0111 - 0.0103;
          buffer(details!, sn, jitter);
          fragmentTimingChanged(reference!);
          buffer(reference!, sn, jitter);
          expect(
            timing(details!),
            `after buffering ${sn} of update ${step}`,
          ).to.deep.equal(timing(reference!));
        });
      });
      return carried;
    };
    // [media sequence, skipped segments, last sn] of each update, then the fragments buffered after it
    const liveUpdates: [number, number, number, number[]][] = [
      [0, 0, 29, [3, 4, 5]],
      [1, 25, 30, [6, 7]],
      [2, 25, 31, [8, 28]],
      [3, 24, 32, [9]],
      [4, 25, 33, [10, 11]],
      // seek back below the last alignment, then ahead of it again
      [5, 25, 34, [7]],
      [6, 25, 35, [13]],
    ];

    it('keeps the last alignment across delta updates that skip the fragment it started from', function () {
      const carried = runLiveUpdates({
        muxed: false,
        extinf: 6,
        updates: liveUpdates,
      });
      // The first two delta updates carry the last alignment over. From the third on, segment 28 has PTS (listed or
      // skipped), so each update aligns from it as a full merge does.
      expect(carried).to.deep.equal([5, 7, 28, 28, 28, 28]);
    });

    it('places segments after a carried alignment exactly, with durations that do not add up exactly in floating point', function () {
      const carried = runLiveUpdates({
        muxed: false,
        extinf: 2.002,
        updates: liveUpdates,
      });
      expect(carried).to.deep.equal([5, 7, 28, 28, 28, 28]);
    });

    it('keeps the last alignment of muxed segments (two elementary streams each) across delta updates', function () {
      const carried = runLiveUpdates({
        muxed: true,
        extinf: 3.003,
        updates: liveUpdates,
      });
      expect(carried).to.deep.equal([5, 7, 28, 28, 28, 28]);
    });

    it('walks only the listed segments when a delta update aligns from one of them', function () {
      const live = (msn: number, skipped: number, last: number) => {
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:7
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=2000
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        for (let sn = msn + skipped; sn <= last; sn++) {
          m3u8 += `#EXTINF:2.002,\nsegment${sn}.ts\n`;
        }
        return parseLevelPlaylist(m3u8);
      };
      const buffer = (details: LevelDetails, sn: number) => {
        const frag = details.fragments[sn - details.startSN];
        const start = frag.start + 0.013;
        updateFragPTSDTS(
          details,
          frag,
          start,
          start + 2.021,
          start,
          start + 2.021,
          false,
          logger,
        );
      };
      const details = live(0, 0, 199);
      const reference = withCounter(live(0, 0, 199));
      buffer(details, 197);
      buffer(reference, 197);
      const next = live(1, 195, 200);
      const nextReference = withCounter(
        live(1, 195, 200),
        reference.fragmentTiming,
      );
      const skipped = details.fragments[1];
      const setStart = sinon.spy(skipped, 'setStart');
      const setDuration = sinon.spy(skipped, 'setDuration');
      mergeDetails(details, next, logger);
      fragmentTimingChanged(reference);
      mergeDetails(reference, nextReference, logger);
      expect(next.fragments[0]).to.equal(skipped);
      expect(setStart).to.not.have.been.called;
      expect(setDuration).to.not.have.been.called;
      expect(next.fragmentMarks?.alignedSN).to.equal(197);
      expect(timing(next)).to.deep.equal(timing(nextReference));
    });

    it('aligns like a walk over every fragment after a fragment loaded at 0 keeps its start', function () {
      const live = (msn: number, skipped: number, last: number) => {
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:7
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        for (let sn = msn + skipped; sn <= last; sn++) {
          m3u8 += `#EXTINF:6,\nsegment${sn}.ts\n`;
        }
        return parseLevelPlaylist(m3u8);
      };
      const load = (details: LevelDetails, frag: MediaFragment, pts: number) =>
        updateFragPTSDTS(
          details,
          frag,
          pts,
          pts + 6.01,
          pts,
          pts + 6.01,
          false,
          logger,
        );
      const run = (carry: boolean) => {
        const details = live(0, 0, 29);
        load(details, details.fragments[10], 1060);
        // segment 25 of a delta playlist parsed before it was merged starts at 0, and keeps that start when loaded
        const unmerged = live(20, 5, 29).fragments[5];
        expect(unmerged.start).to.equal(0);
        load(details, unmerged, 1150);
        expect(details.fragments[25]).to.equal(unmerged);
        load(details, details.fragments[28], 1168);
        if (!carry) {
          fragmentTimingChanged(details);
        }
        // segment 28 is listed with PTS, segment 25 is skipped
        const next = live(1, 26, 30);
        mergeDetails(details, next, logger);
        return next;
      };
      const next = run(true);
      expect(next.fragments[24].start).to.equal(1150);
      expect(timing(next)).to.deep.equal(timing(run(false)));
    });

    it('carries the last alignment over without positioning listed segments when the previous playlist misses the first one', function () {
      const live = (msn: number, skipped: number, last: number) => {
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:7
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200,CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3
#EXT-X-PART-INF:PART-TARGET=1
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        for (let sn = msn + skipped; sn <= last; sn++) {
          m3u8 += `#EXTINF:6,\nsegment${sn}.ts\n`;
        }
        return parseLevelPlaylist(
          `${m3u8}#EXT-X-PART:DURATION=1,URI="segment${last + 1}.0.ts",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="segment${last + 1}.1.ts"
`,
        );
      };
      const run = (carry: boolean) => {
        const details = live(0, 0, 29);
        // the first part of the fragment hint sets its start PTS: the hint joins the fragments
        const hint = details.fragmentHint!;
        hint.startPTS = hint.maxStartPTS = hint.startDTS = hint.start + 0.01;
        hint.setStart(hint.startPTS);
        alignSliding(details, hint, 0);
        expect(details.fragments[30]).to.equal(hint);
        expect(details.fragmentMarks?.alignedSN).to.equal(30);
        if (!carry) {
          fragmentTimingChanged(details);
        }
        const next = live(1, 30, 31);
        mergeDetails(details, next, logger);
        expect(next.playlistParsingError).to.be.null;
        expect(next.deltaUpdateFailed).to.equal(false);
        return next;
      };
      const next = run(true);
      expect([
        next.fragmentMarks?.alignedSN,
        next.fragmentMarks?.alignedEndSN,
      ]).to.deep.equal([30, 30]);
      // Segment 31 keeps the start the merge gives it, as without the carried alignment
      expect(timing(next)).to.deep.equal(timing(run(false)));
      expect(next.fragments[30].start).to.equal(216.01);
    });

    it('aligns like a walk over every fragment when a carried segment with PTS has no duration', function () {
      const carried = runLiveUpdates({
        muxed: false,
        extinf: 6,
        zeroDuration: [29],
        updates: [
          [0, 0, 29, [3, 4, 5, 27, 29]],
          // 27 and 29 are carried with PTS; 29 has no duration, so 27 is the fragment merged PTS aligns from
          [1, 25, 30, [6]],
          [2, 25, 31, [7, 30]],
        ],
      });
      expect(carried).to.deep.equal([27, 27]);
    });

    it('aligns like a walk over every fragment when parts set the start of a fragment', function () {
      const build = () => buildPlaylist();
      const details = build();
      const reference = withCounter(build());
      [5, 6, 30, 4].forEach((index, step) => {
        [details, reference].forEach((d) => {
          if (d === reference) {
            fragmentTimingChanged(d);
          }
          // the first part of a fragment sets its start PTS before the whole fragment is parsed
          const frag = d.fragments[index];
          const startPTS = frag.start + 0.013 * step;
          frag.startPTS = frag.maxStartPTS = startPTS;
          frag.startDTS = startPTS;
          frag.setStart(startPTS);
          alignSliding(d, frag, 0);
        });
        expect(timing(details), `after part of index ${index}`).to.deep.equal(
          timing(reference),
        );
      });
    });

    // Live playlist with a discontinuity before each sn in `discos`, the first `skipped` segments replaced by EXT-X-SKIP
    const deltaPlaylist = (
      msn: number,
      skipped: number,
      last: number,
      extinf = 6,
      discos: number[] = [],
    ) => {
      let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:7
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:${msn}
#EXT-X-DISCONTINUITY-SEQUENCE:${discos.filter((sn) => sn <= msn).length}
`;
      if (skipped) {
        m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
      }
      for (let sn = msn + skipped; sn <= last; sn++) {
        if (discos.includes(sn) && sn > msn) {
          m3u8 += '#EXT-X-DISCONTINUITY\n';
        }
        m3u8 += `#EXTINF:${extinf},\nsegment${sn}.ts\n`;
      }
      return parseLevelPlaylist(m3u8);
    };
    const loadAfterStart = (details: LevelDetails, sn: number) => {
      const frag = details.fragments[sn - details.startSN];
      const start = frag.start + 0.01;
      updateFragPTSDTS(
        details,
        frag,
        start,
        start + 6.02,
        start,
        start + 6.02,
        false,
        logger,
      );
    };
    // Expected timing in the tests below is what the merge and alignment walks over every fragment give
    // (hls.js before alignments were bounded).

    it('moves skipped segments with PTS back to their startPTS after sliding moved them', function () {
      const details = deltaPlaylist(100, 0, 129, 6, [104]);
      [101, 102, 103].forEach((sn) => loadAfterStart(details, sn));
      // alignStream on details already aligned (alignDiscontinuities, alignMediaPlaylistByPDT)
      addSliding(details, 2.5);
      loadAfterStart(details, 104);
      const next = deltaPlaylist(101, 5, 130, 6, [104]);
      mergeDetails(details, next, logger);
      expect(
        next.fragments
          .slice(0, 5)
          .map((f) => [f.sn, f.start, f.startPTS ?? null, f.duration]),
      ).to.deep.equal([
        [101, 6.01, 6.01, 6.029999999999999],
        [102, 12.04, 12.04, 6.030000000000001],
        [103, 18.07, 18.07, 8.530000000000001],
        [104, 26.6, 26.6, 6.020000000000003],
        [105, 32.620000000000005, null, 6],
      ]);
    });

    it('aligns the previous playlist over every fragment after a failed delta update changed fragments they share', function () {
      const details = deltaPlaylist(0, 0, 29);
      [20, 21, 22].forEach((sn) => loadAfterStart(details, sn));
      // 30..44 are not in the previous playlist: the update fails, and the previous playlist stays current
      const failed = deltaPlaylist(20, 25, 50);
      mergeDetails(details, failed, logger);
      expect(failed.deltaUpdateFailed).to.equal(true);
      loadAfterStart(details, 23);
      expect(
        details.fragments.slice(19, 25).map((f) => [f.sn, f.start, f.duration]),
      ).to.deep.equal([
        [19, 114.01, 6],
        [20, 120.01, 6.030000000000001],
        [21, 126.04, 6.029999999999987],
        [22, 132.07, 6.030000000000001],
        [23, 138.1, 6.02000000000001],
        [24, 144.12, 6],
      ]);
    });

    it('aligns over every fragment after PTS reached a fragment it shares through the previous playlist', function () {
      const loadAt = (details: LevelDetails, sn: number, offset: number) => {
        const frag = details.fragments[sn - details.startSN];
        const start = frag.start + offset;
        updateFragPTSDTS(
          details,
          frag,
          start,
          start + 6.02,
          start,
          start + 6.02,
          false,
          logger,
        );
      };
      const details = deltaPlaylist(0, 0, 29);
      loadAt(details, 5, 0.01);
      loadAt(details, 6, 0.01);
      const next = deltaPlaylist(1, 25, 30);
      mergeDetails(details, next, logger);
      expect(next.fragmentMarks?.alignedSN).to.equal(6);
      // An audio segment loaded from the previous playlist goes on to it (levels[id].details) after the update
      // replaced it as the audio track's details: segment 10 is skipped, so both hold it
      expect(next.fragments[9]).to.equal(details.fragments[10]);
      loadAt(details, 10, 0.3);
      loadAt(next, 8, 0.02);
      expect(
        next.fragments.slice(23).map((f) => [f.sn, f.start, f.duration]),
      ).to.deep.equal([
        [24, 144.38, 6],
        [25, 150.38, 6],
        [26, 156.38, 6],
        [27, 162.38, 6],
        [28, 168.38, 6],
        [29, 174.38, 6],
        [30, 180.38, 6],
      ]);
    });

    it('leaves listed segments where the merge places them after a carried alignment from part of a fragment', function () {
      const details = deltaPlaylist(0, 0, 29, 2.002);
      // the first part of segment 5 sets its start PTS; no fragment has an end PTS
      const frag = details.fragments[5];
      const startPTS = frag.start + 0.013;
      frag.startPTS = frag.maxStartPTS = frag.startDTS = startPTS;
      frag.setStart(startPTS);
      alignSliding(details, frag, 0);
      const next = deltaPlaylist(1, 25, 30, 2.002);
      mergeDetails(details, next, logger);
      expect([
        next.fragmentMarks?.alignedSN,
        next.fragmentMarks?.alignedEndSN,
      ]).to.deep.equal([5, 25]);
      // the merge places listed segments from the previous playlist's start of segment 26
      expect(
        next.fragments.slice(24).map((f) => [f.sn, f.start]),
      ).to.deep.equal([
        [25, 50.06300000000001],
        [26, 52.06500000000001],
        [27, 54.067000000000014],
        [28, 56.06900000000001],
        [29, 58.07100000000001],
        [30, 60.07300000000001],
      ]);
    });

    it('walks every fragment again after sliding is added', function () {
      const details = buildPlaylist();
      bufferFragment(details, 10, 0.03);
      expect(details.fragmentMarks?.alignedSN).to.equal(110);
      addSliding(details, 5);
      const first = details.fragments[0];
      const firstStart = sinon.spy(first, 'setStart');
      bufferFragment(details, 11, 0.01);
      expect(firstStart).to.have.been.called;
    });

    it('aligns like a walk over every fragment after a fragment of other details was aligned against these', function () {
      const run = (bounded: boolean) => {
        const details = buildPlaylist();
        const other = buildPlaylist();
        bufferFragment(details, 10, 0.03);
        bufferFragment(other, 10, 0.03);
        // A fragment of the other details is buffered against these: it moves in both
        const moved = other.fragments[25];
        updateFragPTSDTS(
          details,
          moved,
          moved.start + 0.5,
          moved.start + 6.5,
          moved.start + 0.5,
          moved.start + 6.5,
          false,
          logger,
        );
        if (!bounded) {
          fragmentTimingChanged(other);
        }
        bufferFragment(other, 11, 0.01);
        return timing(other);
      };
      expect(run(true)).to.deep.equal(run(false));
    });

    it('aligns like a walk over every fragment when a delta update holds a part-loaded fragment hint twice', function () {
      const header = (msn: number) => `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,PART-HOLD-BACK=3
#EXT-X-PART-INF:PART-TARGET=1
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
      const segment = (sn: number) => `#EXTINF:4,\ns${sn}.m4s\n`;
      const hint = (sn: number) =>
        `#EXT-X-PART:DURATION=1,URI="s${sn}.0.m4s",INDEPENDENT=YES\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="s${sn}.1.m4s"\n`;
      let playlist = header(100);
      for (let sn = 100; sn <= 105; sn++) {
        playlist += segment(sn);
      }
      const details = parseLevelPlaylist(playlist + hint(106));
      const frag = details.fragments[5];
      updateFragPTSDTS(
        details,
        frag,
        20.01,
        24.02,
        20.01,
        24.02,
        false,
        logger,
      );
      // The first part of the fragment hint is loaded: alignment places the hint in the fragments too
      const fragmentHint = details.fragmentHint!;
      fragmentHint.startPTS = fragmentHint.maxStartPTS = 24.03;
      fragmentHint.startDTS = 24.03;
      fragmentHint.setStart(24.03);
      alignSliding(details, fragmentHint, 0);
      expect(details.fragments[6]).to.equal(fragmentHint);
      adjustSlidingStart(0.05, details);
      updateFragPTSDTS(
        details,
        frag,
        20.01,
        24.02,
        20.01,
        24.02,
        false,
        logger,
      );
      // The update skips 101 to 107: the merge fills two of them with the hint
      const update = parseLevelPlaylist(
        header(101) +
          '#EXT-X-SKIP:SKIPPED-SEGMENTS=7\n' +
          segment(108) +
          segment(109) +
          hint(110),
      );
      mergeDetails(details, update, logger);
      expect(update.fragments[5]).to.equal(update.fragments[6]);
      // The hint finishes loading
      updateFragPTSDTS(
        update,
        fragmentHint,
        24.03,
        28,
        24.03,
        28,
        false,
        logger,
      );
      // The timing a walk over every fragment gives
      expect(
        update.fragments.map((f) => [f.sn, f.start, f.duration]),
      ).to.deep.equal([
        [101, 4.010000000000002, 4],
        [102, 8.010000000000002, 4],
        [103, 12.010000000000002, 4],
        [104, 16.01, 4],
        [105, 20.01, 4.02],
        [106, 24.03, 0],
        [106, 24.03, 0],
        [108, 24.03, 4],
        [109, 28.03, 4],
      ]);
    });

    it('aligns like a walk over every fragment when a delta update holds a fragment hint after its own sequence number', function () {
      const header = (msn: number) => `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,PART-HOLD-BACK=3
#EXT-X-PART-INF:PART-TARGET=1
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
      const segments = (from: number, to: number) => {
        let text = '';
        for (let sn = from; sn <= to; sn++) {
          text += `#EXTINF:4,\ns${sn}.m4s\n`;
        }
        return text;
      };
      const hint = (sn: number) =>
        `#EXT-X-PART:DURATION=1,URI="s${sn}.0.m4s",INDEPENDENT=YES\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="s${sn}.1.m4s"\n`;
      const load = (
        details: LevelDetails,
        frag: MediaFragment,
        start: number,
        end: number,
      ) =>
        updateFragPTSDTS(details, frag, start, end, start, end, false, logger);
      const details = parseLevelPlaylist(
        header(100) + segments(100, 104) + hint(105),
      );
      load(details, details.fragments[4], 16.01, 20.02);
      // Segment 105 of a later playlist is timed against these details: it goes after their last segment, and the
      // fragment hint keeps sequence number 105
      const later = parseLevelPlaylist(
        header(100) + segments(100, 105) + hint(106),
      );
      load(details, later.fragments[5], 20.03, 24.01);
      expect(details.fragments[5]).to.equal(later.fragments[5]);
      // The update skips 101 to 106: the merge fills 106 with the hint
      const update = parseLevelPlaylist(
        header(101) +
          '#EXT-X-SKIP:SKIPPED-SEGMENTS=6\n' +
          segments(107, 108) +
          hint(109),
      );
      mergeDetails(details, update, logger);
      const fragmentHint = details.fragmentHint!;
      expect(update.fragments[5]).to.equal(fragmentHint);
      load(update, update.fragments[6], 28.1, 32.1);
      // The hint loads (two elementary streams): alignment also places it at 105
      load(update, fragmentHint, 24.02, 28);
      load(update, fragmentHint, 24.03, 28.05);
      // The timing a walk over every fragment gives
      expect(
        update.fragments.map((f) => [f.sn, f.start, f.duration]),
      ).to.deep.equal([
        [101, 4.010000000000002, 4],
        [102, 8.010000000000002, 4],
        [103, 12.010000000000002, 4],
        [104, 16.01, 8.009999999999998],
        [105, 24.02, 4.080000000000002],
        [105, 24.02, 4.080000000000002],
        [107, 28.1, 4],
        [108, 32.1, 4],
      ]);
    });

    it('aligns like a walk over every fragment when details holding a fragment hint after its own sequence number are merged into again', function () {
      const header = (msn: number) => `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,PART-HOLD-BACK=3
#EXT-X-PART-INF:PART-TARGET=1
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
      const segments = (from: number, to: number) => {
        let text = '';
        for (let sn = from; sn <= to; sn++) {
          text += `#EXTINF:4,\ns${sn}.m4s\n`;
        }
        return text;
      };
      const hint = (sn: number) =>
        `#EXT-X-PART:DURATION=1,URI="s${sn}.0.m4s",INDEPENDENT=YES\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="s${sn}.1.m4s"\n`;
      const load = (
        details: LevelDetails,
        frag: MediaFragment,
        start: number,
        end: number,
      ) =>
        updateFragPTSDTS(details, frag, start, end, start, end, false, logger);
      const details = parseLevelPlaylist(
        header(100) + segments(100, 104) + hint(105),
      );
      load(details, details.fragments[4], 16.01, 20.02);
      const later = parseLevelPlaylist(
        header(100) + segments(100, 105) + hint(106),
      );
      load(details, later.fragments[5], 20.03, 24.01);
      // The update skips 101 to 106: the merge fills 106 with the hint
      const update = parseLevelPlaylist(
        header(101) +
          '#EXT-X-SKIP:SKIPPED-SEGMENTS=6\n' +
          segments(107, 108) +
          hint(109),
      );
      mergeDetails(details, update, logger);
      const fragmentHint = details.fragmentHint!;
      expect(update.fragments[5]).to.equal(fragmentHint);
      // Merged into again from details without a fragment hint: the hint stays after its own sequence number
      mergeDetails(
        parseLevelPlaylist(header(95) + segments(95, 105)),
        update,
        logger,
      );
      expect(update.fragments[5]).to.equal(fragmentHint);
      load(update, update.fragments[6], 28.1, 32.1);
      load(update, fragmentHint, 24.02, 28);
      load(update, fragmentHint, 24.03, 28.05);
      // The timing a walk over every fragment gives
      expect(
        update.fragments.map((f) => [f.sn, f.start, f.duration]),
      ).to.deep.equal([
        [101, 4.010000000000002, 4],
        [102, 8.010000000000002, 4],
        [103, 12.010000000000002, 4],
        [104, 16.01, 8.009999999999998],
        [105, 24.02, 4.080000000000002],
        [105, 24.02, 4.080000000000002],
        [107, 28.1, 4],
        [108, 32.1, 4],
      ]);
    });

    it('positions skipped segments like a full merge after details merged into twice moved off their startPTS', function () {
      const live = (msn: number, skipped: number, last: number) => {
        let m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=200
#EXT-X-MEDIA-SEQUENCE:${msn}
`;
        if (skipped) {
          m3u8 += `#EXT-X-SKIP:SKIPPED-SEGMENTS=${skipped}\n`;
        }
        for (let sn = msn + skipped; sn <= last; sn++) {
          m3u8 += `#EXTINF:6,\nl${sn}.m4s\n`;
        }
        return parseLevelPlaylist(m3u8);
      };
      const load = (
        details: LevelDetails,
        frag: MediaFragment,
        start: number,
      ) =>
        updateFragPTSDTS(
          details,
          frag,
          start,
          start + frag.duration,
          start,
          start + frag.duration,
          false,
          logger,
        );
      const previous = live(100, 0, 112);
      load(previous, previous.fragments[5], 30.5);
      const details = live(101, 0, 113);
      mergeDetails(previous, details, logger);
      // A timeline offset is applied again, as the playlist controller does: every start moves off its startPTS
      const offset = (d: LevelDetails) => {
        d.appliedTimelineOffset = 3;
        d.fragments.forEach((f) => f.setStart(f.playlistOffset + 3));
      };
      fragmentTimingChanged(details);
      offset(details);
      // Merged into again from details without PTS
      const other = live(101, 0, 113);
      offset(other);
      mergeDetails(other, details, logger);
      load(details, details.fragments[12], details.fragments[12].start);
      const update = live(102, 9, 114);
      mergeDetails(details, update, logger);
      // The timing a merge that intersects every skipped segment gives
      expect(
        update.fragments.map((f) => [f.sn, f.start, f.duration]),
      ).to.deep.equal([
        [102, 12.5, 6],
        [103, 18.5, 6],
        [104, 24.5, 6],
        [105, 30.5, 2.5],
        [106, 33, 6],
        [107, 39, 6],
        [108, 45, 6],
        [109, 51, 6],
        [110, 57, 6],
        [111, 63, 6],
        [112, 69, 6],
        [113, 75, 6],
        [114, 81, 6],
      ]);
    });
  });

  describe('computeReloadInterval', function () {
    let sandbox;
    beforeEach(function () {
      sandbox = sinon.createSandbox();
      sandbox.stub(performance, 'now').returns(0);
    });

    afterEach(function () {
      sandbox.restore();
    });

    it('returns the targetduration of the new level if available', function () {
      const newPlaylist = generatePlaylist([3, 4], 0, 6);
      newPlaylist.targetduration = 5;
      newPlaylist.updated = true;
      const actual = computeReloadInterval(newPlaylist);
      expect(actual).to.equal(5000);
    });

    it('halves the reload interval if the playlist contains the same segments', function () {
      const newPlaylist = generatePlaylist([1, 2]);
      newPlaylist.updated = false;
      newPlaylist.targetduration = 5;
      const actual = computeReloadInterval(newPlaylist);
      expect(actual).to.equal(2500);
    });

    it('rounds the reload interval', function () {
      const newPlaylist = generatePlaylist([3, 4], 0, 10);
      newPlaylist.targetduration = 5.9999;
      newPlaylist.updated = true;
      const actual = computeReloadInterval(newPlaylist);
      expect(actual).to.equal(6000);
    });

    it('returns a minimum of half the target duration', function () {
      const newPlaylist = generatePlaylist([3, 4]);
      newPlaylist.targetduration = 5;
      newPlaylist.updated = false;
      const actual = computeReloadInterval(newPlaylist);
      expect(actual).to.equal(2500);
    });

    it('returns the last fragment duration when distance to live edge is less than or equal to four target durations', function () {
      const newPlaylist = generatePlaylist([3, 4], 0, 2);
      newPlaylist.targetduration = 5;
      newPlaylist.updated = true;
      const actual = computeReloadInterval(newPlaylist, 20000);
      expect(actual).to.equal(5000);
      const actualLow = computeReloadInterval(newPlaylist, 14000);
      expect(actualLow).to.equal(2000);
    });
  });

  describe('main and alternate playlist alignment on live update with discontinuity', function () {
    const mainPlaylist_01 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5428
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-PROGRAM-DATE-TIME:2024-11-20T14:14:59.000Z
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5428.m4s
#EXTINF:2.000,
video_5429.m4s
#EXTINF:2.000,
video_5430.m4s
#EXTINF:2.000,
video_5431.m4s
#EXTINF:2.000,
video_5432.m4s
#EXTINF:2.000,
video_5433.m4s
#EXTINF:2.000,
video_5434.m4s`;

    const mainPlaylist_02 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5438
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-PROGRAM-DATE-TIME:2024-11-20T14:15:53.000Z
#EXT-X-MAP:URI="video_init.mp4"
#EXT-X-DISCONTINUITY
#EXTINF:2.033,
video_5438.m4s
#EXTINF:2.000,
video_5439.m4s
#EXTINF:2.000,
video_5440.m4s
#EXTINF:2.000,
video_5441.m4s`;

    const audioPlaylist_01 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5428
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-PROGRAM-DATE-TIME:2024-11-20T14:14:58.500Z
#EXT-X-MAP:URI="audio_init.mp4"
#EXTINF:2.005,
audio_5428.m4s
#EXTINF:2.005,
audio_5429.m4s
#EXTINF:2.005,
audio_5430.m4s
#EXTINF:1.984,
audio_5431.m4s
#EXTINF:2.005,
audio_5432.m4s
#EXTINF:2.005,
audio_5433.m4s
#EXTINF:2.005,
audio_5434.m4s
#EXTINF:2.005,
audio_5435.m4s`;

    const audioPlaylist_02 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5438
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-PROGRAM-DATE-TIME:2024-11-20T14:15:52.500Z
#EXT-X-MAP:URI="audio_init.mp4"
#EXT-X-DISCONTINUITY
#EXTINF:0.619,
audio_5438.m4s
#EXTINF:1.984,
audio_5439.m4s
#EXTINF:2.005,
audio_5440.m4s
#EXTINF:2.005,
audio_5441.m4s`;

    let hls: HlsTestable;
    let levelInfo: Level;
    let trackInfo: MediaPlaylist;
    let mainDetails1: LevelDetails;
    let mainDetails2: LevelDetails;
    let audioDetails1: LevelDetails;
    let audioDetails2: LevelDetails;

    beforeEach(function () {
      hls = createStreamControllerTestHls();

      mainDetails1 = parseLevelPlaylist(
        mainPlaylist_01,
        'http://example.com/playlist-v.m3u8',
      );
      mainDetails2 = parseLevelPlaylist(
        mainPlaylist_02,
        'http://example.com/playlist-v.m3u8',
      );
      audioDetails1 = parseLevelPlaylist(
        audioPlaylist_01,
        'http://example.com/playlist-a.m3u8',
        PlaylistLevelType.AUDIO,
      );
      audioDetails2 = parseLevelPlaylist(
        audioPlaylist_02,
        'http://example.com/playlist-a.m3u8',
        PlaylistLevelType.AUDIO,
      );

      levelInfo = new Level({
        attrs: new AttrList({}),
        bitrate: 0,
        details: mainDetails1,
        name: '',
        url: '',
      });
      trackInfo = {
        attrs: new AttrList({}) as MediaAttributes,
        autoselect: true,
        bitrate: 0,
        default: true,
        forced: false,
        groupId: '',
        id: 0,
        name: '',
        type: 'AUDIO' as AudioPlaylistType,
        url: '',
      };

      hls.trigger(Events.MANIFEST_PARSED, {
        levels: [levelInfo],
        audioTracks: [trackInfo],
        iframeVariants: [],
        subtitleTracks: [],
        sessionData: null,
        sessionKeys: null,
        firstLevel: 0,
        stats: new LoadStats(),
        audio: true,
        video: true,
        altAudio: true,
      });
      hls.trigger(Events.AUDIO_TRACKS_UPDATED, { audioTracks: [trackInfo] });
    });

    afterEach(function () {
      hls.destroy();
    });

    function levelLoaded(details: LevelDetails, levelInfo: Level) {
      hls.trigger(Events.LEVEL_LOADED, {
        details,
        levelInfo,
        level: 0,
        id: 0,
        stats: new LoadStats(),
        networkDetails: new Response('ok'),
        deliveryDirectives: null,
      });
    }

    function audioTrackLoaded(details: LevelDetails, track: MediaPlaylist) {
      hls.trigger(Events.AUDIO_TRACK_LOADED, {
        details,
        track,
        id: 0,
        groupId: '',
        stats: new LoadStats(),
        networkDetails: new Response('ok'),
        deliveryDirectives: null,
      });
    }

    it('aligns playlist on level update', function () {
      // First main and audio playlist responses
      levelLoaded(mainDetails1, levelInfo);
      audioTrackLoaded(audioDetails1, trackInfo);

      expect(mainDetails1.fragmentStart).to.equal(0);
      expect(audioDetails1.fragmentStart).to.equal(-0.5);
      expect(mainDetails1.totalduration).to.equal(14);
      expect(audioDetails1.totalduration).to.equal(16.019);

      // Seconds main and audio playlist responses
      mergeDetails(mainDetails1, mainDetails2, logger);
      mergeDetails(audioDetails1, audioDetails2, logger);
      expect(audioDetails2.alignedSliding).to.be.false;
      expect(mainDetails2.fragmentStart).to.equal(20.0825);
      expect(audioDetails2.fragmentStart).to.equal(16.0325);

      expect(mainDetails2.startCC).to.equal(31);
      expect(audioDetails2.startCC).to.equal(31);
      expect(mainDetails2.endCC).to.equal(32);
      expect(audioDetails2.endCC).to.equal(32);

      levelLoaded(mainDetails2, levelInfo);
      audioTrackLoaded(audioDetails2, trackInfo);

      expect(audioDetails2.alignedSliding).to.be.true;
      expect(mainDetails2.fragmentStart).to.equal(20.0825);
      expect(audioDetails2.fragmentStart).to.equal(20.0825);

      expect(mainDetails2.playlistParsingError).to.be.null;
      expect(audioDetails2.playlistParsingError).to.be.null;
    });

    it('aligns playlist on track update', function () {
      // First main and audio playlist responses
      audioTrackLoaded(audioDetails1, trackInfo);
      levelLoaded(mainDetails1, levelInfo);

      expect(mainDetails1.fragmentStart).to.equal(0);
      expect(audioDetails1.fragmentStart).to.equal(-0.5);
      expect(mainDetails1.totalduration).to.equal(14);
      expect(audioDetails1.totalduration).to.equal(16.019);

      // Seconds main and audio playlist responses
      mergeDetails(mainDetails1, mainDetails2, logger);
      mergeDetails(audioDetails1, audioDetails2, logger);
      expect(audioDetails2.alignedSliding).to.be.false;
      expect(mainDetails2.fragmentStart).to.equal(20.0825);
      expect(audioDetails2.fragmentStart).to.equal(16.0325);

      audioTrackLoaded(audioDetails2, trackInfo);
      levelLoaded(mainDetails2, levelInfo);

      expect(audioDetails2.alignedSliding).to.be.true;
      expect(mainDetails2.fragmentStart).to.equal(20.0825);
      expect(audioDetails2.fragmentStart).to.equal(20.0825);

      expect(mainDetails2.playlistParsingError).to.be.null;
      expect(audioDetails2.playlistParsingError).to.be.null;
    });
  });

  describe('live alternate audio alignment without PDT or discontinuities (#8236)', function () {
    // Live sliding window of three 2s segments (no PROGRAM-DATE-TIME or DISCONTINUITY tags)
    const livePlaylist = (startSN: number, name: string) => {
      let m3u8 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:${startSN}`;
      for (let sn = startSN; sn < startSN + 3; sn++) {
        m3u8 += `\n#EXTINF:2.000,\n${name}/${sn}.ts`;
      }
      return m3u8;
    };
    const starts = (details: LevelDetails) =>
      details.fragments.map((f) => f.start);

    let hls: HlsTestable;
    let levelInfo: Level;
    let audioTracks: MediaPlaylist[];
    let mainDetails: LevelDetails | undefined;
    let audioDetails: (LevelDetails | undefined)[];

    beforeEach(function () {
      hls = createStreamControllerTestHls();

      levelInfo = new Level({
        attrs: new AttrList({}),
        bitrate: 0,
        name: '',
        url: '',
      });
      audioTracks = ['fr', 'en'].map((name, id) => ({
        attrs: new AttrList({}) as MediaAttributes,
        autoselect: true,
        bitrate: 0,
        default: id === 0,
        forced: false,
        groupId: 'aud',
        id,
        name,
        type: 'AUDIO' as AudioPlaylistType,
        url: '',
      }));
      mainDetails = undefined;
      audioDetails = [];

      hls.trigger(Events.MANIFEST_PARSED, {
        levels: [levelInfo],
        audioTracks,
        iframeVariants: [],
        subtitleTracks: [],
        sessionData: null,
        sessionKeys: null,
        firstLevel: 0,
        stats: new LoadStats(),
        audio: true,
        video: true,
        altAudio: true,
      });
      hls.trigger(Events.AUDIO_TRACKS_UPDATED, { audioTracks });
    });

    afterEach(function () {
      hls.destroy();
    });

    // Main playlist update (merged with the last update like LevelController does before LEVEL_LOADED)
    function loadMain(startSN: number): LevelDetails {
      const details = parseLevelPlaylist(
        livePlaylist(startSN, 'video'),
        'http://example.com/video.m3u8',
      );
      if (mainDetails) {
        mergeDetails(mainDetails, details, logger);
      }
      mainDetails = details;
      hls.trigger(Events.LEVEL_LOADED, {
        details,
        levelInfo,
        level: 0,
        id: 0,
        stats: new LoadStats(),
        networkDetails: new Response('ok'),
        deliveryDirectives: null,
      });
      return details;
    }

    // Audio playlist update (merged with the track's last update like AudioTrackController does before AUDIO_TRACK_LOADED)
    function loadAudio(
      id: number,
      startSN: number,
      mergeWithLastUpdate: boolean = true,
    ): LevelDetails {
      const track = audioTracks[id];
      const details = parseLevelPlaylist(
        livePlaylist(startSN, track.name),
        `http://example.com/${track.name}.m3u8`,
        PlaylistLevelType.AUDIO,
      );
      const lastDetails = audioDetails[id];
      if (lastDetails && mergeWithLastUpdate) {
        mergeDetails(lastDetails, details, logger);
      }
      audioDetails[id] = details;
      hls.trigger(Events.AUDIO_TRACK_LOADED, {
        details,
        track,
        id,
        groupId: 'aud',
        stats: new LoadStats(),
        networkDetails: new Response('ok'),
        deliveryDirectives: null,
      });
      return details;
    }

    // Start on track 0, switch to track 1, and stay on track 1 longer than the live window.
    // Track 1 updates have no PTS (no segments loaded) and must stay aligned with main.
    function switchAwayAndWait() {
      loadMain(0);
      expect(starts(loadAudio(0, 0)), 'fr [0-2]').to.deep.equal([0, 2, 4]);
      for (let sn = 1; sn <= 4; sn++) {
        const mainStarts = starts(loadMain(sn));
        expect(starts(loadAudio(1, sn)), `en [${sn}-${sn + 2}]`).to.deep.equal(
          mainStarts,
        );
      }
    }

    // AudioTrackController merges with the track's last update before AUDIO_TRACK_LOADED.
    // The issue's log shows alignment without it (alignPlaylists aligning with the last loaded track).
    it(`aligns a previously selected track once when switching back to last update merged`, function () {
      switchAwayAndWait();

      const details = loadAudio(0, 4, true);
      expect(starts(details), 'fr [4-6]').to.deep.equal([8, 10, 12]);

      loadMain(5);
      expect(starts(loadAudio(0, 5)), 'fr [5-7]').to.deep.equal([10, 12, 14]);
    });

    it(`aligns a previously selected track once when switching back to unmerged update`, function () {
      switchAwayAndWait();

      const details = loadAudio(0, 4, false);
      expect(starts(details), 'fr [4-6]').to.deep.equal([8, 10, 12]);

      loadMain(5);
      expect(starts(loadAudio(0, 5)), 'fr [5-7]').to.deep.equal([10, 12, 14]);
    });
  });

  describe('Live playlist update errors', function () {
    it('changes the discontinuity sequence of segment between updates', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5428
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5428.m4s
#EXTINF:2.000,
video_5429.m4s
#EXTINF:2.000,
video_5430.m4s
#EXTINF:2.000,
video_5431.m4s`;
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5429
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5429.m4s
#EXTINF:2.000,
video_5430.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_5431.m4s
#EXTINF:2.000,
video_5432.m4s`;
      const details1 = parseLevelPlaylist(playlist1);
      const details2 = parseLevelPlaylist(playlist2);
      mergeDetails(details1, details2, logger);
      expectPlaylistParsingError(
        details2,
        'discontinuity sequence mismatch (31!=32)',
      );
    });

    it('changes the discontinuity sequence of segment between updates without EXT-X-DISCONTINUITY-SEQUENCE', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5428
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5428.m4s
#EXTINF:2.000,
video_5429.m4s
#EXTINF:2.000,
video_5430.m4s
#EXTINF:2.000,
video_5431.m4s`;
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5429
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5429.m4s
#EXTINF:2.000,
video_5430.m4s
#EXT-X-DISCONTINUITY
#EXTINF:2.000,
video_5431.m4s
#EXTINF:2.000,
video_5432.m4s`;
      const details1 = parseLevelPlaylist(playlist1);
      const details2 = parseLevelPlaylist(playlist2);
      mergeDetails(details1, details2, logger);
      expectPlaylistParsingError(
        details2,
        'discontinuity sequence mismatch (0!=1)',
      );
    });

    it('changes the discontinuity sequence of the fragment hint between updates', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.500000
#EXT-X-PART-INF:PART-TARGET=0.500000
#EXT-X-MEDIA-SEQUENCE:2000
#EXT-X-DISCONTINUITY-SEQUENCE:1000
#EXT-X-MAP:URI="init_v1001.m4s"
#EXTINF:6.000,
seg_2000.m4s
#EXTINF:4.000,
seg_2001.m4s
#EXT-X-MAP:URI="init_v1002.m4s"
#EXT-X-PART:DURATION=0.500000,URI="part_2002_0.m4s",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_2002_1.m4s"`;
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.500000
#EXT-X-PART-INF:PART-TARGET=0.500000
#EXT-X-MEDIA-SEQUENCE:2000
#EXT-X-DISCONTINUITY-SEQUENCE:1000
#EXT-X-MAP:URI="init_v1001.m4s"
#EXTINF:6.000,
seg_2000.m4s
#EXTINF:4.000,
seg_2001.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_v1002.m4s"
#EXT-X-PART:DURATION=0.500000,URI="part_2002_0.m4s",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_2002_1.m4s"`;
      const details1 = parseLevelPlaylist(playlist1);
      const details2 = parseLevelPlaylist(playlist2);
      expect(details1.fragmentHint)
        .to.have.property('duration')
        .which.is.greaterThan(0);
      mergeDetails(details1, details2, logger);
      expectPlaylistParsingError(
        details2,
        'discontinuity sequence mismatch (1000!=1001)',
      );
    });

    it('does not error when a hint with no parts gains a discontinuity with a part update', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.500000
#EXT-X-PART-INF:PART-TARGET=0.491000
#EXT-X-MEDIA-SEQUENCE:1993
#EXT-X-DISCONTINUITY-SEQUENCE:996
#EXT-X-MAP:URI="init_1_v997.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:25.132+00:00
#EXTINF:3.989333,
seg_1_1993.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v998.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:29.121+00:00
#EXTINF:6.013967,
seg_1_1994.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:35.135+00:00
#EXTINF:4.039156,
seg_1_1995.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v999.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:39.174+00:00
#EXTINF:6.015989,
seg_1_1996.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:45.190+00:00
#EXTINF:3.989333,
seg_1_1997.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v1000.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:49.179+00:00
#EXTINF:6.013967,
seg_1_1998.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:55.193+00:00
#EXT-X-PART:DURATION=0.487622,URI="part_1_1999_0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487622,URI="part_1_1999_1.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487611,URI="part_1_1999_2.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487622,URI="part_1_1999_3.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487622,URI="part_1_1999_4.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487611,URI="part_1_1999_5.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487622,URI="part_1_1999_6.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.487622,URI="part_1_1999_7.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.138200,URI="part_1_1999_8.m4s",INDEPENDENT=YES
#EXTINF:4.039156,
seg_1_1999.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v1001.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:59.232+00:00
#EXT-X-PART:DURATION=0.490656,URI="part_1_2000_0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_1.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_2.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_3.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_4.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_5.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_6.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_7.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_8.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_9.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_10.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_11.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.128000,URI="part_1_2000_12.m4s",INDEPENDENT=YES
#EXTINF:6.015989,
seg_1_2000.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:32:05.248+00:00
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_1.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_2.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_3.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_4.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_5.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_6.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_7.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.064000,URI="part_1_2001_8.m4s",INDEPENDENT=YES
#EXTINF:3.989333,
seg_1_2001.m4s
#EXT-X-PRELOAD-HINT:TYPE=MAP,URI="init_1_v1002.m4s"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_1_2002_0.m4s"`;
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.500000
#EXT-X-PART-INF:PART-TARGET=0.491000
#EXT-X-MEDIA-SEQUENCE:1993
#EXT-X-DISCONTINUITY-SEQUENCE:996
#EXT-X-MAP:URI="init_1_v997.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:25.132+00:00
#EXTINF:3.989333,
seg_1_1993.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v998.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:29.121+00:00
#EXTINF:6.013967,
seg_1_1994.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:35.135+00:00
#EXTINF:4.039156,
seg_1_1995.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v999.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:39.174+00:00
#EXTINF:6.015989,
seg_1_1996.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:45.190+00:00
#EXTINF:3.989333,
seg_1_1997.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v1000.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:49.179+00:00
#EXTINF:6.013967,
seg_1_1998.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:55.193+00:00
#EXTINF:4.039156,
seg_1_1999.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v1001.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:31:59.232+00:00
#EXT-X-PART:DURATION=0.490656,URI="part_1_2000_0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_1.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_2.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_3.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_4.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_5.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_6.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_7.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_8.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_9.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_10.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2000_11.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.128000,URI="part_1_2000_12.m4s",INDEPENDENT=YES
#EXTINF:6.015989,
seg_1_2000.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:32:05.248+00:00
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_1.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_2.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_3.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_4.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_5.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_6.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.490667,URI="part_1_2001_7.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.064000,URI="part_1_2001_8.m4s",INDEPENDENT=YES
#EXTINF:3.989333,
seg_1_2001.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init_1_v1002.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-08-04T07:32:09.238+00:00
#EXT-X-PART:DURATION=0.487622,URI="part_1_2002_0.m4s",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_1_2002_1.m4s"`;
      const details1 = parseLevelPlaylist(playlist1);
      const details2 = parseLevelPlaylist(playlist2);
      // sn 2002 is hinted with cc 1000 and no parts, and arrives with cc 1001
      expect(details1.fragmentHint).to.include({ sn: 2002, cc: 1000 });
      expect(details1.fragmentHint).to.have.property('duration', 0);
      expect(details2.fragmentHint).to.include({ sn: 2002, cc: 1001 });
      mergeDetails(details1, details2, logger);
      expect(details2.playlistParsingError).to.be.null;
      // The discontinuity found in the update is preserved
      expect(details2.fragmentHint).to.have.property('cc', 1001);
      expect(details2.endCC).to.equal(1001);
      expect(details2.fragments.map((frag) => frag.cc)).to.deep.equal([
        996, 997, 997, 998, 998, 999, 999, 1000, 1000,
      ]);
    });

    it('changes the media sequence of segment between updates', function () {
      const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5428
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5428.m4s
#EXTINF:2.000,
video_5429.m4s
#EXTINF:2.000,
video_5430.m4s
#EXTINF:2.000,
video_5431.m4s`;
      // Media sequence increased by one but two segments removed.
      const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5429
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5430.m4s
#EXTINF:2.000,
video_5431.m4s
#EXTINF:2.000,
video_5431.m4s
#EXTINF:2.000,
video_5432.m4s`;
      const details1 = parseLevelPlaylist(playlist1);
      const details2 = parseLevelPlaylist(playlist2);
      mergeDetails(details1, details2, logger);
      expectPlaylistParsingError(
        details2,
        'media sequence mismatch 5429: http://example.com/video_5430.m4s',
      );
    });
  });

  it('does not error between updates when only the query part of the URI changes', function () {
    const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5428
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5428.m4s?t=1
#EXTINF:2.000,
video_5429.m4s?t=1
#EXTINF:2.000,
video_5430.m4s?t=1
#EXTINF:2.000,
video_5431.m4s?t=1`;
    // Media sequence increased by one but two segments removed.
    const playlist2 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:5429
#EXT-X-DISCONTINUITY-SEQUENCE:31
#EXT-X-MAP:URI="video_init.mp4"
#EXTINF:2.000,
video_5429.m4s?t=2
#EXTINF:2.000,
video_5430.m4s?t=2
#EXTINF:2.000,
video_5431.m4s?t=2
#EXTINF:2.000,
video_5432.m4s?t=2`;
    const details1 = parseLevelPlaylist(playlist1);
    const details2 = parseLevelPlaylist(playlist2);
    details2.fragments[0].base.url += '?base=changed';
    mergeDetails(details1, details2, logger);
    expect(details2.playlistParsingError).to.be.null;
  });

  it('maps dateranges based on latest EXT-X-PROGRAM-DATE-TIME', function () {
    const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-DATERANGE:ID="D0",START-DATE="2025-08-06T15:59:59Z",DURATION=1
#EXT-X-DATERANGE:ID="D1",START-DATE="2025-08-06T16:00:00Z",DURATION=12,SCTE35-CMD=0x00000000
#EXT-X-MAP:URI="hls/20821722-video=2499968.m4s"
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:00:00Z
#EXTINF:4.0, no desc
1.m4s
#EXTINF:4.0, no desc
2.m4s
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:08:00Z
#EXTINF:4.0, no desc
3.m4s
#EXT-X-DATERANGE:ID="D2",START-DATE="2025-08-06T16:00:15Z",PLANNED-DURATION=12,SCTE35-OUT=0x00000000
#EXTINF:4.0, no desc
4.m4s
#EXTINF:4.0, no desc
5.m4s
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:00:20Z
#EXTINF:4.0, no desc
6.m4s
#EXTINF:4.0, no desc
7.m4s
#EXTINF:4.0, no desc
8.m4s
#EXTINF:4.0, no desc
9.m4s`;
    // Media sequence increased by one but two segments removed.
    const playlist2 = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-SKIP:SKIPPED-SEGMENTS=4,RECENTLY-REMOVED-DATERANGES="D0"
#EXTINF:4, no desc
9.m4s
#EXTINF:4, no desc
10.m4s
#EXT-X-DATERANGE:ID="D3",START-DATE="2025-08-06T16:00:59.100Z",DURATION=12,SCTE35-CMD=0x00000000`;
    const details1 = parseLevelPlaylist(playlist1);
    const details2 = parseLevelPlaylist(playlist2);

    expect(details1.playlistParsingError).to.be.null;
    expect(details2.playlistParsingError).to.be.null;

    // First playilst details
    expect(details1).to.include({
      startSN: 1,
      endSN: 9,
      totalduration: 36,
      dateRangeTagCount: 3,
    });
    expect(details1.dateRanges).to.have.keys(['D0', 'D1', 'D2']);
    expect(details1.dateRanges.D0).to.include({
      startTime: -1,
      tagOrder: 0,
    });
    expect(details1.dateRanges.D0?.tagAnchor).to.include({
      sn: 1,
    });
    expect(details1.dateRanges.D1).to.include({
      startTime: 0,
      tagOrder: 1,
    });
    expect(details1.dateRanges.D1?.tagAnchor).to.include({
      sn: 1, // expected to change in details2 after `mergeDetails` when sn: 1 is removed
    });
    expect(details1.dateRanges.D2).to.include({
      startTime: 15,
      tagOrder: 2,
    });
    expect(details1.dateRanges.D2?.tagAnchor).to.include({
      sn: 6,
    });

    // Merged delta playlist with EXT-X-PROGRAM-DATE-TIME removed and DateRange tagAnchors updated
    mergeDetails(details1, details2, logger);

    expect(details2).to.include({
      startSN: 5,
      endSN: 10,
      totalduration: 24,
      dateRangeTagCount: 1,
    });
    expect(details2.dateRanges).to.have.keys(['D1', 'D2', 'D3']);
    expect(details2.dateRanges.D1).to.include({
      startTime: 0,
      tagOrder: 1,
    });
    expect(details2.dateRanges.D1?.tagAnchor).to.include({
      sn: 6,
    });
    expect(details2.dateRanges.D2).to.include({
      startTime: 15,
      tagOrder: 2,
    });
    expect(details2.dateRanges.D2?.tagAnchor).to.include({
      sn: 6,
    });
    expect(details2.dateRanges.D3).to.include({
      startTime: 59.1,
      tagOrder: 2, // Note: tagOrder: 3 is expected (following previous/skipped date-ranges), but not critical.
    });
    expect(details2.dateRanges.D3?.tagAnchor).to.include({
      sn: 6,
    });
  });

  it('merges new dateranges in delta updates with previous details containing no dateranges', function () {
    const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-MAP:URI="hls/20821722-video=2499968.m4s"
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:00:00Z
#EXTINF:4.0, no desc
1.m4s
#EXTINF:4.0, no desc
2.m4s
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:08:00Z
#EXTINF:4.0, no desc
3.m4s
#EXTINF:4.0, no desc
4.m4s
#EXTINF:4.0, no desc
5.m4s
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:00:20Z
#EXTINF:4.0, no desc
6.m4s
#EXTINF:4.0, no desc
7.m4s
#EXTINF:4.0, no desc
8.m4s
#EXTINF:4.0, no desc
9.m4s`;
    // Media sequence increased by one but two segments removed.
    const playlist2 = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-SKIP:SKIPPED-SEGMENTS=4,RECENTLY-REMOVED-DATERANGES="D0"
#EXTINF:4, no desc
9.m4s
#EXTINF:4, no desc
10.m4s
#EXT-X-DATERANGE:ID="D3",START-DATE="2025-08-06T16:00:59.100Z",DURATION=12,SCTE35-CMD=0x00000000`;

    const details1 = parseLevelPlaylist(playlist1);
    const details2 = parseLevelPlaylist(playlist2);

    expect(details1.playlistParsingError).to.be.null;
    expect(details2.playlistParsingError).to.be.null;

    // First playilst details
    expect(details1).to.include({
      startSN: 1,
      endSN: 9,
      totalduration: 36,
      dateRangeTagCount: 0,
    });
    expect(details1.dateRanges).to.be.empty;

    // Merged delta playlist
    mergeDetails(details1, details2, logger);

    expect(details2).to.include({
      startSN: 5,
      endSN: 10,
      totalduration: 24,
      dateRangeTagCount: 1,
    });
    expect(details2.dateRanges).to.have.keys(['D3']);
    expect(details2.dateRanges.D3).to.include({
      startTime: 59.1,
      tagOrder: 0,
    });
    expect(details2.dateRanges.D3?.tagAnchor, 'D3?.tagAnchor').to.include({
      sn: 6,
    });
  });

  it('correctly merges I-FRAMES-ONLY delta playlist updates after segments have been parsed', function () {
    const playlist1 = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:119183650
#EXT-X-VERSION:5
#EXT-X-PART-INF:PART-TARGET=1.10000
#EXT-X-SERVER-CONTROL:PART-HOLD-BACK=3.00000,CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,HOLD-BACK=12
#EXT-X-I-FRAMES-ONLY
#EXT-X-MAP:URI="20260408T080505.m4i"
#EXT-X-KEY:METHOD=NONE
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:16:36.125Z
#EXTINF:4.000,
20260408T181636.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:16:40.125Z
#EXTINF:4.000,
20260408T181640.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:16:44.125Z
#EXTINF:4.000,
20260408T181644.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:16:48.125Z
#EXTINF:4.000,
20260408T181648.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:16:52.125Z
#EXTINF:4.000,
20260408T181652.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:16:56.125Z
#EXTINF:4.000,
20260408T181656.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:00.125Z
#EXTINF:4.000,
20260408T181700.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:04.125Z
#EXTINF:4.000,
20260408T181704.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:08.125Z
#EXTINF:4.000,
20260408T181708.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:12.125Z
#EXTINF:4.000,
20260408T181712.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:16.125Z
#EXTINF:4.000,
20260408T181716.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:20.125Z
#EXTINF:4.000,
20260408T181720.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:24.125Z
#EXTINF:4.000,
20260408T181724.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:28.125Z
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.1.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.2.m4v"
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.3.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.4.m4v"
#EXTINF:4.000,
20260408T181728.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:32.125Z
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.1.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.2.m4v"
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.3.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.4.m4v"
#EXTINF:4.000,
20260408T181732.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:36.125Z
#EXT-X-PART:DURATION=1.00000,URI="20260408T181736.1.m4v",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="20260408T181736.2.m4v"`;
    // Media sequence increased by one but two segments removed.
    const playlist2 = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:119183650
#EXT-X-VERSION:9
#EXT-X-PART-INF:PART-TARGET=1.10000
#EXT-X-SERVER-CONTROL:PART-HOLD-BACK=3.00000,CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=24,HOLD-BACK=12
#EXT-X-I-FRAMES-ONLY
#EXT-X-SKIP:SKIPPED-SEGMENTS=8
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:08.125Z
#EXTINF:4.000,
20260408T181708.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:12.125Z
#EXTINF:4.000,
20260408T181712.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:16.125Z
#EXTINF:4.000,
20260408T181716.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:20.125Z
#EXTINF:4.000,
20260408T181720.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:24.125Z
#EXTINF:4.000,
20260408T181724.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:28.125Z
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.1.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.2.m4v"
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.3.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181728.4.m4v"
#EXTINF:4.000,
20260408T181728.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:32.125Z
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.1.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.2.m4v"
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.3.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181732.4.m4v"
#EXTINF:4.000,
20260408T181732.m4v
#EXT-X-PROGRAM-DATE-TIME:2026-04-08T18:17:36.125Z
#EXT-X-PART:DURATION=1.00000,URI="20260408T181736.1.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181736.2.m4v"
#EXT-X-PART:DURATION=1.00000,URI="20260408T181736.3.m4v",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.00000,URI="20260408T181736.4.m4v"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="20260408T181740.1.m4v"`;

    const details1 = parseLevelPlaylist(playlist1);
    const details2 = parseLevelPlaylist(playlist2);

    expect(details1.playlistParsingError).to.be.null;
    expect(details2.playlistParsingError).to.be.null;

    // First playilst details
    expect(details1).to.include({
      startSN: 119183650,
      endSN: 119183664,
      totalduration: 61,
    });

    const loadedFrag = details1.fragments[13]; // SN 119183663, start=52 in old playlist
    loadedFrag.startPTS = loadedFrag.start; // 52 (13 * 4)
    loadedFrag.endPTS = loadedFrag.start + loadedFrag.duration; // 56

    // Merge delta playlist
    details2.reloaded(details1);
    mergeDetails(details1, details2, logger);

    expect(details2).to.include({
      startSN: 119183650,
      endSN: 119183664,
      totalduration: 64,
    });

    expect(details2.fragments.map((f) => f.start)).to.deep.eq([
      0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56,
    ]);
  });

  it('adds and removed dateranges in delta updates with previous details when all previous dateranges are removed', function () {
    const playlist1 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-MAP:URI="hls/20821722-video=2499968.m4s"
#EXT-X-PROGRAM-DATE-TIME:2025-08-06T16:00:00Z
#EXTINF:4.0, no desc
1.m4s
#EXTINF:4.0, no desc
2.m4s
#EXTINF:4.0, no desc
3.m4s
#EXTINF:4.0, no desc
4.m4s
#EXTINF:4.0, no desc
5.m4s
#EXTINF:4.0, no desc
6.m4s
#EXTINF:4.0, no desc
7.m4s
#EXTINF:4.0, no desc
8.m4s
#EXTINF:4.0, no desc
9.m4s
#EXT-X-DATERANGE:ID="D2",START-DATE="2025-08-06T16:00:15Z",PLANNED-DURATION=12,SCTE35-OUT=0x00000000`;
    // Media sequence increased by one but two segments removed.
    const playlist2 = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-SKIP:SKIPPED-SEGMENTS=4,RECENTLY-REMOVED-DATERANGES="D2"
#EXTINF:4, no desc
9.m4s
#EXTINF:4, no desc
10.m4s
#EXT-X-DATERANGE:ID="D3",START-DATE="2025-08-06T16:00:59.100Z",DURATION=12,SCTE35-CMD=0x00000000`;

    const playlist3 = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-SKIP:SKIPPED-SEGMENTS=4,RECENTLY-REMOVED-DATERANGES="D2"
#EXTINF:4, no desc
10.m4s
#EXTINF:4, no desc
11.m4s
#EXT-X-DATERANGE:ID="D3",START-DATE="2025-08-06T16:00:59.100Z",DURATION=12,SCTE35-CMD=0x00000000`;

    const playlist4 = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:6
#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=9,CAN-SKIP-DATERANGES=YES
#EXT-X-SKIP:SKIPPED-SEGMENTS=4,RECENTLY-REMOVED-DATERANGES="D2	D3"
#EXTINF:4, no desc
11.m4s
#EXTINF:4, no desc
12.m4s
#EXT-X-DATERANGE:ID="D4",START-DATE="2025-08-06T16:01:09.100Z",DURATION=12,SCTE35-CMD=0x00000000`;

    const details1 = parseLevelPlaylist(playlist1);
    const details2 = parseLevelPlaylist(playlist2);
    const details3 = parseLevelPlaylist(playlist3);
    const details4 = parseLevelPlaylist(playlist4);

    expect(details1.playlistParsingError).to.be.null;
    expect(details2.playlistParsingError).to.be.null;
    expect(details3.playlistParsingError).to.be.null;
    expect(details4.playlistParsingError).to.be.null;

    // First playilst details
    expect(details1).to.include({
      startSN: 1,
      endSN: 9,
      totalduration: 36,
      dateRangeTagCount: 1,
    });
    expect(details1.dateRanges).to.have.keys(['D2']);

    // Merge delta playlist
    mergeDetails(details1, details2, logger);

    expect(details2).to.include({
      startSN: 5,
      endSN: 10,
      totalduration: 24,
      dateRangeTagCount: 1,
    });
    expect(details2.dateRanges).to.have.keys(['D3']);
    expect(details2.dateRanges.D3).to.include({
      startTime: 59.1,
      tagOrder: 0,
    });
    expect(details2.dateRanges.D3?.tagAnchor, 'D3?.tagAnchor').to.include({
      sn: 1,
    });

    // Merge next delta playlist
    mergeDetails(details2, details3, logger);

    expect(details3).to.include({
      startSN: 6,
      endSN: 11,
      totalduration: 24,
      dateRangeTagCount: 1,
    });
    expect(details3.dateRanges).to.have.keys(['D3']);
    expect(details3.dateRanges.D3).to.include({
      startTime: 59.1,
      tagOrder: 0,
    });
    // `tagAnchor` moved to last segment when no segments with `rawProgramDateTime` (#EXT-X-PROGRAM-DATE-TIME) remain
    expect(details3.dateRanges.D3?.tagAnchor, 'D3?.tagAnchor').to.include({
      sn: 11,
    });

    // Merge next delta playlist
    mergeDetails(details3, details4, logger);

    expect(details4).to.include({
      startSN: 7,
      endSN: 12,
      totalduration: 24,
      dateRangeTagCount: 1,
    });
    expect(details4.dateRanges).to.have.keys(['D4']);
    // `tagAnchor` not inherited in new daterange when no segments with `rawProgramDateTime` (#EXT-X-PROGRAM-DATE-TIME) remain
    expect(details4.dateRanges.D4?.tagAnchor, 'D4?.tagAnchor').to.include({
      sn: 12,
    });
    expect(details4.dateRanges.D4).to.include({
      startTime: 69.1,
      tagOrder: 0,
    });
  });
});

function parseLevelPlaylist(
  m3u8: string,
  url?: string,
  type?: PlaylistLevelType,
) {
  return M3U8Parser.parseLevelPlaylist(
    m3u8,
    url || 'http://example.com/playlist.m3u8',
    0,
    type || PlaylistLevelType.MAIN,
    0,
    null,
  );
}

function expectPlaylistParsingError(object: any, message: string) {
  expect(
    object,
    object?.playlistParsingError ? undefined : 'playlistParsingError',
  )
    .to.have.property('playlistParsingError')
    .which.is.an('Error')
    .which.has.property('message')
    .which.is.a('string')
    .which.satisfy(
      (msg: string) => msg.startsWith(message),
      `Expected error message to start with "${message}"`,
    );
}
