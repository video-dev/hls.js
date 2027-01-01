/* eslint-disable dot-notation */
import { expect, use } from 'chai';
import { fakeXhr } from 'nise';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { State } from '../../../src/controller/base-stream-controller';
import { SOURCE_BUFFER_ERROR_NAME } from '../../../src/controller/buffer-controller';
import { FragmentState } from '../../../src/controller/fragment-tracker';
import { ErrorDetails, ErrorTypes } from '../../../src/errors';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import {
  ElementaryStreamTypes,
  Fragment,
  Part,
} from '../../../src/loader/fragment';
import { LevelDetails } from '../../../src/loader/level-details';
import { LoadStats } from '../../../src/loader/load-stats';
import M3U8Parser from '../../../src/loader/m3u8-parser';
import { Level } from '../../../src/types/level';
import { PlaylistLevelType } from '../../../src/types/loader';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { AttrList } from '../../../src/utils/attr-list';
import {
  getFragmentWithSN,
  getPartWith,
  mergeDetails,
} from '../../../src/utils/level-helper';
import { logger } from '../../../src/utils/logger';
import { mockFragments as mockFragmentArray } from '../../mocks/data';
import { TimeRangesMock } from '../../mocks/time-ranges.mock';
import type BufferController from '../../../src/controller/buffer-controller';
import type { FragmentTracker } from '../../../src/controller/fragment-tracker';
import type StreamController from '../../../src/controller/stream-controller';
import type { MediaFragment } from '../../../src/loader/fragment';
import type { ParsedMultivariantPlaylist } from '../../../src/loader/m3u8-parser';
import type { SourceBufferName } from '../../../src/types/buffer';
import type { BufferAppendedData, ErrorData } from '../../../src/types/events';
import type { LevelAttributes } from '../../../src/types/level';
import type { TimestampOffset } from '../../../src/utils/timescale-conversion';

use(sinonChai);

describe('StreamController', function () {
  let fake;
  let hls: Hls;
  let fragmentTracker: FragmentTracker;
  let streamController: StreamController;
  const attrs: LevelAttributes = new AttrList({});
  const mockFragments = mockFragmentArray as MediaFragment[];

  beforeEach(function () {
    fake = fakeXhr.useFakeXMLHttpRequest();
    hls = new Hls({
      // Enable debug to catch callback errors and enable logging in these tests:
      // debug: true,
      startFragPrefetch: true,
      enableWorker: false,
    });
    streamController = hls['streamController'];
    fragmentTracker = streamController['fragmentTracker'];
    streamController['startFragRequested'] = true;
  });

  this.afterEach(function () {
    fake.restore();
    hls.destroy();
  });

  const assertStreamControllerStarted = (streamController) => {
    expect(
      streamController.hasInterval(),
      `StreamController should be ticking. State: ${streamController.state}`,
    ).to.be.true;
    expect(streamController.state).to.equal(
      State.IDLE,
      "StreamController's state should not be STOPPED",
    );
  };

  const assertStreamControllerStopped = (streamController) => {
    expect(
      streamController.hasInterval(),
      `StreamController should be stopped. State: ${streamController.state}`,
    ).to.be.false;
    expect(streamController.state).to.equal(
      State.STOPPED,
      "StreamController's state should be STOPPED",
    );
  };

  const loadManifest = (manifest: string): ParsedMultivariantPlaylist => {
    const result = M3U8Parser.parseMasterPlaylist(
      manifest,
      'http://www.example.com',
    );
    const {
      contentSteering,
      levels,
      sessionData,
      sessionKeys,
      startTimeOffset,
      variableList,
    } = result;
    hls.trigger(Events.MANIFEST_LOADED, {
      levels,
      iframeVariants: [],
      audioTracks: [],
      contentSteering,
      url: 'http://www.example.com',
      stats: new LoadStats(),
      networkDetails: new Response('ok'),
      sessionData,
      sessionKeys,
      startTimeOffset,
      variableList,
    });
    const playlistLoader = (hls as any).networkControllers[0];
    (playlistLoader as any).checkAutostartLoad();
    return result;
  };

  describe('StreamController', function () {
    it('should be STOPPED when it is initialized', function () {
      assertStreamControllerStopped(streamController);
    });

    it('should not start when controller does not have level data', function () {
      streamController.startLoad(1);
      assertStreamControllerStopped(streamController);
    });

    it('should start without level details', function () {
      loadManifest(`#EXTM3U
      #EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=836280,RESOLUTION=848x360,NAME="480"
      http://proxy-62.dailymotion.com/sec(3ae40f708f79ca9471f52b86da76a3a8)/video/107/282/158282701_mp4_h264_aac_hq.m3u8#cell=core`);
      assertStreamControllerStarted(streamController);
      streamController.stopLoad();
      assertStreamControllerStopped(streamController);
    });

    it('should use EXT-X-START from Multivariant Playlist when not overridden by startPosition', function () {
      loadManifest(`#EXTM3U
  #EXT-X-START:TIME-OFFSET=130.5
  #EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=836280,RESOLUTION=848x360,NAME="480"
  http://www.example.com/media.m3u8`);
      assertStreamControllerStarted(streamController);
      // Trigger Level Loaded
      const details = new LevelDetails('');
      details.live = false;
      details.totalduration = 200;
      details.fragments.push({} as any);
      hls.trigger(Events.LEVEL_LOADED, {
        details,
        id: 0,
        level: 0,
        networkDetails: new Response('ok'),
        stats: new LoadStats(),
        deliveryDirectives: null,
        levelInfo: new Level({
          name: '',
          url: '',
          attrs,
          bitrate: 500000,
        }),
      });
      expect(streamController['startPosition']).to.equal(130.5);
      expect(streamController['nextLoadPosition']).to.equal(130.5);
      expect(streamController['lastCurrentTime']).to.equal(130.5);
    });

    it('should use EXT-X-START from Multivariant Playlist when not overridden by startPosition with live playlists', function () {
      const result = loadManifest(`#EXTM3U
  #EXT-X-START:TIME-OFFSET=-12.0
  #EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=836280,RESOLUTION=848x360,NAME="480"
  http://www.example.com/media.m3u8`);
      const {
        contentSteering,
        levels,
        sessionData,
        sessionKeys,
        startTimeOffset,
        variableList,
      } = result;
      hls.trigger(Events.MANIFEST_LOADED, {
        levels,
        iframeVariants: [],
        audioTracks: [],
        contentSteering,
        url: 'http://www.example.com',
        stats: new LoadStats(),
        networkDetails: new Response('ok'),
        sessionData,
        sessionKeys,
        startTimeOffset,
        variableList,
      });
      assertStreamControllerStarted(streamController);

      // Trigger Level Loaded
      const details = new LevelDetails('');
      details.live = true;
      details.totalduration = 30;
      details.fragments.push({ start: 0, end: details.totalduration } as any);
      hls.trigger(Events.LEVEL_LOADED, {
        details,
        id: 0,
        level: 0,
        networkDetails: new Response('ok'),
        stats: new LoadStats(),
        deliveryDirectives: null,
        levelInfo: new Level({
          name: '',
          url: '',
          attrs,
          bitrate: 500000,
        }),
      });
      expect(streamController['startPosition']).to.equal(18);
      expect(streamController['nextLoadPosition']).to.equal(18);
      expect(streamController['lastCurrentTime']).to.equal(18);
    });

    it('removes stale initPTS entries without iterating sparse indices', function () {
      loadManifest(`#EXTM3U
  #EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=836280,RESOLUTION=848x360,NAME="480"
  http://www.example.com/media.m3u8`);
      const startCC = 1000000;
      const initPTS: TimestampOffset[] = [];
      const current = { baseTime: 0, timescale: 1, trackId: 0 };
      const next = { baseTime: 10, timescale: 1, trackId: 0 };
      initPTS[1] = { baseTime: 0, timescale: 1, trackId: 0 };
      initPTS[startCC] = current;
      initPTS[startCC + 1] = next;
      const enumerated: string[] = [];
      const indexChecks: PropertyKey[] = [];
      streamController['initPTS'] = new Proxy(initPTS, {
        getOwnPropertyDescriptor(target, key) {
          const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
          if (descriptor?.enumerable) {
            enumerated.push(String(key));
          }
          return descriptor;
        },
        has(target, key) {
          indexChecks.push(key);
          return Reflect.has(target, key);
        },
      });

      const details = new LevelDetails('');
      details.live = false;
      details.totalduration = 200;
      details.fragments.push({} as any);
      details.startCC = startCC;
      hls.trigger(Events.LEVEL_LOADED, {
        details,
        id: 0,
        level: 0,
        networkDetails: new Response('ok'),
        stats: new LoadStats(),
        deliveryDirectives: null,
        levelInfo: new Level({
          name: '',
          url: '',
          attrs,
          bitrate: 500000,
        }),
      });

      expect(initPTS[1]).to.be.undefined;
      expect(initPTS[startCC]).to.equal(current);
      expect(initPTS[startCC + 1]).to.equal(next);
      expect(enumerated, 'existing entries enumerated').to.deep.equal([
        '1',
        String(startCC),
      ]);
      expect(indexChecks, 'array index existence checks (HasProperty)').to.be
        .empty;
    });
  });

  describe('SN Searching', function () {
    const fragPrevious = new Fragment(
      PlaylistLevelType.MAIN,
      '',
    ) as MediaFragment;
    fragPrevious.programDateTime = 1505502671523;
    fragPrevious.duration = 5.0;
    fragPrevious.level = 1;
    fragPrevious.setStart(10.0);
    fragPrevious.sn = 2; // Fragment with PDT 1505502671523 in level 1 does not have the same sn as in level 2 where cc is 1
    fragPrevious.cc = 0;

    const levelDetails = new LevelDetails('');

    const bufferEnd = fragPrevious.start + fragPrevious.duration;
    const end =
      mockFragments[mockFragments.length - 1].start +
      mockFragments[mockFragments.length - 1].duration;

    beforeEach(function () {
      streamController['fragPrevious'] = fragPrevious;
      levelDetails.live = false;
      levelDetails.startSN = mockFragments[0].sn;
      levelDetails.endSN = mockFragments[mockFragments.length - 1].sn;
      levelDetails.fragments = mockFragments;
      levelDetails.targetduration = mockFragments[0].duration;
      levelDetails.totalduration = mockFragments.reduce(
        (sum, frag) => sum + frag.duration,
        0,
      );
    });

    it('PTS search choosing wrong fragment (3 instead of 2) after level loaded', function () {
      const foundFragment = streamController['getNextFragment'](
        bufferEnd,
        levelDetails,
      );
      const resultSN = foundFragment ? foundFragment.sn : -1;
      expect(foundFragment).to.equal(
        mockFragments[3],
        'Expected sn 3, found sn segment ' + resultSN,
      );
    });

    it('PTS search choosing the right segment if fragPrevious is not available', function () {
      streamController['fragPrevious'] = null;
      const foundFragment = streamController['getNextFragment'](
        bufferEnd,
        levelDetails,
      );
      const resultSN = foundFragment ? foundFragment.sn : -1;
      expect(foundFragment).to.equal(
        mockFragments[3],
        'Expected sn 3, found sn segment ' + resultSN,
      );
    });

    it('returns the last fragment if the stream is fully buffered', function () {
      const actual = streamController['getNextFragment'](end, levelDetails);
      expect(actual).to.equal(mockFragments[mockFragments.length - 1]);
    });

    describe('getInitialLiveFragment', function () {
      let fragPrevious;

      beforeEach(function () {
        fragPrevious = new Fragment(PlaylistLevelType.MAIN, '');
        // Fragment with PDT 1505502681523 in level 1 does not have the same sn as in level 2 where cc is 1
        fragPrevious.cc = 0;
        fragPrevious.programDateTime = 1505502681523;
        fragPrevious.duration = 5.0;
        fragPrevious.level = 1;
        fragPrevious.setStart(15.0);
        fragPrevious.sn = 3;
        streamController['fragPrevious'] = fragPrevious;

        levelDetails.PTSKnown = false;
        levelDetails.alignedSliding = false;
        levelDetails.live = true;
      });

      describe('with program-date-time', function () {
        it('does PDT search, choosing fragment after level loaded', function () {
          const foundFragment =
            streamController['getInitialLiveFragment'](levelDetails);
          expect(foundFragment).to.equal(
            mockFragments[4],
            `Expected sn 4, found sn segment ${
              foundFragment ? foundFragment.sn : -1
            }`,
          );
        });
      });

      describe('without program-date-time', function () {
        const fragmentsWithoutPdt = mockFragments.map((frag) => {
          const newFragment = new Fragment(PlaylistLevelType.MAIN, '');
          return Object.assign(newFragment, frag, {
            programDateTime: null,
          });
        });

        beforeEach(function () {
          // For sn lookup, cc much match
          fragPrevious.cc = 1;

          levelDetails.PTSKnown = false;
          levelDetails.alignedSliding = false;
          levelDetails.live = true;
          levelDetails.startSN = fragmentsWithoutPdt[0].sn;
          levelDetails.endSN =
            fragmentsWithoutPdt[fragmentsWithoutPdt.length - 1].sn;
          levelDetails.fragments = fragmentsWithoutPdt;
          const latestLevelDetailsStub = sinon.stub(hls, 'latestLevelDetails');
          latestLevelDetailsStub.get(() => levelDetails);
        });

        it('finds the next fragment to load based on the last fragment buffered', function () {
          fragPrevious.sn = 0;
          let foundFragment =
            streamController['getInitialLiveFragment'](levelDetails);
          expect(foundFragment).to.equal(
            fragmentsWithoutPdt[1],
            `Expected sn 1, found sn segment ${
              foundFragment ? foundFragment.sn : -1
            }`,
          );

          fragPrevious.sn = 3;
          foundFragment =
            streamController['getInitialLiveFragment'](levelDetails);
          expect(foundFragment).to.equal(
            fragmentsWithoutPdt[4],
            `Expected sn 4, found sn segment ${
              foundFragment ? foundFragment.sn : -1
            }`,
          );
        });

        it('finds the first fragment to load when starting or re-syncing with a live stream', function () {
          streamController['fragPrevious'] = null;

          const foundFragment =
            streamController['getInitialLiveFragment'](levelDetails);
          expect(foundFragment).to.equal(
            fragmentsWithoutPdt[2],
            `Expected sn 2, found sn segment ${
              foundFragment ? foundFragment.sn : -1
            }`,
          );
        });

        it('finds the fragment with the same cc when there is no sn match', function () {
          fragPrevious.cc = 0;
          const foundFragment =
            streamController['getInitialLiveFragment'](levelDetails);
          expect(foundFragment).to.equal(
            fragmentsWithoutPdt[0],
            `Expected sn 0, found sn segment ${
              foundFragment ? foundFragment.sn : -1
            }`,
          );
        });

        it('finds the first fragment to load when when there is no cc match with the previous segment', function () {
          fragPrevious.cc = 2;
          fragmentsWithoutPdt.forEach((frag) => {
            frag.cc += 3;
            frag.sn += fragmentsWithoutPdt.length + 5;
          });
          const foundFragment =
            streamController['getInitialLiveFragment'](levelDetails);
          expect(foundFragment).to.equal(
            fragmentsWithoutPdt[2],
            `Expected sn 12 cc 4, found sn ${foundFragment?.sn} cc ${foundFragment?.cc}`,
          );
        });
      });
    });
  });

  describe('live upswitch availability', function () {
    const segmentDuration = 2;

    function createFragment(
      level: number,
      sn: number,
      start: number,
    ): MediaFragment {
      const fragment = new Fragment(
        PlaylistLevelType.MAIN,
        `level-${level}-${sn}.ts`,
      ) as MediaFragment;
      fragment.level = level;
      fragment.sn = sn;
      fragment.cc = 0;
      fragment.setStart(start);
      fragment.duration = segmentDuration;
      return fragment;
    }

    function createLiveLevel(level: number, count: number): Level {
      const details = new LevelDetails('');
      details.live = true;
      details.targetduration = segmentDuration;
      details.fragments = Array.from({ length: count }, (_, index) =>
        createFragment(level, 100 + index, index * segmentDuration),
      );
      details.startSN = 100;
      details.endSN = 99 + count;
      details.totalduration = count * segmentDuration;
      details.requestScheduled = Number.POSITIVE_INFINITY;
      const levelInfo = new Level({
        name: `${level}`,
        url: `level-${level}.m3u8`,
        attrs,
        bitrate: 500000 * (level + 1),
      });
      levelInfo.details = details;
      return levelInfo;
    }

    function bufferInfo(len: number, end: number) {
      return {
        len,
        start: end - len,
        end,
        bufferedIndex: 0,
      };
    }

    function setLevels(currentCount: number, candidateCount?: number) {
      const current = createLiveLevel(0, currentCount);
      const candidate = createLiveLevel(1, candidateCount ?? 0);
      if (candidateCount === undefined) {
        candidate.details = undefined;
      }
      streamController['levels'] = [current, candidate];
      const loadLevel = sinon.stub(hls, 'loadLevel').get(() => 0);
      return { current, candidate, loadLevel };
    }

    it('keeps loading the current rendition when a live upswitch playlist is unavailable near the edge', function () {
      setLevels(2);

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 2)),
      ).to.equal(0);
    });

    it('loads an unavailable candidate playlist when the current rendition has no fragment', function () {
      setLevels(2);

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(4, 4)),
      ).to.equal(1);
    });

    it('loads an upswitch fragment when the candidate playlist extends past the buffer end', function () {
      setLevels(2, 2);

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 2)),
      ).to.equal(1);
    });

    it('returns to the current rendition when its playlist refresh is scheduled before the unavailable candidate', function () {
      const { current, candidate } = setLevels(2, 2);
      const now = self.performance.now();
      current.details!.requestScheduled = now + 100;
      candidate.details!.requestScheduled = now + 2000;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(0.5, 4)),
      ).to.equal(0);
    });

    it('waits on the candidate when its playlist refresh is scheduled first', function () {
      const { current, candidate } = setLevels(2, 2);
      const now = self.performance.now();
      current.details!.requestScheduled = now + 200;
      candidate.details!.requestScheduled = now + 100;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(0.5, 4)),
      ).to.equal(1);
    });

    it('waits for a later candidate refresh while the forward buffer has a safety margin', function () {
      const { current, candidate } = setLevels(2, 2);
      const now = self.performance.now();
      current.details!.requestScheduled = now + 100;
      candidate.details!.requestScheduled = now + 2000;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(4, 4)),
      ).to.equal(1);
    });

    it('waits briefly for a candidate refresh when one segment remains buffered', function () {
      const { current, candidate } = setLevels(3, 2);
      const now = self.performance.now();
      current.details!.requestScheduled = now + 200;
      candidate.details!.requestScheduled = now + 100;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 4)),
      ).to.equal(1);
    });

    it('keeps loading the current rendition when the candidate refresh would consume the safety margin', function () {
      const { current, candidate } = setLevels(3, 2);
      const now = self.performance.now();
      current.details!.requestScheduled = now + 2000;
      candidate.details!.requestScheduled = now + 2000;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 4)),
      ).to.equal(0);
    });

    it('does not defer an upswitch with two segments still published ahead', function () {
      setLevels(3);

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 2)),
      ).to.equal(1);
    });

    it('does not affect VOD upswitches', function () {
      const { current } = setLevels(2);
      current.details!.live = false;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 2)),
      ).to.equal(1);
    });

    it('does not affect part loading', function () {
      setLevels(2);
      streamController['loadingParts'] = true;

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 2)),
      ).to.equal(1);
    });

    it('does not affect manual level selection', function () {
      const { loadLevel } = setLevels(2);
      // manual selection sets the load level
      loadLevel.get(() => 1);

      expect(
        streamController['getLevelForLiveUpSwitch'](1, bufferInfo(2, 2)),
      ).to.equal(1);
    });
  });

  describe('onError BUFFER_APPEND_NO_PROGRESS', function () {
    it('marks the fragment as a gap when appends without progress reach appendErrorMaxRetry', function () {
      const frag = mockFragments[1];
      expect(frag.gap).to.not.equal(true);
      const errorData = (appendsWithoutProgress: number): ErrorData => ({
        type: ErrorTypes.MEDIA_ERROR,
        details: ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
        fatal: false,
        error: new Error('append did not change buffered ranges'),
        parent: PlaylistLevelType.MAIN,
        frag,
        appendsWithoutProgress,
      });
      streamController['onError'](Events.ERROR, errorData(2));
      expect(frag.gap, 'below appendErrorMaxRetry').to.not.equal(true);
      expect(fragmentTracker.getState(frag)).to.equal(FragmentState.NOT_LOADED);
      streamController['onError'](
        Events.ERROR,
        errorData(hls.config.appendErrorMaxRetry),
      );
      expect(frag.gap, 'at appendErrorMaxRetry').to.equal(true);
      expect(fragmentTracker.getState(frag)).to.equal(FragmentState.PARTIAL);
    });

    it('ignores no-progress errors from other playlist types', function () {
      const frag = mockFragments[2];
      streamController['onError'](Events.ERROR, {
        type: ErrorTypes.MEDIA_ERROR,
        details: ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
        fatal: false,
        error: new Error('append did not change buffered ranges'),
        parent: PlaylistLevelType.AUDIO,
        frag,
        appendsWithoutProgress: 99,
      });
      expect(frag.gap).to.not.equal(true);
    });
  });

  describe('onError BUFFER_FULL_ERROR', function () {
    const bitrate = 8000000;
    const bufferFullError = (
      frag: MediaFragment,
      buffer: number,
      resolved: boolean,
      sourceBufferName: SourceBufferName = 'video',
      parent: PlaylistLevelType = PlaylistLevelType.MAIN,
    ): ErrorData => ({
      type: ErrorTypes.MEDIA_ERROR,
      details: ErrorDetails.BUFFER_FULL_ERROR,
      fatal: false,
      error: new DOMException('SourceBuffer is full', 'QuotaExceededError'),
      parent,
      sourceBufferName,
      frag,
      buffer,
      errorAction: resolved
        ? { action: 0, flags: 0, resolved: true }
        : { action: 0, flags: 0 },
    });

    beforeEach(function () {
      const levels: any[] = [];
      levels[mockFragments[1].level] = { maxBitrate: bitrate };
      (streamController as any).levels = levels;
    });

    it('limits the forward buffer to the estimated SourceBuffer quota at each level bitrate and keeps waiting for a held append', function () {
      const { maxMaxBufferLength } = hls.config;
      const removeFragmentSpy = sinon.spy(fragmentTracker, 'removeFragment');
      streamController['state'] = State.PARSING;

      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 45, true),
      );

      // 45 s at the failing bitrate, less the playing and next 10 s segments
      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(25);
      expect(streamController['getQuotaBufferLength'](bitrate / 4)).to.equal(
        160,
      );
      expect(streamController['getQuotaBufferLength'](bitrate * 2)).to.equal(
        10,
      );
      expect(hls.config.maxMaxBufferLength).to.equal(maxMaxBufferLength);
      expect(streamController['state']).to.equal(State.PARSING);
      expect(removeFragmentSpy).to.not.have.been.called;
    });

    it('drops the fragment to reload it when buffer-controller did not hold the append', function () {
      const frag = mockFragments[1];
      const removeFragmentSpy = sinon.spy(fragmentTracker, 'removeFragment');
      streamController['state'] = State.PARSING;

      streamController['onError'](
        Events.ERROR,
        bufferFullError(frag, 45, false),
      );

      expect(streamController['state']).to.equal(State.IDLE);
      expect(removeFragmentSpy).to.have.been.calledWith(frag);
    });

    it('ignores the estimate from an empty SourceBuffer', function () {
      streamController['state'] = State.PARSING;

      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 0, false),
      );

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(
        Number.POSITIVE_INFINITY,
      );
    });

    it('clears the SourceBuffer quota limit when a new source loads', function () {
      streamController['state'] = State.PARSING;
      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 45, true),
      );

      streamController['onManifestLoading']();

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(
        Number.POSITIVE_INFINITY,
      );
    });

    it('limits the forward buffer to the smallest SourceBuffer quota', function () {
      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 90, true),
      );
      streamController['onError'](
        Events.ERROR,
        bufferFullError(
          mockFragments[1],
          50,
          true,
          'audio',
          PlaylistLevelType.AUDIO,
        ),
      );

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(30);
      expect(streamController['getQuotaBufferLength'](bitrate * 2)).to.equal(
        25,
      );
      expect(streamController['getQuotaBufferLength'](bitrate / 4)).to.equal(
        30,
      );
    });

    it('keeps the smaller estimate when a later error reports more room', function () {
      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 45, true),
      );
      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 60, true),
      );

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(25);
    });

    it('keeps an alternate audio SourceBuffer quota when switching to a track in the same audio group', function () {
      streamController['onAudioTrackSwitching'](Events.AUDIO_TRACK_SWITCHING, {
        groupId: 'aac-160',
        url: 'audio-en.m3u8',
      } as any);
      streamController['onError'](
        Events.ERROR,
        bufferFullError(
          mockFragments[1],
          45,
          true,
          'audio',
          PlaylistLevelType.AUDIO,
        ),
      );

      streamController['onAudioTrackSwitching'](Events.AUDIO_TRACK_SWITCHING, {
        groupId: 'aac-160',
        url: 'audio-es.m3u8',
      } as any);

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(25);
    });

    it('drops an alternate audio SourceBuffer quota when switching to another audio group, keeping the main quota', function () {
      streamController['onError'](
        Events.ERROR,
        bufferFullError(mockFragments[1], 90, true),
      );
      streamController['onAudioTrackSwitching'](Events.AUDIO_TRACK_SWITCHING, {
        groupId: 'aac-160',
        url: 'audio-en.m3u8',
      } as any);
      streamController['onError'](
        Events.ERROR,
        bufferFullError(
          mockFragments[1],
          45,
          true,
          'audio',
          PlaylistLevelType.AUDIO,
        ),
      );

      streamController['onAudioTrackSwitching'](Events.AUDIO_TRACK_SWITCHING, {
        groupId: 'ec3-768',
        url: 'audio-atmos.m3u8',
      } as any);

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(70);
    });

    it('keeps an alternate audio SourceBuffer quota the same at every level bitrate', function () {
      streamController['state'] = State.PARSING;

      streamController['onError'](
        Events.ERROR,
        bufferFullError(
          mockFragments[1],
          45,
          true,
          'audio',
          PlaylistLevelType.AUDIO,
        ),
      );

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(25);
      expect(streamController['getQuotaBufferLength'](bitrate / 4)).to.equal(
        25,
      );
      expect(streamController['state']).to.equal(State.PARSING);
    });
  });

  describe('BUFFER_FULL_ERROR level switch', function () {
    const twoLevels = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360
http://www.example.com/low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080
http://www.example.com/high.m3u8`;

    const levelBufferFullError = (
      level: number,
      buffer: number,
      errorAction?: ErrorData['errorAction'],
    ): ErrorData => {
      const frag = new Fragment(PlaylistLevelType.MAIN, '') as MediaFragment;
      frag.sn = 3;
      frag.level = level;
      frag.setStart(30);
      frag.duration = 10;
      return {
        type: ErrorTypes.MEDIA_ERROR,
        details: ErrorDetails.BUFFER_FULL_ERROR,
        fatal: false,
        error: new DOMException('SourceBuffer is full', 'QuotaExceededError'),
        parent: PlaylistLevelType.MAIN,
        sourceBufferName: 'video',
        frag,
        level,
        buffer,
        errorAction,
      };
    };
    const heldAction = () => ({ action: 0, flags: 0, resolved: true });

    it('switches to a lower level and reloads after appendErrorMaxRetry', function () {
      loadManifest(twoLevels);
      hls.loadLevel = 1;
      streamController['state'] = State.PARSING;
      const data = levelBufferFullError(1, 0);

      hls.trigger(Events.ERROR, data);

      expect(data.errorAction?.nextAutoLevel).to.equal(0);
      expect(data.errorAction?.resolved).to.equal(true);
      expect(data.fatal).to.equal(false);
      expect(data.frag?.gap).to.not.equal(true);
      expect(streamController['state']).to.equal(State.WAITING_LEVEL);
    });

    it('marks the fragment as a gap when no lower level is available', function () {
      loadManifest(twoLevels);
      hls.loadLevel = 0;
      streamController['state'] = State.PARSING;
      const data = levelBufferFullError(0, 0);

      hls.trigger(Events.ERROR, data);

      expect(data.errorAction?.nextAutoLevel).to.equal(undefined);
      expect(data.levelRetry).to.equal(false);
      expect(data.fatal).to.equal(false);
      expect(data.frag?.gap).to.equal(true);
    });

    it('switches a held append to a lower level when the SourceBuffer cannot hold two of its segments', function () {
      loadManifest(twoLevels);
      hls.nextLoadLevel = 1;
      streamController['state'] = State.PARSING;
      const held = heldAction();
      const data = levelBufferFullError(1, 15, held);

      hls.trigger(Events.ERROR, data);

      expect(data.errorAction).to.not.equal(held);
      expect(data.errorAction?.nextAutoLevel).to.equal(0);
      expect(data.fatal).to.equal(false);
      expect(hls.levels[1].fragmentError).to.equal(1);
      expect(streamController['state']).to.equal(State.WAITING_LEVEL);
    });

    it('keeps holding the append when the SourceBuffer can hold two segments', function () {
      loadManifest(twoLevels);
      hls.nextLoadLevel = 1;
      streamController['state'] = State.PARSING;
      const held = heldAction();
      const data = levelBufferFullError(1, 25, held);

      hls.trigger(Events.ERROR, data);

      expect(data.errorAction).to.equal(held);
      expect(hls.levels[1].loadError).to.equal(0);
      expect(streamController['state']).to.equal(State.PARSING);
    });

    it('keeps holding the append on a manually selected level', function () {
      loadManifest(twoLevels);
      hls.loadLevel = 1;
      streamController['state'] = State.PARSING;
      const held = heldAction();
      const data = levelBufferFullError(1, 15, held);

      hls.trigger(Events.ERROR, data);

      expect(data.errorAction).to.equal(held);
      expect(hls.loadLevel).to.equal(1);
      expect(streamController['state']).to.equal(State.PARSING);
    });
  });

  describe('FRAG_BUFFERED after the browser evicted media ahead of the playhead', function () {
    const bitrate = 2800000;
    let loadFragment: sinon.SinonStub;
    const fragBuffered = (quotaSeconds: number | null) => {
      // FragmentTracker sets its estimate before StreamController handles FRAG_BUFFERED
      fragmentTracker.forwardEviction = quotaSeconds
        ? {
            frag: mockFragments[1],
            parent: PlaylistLevelType.MAIN,
            sourceBufferName: 'video',
            buffer: quotaSeconds,
          }
        : null;
      streamController['onFragBuffered'](Events.FRAG_BUFFERED, {
        frag: mockFragments[1],
        part: null,
        stats: new LoadStats(),
        id: PlaylistLevelType.MAIN,
      });
    };

    beforeEach(function () {
      const level = new Level({
        attrs: new AttrList({}),
        bitrate,
        name: '',
        url: '',
      });
      level.details = new LevelDetails('');
      level.details.live = false;
      const levels: Level[] = [];
      levels[mockFragments[1].level] = level;
      streamController['levels'] = levels;
      streamController['levelLastLoaded'] = level;
      streamController['media'] = { readyState: 0 } as any;
      sinon.stub(hls, 'loadLevel').get(() => mockFragments[1].level);
      sinon
        .stub(hls, 'nextLoadLevel')
        .get(() => mockFragments[1].level)
        .set(() => {});
      sinon
        .stub(streamController as any, 'getLevelDetails')
        .returns(level.details);
      sinon.stub(streamController as any, '_streamEnded').returns(false);
      // Paused at 0, buffered to 29.983, with later range at 52.133 from evicted middle
      sinon.stub(streamController as any, 'getMainFwdBufferInfo').returns({
        len: 29.983,
        start: 0.033,
        end: 29.983,
        nextStart: 52.133,
        buffered: [
          { start: 0.033, end: 29.983 },
          { start: 52.133, end: 60.449 },
        ],
        bufferedIndex: 0,
      });
      sinon
        .stub(streamController as any, 'getNextFragment')
        .returns(mockFragments[4]);
      loadFragment = sinon.stub(streamController as any, 'loadFragment');
      streamController.state = State.IDLE;
    });

    it('limits the forward buffer to the estimated quota, less the playing and next segments', function () {
      fragBuffered(45);

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(25);
    });

    it('does not limit the forward buffer when nothing was evicted', function () {
      fragBuffered(null);

      expect(streamController['getQuotaBufferLength'](bitrate)).to.equal(
        Number.POSITIVE_INFINITY,
      );
    });

    it('keeps loading toward the forward buffer target when nothing was evicted', function () {
      streamController['doTickIdle']();

      expect(loadFragment).to.have.been.calledOnce;
    });

    it('stays idle once the forward buffer reaches the quota estimated from forward eviction', function () {
      fragBuffered(45);

      streamController['doTickIdle']();

      expect(loadFragment).to.not.have.been.called;
    });
  });

  describe('LL-HLS part loading', function () {
    const playlistThroughPart5Of11 = `#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:7
#EXT-X-PART-INF:PART-TARGET=1.002
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3.006
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.034,
10.m4s
#EXT-X-PART:DURATION=1.002,URI="11.0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.002,URI="11.1.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.002,URI="11.2.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.002,URI="11.3.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.002,URI="11.4.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=1.002,URI="11.5.m4s",INDEPENDENT=YES
`;
    // Shorter than the fragment tracker's buffer padding
    const lastPartOf11 = `#EXT-X-PART:DURATION=0.022,URI="11.6.m4s",INDEPENDENT=YES
`;
    const segment11 = `#EXTINF:6.034,
11.m4s
`;
    const firstPartOf12 = `#EXT-X-PART:DURATION=1.002,URI="12.0.m4s",INDEPENDENT=YES
`;
    const segment12 = `${[0, 1, 2, 3, 4, 5]
      .map(
        (i) => `#EXT-X-PART:DURATION=1.002,URI="12.${i}.m4s",INDEPENDENT=YES\n`,
      )
      .join('')}#EXT-X-PART:DURATION=0.022,URI="12.6.m4s",INDEPENDENT=YES
#EXTINF:6.034,
12.m4s
`;
    const firstPartOf13 = `#EXT-X-PART:DURATION=1.002,URI="13.0.m4s",INDEPENDENT=YES
`;
    const preloadHint = (uri: string) =>
      `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${uri}"
`;
    const playlistWithLastPartOf11 =
      playlistThroughPart5Of11 + lastPartOf11 + preloadHint('12.0.m4s');
    const playlistWithSegment11 =
      playlistThroughPart5Of11 +
      lastPartOf11 +
      segment11 +
      preloadHint('12.0.m4s');
    const playlistWithFirstPartOf12 =
      playlistThroughPart5Of11 +
      lastPartOf11 +
      segment11 +
      firstPartOf12 +
      preloadHint('12.1.m4s');
    // Parts of 11 declare 0.98s for 1.002s of media
    const withOverrun = (playlist: string) =>
      playlist
        .replace(/DURATION=1\.002,URI="11\./g, 'DURATION=0.98,URI="11.')
        .replace('#EXTINF:6.034,\n11.m4s', '#EXTINF:5.902,\n11.m4s');

    let level: Level;
    let partsLoading: Part[];
    let getMainFwdBufferInfo: sinon.SinonStub;

    const updatePlaylist = (playlist: string) => {
      const details = M3U8Parser.parseLevelPlaylist(
        playlist,
        'http://example.com/playlist.m3u8',
        0,
        PlaylistLevelType.MAIN,
        0,
        null,
      );
      details.fragments[0].initSegment!.data = new Uint8Array(1);
      if (level.details) {
        mergeDetails(level.details, details, logger);
      }
      level.details = details;
    };
    const getPartOf11 = (partIndex: number) =>
      getPartWith(level.details, 11, partIndex) as Part;
    const setPartMedia = (part: Part, mediaDuration = part.duration) => {
      const previousEnd =
        part.index > 0
          ? getPartOf11(part.index - 1).elementaryStreams.video?.endPTS
          : undefined;
      const start = previousEnd ?? part.start;
      const end = start + mediaDuration;
      part.elementaryStreams.video = {
        startPTS: start,
        endPTS: end,
        startDTS: start,
        endDTS: end,
      };
      part.fragment.setElementaryStreamInfo(
        ElementaryStreamTypes.VIDEO,
        start,
        end,
        start,
        end,
      );
    };
    const loadPart = (partIndex: number) => {
      const part = getPartOf11(partIndex);
      hls.trigger(Events.FRAG_LOADED, {
        frag: part.fragment,
        part,
        payload: new ArrayBuffer(0),
        networkDetails: null,
      });
    };
    // Parses with the latest playlist, like the transmuxer callbacks
    const bufferPart = (partIndex: number, mediaDuration?: number) => {
      const part = getPartOf11(partIndex);
      const frag = part.fragment;
      setPartMedia(part, mediaDuration);
      const bufferEnd = part.elementaryStreams.video!.endPTS;
      streamController['fragCurrent'] = streamController['fragPrevious'] = frag;
      streamController.state = State.PARSING;
      streamController['_handleTransmuxerFlush'](
        new ChunkMetadata(frag.level, frag.sn, 0, 0, part.index, true),
      );
      hls.trigger(Events.BUFFER_APPENDED, {
        type: 'video',
        frag,
        part,
        chunkMeta: new ChunkMetadata(frag.level, frag.sn, 0),
        parent: frag.type,
        timeRanges: {
          video: new TimeRangesMock([0, bufferEnd]),
        },
      });
      hls.trigger(Events.FRAG_BUFFERED, {
        frag,
        part,
        stats: part.stats,
        id: frag.type,
      });
      streamController['nextLoadPosition'] = part.end;
      getMainFwdBufferInfo.returns({
        len: bufferEnd - 3,
        start: 3,
        end: bufferEnd,
        nextStart: undefined,
        buffered: [{ start: 3, end: bufferEnd }],
        bufferedIndex: 0,
      });
      return frag;
    };
    const loadPart5AfterBufferingParts0To4 = () => {
      updatePlaylist(playlistThroughPart5Of11 + preloadHint('11.6.m4s'));
      level
        .details!.partList!.slice(0, 5)
        .forEach((part) => setPartMedia(part));
      loadPart(5);
    };

    beforeEach(function () {
      level = new Level({
        attrs: new AttrList({}),
        bitrate: 2800000,
        name: '',
        url: '',
      });
      streamController['levels'] = [level];
      streamController['levelLastLoaded'] = level;
      streamController['media'] = {
        readyState: 4,
        currentTime: 9,
        paused: false,
      } as any;
      streamController['loadingParts'] = true;
      sinon.stub(hls, 'hasEnoughToStart').get(() => true);
      sinon.stub(hls, 'loadLevel').get(() => 0);
      sinon
        .stub(hls, 'nextLoadLevel')
        .get(() => 0)
        .set(() => {});
      sinon
        .stub(streamController as any, 'getLevelDetails')
        .callsFake(() => level.details);
      sinon.stub(streamController as any, '_streamEnded').returns(false);
      getMainFwdBufferInfo = sinon.stub(
        streamController as any,
        'getMainFwdBufferInfo',
      );
      partsLoading = [];
      sinon
        .stub(streamController['fragmentLoader'], 'loadPart')
        .callsFake((frag: Fragment, part: Part) => {
          partsLoading.push(part);
          return new Promise(() => {});
        });
    });

    afterEach(function () {
      sinon.restore();
    });

    describe('when EXTINF is published with the last part', function () {
      it('loads the last part when it is published while the part before it is appending', function () {
        loadPart5AfterBufferingParts0To4();
        updatePlaylist(playlistWithSegment11);
        const frag = bufferPart(5);

        expect(frag.relurl).to.equal('11.m4s');
        expect(fragmentTracker.getState(frag)).to.equal(FragmentState.PARTIAL);
        streamController['doTickIdle']();
        expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
          '11.6.m4s',
        ]);
      });

      it('loads the last part when parts of the next segment are also published', function () {
        loadPart5AfterBufferingParts0To4();
        updatePlaylist(playlistWithSegment11);
        const frag = bufferPart(5);
        updatePlaylist(playlistWithFirstPartOf12);

        expect(fragmentTracker.getState(frag)).to.equal(FragmentState.PARTIAL);
        streamController['doTickIdle']();
        expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
          '11.6.m4s',
        ]);
      });

      it('completes the segment once its last part is buffered', function () {
        loadPart5AfterBufferingParts0To4();
        updatePlaylist(playlistWithSegment11);
        bufferPart(5);
        loadPart(6);
        const frag = bufferPart(6);

        expect(fragmentTracker.getState(frag)).to.equal(FragmentState.OK);
      });

      it('loads the next segment after its last part is buffered', function () {
        loadPart5AfterBufferingParts0To4();
        updatePlaylist(playlistWithSegment11);
        bufferPart(5);
        loadPart(6);
        bufferPart(6);
        updatePlaylist(playlistWithFirstPartOf12);

        streamController['doTickIdle']();
        expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
          '12.0.m4s',
        ]);
      });
    });

    describe('when EXTINF is published with the first part of the next segment', function () {
      it('loads the last part when it is published while the part before it is appending', function () {
        loadPart5AfterBufferingParts0To4();
        updatePlaylist(playlistWithLastPartOf11);
        const frag = bufferPart(5);

        expect(fragmentTracker.getState(frag)).to.equal(FragmentState.PARTIAL);
        streamController['doTickIdle']();
        expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
          '11.6.m4s',
        ]);
      });

      it('loads the next segment after its last part is buffered', function () {
        loadPart5AfterBufferingParts0To4();
        updatePlaylist(playlistWithLastPartOf11);
        bufferPart(5);
        loadPart(6);
        bufferPart(6);
        updatePlaylist(playlistWithFirstPartOf12);

        streamController['doTickIdle']();
        expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
          '12.0.m4s',
        ]);
      });
    });

    it('loads parts of the next segment after a segment loaded whole', function () {
      const playlistWithSegment12 =
        playlistThroughPart5Of11 + lastPartOf11 + segment11 + segment12;
      updatePlaylist(playlistWithSegment12 + preloadHint('13.0.m4s'));
      level
        .details!.partList!.filter((part) => part.fragment.sn === 11)
        .forEach((part) => setPartMedia(part));
      const frag12 = getFragmentWithSN(
        level.details,
        12,
        null,
      ) as MediaFragment;
      const { start, end } = frag12;
      frag12.setElementaryStreamInfo(
        ElementaryStreamTypes.VIDEO,
        start,
        end,
        start,
        end,
      );
      hls.trigger(Events.FRAG_LOADED, {
        frag: frag12,
        part: null,
        payload: new ArrayBuffer(0),
        networkDetails: null,
      });
      hls.trigger(Events.BUFFER_APPENDED, {
        type: 'video',
        frag: frag12,
        part: null,
        chunkMeta: new ChunkMetadata(frag12.level, frag12.sn, 0),
        parent: frag12.type,
        timeRanges: { video: new TimeRangesMock([0, end]) },
      });
      hls.trigger(Events.FRAG_BUFFERED, {
        frag: frag12,
        part: null,
        stats: frag12.stats,
        id: frag12.type,
      });
      streamController['fragCurrent'] = streamController['fragPrevious'] =
        frag12;
      streamController['nextLoadPosition'] = end;
      // Buffered media ends just short of the segment's playlist end
      const bufferEnd = end - 0.004;
      getMainFwdBufferInfo.returns({
        len: bufferEnd - 3,
        start: 3,
        end: bufferEnd,
        nextStart: undefined,
        buffered: [{ start: 3, end: bufferEnd }],
        bufferedIndex: 0,
      });
      updatePlaylist(
        playlistWithSegment12 + firstPartOf13 + preloadHint('13.1.m4s'),
      );

      streamController['doTickIdle']();
      expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
        '13.0.m4s',
      ]);
    });

    it('loads the last part when buffered media runs past the declared part durations', function () {
      updatePlaylist(
        withOverrun(playlistThroughPart5Of11 + preloadHint('11.6.m4s')),
      );
      level
        .details!.partList!.slice(0, 5)
        .forEach((part) => setPartMedia(part, 1.002));
      loadPart(5);
      updatePlaylist(withOverrun(playlistWithFirstPartOf12));
      bufferPart(5, 1.002);

      streamController['doTickIdle']();
      expect(partsLoading.map((part) => part.relurl)).to.deep.equal([
        '11.6.m4s',
      ]);
    });
  });

  describe('synchronizeToLiveEdge', function () {
    const edge = 16.16109705215417;
    const liveSyncPosition = 14.161097052154169;
    let details: LevelDetails;

    const setMedia = (currentTime: number, ...ranges: [number, number][]) => {
      const media = {
        currentTime,
        duration: 16.161111,
        readyState: 2,
        buffered: new TimeRangesMock(...ranges),
      } as unknown as HTMLMediaElement;
      streamController['media'] = media;
      return media;
    };

    beforeEach(function () {
      details = new LevelDetails('');
      details.live = true;
      details.targetduration = 2;
      for (let sn = 1; sn <= 8; sn++) {
        const frag = new Fragment(PlaylistLevelType.MAIN, '') as MediaFragment;
        frag.sn = sn;
        frag.setStart(((sn - 1) * edge) / 8);
        frag.duration = edge / 8;
        details.fragments.push(frag);
      }
      sinon.stub(hls, 'liveSyncPosition').get(() => liveSyncPosition);
      streamController['_hasEnoughToStart'] = true;
    });

    it('does not seek when playback stalls past the live edge in the buffered range containing the edge (#8264)', function () {
      const media = setMedia(16.161111, [10.100702, 16.161111]);
      streamController['synchronizeToLiveEdge'](details);
      expect(media.currentTime).to.equal(16.161111);
    });

    it('seeks to the live sync position when playback is past the live edge in a buffered range after the edge', function () {
      const media = setMedia(17, [10.100702, 16.1], [16.5, 18]);
      streamController['synchronizeToLiveEdge'](details);
      expect(media.currentTime).to.equal(liveSyncPosition);
    });
  });

  describe('onError MEDIA_SOURCE_REQUIRES_RESET', function () {
    const resetError = (
      name: string,
      frag: MediaFragment,
      part: Part | null = null,
    ): ErrorData => {
      const error = new Error(
        'video SourceBuffer error. MediaSource readyState: ended',
      );
      error.name = name;
      return {
        type: ErrorTypes.MEDIA_ERROR,
        details: ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET,
        fatal: false,
        error,
        parent: PlaylistLevelType.MAIN,
        sourceBufferName: 'audiovideo',
        frag,
        part,
      };
    };
    // Live playlist with two parts per segment, on level 0
    const setLevelDetails = (count: number, live = true) => {
      const details = new LevelDetails('');
      details.live = live;
      details.startSN = 0;
      details.endSN = count - 1;
      details.partList = [];
      for (let sn = 0; sn < count; sn++) {
        const frag = new Fragment(PlaylistLevelType.MAIN, '') as MediaFragment;
        frag.sn = sn;
        frag.level = 0;
        frag.relurl = `${sn}.mp4`;
        frag.setStart(sn * 2);
        frag.duration = 2;
        details.fragments.push(frag);
        let previous: Part | undefined;
        for (let index = 0; index < 2; index++) {
          previous = new Part(
            new AttrList({
              DURATION: '1',
              INDEPENDENT: 'YES',
              URI: `${sn}.${index}.mp4`,
            }),
            frag,
            '',
            index,
            previous,
          );
          details.partList.push(previous);
        }
      }
      if (!live) {
        details.fragments[count - 1].endList = true;
      }
      const level = new Level({ name: '', url: '', attrs, bitrate: 500000 });
      level.details = details;
      streamController['levels'] = [level];
      return details;
    };
    const appendParts = (details: LevelDetails, sn: number) => {
      fragmentTracker.fragBuffered(details.fragments[sn], true);
      details.partList!.forEach((part) => {
        if (part.fragment.sn === sn) {
          part.elementaryStreams.video = {
            startPTS: part.start,
            endPTS: part.end,
            startDTS: part.start,
            endDTS: part.end,
          };
        }
      });
    };
    // `offset` shifts the parsed media times of the part from its playlist times
    const refuse = (
      frag: MediaFragment,
      part: Part | null = null,
      offset = 0,
    ) => {
      if (part) {
        part.elementaryStreams.audiovideo = {
          startPTS: part.start + offset,
          endPTS: part.end + offset,
          startDTS: part.start + offset,
          endDTS: part.end + offset,
        };
      }
      streamController['onError'](
        Events.ERROR,
        resetError(SOURCE_BUFFER_ERROR_NAME, frag, part),
      );
    };
    it('marks the fragment as a gap after a SourceBuffer error', function () {
      const frag = setLevelDetails(4).fragments[3];
      streamController['onError'](
        Events.ERROR,
        resetError(SOURCE_BUFFER_ERROR_NAME, frag),
      );
      expect(frag.gap).to.equal(true);
      expect(fragmentTracker.getState(frag)).to.equal(FragmentState.PARTIAL);
    });

    it('ignores a reset that another append error caused', function () {
      const frag = setLevelDetails(4).fragments[3];
      streamController['onError'](
        Events.ERROR,
        resetError('InvalidStateError', frag),
      );
      expect(frag.gap).to.not.equal(true);
      expect(fragmentTracker.getState(frag)).to.equal(FragmentState.NOT_LOADED);
    });

    it('also marks the previous fragment when the buffer ends short of a refused first part', function () {
      const details = setLevelDetails(4);
      appendParts(details, 1);
      // the tail of fragment 1 never reached the buffer: a 0.5s hole before fragment 2 at 4s
      streamController['media'] = {
        buffered: new TimeRangesMock([0, 3.5]),
      } as unknown as HTMLMediaElement;
      refuse(details.fragments[2], details.partList![4]);
      expect(details.fragments[1].gap).to.equal(true);
      expect(details.fragments[2].gap).to.equal(true);
    });

    it('does not mark the previous fragment when the buffer reaches a refused first part', function () {
      const details = setLevelDetails(4);
      appendParts(details, 1);
      // a hole smaller than maxBufferHole is contiguous
      streamController['media'] = {
        buffered: new TimeRangesMock([0, 3.98]),
      } as unknown as HTMLMediaElement;
      refuse(details.fragments[2], details.partList![4]);
      expect(details.fragments[1].gap).to.not.equal(true);
      expect(details.fragments[2].gap).to.equal(true);
    });

    it('measures the hole from the parsed start of the refused part', function () {
      const details = setLevelDetails(4);
      appendParts(details, 1);
      // media runs 0.15s ahead of playlist times and fragment 1 is fully buffered
      streamController['media'] = {
        buffered: new TimeRangesMock([0, 3.85]),
      } as unknown as HTMLMediaElement;
      refuse(details.fragments[2], details.partList![4], -0.15);
      expect(details.fragments[1].gap).to.not.equal(true);
    });

    it('reads the refused part before marking when the other SourceBuffer appended it', function () {
      const details = setLevelDetails(4);
      appendParts(details, 1);
      streamController['media'] = {
        buffered: new TimeRangesMock([0, 3.5]),
      } as unknown as HTMLMediaElement;
      const part = details.partList![4];
      part.elementaryStreams.video = {
        startPTS: part.start,
        endPTS: part.end,
        startDTS: part.start,
        endDTS: part.end,
      };
      // the audio append of the same part went through before the video one was refused
      fragmentTracker['onBufferAppended'](Events.BUFFER_APPENDED, {
        type: 'audio',
        frag: details.fragments[2],
        part,
        parent: PlaylistLevelType.MAIN,
        timeRanges: {},
      } as unknown as BufferAppendedData);
      streamController['onError'](Events.ERROR, {
        ...resetError(SOURCE_BUFFER_ERROR_NAME, details.fragments[2], part),
        sourceBufferName: 'video',
      });
      expect(details.fragments[1].gap).to.equal(true);
    });

    it('also marks the previous fragment when the buffer ends short of a refused whole fragment', function () {
      const details = setLevelDetails(4);
      appendParts(details, 1);
      // loaded without parts: the tail of fragment 1 never reached the buffer
      streamController['media'] = {
        buffered: new TimeRangesMock([0, 3.5]),
      } as unknown as HTMLMediaElement;
      const frag = details.fragments[2];
      frag.elementaryStreams.audiovideo = {
        startPTS: frag.start,
        endPTS: frag.end,
        startDTS: frag.start,
        endDTS: frag.end,
      };
      refuse(frag);
      expect(details.fragments[1].gap).to.equal(true);
      expect(details.fragments[2].gap).to.equal(true);
    });

    it('does not mark the previous fragment when it was not appended', function () {
      const details = setLevelDetails(4);
      refuse(details.fragments[2], details.partList![4]);
      expect(details.fragments[1].gap).to.not.equal(true);
      expect(details.fragments[2].gap).to.equal(true);
    });

    it('does not mark the previous fragment when a later part is refused', function () {
      const details = setLevelDetails(4);
      appendParts(details, 1);
      refuse(details.fragments[2], details.partList![5]);
      expect(details.fragments[1].gap).to.not.equal(true);
      expect(details.fragments[2].gap).to.equal(true);
    });

    it('does not mark fragments of an ended playlist', function () {
      const details = setLevelDetails(3, false);
      refuse(details.fragments[1]);
      refuse(details.fragments[2]);
      expect(fragmentTracker.getState(details.fragments[1])).to.equal(
        FragmentState.NOT_LOADED,
      );
      expect(fragmentTracker.getState(details.fragments[2])).to.equal(
        FragmentState.NOT_LOADED,
      );
    });

    it('marks the fragment of the current playlist when a refresh replaced the refused object', function () {
      const details = setLevelDetails(4);
      const refused = new Fragment(PlaylistLevelType.MAIN, '') as MediaFragment;
      refused.sn = 2;
      refused.level = 0;
      refuse(refused);
      expect(details.fragments[2].gap).to.equal(true);
    });

    it('selects the fragment after a refused fragment once a playlist refresh replaced it', function () {
      const details = setLevelDetails(4);
      refuse(details.fragments[2]);
      const refreshed = setLevelDetails(5);
      mergeDetails(details, refreshed, logger);
      const frag = streamController['getNextFragment'](
        refreshed.fragments[2].start,
        refreshed,
      );
      expect(frag?.sn).to.equal(3);
    });

    it('keeps the gap across a media detach', function () {
      const details = setLevelDetails(4);
      streamController['media'] = {
        currentTime: 1,
        addEventListener() {},
        removeEventListener() {},
      } as unknown as HTMLMediaElement;
      refuse(details.fragments[2]);
      streamController['onMediaDetaching'](Events.MEDIA_DETACHING, {});
      expect(details.fragments[2].gap).to.equal(true);
    });
  });

  describe('fragment loading', function () {
    function fragStateStub(state) {
      return sinon.stub(fragmentTracker, 'getState').callsFake(() => state);
    }

    let triggerSpy;
    let frag;
    let level;
    beforeEach(function () {
      streamController['levels'] = [
        new Level({
          name: '',
          url: '',
          attrs,
          bitrate: 500000,
        }),
      ];
      triggerSpy = sinon.spy(hls, 'trigger');
      frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.level = 0;
      frag.url = 'file';
      level = new Level({
        attrs: new AttrList({}),
        bitrate: 1,
        name: '',
        url: '',
      });
      level.details = new LevelDetails('');
      level.details.fragments.push(frag);
    });

    function assertLoadingState(frag) {
      expect(triggerSpy).to.have.been.calledWith(Events.FRAG_LOADING, {
        frag,
        targetBufferTime: 0,
      });
      expect(streamController.state).to.equal(State.FRAG_LOADING);
    }

    function assertNotLoadingState() {
      expect(triggerSpy).to.not.have.been.called;
      expect(streamController.state).to.not.equal(State.FRAG_LOADING);
    }

    it('should load a complete fragment which has not been previously appended', function () {
      fragStateStub(FragmentState.NOT_LOADED);
      streamController['loadFragment'](frag, level, 0);
      assertLoadingState(frag);
    });

    it('should not load a fragment which has completely & successfully loaded', function () {
      fragStateStub(FragmentState.OK);
      streamController['loadFragment'](frag, level, 0);
      assertNotLoadingState();
    });

    it('should not load a fragment while it is appending', function () {
      fragStateStub(FragmentState.APPENDING);
      streamController['loadFragment'](frag, level, 0);
      assertNotLoadingState();
    });
  });

  describe('seekToStartPos', function () {
    const sandbox = sinon.createSandbox();
    const bufStart = 5;

    beforeEach(function () {
      // @ts-ignore
      streamController.gapController = {
        poll: function () {},
        destroy: function () {},
      };
      streamController['media'] = {
        buffered: {
          start() {
            return bufStart;
          },
          end() {
            return bufStart;
          },
          length: 1,
        },
        currentTime: 0,
        readyState: 4,
      } as any as HTMLMediaElement;
      streamController['mediaBuffer'] = null;
    });
    afterEach(function () {
      sandbox.restore();
    });

    it('should seek to start pos when data is first loaded', function () {
      const firstFrag = new Fragment(
        PlaylistLevelType.MAIN,
        '',
      ) as MediaFragment;
      firstFrag.duration = 5.0;
      firstFrag.level = 1;
      firstFrag.setStart(0);
      firstFrag.sn = 1;
      firstFrag.cc = 0;
      firstFrag.elementaryStreams.video = {
        startDTS: 0,
        startPTS: 0,
        endDTS: 5,
        endPTS: 5,
      };
      // @ts-ignore
      const seekStub = sandbox.stub(streamController, 'seekToStartPos');
      streamController['fragCurrent'] = streamController['fragPrevious'] =
        firstFrag;
      streamController['onFragBuffered'](Events.FRAG_BUFFERED, {
        stats: new LoadStats(),
        frag: firstFrag,
        part: null,
        id: firstFrag.type,
      });
      expect(seekStub).to.have.been.calledOnce;
    });

    it('sets hasEnoughToStart after seeking to the start position', function () {
      const firstFrag = new Fragment(
        PlaylistLevelType.MAIN,
        '',
      ) as MediaFragment;
      firstFrag.duration = 5.0;
      firstFrag.level = 1;
      firstFrag.setStart(0);
      firstFrag.sn = 1;
      firstFrag.cc = 0;
      firstFrag.elementaryStreams.video = {
        startDTS: 0,
        startPTS: 0,
        endDTS: 5,
        endPTS: 5,
      };
      let hasEnoughToStartWhenSeeking: boolean | undefined;
      // @ts-ignore
      sandbox.stub(streamController, 'seekToStartPos').callsFake(() => {
        hasEnoughToStartWhenSeeking = streamController.hasEnoughToStart;
      });
      streamController['fragCurrent'] = streamController['fragPrevious'] =
        firstFrag;
      streamController['onFragBuffered'](Events.FRAG_BUFFERED, {
        stats: new LoadStats(),
        frag: firstFrag,
        part: null,
        id: firstFrag.type,
      });
      expect(hasEnoughToStartWhenSeeking).to.equal(false);
      expect(streamController.hasEnoughToStart).to.equal(true);
    });

    it('should seek to start pos when media is buffered and seek to segment boundary', function () {
      streamController['config'].startOnSegmentBoundary = true;
      streamController['startPosition'] = 7;
      streamController['media']?.buffered;
      streamController['media'] = {
        buffered: {
          start() {
            return 5;
          },
          length: 1,
        },
        currentTime: 0,
      } as any as HTMLMediaElement;

      streamController['seekToStartPos']();
      expect(streamController['media']!.currentTime).to.equal(5);
    });

    it('should seek to start pos when media is buffered and not seek to segment boundary', function () {
      streamController['config'].startOnSegmentBoundary = false;
      streamController['startPosition'] = 7;
      streamController['media']?.buffered;
      streamController['media'] = {
        buffered: {
          start() {
            return 5;
          },
          length: 1,
        },
        currentTime: 0,
      } as any as HTMLMediaElement;

      streamController['seekToStartPos']();
      expect(streamController['media']!.currentTime).to.equal(7);
    });

    describe('seekToStartPos', function () {
      it('should seek to startPosition when startPosition is not buffered & the media is not seeking', function () {
        streamController['startPosition'] = 5;
        streamController['seekToStartPos']();
        expect(streamController['media']!.currentTime).to.equal(5);
      });

      it('should not seek to startPosition when it is buffered', function () {
        streamController['startPosition'] = 5;
        streamController['media']!.currentTime = 5;
        streamController['seekToStartPos']();
        expect(streamController['media']!.currentTime).to.equal(5);
      });
    });

    describe('startLoad', function () {
      beforeEach(function () {
        hls.trigger(Events.LEVELS_UPDATED, {
          levels: [
            new Level({
              name: '',
              url: '',
              attrs,
              bitrate: 500000,
            }),
            new Level({
              name: '',
              url: '',
              attrs,
              bitrate: 250000,
            }),
            new Level({
              name: '',
              url: '',
              attrs,
              bitrate: 750000,
            }),
          ],
        });
        streamController['media'] = null;
      });
      it('should not start when controller does not have level data', function () {
        streamController['levels'] = null;
        streamController.startLoad(-1);
        assertStreamControllerStopped(streamController);
      });

      it('should start when controller has level data', function () {
        streamController.startLoad(5);
        assertStreamControllerStarted(streamController);
        expect(streamController['nextLoadPosition']).to.equal(5);
        expect(streamController['startPosition']).to.equal(5);
        expect(streamController['lastCurrentTime']).to.equal(5);
      });

      it('should set startPosition to lastCurrentTime if unset and lastCurrentTime > 0 after parsing segments', function () {
        streamController['lastCurrentTime'] = 5;
        streamController['initPTS'].push({
          baseTime: 0,
          timescale: 1,
          trackId: 0,
        });
        streamController.startLoad(-1);
        assertStreamControllerStarted(streamController);
        expect(streamController['nextLoadPosition']).to.equal(5);
        expect(streamController['startPosition']).to.equal(5);
        expect(streamController['lastCurrentTime']).to.equal(5);
      });

      it('should set startPosition when passed as an argument', function () {
        streamController.startLoad(123);
        assertStreamControllerStarted(streamController);
        expect(streamController['nextLoadPosition']).to.equal(123);
        expect(streamController['startPosition']).to.equal(123);
        expect(streamController['lastCurrentTime']).to.equal(123);
      });

      it('should set startPosition to -1 when passed as an argument', function () {
        streamController.startLoad(-1);
        assertStreamControllerStarted(streamController);
        expect(streamController['nextLoadPosition']).to.equal(-1);
        expect(streamController['startPosition']).to.equal(-1);
        expect(streamController['lastCurrentTime']).to.equal(-1);
      });

      it('sets up for a bandwidth test if starting at auto', function () {
        streamController['startFragRequested'] = false;
        hls.startLevel = -1;

        streamController.startLoad(-1);
        expect(streamController['level']).to.equal(0);
        expect(streamController['bitrateTest']).to.be.true;
      });

      it('should not signal a bandwidth test if config.testBandwidth is false', function () {
        streamController['startFragRequested'] = false;
        hls.startLevel = -1;
        hls.nextAutoLevel = 2;
        hls.config.testBandwidth = false;

        streamController.startLoad(-1);
        expect(streamController['level']).to.equal(2);
        expect(streamController['bitrateTest']).to.be.false;
      });

      it('should not signal a bandwidth test with only one level', function () {
        streamController['startFragRequested'] = false;
        hls.trigger(Events.LEVELS_UPDATED, {
          levels: [
            new Level({
              name: '',
              url: '',
              attrs,
              bitrate: 250000,
            }),
          ],
        });
        hls.startLevel = -1;

        streamController.startLoad(-1);
        expect(streamController['level']).to.equal(hls.nextAutoLevel);
        expect(streamController['bitrateTest']).to.be.false;
      });
    });
  });

  describe('getBufferOutput', function () {
    let media: any;
    let mediaBuffer: any;

    beforeEach(function () {
      media = { buffered: new TimeRangesMock() };
      mediaBuffer = { buffered: new TimeRangesMock() };
      streamController['media'] = media;
    });

    it('should return media when altAudio is DISABLED', function () {
      streamController['altAudio'] = 0; // AlternateAudio.DISABLED
      streamController['mediaBuffer'] = mediaBuffer;
      expect(streamController['getBufferOutput']()).to.equal(media);
    });

    it('should return media when altAudio is SWITCHING', function () {
      streamController['altAudio'] = 1; // AlternateAudio.SWITCHING
      streamController['mediaBuffer'] = mediaBuffer;
      expect(streamController['getBufferOutput']()).to.equal(media);
    });

    it('should return mediaBuffer when altAudio is SWITCHED', function () {
      streamController['altAudio'] = 2; // AlternateAudio.SWITCHED
      streamController['mediaBuffer'] = mediaBuffer;
      expect(streamController['getBufferOutput']()).to.equal(mediaBuffer);
    });

    it('should return media when mediaBuffer is null even if altAudio is SWITCHED', function () {
      streamController['altAudio'] = 2; // AlternateAudio.SWITCHED
      streamController['mediaBuffer'] = null;
      expect(streamController['getBufferOutput']()).to.equal(media);
    });
  });

  describe('BUFFER_EOS while switching alternate audio', function () {
    let triggerSpy;

    beforeEach(function () {
      const level = new Level({
        attrs: new AttrList({}),
        bitrate: 1,
        name: '',
        url: '',
      });
      level.details = new LevelDetails('');
      streamController['levels'] = [level];
      streamController['levelLastLoaded'] = level;
      streamController['media'] = { readyState: 0 } as any;
      streamController['loadedmetadata'] = true;
      sinon.stub(hls, 'loadLevel').get(() => 0);
      sinon
        .stub(hls, 'nextLoadLevel')
        .get(() => 0)
        .set(() => {});
      sinon.stub(streamController as any, 'getMainFwdBufferInfo').returns({
        len: 0,
        start: 0,
        end: 0,
        nextStart: undefined,
      });
      sinon
        .stub(streamController as any, 'getLevelDetails')
        .returns(level.details);
      sinon.stub(streamController as any, '_streamEnded').returns(true);
      triggerSpy = sinon.spy(hls, 'trigger');
      streamController.state = State.IDLE;
    });

    it('does not trigger BUFFER_EOS while the audio track switch is in progress', function () {
      streamController['altAudio'] = 1; // AlternateAudio.SWITCHING
      streamController['doTickIdle']();
      expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_EOS);
      expect(streamController.state).to.not.equal(State.ENDED);
    });

    it('triggers a video-only BUFFER_EOS once the audio track switch completed', function () {
      streamController['altAudio'] = 2; // AlternateAudio.SWITCHED
      streamController['doTickIdle']();
      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_EOS, {
        type: 'video',
      });
      expect(streamController.state).to.equal(State.ENDED);
    });
  });

  describe('checkFragmentChanged override', function () {
    let media: any;
    let mockFrag: Fragment;

    beforeEach(function () {
      mockFrag = new Fragment(PlaylistLevelType.MAIN, 'test.ts');
      mockFrag.sn = 1;
      mockFrag.level = 0;
      mockFrag.setStart(5);
      mockFrag.duration = 10;

      media = {
        readyState: 4,
        seeking: false,
        currentTime: 7,
        buffered: new TimeRangesMock([5, 15]),
      };
      streamController['media'] = media;
      streamController['fragmentTracker'].getAppendedFrag = sinon
        .stub()
        .returns(mockFrag);
    });

    it('should trigger FRAG_CHANGED event when fragment changes', function () {
      const triggerSpy = sinon.spy(hls, 'trigger');
      const oldFrag = new Fragment(
        PlaylistLevelType.MAIN,
        'old.ts',
      ) as MediaFragment;
      oldFrag.sn = 0;
      oldFrag.level = 0;
      streamController['fragPlaying'] = oldFrag;

      const result = streamController['checkFragmentChanged']();

      expect(result).to.be.true;
      const calls = triggerSpy.getCalls();
      let fragChangedCall;
      for (let i = 0; i < calls.length; i++) {
        if (calls[i].args[0] === Events.FRAG_CHANGED) {
          fragChangedCall = calls[i];
          break;
        }
      }
      expect(fragChangedCall).to.exist;
      expect(fragChangedCall?.args[1]).to.have.property('frag', mockFrag);
    });

    it('should trigger LEVEL_SWITCHED event when level changes', function () {
      const triggerSpy = sinon.spy(hls, 'trigger');
      const oldFrag = new Fragment(
        PlaylistLevelType.MAIN,
        'old.ts',
      ) as MediaFragment;
      oldFrag.sn = 0;
      oldFrag.level = 1;

      streamController['fragPlaying'] = oldFrag;

      streamController['checkFragmentChanged']();

      const calls = triggerSpy.getCalls();
      let levelSwitchedCall;
      for (let i = 0; i < calls.length; i++) {
        if (calls[i].args[0] === Events.LEVEL_SWITCHED) {
          levelSwitchedCall = calls[i];
          break;
        }
      }
      expect(levelSwitchedCall).to.exist;
      expect(levelSwitchedCall?.args[1]).to.have.property('level', 0);
    });

    it('should return false when fragment has not changed', function () {
      streamController['fragPlaying'] = mockFrag as MediaFragment;

      const result = streamController['checkFragmentChanged']();

      expect(result).to.be.false;
    });
  });

  describe('flush lower quality back buffer when loopBackBufferFlush and media is looped', function () {
    let triggerSpy: sinon.SinonSpy;
    let bufferController: BufferController;

    function createMediaMock(options: {
      loop: boolean;
      currentTime: number;
    }): HTMLMediaElement {
      return {
        readyState: 4,
        seeking: false,
        currentTime: options.currentTime,
        loop: options.loop,
        buffered: new TimeRangesMock([0, options.currentTime + 10]),
        addEventListener: sinon.stub(),
        removeEventListener: sinon.stub(),
      } as unknown as HTMLMediaElement;
    }

    function createFragment(
      sn: number,
      level: number,
      start: number,
      options?: { partial?: boolean },
    ): MediaFragment {
      const frag = new Fragment(PlaylistLevelType.MAIN, `frag-${sn}.ts`);
      frag.sn = sn;
      frag.level = level;
      frag.setStart(start);
      frag.duration = 10;
      frag.setElementaryStreamInfo(
        ElementaryStreamTypes.VIDEO,
        start,
        start + 10,
        start,
        start + 10,
        options?.partial ?? false,
      );
      return frag as MediaFragment;
    }

    function getBufferFlushingCalls() {
      return triggerSpy
        .getCalls()
        .filter((call) => call.args[0] === Events.BUFFER_FLUSHING);
    }

    beforeEach(function () {
      triggerSpy = sinon.spy(hls, 'trigger');
      bufferController = hls['bufferController'] as BufferController;
    });

    afterEach(function () {
      triggerSpy.restore();
    });

    function setupLevelDetails(fragments: MediaFragment[]) {
      const details = new LevelDetails('');
      details.fragments = fragments;
      details.startSN = fragments[0]?.sn as number;
      details.endSN = fragments[fragments.length - 1]?.sn as number;
      bufferController['details'] = details;
    }

    function attachMediaAndStubTracker(
      media: HTMLMediaElement,
      frag: MediaFragment,
    ) {
      hls.trigger(Events.MEDIA_ATTACHED, { media });
      // Set media directly on buffer-controller to avoid MEDIA_ATTACHING
      // side effects (MediaSource creation) that leak into other tests.
      bufferController['media'] = media;
      // Set up a mock source buffer so flushBackBuffer can iterate and flush
      const mockSourceBuffer = {
        buffered: media.buffered,
        updating: false,
        addEventListener: sinon.stub(),
        removeEventListener: sinon.stub(),
        remove: sinon.stub(),
      };
      bufferController['sourceBuffers'] = [
        ['video', mockSourceBuffer as any],
        [null, null],
      ];
      bufferController['tracks'] = {
        video: { buffer: mockSourceBuffer },
      } as any;
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag);
    }

    it('should flush up to the start of fragPlaying on level upgrade', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: true, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const frag1 = createFragment(1, 0, 10);
      const newFrag = createFragment(2, 2, 20);

      setupLevelDetails([frag0, frag1, newFrag]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();

      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag);
      streamController.tick();

      const flushCalls = getBufferFlushingCalls();
      expect(flushCalls).to.have.length(1);
      expect(flushCalls[0].args[1]).to.deep.include({
        startOffset: 0,
        endOffset: 19.75,
      });
    });

    it('should trigger BUFFER_FLUSHING on level upgrade when loopBackBufferFlush is unset and media.loop is true', function () {
      hls.config.loopBackBufferFlush = undefined;
      const media = createMediaMock({ loop: true, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const frag1 = createFragment(1, 0, 10);
      const newFrag = createFragment(2, 2, 20);

      setupLevelDetails([frag0, frag1, newFrag]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();

      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag);
      streamController.tick();

      const flushCalls = getBufferFlushingCalls();
      expect(flushCalls).to.have.length(1);
      expect(flushCalls[0].args[1]).to.deep.include({
        startOffset: 0,
        endOffset: 19.75,
      });
    });

    it('should not trigger BUFFER_FLUSHING when loopBackBufferFlush is unset and media.loop is false', function () {
      hls.config.loopBackBufferFlush = undefined;
      const media = createMediaMock({ loop: false, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const newFrag = createFragment(2, 2, 20);

      setupLevelDetails([frag0, newFrag]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag);
      streamController.tick();

      expect(getBufferFlushingCalls()).to.have.length(0);
    });

    it('should not trigger BUFFER_FLUSHING when loopBackBufferFlush is disabled', function () {
      hls.config.loopBackBufferFlush = false;
      const media = createMediaMock({ loop: true, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const newFrag = createFragment(2, 2, 20);

      setupLevelDetails([frag0, newFrag]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag);
      streamController.tick();

      expect(getBufferFlushingCalls()).to.have.length(0);
    });

    it('should not trigger BUFFER_FLUSHING when media.loop is false', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: false, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const newFrag = createFragment(2, 2, 20);

      setupLevelDetails([frag0, newFrag]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag);
      streamController.tick();

      expect(getBufferFlushingCalls()).to.have.length(0);
    });

    it('should not trigger BUFFER_FLUSHING when level has not changed', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: true, currentTime: 15 });
      const frag0 = createFragment(0, 0, 0);
      const frag1 = createFragment(1, 0, 10);

      setupLevelDetails([frag0, frag1]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag1);
      streamController.tick();

      expect(getBufferFlushingCalls()).to.have.length(0);
    });

    it('should not trigger BUFFER_FLUSHING when fragPlaying is the first fragment', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: true, currentTime: 5 });
      const frag0 = createFragment(0, 0, 0);
      const newFrag0 = createFragment(0, 2, 0);

      setupLevelDetails([frag0]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      // Replace level details with the new level's fragment at position 0
      setupLevelDetails([newFrag0]);
      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag0);
      streamController.tick();

      expect(getBufferFlushingCalls()).to.have.length(0);
    });

    it('should not trigger BUFFER_FLUSHING twice for the same level upgrade', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: true, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const frag1 = createFragment(1, 0, 10);
      const frag2 = createFragment(2, 2, 20);
      const frag3 = createFragment(3, 2, 30);

      setupLevelDetails([frag0, frag1, frag2, frag3]);

      // Level 0→2: should flush
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag2);
      streamController.tick();
      expect(getBufferFlushingCalls()).to.have.length(1);

      // Still level 2, no level change: should not flush again
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag3);
      streamController.tick();
      expect(getBufferFlushingCalls()).to.have.length(1);
    });

    it('should trigger BUFFER_FLUSHING again after level downgrade then upgrade', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: true, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const frag1 = createFragment(1, 0, 10);
      const frag2 = createFragment(2, 2, 20);
      const frag3 = createFragment(3, 1, 30);
      const frag4 = createFragment(4, 2, 40);

      setupLevelDetails([frag0, frag1, frag2, frag3, frag4]);

      // Level 0→2: first flush
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag2);
      streamController.tick();
      expect(getBufferFlushingCalls()).to.have.length(1);

      // Level 2→1: downgrade, no flush
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag3);
      streamController.tick();
      expect(getBufferFlushingCalls()).to.have.length(1);

      // Level 1→2: upgrade again, should flush
      fragmentTracker.getAppendedFrag = sinon.stub().returns(frag4);
      streamController.tick();

      const flushCalls = getBufferFlushingCalls();
      expect(flushCalls).to.have.length(2);
      expect(flushCalls[0].args[1]).to.deep.include({
        startOffset: 0,
        endOffset: 19.75,
      });
      // Second flush: frag4 is independent (start=40)
      expect(flushCalls[1].args[1]).to.deep.include({
        startOffset: 0,
        endOffset: 39.75,
      });
    });

    it('should not trigger BUFFER_FLUSHING when playing fragment is partial', function () {
      hls.config.loopBackBufferFlush = true;
      const media = createMediaMock({ loop: true, currentTime: 25 });
      const frag0 = createFragment(0, 0, 0);
      const frag1 = createFragment(1, 0, 10);
      const newFrag = createFragment(2, 2, 20, { partial: true });

      setupLevelDetails([frag0, frag1, newFrag]);
      attachMediaAndStubTracker(media, frag0);
      streamController.tick();
      fragmentTracker.getAppendedFrag = sinon.stub().returns(newFrag);
      streamController.tick();

      expect(getBufferFlushingCalls()).to.have.length(0);
    });
  });

  describe('abortCurrentFrag override', function () {
    it('should clear backtrackFragment and call super', function () {
      const mockFrag = new Fragment(PlaylistLevelType.MAIN, 'test.ts');
      mockFrag.abortRequests = sinon.stub();
      streamController['fragCurrent'] = mockFrag;
      streamController['backtrackFragment'] = new Fragment(
        PlaylistLevelType.MAIN,
        'backtrack.ts',
      );
      streamController['state'] = State.FRAG_LOADING;

      streamController['abortCurrentFrag']();

      expect(streamController['backtrackFragment']).to.be.undefined;
      expect(streamController['fragCurrent']).to.be.null;
      expect(streamController['state']).to.equal(State.IDLE);
    });

    describe('before anything is buffered', function () {
      const loadLevel = (level: number, durations: number[]) => {
        const details = M3U8Parser.parseLevelPlaylist(
          `#EXTM3U
#EXT-X-TARGETDURATION:5
${durations.map((duration, i) => `#EXTINF:${duration},\n${i}.ts`).join('\n')}
#EXT-X-ENDLIST`,
          `http://www.example.com/${level}.m3u8`,
          level,
          PlaylistLevelType.MAIN,
          0,
          null,
        );
        hls.trigger(Events.LEVEL_LOADED, {
          details,
          id: 0,
          level,
          networkDetails: new Response('ok'),
          stats: new LoadStats(),
          deliveryDirectives: null,
          levelInfo: hls.levels[level],
        });
      };

      beforeEach(function () {
        loadManifest(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000
0.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000
1.m3u8`);
        sinon
          .stub(streamController['fragmentLoader'], 'load')
          .callsFake((frag) => {
            frag.loader = { abort() {}, destroy() {} } as any;
            return new Promise(() => {});
          });
        streamController['media'] = streamController['mediaBuffer'] = {
          buffered: new TimeRangesMock(),
          currentTime: 0,
          readyState: 0,
          seeking: false,
        } as any as HTMLMediaElement;
        hls.startLevel = 1;
        streamController.startLoad(8.09);
        loadLevel(1, [4, 4, 4, 4, 4]);
        expect(streamController['fragCurrent']).to.include({
          level: 1,
          start: 8,
        });
      });

      it('should keep the playhead at the start position when the first fragment is aborted', function () {
        streamController['abortCurrentFrag']();

        expect(streamController['playhead']).to.equal(8.09);
      });

      it('should load the start position when a level switch aborts the first fragment', function () {
        // Switch levels while the fragment containing the start position is loading
        hls.loadLevel = 0;
        loadLevel(0, [3, 3, 3, 3, 3, 3]);
        expect(streamController['fragCurrent']).to.include({
          level: 0,
          start: 6,
        });
      });
    });
  });
});
