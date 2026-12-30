import { expect } from 'chai';
import EventEmitter from 'eventemitter3';
import { hlsDefaultConfig } from '../../../src/config';
import MP4 from '../../../src/remux/mp4-generator';
import PassThroughRemuxer from '../../../src/remux/passthrough-remuxer';
import { PlaylistLevelType } from '../../../src/types/loader';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { logger } from '../../../src/utils/logger';
import {
  appendUint8Array,
  findBox,
  parseInitSegment,
  types,
  writeUint32,
} from '../../../src/utils/mp4-tools';
import type { HlsEventEmitter } from '../../../src/events';
import type { TrackFragmentSample } from '../../../src/remux/mp4-generator';
import type {
  DemuxedAudioTrack,
  DemuxedMetadataTrack,
  DemuxedUserdataTrack,
  PassthroughTrack,
} from '../../../src/types/demuxer';
import type { TypeSupported } from '../../../src/utils/codecs';

describe('passthrough-remuxer', function () {
  let remuxer: PassThroughRemuxer;

  beforeEach(function () {
    const observer: HlsEventEmitter = new EventEmitter() as HlsEventEmitter;
    const typeSupported: TypeSupported = {
      ac3: true,
      mpeg: true,
      mp3: true,
    };
    remuxer = new PassThroughRemuxer(
      observer,
      { ...hlsDefaultConfig },
      typeSupported,
      logger,
    );
  });

  afterEach(function () {
    remuxer.destroy();
  });

  function remuxIFrameFragment(
    fragmentData: Uint8Array<ArrayBuffer>,
    extinfDuration: number,
    encrypted = false,
  ) {
    const initSegment = MP4.initSegment([videoInitTrack()]);
    if (encrypted) {
      markVideoInitSegmentEncrypted(initSegment);
    }
    remuxer.resetInitSegment(initSegment, undefined, 'avc1.42001e', null);

    return remuxer.remux(
      audioTrack(),
      passthroughTrack(fragmentData),
      metadataTrack(),
      userdataTrack(),
      0,
      true,
      true,
      PlaylistLevelType.MAIN,
      new ChunkMetadata(
        0,
        0,
        0,
        fragmentData.byteLength,
        -1,
        false,
        extinfDuration,
        true,
      ),
    );
  }

  function remuxIFrame(
    fragmentData: Uint8Array<ArrayBuffer>,
    extinfDuration: number,
  ) {
    return remuxer.remux(
      audioTrack(),
      passthroughTrack(fragmentData),
      metadataTrack(),
      userdataTrack(),
      0,
      true,
      true,
      PlaylistLevelType.MAIN,
      new ChunkMetadata(
        0,
        0,
        0,
        fragmentData.byteLength,
        -1,
        false,
        extinfDuration,
        true,
      ),
    );
  }

  it('remuxes moof+mdat to stretch a single-keyframe iframe to the EXTINF duration', function () {
    const extinfDuration = 4;
    const fragmentData = mp4Fragment([sample(3003, 4, 0)]);

    const result = remuxIFrameFragment(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    // Rewritten in place: the moof+mdat stays in data1, no separate mdat
    expect(result.video!.data1, 'data1').to.equal(fragmentData);
    expect(result.video!.data2, 'data2').to.not.exist;
    // The single sample is stretched to the EXTINF duration
    expect(trunSampleDurations(result.video!.data1)).to.deep.equal([
      extinfDuration * 90000,
    ]);
    expect(result.video!.endDTS - result.video!.startDTS).to.equal(
      extinfDuration,
    );
    // The reported PTS range must cover the stretched sample so that
    // fragment start/end updates match the appended media.
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
    expect(result.video!.nb).to.equal(1);
  });

  it('does not remux a byte-range iframe segment whose sample duration already matches EXTINF', function () {
    // Byte-range addressed iframe (single sample spanning the whole playback segment)
    const extinfDuration = 4;
    const fragmentData = mp4Fragment([sample(extinfDuration * 90000, 4, 0)]);

    const result = remuxIFrameFragment(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    expect(result.video!.data2, 'data2').to.not.exist;
    expect(result.video!.data1).to.equal(fragmentData);
  });

  it('remuxes a multi-sample iframe fragment in place, keeping every sample', function () {
    const extinfDuration = 4;
    const fragmentData = mp4Fragment([
      sample(3003, 4, 0),
      sample(3003, 4, 0),
      sample(3003, 4, 0),
    ]);

    const result = remuxIFrameFragment(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    expect(result.video!.data1, 'data1').to.equal(fragmentData);
    expect(result.video!.data2, 'data2').to.not.exist;
    // all three parsed samples are reported, not collapsed to one
    expect(result.video!.nb).to.equal(3);
    expect(result.video!.endDTS - result.video!.startDTS).to.equal(
      extinfDuration,
    );
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
    // Each sample keeps its own duration; only the last is stretched to
    // balance EXTINF.
    expect(trunSampleDurations(result.video!.data1)).to.deep.equal([
      3003,
      3003,
      extinfDuration * 90000 - 6006,
    ]);
  });

  it('reports the presentation end of stretched samples with composition offsets', function () {
    const extinfDuration = 4;
    const fragmentData = mp4Fragment([
      sample(3003, 4, 9000),
      sample(3003, 4, 0),
    ]);

    const result = remuxIFrameFragment(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    expect(result.video!.startPTS).to.equal(3003 / 90000);
    expect(result.video!.endPTS).to.equal(extinfDuration);
  });

  it('keeps native sample durations when EXTINF is shorter than the preceding samples', function () {
    // Stretching would make the last sample duration negative (writing an
    // unsigned wrap-around value into the trun).
    const extinfDuration = 1;
    const fragmentData = mp4Fragment([
      sample(45045, 4, 0),
      sample(45045, 4, 0),
      sample(45045, 4, 0),
    ]);

    const result = remuxIFrameFragment(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    expect(trunSampleDurations(result.video!.data1)).to.deep.equal([
      45045, 45045, 45045,
    ]);
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      (3 * 45045) / 90000,
    );
  });

  it('rewrites the sample duration of encrypted iframe fragments in place', function () {
    const extinfDuration = 4;
    const fragmentData = mp4Fragment([sample(3003, 4, 9000)]);

    const result = remuxIFrameFragment(fragmentData, extinfDuration, true);

    expect(result.video, 'video track').to.exist;
    // The original moof is retained so encryption boxes survive intact
    expect(result.video!.data1).to.equal(fragmentData);
    expect(result.video!.data2, 'data2').to.not.exist;
    expect(result.video!.encrypted).to.equal(true);
    expect(trunSampleDurations(fragmentData)).to.deep.equal([
      extinfDuration * 90000,
    ]);
    expect(result.video!.endPTS - result.video!.startPTS).to.be.closeTo(
      extinfDuration,
      1 / 90000,
    );
  });

  it('converts muxed input to video-only for iframe fragments', function () {
    const extinfDuration = 4;
    const initSegment = MP4.initSegment([
      videoInitTrack(),
      audioInitTrack(),
    ] as any);
    remuxer.resetInitSegment(initSegment, 'mp4a.40.2', 'avc1.42001e', null);
    // Video sample duration matches EXTINF: the muxed moof must still be
    // regenerated so the audio track fragment is not appended
    const fragmentData = muxedMp4Fragment(
      [sample(extinfDuration * 90000, 24, 0)],
      [50, 60],
    );

    const result = remuxer.remux(
      audioTrack(),
      passthroughTrack(fragmentData),
      metadataTrack(),
      userdataTrack(),
      0,
      true,
      true,
      PlaylistLevelType.MAIN,
      new ChunkMetadata(
        0,
        0,
        0,
        fragmentData.byteLength,
        -1,
        false,
        extinfDuration,
        true,
      ),
    );

    // The emitted init segment is converted to video-only
    const videoInitTrackInfo = result.initSegment?.tracks?.video;
    expect(videoInitTrackInfo, 'video init track').to.exist;
    expect(result.initSegment?.tracks?.audiovideo, 'audiovideo init track').to
      .not.exist;
    const parsedInit = parseInitSegment(videoInitTrackInfo!.initSegment!);
    expect(parsedInit.video, 'filtered init video').to.exist;
    expect(parsedInit.audio, 'filtered init audio').to.not.exist;

    // Video-only output: the audio traf is spliced out (audio sample bytes are
    // left in the mdat as unreferenced data)
    expect(result.video, 'video track').to.exist;
    expect(result.video!.type).to.equal('video');
    expect(result.video!.hasAudio).to.equal(false);
    expect(result.video!.data1, 'data1').to.not.equal(fragmentData);
    expect(result.video!.data2, 'data2').to.not.exist;
    const trafs = findBox(result.video!.data1, ['moof', 'traf']);
    expect(trafs, 'trafs').to.have.lengthOf(1);
    const tfhd = findBox(trafs[0], ['tfhd'])[0];
    expect(readUint32(tfhd, 4), 'video track id').to.equal(1);
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
  });

  it('remuxes muxed iframe fragments with the audio run first in the mdat', function () {
    const extinfDuration = 4;
    const initSegment = MP4.initSegment([
      videoInitTrack(),
      audioInitTrack(),
    ] as any);
    remuxer.resetInitSegment(initSegment, 'mp4a.40.2', 'avc1.42001e', null);
    const fragmentData = muxedMp4Fragment(
      [sample(3003, 24, 0)],
      [50, 60],
      true,
    );

    const result = remuxIFrame(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    expect(result.video!.type).to.equal('video');
    expect(result.video!.data2, 'data2').to.not.exist;
    const trafs = findBox(result.video!.data1, ['moof', 'traf']);
    expect(trafs, 'trafs').to.have.lengthOf(1);
    expect(readUint32(findBox(trafs[0], ['tfhd'])[0], 4), 'video id').to.equal(
      1,
    );
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
  });

  it('remuxes iframe fragments with multiple video track fragment runs', function () {
    const extinfDuration = 4;
    const initSegment = MP4.initSegment([
      videoInitTrack(),
      audioInitTrack(),
    ] as any);
    remuxer.resetInitSegment(initSegment, 'mp4a.40.2', 'avc1.42001e', null);
    const fragmentData = withSecondVideoTraf(
      muxedMp4Fragment([sample(3003, 24, 0)], [50]),
    );

    const result = remuxIFrame(fragmentData, extinfDuration);

    expect(result.video, 'video track').to.exist;
    expect(result.video!.data2, 'data2').to.not.exist;
    // The audio traf is spliced out; both video trafs are retained
    const trafs = findBox(result.video!.data1, ['moof', 'traf']);
    expect(trafs, 'video trafs').to.have.lengthOf(2);
    trafs.forEach((traf) => {
      expect(readUint32(findBox(traf, ['tfhd'])[0], 4), 'video id').to.equal(1);
    });
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
  });

  it('drops muxed iframe fragments with no video sample in range', function () {
    const extinfDuration = 4;
    const initSegment = MP4.initSegment([
      videoInitTrack(),
      audioInitTrack(),
    ] as any);
    remuxer.resetInitSegment(initSegment, 'mp4a.40.2', 'avc1.42001e', null);
    // Audio-first layout sliced before the video sample: nothing can be
    // appended to the video-only SourceBuffer
    const fragmentData = muxedMp4Fragment([sample(3003, 24, 0)], [50], true);
    const moofSize = findBox(fragmentData, ['moof'])[0].byteLength + 8;
    const partialFragment = fragmentData.subarray(0, moofSize + 8 + 30);

    const result = remuxIFrame(partialFragment, extinfDuration);

    expect(result.initSegment?.tracks?.video, 'video init track').to.exist;
    expect(result.video, 'video track').to.equal(undefined);
  });

  it('truncates encrypted partial-mdat iframe fragments on the mdat box boundary', function () {
    const extinfDuration = 4;
    const samples = [sample(3003, 10, 0), sample(3003, 20, 0)];
    const fragmentData = mp4Fragment(samples);
    // Slice mid-way through the second sample's data, as a byte-range
    // addressed I-Frame request would.
    const mdatPayloadOffset = fragmentData.byteLength - 30;
    const partialFragment = fragmentData.subarray(0, mdatPayloadOffset + 13);

    const result = remuxIFrameFragment(partialFragment, extinfDuration, true);

    expect(result.video, 'video track').to.exist;
    expect(result.video!.encrypted).to.equal(true);
    // Appended data ends at the rewritten mdat boundary, dropping the
    // partially loaded sample's bytes.
    expect(result.video!.data1.byteLength).to.equal(mdatPayloadOffset + 10);
    expect(readUint32(result.video!.data1, mdatPayloadOffset - 8)).to.equal(18);
    const trun = findBox(result.video!.data1, ['moof', 'traf', 'trun'])[0];
    expect(readUint32(trun, 4), 'trun sample_count').to.equal(1);
    expect(trunSampleDurations(result.video!.data1)).to.deep.equal([
      extinfDuration * 90000,
    ]);
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
  });

  it('stretches a partial-mdat iframe whose declared duration already matches EXTINF', function () {
    // The moof declares two samples that together already span EXTINF, so
    // needsDurationAdjustment is false — but only the first sample's data is
    // present in the byte-range slice (as with a muxed I-Frame byte range).
    const extinfDuration = 4;
    const fragmentData = mp4Fragment([
      sample(extinfDuration * 90000 - 3003, 10, 0),
      sample(3003, 20, 0),
    ]);
    const mdatPayloadOffset = fragmentData.byteLength - 30;
    const partialFragment = fragmentData.subarray(0, mdatPayloadOffset + 13);

    const result = remuxIFrameFragment(partialFragment, extinfDuration);

    expect(result.video, 'video track').to.exist;
    // The single kept keyframe is stretched to the full declared duration even
    // though the moof timing did not disagree with EXTINF
    expect(trunSampleDurations(result.video!.data1)).to.deep.equal([
      extinfDuration * 90000,
    ]);
    expect(result.video!.endPTS - result.video!.startPTS).to.equal(
      extinfDuration,
    );
  });

  describe('fragment timestamps', function () {
    // Two seconds of video at 90 kHz, starting at `start` seconds
    const twoSecondChunk = (start: number, cts = 0) =>
      appendUint8Array(
        MP4.moof(0, start * 90000, {
          type: 'video',
          id: 1,
          samples: [sample(90000, 4, cts), sample(90000, 4, cts)],
        }),
        MP4.mdat(new Uint8Array(8)),
      );

    const remuxChunk = (
      data: Uint8Array<ArrayBuffer>,
      sn: number,
      id: number,
    ) =>
      remuxer.remux(
        audioTrack(),
        passthroughTrack(data),
        metadataTrack(),
        userdataTrack(),
        sn * 6,
        true,
        false,
        PlaylistLevelType.MAIN,
        new ChunkMetadata(0, sn, id, data.byteLength, -1, false, 6),
      );

    beforeEach(function () {
      remuxer.resetInitSegment(
        MP4.initSegment([videoInitTrack()]),
        undefined,
        'avc1.42001e',
        null,
      );
    });

    [0, 100].forEach((mediaStart) => {
      it(`keeps the first frame after seeking back to a media start of ${mediaStart}s`, function () {
        // The playlist rounds down the first segment's duration by one tick.
        const middle = remuxChunk(
          twoSecondChunk(mediaStart + 6 + 1 / 90000),
          1,
          1,
        );
        expect(middle.video!.startPTS).to.be.closeTo(6, 1e-9);

        const first = remuxChunk(twoSecondChunk(mediaStart), 0, 1);
        expect(first.video!.startPTS).to.equal(0);
        expect(first.initSegment!.initPTS).to.equal(mediaStart * 90000);
      });
    });

    it('keeps the offset when the first frame is presented inside the append window', function () {
      remuxChunk(twoSecondChunk(6 + 1 / 90000), 1, 1);

      const first = remuxChunk(twoSecondChunk(0, 9000), 0, 1);
      expect(first.video!.startDTS).to.be.closeTo(-1 / 90000, 1e-9);
      expect(first.video!.startPTS).to.be.closeTo(0.1 - 1 / 90000, 1e-9);
    });

    it('keeps the timing of later chunks instead of moving them to the segment start', function () {
      const first = remuxChunk(twoSecondChunk(0), 0, 1);
      const second = remuxChunk(twoSecondChunk(2), 0, 2);
      const third = remuxChunk(twoSecondChunk(4), 0, 3);

      expect(first.video!.startPTS).to.equal(0);
      expect(second.video!.startPTS).to.equal(2);
      expect(third.video!.startPTS).to.equal(4);
      expect(third.video!.endPTS).to.equal(6);
    });

    it('still checks the timing of the first chunk of the next segment', function () {
      remuxChunk(twoSecondChunk(0), 0, 1);
      // Next segment's media claims to start 100 s in, far from its playlist time of 6 s
      const next = remuxChunk(twoSecondChunk(100), 1, 1);

      expect(next.video!.startPTS).to.equal(6);
    });
  });

  describe('firstKeyFramePTS with mismatched audio and video timescales', function () {
    const AUDIO_TIMESCALE = 8000;
    const VIDEO_TIMESCALE = 90000;

    function remuxMuxedSegment(
      data: Uint8Array<ArrayBuffer>,
      sn: number,
      timeOffset: number,
      duration: number,
    ) {
      return remuxer.remux(
        audioTrack(),
        passthroughTrack(data),
        metadataTrack(),
        userdataTrack(),
        timeOffset,
        true,
        true,
        PlaylistLevelType.MAIN,
        new ChunkMetadata(0, sn, 1, data.byteLength, -1, false, duration),
      );
    }

    beforeEach(function () {
      const initSegment = MP4.initSegment([
        videoInitTrack(),
        audioInitTrack(AUDIO_TIMESCALE),
      ] as any);
      remuxer.resetInitSegment(initSegment, 'mp4a.40.2', 'avc1.42001e', null);
    });

    it('uses video timescale when audio starts before video and anchors initPTS', function () {
      // Audio starts at 0 s (8 kHz) while video starts at 0.1 s (90 kHz),
      // so initPTS is anchored on the audio track (timescale 8000, baseTime 0).
      const initialSegment = muxedMp4Fragment(
        [sample(4 * VIDEO_TIMESCALE - 9000, 24, 0)],
        [16, 16, 16, 16],
        false,
        Math.round(0.1 * VIDEO_TIMESCALE),
        0,
        AUDIO_TIMESCALE,
      );
      const initialResult = remuxMuxedSegment(initialSegment, 0, 0, 4);
      expect(initialResult.initSegment!.timescale).to.equal(AUDIO_TIMESCALE);
      expect(initialResult.initSegment!.trackId).to.equal(2);
      expect(initialResult.initSegment!.initPTS).to.equal(0);

      // Simulate seeking outside the buffer to a segment whose first keyframe
      // is after leading non-sync frames (at 20.1 s).
      remuxer.resetNextTimestamp();
      const seekSegment = muxedMp4Fragment(
        [
          sample(4 * VIDEO_TIMESCALE, 24, 0, 1),
          sample(4 * VIDEO_TIMESCALE, 24, 0, 0),
        ],
        [16, 16, 16, 16, 16, 16, 16, 16],
        false,
        Math.round(16.1 * VIDEO_TIMESCALE),
        16 * AUDIO_TIMESCALE,
        AUDIO_TIMESCALE,
      );
      const seekResult = remuxMuxedSegment(seekSegment, 2, 16, 8);

      expect(seekResult.video, 'video track').to.exist;
      expect(seekResult.video!.dropped).to.equal(1);
      expect(seekResult.video!.independent).to.equal(true);
      expect(seekResult.video!.firstKeyFrame).to.equal(1);
      expect(seekResult.video!.firstKeyFramePTS).to.be.closeTo(20.1, 1e-6);
    });

    it('converts both keyFrameStart and non-zero initPTS.baseTime using their own timescales', function () {
      // Media timestamps are offset by +10 s relative to playlist time:
      // audio starts at 10 s (baseTime = 80000 at 8 kHz), video at 10.1 s.
      const mediaOffsetSeconds = 10;
      const initialSegment = muxedMp4Fragment(
        [sample(4 * VIDEO_TIMESCALE - 9000, 24, 0)],
        [16, 16, 16, 16],
        false,
        Math.round((mediaOffsetSeconds + 0.1) * VIDEO_TIMESCALE),
        mediaOffsetSeconds * AUDIO_TIMESCALE,
        AUDIO_TIMESCALE,
      );
      const initialResult = remuxMuxedSegment(initialSegment, 0, 0, 4);
      expect(initialResult.initSegment!.timescale).to.equal(AUDIO_TIMESCALE);
      expect(initialResult.initSegment!.initPTS).to.equal(
        mediaOffsetSeconds * AUDIO_TIMESCALE,
      );

      remuxer.resetNextTimestamp();
      const seekSegment = muxedMp4Fragment(
        [
          sample(4 * VIDEO_TIMESCALE, 24, 0, 1),
          sample(4 * VIDEO_TIMESCALE, 24, 0, 0),
        ],
        [16, 16, 16, 16, 16, 16, 16, 16],
        false,
        Math.round((mediaOffsetSeconds + 16.1) * VIDEO_TIMESCALE),
        (mediaOffsetSeconds + 16) * AUDIO_TIMESCALE,
        AUDIO_TIMESCALE,
      );
      const seekResult = remuxMuxedSegment(seekSegment, 2, 16, 8);

      expect(seekResult.video, 'video track').to.exist;
      expect(seekResult.video!.dropped).to.equal(1);
      expect(seekResult.video!.independent).to.equal(true);
      expect(seekResult.video!.firstKeyFramePTS).to.be.closeTo(20.1, 1e-6);
    });

    it('computes firstKeyFramePTS when keyFrameStart is zero and initPTS.baseTime is non-zero', function () {
      // Media timestamps start at 0 s while playlist time starts at 10 s,
      // so initPTS.baseTime = -10 * 8000 = -80000 in audio timescale.
      const segment = muxedMp4Fragment(
        [sample(4 * VIDEO_TIMESCALE, 24, 0, 0)],
        [16, 16, 16, 16],
        false,
        0,
        0,
        AUDIO_TIMESCALE,
      );
      remuxer.resetTimeStamp({
        baseTime: -10 * AUDIO_TIMESCALE,
        timescale: AUDIO_TIMESCALE,
        trackId: 2,
      });
      const result = remuxMuxedSegment(segment, 0, 10, 4);

      expect(result.video, 'video track').to.exist;
      expect(result.video!.firstKeyFramePTS).to.be.closeTo(10, 1e-6);
    });
  });

  describe('edit list (elst) priming offsets', function () {
    const AUDIO_TIMESCALE = 48000;
    const PRIMING_SAMPLES = 2048;
    const PRIMING_SECONDS = PRIMING_SAMPLES / AUDIO_TIMESCALE;

    function remuxAudioSegment(
      data: Uint8Array<ArrayBuffer>,
      sn: number,
      timeOffset: number,
      duration: number,
    ) {
      return remuxer.remux(
        audioTrack(),
        passthroughTrack(data),
        metadataTrack(),
        userdataTrack(),
        timeOffset,
        true,
        true,
        PlaylistLevelType.AUDIO,
        new ChunkMetadata(0, sn, 1, data.byteLength, -1, false, duration),
      );
    }

    it('shifts audio PTS/DTS by -media_time/timescale while preserving initPTS', function () {
      const initSegment = withEditList(
        MP4.initSegment([audioInitTrack(AUDIO_TIMESCALE)] as any),
        0,
        [{ segmentDuration: 0, mediaTime: PRIMING_SAMPLES }],
      );
      remuxer.resetInitSegment(initSegment, 'mp4a.40.2', undefined, null);
      // Main video track established initPTS = 0 at 12800 Hz
      remuxer.resetTimeStamp({ baseTime: 0, timescale: 12800, trackId: 1 });

      // Opening segment (94 AAC frames = 96256 samples = 2.005333 s):
      // MSE trims the 2048 priming samples before t = 0 and buffers [0, 1.962667].
      const firstSeg = audioMp4Fragment(0, Array(94).fill(1024));
      const first = remuxAudioSegment(firstSeg, 0, 0, 96256 / AUDIO_TIMESCALE);

      expect(first.audio, 'first audio track').to.exist;
      expect(first.initSegment!.initPTS).to.equal(0);
      expect(first.audio!.startPTS).to.equal(0);
      expect(first.audio!.endPTS).to.be.closeTo(
        96256 / AUDIO_TIMESCALE - PRIMING_SECONDS,
        1e-9,
      );
      expect(first.audio!.startDTS).to.be.closeTo(-PRIMING_SECONDS, 1e-9);
      expect(first.audio!.endDTS).to.be.closeTo(
        96256 / AUDIO_TIMESCALE - PRIMING_SECONDS,
        1e-9,
      );

      // Final 1-frame audio segment (#8194 repro: tfdt = 288768, 400-sample tail):
      // raw range is [6.016, 6.024333], MSE buffers [5.973333, 5.981667].
      const tailSeg = audioMp4Fragment(288768, [400]);
      const tail = remuxAudioSegment(
        tailSeg,
        3,
        288768 / AUDIO_TIMESCALE,
        400 / AUDIO_TIMESCALE,
      );

      expect(tail.audio, 'tail audio track').to.exist;
      expect(tail.initSegment!.initPTS).to.equal(0);
      expect(tail.audio!.startPTS).to.be.closeTo(
        (288768 - PRIMING_SAMPLES) / AUDIO_TIMESCALE,
        1e-9,
      );
      expect(tail.audio!.endPTS).to.be.closeTo(
        (288768 + 400 - PRIMING_SAMPLES) / AUDIO_TIMESCALE,
        1e-9,
      );
    });

    it('shifts video PTS/DTS and firstKeyFramePTS for a leading media edit', function () {
      const VIDEO_TIMESCALE = 90000;
      const CTS_OFFSET = 6006;
      const initSegment = withEditList(
        MP4.initSegment([videoInitTrack()] as any),
        0,
        [{ segmentDuration: 0, mediaTime: CTS_OFFSET }],
      );
      remuxer.resetInitSegment(initSegment, undefined, 'avc1.42001e', null);

      const seg = mp4Fragment([
        sample(3003, 4, CTS_OFFSET, 1),
        sample(3003, 4, CTS_OFFSET, 0),
      ]);
      const result = remuxer.remux(
        audioTrack(),
        passthroughTrack(seg),
        metadataTrack(),
        userdataTrack(),
        0,
        true,
        true,
        PlaylistLevelType.MAIN,
        new ChunkMetadata(0, 0, 1, seg.byteLength, -1, false, 6006 / 90000),
      );

      expect(result.video, 'video track').to.exist;
      expect(result.initSegment!.initPTS).to.equal(0);
      expect(result.video!.startPTS).to.be.closeTo(0, 1e-9);
      expect(result.video!.endPTS).to.be.closeTo(6006 / VIDEO_TIMESCALE, 1e-9);
      expect(result.video!.startDTS).to.be.closeTo(
        -CTS_OFFSET / VIDEO_TIMESCALE,
        1e-9,
      );
      expect(result.video!.firstKeyFramePTS).to.be.closeTo(
        (3003 - CTS_OFFSET) / VIDEO_TIMESCALE,
        1e-9,
      );
    });

    it('does not flip syncOnAudio in a muxed stream when only audio has a priming edit list', function () {
      const initSegment = withEditList(
        MP4.initSegment([
          videoInitTrack(),
          audioInitTrack(AUDIO_TIMESCALE),
        ] as any),
        1,
        [{ segmentDuration: 0, mediaTime: PRIMING_SAMPLES }],
      );
      remuxer.resetInitSegment(initSegment, 'mp4a.40.2', 'avc1.42001e', null);

      const seg = muxedMp4Fragment(
        [sample(90000, 24, 0)],
        [16, 16],
        false,
        0,
        0,
        1024,
      );
      const result = remuxer.remux(
        audioTrack(),
        passthroughTrack(seg),
        metadataTrack(),
        userdataTrack(),
        0,
        true,
        true,
        PlaylistLevelType.MAIN,
        new ChunkMetadata(0, 0, 1, seg.byteLength, -1, false, 1),
      );

      expect(result.initSegment!.trackId).to.equal(1);
      expect(result.initSegment!.timescale).to.equal(90000);
      expect(result.video!.startPTS).to.equal(0);
      expect(result.video!.endPTS).to.equal(1);
    });
  });
});

function markVideoInitSegmentEncrypted(
  initSegment: Uint8Array<ArrayBuffer>,
): void {
  const stsd = findBox(initSegment, [
    'moov',
    'trak',
    'mdia',
    'minf',
    'stbl',
    'stsd',
  ])[0];
  const sampleEntry = findBox(stsd.subarray(8), ['avc1'])[0];
  const typeOffset = sampleEntry.byteOffset - initSegment.byteOffset - 4;
  initSegment.set([0x65, 0x6e, 0x63, 0x76], typeOffset); // 'encv'
}

function readUint32(buffer: Uint8Array, offset: number): number {
  return (
    ((buffer[offset] << 24) |
      (buffer[offset + 1] << 16) |
      (buffer[offset + 2] << 8) |
      buffer[offset + 3]) >>>
    0
  );
}

function withEditList(
  initSegment: Uint8Array<ArrayBuffer>,
  trackIndex: number,
  entries: Array<{ segmentDuration: number; mediaTime: number }>,
): Uint8Array<ArrayBuffer> {
  const elstBody = new Uint8Array(8 + entries.length * 12);
  writeUint32(elstBody, 4, entries.length);
  entries.forEach((entry, i) => {
    const off = 8 + i * 12;
    writeUint32(elstBody, off, entry.segmentDuration);
    writeUint32(elstBody, off + 4, entry.mediaTime >>> 0);
    elstBody[off + 9] = 1; // media_rate_integer = 1
  });
  const edts = MP4.box(
    0x65647473, // 'edts'
    MP4.box(0x656c7374, elstBody), // 'elst'
  );
  const moov = findBox(initSegment, ['moov'])[0];
  const trak = findBox(initSegment, ['moov', 'trak'])[trackIndex];
  const moovStart = moov.byteOffset - initSegment.byteOffset - 8;
  const trakStart = trak.byteOffset - initSegment.byteOffset - 8;
  const insertAt = trakStart + trak.byteLength + 8;

  const out = new Uint8Array(initSegment.byteLength + edts.byteLength);
  out.set(initSegment.subarray(0, insertAt), 0);
  out.set(edts, insertAt);
  out.set(initSegment.subarray(insertAt), insertAt + edts.byteLength);
  writeUint32(out, moovStart, moov.byteLength + 8 + edts.byteLength);
  writeUint32(out, trakStart, trak.byteLength + 8 + edts.byteLength);
  return out;
}

function audioMp4Fragment(
  baseDecodeTime: number,
  sampleDurations: number[],
): Uint8Array<ArrayBuffer> {
  const tfhd = new Uint8Array(8);
  tfhd.set([0x00, 0x02, 0x00, 0x00]); // version 0, default-base-is-moof
  writeUint32(tfhd, 4, 2); // track_ID
  const tfdt = new Uint8Array(8);
  writeUint32(tfdt, 4, baseDecodeTime);
  const trun = new Uint8Array(12 + sampleDurations.length * 8);
  trun.set([0x00, 0x00, 0x03, 0x01]); // data-offset + duration + size
  writeUint32(trun, 4, sampleDurations.length);
  sampleDurations.forEach((duration, i) => {
    writeUint32(trun, 12 + i * 8, duration);
    writeUint32(trun, 12 + i * 8 + 4, 16);
  });
  const moof = MP4.box(
    types.moof,
    MP4.box(types.mfhd, new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1])),
    MP4.box(
      types.traf,
      MP4.box(types.tfhd, tfhd),
      MP4.box(types.tfdt, tfdt),
      MP4.box(types.trun, trun),
    ),
  );
  const trunInMoof = findBox(moof, ['moof', 'traf', 'trun'])[0];
  writeUint32(
    moof,
    trunInMoof.byteOffset - moof.byteOffset + 8,
    moof.byteLength + 8,
  );
  return appendUint8Array(
    moof,
    MP4.mdat(new Uint8Array(sampleDurations.length * 16)),
  ) as Uint8Array<ArrayBuffer>;
}

function trunSampleDurations(data: Uint8Array): number[] {
  const trun = findBox(data, ['moof', 'traf', 'trun'])[0];
  const sampleCount = readUint32(trun, 4);
  const durations: number[] = [];
  // full box header (4) + sample_count (4) + data_offset (4);
  // entries are duration, size, flags, cts (16 bytes each)
  for (let i = 0; i < sampleCount; i++) {
    durations.push(readUint32(trun, 12 + i * 16));
  }
  return durations;
}

function videoInitTrack(): any {
  return {
    codec: 'avc1.42001e',
    dropped: 0,
    duration: 4,
    id: 1,
    inputTimeScale: 90000,
    len: 0,
    nbNalu: 0,
    pid: -1,
    pixelRatio: [1, 1],
    pps: [new Uint8Array([0x68, 0xce, 0x06, 0xe2])],
    samples: [],
    segmentCodec: 'avc',
    sequenceNumber: 0,
    sps: [new Uint8Array([0x67, 0x42, 0x00, 0x1e, 0xab, 0x40])],
    timescale: 90000,
    type: 'video',
    width: 16,
    height: 16,
  };
}

function audioInitTrack(timescale = 48000): any {
  return {
    codec: 'mp4a.40.2',
    segmentCodec: 'aac',
    channelCount: 2,
    samplerate: timescale,
    config: [0x11, 0x90],
    duration: 4,
    id: 2,
    timescale,
    type: 'audio',
  };
}

// moof with a video traf (track 1) and an audio traf (track 2) sharing one
// mdat: video run first, audio run after (ffmpeg muxed fMP4 layout)
function muxedMp4Fragment(
  videoSamples: TrackFragmentSample[],
  audioSampleSizes: number[],
  audioFirst = false,
  videoBaseDecodeTime = 0,
  audioBaseDecodeTime = 0,
  audioSampleDuration = 1024,
): Uint8Array<ArrayBuffer> {
  const videoBytes = videoSamples.reduce((total, s) => total + s.size, 0);
  const audioBytes = audioSampleSizes.reduce((total, s) => total + s, 0);
  const videoMoof = MP4.moof(0, videoBaseDecodeTime, {
    type: 'video',
    id: 1,
    samples: videoSamples,
  });

  const tfhd = new Uint8Array(8);
  tfhd.set([0x00, 0x02, 0x00, 0x00]); // version 0, default-base-is-moof
  writeUint32(tfhd, 4, 2); // track_ID
  const tfdt = new Uint8Array(8);
  writeUint32(tfdt, 4, audioBaseDecodeTime);
  const audioTrun = new Uint8Array(12 + audioSampleSizes.length * 8);
  audioTrun.set([0x00, 0x00, 0x03, 0x01]); // data-offset + duration + size
  writeUint32(audioTrun, 4, audioSampleSizes.length);
  audioSampleSizes.forEach((size, i) => {
    writeUint32(audioTrun, 12 + i * 8, audioSampleDuration);
    writeUint32(audioTrun, 12 + i * 8 + 4, size);
  });
  const audioTraf = MP4.box(
    types.traf,
    MP4.box(types.tfhd, tfhd),
    MP4.box(types.tfdt, tfdt),
    MP4.box(types.trun, audioTrun),
  );

  // Splice the audio traf into the moof, then patch the moof size and both
  // trun data offsets for the combined mdat layout
  const moof = new Uint8Array(videoMoof.byteLength + audioTraf.byteLength);
  moof.set(videoMoof, 0);
  moof.set(audioTraf, videoMoof.byteLength);
  writeUint32(moof, 0, moof.byteLength);
  const truns = findBox(moof, ['moof', 'traf', 'trun']);
  writeUint32(
    moof,
    truns[0].byteOffset - moof.byteOffset + 8,
    moof.byteLength + 8 + (audioFirst ? audioBytes : 0),
  );
  writeUint32(
    moof,
    truns[1].byteOffset - moof.byteOffset + 8,
    moof.byteLength + 8 + (audioFirst ? 0 : videoBytes),
  );
  // CMAF muxed content addresses samples from the moof; the video traf must
  // set default-base-is-moof so the remuxer can splice out the audio traf
  const videoTfhd = findBox(moof, ['moof', 'traf', 'tfhd'])[0];
  videoTfhd[1] = 0x02;

  return appendUint8Array(
    moof,
    MP4.mdat(new Uint8Array(videoBytes + audioBytes)),
  ) as Uint8Array<ArrayBuffer>;
}

// Appends a second (empty) video track fragment to the moof so the video
// track has more than one trun
function withSecondVideoTraf(
  fragment: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const tfhd = new Uint8Array(8);
  tfhd.set([0x00, 0x02, 0x00, 0x00]);
  writeUint32(tfhd, 4, 1); // video track_ID
  const trun = new Uint8Array(12);
  trun[2] = 0x01; // data-offset present
  const traf = MP4.box(
    types.traf,
    MP4.box(types.tfhd, tfhd),
    MP4.box(types.trun, trun),
  );
  const moofSize = findBox(fragment, ['moof'])[0].byteLength + 8;
  const result = new Uint8Array(fragment.byteLength + traf.byteLength);
  result.set(fragment.subarray(0, moofSize), 0);
  result.set(traf, moofSize);
  result.set(fragment.subarray(moofSize), moofSize + traf.byteLength);
  writeUint32(result, 0, moofSize + traf.byteLength);
  return result;
}

function mp4Fragment(samples: TrackFragmentSample[]): Uint8Array<ArrayBuffer> {
  const mdatPayload = new Uint8Array(
    samples.reduce((total, sample) => total + sample.size, 0),
  );
  return appendUint8Array(
    MP4.moof(0, 0, { type: 'video', id: 1, samples }),
    MP4.mdat(mdatPayload),
  );
}

function sample(
  duration: number,
  size: number,
  cts: number,
  isNonSync: 0 | 1 = 0,
): TrackFragmentSample {
  return {
    cts,
    duration,
    flags: {
      degradPrio: 0,
      dependsOn: isNonSync ? 1 : 2,
      hasRedundancy: 0,
      isDependedOn: 0,
      isLeading: 0,
      isNonSync,
      paddingValue: 0,
    },
    size,
  };
}

function passthroughTrack(samples: Uint8Array<ArrayBuffer>): PassthroughTrack {
  return {
    codec: 'avc1.42001e',
    dropped: 0,
    duration: 4,
    id: 1,
    inputTimeScale: 90000,
    pid: -1,
    sampleDuration: 3003,
    samples,
    sequenceNumber: 0,
    supplemental: undefined,
    timescale: 90000,
    type: 'video',
  };
}

function audioTrack(): DemuxedAudioTrack {
  return {
    dropped: 0,
    id: 2,
    inputTimeScale: 90000,
    pid: -1,
    samples: [],
    segmentCodec: 'aac',
    sequenceNumber: 0,
    type: 'audio',
  };
}

function metadataTrack(): DemuxedMetadataTrack {
  return {
    dropped: 0,
    id: 3,
    inputTimeScale: 90000,
    pid: -1,
    samples: [],
    sequenceNumber: 0,
    type: 'id3',
  };
}

function userdataTrack(): DemuxedUserdataTrack {
  return {
    dropped: 0,
    id: 4,
    inputTimeScale: 90000,
    pid: -1,
    samples: [],
    sequenceNumber: 0,
    type: 'text',
  };
}
