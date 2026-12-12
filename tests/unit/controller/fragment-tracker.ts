import { expect, use } from 'chai';
import sinonChai from 'sinon-chai';
import {
  FragmentState,
  FragmentTracker,
} from '../../../src/controller/fragment-tracker';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { ElementaryStreamTypes, Fragment } from '../../../src/loader/fragment';
import { LoadStats } from '../../../src/loader/load-stats';
import { PlaylistLevelType } from '../../../src/types/loader';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { userAgentChromeVersion } from '../../../src/utils/user-agent';
import type { MediaFragment } from '../../../src/loader/fragment';
import type {
  BufferAppendedData,
  BufferFlushingData,
  FragBufferedData,
  FragLoadedData,
} from '../../../src/types/events';

use(sinonChai);

describe('FragmentTracker', function () {
  describe('getPartialFragment', function () {
    const hls = new Hls({});
    const fragmentTracker = new FragmentTracker(hls);

    const fragment = createMockFragment(
      {
        startPTS: 0,
        endPTS: 1,
        sn: 1,
        level: 1,
        type: PlaylistLevelType.MAIN,
      },
      [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
    );

    triggerFragLoaded(hls, fragment);

    hls.trigger(
      Events.BUFFER_APPENDED,
      createBufferAppendedData([
        {
          startPTS: 0,
          endPTS: 0.5,
        },
      ]),
    );

    hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

    it('detects fragments that partially loaded', function () {
      // Get the partial fragment at a time
      const partialFragment1 = fragmentTracker.getPartialFragment(0);
      expect(partialFragment1).to.equal(fragment);
      const partialFragment2 = fragmentTracker.getPartialFragment(0.5);
      expect(partialFragment2).to.equal(fragment);
      const partialFragment3 = fragmentTracker.getPartialFragment(1);
      expect(partialFragment3).to.equal(fragment);
    });

    it('returns null when time is not inside partial fragment', function () {
      const partialFragment = fragmentTracker.getPartialFragment(1.5);
      expect(partialFragment).to.not.exist;
    });
  });

  describe('getState', function () {
    const hls = new Hls({});
    const fragmentTracker = new FragmentTracker(hls);

    const addFragment = function (): Fragment {
      const fragment = createMockFragment(
        {
          startPTS: 0,
          endPTS: 1,
          sn: 1,
          level: 0,
          type: PlaylistLevelType.MAIN,
        },
        [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
      );
      triggerFragLoaded(hls, fragment);
      return fragment;
    };

    it('detects fragments that never loaded', function () {
      const fragment = addFragment();
      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.APPENDING,
      );
    });

    it('detects fragments that loaded properly', function () {
      const fragment = addFragment();
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 0,
            endPTS: 1,
          },
        ]),
      );

      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

      expect(fragmentTracker.getState(fragment)).to.equal(FragmentState.OK);
    });

    it('detects partial fragments', function () {
      const fragment = addFragment();
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 0.5,
            endPTS: 2,
          },
        ]),
      );

      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.PARTIAL,
      );
    });

    it('removes evicted partial fragments', function () {
      const fragment = addFragment();
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 0.5,
            endPTS: 2,
          },
        ]),
      );

      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.PARTIAL,
      );

      // Trim the buffer
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 1,
            endPTS: 2,
          },
        ]),
      );

      const fragment2 = addFragment();
      hls.trigger(
        Events.FRAG_BUFFERED,
        createFragBufferedData(fragment2, true),
      );

      expect(fragment.gap).to.equal(undefined);

      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.NOT_LOADED,
      );
    });
  });

  describe('getBufferedFrag', function () {
    let hls;
    let fragmentTracker: FragmentTracker;
    beforeEach(function () {
      hls = new Hls({});
      fragmentTracker = new FragmentTracker(hls);
    });
    it('should return buffered fragment if found it', function () {
      const fragments = [
        // 0-1
        createMockFragment(
          {
            startPTS: 0,
            endPTS: 1,
            sn: 1,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
        // 1-2
        createMockFragment(
          {
            startPTS: 1,
            endPTS: 2,
            sn: 2,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
        // 2-3
        createMockFragment(
          {
            startPTS: 2,
            endPTS: 3,
            sn: 3,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
      ];
      // load fragments to buffered
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 0,
            endPTS: 3,
          },
        ]),
      );
      fragments.forEach((fragment) => {
        triggerFragLoadedAndFragBuffered(hls, fragment);
      });
      expect(
        fragmentTracker.getBufferedFrag(0.0, PlaylistLevelType.MAIN),
      ).to.equal(fragments[0]);
      expect(
        fragmentTracker.getBufferedFrag(0.1, PlaylistLevelType.MAIN),
      ).to.equal(fragments[0]);
      expect(
        fragmentTracker.getBufferedFrag(1.0, PlaylistLevelType.MAIN),
      ).to.equal(fragments[1]);
      expect(
        fragmentTracker.getBufferedFrag(1.1, PlaylistLevelType.MAIN),
      ).to.equal(fragments[1]);
      expect(
        fragmentTracker.getBufferedFrag(2.0, PlaylistLevelType.MAIN),
      ).to.equal(fragments[2]);
      expect(
        fragmentTracker.getBufferedFrag(2.1, PlaylistLevelType.MAIN),
      ).to.equal(fragments[2]);
      expect(
        fragmentTracker.getBufferedFrag(2.9, PlaylistLevelType.MAIN),
      ).to.equal(fragments[2]);
      expect(
        fragmentTracker.getBufferedFrag(3.0, PlaylistLevelType.MAIN),
      ).to.equal(fragments[2]);
    });
    it('should return null if found it, but it is not buffered', function () {
      const fragments = [
        // 0-1
        createMockFragment(
          {
            startPTS: 0,
            endPTS: 1,
            sn: 1,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
        // 1-2
        createMockFragment(
          {
            startPTS: 1,
            endPTS: 2,
            sn: 2,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
        // 2-3
        createMockFragment(
          {
            startPTS: 2,
            endPTS: 3,
            sn: 3,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
      ];
      // load fragments, but it is not buffered
      fragments.forEach((fragment) => {
        triggerFragLoaded(hls, fragment);
      });
      expect(fragmentTracker.getBufferedFrag(0, PlaylistLevelType.MAIN)).to.not
        .exist;
      expect(fragmentTracker.getBufferedFrag(1, PlaylistLevelType.MAIN)).to.not
        .exist;
      expect(fragmentTracker.getBufferedFrag(2, PlaylistLevelType.MAIN)).to.not
        .exist;
      expect(fragmentTracker.getBufferedFrag(3, PlaylistLevelType.MAIN)).to.not
        .exist;
    });
    it('should return null if anyone does not match the position', function () {
      triggerFragLoadedAndFragBuffered(
        hls,
        createMockFragment(
          {
            startPTS: 0,
            endPTS: 1,
            sn: 1,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
      );
      // not found
      expect(fragmentTracker.getBufferedFrag(1.1, PlaylistLevelType.MAIN)).to
        .not.exist;
    });
    it('should return null if fragmentTracker not have any fragments', function () {
      expect(fragmentTracker.getBufferedFrag(0, PlaylistLevelType.MAIN)).to.not
        .exist;
    });
    it('should return null if not found match levelType', function () {
      triggerFragLoadedAndFragBuffered(
        hls,
        createMockFragment(
          {
            startPTS: 0,
            endPTS: 1,
            sn: 1,
            level: 1,
            type: PlaylistLevelType.AUDIO, // <= level type is not "main"
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
      );

      expect(fragmentTracker.getBufferedFrag(0, PlaylistLevelType.MAIN)).to.not
        .exist;
    });
  });

  describe('getBackBufferEvictionEnd', function () {
    let hls;
    let fragmentTracker: FragmentTracker;
    const position = 101.52;
    const previousEnd = 100.018;

    beforeEach(function () {
      hls = new Hls({});
      fragmentTracker = new FragmentTracker(hls);
    });

    // Segment 9 ends at a PTS (100.018). Segment 10's IDR is at video DTS
    // 100, while its PTS is 100.033. A DTS-based SourceBuffer.remove(0, 100.018)
    // drops that IDR (#8248).
    function bufferQuotaEvictionCase(
      types: ElementaryStreamTypes[],
      startDTS: number,
      muxedRange: boolean,
      videoStartDTS?: number,
    ) {
      const appended = createBufferAppendedData([
        { startPTS: 90, endPTS: 120 },
      ]);
      if (muxedRange) {
        appended.timeRanges.audiovideo = createMockBuffer([
          { startPTS: 90, endPTS: 120 },
        ]);
      }
      hls.trigger(Events.BUFFER_APPENDED, appended);

      const previous = createMockFragment(
        {
          startPTS: 90,
          endPTS: previousEnd,
          sn: 9,
          level: 0,
          type: PlaylistLevelType.MAIN,
        },
        [ElementaryStreamTypes.VIDEO],
      );
      previous.stats.loaded = 1;

      const startPTS = 100.033;
      const endPTS = 110;
      const playing = createMockFragment(
        {
          startPTS,
          endPTS,
          sn: 10,
          level: 0,
          type: PlaylistLevelType.MAIN,
        },
        types,
      );
      types.forEach((type) => {
        // createMockFragment copies PTS into DTS; Math.min keeps the earlier DTS.
        playing.setElementaryStreamInfo(
          type,
          startPTS,
          endPTS,
          startDTS,
          endPTS,
        );
        if (videoStartDTS !== undefined) {
          const info = playing.elementaryStreams[type];
          if (info) {
            info.videoStartDTS = videoStartDTS;
          }
        }
      });

      triggerFragLoadedAndFragBuffered(hls, previous);
      triggerFragLoadedAndFragBuffered(hls, playing);
    }

    it('stops the cut at the playing segment video startDTS', function () {
      bufferQuotaEvictionCase([ElementaryStreamTypes.VIDEO], 100, false);

      expect(
        fragmentTracker.getBackBufferEvictionEnd(
          position,
          PlaylistLevelType.MAIN,
          1,
        ),
      ).to.equal(100);
      expect(
        fragmentTracker.getBackBufferEvictionEnd(
          position,
          PlaylistLevelType.MAIN,
          Number.MAX_VALUE,
        ),
      ).to.equal(100);
    });

    it('stops the cut at the muxed video sample DTS when audiovideo startDTS is later', function () {
      // PassThroughRemuxer can anchor audiovideo.startDTS on audio. That time
      // (100.018) matches the PTS cut and still removes a video IDR at 100.
      bufferQuotaEvictionCase(
        [ElementaryStreamTypes.AUDIOVIDEO],
        previousEnd,
        true,
        100,
      );

      expect(
        fragmentTracker.getBackBufferEvictionEnd(
          position,
          PlaylistLevelType.MAIN,
          1,
        ),
      ).to.equal(100);
      expect(
        fragmentTracker.getBackBufferEvictionEnd(
          position,
          PlaylistLevelType.MAIN,
          Number.MAX_VALUE,
        ),
      ).to.equal(100);
    });

    it('does not treat audiovideo startDTS as the video IDR', function () {
      bufferQuotaEvictionCase([ElementaryStreamTypes.AUDIOVIDEO], 100, true);

      expect(
        fragmentTracker.getBackBufferEvictionEnd(
          position,
          PlaylistLevelType.MAIN,
          1,
        ),
      ).to.equal(previousEnd);
    });

    it('keeps the previous fragment end when the playing segment has only audio', function () {
      bufferQuotaEvictionCase([ElementaryStreamTypes.AUDIO], 100, false);

      expect(
        fragmentTracker.getBackBufferEvictionEnd(
          position,
          PlaylistLevelType.MAIN,
          1,
        ),
      ).to.equal(previousEnd);
    });
  });

  describe('onFragBuffered', function () {
    let fragment;

    const hls = new Hls({});
    const fragmentTracker = new FragmentTracker(hls);

    it('supports audio buffer', function () {
      fragment = createMockFragment(
        {
          startPTS: 0,
          endPTS: 1,
          sn: 1,
          level: 1,
          type: PlaylistLevelType.MAIN,
        },
        [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
      );

      triggerFragLoaded(hls, fragment);

      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [
            {
              startPTS: 0,
              endPTS: 2,
            },
          ],
          [
            {
              startPTS: 0.5,
              endPTS: 2,
            },
          ],
        ),
      );

      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.PARTIAL,
      );
    });

    it('supports video buffer', function () {
      fragment = createMockFragment(
        {
          startPTS: 0,
          endPTS: 1,
          sn: 1,
          level: 1,
          type: PlaylistLevelType.MAIN,
        },
        [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
      );

      triggerFragLoaded(hls, fragment);

      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [
            {
              startPTS: 0.5,
              endPTS: 2,
            },
          ],
          [
            {
              startPTS: 0,
              endPTS: 2,
            },
          ],
        ),
      );

      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.PARTIAL,
      );
    });

    it('supports audio only buffer', function () {
      fragment = createMockFragment(
        {
          startPTS: 0,
          endPTS: 1,
          sn: 1,
          level: 1,
          type: PlaylistLevelType.AUDIO,
        },
        [ElementaryStreamTypes.AUDIO],
      );

      triggerFragLoaded(hls, fragment);

      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [
            {
              startPTS: 0.5,
              endPTS: 2,
            },
          ],
          [
            {
              startPTS: 0,
              endPTS: 2,
            },
          ],
        ),
      );

      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment, true));

      expect(fragmentTracker.getState(fragment)).to.equal(FragmentState.OK);
    });
  });

  type FragmentTrackerTestable = Omit<
    FragmentTracker,
    'hasFragment' | 'removeFragment'
  > & {
    hasFragment: (fragment: Fragment) => void;
    removeFragment: (fragment: Fragment) => void;
  };

  describe('removeFragment', function () {
    let hls: Hls;
    let fragmentTracker: FragmentTrackerTestable;
    beforeEach(function () {
      hls = new Hls({});
      fragmentTracker = new FragmentTracker(
        hls,
      ) as unknown as FragmentTrackerTestable;
    });
    it('should remove fragment', function () {
      const fragment = createMockFragment(
        {
          startPTS: 0,
          endPTS: 1,
          sn: 1,
          level: 1,
          type: PlaylistLevelType.MAIN,
        },
        [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
      );
      // load fragments to buffered
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 0,
            endPTS: 1,
          },
        ]),
      );
      triggerFragLoadedAndFragBuffered(hls, fragment);
      expect(fragmentTracker.hasFragment(fragment)).to.be.true;
      // Remove the fragment
      fragmentTracker.removeFragment(fragment);
      // Check
      expect(fragmentTracker.hasFragment(fragment)).to.be.false;
    });
  });
  describe('removeAllFragments', function () {
    let hls: Hls;
    let fragmentTracker: FragmentTrackerTestable;
    beforeEach(function () {
      hls = new Hls({});
      fragmentTracker = new FragmentTracker(
        hls,
      ) as unknown as FragmentTrackerTestable;
    });
    it('should remove all fragments', function () {
      const fragments = [
        // 0-1
        createMockFragment(
          {
            startPTS: 0,
            endPTS: 1,
            sn: 1,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
        // 1-2
        createMockFragment(
          {
            startPTS: 1,
            endPTS: 2,
            sn: 2,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
        // 2-3
        createMockFragment(
          {
            startPTS: 2,
            endPTS: 3,
            sn: 3,
            level: 1,
            type: PlaylistLevelType.MAIN,
          },
          [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO],
        ),
      ];
      // load fragments to buffered
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData([
          {
            startPTS: 0,
            endPTS: 3,
          },
        ]),
      );
      fragments.forEach((fragment) => {
        triggerFragLoadedAndFragBuffered(hls, fragment);
      });
      // before
      fragments.forEach((fragment) => {
        expect(
          fragmentTracker.hasFragment(fragment),
          'has fragments before removing',
        ).to.be.true;
      });
      // Remove all fragments
      fragmentTracker.removeAllFragments();
      // after
      fragments.forEach((fragment) => {
        expect(
          fragmentTracker.hasFragment(fragment),
          'has not fragments after removing',
        ).to.be.false;
      });
    });
  });

  describe('gap tracking', function () {
    const gapFrag = (sn: number, level: number) =>
      createMockFragment(
        {
          startPTS: sn,
          endPTS: sn + 1,
          sn,
          level,
          type: PlaylistLevelType.MAIN,
        },
        [ElementaryStreamTypes.VIDEO],
      ) as MediaFragment;

    it('lists only the tracked fragments that are gaps', function () {
      const fragmentTracker = new FragmentTracker(new Hls({}));
      fragmentTracker.fragBuffered(gapFrag(1, 1), true);
      fragmentTracker.addAsGap(gapFrag(2, 1));
      expect(fragmentTracker.gapFragments().map((f) => f.sn)).to.deep.equal([
        2,
      ]);
    });

    it('stops listing a gap once the fragment is removed', function () {
      const fragmentTracker = new FragmentTracker(new Hls({}));
      const frag = gapFrag(1, 1);
      fragmentTracker.addAsGap(frag);
      expect(fragmentTracker.gapFragments().map((f) => f.sn)).to.deep.equal([
        1,
      ]);

      fragmentTracker.removeFragment(frag);
      expect(fragmentTracker.gapFragments()).to.have.lengthOf(0);
    });
  });

  describe('Chrome PTS overlap workaround (#6777)', function () {
    let hls: Hls;
    let fragmentTracker: FragmentTracker;
    let flushes: BufferFlushingData[];

    before(function () {
      // The workaround only runs in Chrome
      if (!userAgentChromeVersion()) {
        this.skip();
      }
    });

    beforeEach(function () {
      hls = new Hls({});
      // Use the instance's own tracker: a second tracker would share the same
      // fragment objects, and removeFragment() in one clears their timing for the other.
      fragmentTracker = (hls as any).coreComponents.filter(
        (component) => component instanceof FragmentTracker,
      )[0];
      flushes = [];
      hls.on(Events.BUFFER_FLUSHING, (event, data) => {
        flushes.push(data);
      });
    });

    afterEach(function () {
      hls.destroy();
    });

    // Timing taken from a muxed MPEG-TS stream where each segment's audio
    // starts ~0.04s before its video.
    // sn 6 is buffered first, then sn 5 is appended in front of it (seek back).
    it('does not flush when only audio of the next fragment starts before the appended video end', function () {
      const next = createMockAVFragment(6, [11.84, 13.7813], [11.88, 13.84]);
      triggerFragLoaded(hls, next);
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [{ startPTS: 11.88, endPTS: 13.84 }],
          [{ startPTS: 11.84, endPTS: 13.7813 }],
        ),
      );
      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(next));

      const appended = createMockAVFragment(5, [9.8347, 11.84], [9.88, 11.88]);
      triggerFragLoaded(hls, appended);
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [{ startPTS: 9.88, endPTS: 13.84 }],
          [{ startPTS: 9.8347, endPTS: 13.7813 }],
        ),
      );
      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(appended));

      expect(flushes).to.have.lengthOf(0);
      expect(fragmentTracker.getState(next)).to.equal(FragmentState.OK);
    });

    it('flushes forward video when the video of the next fragment overlaps the appended video end', function () {
      const next = createMockAVFragment(6, [11.84, 13.7813], [11.82, 13.84]);
      triggerFragLoaded(hls, next);
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [{ startPTS: 11.82, endPTS: 13.84 }],
          [{ startPTS: 11.84, endPTS: 13.7813 }],
        ),
      );
      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(next));

      const appended = createMockAVFragment(5, [9.8347, 11.84], [9.88, 11.88]);
      triggerFragLoaded(hls, appended);
      hls.trigger(
        Events.BUFFER_APPENDED,
        createBufferAppendedData(
          [{ startPTS: 9.88, endPTS: 13.84 }],
          [{ startPTS: 9.8347, endPTS: 13.7813 }],
        ),
      );
      hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(appended));

      expect(flushes).to.have.lengthOf(1);
      expect(flushes[0].type).to.equal('video');
      expect(flushes[0].startOffset).to.be.closeTo(11.884, 0.000001);
      expect(flushes[0].endOffset).to.equal(Infinity);
      expect(fragmentTracker.getState(next)).to.equal(FragmentState.NOT_LOADED);
    });
  });
});

// Fragment with independent audio and video timing. Like `updateFragPTSDTS`,
// the fragment's startPTS/endPTS span both elementary streams.
function createMockAVFragment(
  sn: number,
  audio: [number, number],
  video: [number, number],
): Fragment {
  const startPTS = Math.min(audio[0], video[0]);
  const endPTS = Math.max(audio[1], video[1]);
  const frag = new Fragment(PlaylistLevelType.MAIN, '');
  Object.assign(frag, { sn, level: 0, startPTS, endPTS });
  frag.setStart(startPTS);
  frag.duration = endPTS - startPTS;
  frag.setElementaryStreamInfo(
    ElementaryStreamTypes.AUDIO,
    audio[0],
    audio[1],
    audio[0],
    audio[1],
  );
  frag.setElementaryStreamInfo(
    ElementaryStreamTypes.VIDEO,
    video[0],
    video[1],
    video[0],
    video[1],
  );
  frag.relurl = 'not-frag-hint';
  return frag;
}

function triggerFragLoaded(hls: Hls, fragment: Fragment) {
  hls.trigger(Events.FRAG_LOADED, createFragLoadedData(fragment));
}

function triggerFragLoadedAndFragBuffered(hls: Hls, fragment: Fragment) {
  triggerFragLoaded(hls, fragment);
  hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(fragment));
}

type PtsTimeRanges = Array<{ startPTS: number; endPTS: number }>;

function createMockBuffer(buffered: PtsTimeRanges): TimeRanges {
  return {
    start: (i) => buffered[i].startPTS,
    end: (i) => buffered[i].endPTS,
    length: buffered.length,
  };
}

function createBufferAppendedData(
  video: PtsTimeRanges,
  audio?: PtsTimeRanges,
): BufferAppendedData {
  return {
    chunkMeta: new ChunkMetadata(0, 0, 0, 0),
    frag: new Fragment(PlaylistLevelType.MAIN, ''),
    part: null,
    parent: PlaylistLevelType.MAIN,
    type: audio ? 'audiovideo' : 'video',
    timeRanges: {
      video: createMockBuffer(video),
      audio: createMockBuffer(audio || video),
    },
  };
}

function createFragBufferedData(
  frag: Fragment,
  aborted?: boolean,
): FragBufferedData {
  const stats = new LoadStats();
  if (aborted) {
    stats.aborted = aborted;
  }
  return {
    stats,
    frag,
    part: null,
    id: frag.type,
  };
}

function createFragLoadedData(frag: Fragment): FragLoadedData {
  return {
    frag,
    part: null,
    payload: new ArrayBuffer(0),
    networkDetails: null,
  };
}

type MockFragmentParams = {
  startPTS: number;
  endPTS: number;
  sn: number;
  level: number;
  type: PlaylistLevelType;
};

function createMockFragment(
  data: MockFragmentParams,
  types: ElementaryStreamTypes[],
): Fragment {
  const frag = new Fragment(data.type, '');
  Object.assign(frag, data);
  frag.setStart(data.startPTS);
  frag.duration = data.endPTS - data.startPTS;
  types.forEach((t) => {
    frag.setElementaryStreamInfo(
      t,
      data.startPTS,
      data.endPTS,
      data.startPTS,
      data.endPTS,
    );
  });
  frag.relurl = 'not-frag-hint';
  return frag;
}
