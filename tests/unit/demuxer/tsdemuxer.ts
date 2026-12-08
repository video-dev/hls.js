import { expect } from 'chai';
import EventEmitter from 'eventemitter3';
import { hlsDefaultConfig } from '../../../src/config';
import TSDemuxer from '../../../src/demux/tsdemuxer';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { logger } from '../../../src/utils/logger';
import type { HlsEventEmitter } from '../../../src/events';
import type { DemuxerResult } from '../../../src/types/demuxer';

const PMT_PID = 0x1000;
const VIDEO_PID = 0x100;
const AUD = [0, 0, 0, 1, 0x09, 0xf0];
const IDR = [0, 0, 0, 1, 0x65, 0x88, 0x84];
const NON_IDR = [0, 0, 0, 1, 0x41, 0x9a, 0x02];

describe('TSDemuxer', function () {
  let demuxer: TSDemuxer;

  beforeEach(function () {
    demuxer = new TSDemuxer(
      new EventEmitter() as HlsEventEmitter,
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

  it('copies avc parameter sets out of the PES payload', function () {
    const data = new Uint8Array(
      [
        ...packet(0, pat),
        ...packet(PMT_PID, pmt),
        ...packet(
          VIDEO_PID,
          pes(900000, [...AUD, ...au(SPS_NAL, PPS_NAL), ...IDR]),
        ),
      ].flat(),
    );
    const result = demuxer.demux(
      data,
      0,
      new ChunkMetadata(0, 0, 0),
      false,
      true,
    );
    const { videoTrack } = result;
    const sps = videoTrack.sps![0];
    const pps = videoTrack.pps![0];

    expect(Array.from(sps)).to.deep.equal(SPS_NAL);
    expect(Array.from(pps)).to.deep.equal(PPS_NAL);
    // The parameter sets own their bytes: without the copies these are
    // views into the PES payload buffer, whose backing store is larger
    // than the parameter set itself.
    expect(sps.buffer.byteLength).to.equal(sps.byteLength);
    expect(pps.buffer.byteLength).to.equal(pps.byteLength);
  });

  it('does not grow hevc parameter sets on a repeated keyframe', function () {
    // Four PES packets: each is parsed inline when the next one starts, so
    // the second keyframe is fully parsed by the end of the demux call.
    // Its VPS is a new object, which closes the push gate
    // (vps[0] === initVPS), so the first SPS/PPS entries are kept as-is.
    const keyframe = au(HEVC_VPS_NAL, HEVC_SPS_NAL, HEVC_PPS_NAL, HEVC_IDR_NAL);
    const delta = au(new Array(40).fill(0x26));
    const data = new Uint8Array(
      [
        ...packet(0, pat),
        ...packet(PMT_PID, pmtHevc),
        ...packet(VIDEO_PID, pes(900000, keyframe)),
        ...packet(VIDEO_PID, pes(990000, delta)),
        ...packet(VIDEO_PID, pes(1080000, keyframe)),
        ...packet(VIDEO_PID, pes(1170000, delta)),
      ].flat(),
    );
    demuxer.demux(data, 0, new ChunkMetadata(0, 0, 0), false, false);
    const videoTrack = (demuxer as any)._videoTrack;
    const vps = videoTrack.vps![0];
    const sps = videoTrack.sps![0];
    const pps = videoTrack.pps![0];

    expect(videoTrack.sps).to.have.lengthOf(1);
    expect(videoTrack.pps).to.have.lengthOf(1);
    expect(Array.from(vps)).to.deep.equal(HEVC_VPS_NAL);
    expect(Array.from(sps)).to.deep.equal(HEVC_SPS_NAL);
    expect(Array.from(pps)).to.deep.equal(HEVC_PPS_NAL);
    // Same ownership check as the AVC test.
    expect(vps.buffer.byteLength).to.equal(vps.byteLength);
    expect(sps.buffer.byteLength).to.equal(sps.byteLength);
    expect(pps.buffer.byteLength).to.equal(pps.byteLength);
  });

  it('replaces hevc parameter sets when a keyframe brings a new vps and sps', function () {
    // The second SPS differs at byte 5 (profile tier level constraints):
    // matchSPS compares the payload after the start code and readSPS does
    // not gate on that byte, so the change-detection path replaces the
    // parameter sets instead of skipping the push.
    const sps2 = [...HEVC_SPS_NAL];
    sps2[5] = 1;
    const delta = au(new Array(40).fill(0x26));
    const data = new Uint8Array(
      [
        ...packet(0, pat),
        ...packet(PMT_PID, pmtHevc),
        ...packet(
          VIDEO_PID,
          pes(
            900000,
            au(HEVC_VPS_NAL, HEVC_SPS_NAL, HEVC_PPS_NAL, HEVC_IDR_NAL),
          ),
        ),
        ...packet(VIDEO_PID, pes(990000, delta)),
        ...packet(
          VIDEO_PID,
          pes(1080000, au(HEVC_VPS_NAL, sps2, HEVC_PPS_NAL, HEVC_IDR_NAL)),
        ),
        ...packet(VIDEO_PID, pes(1170000, delta)),
      ].flat(),
    );
    demuxer.demux(data, 0, new ChunkMetadata(0, 0, 0), false, false);
    const videoTrack = (demuxer as any)._videoTrack;
    const sps = videoTrack.sps![0];
    const pps = videoTrack.pps![0];

    expect(videoTrack.sps).to.have.lengthOf(1);
    expect(videoTrack.pps).to.have.lengthOf(1);
    expect(Array.from(sps)).to.deep.equal(sps2);
    expect(Array.from(pps)).to.deep.equal(HEVC_PPS_NAL);
    expect(sps.buffer.byteLength).to.equal(sps.byteLength);
    expect(pps.buffer.byteLength).to.equal(pps.byteLength);
  });
});

// program 1 with its PMT on PID 0x1000
const pat = [
  0, 0x00, 0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0,
];

// one H.264 stream on PID 0x100
const pmt = [
  0, 0x02, 0xb0, 0x12, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, 0x1b, 0xe1, 0x00,
  0xf0, 0, 0, 0, 0, 0,
];

// HEVC variant: the stream_type byte is patched to 0x24
const pmtHevc = [...pmt];
pmtHevc[13] = 0x24;

// Annex-B access unit: 3-byte start code before every NAL.
function au(...nals: number[][]): number[] {
  return nals.flatMap((nal) => [0, 0, 1, ...nal]);
}

// SPS and PPS are real NAL units from a live stream; AUD and IDR above
// are synthetic placeholders.
const SPS_NAL = [
  103, 66, 192, 13, 217, 129, 65, 159, 151, 1, 16, 0, 0, 3, 0, 16, 0, 0, 3, 3,
  192, 241, 66, 166, 128,
];
const PPS_NAL = [104, 201, 96, 146, 200];

// Real NAL units from a live HEVC-in-TS stream; the IDR is a synthetic
// placeholder.
const HEVC_VPS_NAL = [
  64, 1, 12, 1, 255, 255, 2, 32, 0, 0, 3, 0, 176, 0, 0, 3, 0, 0, 3, 0, 123, 24,
  176, 36,
];
const HEVC_SPS_NAL = [
  66, 1, 1, 2, 32, 0, 0, 3, 0, 176, 0, 0, 3, 0, 0, 3, 0, 123, 160, 5, 2, 1, 105,
  54, 113, 139, 146, 68, 136, 83, 136, 136, 146, 207, 36, 166, 146, 114, 201,
  18, 73, 34, 220, 145, 170, 72, 252, 162, 35, 255, 0, 1, 0, 1, 106, 2, 2, 2, 1,
];
const HEVC_PPS_NAL = [68, 1, 192, 37, 47, 5, 50, 64];
const HEVC_IDR_NAL = [38, 1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

function segment(ptsList: number[]): Uint8Array {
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
