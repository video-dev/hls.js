import { expect } from 'chai';
import EventEmitter from 'eventemitter3';
import { hlsDefaultConfig } from '../../../src/config';
import { getFrameDuration } from '../../../src/demux/audio/adts';
import TSDemuxer from '../../../src/demux/tsdemuxer';
import { Events } from '../../../src/events';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { logger } from '../../../src/utils/logger';
import { appendUint8Array } from '../../../src/utils/mp4-tools';
import type { HlsEventEmitter } from '../../../src/events';
import type { DemuxerResult } from '../../../src/types/demuxer';

const PMT_PID = 0x1000;
const VIDEO_PID = 0x100;
const AUD = [0, 0, 0, 1, 0x09, 0xf0];
const IDR = [0, 0, 0, 1, 0x65, 0x88, 0x84];
const NON_IDR = [0, 0, 0, 1, 0x41, 0x9a, 0x02];

describe('TSDemuxer', function () {
  let observer: HlsEventEmitter;
  let demuxer: TSDemuxer;

  beforeEach(function () {
    observer = new EventEmitter() as HlsEventEmitter;
    demuxer = new TSDemuxer(
      observer,
      { ...hlsDefaultConfig },
      { mpeg: true, mp3: true, ac3: true },
      logger,
    );
    demuxer.resetInitSegment(
      undefined,
      '',
      '',
      10,
      null,
      new ChunkMetadata(0, 0, 0),
    );
  });

  it('drops a partly parsed video sample when contiguity is reset', function () {
    // a progressive load cancelled while the second frame is being parsed
    const { videoTrack } = demuxer.demux(
      segment([0, 3000, 6000]),
      0,
      new ChunkMetadata(0, 0, 0),
    );
    expect(videoTrack.samples.map((sample) => sample.pts)).to.deep.equal([0]);
    // the remuxer takes the parsed samples
    videoTrack.samples = [];

    demuxer.resetContiguity();
    const chunkMeta = new ChunkMetadata(0, 5, 0);
    demuxer.demux(segment([900000, 903000]), 50, chunkMeta);
    const result = demuxer.flush(50, chunkMeta) as DemuxerResult;

    expect(result.videoTrack.samples.map((sample) => sample.pts)).to.deep.equal(
      [900000, 903000],
    );
  });

  it('keeps an AAC frame that spans more than two PES', function () {
    const errors: unknown[] = [];
    observer.on(Events.ERROR, (event, data) => errors.push(data.reason));
    const demuxerPrivates = demuxer as any;
    const audioTrack = demuxerPrivates._audioTrack;
    const chunkMeta = new ChunkMetadata(0, 0, 0);
    // a 2000 byte frame followed by a 100 byte frame, repacked into 720 byte PES
    const first = adtsFrame(2000, 1);
    const second = adtsFrame(100, 2);
    const stream = appendUint8Array(first, second);
    [0, 720, 1440].forEach((start, i) => {
      demuxerPrivates.parseAACPES(
        audioTrack,
        {
          data: stream.subarray(start, start + 720),
          pts: i ? undefined : 90000,
          dts: undefined,
          len: 0,
        },
        chunkMeta,
      );
    });

    expect(errors).to.deep.equal([]);
    expect(audioTrack.samples.map((sample) => sample.pts)).to.deep.equal([
      90000,
      90000 + getFrameDuration(48000),
    ]);
    expect(Array.from(audioTrack.samples[0].unit)).to.deep.equal(
      Array.from(first.subarray(7)),
    );
    expect(Array.from(audioTrack.samples[1].unit)).to.deep.equal(
      Array.from(second.subarray(7)),
    );
  });
});

// one AAC-LC 48 kHz stereo ADTS frame (7 byte header, no CRC)
function adtsFrame(frameLength: number, fill: number): Uint8Array {
  const frame = new Uint8Array(frameLength).fill(fill);
  frame.set([
    0xff,
    0xf1,
    0x4c,
    0x80 | ((frameLength >> 11) & 0x03),
    (frameLength >> 3) & 0xff,
    ((frameLength & 0x07) << 5) | 0x1f,
    0xfc,
  ]);
  return frame;
}

function segment(ptsList: number[]): Uint8Array {
  // program 1 with its PMT on PID 0x1000
  const pat = [
    0, 0x00, 0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0,
  ];
  // one H.264 stream on PID 0x100
  const pmt = [
    0, 0x02, 0xb0, 0x12, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, 0x1b, 0xe1,
    0x00, 0xf0, 0, 0, 0, 0, 0,
  ];
  const packets = [packet(0, pat), packet(PMT_PID, pmt)];
  ptsList.forEach((pts, i) => {
    packets.push(packet(VIDEO_PID, pes(pts, [...AUD, ...(i ? NON_IDR : IDR)])));
  });
  return new Uint8Array(packets.flat());
}

// one TS packet, padded with adaptation field stuffing
function packet(pid: number, payload: number[]): number[] {
  const stuffing = 184 - payload.length;
  return [
    0x47,
    0x40 | (pid >> 8),
    pid & 0xff,
    0x30,
    stuffing - 1,
    ...(stuffing > 1 ? [0, ...new Array(stuffing - 2).fill(0xff)] : []),
    ...payload,
  ];
}

function pes(pts: number, data: number[]): number[] {
  // video PES header with a PTS only
  const header = [0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5];
  const ptsBytes = [
    0x21 | ((pts >> 29) & 0x0e),
    (pts >> 22) & 0xff,
    ((pts >> 14) & 0xfe) | 1,
    (pts >> 7) & 0xff,
    ((pts << 1) & 0xfe) | 1,
  ];
  return [...header, ...ptsBytes, ...data];
}
