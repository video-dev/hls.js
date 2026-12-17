import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import BufferController, {
  SOURCE_BUFFER_ERROR_NAME,
} from '../../../src/controller/buffer-controller';
import { NetworkErrorAction } from '../../../src/controller/error-controller';
import { FragmentTracker } from '../../../src/controller/fragment-tracker';
import { ErrorDetails, ErrorTypes } from '../../../src/errors';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import {
  ElementaryStreamTypes,
  Fragment,
  type MediaFragment,
} from '../../../src/loader/fragment';
import { LoadStats } from '../../../src/loader/load-stats';
import M3U8Parser from '../../../src/loader/m3u8-parser';
import { PlaylistLevelType } from '../../../src/types/loader';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import {
  MockMediaElement,
  MockMediaSource,
  type MockSourceBuffer,
} from '../../mocks/mock-media';
import type BufferOperationQueue from '../../../src/controller/buffer-operation-queue';
import type { Part } from '../../../src/loader/fragment';
import type {
  BufferOperation,
  BufferOperationQueues,
  SourceBufferName,
  SourceBufferTrackSet,
} from '../../../src/types/buffer';
import type {
  ComponentAPI,
  NetworkComponentAPI,
} from '../../../src/types/component-api';
import type { BufferAppendingData, ErrorData } from '../../../src/types/events';

use(sinonChai);
const sandbox = sinon.createSandbox();

type HlsTestable = Omit<Hls, 'networkControllers' | 'coreComponents'> & {
  coreComponents: ComponentAPI[];
  networkControllers: NetworkComponentAPI[];
};

const queueNames: Array<SourceBufferName> = ['audio', 'video'];

function getSourceBufferTracks(bufferController: BufferController) {
  return (bufferController as any).tracks as SourceBufferTrackSet;
}

function getSourceBufferTrack(
  bufferController: BufferController,
  type: SourceBufferName,
) {
  return getSourceBufferTracks(bufferController)[type];
}

function setSourceBufferBufferedRange(
  bufferController: BufferController,
  type: SourceBufferName,
  start: number,
  end: number,
) {
  const sb = getSourceBufferTrack(bufferController, type)
    ?.buffer as unknown as MockSourceBuffer;
  sb.setBuffered(start, end);
}

function evokeTrimBuffers(hls: HlsTestable) {
  const frag = new Fragment(PlaylistLevelType.MAIN, '');
  frag.sn = 0;
  hls.trigger(Events.FRAG_CHANGED, {
    frag: frag as MediaFragment,
    previousFrag: null,
  });
}

describe('BufferController with attached media', function () {
  let timers: sinon.SinonFakeTimers;
  let hls: HlsTestable;
  let fragmentTracker: FragmentTracker;
  let bufferController: BufferController;
  let operationQueue: BufferOperationQueue;
  let triggerSpy: sinon.SinonSpy;
  let setTimeoutSpy: sinon.SinonSpy;
  let clearTimeoutSpy: sinon.SinonSpy;
  let shiftAndExecuteNextSpy: sinon.SinonSpy;
  let queueAppendBlockerSpy: sinon.SinonSpy;
  let mockMedia: MockMediaElement;
  let mockMediaSource: MockMediaSource;
  beforeEach(function () {
    timers = sinon.useFakeTimers({ shouldClearNativeTimers: true } as any);
    hls = new Hls({
      // debug: true,
    }) as unknown as HlsTestable;
    fragmentTracker = new FragmentTracker(hls as unknown as Hls);
    hls.networkControllers.forEach((component) => component.destroy());
    hls.networkControllers.length = 0;
    hls.coreComponents.forEach((component) => component.destroy());
    hls.coreComponents.length = 0;
    bufferController = new BufferController(
      hls as unknown as Hls,
      fragmentTracker,
    );
    operationQueue = (bufferController as any).operationQueue;
    // MEDIA_ATTACHING
    (bufferController as any).media = mockMedia = new MockMediaElement();
    (bufferController as any).mediaSource = mockMediaSource =
      new MockMediaSource();
    // checkPendingTracks > createSourceBuffers
    hls.trigger(Events.BUFFER_CODECS, {
      audio: {
        id: 'audio',
        container: 'audio/mp4',
      },
      video: {
        id: 'main',
        container: 'video/mp4',
      },
    });
    triggerSpy = sandbox.spy(hls, 'trigger');
    setTimeoutSpy = sandbox.spy(self, 'setTimeout');
    clearTimeoutSpy = sandbox.spy(self, 'clearTimeout');
    shiftAndExecuteNextSpy = sandbox.spy(operationQueue, 'shiftAndExecuteNext');
    queueAppendBlockerSpy = sandbox.spy(operationQueue, 'appendBlocker');
  });

  afterEach(function () {
    sandbox.restore();
    timers.restore();
    hls.destroy();
  });

  it('cycles the SourceBuffer operation queue on updateend', function () {
    const currentOnComplete = sandbox.spy();
    const currentOperation: BufferOperation = {
      label: '',
      execute: () => {},
      onStart: () => {},
      onComplete: currentOnComplete,
      onError: () => {},
    };

    const nextExecute = sandbox.spy();
    const nextOperation: BufferOperation = {
      label: '',
      execute: nextExecute,
      onStart: () => {},
      onComplete: () => {},
      onError: () => {},
    };

    queueNames.forEach((name, i) => {
      const currentQueue = (operationQueue as any).queues[
        name
      ] as BufferOperation[];
      currentQueue.push(currentOperation, nextOperation);
      const track = getSourceBufferTrack(bufferController, name);
      expect(bufferController)
        .to.have.property('tracks')
        .which.has.property(name);
      if (!track) {
        return;
      }
      expect(track).to.have.property('buffer');
      const buffer = track.buffer;
      if (!buffer) {
        return;
      }
      buffer.dispatchEvent(new Event('updateend'));
      expect(
        currentOnComplete,
        'onComplete should have been called on the current operation',
      ).to.have.callCount(i + 1);
      expect(
        shiftAndExecuteNextSpy,
        'The queue should have been cycled',
      ).to.have.callCount(i + 1);
    });
  });

  it('does not cycle the SourceBuffer operation queue on error', function () {
    const onError = sandbox.spy();
    const operation: BufferOperation = {
      label: '',
      execute: () => {},
      onStart: () => {},
      onComplete: () => {},
      onError,
    };
    queueNames.forEach((name, i) => {
      const currentQueue = (
        (operationQueue as any).queues as BufferOperationQueues
      )[name];
      currentQueue.push(operation);
      const errorEvent = new Event('error');
      getSourceBufferTrack(bufferController, name)?.buffer?.dispatchEvent(
        errorEvent,
      );
      const sbErrorObject = triggerSpy.getCall(0).lastArg.error;

      expect(
        onError,
        'onError should have been called on the current operation',
      ).to.have.callCount(i + 1);
      expect(
        onError,
        'onError should be called with an error object',
      ).to.have.been.calledWith(sbErrorObject);
      expect(sbErrorObject.message).equals(
        'audio SourceBuffer error. MediaSource readyState: open',
      );
      expect(sbErrorObject.name).equals(SOURCE_BUFFER_ERROR_NAME);
      expect(
        triggerSpy,
        'ERROR should have been triggered in response to the SourceBuffer error',
      ).to.have.been.calledWith(Events.ERROR, {
        type: ErrorTypes.MEDIA_ERROR,
        details: ErrorDetails.BUFFER_APPENDING_ERROR,
        sourceBufferName: triggerSpy.getCall(0).lastArg.sourceBufferName,
        error: triggerSpy.getCall(0).lastArg.error,
        fatal: false,
      });
      expect(shiftAndExecuteNextSpy, 'The queue should not have been cycled').to
        .have.not.been.called;
    });
  });

  describe('onBufferAppending', function () {
    it('should enqueue and execute an append operation', function () {
      const queueAppendSpy = sandbox.spy(operationQueue, 'append');
      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);
        expect(
          queueAppendSpy,
          'The append operation should have been enqueued',
        ).to.have.callCount(i + 1);

        buffer.dispatchEvent(new Event('updateend'));
        expect(
          track.ended,
          `The ${name} SourceBufferTrack should not be marked "ended" after an append occurred`,
        ).to.be.false;
        expect(
          buffer.appendBuffer,
          'appendBuffer should have been called with the remuxed data',
        ).to.have.been.calledWith(segmentData);
        expect(
          triggerSpy,
          'BUFFER_APPENDED should be triggered upon completion of the operation',
        ).to.have.been.calledWith(Events.BUFFER_APPENDED, {
          parent: 'main',
          type: name,
          timeRanges: {
            audio: getSourceBufferTrack(bufferController, 'audio')?.buffer
              ?.buffered,
            video: getSourceBufferTrack(bufferController, 'video')?.buffer
              ?.buffered,
          },
          frag,
          part: null,
          chunkMeta,
        });
        expect(
          shiftAndExecuteNextSpy,
          'The queue should have been cycled',
        ).to.have.callCount(i + 1);
      });
    });

    it('should not set timeout during buffer append operation when appendTimeout is Infinity', function () {
      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);
        expect(setTimeoutSpy).to.not.have.been.called;
      });
    });

    it('should set timeout during buffer append operation when appendTimeout is finite', function () {
      hls.config.appendTimeout = 5000;

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);
        expect(setTimeoutSpy).to.have.callCount(i + 1);
      });
    });

    it('should clear timeout on successful buffer append completion', function () {
      hls.config.appendTimeout = 5000;

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);

        const timeoutId = track?.bufferAppendTimeoutId;

        expect(timeoutId).to.be.a('number');
        expect(setTimeoutSpy).to.have.callCount(i + 1);

        buffer.dispatchEvent(new Event('updateend'));

        expect(clearTimeoutSpy).to.have.been.calledWith(timeoutId);
        expect(track?.bufferAppendTimeoutId).to.be.undefined;
      });
    });

    it('should clear timeout on buffer append error', function () {
      hls.config.appendTimeout = 5000;

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);

        const timeoutId = track?.bufferAppendTimeoutId;

        expect(timeoutId).to.be.a('number');
        expect(setTimeoutSpy).to.have.callCount(i + 1);

        buffer.dispatchEvent(new Event('error'));

        expect(clearTimeoutSpy).to.have.been.calledWith(timeoutId);
        expect(track?.bufferAppendTimeoutId).to.be.undefined;
      });
    });

    it('should handle timeout during buffer append operation', function () {
      hls.config.appendTimeout = 1000;

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);

        expect(setTimeoutSpy).to.have.callCount(i + 1);
        // expect 2*default*target-duration
        expect(setTimeoutSpy).to.have.been.calledWith(sinon.match.func, 20000);

        // forward timer
        timers.tick(20000);

        expect(buffer.abort).to.have.callCount(1);
        expect(clearTimeoutSpy).to.have.callCount(i + 1);

        const [, errorEvent] = triggerSpy.lastCall.args;

        expect(errorEvent.error.message).to.equal(`${name}-append-timeout`);
      });
    });

    it('should calculate timeout based on level target duration', function () {
      hls.config.appendTimeout = 1000;

      const level = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6
1.seg
#EXTINF:6
2.seg
#EXT-X-ENDLIST
`;
      const details = M3U8Parser.parseLevelPlaylist(
        level,
        'http://domain/test.m3u8',
        0,
        PlaylistLevelType.MAIN,
        0,
        null,
      );

      mockMediaSource.duration = Infinity;

      //update details
      hls.trigger(Events.LEVEL_UPDATED, { details, level: 1 });

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        hls.trigger(Events.BUFFER_APPENDING, data);
        expect(setTimeoutSpy).to.have.callCount(i + 1);
        // expect 2*level-target-duration from playlist
        expect(setTimeoutSpy).to.have.been.calledWith(sinon.match.func, 12000);
      });
    });

    it('should calculate timeout based on buffered time', function () {
      hls.config.appendTimeout = 1000;

      const level = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6
1.seg
#EXTINF:6
2.seg
#EXT-X-ENDLIST
`;
      const details = M3U8Parser.parseLevelPlaylist(
        level,
        'http://domain/test.m3u8',
        0,
        PlaylistLevelType.MAIN,
        0,
        null,
      );

      mockMediaSource.duration = Infinity;

      //update details
      hls.trigger(Events.LEVEL_UPDATED, { details, level: 1 });

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        setSourceBufferBufferedRange(bufferController, name, 0, 30);
        hls.trigger(Events.BUFFER_APPENDING, data);
        expect(setTimeoutSpy).to.have.callCount(i + 1);
        // buffered is [0, 30], so we expect it to be 30000ms
        expect(setTimeoutSpy).to.have.been.calledWith(sinon.match.func, 30000);
      });
    });

    it('should calculate timeout based on provided configuration', function () {
      hls.config.appendTimeout = 40000;

      const level = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6
1.seg
#EXTINF:6
2.seg
#EXT-X-ENDLIST
`;
      const details = M3U8Parser.parseLevelPlaylist(
        level,
        'http://domain/test.m3u8',
        0,
        PlaylistLevelType.MAIN,
        0,
        null,
      );

      mockMediaSource.duration = Infinity;

      //update details
      hls.trigger(Events.LEVEL_UPDATED, { details, level: 1 });

      queueNames.forEach((name, i) => {
        const track = getSourceBufferTrack(bufferController, name);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        const segmentData = new Uint8Array();
        const frag = new Fragment(PlaylistLevelType.MAIN, '');
        const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
        const data: BufferAppendingData = {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: segmentData,
          frag,
          part: null,
          chunkMeta,
        };

        setSourceBufferBufferedRange(bufferController, name, 0, 30);
        hls.trigger(Events.BUFFER_APPENDING, data);
        expect(setTimeoutSpy).to.have.callCount(i + 1);
        // 2*level-target-duration is 12, buffered is [0, 30], but configured value is 40, so use 40
        expect(setTimeoutSpy).to.have.been.calledWith(sinon.match.func, 40000);
      });
    });

    it('should clear timeout when track is reset', function () {
      hls.config.appendTimeout = 5000;

      const segmentData = new Uint8Array([1, 2, 3, 4]);
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
      const data: BufferAppendingData = {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: segmentData,
        frag,
        part: null,
        chunkMeta,
      };

      hls.trigger(Events.BUFFER_APPENDING, data);

      const videoTrack = getSourceBufferTrack(bufferController, 'video');
      const timeoutId = videoTrack?.bufferAppendTimeoutId;
      expect(timeoutId).to.be.a('number');

      // Reset buffer
      hls.trigger(Events.BUFFER_RESET, undefined);

      expect(clearTimeoutSpy).to.have.been.calledWith(timeoutId);
    });

    it('should cycle the SourceBuffer operation queue if the sourceBuffer does not exist while appending', function () {
      const queueAppendSpy = sandbox.spy(operationQueue, 'append');
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
      (bufferController as any).resetBuffer('audio');
      (bufferController as any).resetBuffer('video');
      queueNames.forEach((name, i) => {
        hls.trigger(Events.BUFFER_APPENDING, {
          parent: PlaylistLevelType.MAIN,
          type: name,
          data: new Uint8Array(),
          frag,
          part: null,
          chunkMeta,
        });

        expect(
          queueAppendSpy,
          'The append operation should have been enqueued',
        ).to.have.callCount(i + 1);
        expect(
          shiftAndExecuteNextSpy,
          'The queue should have been cycled',
        ).to.have.callCount(i + 1);
      });
      expect(triggerSpy).to.have.callCount(4);
      const lastCall = triggerSpy.getCall(3);
      expect(
        triggerSpy,
        'Buffer append error event should have been triggered',
      ).to.have.been.calledWith(Events.ERROR, {
        type: ErrorTypes.MEDIA_ERROR,
        details: ErrorDetails.BUFFER_APPEND_ERROR,
        sourceBufferName: lastCall.lastArg.sourceBufferName,
        parent: 'main',
        frag,
        part: null,
        chunkMeta,
        error: lastCall.lastArg.error,
        err: lastCall.lastArg.error,
        fatal: false,
        errorAction: { action: 0, flags: 0, resolved: true },
      });
    });
  });

  describe('QuotaExceededError recovery', function () {
    const appendBytes = 1000;
    const nearBaselineBytes = 140 * 1024 * 1024;
    let playing: MediaFragment;
    let appendedFragStub: sinon.SinonStub;

    function createMediaFragment(
      sn: number,
      start: number,
      duration: number,
    ): MediaFragment {
      const frag = new Fragment(PlaylistLevelType.MAIN, '') as MediaFragment;
      frag.sn = sn;
      frag.level = 0;
      frag.setStart(start);
      frag.duration = duration;
      return frag;
    }

    function quotaError(): DOMException {
      return new DOMException('SourceBuffer is full', 'QuotaExceededError');
    }

    function getMockBuffer(type: SourceBufferName): MockSourceBuffer {
      return getSourceBufferTrack(bufferController, type)
        ?.buffer as unknown as MockSourceBuffer;
    }

    function appendVideo(frag: MediaFragment) {
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(appendBytes),
        frag,
        part: null,
        chunkMeta: new ChunkMetadata(frag.level, frag.sn, 0, appendBytes),
      });
    }

    function stubEviction(
      evictEnd: number,
      bufferedBytes: number,
      bufferedSeconds: number = Number.POSITIVE_INFINITY,
    ) {
      return sandbox.stub(fragmentTracker, 'getQuotaEviction').returns({
        bufferedBytes,
        bufferedSeconds,
        evictEnd,
        evictBytes: evictEnd > 0 ? 2000 : 0,
      });
    }

    function setPlaybackState(paused: boolean, readyState: number) {
      (mockMedia as any).paused = paused;
      (mockMedia as any).readyState = readyState;
    }

    function bufferFullErrors(): ErrorData[] {
      return triggerSpy
        .getCalls()
        .filter(
          (call) =>
            call.args[0] === Events.ERROR &&
            call.args[1].details === ErrorDetails.BUFFER_FULL_ERROR,
        )
        .map((call) => call.args[1] as ErrorData);
    }

    beforeEach(function () {
      playing = createMediaFragment(2, 20, 10);
      appendedFragStub = sandbox
        .stub(fragmentTracker, 'getAppendedFrag')
        .returns(playing);
      mockMedia.__timeUpdate(25);
    });

    it('evicts the failing SourceBuffer back buffer, then retries the append', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 30);
      stubEviction(9.75, nearBaselineBytes);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(videoBuffer.remove).to.have.been.calledOnceWith(0, 9.75);
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
      expect(getMockBuffer('audio').remove).to.not.have.been.called;
      expect(bufferFullErrors()).to.have.length(0);
    });

    it('parks and reports a resolved BUFFER_FULL_ERROR when only the playing fragment is buffered', function () {
      getMockBuffer('video').appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, nearBaselineBytes);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(operationQueue.current('video')?.label).to.equal('block-quota');
      const [error] = bufferFullErrors();
      expect(error.bufferInfo?.len).to.equal(5);
      expect(error.bufferInfo?.end).to.equal(30);
      expect(error.bytes).to.equal(appendBytes);
      expect(error.level).to.equal(0);
      expect(error.reason).to.match(
        /^video segments too large to buffer more than one at a time/,
      );
      expect(error.errorAction?.resolved).to.equal(true);
      expect(error.error.name).to.equal('QuotaExceededError');
      expect(error.fatal).to.equal(false);
    });

    it('parks instead of flushing when playback is paused short of the buffer end', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, nearBaselineBytes);
      mockMedia.__timeUpdate(29.6);
      setPlaybackState(true, 2);

      appendVideo(createMediaFragment(3, 30, 10));
      timers.tick(100);

      expect(videoBuffer.remove).to.not.have.been.called;
      expect(operationQueue.current('video')?.label).to.equal('block-quota');
    });

    it('flushes the SourceBuffer and retries at once when playback stalled short of the buffer end', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, nearBaselineBytes);
      mockMedia.__timeUpdate(29.6);
      setPlaybackState(false, 2);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(videoBuffer.remove).to.have.been.calledOnceWith(
        0,
        Number.POSITIVE_INFINITY,
      );
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
      expect(bufferFullErrors()).to.have.length(0);
    });

    it('flushes the SourceBuffer once and retries when the playhead is not buffered', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 40, 50);
      appendedFragStub.returns(null);
      stubEviction(0, nearBaselineBytes);

      appendVideo(createMediaFragment(5, 50, 10));
      expect(videoBuffer.remove).to.have.been.calledOnceWith(
        0,
        Number.POSITIVE_INFINITY,
      );
      videoBuffer.dispatchEvent(new Event('updateend'));

      expect(videoBuffer.remove).to.have.been.calledOnce;
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
      expect(bufferFullErrors()).to.have.length(1);
    });

    it('reports a segment that exceeds the quota when the append fails into an empty SourceBuffer', function () {
      getMockBuffer('video').appendBuffer.throws(quotaError());
      stubEviction(0, 0);

      appendVideo(createMediaFragment(3, 30, 10));

      const [error] = bufferFullErrors();
      expect(error.buffer).to.equal(0);
      expect(error.reason).to.match(
        /^video segment exceeds SourceBuffer quota/,
      );
      expect(error.errorAction?.resolved).to.not.equal(true);
      expect(error.fatal).to.equal(false);
      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
    });

    it('keeps BUFFER_FULL_ERROR non-fatal and leaves errorAction unset for ErrorController at appendErrorMaxRetry', function () {
      hls.config.appendErrorMaxRetry = 2;
      getMockBuffer('video').appendBuffer.throws(quotaError());
      stubEviction(0, 0);

      appendVideo(createMediaFragment(3, 30, 10));
      appendVideo(createMediaFragment(3, 30, 10));

      const [first, second] = bufferFullErrors();
      expect(first.fatal).to.equal(false);
      expect(first.errorAction?.action).to.equal(NetworkErrorAction.DoNothing);
      expect(first.errorAction?.resolved).to.not.equal(true);
      expect(second.fatal).to.equal(false);
      expect(second.errorAction).to.equal(undefined);
    });

    it('estimates the seconds of the variant the SourceBuffer can hold in buffer', function () {
      getMockBuffer('video').appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, 3000);
      const frag = createMediaFragment(3, 30, 10);
      frag.stats.total = appendBytes;

      appendVideo(frag);

      const [error] = bufferFullErrors();
      expect(error.buffer).to.equal(30);
    });

    it('caps the estimate at the seconds buffered when the failing segment is smaller than those buffered', function () {
      getMockBuffer('video').appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, 3000, 10);
      const frag = createMediaFragment(3, 30, 10);
      frag.stats.total = appendBytes;

      appendVideo(frag);

      const [error] = bufferFullErrors();
      expect(error.buffer).to.equal(10);
    });

    it('scales buffered fragment bytes by the media append share of the chunk', function () {
      getMockBuffer('video').appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 30);
      const evictionStub = stubEviction(9.75, nearBaselineBytes);
      const frag = createMediaFragment(3, 30, 10);

      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(appendBytes),
        frag,
        part: null,
        chunkMeta: new ChunkMetadata(frag.level, frag.sn, 0, appendBytes * 4),
        offset: 0,
      });

      expect(evictionStub.firstCall.args[5]).to.equal(0.25);
    });

    it('flushes the other SourceBuffers back buffers and notes it in the reason when the estimate is under half the baseline', function () {
      getMockBuffer('video').appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 30);
      stubEviction(0, 4000);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHING, {
        startOffset: 0,
        endOffset: 19.75,
        type: 'audio',
      });
      expect(getMockBuffer('video').remove).to.not.have.been.called;
      expect(bufferFullErrors()[0].reason).to.contain(
        'under half the expected quota',
      );
    });

    it('counts whole buffered fragments for flush chunk appends', function () {
      getMockBuffer('video').appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 30);
      const evictionStub = stubEviction(9.75, nearBaselineBytes);
      const frag = createMediaFragment(3, 30, 10);
      frag.stats.total = appendBytes * 10;

      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(appendBytes),
        frag,
        part: null,
        chunkMeta: new ChunkMetadata(frag.level, frag.sn, 1, 0),
        offset: 0,
      });

      expect(evictionStub.firstCall.args[5]).to.equal(1);
    });

    it('flushes the failing SourceBuffer back buffer ahead of its retry when the estimate is under half the baseline', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 40);
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 40);
      stubEviction(0, 4000);

      appendVideo(createMediaFragment(4, 40, 10));

      expect(videoBuffer.remove).to.have.been.calledOnceWith(0, 19.75);
      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHING, {
        startOffset: 0,
        endOffset: 19.75,
        type: 'audio',
      });
      expect(triggerSpy).to.not.have.been.calledWithMatch(
        Events.BUFFER_FLUSHING,
        { type: 'video' },
      );
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
      expect(bufferFullErrors()).to.have.length(0);
    });

    it('leaves other SourceBuffers alone when the estimate is near the baseline', function () {
      getMockBuffer('video').appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 30);
      stubEviction(0, nearBaselineBytes);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(getMockBuffer('audio').remove).to.not.have.been.called;
    });

    it('evicts and retries when an init segment append hits QuotaExceededError', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 30);
      const evictionStub = stubEviction(9.75, nearBaselineBytes);
      const initFrag = new Fragment(PlaylistLevelType.MAIN, '');
      initFrag.sn = 'initSegment';

      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(appendBytes),
        frag: initFrag,
        part: null,
        chunkMeta: new ChunkMetadata(0, 0, 0, appendBytes),
      });

      // Init segments say nothing about the media split between SourceBuffers
      expect(evictionStub.firstCall.args[5]).to.equal(1);
      expect(videoBuffer.remove).to.have.been.calledOnceWith(0, 9.75);
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
    });

    it('removes non-contiguous forward ranges when the back buffer cannot cover the append', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      setSourceBufferBufferedRange(bufferController, 'video', 50, 60);
      stubEviction(0, nearBaselineBytes);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(videoBuffer.remove).to.have.been.calledOnceWith(
        50,
        Number.POSITIVE_INFINITY,
      );
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
      expect(bufferFullErrors()).to.have.length(0);
    });

    it('parks and reports the retry when it fails after eviction and only the playing fragment remains', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 30);
      const evictionStub = stubEviction(0, nearBaselineBytes);
      evictionStub.onFirstCall().returns({
        bufferedBytes: nearBaselineBytes,
        bufferedSeconds: Number.POSITIVE_INFINITY,
        evictEnd: 9.75,
        evictBytes: 2000,
      });

      appendVideo(createMediaFragment(3, 30, 10));
      expect(bufferFullErrors()).to.have.length(0);
      (videoBuffer.buffered as any)._ranges = [{ start: 9.75, end: 30 }];
      videoBuffer.dispatchEvent(new Event('updateend'));

      const [error] = bufferFullErrors();
      expect(error.reason).to.match(/^video segments too large/);
      expect(error.errorAction?.resolved).to.equal(true);
      expect(operationQueue.current('video')?.label).to.equal('block-quota');
      expect(videoBuffer.remove).to.have.been.calledOnce;
    });

    it('does not remove when the eviction end is at or before the buffered start', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(9.75, nearBaselineBytes);

      appendVideo(createMediaFragment(3, 30, 10));

      expect(videoBuffer.remove).to.not.have.been.called;
      expect(bufferFullErrors()).to.have.length(1);
    });

    it('parks the append when nothing is evictable and the forward buffer extends past the playing fragment', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);

      appendVideo(createMediaFragment(4, 40, 10));

      expect(operationQueue.current('video')?.label).to.equal('block-quota');
      expect(videoBuffer.appendBuffer).to.have.been.calledOnce;
      const [error] = bufferFullErrors();
      expect(error.reason).to.match(/^video SourceBuffer full/);
      expect(error.errorAction?.resolved).to.equal(true);
    });

    it('releases a parked append when playback stalls at the buffer end: flushes the SourceBuffer, then retries', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(3, 30, 10));

      mockMedia.__timeUpdate(29.9);
      setPlaybackState(false, 4);
      timers.tick(100);
      expect(videoBuffer.remove).to.not.have.been.called;
      expect(operationQueue.current('video')?.label).to.equal('block-quota');

      setPlaybackState(false, 2);
      timers.tick(100);

      expect(videoBuffer.remove).to.have.been.calledOnceWith(
        0,
        Number.POSITIVE_INFINITY,
      );
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
    });

    it('does not park an append when ErrorController switches to a lower level', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, nearBaselineBytes);
      hls.on(Events.ERROR, (event, data) => {
        data.errorAction = {
          action: NetworkErrorAction.SendAlternateToPenaltyBox,
          flags: 0,
          nextAutoLevel: 1,
        };
      });
      const timerCount = timers.countTimers();

      appendVideo(createMediaFragment(3, 30, 10));

      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
      expect(timers.countTimers()).to.equal(timerCount);
      timers.tick(100);
      expect(videoBuffer.remove).to.not.have.been.called;
      expect(videoBuffer.appendBuffer).to.have.been.calledOnce;
    });

    it('does not park an append when an error listener resets the queue', function () {
      getMockBuffer('video').appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      hls.on(Events.ERROR, () => (bufferController as any).resetQueue());
      const timerCount = timers.countTimers();

      appendVideo(createMediaFragment(4, 40, 10));

      expect(
        (bufferController as any).operationQueue.current('video')?.label,
      ).to.not.equal('block-quota');
      expect(timers.countTimers()).to.equal(timerCount);
    });

    it('does not park an append when the MediaSource requires a reset', function () {
      getMockBuffer('video').appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      (mockMedia as any).error = { code: 3, message: 'decode error' };

      appendVideo(createMediaFragment(4, 40, 10));

      expect(triggerSpy).to.have.been.calledWithMatch(Events.ERROR, {
        details: ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET,
      });
      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
    });

    it('stops checking once no append is parked', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 30);
      stubEviction(0, nearBaselineBytes);
      const timerCount = timers.countTimers();
      appendVideo(createMediaFragment(3, 30, 10));
      expect(timers.countTimers()).to.equal(timerCount + 1);

      mockMedia.__timeUpdate(40);
      timers.tick(100);

      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
      expect(timers.countTimers()).to.equal(timerCount);
    });

    it('releases a parked append on the next check once the back buffer is evictable', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      const evictionStub = stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(4, 40, 10));

      evictionStub.returns({
        bufferedBytes: nearBaselineBytes,
        bufferedSeconds: Number.POSITIVE_INFINITY,
        evictEnd: 29.75,
        evictBytes: 2000,
      });
      timers.tick(100);

      expect(videoBuffer.remove).to.have.been.calledOnceWith(0, 29.75);
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
    });

    it('flushes the SourceBuffer and retries a parked append when a seek lands inside its fragment', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(4, 40, 10));
      expect(operationQueue.current('video')?.label).to.equal('block-quota');

      appendedFragStub.returns(null);
      mockMedia.__timeUpdate(45);
      timers.tick(100);

      expect(videoBuffer.remove).to.have.been.calledOnceWith(
        0,
        Number.POSITIVE_INFINITY,
      );
      videoBuffer.dispatchEvent(new Event('updateend'));
      expect(videoBuffer.appendBuffer).to.have.been.calledTwice;
    });

    it('drops a parked append that a seek past its fragment no longer needs', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      const removeFragmentSpy = sandbox.spy(fragmentTracker, 'removeFragment');
      const frag = createMediaFragment(4, 40, 10);
      appendVideo(frag);

      appendedFragStub.returns(null);
      mockMedia.__timeUpdate(80);
      timers.tick(100);

      expect(videoBuffer.appendBuffer).to.have.been.calledOnce;
      expect(removeFragmentSpy).to.have.been.calledWith(frag);
      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
      expect(bufferFullErrors()).to.have.length(1);
    });

    it('drops a parked append after a backward seek to just before the buffer start, without evicting buffered media', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(4, 40, 10));

      appendedFragStub.returns(null);
      mockMedia.__timeUpdate(18);
      timers.tick(100);

      expect(videoBuffer.appendBuffer).to.have.been.calledOnce;
      expect(videoBuffer.remove).to.not.have.been.called;
      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
      expect(bufferFullErrors()).to.have.length(1);
    });

    it('drops a parked append when a flush leaves the playhead buffer short of its fragment', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(4, 40, 10));

      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 30,
        endOffset: Number.POSITIVE_INFINITY,
        type: 'video',
      });
      (videoBuffer.buffered as any)._ranges = [{ start: 20, end: 30 }];
      videoBuffer.dispatchEvent(new Event('updateend'));

      expect(videoBuffer.appendBuffer).to.have.been.calledOnce;
      expect(operationQueue.current('video')?.label).to.not.equal(
        'block-quota',
      );
    });

    it('runs a flush ahead of a parked append, then re-checks the park', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.onFirstCall().throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 20, 40);
      stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(4, 40, 10));

      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 0,
        endOffset: Number.POSITIVE_INFINITY,
        type: 'video',
      });
      expect(videoBuffer.remove).to.have.been.calledOnceWith(
        0,
        Number.POSITIVE_INFINITY,
      );
      videoBuffer.dispatchEvent(new Event('updateend'));

      expect(operationQueue.current('video')?.label).to.equal('block-quota');
      expect(videoBuffer.appendBuffer).to.have.been.calledOnce;
    });

    it('evicts again after the queue is reset while an append was parked', function () {
      const videoBuffer = getMockBuffer('video');
      videoBuffer.appendBuffer.throws(quotaError());
      setSourceBufferBufferedRange(bufferController, 'video', 0, 40);
      const evictionStub = stubEviction(0, nearBaselineBytes);
      appendVideo(createMediaFragment(4, 40, 10));
      (bufferController as any).resetQueue();
      evictionStub.returns({
        bufferedBytes: nearBaselineBytes,
        bufferedSeconds: Number.POSITIVE_INFINITY,
        evictEnd: 9.75,
        evictBytes: 2000,
      });

      appendVideo(createMediaFragment(4, 40, 10));

      expect(videoBuffer.remove).to.have.been.calledOnceWith(0, 9.75);
    });
  });

  describe('onFragParsed', function () {
    it('should trigger FRAG_BUFFERED when all audio/video data has been buffered', function () {
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.setElementaryStreamInfo(ElementaryStreamTypes.AUDIO, 0, 0, 0, 0);
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 0, 0, 0, 0);

      hls.trigger(Events.FRAG_PARSED, {
        frag,
        part: null,
        chunkMeta: new ChunkMetadata(0, 0, 0, 0),
      });
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, (event, data) => {
          try {
            expect(
              data.frag,
              'The frag emitted in FRAG_BUFFERED should be the frag passed in onFragParsed',
            ).to.equal(frag);
            expect(
              data.id,
              'The id of the event should be equal to the frag type',
            ).to.equal(frag.type);
          } catch (e) {
            reject(e);
          }
          resolve();
        });
      });
    });
  });

  describe('append progress detection', function () {
    const runAppendCycle = (
      frag: Fragment,
      grew: boolean,
      chunkMeta: ChunkMetadata = new ChunkMetadata(0, frag.sn as number, 0, 0),
      part: Part | null = null,
    ) => {
      const progress = (bufferController as any).getFragmentAppendProgress(
        frag,
      );
      progress.progressed ||= grew;
      (bufferController as any).checkAppendProgress(frag, part, chunkMeta, [
        'video',
      ]);
    };
    const newFrag = (sn: number) => {
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.sn = sn;
      frag.level = 0;
      return frag;
    };
    const completeAppend = (
      frag: Fragment,
      type: SourceBufferName,
      chunkMeta: ChunkMetadata,
    ) => {
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type,
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
      });
      const buffer = getSourceBufferTrack(bufferController, type)?.buffer;
      expect(buffer).to.not.equal(undefined);
      buffer!.dispatchEvent(new Event('updateend'));
    };

    it('emits BUFFER_APPEND_NO_PROGRESS with a growing count for append cycles without buffered range growth', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const frag = newFrag(1);
      runAppendCycle(frag, true);
      expect(errors, 'growth emits no error').to.have.lengthOf(0);
      runAppendCycle(frag, false);
      runAppendCycle(frag, false);
      expect(errors).to.have.lengthOf(2);
      expect(errors[0].details).to.equal(
        ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
      );
      expect(errors[0].fatal).to.equal(false);
      expect(errors[0].appendsWithoutProgress).to.equal(1);
      expect(errors[1].appendsWithoutProgress).to.equal(2);
      expect(errors[1].frag?.sn).to.equal(1);
    });

    it('clears an exhausted count before emitting the terminal error', function () {
      const frag = newFrag(1);
      const key = `${frag.type}_${frag.sn}_${frag.level}`;
      const countsAtEmission: Array<number | undefined> = [];
      hls.on(Events.ERROR, (event, data) => {
        if (data.details === ErrorDetails.BUFFER_APPEND_NO_PROGRESS) {
          countsAtEmission.push(
            (bufferController as any).appendsWithoutProgress[key],
          );
        }
      });
      for (let i = 0; i < hls.config.appendErrorMaxRetry; i++) {
        runAppendCycle(frag, false);
      }
      expect(countsAtEmission.slice(0, -1)).to.deep.equal(
        Array.from(
          { length: hls.config.appendErrorMaxRetry - 1 },
          (_, i) => i + 1,
        ),
      );
      expect(countsAtEmission.at(-1)).to.equal(undefined);
    });

    it('resets the count when an append cycle grows a buffered range', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const frag = newFrag(1);
      runAppendCycle(frag, false);
      expect(errors[0].appendsWithoutProgress).to.equal(1);
      runAppendCycle(frag, true);
      runAppendCycle(frag, false);
      expect(errors).to.have.lengthOf(2);
      expect(
        errors[1].appendsWithoutProgress,
        'count restarts after growth',
      ).to.equal(1);
    });

    it('accumulates growth across chunked appends so an empty final append does not count', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const frag = newFrag(1);
      // First chunk grows the buffer, final flush chunk appends nothing new
      (bufferController as any).getFragmentAppendProgress(frag).progressed =
        true;
      (bufferController as any).getFragmentAppendProgress(frag);
      (bufferController as any).checkAppendProgress(
        frag,
        null,
        new ChunkMetadata(0, 1, 0, 0),
        ['video'],
      );
      expect(errors).to.have.lengthOf(0);
    });

    it('does not carry progress from a previous load of the same fragment', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const frag = newFrag(1);
      (bufferController as any).getFragmentAppendProgress(frag).progressed =
        true;
      // Reloading replaces the fragment's LoadStats instance
      frag.stats = new LoadStats();
      (bufferController as any).checkAppendProgress(
        frag,
        null,
        new ChunkMetadata(0, 1, 0, 0),
        ['video'],
      );
      expect(
        errors,
        'stale progress does not count as growth',
      ).to.have.lengthOf(1);
      expect(errors[0].appendsWithoutProgress).to.equal(1);
    });

    it('does not count cycles with partial chunk data or append errors', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      // partial (aborted) load cycles are excluded
      const partialMeta = new ChunkMetadata(0, 1, 0, 0, -1, true);
      runAppendCycle(newFrag(1), false, partialMeta);
      // cycles that hit a SourceBuffer exception are counted by the append-error path
      const frag = newFrag(1);
      (bufferController as any).getFragmentAppendProgress(frag).errored = true;
      (bufferController as any).checkAppendProgress(
        frag,
        null,
        new ChunkMetadata(0, 1, 0, 0),
        ['video'],
      );
      expect(errors).to.have.lengthOf(0);
    });

    it('emits BUFFER_APPEND_NO_PROGRESS through the append pipeline when the target buffer does not grow', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const track = getSourceBufferTrack(bufferController, 'video');
      const buffer = track!.buffer as any;
      buffer.setBuffered(0, 10);
      const frag = newFrag(7);
      frag.start = 10;
      frag.duration = 3;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 10, 13, 10, 13);
      const chunkMeta = new ChunkMetadata(0, 7, 0, 0);
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
      });
      // The append completes without adding anything to the buffer
      buffer.dispatchEvent(new Event('updateend'));
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, () => {
          try {
            expect(errors).to.have.lengthOf(1);
            expect(errors[0].details).to.equal(
              ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
            );
            expect(errors[0].appendsWithoutProgress).to.equal(1);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        hls.trigger(Events.FRAG_PARSED, { frag, part: null, chunkMeta });
      });
    });

    it('does not emit an error through the append pipeline when fragment coverage grows', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const track = getSourceBufferTrack(bufferController, 'video');
      const buffer = track!.buffer as any;
      buffer.setBuffered(0, 10);
      const frag = newFrag(7);
      frag.start = 10;
      frag.duration = 3;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 10, 13, 10, 13);
      const chunkMeta = new ChunkMetadata(0, 7, 0, 0);
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
      });
      // The append lands media inside the fragment window before completing
      buffer.setBuffered(10, 13);
      buffer.dispatchEvent(new Event('updateend'));
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, () => {
          try {
            expect(errors).to.have.lengthOf(0);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        hls.trigger(Events.FRAG_PARSED, { frag, part: null, chunkMeta });
      });
    });

    it('does not count an overwrite when every expected buffer remains fully covered', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const frag = newFrag(7);
      frag.start = 10;
      frag.duration = 3;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.AUDIO, 10, 13, 10, 13);
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 10, 13, 10, 13);
      setSourceBufferBufferedRange(bufferController, 'audio', 10, 13);
      setSourceBufferBufferedRange(bufferController, 'video', 10, 13);
      const chunkMeta = new ChunkMetadata(0, 7, 0, 0);
      completeAppend(frag, 'audio', chunkMeta);
      completeAppend(frag, 'video', chunkMeta);
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, () => {
          try {
            expect(errors).to.have.lengthOf(0);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        hls.trigger(Events.FRAG_PARSED, { frag, part: null, chunkMeta });
      });
    });

    it('counts no progress when one expected buffer is full and another remains partial', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const frag = newFrag(7);
      frag.start = 10;
      frag.duration = 3;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.AUDIO, 10, 13, 10, 13);
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 10, 13, 10, 13);
      setSourceBufferBufferedRange(bufferController, 'audio', 10, 13);
      setSourceBufferBufferedRange(bufferController, 'video', 10, 11);
      const chunkMeta = new ChunkMetadata(0, 7, 0, 0);
      completeAppend(frag, 'audio', chunkMeta);
      completeAppend(frag, 'video', chunkMeta);
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, () => {
          try {
            expect(errors).to.have.lengthOf(1);
            expect(errors[0].details).to.equal(
              ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
            );
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        hls.trigger(Events.FRAG_PARSED, { frag, part: null, chunkMeta });
      });
    });

    it('keeps progressive-append progress when a live update replaces the Fragment object', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const track = getSourceBufferTrack(bufferController, 'video');
      const buffer = track!.buffer as any;
      const frag = newFrag(7);
      frag.start = 10;
      frag.duration = 3;
      const chunkMeta = new ChunkMetadata(0, 7, 0, 0);
      const append = (f: Fragment) =>
        hls.trigger(Events.BUFFER_APPENDING, {
          parent: PlaylistLevelType.MAIN,
          type: 'video',
          data: new Uint8Array(),
          frag: f,
          part: null,
          chunkMeta,
        });
      // First chunk grows coverage, the final flush chunk appends nothing
      append(frag);
      buffer.setBuffered(10, 13);
      buffer.dispatchEvent(new Event('updateend'));
      append(frag);
      buffer.dispatchEvent(new Event('updateend'));
      // A live playlist update replaces the Fragment but shares its LoadStats
      const replacement = newFrag(7);
      replacement.start = 10;
      replacement.duration = 3;
      replacement.stats = frag.stats;
      replacement.setElementaryStreamInfo(
        ElementaryStreamTypes.VIDEO,
        10,
        13,
        10,
        13,
      );
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, () => {
          try {
            expect(
              errors,
              'progress from the first chunk is kept',
            ).to.have.lengthOf(0);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        hls.trigger(Events.FRAG_PARSED, {
          frag: replacement,
          part: null,
          chunkMeta,
        });
      });
    });

    it('does not mistake a fragment timing adjustment for buffered growth', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const track = getSourceBufferTrack(bufferController, 'video');
      const buffer = track!.buffer as any;
      buffer.setBuffered(0, 10);
      const frag = newFrag(7);
      frag.start = 10;
      frag.duration = 3;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 10, 13, 10, 13);
      const chunkMeta = new ChunkMetadata(0, 7, 0, 0);
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
      });
      // updateFragPTSDTS moves the fragment window into the buffered region
      // between append start and completion; the buffer itself is unchanged
      frag.start = 7;
      buffer.dispatchEvent(new Event('updateend'));
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.FRAG_BUFFERED, () => {
          try {
            expect(
              errors,
              'a timing change alone is not append progress',
            ).to.have.lengthOf(1);
            expect(errors[0].details).to.equal(
              ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
            );
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        hls.trigger(Events.FRAG_PARSED, { frag, part: null, chunkMeta });
      });
    });

    it('survives Hls being destroyed by a BUFFER_APPEND_NO_PROGRESS listener', function () {
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.sn = 5;
      frag.level = 0;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 0, 2, 0, 2);
      let fragBuffered = false;
      hls.on(Events.FRAG_BUFFERED, () => {
        fragBuffered = true;
      });
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.ERROR, (event, data) => {
          try {
            expect(data.details).to.equal(
              ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
            );
          } catch (e) {
            reject(e);
            return;
          }
          bufferController.destroy();
          // FRAG_BUFFERED would fire synchronously after this listener. Promise.resolve
          // avoids queueMicrotask, which is controlled by the fake clock.
          Promise.resolve().then(() => {
            try {
              expect(
                fragBuffered,
                'FRAG_BUFFERED is not emitted after destroy',
              ).to.equal(false);
              resolve();
            } catch (e) {
              reject(e);
            }
          }, reject);
        });
        (bufferController as any).getFragmentAppendProgress(frag).progressed =
          false;
        hls.trigger(Events.FRAG_PARSED, {
          frag,
          part: null,
          chunkMeta: new ChunkMetadata(0, 5, 0, 0),
        });
      });
    });

    it('counts cycles that append nothing despite parsed elementary streams, before FRAG_BUFFERED fires', function () {
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.sn = 5;
      frag.level = 0;
      frag.setElementaryStreamInfo(ElementaryStreamTypes.VIDEO, 0, 2, 0, 2);
      const order: string[] = [];
      return new Promise<void>((resolve, reject) => {
        hls.on(Events.ERROR, (event, data) => {
          order.push('ERROR');
          try {
            expect(data.details).to.equal(
              ErrorDetails.BUFFER_APPEND_NO_PROGRESS,
            );
            expect(data.appendsWithoutProgress).to.equal(1);
          } catch (e) {
            reject(e);
          }
        });
        hls.on(Events.FRAG_BUFFERED, () => {
          order.push('FRAG_BUFFERED');
          try {
            expect(
              order,
              'the error is decided and emitted before FRAG_BUFFERED',
            ).to.deep.equal(['ERROR', 'FRAG_BUFFERED']);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        (bufferController as any).getFragmentAppendProgress(frag).progressed =
          false;
        hls.trigger(Events.FRAG_PARSED, {
          frag,
          part: null,
          chunkMeta: new ChunkMetadata(0, 5, 0, 0),
        });
      });
    });

    it('does not count part or I-Frame append cycles', function () {
      const errors: ErrorData[] = [];
      hls.on(Events.ERROR, (event, data) => {
        errors.push(data);
      });
      const iframeMeta = new ChunkMetadata(0, 1, 0, 0, -1, false, 1, true);
      runAppendCycle(newFrag(1), false, iframeMeta);
      const part = { index: 0 } as unknown as Part;
      runAppendCycle(newFrag(1), false, new ChunkMetadata(0, 1, 0, 0), part);
      expect(errors).to.have.lengthOf(0);
    });
  });

  describe('onBufferFlushing', function () {
    let queueAppendSpy;
    beforeEach(function () {
      queueAppendSpy = sandbox.spy(operationQueue, 'append');
      queueNames.forEach((name) => {
        setSourceBufferBufferedRange(bufferController, name, 0, 10);
      });
    });

    it('flushes audio and video buffers if no type arg is specified', function () {
      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 0,
        endOffset: 10,
        type: null,
      });

      expect(
        queueAppendSpy,
        'A remove operation should have been appended to each queue',
      ).to.have.been.calledTwice;
      queueNames.forEach((name, i) => {
        const buffer = getSourceBufferTrack(bufferController, name)?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        expect(
          buffer.remove,
          `Remove should have been called once on the ${name} SourceBuffer`,
        ).to.have.been.calledOnce;
        expect(
          buffer.remove,
          'Remove should have been called with the expected range',
        ).to.have.been.calledWith(0, 10);

        buffer.dispatchEvent(new Event('updateend'));
        expect(
          triggerSpy,
          'The BUFFER_FLUSHED event should be called once per buffer',
        ).to.have.callCount(i + 2);
        expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHING);
        expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHED);
        expect(
          shiftAndExecuteNextSpy,
          'The queue should have been cycled',
        ).to.have.callCount(i + 1);
      });
    });

    it('Does not queue remove operations when there are no SourceBuffers', function () {
      (bufferController as any).resetBuffer('audio');
      (bufferController as any).resetBuffer('video');
      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 0,
        endOffset: Infinity,
        type: null,
      });

      expect(
        queueAppendSpy,
        'No remove operations should have been appended',
      ).to.have.callCount(0);
    });

    it('Only queues remove operations for existing SourceBuffers', function () {
      (bufferController as any).tracks = {
        audiovideo: {},
      };
      (bufferController as any).sourceBuffers = [
        ['audiovideo', {}],
        [null, null],
      ];
      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 0,
        endOffset: Infinity,
        type: null,
      });
      expect(
        queueAppendSpy,
        'Queue one remove for muxed "audiovideo" SourceBuffer',
      ).to.have.been.calledOnce;
    });

    it('Errors and signals flushed with error when the requested remove range is not valid', function () {
      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 9001,
        endOffset: 9000,
        type: null,
      });

      expect(
        queueAppendSpy,
        'Two remove operations should have been appended',
      ).to.have.callCount(2);
      expect(
        shiftAndExecuteNextSpy,
        'The queues should have been cycled',
      ).to.have.callCount(2);
      queueNames.forEach((name) => {
        const buffer = getSourceBufferTrack(bufferController, name)?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        expect(
          buffer.remove,
          `Remove should not have been called on the ${name} buffer`,
        ).to.have.not.been.called;
      });
      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHING);
      expect(
        triggerSpy,
        'Only Events.BUFFER_FLUSHING should have been triggered',
      ).to.have.been.calledThrice;
      const err1 = triggerSpy.getCall(1).lastArg.error;
      const err2 = triggerSpy.getCall(2).lastArg.error;
      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHED, {
        start: 0,
        end: 0,
        type: 'video',
        error: err1,
      });
      expect(err1.message).to.eq(
        'Cannot remove invalid range (9001 >= 9000) from the video SourceBuffer',
      );
      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHED, {
        start: 0,
        end: 0,
        type: 'audio',
        error: err2,
      });
      expect(err2.message).to.eq(
        'Cannot remove invalid range (9001 >= 9000) from the audio SourceBuffer',
      );
    });

    it('advances the queue without removing when start is at/after mediaSource.duration', function () {
      // endOfStream() clamps mediaSource.duration below the requested flush start
      (bufferController as any).mediaSource.duration = 9;

      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 11,
        endOffset: Infinity,
        type: 'video',
      });

      const buffer = getSourceBufferTrack(bufferController, 'video')?.buffer;
      expect(buffer).to.not.be.undefined;
      if (!buffer) {
        return;
      }
      // No SourceBuffer.remove(): no 'updateend' will fire for this operation
      expect(
        buffer.remove,
        'remove should not be called when start is at/after duration',
      ).to.not.have.been.called;
      // Regression guard: the queue must still advance (previously locked here)
      expect(
        shiftAndExecuteNextSpy,
        'the queue must advance even though remove was skipped',
      ).to.have.been.calledOnce;
      // onComplete still signals a (no-op) flush
      expect(triggerSpy).to.have.been.calledWith(Events.BUFFER_FLUSHED, {
        type: 'video',
        start: 11,
        end: Infinity,
      });
    });

    it('does not block a following queued operation when start is at/after mediaSource.duration', function () {
      (bufferController as any).mediaSource.duration = 9;
      const videoQueue = (operationQueue as any).queues
        .video as BufferOperation[];

      // Occupy the head so subsequently-queued ops accumulate behind it
      // (direct push does not auto-execute)
      videoQueue.push({
        label: 'head',
        execute: () => {},
        onStart: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      // Queues the no-op remove behind the head (queue length > 1, no auto-exec)
      hls.trigger(Events.BUFFER_FLUSHING, {
        startOffset: 11,
        endOffset: Infinity,
        type: 'video',
      });

      // Queue a following operation behind the remove
      const nextExecute = sandbox.spy();
      videoQueue.push({
        label: 'next',
        execute: nextExecute,
        onStart: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      expect(videoQueue.map((op) => op.label)).to.deep.equal([
        'head',
        'remove',
        'next',
      ]);

      // Complete the head op: cascades to the no-op remove, then to next
      (operationQueue as any).shiftAndExecuteNext('video');

      expect(
        nextExecute,
        'the operation queued behind the no-op remove must execute',
      ).to.have.been.calledOnce;
    });
  });

  describe('trimBuffers', function () {
    it('exits early if no media is defined', function () {
      delete (bufferController as any).media;
      evokeTrimBuffers(hls);
      expect(triggerSpy).to.have.been.calledWith(Events.FRAG_CHANGED);
      expect(triggerSpy).to.not.have.been.calledWith(
        Events.BACK_BUFFER_REACHED,
      );
      expect(triggerSpy).to.not.have.been.calledWith(
        Events.LIVE_BACK_BUFFER_REACHED,
      );
      expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
    });

    it('does not remove if the buffer does not exist', function () {
      queueNames.forEach((name) => {
        setSourceBufferBufferedRange(bufferController, name, 0, 0);
      });
      evokeTrimBuffers(hls);

      (bufferController as any).resetBuffer('audio');
      (bufferController as any).resetBuffer('video');
      evokeTrimBuffers(hls);

      expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
    });

    describe('flushBackBuffer', function () {
      beforeEach(function () {
        (bufferController as any).details = {
          levelTargetDuration: 10,
        };
        hls.config.backBufferLength = 10;
        queueNames.forEach((name) => {
          setSourceBufferBufferedRange(bufferController, name, 0, 30);
        });
        mockMedia.currentTime = 30;
      });

      it('exits early if the backBufferLength config is not a finite number, or less than 0', function () {
        (hls.config as any).backBufferLength = null;
        evokeTrimBuffers(hls);
        hls.config.backBufferLength = -1;
        evokeTrimBuffers(hls);
        hls.config.backBufferLength = Infinity;
        evokeTrimBuffers(hls);
        expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
      });

      it('should execute a remove operation if backBufferLength is set to 0', function () {
        hls.config.backBufferLength = 0;
        evokeTrimBuffers(hls);
        expect(triggerSpy.withArgs(Events.BUFFER_FLUSHING)).to.have.callCount(
          2,
        );
      });

      it('should execute a remove operation if flushing a valid backBuffer range', function () {
        evokeTrimBuffers(hls);
        expect(triggerSpy.withArgs(Events.BUFFER_FLUSHING)).to.have.callCount(
          2,
        );
        queueNames.forEach((name) => {
          expect(
            triggerSpy,
            `BUFFER_FLUSHING should have been triggered for the ${name} SourceBuffer`,
          ).to.have.been.calledWith(Events.BUFFER_FLUSHING, {
            startOffset: 0,
            endOffset: 20,
            type: name,
          });
        });
      });

      it('should support the deprecated liveBackBufferLength for live content', function () {
        (bufferController as any).details.live = true;
        hls.config.backBufferLength = Infinity;
        hls.config.liveBackBufferLength = 10;
        evokeTrimBuffers(hls);

        expect(
          triggerSpy.withArgs(Events.LIVE_BACK_BUFFER_REACHED),
        ).to.have.callCount(2);
      });

      it('removes a maximum of one targetDuration from currentTime at intervals of targetDuration', function () {
        mockMedia.currentTime = 25;
        hls.config.backBufferLength = 5;
        evokeTrimBuffers(hls);
        queueNames.forEach((name) => {
          expect(
            triggerSpy,
            `BUFFER_FLUSHING should have been triggered for the ${name} SourceBuffer`,
          ).to.have.been.calledWith(Events.BUFFER_FLUSHING, {
            startOffset: 0,
            endOffset: 10,
            type: name,
          });
        });
      });

      it('removes nothing if no buffered range intersects with back buffer limit', function () {
        mockMedia.currentTime = 15;
        queueNames.forEach((name) => {
          setSourceBufferBufferedRange(bufferController, name, 10, 30);
        });
        evokeTrimBuffers(hls);
        expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
      });
    });

    describe('flushFrontBuffer', function () {
      beforeEach(function () {
        (bufferController as any).details = {
          levelTargetDuration: 10,
        };
        hls.config.maxBufferLength = 60;
        hls.config.frontBufferFlushThreshold = hls.config.maxBufferLength;
        queueNames.forEach((name) => {
          setSourceBufferBufferedRange(bufferController, name, 0, 100);
        });
        mockMedia.currentTime = 0;
      });

      it('exits early if the frontBufferFlushThreshold config is not a finite number, or less than 0', function () {
        (hls.config as any).frontBufferFlushThreshold = null;
        evokeTrimBuffers(hls);
        hls.config.frontBufferFlushThreshold = -1;
        evokeTrimBuffers(hls);
        hls.config.frontBufferFlushThreshold = Infinity;
        evokeTrimBuffers(hls);
        expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
      });

      it('should execute a remove operation if flushing a valid frontBuffer range', function () {
        queueNames.forEach((name) => {
          setSourceBufferBufferedRange(bufferController, name, 150, 200);
        });

        evokeTrimBuffers(hls);
        expect(triggerSpy.withArgs(Events.BUFFER_FLUSHING)).to.have.callCount(
          2,
        );
        queueNames.forEach((name) => {
          expect(
            triggerSpy,
            `BUFFER_FLUSHING should have been triggered for the ${name} SourceBuffer`,
          ).to.have.been.calledWith(Events.BUFFER_FLUSHING, {
            startOffset: 150,
            endOffset: Infinity,
            type: name,
          });
        });
      });

      it('should do nothing if the buffer is contiguous', function () {
        evokeTrimBuffers(hls);
        expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
      });

      it('should use maxBufferLength if frontBufferFlushThreshold < maxBufferLength', function () {
        queueNames.forEach((name) => {
          setSourceBufferBufferedRange(bufferController, name, 150, 200);
        });
        hls.config.frontBufferFlushThreshold = 10;
        evokeTrimBuffers(hls);
        expect(triggerSpy.withArgs(Events.BUFFER_FLUSHING)).to.have.callCount(
          2,
        );
        queueNames.forEach((name) => {
          expect(
            triggerSpy,
            `BUFFER_FLUSHING should have been triggered for the ${name} SourceBuffer`,
          ).to.have.been.calledWith(Events.BUFFER_FLUSHING, {
            startOffset: 150,
            endOffset: Infinity,
            type: name,
          });
        });
      });

      it('removes nothing if no buffered range intersects with front buffer limit', function () {
        mockMedia.currentTime = 0;
        queueNames.forEach((name) => {
          setSourceBufferBufferedRange(bufferController, name, 0, 20);
        });
        evokeTrimBuffers(hls);
        expect(triggerSpy).to.not.have.been.calledWith(Events.BUFFER_FLUSHING);
      });
    });
  });

  describe('onLevelUpdated', function () {
    let data;
    beforeEach(function () {
      const level = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:5.1
1.seg
#EXTINF:4.9
2.seg
#EXT-X-ENDLIST
`;
      const details = M3U8Parser.parseLevelPlaylist(
        level,
        'http://domain/test.m3u8',
        0,
        PlaylistLevelType.MAIN,
        0,
        null,
      );
      mockMediaSource.duration = Infinity;
      data = { details };
    });

    it('exits early if the fragments array is empty', function () {
      data.details.fragments = [];
      hls.trigger(Events.LEVEL_UPDATED, data);
      expect((bufferController as any).details, 'details').to.be.null;
    });

    it('updates class properties based on level data', function () {
      hls.trigger(Events.LEVEL_UPDATED, data);
      expect((bufferController as any).details).to.equal(data.details);
    });

    it('synchronously sets media duration if no SourceBuffers exist', function () {
      (bufferController as any).resetBuffer('audio');
      (bufferController as any).resetBuffer('video');
      hls.trigger(Events.LEVEL_UPDATED, data);
      expect(queueAppendBlockerSpy).to.have.not.been.called;
      expect(mockMediaSource.duration, 'mediaSource.duration').to.equal(10);
    });

    it('sets media duration when attaching after level update', function () {
      (bufferController as any).resetBuffer('audio');
      (bufferController as any).resetBuffer('video');
      const media = (bufferController as any).media;
      // media is null prior to attaching
      (bufferController as any).media = null;
      expect(mockMediaSource.duration, 'mediaSource.duration').to.equal(
        Infinity,
      );
      hls.trigger(Events.LEVEL_UPDATED, data);
      expect(mockMediaSource.duration, 'mediaSource.duration').to.equal(
        Infinity,
      );
      // simulate attach and open source buffers
      (bufferController as any).media = media;
      (bufferController as any)._onMediaSourceOpen();
      expect(mockMediaSource.duration, 'mediaSource.duration').to.equal(10);
    });

    it('sets media duration before the first SourceBuffer append when SourceBuffers are created before sourceopen is handled', function () {
      (bufferController as any).resetBuffer('audio');
      (bufferController as any).resetBuffer('video');
      hls.trigger(Events.MANIFEST_PARSED, { altAudio: true } as any);
      mockMediaSource.readyState = 'closed';
      hls.trigger(Events.LEVEL_UPDATED, data);
      // readyState is 'open' before the 'sourceopen' event is dispatched
      mockMediaSource.readyState = 'open';
      let msDuration = mockMediaSource.duration;
      const setDuration = sandbox.spy((value: number) => {
        msDuration = value;
      });
      sandbox
        .stub(mockMediaSource, 'duration')
        .get(() => msDuration)
        .set(setDuration);

      hls.trigger(Events.BUFFER_CODECS, {
        video: { id: 'main', container: 'video/mp4' },
      });
      const initSegment = new Fragment(PlaylistLevelType.MAIN, '');
      initSegment.sn = 'initSegment';
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(),
        frag: initSegment,
        part: null,
        chunkMeta: new ChunkMetadata(0, 0, 0, 0),
      });
      expect(setDuration).to.not.have.been.called;
      hls.trigger(Events.BUFFER_CODECS, {
        audio: { id: 'audio', container: 'audio/mp4' },
      });

      const videoSb = getSourceBufferTrack(bufferController, 'video')
        ?.buffer as unknown as MockSourceBuffer;
      expect(videoSb.appendBuffer).to.have.been.calledOnce;
      expect(setDuration).to.have.been.calledOnceWith(10);
      expect(setDuration).to.have.been.calledBefore(videoSb.appendBuffer);
      expect(mockMediaSource.duration, 'mediaSource.duration').to.equal(10);
    });
  });

  describe('onBufferEos', function () {
    it('marks the ExtendedSourceBuffer as ended', function () {
      // No type arg ends both SourceBuffers
      hls.trigger(Events.BUFFER_EOS, { type: null });
      queueNames.forEach((type) => {
        const track = getSourceBufferTrack(bufferController, type);
        const buffer = track?.buffer;
        expect(buffer).to.not.be.undefined;
        if (!buffer) {
          return;
        }
        expect(track.ended, 'SourceBufferTrack.ended').to.be.true;
      });
    });
  });

  describe('blockBuffers', function () {
    let blockBuffers: (
      onUnblocked: () => void,
      bufferNames?: SourceBufferName[],
    ) => Promise<void>;
    const operation = (
      label: string,
      execute: () => void,
    ): BufferOperation => ({
      label,
      execute,
      onStart: () => {},
      onComplete: () => {},
      onError: () => {},
    });

    beforeEach(function () {
      blockBuffers = (bufferController as any).blockBuffers.bind(
        bufferController,
      );
    });

    it('holds each SourceBuffer queue until the callback of the group that blocked it has run', function () {
      const audioSb = getSourceBufferTrack(bufferController, 'audio')
        ?.buffer as unknown as MockSourceBuffer;
      const videoSb = getSourceBufferTrack(bufferController, 'video')
        ?.buffer as unknown as MockSourceBuffer;
      const calls: string[] = [];
      operationQueue.append(
        operation('audio-append', () => {}),
        'audio',
      );
      const audioOnly = blockBuffers(() => {
        calls.push('audio callback');
      }, ['audio']);
      const audioAndVideo = blockBuffers(() => {
        calls.push(
          `audio+video callback (video updating: ${videoSb.updating})`,
        );
      });
      operationQueue.append(
        operation('video-append', () => {
          videoSb.updating = true;
          calls.push('video-append');
        }),
        'video',
      );
      expect(calls).to.deep.equal([]);

      audioSb.dispatchEvent(new Event('updateend'));

      return Promise.all([audioOnly, audioAndVideo]).then(() => {
        expect(calls).to.deep.equal([
          'audio callback',
          'audio+video callback (video updating: false)',
          'video-append',
        ]);
      });
    });

    it('releases blocked SourceBuffer queues when the callback throws', function () {
      const callbackError = new Error('callback error');
      const blocked = blockBuffers(() => {
        throw callbackError;
      }, ['audio']);
      const audioAppend = sandbox.spy();
      operationQueue.append(operation('audio-append', audioAppend), 'audio');
      expect(audioAppend).to.not.have.been.called;

      return blocked.then(
        () => {
          throw new Error('Expected blockBuffers to reject');
        },
        (error) => {
          expect(error).to.equal(callbackError);
          expect(audioAppend).to.have.been.calledOnce;
        },
      );
    });
  });

  describe('blockAudio / unblockAudio', function () {
    function triggerAudioAppend(start: number, duration: number) {
      const frag = new Fragment(PlaylistLevelType.AUDIO, '');
      frag.start = start;
      frag.duration = duration;
      const chunkMeta = new ChunkMetadata(frag.start, 0, 0, 0);
      const data: BufferAppendingData = {
        parent: PlaylistLevelType.AUDIO,
        type: 'audio',
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
        offset: start,
      };
      hls.trigger(Events.BUFFER_APPENDING, data);
      return frag;
    }

    function triggerVideoAppend(start: number, duration: number) {
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.start = start;
      frag.duration = duration;
      const chunkMeta = new ChunkMetadata(frag.start, 0, 0, 0);
      const data: BufferAppendingData = {
        parent: PlaylistLevelType.MAIN,
        type: 'video',
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
        offset: start,
      };
      hls.trigger(Events.BUFFER_APPENDING, data);
      return frag;
    }

    function getAudioQueue(): BufferOperation[] {
      return (operationQueue as any).queues.audio;
    }

    function completeAppend(type: SourceBufferName) {
      const track = getSourceBufferTrack(bufferController, type);
      track?.buffer?.dispatchEvent(new Event('updateend'));
    }

    it('blocks audio append when video buffer is empty', function () {
      const audioQueue = getAudioQueue();
      // Audio arrives with no video buffered - first append is not blocked
      triggerAudioAppend(0, 2);
      // Queue should have block-audio op followed by the audio append
      expect(audioQueue.length).to.equal(1);
      expect(audioQueue[0].label).to.equal('append-audio');

      audioQueue.length = 0;
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 2);

      // Morem audio arrives with no video buffered - blocked
      triggerAudioAppend(2, 4);

      // Queue should have block-audio op followed by the audio append
      expect(audioQueue.length).to.equal(2);
      expect(audioQueue[0].label).to.equal('block-audio');
      expect(audioQueue[1].label).to.equal('append-audio');
    });

    it('does not block audio append when video is already buffered at audio start', function () {
      // Buffer video first
      setSourceBufferBufferedRange(bufferController, 'video', 0, 5);

      const audioQueue = getAudioQueue();
      triggerAudioAppend(0, 2);

      // Should not be blocked - just the append
      expect(audioQueue.length).to.equal(1);
      expect(audioQueue[0].label).to.equal('append-audio');
    });

    it('blocks audio when audio is ahead of video', function () {
      // Video has buffered 0-5, but audio segment starts at 6 (ahead of video)
      setSourceBufferBufferedRange(bufferController, 'video', 0, 5);
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 6);
      (bufferController as any).lastVideoAppendEnd = 5;

      const audioQueue = getAudioQueue();
      triggerAudioAppend(6, 2);

      expect(audioQueue.length).to.equal(2);
      expect(audioQueue[0].label).to.equal('block-audio');
      expect(audioQueue[1].label).to.equal('append-audio');
    });

    it('unblocks audio when video append advances past blocked audio position', function () {
      const audioQueue = getAudioQueue();
      // Audio arrives first, second append gets blocked (no video buffered)
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 1);
      triggerAudioAppend(1, 1);
      expect(audioQueue[0].label).to.equal('block-audio');

      // Video append arrives — advances lastVideoAppendEnd past audio pTime
      // pTime = 0 + 2 * 0.05 = 0.1, videoAppendEnd = 4
      triggerVideoAppend(0, 4);

      // block-audio execute handler re-runs via executeNext('audio'),
      // sees lastVideoAppendEnd (4) > pTime (0.1), calls unblockAudio
      expect(audioQueue[0].label).to.equal('append-audio');
    });

    it('executes audio append after video unblocks it', function () {
      const audioBuffer = getSourceBufferTrack(
        bufferController,
        'audio',
      )?.buffer;
      expect(audioBuffer).to.exist;

      // Audio arrives first, gets blocked
      triggerAudioAppend(0, 2);

      // Video append arrives and unblocks audio
      triggerVideoAppend(0, 4);

      // Audio append should have executed (appendBuffer called)
      expect(audioBuffer!.appendBuffer).to.have.been.calledOnce;
    });

    it('blocks each audio segment independently and releases as video advances', function () {
      const audioBuffer = getSourceBufferTrack(
        bufferController,
        'audio',
      )?.buffer;
      const audioQueue = getAudioQueue();

      // First audio is appended
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 2);

      // Second audio also triggers block (guard removed)
      triggerAudioAppend(2, 2);
      triggerAudioAppend(2, 2);
      expect(audioQueue.length).to.equal(4);
      expect(audioQueue[0].label).to.equal('block-audio');
      expect(audioQueue[1].label).to.equal('append-audio');
      expect(audioQueue[2].label).to.equal('block-audio');
      expect(audioQueue[3].label).to.equal('append-audio');

      // Video arrives and unblocks first block-audio
      triggerVideoAppend(0, 4);

      // First block-audio removed, first append-audio executes
      expect(audioQueue[0].label).to.equal('append-audio');
      expect(audioBuffer!.appendBuffer).to.have.been.calledOnce;

      // Complete first audio append — second block-audio becomes head,
      // its execute runs and self-resolves (lastVideoAppendEnd=4 > pTime=2.1)
      completeAppend('audio');
      expect(audioBuffer!.appendBuffer).to.have.been.calledTwice;
    });

    it('audio queue does not lock when block-audio is behind an in-flight append (#7808)', function () {
      const audioBuffer = getSourceBufferTrack(
        bufferController,
        'audio',
      )?.buffer;
      const audioQueue = getAudioQueue();

      // Video is buffered so first audio append goes through without blocking
      setSourceBufferBufferedRange(bufferController, 'video', 0, 4);
      (bufferController as any).lastVideoAppendEnd = 4;
      triggerAudioAppend(0, 2);
      expect(audioQueue.length).to.equal(1);
      expect(audioQueue[0].label).to.equal('append-audio');
      expect(audioBuffer!.appendBuffer).to.have.been.calledOnce;
      setSourceBufferBufferedRange(bufferController, 'audio', 0, 6);

      // While audio[0] is still in-flight (no updateend yet), second audio
      // arrives ahead of video — block-audio lands behind the in-flight append
      triggerAudioAppend(6, 2);
      expect(audioQueue.length).to.equal(3);
      expect(audioQueue[0].label).to.equal('append-audio');
      expect(audioQueue[1].label).to.equal('block-audio');
      expect(audioQueue[2].label).to.equal('append-audio');

      // Video append arrives — advances lastVideoAppendEnd to 8
      triggerVideoAppend(4, 4);

      // block-audio is not at head so isAudioBlocked() is false;
      // video handler just updates lastVideoAppendEnd
      expect(audioQueue[1].label).to.equal('block-audio');

      // First audio completes — shiftAndExecuteNext makes block-audio the head,
      // its execute handler sees lastVideoAppendEnd(8) > pTime(6.1) and self-resolves
      completeAppend('audio');
      expect(
        audioQueue.some((op) => op.label === 'block-audio'),
        'block-audio should have self-resolved',
      ).to.be.false;
      expect(audioBuffer!.appendBuffer).to.have.been.calledTwice;
    });

    it('does not block audio far ahead of the playhead after a backward seek', function () {
      const audioBuffer = getSourceBufferTrack(
        bufferController,
        'audio',
      )?.buffer;
      const audioQueue = getAudioQueue();

      // Playing at ~300 with audio buffered ahead of video
      setSourceBufferBufferedRange(bufferController, 'video', 299.48, 307.38);
      setSourceBufferBufferedRange(bufferController, 'audio', 295.96, 311.96);
      (bufferController as any).lastVideoAppendEnd = 307.38;

      // Seek back to the start. Main reloads video from 0 until the forward
      // buffer is full, then stops appending.
      mockMedia.currentTime = 0;
      const duration = 7.88;
      for (let i = 0; i < 10; i++) {
        triggerVideoAppend(i * duration, duration);
        completeAppend('video');
        setSourceBufferBufferedRange(
          bufferController,
          'video',
          i * duration,
          (i + 1) * duration,
        );
      }

      // The audio segment that was nearly downloaded when the seek began (so
      // it was not aborted) arrives afterwards. Video will not be appended at
      // its position while the forward buffer is full, so holding it behind a
      // block-audio operation deadlocks playback: the audio-stream-controller
      // waits for it to buffer before loading audio at the playhead.
      triggerAudioAppend(311.96, 8);

      expect(
        audioQueue.some((op) => op.label === 'block-audio'),
        'audio far ahead of the playhead should not wait for video',
      ).to.be.false;
      expect(audioBuffer!.appendBuffer).to.have.been.calledOnce;
    });

    it('does not block audio from main parent (muxed content)', function () {
      const audioQueue = getAudioQueue();
      // Audio with parent='main' should never be blocked
      const frag = new Fragment(PlaylistLevelType.MAIN, '');
      frag.start = 0;
      frag.duration = 2;
      const chunkMeta = new ChunkMetadata(0, 0, 0, 0);
      hls.trigger(Events.BUFFER_APPENDING, {
        parent: PlaylistLevelType.MAIN,
        type: 'audio',
        data: new Uint8Array(),
        frag,
        part: null,
        chunkMeta,
        offset: 0,
      });

      expect(audioQueue.length).to.equal(1);
      expect(audioQueue[0].label).to.equal('append-audio');
    });
  });
});
