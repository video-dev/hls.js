import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { State } from '../../../src/controller/base-stream-controller';
import { FragmentTracker } from '../../../src/controller/fragment-tracker';
import {
  PART_END_TOLERANCE,
  SubtitleStreamController,
} from '../../../src/controller/subtitle-stream-controller';
import Decrypter from '../../../src/crypt/decrypter';
import { ErrorDetails } from '../../../src/errors';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import {
  Fragment,
  type MediaFragment,
  Part,
} from '../../../src/loader/fragment';
import KeyLoader from '../../../src/loader/key-loader';
import { LevelDetails } from '../../../src/loader/level-details';
import M3U8Parser from '../../../src/loader/m3u8-parser';
import { PlaylistLevelType } from '../../../src/types/loader';
import { AttrList } from '../../../src/utils/attr-list';

use(sinonChai);

const mediaMock = {
  currentTime: 0,
  addEventListener() {},
  removeEventListener() {},
};

const tracksMock = [
  {
    id: 0,
    details: { url: '', fragments: [] },
    attrs: new AttrList({}),
  },
  {
    id: 1,
    attrs: new AttrList({}),
  },
];

describe('SubtitleStreamController', function () {
  let hls;
  let fragmentTracker;
  let keyLoader;
  let subtitleStreamController;

  beforeEach(function () {
    hls = new Hls({});
    mediaMock.currentTime = 0;
    fragmentTracker = new FragmentTracker(hls);
    keyLoader = new KeyLoader(hls.config, hls.logger);

    subtitleStreamController = new SubtitleStreamController(
      hls,
      fragmentTracker,
      keyLoader,
    );

    subtitleStreamController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: mediaMock,
    });
    subtitleStreamController.state = State.IDLE;
  });

  afterEach(function () {
    subtitleStreamController.onMediaDetaching(Events.MEDIA_DETACHING, {
      media: mediaMock,
    });
    hls.destroy();
  });

  describe('onSubtitleTracksUpdate', function () {
    beforeEach(function () {
      hls.trigger(Events.SUBTITLE_TRACKS_UPDATED, {
        subtitleTracks: tracksMock,
      });
    });

    it('should update tracks list', function () {
      expect(subtitleStreamController.levels).to.have.lengthOf(2);
      expect(subtitleStreamController.levels[0]).to.deep.include(tracksMock[0]);
      expect(subtitleStreamController.levels[1]).to.deep.include(tracksMock[1]);
    });
  });

  describe('onMediaDetaching', function () {
    beforeEach(function () {
      hls.trigger(Events.SUBTITLE_TRACKS_UPDATED, {
        subtitleTracks: tracksMock,
      });
      subtitleStreamController.tracksBuffered[0] = { start: 0, end: 10 };
    });

    it('should reset buffered ranges for each track', function () {
      subtitleStreamController.onMediaDetaching(Events.MEDIA_DETACHING, {});
      expect(subtitleStreamController.tracksBuffered).to.deep.equal([]);
    });
  });

  describe('onSubtitleTrackSwitch', function () {
    beforeEach(function () {
      subtitleStreamController.levels = tracksMock;
      subtitleStreamController.clearInterval = sinon.spy();
      subtitleStreamController.setInterval = sinon.spy();

      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, {
        id: 0,
      });
    });

    it('should call setInterval if details available', function () {
      expect(subtitleStreamController.setInterval).to.have.been.calledOnce;
    });

    it('should call clearInterval if no tracks present', function () {
      subtitleStreamController.levels = [];
      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, {
        id: 0,
      });
      expect(subtitleStreamController.clearInterval).to.have.been.calledOnce;
    });

    it('should call clearInterval if new track id === -1', function () {
      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, {
        id: -1,
      });
      expect(subtitleStreamController.clearInterval).to.have.been.calledOnce;
    });

    it('should cancel frag loading when disabling tracks', function () {
      subtitleStreamController.state = State.FRAG_LOADING;
      subtitleStreamController.fragCurrent = new Fragment(
        PlaylistLevelType.SUBTITLE,
        '',
      );
      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, {
        id: -1,
      });
      expect(subtitleStreamController.state).to.eq(State.IDLE);
      expect(subtitleStreamController.fragCurrent).to.eq(null);
    });

    it('should cancel frag loading when changing tracks', function () {
      subtitleStreamController.state = State.FRAG_LOADING;
      subtitleStreamController.fragCurrent = new Fragment(
        PlaylistLevelType.SUBTITLE,
        '',
      );
      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, {
        id: 0,
      });
      expect(subtitleStreamController.state).to.eq(State.IDLE);
      expect(subtitleStreamController.fragCurrent).to.eq(null);
    });
  });

  describe('onSubtitleTrackLoaded', function () {
    beforeEach(function () {
      subtitleStreamController.setInterval = sinon.spy();
      subtitleStreamController.levels = tracksMock;
    });

    // Details are in subtitle-track-controller.js' onSubtitleTrackLoaded handler
    it('should handle the event if the data matches the current track', function () {
      const details = { foo: 'bar', fragments: [] };
      subtitleStreamController.currentTrackId = 1;
      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 1,
        details: details,
      });
      expect(subtitleStreamController.levels[1].details).to.equal(details);
    });

    it('should ignore the event if the data does not match the current track', function () {
      const details = { foo: 'bar', fragments: [] };
      subtitleStreamController.currentTrackId = 0;
      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 1,
        details,
      });
      expect(subtitleStreamController.levels[0].details).to.not.equal(details);
      expect(subtitleStreamController.setInterval).to.not.have.been.called;
    });

    it('should ignore the event if there are no tracks, or the id is not within the tracks array', function () {
      subtitleStreamController.levels = [];
      subtitleStreamController.trackId = 0;
      const details = { foo: 'bar', fragments: [] };
      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 0,
        details,
      });
      expect(subtitleStreamController.levels[0]).to.not.exist;
      expect(subtitleStreamController.setInterval).to.not.have.been.called;
    });
  });

  describe('live subtitle playlist loaded before main playlist (#8271)', function () {
    let subtitleDetails: LevelDetails;
    let mainDetails: LevelDetails;
    let updatedSpy: sinon.SinonSpy;
    let tickImmediateSpy: sinon.SinonSpy;
    let loadFragmentStub: sinon.SinonStub;

    function parseLivePlaylist(
      type: PlaylistLevelType,
      segmentPrefix: string,
      mediaSequence: number = 0,
      discontinuitySequence: number = 0,
    ): LevelDetails {
      return M3U8Parser.parseLevelPlaylist(
        `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${mediaSequence}\n#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}\n#EXTINF:4.0,\n${segmentPrefix}0.${type === PlaylistLevelType.SUBTITLE ? 'vtt' : 'ts'}\n#EXTINF:4.0,\n${segmentPrefix}1.${type === PlaylistLevelType.SUBTITLE ? 'vtt' : 'ts'}\n`,
        'https://example.test/playlist.m3u8',
        0,
        type,
        0,
        null,
      );
    }

    beforeEach(function () {
      subtitleStreamController.levels = [
        { id: 0, attrs: new AttrList({ 'GROUP-ID': 'subs' }) },
      ];
      subtitleStreamController.currentTrackId = 0;
      updatedSpy = sinon.spy();
      hls.on(Events.SUBTITLE_TRACK_UPDATED, updatedSpy);
      tickImmediateSpy = sinon.spy(subtitleStreamController, 'tickImmediate');
      loadFragmentStub = sinon.stub(subtitleStreamController, 'loadFragment');

      mainDetails = parseLivePlaylist(PlaylistLevelType.MAIN, 'video');
      subtitleDetails = parseLivePlaylist(PlaylistLevelType.SUBTITLE, 'sub');

      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 0,
        groupId: 'subs',
        details: subtitleDetails,
        stats: { loading: { start: 0, first: 0, end: 0 } } as any,
        networkDetails: null,
        deliveryDirectives: null,
        track: { id: 0, attrs: new AttrList({ 'GROUP-ID': 'subs' }) } as any,
      });
    });

    it('replays the cached live subtitle playlist once usable main details arrive and triggers fragment loading', function () {
      expect(updatedSpy).to.not.have.been.called;
      expect(subtitleStreamController.levels[0].details).to.be.undefined;

      // Failed delta update must not clear or replay the cached playlist
      const failedDelta = new LevelDetails('');
      failedDelta.live = true;
      failedDelta.deltaUpdateFailed = true;
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: failedDelta,
      } as any);
      expect(updatedSpy).to.not.have.been.called;

      // Valid main playlist arrives: cached subtitle playlist is aligned, applied, and ticked
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.have.been.calledOnce;
      expect(subtitleStreamController.levels[0].details).to.equal(
        subtitleDetails,
      );
      expect(tickImmediateSpy).to.have.been.calledOnce;

      subtitleStreamController.doTick();
      expect(loadFragmentStub).to.have.been.calledOnce;

      // Subsequent LEVEL_LOADED must not replay the same cached playlist again
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.have.been.calledOnce;
    });

    it('does not replay a cached live playlist after the current subtitle track ends', function () {
      const endedDetails = M3U8Parser.parseLevelPlaylist(
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nsub0.vtt\n#EXTINF:4.0,\nsub1.vtt\n#EXT-X-ENDLIST\n',
        'https://example.test/playlist.m3u8',
        0,
        PlaylistLevelType.SUBTITLE,
        0,
        null,
      );
      expect(endedDetails.live).to.be.false;
      expect(updatedSpy).to.not.have.been.called;

      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 0,
        groupId: 'subs',
        details: endedDetails,
        stats: { loading: { start: 0, first: 0, end: 0 } } as any,
        networkDetails: null,
        deliveryDirectives: null,
        track: { id: 0, attrs: new AttrList({ 'GROUP-ID': 'subs' }) } as any,
      });
      expect(updatedSpy).to.have.been.calledOnce;
      expect(subtitleStreamController.levels[0].details).to.equal(endedDetails);

      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.have.been.calledOnce;
      expect(updatedSpy.firstCall.args[1].details).to.equal(endedDetails);
      expect(subtitleStreamController.levels[0].details).to.equal(endedDetails);
      expect(subtitleStreamController.levels[0].details.live).to.be.false;
      expect(tickImmediateSpy).to.have.been.calledOnce;
    });

    it('keeps the current cached live playlist when another subtitle track ends', function () {
      const endedDetails = M3U8Parser.parseLevelPlaylist(
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nother0.vtt\n#EXT-X-ENDLIST\n',
        'https://example.test/other.m3u8',
        1,
        PlaylistLevelType.SUBTITLE,
        0,
        null,
      );
      expect(endedDetails.live).to.be.false;
      subtitleStreamController.levels.push({
        id: 1,
        attrs: new AttrList({ 'GROUP-ID': 'subs' }),
      });
      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 1,
        groupId: 'subs',
        details: endedDetails,
        stats: { loading: { start: 0, first: 0, end: 0 } } as any,
        networkDetails: null,
        deliveryDirectives: null,
        track: { id: 1, attrs: new AttrList({ 'GROUP-ID': 'subs' }) } as any,
      });
      expect(updatedSpy).to.not.have.been.called;

      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.have.been.calledOnce;
      expect(subtitleStreamController.levels[0].details).to.equal(
        subtitleDetails,
      );
      expect(subtitleStreamController.levels[1].details).to.equal(endedDetails);
    });

    it('waits until main details are no longer expired', function () {
      const expiredMain = parseLivePlaylist(PlaylistLevelType.MAIN, 'video');
      expiredMain.advancedDateTime = Date.now() - 60000;
      expect(expiredMain.expired).to.be.true;

      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: expiredMain,
      } as any);
      expect(updatedSpy).to.not.have.been.called;

      const freshMain = parseLivePlaylist(PlaylistLevelType.MAIN, 'video');
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: freshMain,
      } as any);
      expect(updatedSpy).to.have.been.calledOnce;
      expect(subtitleStreamController.levels[0].details).to.equal(
        subtitleDetails,
      );
    });

    it('waits until main details catch up when subtitle endCC exceeds main endCC', function () {
      const aheadMain = parseLivePlaylist(
        PlaylistLevelType.MAIN,
        'video',
        0,
        0,
      );
      const aheadSub = parseLivePlaylist(
        PlaylistLevelType.SUBTITLE,
        'sub',
        4,
        1,
      );

      // Reset and load with main already present at CC 0 while subtitle is at CC 1
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: aheadMain,
      } as any);
      updatedSpy.resetHistory();

      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 0,
        groupId: 'subs',
        details: aheadSub,
        stats: { loading: { start: 0, first: 0, end: 0 } } as any,
        networkDetails: null,
        deliveryDirectives: null,
        track: { id: 0, attrs: new AttrList({ 'GROUP-ID': 'subs' }) } as any,
      });
      expect(updatedSpy).to.not.have.been.called;

      const caughtUpMain = parseLivePlaylist(
        PlaylistLevelType.MAIN,
        'video',
        4,
        1,
      );
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: caughtUpMain,
      } as any);
      expect(updatedSpy).to.have.been.calledOnce;
      expect(subtitleStreamController.levels[0].details).to.equal(aheadSub);
    });

    it('discards cached live subtitle playlist on track switch', function () {
      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, { id: -1 });
      hls.trigger(Events.SUBTITLE_TRACK_SWITCH, { id: 0 });
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.not.have.been.called;
      expect(subtitleStreamController.levels[0].details).to.be.undefined;
    });

    it('discards cached live subtitle playlist on subtitle tracks update and manifest loading', function () {
      hls.trigger(Events.SUBTITLE_TRACKS_UPDATED, {
        subtitleTracks: [
          {
            id: 0,
            name: 'English',
            attrs: new AttrList({ 'GROUP-ID': 'subs-alt' }),
          } as any,
        ],
      });
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.not.have.been.called;

      // Reset mainDetails via onManifestLoading, re-cache, then trigger onManifestLoading again
      subtitleStreamController.onManifestLoading();
      subtitleStreamController.levels = [
        { id: 0, attrs: new AttrList({ 'GROUP-ID': 'subs-alt' }) },
      ];
      hls.trigger(Events.SUBTITLE_TRACK_LOADED, {
        id: 0,
        groupId: 'subs-alt',
        details: subtitleDetails,
        stats: { loading: { start: 0, first: 0, end: 0 } } as any,
        networkDetails: null,
        deliveryDirectives: null,
        track: {
          id: 0,
          attrs: new AttrList({ 'GROUP-ID': 'subs-alt' }),
        } as any,
      });
      subtitleStreamController.onManifestLoading();
      subtitleStreamController.levels = [
        { id: 0, attrs: new AttrList({ 'GROUP-ID': 'subs-alt' }) },
      ];
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: mainDetails,
      } as any);
      expect(updatedSpy).to.not.have.been.called;
    });
  });

  describe('onLevelLoaded', function () {
    it('ignores main level details from a failed delta update', function () {
      const lastMainDetails = new LevelDetails('');
      lastMainDetails.live = true;
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: lastMainDetails,
      });
      expect(subtitleStreamController.mainDetails).to.equal(lastMainDetails);

      // Delta update that could not be merged: EXT-X-SKIP placeholders remain null
      const failedDeltaDetails = new LevelDetails('');
      failedDeltaDetails.live = true;
      failedDeltaDetails.skippedSegments = 1;
      failedDeltaDetails.fragments = [null as unknown as MediaFragment];
      failedDeltaDetails.deltaUpdateFailed = true;
      subtitleStreamController.onLevelLoaded(Events.LEVEL_LOADED, {
        details: failedDeltaDetails,
      });

      expect(subtitleStreamController.mainDetails).to.equal(lastMainDetails);
    });
  });

  describe('onMediaSeeking', function () {
    it('nulls fragPrevious when seeking away from fragCurrent', function () {
      subtitleStreamController.fragCurrent = new Fragment(
        PlaylistLevelType.MAIN,
        '',
      );
      subtitleStreamController.fragCurrent.start = 1000;
      subtitleStreamController.fragCurrent.duration = 10;
      subtitleStreamController.fragPrevious = new Fragment(
        PlaylistLevelType.MAIN,
        '',
      );
      subtitleStreamController.onMediaSeeking();
      expect(subtitleStreamController.fragPrevious).to.not.exist;
    });
  });

  describe('onSubtitleFragProcessed', function () {
    beforeEach(function () {
      subtitleStreamController.currentTrackId = 0;
      subtitleStreamController.tracksBuffered = [[]];
      subtitleStreamController.state = State.FRAG_LOADING;
    });

    it('returns to IDLE for the final known LL-HLS part even when float accumulation makes its end one ULP short of frag.end (#8051)', function () {
      // frag.end is computed as frag.start + accumulated part durations
      // (fragment.duration += part.duration for each known part), while a
      // part's own end is (fragment.start + part.fragOffset) + part.duration.
      // For a PART-TARGET of 0.8s these two paths round to adjacent floats
      // (34.6 vs 34.599999999999994), so `end >= frag.end` was false for the
      // final known part and the controller never left FRAG_LOADING.
      const frag = new Fragment(PlaylistLevelType.SUBTITLE, '');
      frag.start = 33;
      frag.sn = 838;

      const mediaFrag = frag as MediaFragment;
      const part0 = new Part(
        new AttrList({ DURATION: '0.800000', URI: 'part_4_838_0.vtt' }),
        mediaFrag,
        '',
        0,
      );
      frag.duration += part0.duration;

      const part1 = new Part(
        new AttrList({ DURATION: '0.800000', URI: 'part_4_838_1.vtt' }),
        mediaFrag,
        '',
        1,
        part0,
      );
      frag.duration += part1.duration;

      // Confirms this reproduces the exact float mismatch from the issue
      // (within PART_END_TOLERANCE) rather than asserting the fix's own
      // expression.
      expect(part1.start + part1.duration).to.be.lessThan(frag.end);
      expect(frag.end - (part1.start + part1.duration)).to.be.lessThan(
        PART_END_TOLERANCE,
      );

      hls.trigger(Events.SUBTITLE_FRAG_PROCESSED, {
        success: true,
        frag,
        part: part1,
      });

      expect(subtitleStreamController.state).to.equal(State.IDLE);
    });
  });

  describe('_handleFragmentLoadProgress', function () {
    let sandbox;

    beforeEach(function () {
      sandbox = sinon.createSandbox();
    });

    afterEach(function () {
      sandbox.restore();
    });

    function buildEncryptedSubtitleFrag() {
      const frag = new Fragment(PlaylistLevelType.SUBTITLE, '');
      const decryptdata = {
        encrypted: true,
        method: 'AES-128',
        key: new Uint8Array(16),
        iv: new Uint8Array(16),
      };
      // Override Fragment's `decryptdata` and `encrypted` getters with a
      // minimal LevelKey-like stub so we don't need to wire up `levelkeys`.
      Object.defineProperty(frag, 'decryptdata', {
        value: decryptdata,
        configurable: true,
      });
      Object.defineProperty(frag, 'encrypted', {
        value: true,
        configurable: true,
      });
      return frag;
    }

    function buildPart(frag: Fragment) {
      return {
        index: 0,
        fragment: frag,
        start: 0,
        duration: 1,
      } as any;
    }

    function flushPromises() {
      // Drain the .then -> .catch -> .finally microtask chain before asserting.
      let p = Promise.resolve();
      for (let i = 0; i < 5; i++) {
        p = p.then(() => undefined);
      }
      return p;
    }

    function loadProgress(frag, part, payload) {
      // fragContextChanged compares frag against fragCurrent; align them so the
      // controller does not bail out of the post-decrypt continuation.
      subtitleStreamController.fragCurrent = frag;
      subtitleStreamController._handleFragmentLoadProgress({
        frag,
        part,
        payload,
        networkDetails: null,
      });
    }

    it('does nothing when called without a part (full-segment progress)', function () {
      const triggerSpy = sandbox.spy(hls, 'trigger');
      const frag = buildEncryptedSubtitleFrag();
      loadProgress(frag, null, new ArrayBuffer(16));
      expect(triggerSpy).to.not.have.been.calledWith(Events.FRAG_DECRYPTED);
    });

    it('does nothing when the payload is empty', function () {
      const triggerSpy = sandbox.spy(hls, 'trigger');
      const frag = buildEncryptedSubtitleFrag();
      loadProgress(frag, buildPart(frag), new ArrayBuffer(0));
      expect(triggerSpy).to.not.have.been.calledWith(Events.FRAG_DECRYPTED);
    });

    it('does nothing when the fragment is not encrypted', function () {
      const triggerSpy = sandbox.spy(hls, 'trigger');
      const frag = new Fragment(PlaylistLevelType.SUBTITLE, '');
      loadProgress(frag, buildPart(frag), new ArrayBuffer(16));
      expect(triggerSpy).to.not.have.been.calledWith(Events.FRAG_DECRYPTED);
    });

    it('decrypts an encrypted VTT part and triggers FRAG_DECRYPTED with the part', async function () {
      const plaintext = new ArrayBuffer(16);
      const decryptStub = sandbox
        .stub(Decrypter.prototype, 'decrypt')
        .resolves(plaintext);
      const triggerSpy = sandbox.spy(hls, 'trigger');

      const frag = buildEncryptedSubtitleFrag();
      const part = buildPart(frag);
      loadProgress(frag, part, new ArrayBuffer(16));

      await flushPromises();

      expect(decryptStub).to.have.been.calledOnce;
      const calls = triggerSpy.getCalls();
      let decryptedCall;
      for (let i = 0; i < calls.length; i++) {
        if (calls[i].args[0] === Events.FRAG_DECRYPTED) {
          decryptedCall = calls[i];
          break;
        }
      }
      expect(decryptedCall, 'FRAG_DECRYPTED should have been triggered').to
        .exist;
      expect(decryptedCall.args[1].frag).to.equal(frag);
      expect(decryptedCall.args[1].part).to.equal(part);
      expect(decryptedCall.args[1].payload).to.equal(plaintext);
    });

    it('emits ERROR when part decryption fails', async function () {
      sandbox.stub(Decrypter.prototype, 'decrypt').rejects(new Error('boom'));
      const triggerSpy = sandbox.spy(hls, 'trigger');

      const frag = buildEncryptedSubtitleFrag();
      const part = buildPart(frag);
      loadProgress(frag, part, new ArrayBuffer(16));

      await flushPromises();

      const calls = triggerSpy.getCalls();
      let errorCall;
      for (let i = 0; i < calls.length; i++) {
        if (
          calls[i].args[0] === Events.ERROR &&
          calls[i].args[1]?.details === ErrorDetails.FRAG_DECRYPT_ERROR
        ) {
          errorCall = calls[i];
          break;
        }
      }
      expect(errorCall, 'a FRAG_DECRYPT_ERROR should have been emitted').to
        .exist;
      expect(errorCall.args[1].frag).to.equal(frag);
      expect(errorCall.args[1].part).to.equal(part);
      // Note: `fatal` is intentionally not asserted — the error-controller may
      // mutate the event payload to escalate to fatal after our trigger.
      expect(triggerSpy).to.not.have.been.calledWith(Events.FRAG_DECRYPTED);
    });
  });
});
