import { expect } from 'chai';
import AvcVideoParser from '../../../src/demux/video/avc-video-parser';
import HevcVideoParser from '../../../src/demux/video/hevc-video-parser';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import type { PES } from '../../../src/demux/tsdemuxer';
import type {
  DemuxedUserdataTrack,
  DemuxedVideoTrack,
} from '../../../src/types/demuxer';

const START_CODE = [0, 0, 0, 1];
const PAYLOAD = [0x9a, 0x77, 0x77, 0x77, 0x77, 0x77];

describe('NAL units skipped by the video parsers', function () {
  it('drops the whole AVC unit when it spans two PES packets', function () {
    const aud = [9, 0x10];
    const sei = [6, 1, 1, 0x32, 0x80];
    const slice = [0x41, 0x9a, 0x55, 0x55];
    // Unspecified nal_unit_type values (H.264 Table 7-1)
    [0, 24, 30, 31].forEach((type) => {
      expectSkipped(
        () => new AvcVideoParser(),
        'avc',
        [aud, sei],
        [type, ...PAYLOAD],
        [aud, sei, slice],
      );
    });
  });

  it('drops the whole HEVC unit when it spans two PES packets', function () {
    const aud = [35 << 1, 1, 0x50];
    const slice = [1 << 1, 1, 0xd0, 0x55, 0x55];
    // Suffix SEI and an unspecified nal_unit_type (H.265 Table 7-1)
    [40, 48].forEach((type) => {
      expectSkipped(
        () => new HevcVideoParser(),
        'hevc',
        [aud, slice],
        [type << 1, 1, ...PAYLOAD],
        [aud, slice],
      );
    });
  });
});

function expectSkipped(
  createParser: () => AvcVideoParser | HevcVideoParser,
  segmentCodec: 'avc' | 'hevc',
  before: number[][],
  skipped: number[],
  after: number[][],
) {
  const expected = before.concat(after);
  for (let split = 1; split < skipped.length; split++) {
    const track = videoTrack(segmentCodec);
    const parser = createParser();
    parse(parser, track, [
      ...annexB(before),
      ...START_CODE,
      ...skipped.slice(0, split),
    ]);
    parse(parser, track, [...skipped.slice(split), ...annexB(after)], true);
    const units = track.samples.reduce<number[][]>(
      (result, sample) =>
        result.concat(sample.units.map((unit) => Array.from(unit.data))),
      [],
    );
    expect(units, `type ${skipped[0]}, split at ${split}`).to.deep.equal(
      expected,
    );
  }
}

function annexB(units: number[][]): number[] {
  return units.reduce<number[]>(
    (result, unit) => result.concat(START_CODE, unit),
    [],
  );
}

function parse(
  parser: AvcVideoParser | HevcVideoParser,
  track: DemuxedVideoTrack,
  bytes: number[],
  endOfSegment: boolean = false,
) {
  const data = new Uint8Array(bytes);
  const textTrack: DemuxedUserdataTrack = {
    type: 'text',
    id: 2,
    pid: -1,
    inputTimeScale: 90000,
    sequenceNumber: 0,
    samples: [],
    dropped: 0,
  };
  const pes: PES = { data, pts: 0, dts: 0, len: data.length };
  const chunkMeta = new ChunkMetadata(0, 0, 0);
  parser.parsePES(track, textTrack, pes, endOfSegment, chunkMeta);
}

function videoTrack(segmentCodec: 'avc' | 'hevc'): DemuxedVideoTrack {
  return {
    type: 'video',
    id: 1,
    pid: 1,
    inputTimeScale: 90000,
    sequenceNumber: 0,
    samples: [],
    dropped: 0,
    segmentCodec,
    pixelRatio: [1, 1],
    width: 0,
    height: 0,
  };
}
