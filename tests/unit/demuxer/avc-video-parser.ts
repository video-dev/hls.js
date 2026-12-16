import { expect } from 'chai';
import AvcVideoParser from '../../../src/demux/video/avc-video-parser';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import type { PES } from '../../../src/demux/tsdemuxer';
import type {
  DemuxedUserdataTrack,
  DemuxedVideoTrack,
} from '../../../src/types/demuxer';

// PPS NAL units: header byte, then pic_parameter_set_id as ue(v)
const PPS_0 = [0x68, 0xce, 0x3c, 0x80]; // pic_parameter_set_id 0
const PPS_1 = [0x68, 0x5c, 0x3c, 0x80]; // pic_parameter_set_id 1
const PPS_0_UPDATED = [0x68, 0xce, 0x38, 0x80]; // pic_parameter_set_id 0

describe('AvcVideoParser', function () {
  it('keeps one PPS per pic_parameter_set_id', function () {
    const parser = new AvcVideoParser();
    const track = videoTrack();
    const data = [PPS_0, PPS_1, PPS_0_UPDATED].flatMap((nal) => [
      0,
      0,
      0,
      1,
      ...nal,
    ]);
    const pes: PES = {
      data: new Uint8Array(data),
      len: data.length,
      pts: 0,
      dts: 0,
    };
    const textTrack: DemuxedUserdataTrack = {
      type: 'text',
      id: 3,
      pid: -1,
      inputTimeScale: 90000,
      sequenceNumber: 0,
      samples: [],
      dropped: 0,
    };

    parser.parsePES(track, textTrack, pes, true, new ChunkMetadata(0, 0, 0));

    expect(track.pps?.map((pps) => Array.from(pps))).to.deep.equal([
      PPS_1,
      PPS_0_UPDATED,
    ]);
  });

  it('reads pic_parameter_set_id from a PPS', function () {
    const parser = new AvcVideoParser();
    expect(parser.readPPSId(new Uint8Array(PPS_0))).to.equal(0);
    expect(parser.readPPSId(new Uint8Array(PPS_1))).to.equal(1);
  });
});

function videoTrack(): DemuxedVideoTrack {
  return {
    type: 'video',
    id: 1,
    pid: 0x100,
    inputTimeScale: 90000,
    sequenceNumber: 0,
    samples: [],
    dropped: 0,
    segmentCodec: 'avc',
    pixelRatio: [1, 1],
    width: 0,
    height: 0,
  };
}
