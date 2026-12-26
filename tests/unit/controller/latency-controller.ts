/* eslint-disable dot-notation */
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import LatencyController from '../../../src/controller/latency-controller';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { LevelDetails } from '../../../src/loader/level-details';
import type { HlsConfig } from '../../../src/config';
import type { LevelUpdatedData } from '../../../src/types/events';

use(sinonChai);

// Write to .age and .edge getter stubs for testing LevelDetails in LatencyController
interface TestLevelDetails extends LevelDetails {
  age: number;
  edge: number;
}

describe('LatencyController', function () {
  let latencyController: LatencyController;
  let hls: Hls & { config: HlsConfig };
  let media: {
    currentTime: number;
    playbackRate: number;
    buffered: TimeRanges;
  };
  let mockTimeRanges: [number, number][] = [];
  let levelDetails: TestLevelDetails;

  beforeEach(function () {
    hls = new Hls({});
    latencyController = new LatencyController(hls);
    levelDetails = new LevelDetails('');
    levelDetails.live = true;
    levelDetails.targetduration = 5;
    levelDetails.totalduration = 15;
    const latestLevelDetailsStub = sinon.stub(hls, 'latestLevelDetails');
    latestLevelDetailsStub.get(() => levelDetails);
    const levelUpdatedData: LevelUpdatedData = {
      details: levelDetails,
      level: 0,
    };
    const edgeStub = sinon.stub(levelDetails, 'edge');
    edgeStub.get(() => 0);
    edgeStub.set((value: number) => {
      edgeStub.get(() => value);
      latencyController['onLevelUpdated'](
        Events.LEVEL_UPDATED,
        levelUpdatedData,
      );
    });
    const ageStub = sinon.stub(levelDetails, 'age');
    ageStub.get(() => 0);
    ageStub.set((value: number) => {
      ageStub.get(() => value);
      latencyController['onLevelUpdated'](
        Events.LEVEL_UPDATED,
        levelUpdatedData,
      );
    });
    let currentTime = 0;
    // @ts-ignore
    media = latencyController['media'] = {
      currentTime: 0,
      playbackRate: 1,
      buffered: {
        get length() {
          return mockTimeRanges.length;
        },
        start(index) {
          return mockTimeRanges[index][0];
        },
        end(index) {
          return mockTimeRanges[index][1];
        },
      },
    };
    const currentTimeStub = sinon.stub(media, 'currentTime');
    currentTimeStub.get(() => currentTime);
    currentTimeStub.set((value: number) => {
      currentTime = value;
      latencyController['onTimeupdate']();
    });
  });

  describe('latency', function () {
    it('returns 0 when unknown / detached / prior to timeupdate', function () {
      expect(latencyController.latency).to.equal(0);
    });

    it('is the distance between currentTime and the live edge plus playlist age', function () {
      levelDetails.edge = 25;
      expect(latencyController.latency).to.equal(25);
      media.currentTime = 15;
      expect(latencyController.latency).to.equal(10);
      media.currentTime = 20;
      expect(latencyController.latency).to.equal(5);
      levelDetails.age = 1;
      expect(latencyController.latency).to.equal(6);
      levelDetails.edge = 30;
      levelDetails.age = 0;
      expect(latencyController.latency).to.equal(10);
    });
  });

  describe('maxLatency', function () {
    it('returns liveMaxLatencyDurationCount * targetduration', function () {
      hls.config.liveMaxLatencyDurationCount = 3;
      expect(latencyController.maxLatency).to.equal(15);
    });

    it('returns liveMaxLatencyDuration when set', function () {
      hls.config.liveMaxLatencyDuration = 30;
      expect(latencyController.maxLatency).to.equal(30);
    });
  });

  describe('targetLatency', function () {
    it('returns null when hls.latestLevelDetails are unknown', function () {
      expect(hls.latestLevelDetails).to.equal(
        levelDetails,
        'hls.latestLevelDetails',
      ).which.is.not.null;
      (levelDetails as any) = null;
      expect(hls.latestLevelDetails).to.equal(null);
      expect(latencyController.targetLatency).to.equal(null);
    });

    it('returns liveSyncDuration if set', function () {
      hls.config.liveSyncDuration = 12;
      expect(latencyController.targetLatency).to.equal(12);
    });

    it('returns targetduration * liveSyncDurationCount if set', function () {
      hls.config.liveSyncDurationCount = 2;
      expect(latencyController.targetLatency).to.equal(10);
    });

    it('returns holdBack when set in playlist', function () {
      levelDetails.holdBack = 8;
      expect(latencyController.targetLatency).to.equal(8);
    });

    it('returns partHoldBack in lowLatencyMode when set in playlist', function () {
      levelDetails.holdBack = 8;
      levelDetails.partHoldBack = 3;
      hls.config.lowLatencyMode = false;
      expect(latencyController.targetLatency).to.equal(8);
      hls.config.lowLatencyMode = true;
      expect(latencyController.targetLatency).to.equal(3);
    });

    it('liveSyncDuration overrides holdBack when set by user', function () {
      hls.userConfig.liveSyncDuration = 12;
      hls.config.liveSyncDuration = 12;
      levelDetails.holdBack = 8;
      expect(latencyController.targetLatency).to.equal(12);
    });

    it('liveSyncDurationCount overrides holdBack when set by user', function () {
      hls.userConfig.liveSyncDurationCount = 2;
      hls.config.liveSyncDurationCount = 2;
      levelDetails.holdBack = 8;
      expect(latencyController.targetLatency).to.equal(10);
    });

    it('adds a second of latency for each stall up to targetduration', function () {
      hls.config.lowLatencyMode = true;
      levelDetails.targetduration = 3.5;
      levelDetails.partHoldBack = 3;
      expect(latencyController.targetLatency).to.equal(3);
      latencyController['stallCount'] = 1;
      expect(latencyController.targetLatency).to.equal(4);
      latencyController['stallCount'] += 1;
      expect(latencyController.targetLatency).to.equal(5);
      latencyController['stallCount'] += 1;
      expect(latencyController.targetLatency).to.equal(6);
      latencyController['stallCount'] += 1;
      expect(latencyController.targetLatency).to.equal(6.5);
    });

    it('liveSyncOnStallIncrease can control how fast targetduration increases on stall', function () {
      hls.config.lowLatencyMode = true;
      hls.config.liveSyncOnStallIncrease = 1.3;
      levelDetails.targetduration = 3.5;
      levelDetails.partHoldBack = 3;
      levelDetails.age = 0;
      expect(latencyController.targetLatency).to.equal(3);
      latencyController['stallCount'] = 1;
      expect(latencyController.targetLatency).to.equal(4.3);
      latencyController['stallCount'] += 1;
      expect(latencyController.targetLatency).to.equal(5.6);
      latencyController['stallCount'] += 1;
      expect(latencyController.targetLatency).to.equal(6.5);
    });

    it('can be set and will reset stallCount', function () {
      hls.config.lowLatencyMode = true;
      levelDetails.targetduration = 3.5;
      levelDetails.partHoldBack = 3;
      levelDetails.age = 0;
      expect(latencyController.targetLatency).to.equal(3);
      latencyController['stallCount'] = 1;

      expect(latencyController.targetLatency).to.equal(4);
      expect(hls.config.liveSyncDuration).to.be.undefined;
      latencyController.targetLatency = 2;
      expect(latencyController['stallCount']).to.equal(0);
      expect(hls.config.liveSyncDuration).to.equal(2);
      expect(latencyController['hls']?.userConfig.liveSyncDuration).to.be
        .undefined;
      expect(latencyController.targetLatency).to.equal(2);
    });
  });

  describe('liveSyncPosition', function () {
    it('returns null when hls.latestLevelDetails are unknown', function () {
      expect(hls.latestLevelDetails).to.equal(
        levelDetails,
        'hls.latestLevelDetails',
      ).which.is.not.null;
      (levelDetails as any) = null;
      expect(hls.latestLevelDetails).to.equal(null);
      expect(latencyController.liveSyncPosition).to.equal(null);
    });

    it('returns target currentTime based on edge and targetLatency', function () {
      hls.config.liveSyncDuration = 12;
      levelDetails.edge = 60;
      expect(latencyController.liveSyncPosition).to.equal(48);
    });

    it('accounts for level update age up to 3 target durations', function () {
      levelDetails.targetduration = 5;
      levelDetails.holdBack = 15;
      levelDetails.edge = 60;
      expect(latencyController.liveSyncPosition).to.equal(45);
      levelDetails.age = 5;
      expect(latencyController.liveSyncPosition).to.equal(50);
      levelDetails.age = 10;
      expect(latencyController.liveSyncPosition).to.equal(55);
      levelDetails.age = 20;
      expect(latencyController.liveSyncPosition).to.equal(55);
    });

    it('accounts for level update age up to 3 part targets in low latency mode', function () {
      hls.config.lowLatencyMode = true;
      levelDetails.partTarget = 1;
      levelDetails.partHoldBack = 3;
      levelDetails.edge = 60;
      expect(latencyController.liveSyncPosition).to.equal(57);
      levelDetails.age = 1;
      expect(latencyController.liveSyncPosition).to.equal(58);
      levelDetails.age = 2;
      expect(latencyController.liveSyncPosition).to.equal(59);
      levelDetails.age = 5;
      expect(latencyController.liveSyncPosition).to.equal(59);
    });
  });

  describe('edgeStalled', function () {
    it('returns 0 when hls.latestLevelDetails are unknown', function () {
      expect(hls.latestLevelDetails).to.equal(
        levelDetails,
        'hls.latestLevelDetails',
      ).which.is.not.null;
      (levelDetails as any) = null;
      expect(hls.latestLevelDetails).to.equal(null);
      expect(latencyController.edgeStalled).to.equal(0);
    });

    it('returns the age seconds past 3 target durations', function () {
      levelDetails.targetduration = 5;
      levelDetails.holdBack = 15;
      levelDetails.age = 0;
      expect(latencyController.edgeStalled).to.equal(0);
      levelDetails.age = 1;
      expect(latencyController.edgeStalled).to.equal(0);
      levelDetails.age = 20;
      expect(latencyController.edgeStalled).to.equal(5);
      levelDetails.age = 25;
      expect(latencyController.edgeStalled).to.equal(10);
    });

    it('returns the age seconds past 3 part targets in low latency mode', function () {
      hls.config.lowLatencyMode = true;
      levelDetails.partTarget = 1;
      levelDetails.partHoldBack = 3;
      levelDetails.age = 0;
      expect(latencyController.edgeStalled).to.equal(0);
      levelDetails.age = 1;
      expect(latencyController.edgeStalled).to.equal(0);
      levelDetails.age = 5;
      expect(latencyController.edgeStalled).to.equal(2);
      levelDetails.age = 6;
      expect(latencyController.edgeStalled).to.equal(3);
    });
  });

  describe('when maxLiveSyncPlaybackRate is set', function () {
    beforeEach(function () {
      hls.config.maxLiveSyncPlaybackRate = 2;
    });

    it('increases playbackRate when latency is greater than target latency on timeupdate', function () {
      levelDetails.edge = 12;
      mockTimeRanges = [[0, 12]];
      levelDetails.holdBack = 6;
      media.currentTime = 6;
      expect(media.playbackRate).to.equal(1);
      media.currentTime = 5;
      expect(media.playbackRate).to.be.within(1.3, 1.4);
      media.currentTime = 4;
      expect(media.playbackRate).to.be.within(1.6, 1.7);
      media.currentTime = 1;
      expect(media.playbackRate).to.be.within(1.9, 2);
    });

    it('resets latency estimates when a new manifest is loading', function () {
      expect(latencyController.latency).to.equal(0);
      levelDetails.edge = 25;
      expect(latencyController.latency).to.equal(25);
      latencyController['onManifestLoading']();
      expect(latencyController.latency).to.equal(0);
    });

    describe('and playback is far behind the live edge', function () {
      // With a target latency of 6 and a target duration of 5, playback is far
      // behind when latency is 17 or more: currentTime 83 or less for edge 100
      beforeEach(function () {
        mockTimeRanges = [[0, 100]];
        levelDetails.holdBack = 6;
        levelDetails.edge = 100;
      });

      it('keeps the playbackRate set by the user', function () {
        [2, 0.5, 0, 1.5].forEach((rate, i) => {
          media.playbackRate = rate;
          media.currentTime = 20 + i;
          expect(media.playbackRate).to.equal(rate, 'on timeupdate');
          levelDetails.edge = 101 + i;
          expect(media.playbackRate).to.equal(rate, 'on level update');
        });
      });

      it('resets the catch-up rate once', function () {
        media.currentTime = 90;
        const catchUpRate = media.playbackRate;
        expect(catchUpRate).to.be.above(1);
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(1);
        media.playbackRate = catchUpRate;
        media.currentTime = 51;
        expect(media.playbackRate).to.equal(catchUpRate);
      });

      it('keeps a playbackRate set by the user before the first timeupdate out of the live range', function () {
        media.currentTime = 90;
        expect(media.playbackRate).to.be.above(1);
        media.playbackRate = 0.5;
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(0.5);
      });

      it('adjusts playbackRate again when seeking back and forth', function () {
        media.playbackRate = 0.5;
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(0.5);
        media.currentTime = 90;
        const catchUpRate = media.playbackRate;
        expect(catchUpRate).to.be.above(1);
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(1);
        media.currentTime = 90;
        expect(media.playbackRate).to.equal(catchUpRate);
        // Reaching the target latency ends catch-up
        media.currentTime = 94;
        expect(media.playbackRate).to.equal(1);
        media.playbackRate = catchUpRate;
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(catchUpRate);
      });

      it('resets only the catch-up rate when the live edge moves away from paused media', function () {
        media.currentTime = 90;
        expect(media.playbackRate).to.be.above(1);
        levelDetails.edge = 120;
        expect(media.playbackRate).to.equal(1);
        media.playbackRate = 0.5;
        levelDetails.edge = 125;
        expect(media.playbackRate).to.equal(0.5);
      });

      it('resets the catch-up rate when media is attached again after a transfer', function () {
        const video = Object.assign(media, {
          addEventListener: sinon.spy(),
          removeEventListener: sinon.spy(),
        }) as unknown as HTMLMediaElement;
        media.currentTime = 90;
        const catchUpRate = media.playbackRate;
        expect(catchUpRate).to.be.above(1);
        hls.trigger(Events.MEDIA_DETACHING, {
          transferMedia: { media: video, mediaSource: null, tracks: {} },
        });
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(catchUpRate, 'while detached');
        latencyController['onMediaAttached'](Events.MEDIA_ATTACHED, {
          media: video,
        });
        media.currentTime = 51;
        expect(media.playbackRate).to.equal(1);
        media.playbackRate = catchUpRate;
        media.currentTime = 52;
        expect(media.playbackRate).to.equal(catchUpRate);
      });

      it('resets the catch-up rate after catch-up was turned off and on', function () {
        media.currentTime = 90;
        const catchUpRate = media.playbackRate;
        expect(catchUpRate).to.be.above(1);
        hls.config.maxLiveSyncPlaybackRate = 1;
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(catchUpRate, 'while turned off');
        hls.config.maxLiveSyncPlaybackRate = 2;
        media.currentTime = 51;
        expect(media.playbackRate).to.equal(1);
        media.playbackRate = catchUpRate;
        media.currentTime = 52;
        expect(media.playbackRate).to.equal(catchUpRate);
      });

      it('keeps the playbackRate set by the user while an interstitial plays', function () {
        sinon
          .stub(hls, 'interstitialsManager')
          .get(() => ({ playingItem: { event: {} } }));
        media.currentTime = 90;
        expect(media.playbackRate).to.equal(1, 'no catch-up');
        media.playbackRate = 0.5;
        media.currentTime = 50;
        expect(media.playbackRate).to.equal(0.5);
      });
    });
  });
});
