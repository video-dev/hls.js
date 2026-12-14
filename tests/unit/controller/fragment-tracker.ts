import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import {
  FragmentState,
  FragmentTracker,
} from '../../../src/controller/fragment-tracker';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import {
  ElementaryStreamTypes,
  Fragment,
  Part,
} from '../../../src/loader/fragment';
import { LoadStats } from '../../../src/loader/load-stats';
import { PlaylistLevelType } from '../../../src/types/loader';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { AttrList } from '../../../src/utils/attr-list';
import { userAgentChromeVersion } from '../../../src/utils/user-agent';
import type { MediaFragment } from '../../../src/loader/fragment';
import type { LevelDetails } from '../../../src/loader/level-details';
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
    const sandbox = sinon.createSandbox();

    afterEach(function () {
      sandbox.restore();
    });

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

    it('detects a partial fragment until its final part is buffered', function () {
      const fragment = addFragment() as MediaFragment;
      const part = new Part(new AttrList('DURATION=0.9'), fragment, '', 0);
      // shorter than the tracker's buffer padding
      const finalPart = new Part(
        new AttrList('DURATION=0.1'),
        fragment,
        '',
        1,
        part,
      );
      // playlist lists both parts of the completed fragment
      const levels = [{ details: { partList: [part, finalPart] } }];
      sandbox.stub(hls, 'levels').get(() => levels);

      // the tracker's buffer padding must be larger than the final part's duration
      expect(finalPart.duration).to.be.lessThan(
        // eslint-disable-next-line dot-notation -- allow access to private field
        fragmentTracker['bufferPadding'],
      );

      const bufferPart = (p: Part) => {
        hls.trigger(Events.FRAG_LOADED, {
          ...createFragLoadedData(fragment),
          part: p,
        });
        hls.trigger(
          Events.BUFFER_APPENDED,
          createBufferAppendedData([{ startPTS: 0, endPTS: p.end }]),
        );
        hls.trigger(Events.FRAG_BUFFERED, {
          ...createFragBufferedData(fragment),
          part: p,
        });
      };

      bufferPart(part);
      expect(fragmentTracker.getState(fragment)).to.equal(
        FragmentState.PARTIAL,
      );

      bufferPart(finalPart);
      expect(fragmentTracker.getState(fragment)).to.equal(FragmentState.OK);
    });

    describe('segment listed after its final part', function () {
      const types = [ElementaryStreamTypes.AUDIO, ElementaryStreamTypes.VIDEO];
      let levels: { details: { partList: Part[] } }[];

      const createFragmentWithParts = (sn: number, relurl?: string) => {
        const fragment = createMockFragment(
          {
            startPTS: 0,
            endPTS: 1,
            sn,
            level: 0,
            type: PlaylistLevelType.MAIN,
          },
          types,
        ) as MediaFragment;
        fragment.relurl = relurl;
        const part = new Part(new AttrList('DURATION=0.9'), fragment, '', 0);
        // Keep the final part shorter than the tracker's buffer padding
        const finalPart = new Part(
          new AttrList('DURATION=0.1'),
          fragment,
          '',
          1,
          part,
        );
        return { fragment, parts: [part, finalPart] };
      };
      // List the hint's completed segment, preserving part state as mergeDetails does
      const listSegment = (hintParts: Part[]) => {
        const completed = createFragmentWithParts(
          hintParts[0].fragment.sn,
          'segment.m4s',
        );
        completed.parts.forEach((part, i) => {
          part.elementaryStreams = hintParts[i].elementaryStreams;
          part.stats = hintParts[i].stats;
        });
        return completed;
      };
      const setPlaylist = (partList: Part[]) => {
        levels[0].details.partList = partList;
        // Notify only the tracker because these mock playlists omit other LevelDetails fields
        // eslint-disable-next-line dot-notation -- allow access to private method
        fragmentTracker['onPlaylistUpdated'](Events.LEVEL_UPDATED, {
          details: levels[0].details as unknown as LevelDetails,
          level: 0,
        });
      };
      const loadPart = (part: Part) => {
        hls.trigger(Events.FRAG_LOADED, {
          ...createFragLoadedData(part.fragment),
          part,
        });
        part.elementaryStreams[ElementaryStreamTypes.VIDEO] = {
          startPTS: part.start,
          endPTS: part.end,
          startDTS: part.start,
          endDTS: part.end,
        };
      };
      const bufferPart = (part: Part) => {
        hls.trigger(Events.BUFFER_APPENDED, {
          ...createBufferAppendedData([{ startPTS: 0, endPTS: part.end }]),
          part,
        });
        part.stats.buffering.end = 1;
        hls.trigger(Events.FRAG_BUFFERED, {
          ...createFragBufferedData(part.fragment),
          part,
        });
      };
      // Buffer all parts before the playlist lists the segment itself
      const bufferFragmentHint = (sn: number) => {
        const hint = createFragmentWithParts(sn);
        setPlaylist(hint.parts);
        hint.parts.forEach((part) => {
          loadPart(part);
          bufferPart(part);
        });
        return hint;
      };

      beforeEach(function () {
        levels = [{ details: { partList: [] } }];
        sandbox.stub(hls, 'levels').get(() => levels);
      });

      it('is loaded when its parts are buffered', function () {
        // eslint-disable-next-line dot-notation -- allow access to private method
        const listener = fragmentTracker['onPlaylistUpdated'];
        expect(hls.listeners(Events.LEVEL_UPDATED)).to.include(listener);
        expect(hls.listeners(Events.AUDIO_TRACK_UPDATED)).to.include(listener);

        const hint = bufferFragmentHint(12);
        expect(fragmentTracker.getState(hint.fragment)).to.equal(
          FragmentState.PARTIAL,
        );

        // List the completed segment without appending any more parts
        const completed = listSegment(hint.parts);
        setPlaylist(completed.parts);
        expect(fragmentTracker.getState(completed.fragment)).to.equal(
          FragmentState.OK,
        );
      });

      it('remains partial when it is not in the buffer', function () {
        const hint = bufferFragmentHint(22);
        // Move the buffered range beyond the fragment
        hls.trigger(
          Events.BUFFER_APPENDED,
          createBufferAppendedData([{ startPTS: 5, endPTS: 6 }]),
        );

        const completed = listSegment(hint.parts);
        setPlaylist(completed.parts);
        expect(fragmentTracker.getState(completed.fragment)).to.equal(
          FragmentState.PARTIAL,
        );
      });

      it('is loaded on the next update when listed while its final part is appended', function () {
        const hint = createFragmentWithParts(32);
        const [part, finalPart] = hint.parts;
        setPlaylist(hint.parts);

        // Load the final part before the preceding part finishes buffering
        loadPart(part);
        loadPart(finalPart);
        bufferPart(part);

        // List the completed segment before the final part finishes buffering
        const completed = listSegment(hint.parts);
        setPlaylist(completed.parts);
        expect(fragmentTracker.getState(completed.fragment)).to.equal(
          FragmentState.PARTIAL,
        );

        // Finish buffering the final part before the next playlist update
        bufferPart(finalPart);
        setPlaylist(completed.parts);
        expect(fragmentTracker.getState(completed.fragment)).to.equal(
          FragmentState.OK,
        );
      });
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
