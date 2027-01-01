import { expect, use } from 'chai';
import sinon from 'sinon';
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
import type { SourceBufferName } from '../../../src/types/buffer';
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

    // Timing taken from a muxed fMP4 stream where each segment's audio starts
    // ~0.07s before its video, so audio sets the fragment's startPTS/endPTS.
    // sn 140 is buffered first, then sn 139 is appended in front of it (seek back).
    it('flushes the forward audiovideo buffer when the video of the next muxed fragment overlaps the appended video end', function () {
      const next = createMockMuxedFragment(
        140,
        [841.772, 852.204],
        [841.84, 852.269],
      );
      bufferMuxedFragment(hls, next, [{ startPTS: 841.772, endPTS: 852.204 }]);

      const appended = createMockMuxedFragment(
        139,
        [837.463, 841.772],
        [837.544, 841.841],
      );
      // Chrome reports one contiguous range after evicting the GOP of sn 140
      bufferMuxedFragment(hls, appended, [
        { startPTS: 837.463, endPTS: 852.204 },
      ]);

      expect(flushes).to.have.lengthOf(1);
      expect(flushes[0].type).to.equal('audiovideo');
      expect(flushes[0].startOffset).to.be.closeTo(841.845, 0.000001);
      expect(flushes[0].endOffset).to.equal(Infinity);
      expect(fragmentTracker.getState(next)).to.equal(FragmentState.NOT_LOADED);
    });

    it('does not flush when only audio of the next muxed fragment starts before the appended video end', function () {
      const next = createMockMuxedFragment(
        140,
        [841.772, 852.204],
        [841.841, 852.269],
      );
      bufferMuxedFragment(hls, next, [{ startPTS: 841.772, endPTS: 852.204 }]);

      const appended = createMockMuxedFragment(
        139,
        [837.463, 841.772],
        [837.544, 841.841],
      );
      bufferMuxedFragment(hls, appended, [
        { startPTS: 837.463, endPTS: 852.204 },
      ]);

      expect(flushes).to.have.lengthOf(0);
      expect(fragmentTracker.getState(next)).to.equal(FragmentState.OK);
    });
  });

  describe('getQuotaEviction', function () {
    const videoOnly = [ElementaryStreamTypes.VIDEO];
    const audioVideo = [
      ElementaryStreamTypes.AUDIO,
      ElementaryStreamTypes.VIDEO,
    ];
    let hls: Hls;
    let fragmentTracker: FragmentTracker;

    beforeEach(function () {
      hls = new Hls({});
      fragmentTracker = new FragmentTracker(hls);
    });

    afterEach(function () {
      hls.destroy();
    });

    it('caps the eviction end at the playing fragment video DTS less the safety margin', function () {
      const previous = createQuotaFragment(9, 90, 100.018, videoOnly, 6000);
      const playing = createQuotaFragment(10, 100.018, 110, [], 6000);
      playing.setElementaryStreamInfo(
        ElementaryStreamTypes.VIDEO,
        100.033,
        110,
        100,
        110,
      );
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 90, endPTS: 110 }]),
      };
      bufferQuotaFragment(hls, previous, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        playing,
        1000,
        1,
      );

      expect(eviction.evictEnd).to.equal(99.75);
    });

    it('cuts muxed audiovideo eviction at the fragment start when audio anchors startDTS', function () {
      const previous = createQuotaFragment(
        1,
        0,
        4,
        [ElementaryStreamTypes.AUDIOVIDEO],
        1000,
      );
      const playing = createQuotaFragment(2, 4, 8, [], 1000);
      playing.setElementaryStreamInfo(
        ElementaryStreamTypes.AUDIOVIDEO,
        4.018,
        8,
        4.018,
        8,
      );
      const timeRanges = {
        audiovideo: createMockBuffer([{ startPTS: 0, endPTS: 8 }]),
      };
      bufferQuotaFragment(hls, previous, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'audiovideo',
        PlaylistLevelType.MAIN,
        timeRanges.audiovideo,
        playing,
        500,
        1,
      );

      expect(eviction.evictEnd).to.equal(3.75);
    });

    it('counts only fragments buffered in the requested SourceBuffer', function () {
      const previous = createQuotaFragment(1, 0, 10, videoOnly, 1000);
      const playing = createQuotaFragment(2, 10, 20, videoOnly, 1000);
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 0, endPTS: 20 }]),
      };
      bufferQuotaFragment(hls, previous, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'audio',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        playing,
        500,
        1,
      );

      expect(eviction).to.deep.equal({
        bufferedBytes: 0,
        bufferedSeconds: 0,
        evictEnd: 0,
        evictBytes: 0,
      });
    });

    it('scales fragment bytes by the SourceBuffer share', function () {
      const first = createQuotaFragment(1, 0, 10, audioVideo, 1000);
      const second = createQuotaFragment(2, 10, 20, audioVideo, 1000);
      const playing = createQuotaFragment(3, 20, 30, audioVideo, 1000);
      const range = createMockBuffer([{ startPTS: 0, endPTS: 30 }]);
      const timeRanges = { audio: range, video: range };
      bufferQuotaFragment(hls, first, timeRanges);
      bufferQuotaFragment(hls, second, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'audio',
        PlaylistLevelType.MAIN,
        range,
        playing,
        750,
        0.5,
      );

      expect(eviction).to.deep.equal({
        bufferedBytes: 1500,
        bufferedSeconds: 30,
        evictEnd: 19.75,
        evictBytes: 1000,
      });
    });

    it('evicts fragments in start order rather than load order', function () {
      const later = createQuotaFragment(2, 10, 20, videoOnly, 1000);
      const earlier = createQuotaFragment(1, 0, 10, videoOnly, 1000);
      const playing = createQuotaFragment(3, 20, 30, videoOnly, 1000);
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 0, endPTS: 30 }]),
      };
      bufferQuotaFragment(hls, later, timeRanges);
      bufferQuotaFragment(hls, earlier, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        playing,
        1000,
        1,
      );

      expect(eviction.evictEnd).to.equal(9.75);
    });

    it('skips fragments the SourceBuffer no longer holds', function () {
      const evicted = createQuotaFragment(1, 0, 10, videoOnly, 1000);
      const previous = createQuotaFragment(2, 10, 20, videoOnly, 1000);
      const playing = createQuotaFragment(3, 20, 30, videoOnly, 1000);
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 0, endPTS: 30 }]),
      };
      bufferQuotaFragment(hls, evicted, timeRanges);
      bufferQuotaFragment(hls, previous, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        createMockBuffer([{ startPTS: 10, endPTS: 30 }]),
        playing,
        1000,
        1,
      );

      expect(eviction).to.deep.equal({
        bufferedBytes: 2000,
        bufferedSeconds: 20,
        evictEnd: 19.75,
        evictBytes: 1000,
      });
    });

    it('skips a gap fragment instead of abandoning eviction', function () {
      const gap = createQuotaFragment(1, 0, 10, videoOnly, 1000);
      const previous = createQuotaFragment(2, 10, 20, videoOnly, 1000);
      const playing = createQuotaFragment(3, 20, 30, videoOnly, 1000);
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 10, endPTS: 30 }]),
      };
      fragmentTracker.addAsGap(gap);
      bufferQuotaFragment(hls, previous, timeRanges);
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        playing,
        1000,
        1,
      );

      expect(eviction.evictEnd).to.equal(19.75);
    });

    it('estimates bytes from bitrate as bitrate times duration over eight', function () {
      const playing = createMockFragment(
        {
          startPTS: 0,
          endPTS: 10,
          sn: 1,
          level: 0,
          type: PlaylistLevelType.MAIN,
        },
        videoOnly,
      ) as MediaFragment;
      playing.bitrate = 8000;
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 0, endPTS: 10 }]),
      };
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        playing,
        1000,
        1,
      );

      expect(eviction.bufferedBytes).to.equal(10000);
    });

    it('returns no eviction when no fragment starts before the playing fragment', function () {
      const playing = createQuotaFragment(1, 0, 10, videoOnly, 1000);
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 0, endPTS: 10 }]),
      };
      bufferQuotaFragment(hls, playing, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        playing,
        1000,
        1,
      );

      expect(eviction).to.deep.equal({
        bufferedBytes: 1000,
        bufferedSeconds: 10,
        evictEnd: 0,
        evictBytes: 0,
      });
    });

    it('sums buffered bytes but returns no eviction without a playing fragment', function () {
      const previous = createQuotaFragment(1, 0, 10, videoOnly, 1000);
      const timeRanges = {
        video: createMockBuffer([{ startPTS: 0, endPTS: 10 }]),
      };
      bufferQuotaFragment(hls, previous, timeRanges);

      const eviction = fragmentTracker.getQuotaEviction(
        'video',
        PlaylistLevelType.MAIN,
        timeRanges.video,
        null,
        1000,
        1,
      );

      expect(eviction).to.deep.equal({
        bufferedBytes: 1000,
        bufferedSeconds: 10,
        evictEnd: 0,
        evictBytes: 0,
      });
    });
  });

  describe('forwardEviction', function () {
    const videoOnly = [ElementaryStreamTypes.VIDEO];
    let hls: Hls;
    let fragmentTracker: FragmentTracker;
    let playhead: number;
    const video = (...ranges: Array<[number, number]>) => ({
      video: createMockBuffer(
        ranges.map(([startPTS, endPTS]) => ({ startPTS, endPTS })),
      ),
    });

    beforeEach(function () {
      hls = new Hls({});
      fragmentTracker = new FragmentTracker(hls);
      playhead = 0;
      sinon.stub(hls, 'media').get(() => ({ currentTime: playhead }));
    });

    afterEach(function () {
      hls.destroy();
    });

    it('estimates the quota in seconds of the appended fragment from the fragments kept when its append evicts media ahead of the playhead', function () {
      const frags = [0, 1, 2, 3].map((sn) =>
        createQuotaFragment(sn, sn * 10, sn * 10 + 10, videoOnly, 1000),
      );
      frags.forEach((frag) =>
        bufferQuotaFragment(hls, frag, video([0, frag.end])),
      );
      const appended = createQuotaFragment(4, 40, 50, videoOnly, 2000);

      bufferQuotaFragment(hls, appended, video([0, 20], [40, 50]));

      // 4000 bytes kept (sn 0, 1 and 4) at 2000 bytes per 10 s
      expect(fragmentTracker.forwardEviction).to.deep.equal({
        frag: appended,
        parent: PlaylistLevelType.MAIN,
        sourceBufferName: 'video',
        buffer: 20,
      });
      expect(fragmentTracker.getState(frags[2])).to.equal(
        FragmentState.NOT_LOADED,
      );
      expect(fragmentTracker.getState(frags[3])).to.equal(
        FragmentState.NOT_LOADED,
      );
    });

    it('clears the estimate when the next buffered fragment evicts nothing', function () {
      [0, 1, 2].forEach((sn) =>
        bufferQuotaFragment(
          hls,
          createQuotaFragment(sn, sn * 10, sn * 10 + 10, videoOnly, 1000),
          video([0, sn * 10 + 10]),
        ),
      );
      bufferQuotaFragment(
        hls,
        createQuotaFragment(3, 30, 40, videoOnly, 1000),
        video([0, 10], [30, 40]),
      );
      expect(fragmentTracker.forwardEviction).to.not.equal(null);

      bufferQuotaFragment(
        hls,
        createQuotaFragment(4, 40, 50, videoOnly, 1000),
        video([0, 10], [30, 50]),
      );

      expect(fragmentTracker.forwardEviction).to.equal(null);
    });

    it('ignores frames removed from the fragment after the appended one up to its next keyframe', function () {
      const next = createQuotaFragment(2, 20, 30, videoOnly, 1000);
      bufferQuotaFragment(
        hls,
        createQuotaFragment(0, 0, 10, videoOnly, 1000),
        video([0, 10]),
      );
      bufferQuotaFragment(hls, next, video([0, 10], [20, 30]));

      bufferQuotaFragment(
        hls,
        createQuotaFragment(1, 10, 20, videoOnly, 1000),
        video([0, 20], [21, 30]),
      );

      expect(fragmentTracker.getState(next)).to.equal(FragmentState.NOT_LOADED);
      expect(fragmentTracker.forwardEviction).to.equal(null);
    });

    it('ignores media evicted behind the playhead, including the start of the fragment it is in', function () {
      const behind = createQuotaFragment(0, 0, 10, videoOnly, 1000);
      bufferQuotaFragment(hls, behind, video([0, 10]));
      bufferQuotaFragment(
        hls,
        createQuotaFragment(1, 10, 20, videoOnly, 1000),
        video([0, 20]),
      );
      playhead = 15;

      bufferQuotaFragment(
        hls,
        createQuotaFragment(2, 20, 30, videoOnly, 1000),
        video([12, 30]),
      );

      expect(fragmentTracker.getState(behind)).to.equal(
        FragmentState.NOT_LOADED,
      );
      expect(fragmentTracker.forwardEviction).to.equal(null);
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

// Muxed fragment in a single audiovideo SourceBuffer, with audio setting its startPTS/endPTS
function createMockMuxedFragment(
  sn: number,
  audio: [number, number],
  video: [number, number],
): MediaFragment {
  const frag = createMockFragment(
    {
      startPTS: audio[0],
      endPTS: audio[1],
      sn,
      level: 0,
      type: PlaylistLevelType.MAIN,
    },
    [],
  ) as MediaFragment;
  frag.setElementaryStreamInfo(
    ElementaryStreamTypes.AUDIOVIDEO,
    audio[0],
    audio[1],
    audio[0],
    audio[1],
    false,
    video[0],
    video[1],
  );
  return frag;
}

function bufferMuxedFragment(
  hls: Hls,
  frag: MediaFragment,
  buffered: PtsTimeRanges,
) {
  bufferQuotaFragment(hls, frag, { audiovideo: createMockBuffer(buffered) });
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

function createQuotaFragment(
  sn: number,
  start: number,
  end: number,
  types: ElementaryStreamTypes[],
  bytes: number,
): MediaFragment {
  const frag = createMockFragment(
    {
      startPTS: start,
      endPTS: end,
      sn,
      level: 0,
      type: PlaylistLevelType.MAIN,
    },
    types,
  ) as MediaFragment;
  frag.stats.loaded = bytes;
  return frag;
}

function bufferQuotaFragment(
  hls: Hls,
  frag: MediaFragment,
  timeRanges: Partial<Record<SourceBufferName, TimeRanges>>,
) {
  triggerFragLoaded(hls, frag);
  hls.trigger(Events.BUFFER_APPENDED, {
    chunkMeta: new ChunkMetadata(frag.level, frag.sn, 0, 0),
    frag,
    part: null,
    parent: frag.type,
    type: 'video',
    timeRanges,
  });
  hls.trigger(Events.FRAG_BUFFERED, createFragBufferedData(frag));
}
