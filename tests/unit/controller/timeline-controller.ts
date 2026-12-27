import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { TimelineController } from '../../../src/controller/timeline-controller';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { Fragment } from '../../../src/loader/fragment';
import { PlaylistLevelType } from '../../../src/types/loader';

use(sinonChai);

describe('TimelineController', function () {
  let timelineController;
  let hls;
  let videoElement;

  beforeEach(function () {
    videoElement = document.createElement('video');
    hls = new Hls();
    hls.config.enableWebVTT = true;
    hls.config.renderTextTracksNatively = true;
    timelineController = new TimelineController(hls);
    timelineController.config.renderTextTracksNatively = true;
    timelineController.media = videoElement;
  });

  describe('createCaptionsTrack', function () {
    it('should create new TextTrack after calling and remove it when detaching', function () {
      expect(videoElement.textTracks.length).to.equal(0);
      timelineController.createCaptionsTrack('textTrack1');
      expect(videoElement.textTracks.length).to.equal(1);
      timelineController.onMediaDetaching(Events.MEDIA_DETACHING, {});
      expect(videoElement.textTracks.length).to.equal(0);
    });
  });

  describe('discontinuity domain state', function () {
    const initPTS = { baseTime: 0, timescale: 90_000, trackId: -1 };

    function unparsed(cc: number) {
      const frag = new Fragment(PlaylistLevelType.SUBTITLE, '');
      frag.cc = cc;
      return { frag, payload: new ArrayBuffer(1) };
    }

    it('keeps unparsed fragments whose cc has no initPTS when initPTS is found', function () {
      const pending = unparsed(2);
      timelineController.unparsedFrags = [pending];
      timelineController.onInitPtsFound(Events.INIT_PTS_FOUND, {
        id: PlaylistLevelType.MAIN,
        timestampOffsets: [initPTS],
      });
      expect(timelineController.unparsedFrags).to.deep.equal([pending]);
    });

    it('removes unparsed fragments and vttCCs older than the main startCC on level update', function () {
      const old = unparsed(0);
      const current = unparsed(2);
      timelineController.unparsedFrags = [old, current];
      timelineController.vttCCs[0] = { start: 0, prevCC: -1, new: false };
      timelineController.vttCCs[2] = { start: 20, prevCC: 0, new: true };
      timelineController.onLevelUpdated(Events.LEVEL_UPDATED, {
        details: { startCC: 1 },
        level: 0,
      });
      expect(timelineController.unparsedFrags).to.deep.equal([current]);
      expect(timelineController.vttCCs[0]).to.be.undefined;
      expect(timelineController.vttCCs[2]).to.exist;
    });
  });

  describe('mapped empty WebVTT parts', function () {
    function subtitleFragment(withMap: boolean) {
      const frag = new Fragment(PlaylistLevelType.SUBTITLE, '');
      frag.sn = 1;
      frag.level = 0;
      frag.cc = 0;
      frag.start = 0;
      frag.duration = 0.5;
      if (withMap) {
        const init = new Fragment(PlaylistLevelType.SUBTITLE, '');
        init.sn = 'initSegment';
        init.data = new TextEncoder().encode(
          'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n',
        );
        frag.initSegment = init;
      }
      return frag;
    }

    it('processes a zero-byte part with a WebVTT map successfully', function () {
      const processed = sinon.spy();
      hls.on(Events.SUBTITLE_FRAG_PROCESSED, processed);
      timelineController.tracks = [{ textCodec: 'wvtt' }];
      timelineController.initPTS[0] = {
        baseTime: 0,
        timescale: 90_000,
        trackId: -1,
      };
      const frag = subtitleFragment(true);

      timelineController.onFragLoaded(Events.FRAG_LOADED, {
        frag,
        payload: new ArrayBuffer(0),
      });

      expect(processed).to.have.been.calledOnce;
      expect(processed.firstCall.args[1]).to.include({
        success: true,
        frag,
      });
    });

    it('rejects a zero-byte subtitle resource without a map', function () {
      const processed = sinon.spy();
      hls.on(Events.SUBTITLE_FRAG_PROCESSED, processed);
      timelineController.tracks = [{ textCodec: 'wvtt' }];
      const frag = subtitleFragment(false);

      timelineController.onFragLoaded(Events.FRAG_LOADED, {
        frag,
        payload: new ArrayBuffer(0),
      });

      expect(processed).to.have.been.calledOnce;
      expect(processed.firstCall.args[1]).to.include({
        success: false,
        frag,
      });
    });
  });

  describe('CEA-708 services', function () {
    // Both show "708" or "608" from 1 to 2 seconds
    const dtvcc = (service: number) => [
      // Window 0 with one row at the bottom, visible, and the text
      [0xff, 0x07, (service << 5) | 10],
      [0xfe, 0x98, 0x38],
      [0xfe, 0x4a, 0x00],
      [0xfe, 0x60, 0x29],
      [0xfe, 0x09, 0x37],
      [0xfe, 0x30, 0x38],
      [0xfe, 0x00, 0x00],
    ];
    const hideWindow = (service: number) => [
      [0xff, 0x02, (service << 5) | 2],
      [0xfe, 0x8a, 0x01],
    ];
    const popOn = [
      [0xfc, 0x14, 0x20], // Resume caption loading
      [0xfc, 0x14, 0x70], // Row 15
      [0xfc, 0x36, 0x30],
      [0xfc, 0x38, 0x00],
      [0xfc, 0x14, 0x2f], // End of caption
    ];
    const erase = [[0xfc, 0x14, 0x2c]];

    function load(...captions: Array<{ instreamId: string; lang?: string }>) {
      timelineController.onManifestLoading();
      timelineController.onManifestLoaded(Events.MANIFEST_LOADED, {
        captions: captions.map((track) => ({
          ...track,
          name: `Name of ${track.instreamId}`,
        })),
      });
    }

    function parse(pts: number, triplets: number[][]) {
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      const bytes = Uint8Array.from(
        [0xc0 | triplets.length, 0xff].concat(...triplets),
      );
      timelineController.onFragParsingUserdata(Events.FRAG_PARSING_USERDATA, {
        frag,
        samples: [{ pts, bytes }],
      });
    }

    function getCues() {
      const { cueCache } = timelineController;
      const texts: Record<string, string[]> = {};
      Object.keys(cueCache).forEach((name) => {
        texts[name] = cueCache[name].map(
          ({ startTime, endTime, text }) => `${startTime}-${endTime} ${text}`,
        );
      });
      return texts;
    }

    it('creates a track for a service that the playlist declares', function () {
      load({ instreamId: 'SERVICE1', lang: 'pl' });
      parse(1, dtvcc(1));
      parse(2, hideWindow(1));
      expect(getCues()).to.deep.equal({ textTrack1: ['1-2 708'] });
      const track = videoElement.textTracks[0];
      expect(track.label).to.equal('Name of SERVICE1');
      expect(track.language).to.equal('pl');
      expect(track.kind).to.equal('captions');
    });

    it('ignores services that are not declared', function () {
      load({ instreamId: 'CC1' });
      parse(1, dtvcc(1).concat(popOn));
      parse(2, hideWindow(1).concat(erase));
      expect(getCues()).to.deep.equal({ textTrack1: ['1-2 608'] });
      expect(videoElement.textTracks).to.have.lengthOf(1);
    });

    it('does not mix a service with the CEA-608 channel of the same number', function () {
      load({ instreamId: 'SERVICE1' });
      parse(1, dtvcc(1).concat(popOn));
      parse(2, hideWindow(1).concat(erase));
      expect(getCues()).to.deep.equal({ textTrack1: ['1-2 708'] });
    });

    it('falls back to CEA-608 when the stream does not have the service', function () {
      load({ instreamId: 'SERVICE1' });
      parse(1, popOn);
      parse(2, erase);
      expect(getCues()).to.deep.equal({ textTrack1: ['1-2 608'] });
      expect(videoElement.textTracks[0].label).to.equal('Name of SERVICE1');
    });

    it('decodes CEA-608 again for the next stream', function () {
      load({ instreamId: 'SERVICE1' });
      parse(1, dtvcc(1).concat(popOn));
      timelineController.onMediaDetaching(Events.MEDIA_DETACHING, {});
      timelineController.media = videoElement;
      load({ instreamId: 'CC1' });
      parse(1, dtvcc(1).concat(popOn));
      parse(2, hideWindow(1).concat(erase));
      expect(getCues()).to.deep.equal({ textTrack1: ['1-2 608'] });
    });

    it('keeps CC1 and SERVICE1 on their own tracks when both are declared', function () {
      load({ instreamId: 'SERVICE1' }, { instreamId: 'CC1' });
      parse(1, dtvcc(1).concat(popOn));
      parse(2, hideWindow(1).concat(erase));
      expect(getCues()).to.deep.equal({
        textTrack1: ['1-2 608'],
        service1: ['1-2 708'],
      });
      expect(
        Array.from(videoElement.textTracks, ({ label }: TextTrack) => label),
      ).to.have.members(['Name of CC1', 'Name of SERVICE1']);
    });

    it('supports services after the fourth', function () {
      load({ instreamId: 'SERVICE6' }, { instreamId: 'SERVICE10' });
      parse(1, dtvcc(6));
      parse(2, hideWindow(6));
      parse(3, dtvcc(1));
      parse(4, hideWindow(1));
      expect(getCues()).to.deep.equal({ service6: ['1-2 708'] });
      expect(videoElement.textTracks[0].label).to.equal('Name of SERVICE6');
    });

    it('triggers events for services when tracks are not rendered natively', function () {
      timelineController.config.renderTextTracksNatively = false;
      const found = sinon.spy();
      const parsed = sinon.spy();
      hls.on(Events.NON_NATIVE_TEXT_TRACKS_FOUND, found);
      hls.on(Events.CUES_PARSED, parsed);
      load({ instreamId: 'SERVICE5' });
      parse(1, dtvcc(5));
      parse(2, hideWindow(5));
      expect(found).to.have.been.calledOnce;
      expect(found.firstCall.args[1].tracks[0]).to.include({
        _id: 'service5',
        label: 'Name of SERVICE5',
        kind: 'captions',
      });
      expect(parsed).to.have.been.calledOnce;
      expect(parsed.firstCall.args[1]).to.include({
        type: 'captions',
        track: 'service5',
      });
      expect(parsed.firstCall.args[1].closedCaptions.instreamId).to.equal(
        'SERVICE5',
      );
    });

    it('drops the current caption when the next fragment is not contiguous', function () {
      const fragment = (sn: number) => {
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        frag.sn = sn;
        frag.cc = 0;
        return { frag };
      };
      load({ instreamId: 'SERVICE1' });
      timelineController.onFragLoading(Events.FRAG_LOADING, fragment(1));
      parse(1, dtvcc(1));
      timelineController.onFragLoading(Events.FRAG_LOADING, fragment(8));
      parse(20, hideWindow(1));
      expect(getCues()).to.deep.equal({});
    });
  });
});
