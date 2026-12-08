import { expect } from 'chai';
import TSDemuxer from '../../../src/demux/tsdemuxer';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import type { HlsConfig } from '../../../src/config';
import type { PesScratch } from '../../../src/demux/tsdemuxer';
import type { DemuxerResult, VideoSample } from '../../../src/types/demuxer';

// Real NAL units / ADTS frame extracted from a live MPEG-TS stream, so the
// parsers get valid SPS/PPS/VPS payloads instead of hand-crafted ones.
export const SPS: number[] = [
  103, 66, 192, 13, 217, 129, 65, 159, 151, 1, 16, 0, 0, 3, 0, 16, 0, 0, 3, 3,
  192, 241, 66, 166, 128,
];
export const PPS: number[] = [104, 201, 96, 146, 200];
export const IDR: number[] = [
  101, 136, 132, 11, 241, 24, 160, 0, 37, 247, 31, 31, 125, 247, 223, 125, 247,
  223, 125, 247, 223, 125, 247, 223, 125, 247, 212, 93, 117, 215, 93, 117, 215,
  93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117,
  215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93,
  117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117,
  215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93,
  117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117,
  215, 93, 117, 215, 93, 117, 215, 93, 71, 1, 2, 53, 64, 0, 255, 255, 255, 255,
  255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
  255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
  255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
  255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 117,
  215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93,
  117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117,
  215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93, 117, 215, 93,
  117, 215, 52, 68, 168, 168, 203, 58, 58, 50, 200, 136, 140, 179, 163, 163, 44,
  136, 136, 203, 58, 58, 50, 200, 136, 140, 179, 163, 163, 44, 136, 136, 203,
  58, 58, 50, 200, 136, 140, 179, 163, 163, 44, 136, 136, 203, 58, 58, 50, 200,
  136, 140, 179, 163, 163, 44, 136, 136, 203, 58, 58, 50, 200, 136, 140, 179,
  163, 168, 71, 65, 1, 48, 1, 128,
];
export const SEI_NAL: number[] = [
  6, 5, 255, 255, 203, 220, 69, 233, 189, 230, 217, 72, 183, 150, 44, 216, 32,
  217, 35, 238, 239, 120, 50, 54, 52, 32, 45, 32, 99, 111, 114, 101, 32, 49, 52,
  54, 32, 114, 50, 53, 51, 56, 32, 49, 50, 49, 51, 57, 54, 99, 32, 45, 32, 72,
  46, 50, 54, 52, 47, 77, 80, 69, 71, 45, 52, 32, 65, 86, 67, 32, 99, 111, 100,
  101, 99, 32, 45, 32, 67, 111, 112, 121, 108, 101, 102, 116, 32, 50, 48, 48,
  51, 45, 50, 48, 49, 53, 32, 45, 32, 104, 116, 116, 112, 58, 47, 47, 119, 119,
  119, 46, 71, 1, 2, 17, 118, 105, 100, 101, 111, 108, 97, 110, 46, 111, 114,
  103, 47, 120, 50, 54, 52, 46, 104, 116, 109, 108, 32, 45, 32, 111, 112, 116,
  105, 111, 110, 115, 58, 32, 99, 97, 98, 97, 99, 61, 48, 32, 114, 101, 102, 61,
  53, 32, 100, 101, 98, 108, 111, 99, 107, 61, 49, 58, 48, 58, 48, 32, 97, 110,
  97, 108, 121, 115, 101, 61, 48, 120, 49, 58, 48, 120, 49, 49, 49, 32, 109,
  101, 61, 117, 109, 104, 32, 115, 117, 98, 109, 101, 61, 56, 32, 112, 115, 121,
  61, 49, 32, 112, 115, 121, 95, 114, 100, 61, 49, 46, 48, 48, 58, 48, 46, 48,
  48, 32, 109, 105, 120, 101, 100, 95, 114, 101, 102, 61, 49, 32, 109, 101, 95,
  114, 97, 110, 103, 101, 61, 56, 32, 99, 104, 114, 111, 109, 97, 95, 109, 101,
  61, 49, 32, 116, 114, 101, 108, 108, 105, 115, 61, 49, 32, 56, 120, 56, 100,
  99, 116, 61, 48, 32, 99, 113, 109, 61, 48, 32, 100, 101, 97, 100, 122, 111,
  71, 1, 2, 18, 110, 101, 61, 50, 49, 44, 49, 49, 32, 102, 97, 115, 116, 95,
  112, 115, 107, 105, 112, 61, 49, 32, 99, 104, 114, 111, 109, 97, 95, 113, 112,
  95, 111, 102, 102, 115, 101, 116, 61, 45, 50, 32, 116, 104, 114, 101, 97, 100,
  115, 61, 52, 32, 108, 111, 111, 107, 97, 104, 101, 97, 100, 95, 116, 104, 114,
  101, 97, 100, 115, 61, 49, 32, 115, 108, 105, 99, 101, 100, 95, 116, 104, 114,
  101, 97, 100, 115, 61, 48, 32, 110, 114, 61, 48, 32, 100, 101, 99, 105, 109,
  97, 116, 101, 61, 49, 32, 105, 110, 116, 101, 114, 108, 97, 99, 101, 100, 61,
  48, 32, 98, 108, 117, 114, 97, 121, 95, 99, 111, 109, 112, 97, 116, 61, 48,
  32, 99, 111, 110, 115, 116, 114, 97, 105, 110, 101, 100, 95, 105, 110, 116,
  114, 97, 61, 48, 32, 98, 102, 114, 97, 109, 101, 115, 61, 48, 32, 119, 101,
  105, 103, 104, 116, 112, 61, 48, 32, 107, 101, 121, 105, 110, 116, 61, 51, 48,
  48, 71, 1, 2, 19, 32, 107, 101, 121, 105, 110, 116, 95, 109, 105, 110, 61, 51,
  48, 32, 115, 99, 101, 110, 101, 99, 117, 116, 61, 52, 48, 32, 105, 110, 116,
  114, 97, 95, 114, 101, 102, 114, 101, 115, 104, 61, 48, 32, 114, 99, 95, 108,
  111, 111, 107, 97, 104, 101, 97, 100, 61, 53, 48, 32, 114, 99, 61, 50, 112,
  97, 115, 115, 32, 109, 98, 116, 114, 101, 101, 61, 49, 32, 98, 105, 116, 114,
  97, 116, 101, 61, 49, 56, 48, 32, 114, 97, 116, 101, 116, 111, 108, 61, 49,
  46, 48, 32, 113, 99, 111, 109, 112, 61, 48, 46, 54, 48, 32, 113, 112, 109,
  105, 110, 61, 48, 32, 113, 112, 109, 97, 120, 61, 54, 57, 32, 113, 112, 115,
  116, 101, 112, 61, 52, 32, 99, 112, 108, 120, 98, 108, 117, 114, 61, 50, 48,
  46, 48, 32, 113, 98, 108, 117, 114, 61, 48, 46, 53, 32, 118, 98, 118, 95, 109,
  97, 120, 114, 97, 116, 101, 61, 54, 48, 48, 32, 118, 98, 118, 95, 98, 117, 71,
  1, 2, 20, 102, 115, 105, 122, 101, 61, 55, 50, 48, 32, 110, 97, 108, 95, 104,
  114, 100, 61, 110, 111, 110, 101, 32, 102, 105, 108, 108, 101, 114, 61, 48,
  32, 105, 112, 95, 114, 97, 116, 105, 111, 61, 49, 46, 52, 48, 32, 97, 113, 61,
  49, 58, 49, 46, 48, 48, 0, 128,
];
export const ADTS_FRAME: number[] = [
  255, 241, 92, 128, 47, 95, 252, 33, 27, 83, 201, 208, 50, 28, 0, 0, 91, 108,
  45, 180, 136, 0, 68, 64, 95, 253, 152, 254, 1, 214, 50, 39, 214, 117, 113, 56,
  184, 87, 208, 152, 78, 78, 128, 145, 64, 112, 1, 109, 176, 181, 210, 16, 17,
  17, 17, 126, 29, 75, 230, 248, 253, 244, 12, 215, 217, 191, 80, 43, 161, 0, 0,
  0, 0, 224, 192, 6, 1, 191, 252, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 71, 1, 1,
  17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3,
  120, 112, 0, 0, 71, 1, 1, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0,
];
export const HEVC_VPS: number[] = [
  64, 1, 12, 1, 255, 255, 2, 32, 0, 0, 3, 0, 176, 0, 0, 3, 0, 0, 3, 0, 123, 24,
  176, 36,
];
export const HEVC_SPS: number[] = [
  66, 1, 1, 2, 32, 0, 0, 3, 0, 176, 0, 0, 3, 0, 0, 3, 0, 123, 160, 5, 2, 1, 105,
  54, 113, 139, 146, 68, 136, 83, 136, 136, 146, 207, 36, 166, 146, 114, 201,
  18, 73, 34, 220, 145, 170, 72, 252, 162, 35, 255, 0, 1, 0, 1, 106, 2, 2, 2, 1,
];
export const HEVC_PPS: number[] = [68, 1, 192, 37, 47, 5, 50, 64];
export const HEVC_IDR: number[] = [
  38, 1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
];

const PAT_PID = 0;
const PMT_PID = 4096;
const VIDEO_PID = 256;
const AUDIO_PID = 257;
const ID3_PID = 258;
const KLV_PID = 259;
const PES_VIDEO_SID = 0xe0;
const PES_AUDIO_SID = 0xc0;
const PES_ID3_SID = 0xbd;
const SAMPLE_PTS = 900000; // 10s @ 90kHz

// ---------------------------------------------------------------------------
// TS packet synthesis
// ---------------------------------------------------------------------------

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i++) {
    const a = arrays[i];
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function num(...bytes: number[]): Uint8Array {
  return new Uint8Array(bytes);
}

/**
 * One 188-byte TS packet. When `afFill` > 0 the stuffing goes into an
 * adaptation field (AFC=3), the way real muxers pad a partial PES packet —
 * payload-area stuffing would pollute the reassembled PES payload.
 */
function tsPacket(
  pid: number,
  pusi: boolean,
  payload: Uint8Array,
  cc: number,
  afFill = 0,
): Uint8Array {
  const pkt = new Uint8Array(188).fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  const afc = afFill > 0 ? 3 : 1;
  pkt[3] = (afc << 4) | (cc & 0x0f);
  let offset = 4;
  if (afFill > 0) {
    pkt[4] = afFill - 1; // adaptation_field_length counts bytes after itself
    offset = 5 + afFill - 1;
  }
  pkt.set(payload.subarray(0, Math.min(payload.length, 184)), offset);
  return pkt;
}

/** PSI section (tableId + length + payload + CRC32) as a single TS packet. */
function psiPacket(
  pid: number,
  tableId: number,
  sectionPayload: Uint8Array,
  cc: number,
): Uint8Array {
  const sectionLength = sectionPayload.length + 4; // + CRC
  const body = new Uint8Array(3 + sectionLength);
  body[0] = tableId;
  body[1] = 0x80 | ((sectionLength >> 8) & 0x0f);
  body[2] = sectionLength & 0xff;
  body.set(sectionPayload, 3);
  const crc = crc32(body.subarray(0, 3 + sectionPayload.length));
  body[3 + sectionPayload.length] = (crc >>> 24) & 0xff;
  body[4 + sectionPayload.length] = (crc >>> 16) & 0xff;
  body[5 + sectionPayload.length] = (crc >>> 8) & 0xff;
  body[6 + sectionPayload.length] = crc & 0xff;
  const payload = new Uint8Array(1 + body.length);
  payload[0] = 0; // pointer_field
  payload.set(body, 1);
  return tsPacket(pid, true, payload, cc);
}

function pat(cc = 0): Uint8Array {
  const p = num(
    0x00,
    0x01, // transport_stream_id
    0xc1, // version + current_next_indicator
    0x00,
    0x00, // section_number / last_section_number
    0x00,
    0x01, // program_number 1
    0xe0 | ((PMT_PID >> 8) & 0x1f),
    PMT_PID & 0xff,
  );
  return psiPacket(PAT_PID, 0x00, p, cc);
}

function pmt(cc = 0, videoType = 0x1b): Uint8Array {
  const p = num(
    0x00,
    0x01, // program_number 1
    0xc1, // version + current_next_indicator
    0x00,
    0x00, // section_number / last_section_number
    0xe1,
    0x00, // PCR PID = 256
    0xf0,
    0x00, // program_info_length
    videoType,
    0xe1,
    VIDEO_PID & 0xff, // elementary stream: video PID 256
    0xf0,
    0x00, // ES_info_length
    0x0f,
    0xe1,
    AUDIO_PID & 0xff, // elementary stream: AAC PID 257
    0xf0,
    0x00,
  );
  return psiPacket(PMT_PID, 0x02, p, cc);
}

function pmtWithId3(cc = 0): Uint8Array {
  const p = num(
    0x00,
    0x01, // program_number 1
    0xc1,
    0x00,
    0x00, // section_number / last_section_number
    0xe1,
    0x00, // PCR PID = 256
    0xf0,
    0x00, // program_info_length
    0x0f,
    0xe1,
    VIDEO_PID & 0xff, // elementary stream: video PID 256
    0xf0,
    0x00,
    0x15, // packetized metadata (ID3)
    0xe1,
    ID3_PID & 0xff,
    0xf0,
    0x00,
    0x0f,
    0xe1,
    AUDIO_PID & 0xff, // elementary stream: AAC PID 257
    0xf0,
    0x00,
  );
  return psiPacket(PMT_PID, 0x02, p, cc);
}

function pmtWithKlv(cc = 0): Uint8Array {
  const p = num(
    0x00,
    0x01, // program_number 1
    0xc1,
    0x00,
    0x00, // section_number / last_section_number
    0xe1,
    0x00, // PCR PID = 256
    0xf0,
    0x00, // program_info_length
    0x0f,
    0xe1,
    VIDEO_PID & 0xff, // elementary stream: video PID 256
    0xf0,
    0x00,
    0x06, // stream_type 6 + descriptors: MISB KLV descriptor
    0xe1,
    KLV_PID & 0xff,
    0xf0,
    0x03, // ES_info_length
    0x05,
    0x01,
    0x00, // descriptor tag 0x05, length 1 (the PMT loop skips <=2-byte info)
    0x0f,
    0xe1,
    AUDIO_PID & 0xff, // elementary stream: AAC PID 257
    0xf0,
    0x00,
  );
  return psiPacket(PMT_PID, 0x02, p, cc);
}

function klvPayload(fill: number): Uint8Array {
  // 16-byte key + short-form BER length + 4-byte value
  return concat(
    new Uint8Array(16).fill(0x06),
    num(4),
    new Uint8Array(4).fill(fill),
  );
}

function ptsBytes(pts: number, withDts: boolean): Uint8Array {
  const p = new Uint8Array(5);
  p[0] = (withDts ? 0x30 : 0x20) | (((pts >> 30) & 0x07) << 1) | 1;
  p[1] = (pts >> 22) & 0xff;
  p[2] = (((pts >> 15) & 0x7f) << 1) | 1;
  p[3] = (pts >> 7) & 0xff;
  p[4] = ((pts & 0x7f) << 1) | 1;
  return p;
}

/**
 * PES packetized into TS packets. `payload` may be split across several
 * 184-byte slots; continuity counters advance per emitted packet.
 */
function pesPackets(
  pid: number,
  streamId: number,
  pts: number,
  payload: Uint8Array,
  ccStart: number,
): Uint8Array[] {
  const headerLen = 14; // 6-byte PES prefix + 3 flags bytes + 5-byte PTS
  const header = new Uint8Array(headerLen);
  header[0] = 0;
  header[1] = 0;
  header[2] = 1;
  header[3] = streamId;
  const pesLen =
    streamId === PES_VIDEO_SID ? 0 : payload.length + headerLen - 6;
  header[4] = (pesLen >> 8) & 0xff;
  header[5] = pesLen & 0xff;
  header[6] = 0x80; // data_alignment_indicator
  header[7] = 0x80;
  header[8] = 5;
  header.set(ptsBytes(pts, false), 9);
  const all = concat(header, payload);
  const packets: Uint8Array[] = [];
  let offset = 0;
  let cc = ccStart;
  let first = true;
  while (offset < all.length) {
    const chunk = all.subarray(offset, Math.min(offset + 184, all.length));
    const afFill = chunk.length < 184 ? 184 - chunk.length : 0;
    packets.push(tsPacket(pid, first, chunk, cc, afFill));
    first = false;
    cc = (cc + 1) & 0x0f;
    offset += 184;
  }
  return packets;
}

/** Annex-B access unit: start code before every NAL. */
function avcAU(...nals: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < nals.length; i++) {
    parts.push(num(0, 0, 1), nals[i]);
  }
  return concat(...parts);
}

function fakeSlice(fill: number, length: number): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

// ---------------------------------------------------------------------------
// Demuxer harness
// ---------------------------------------------------------------------------

function makeDemuxer(
  usePool = true,
  configOverrides: Partial<HlsConfig> = {},
): TSDemuxer {
  const observer = {
    trigger() {},
    on() {},
    off() {},
    emit() {},
  };
  const config = {
    handleMpegTsVideoIntegrityErrors: 'ignore',
    ...configOverrides,
  } as unknown as HlsConfig;
  const typeSupported = { mpeg: false, mp3: false, ac3: false };
  const logger = {
    log() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    trace() {},
  };
  const demuxer = new TSDemuxer(
    observer as any,
    config,
    typeSupported,
    logger as any,
  );
  // The transmuxer calls this before the first demux pass; the demuxer
  // only creates its tracks here.
  demuxer.resetInitSegment(
    undefined,
    'mp4a.40.2',
    'avc1.42c01f',
    0,
    null,
    new ChunkMetadata(0, 0, 0, 0, -1, false),
  );
  if (!usePool) {
    // Baseline: never recycle, allocate a fresh buffer per PES.
    (demuxer as any).openPesScratch = function (scratch: PesScratch) {
      scratch.reusable = false;
    };
  }
  return demuxer;
}

function demuxAndFlush(
  demuxer: TSDemuxer,
  chunks: Uint8Array[],
): DemuxerResult {
  chunks.forEach((chunk, i) => {
    const meta = new ChunkMetadata(0, i, i, chunk.length, -1, false);
    demuxer.demux(chunk, i * 10, meta, false, false);
  });
  return demuxer.flush(
    chunks.length * 10,
    new ChunkMetadata(0, chunks.length, chunks.length, 0, -1, false),
  ) as DemuxerResult;
}

function demuxDirect(demuxer: TSDemuxer, chunk: Uint8Array): DemuxerResult {
  // The VOD path: the transmuxer calls demux with flush=true and there is no
  // separate flush() call. The pending sample then meets the recycle inside
  // extractRemainingSamples in the SAME call.
  const meta = new ChunkMetadata(0, 0, 0, chunk.length, -1, false);
  return demuxer.demux(chunk, 0, meta, false, true);
}

function videoTrack(demuxer: any): any {
  return demuxer._videoTrack;
}

function snapshot(result: DemuxerResult): any {
  const vt = result.videoTrack;
  const at = result.audioTrack;
  const tt = result.textTrack;
  return {
    video: (vt.samples as VideoSample[]).map((s) => ({
      pts: s.pts,
      dts: s.dts,
      key: s.key,
      units: s.units.map((u) => ({ type: u.type, data: Array.from(u.data) })),
    })),
    audio: at.samples.map((s) => ({
      pts: s.pts,
      data: Array.from(s.unit),
    })),
    text: tt.samples.map((s: any) => ({
      pts: s.pts,
      payloadType: s.payloadType,
      bytes: Array.from(s.bytes ?? []),
      userDataBytes: Array.from(s.userDataBytes ?? []),
    })),
    sps: Array.from(vt.sps?.[0] ?? []),
    pps: Array.from(vt.pps?.[0] ?? []),
    vps: Array.from(vt.vps?.[0] ?? []),
  };
}

function poolArrayBuffers(demuxer: any): ArrayBufferLike[] {
  const buffers: ArrayBufferLike[] = [];
  const keys = ['videoPesScratch', 'audioPesScratch', 'id3PesScratch'];
  for (let k = 0; k < keys.length; k++) {
    const scratch = demuxer[keys[k]] as PesScratch;
    for (let i = 0; i < scratch.free.length; i++) {
      buffers.push(scratch.free[i].buffer);
    }
    for (let i = 0; i < scratch.busy.length; i++) {
      buffers.push(scratch.busy[i].buffer);
    }
  }
  return buffers;
}

function expectNotAliasingPool(buf: Uint8Array, demuxer: any, what: string) {
  expect(
    poolArrayBuffers(demuxer).includes(buf.buffer),
    `${what} aliases a pooled PES buffer`,
  ).to.be.false;
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

/** PAT + PMT + one AVC key access unit (with SEI) + one AAC frame. */
function scenarioSingle(): Uint8Array {
  const video = pesPackets(
    256,
    PES_VIDEO_SID,
    SAMPLE_PTS,
    avcAU(
      new Uint8Array(SPS),
      new Uint8Array(PPS),
      new Uint8Array(SEI_NAL),
      new Uint8Array(IDR),
    ),
    0,
  );
  const audio = pesPackets(
    257,
    PES_AUDIO_SID,
    SAMPLE_PTS,
    new Uint8Array(ADTS_FRAME),
    0,
  );
  return concat(pat(0), pmt(0), ...video, ...audio);
}

/** Video PES large enough to span three TS packets, plus two AAC frames. */
function scenarioMulti(): Uint8Array {
  const au = avcAU(
    new Uint8Array(SPS),
    new Uint8Array(PPS),
    new Uint8Array(IDR),
    fakeSlice(0x41, 128),
    fakeSlice(0x41, 128),
    fakeSlice(0x41, 128),
  );
  const video = pesPackets(256, PES_VIDEO_SID, SAMPLE_PTS, au, 0);
  const audio1 = pesPackets(
    257,
    PES_AUDIO_SID,
    SAMPLE_PTS,
    new Uint8Array(ADTS_FRAME),
    0,
  );
  const audio2 = pesPackets(
    257,
    PES_AUDIO_SID,
    SAMPLE_PTS + 90000,
    new Uint8Array(ADTS_FRAME),
    1,
  );
  return concat(pat(0), pmt(0), ...video, ...audio1, ...audio2);
}

/**
 * LL-HLS-like part boundaries: a keyframe in the first chunk, non-key frames
 * in the second, audio in the third. The first chunk's pending sample must
 * survive into the second pass while its buffers get recycled.
 */
function scenarioParts(): Uint8Array[] {
  const chunk1 = concat(
    pat(0),
    pmt(0),
    ...pesPackets(
      256,
      PES_VIDEO_SID,
      SAMPLE_PTS,
      avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
      0,
    ),
  );
  const chunk2 = concat(
    ...pesPackets(
      256,
      PES_VIDEO_SID,
      SAMPLE_PTS + 90000,
      avcAU(fakeSlice(0x41, 64)),
      0,
    ),
  );
  const chunk3 = concat(
    ...pesPackets(
      257,
      PES_AUDIO_SID,
      SAMPLE_PTS,
      new Uint8Array(ADTS_FRAME),
      0,
    ),
  );
  return [chunk1, chunk2, chunk3];
}

/** One ADTS frame split across two PES packets (AAC overflow path). */
function scenarioOverflow(): Uint8Array[] {
  const split = 100;
  const chunk1 = concat(
    pat(0),
    pmt(0),
    ...pesPackets(
      257,
      PES_AUDIO_SID,
      SAMPLE_PTS,
      new Uint8Array(ADTS_FRAME.slice(0, split)),
      0,
    ),
  );
  const chunk2 = concat(
    ...pesPackets(
      257,
      PES_AUDIO_SID,
      SAMPLE_PTS,
      new Uint8Array(ADTS_FRAME.slice(split)),
      0,
    ),
    ...pesPackets(
      257,
      PES_AUDIO_SID,
      SAMPLE_PTS + 90000,
      new Uint8Array(ADTS_FRAME),
      1,
    ),
  );
  return [chunk1, chunk2];
}

/** HEVC: VPS + SPS + PPS + IDR through the HEVC parser path. */
function scenarioHevc(): Uint8Array {
  const video = pesPackets(
    256,
    PES_VIDEO_SID,
    SAMPLE_PTS,
    avcAU(
      new Uint8Array(HEVC_VPS),
      new Uint8Array(HEVC_SPS),
      new Uint8Array(HEVC_PPS),
      new Uint8Array(HEVC_IDR),
    ),
    0,
  );
  return concat(pat(0), pmt(0, 0x24), ...video);
}

/**
 * NAL units split across PES packets, exercising the cross-PES fix-ups in
 * BaseVideoParser.parseNALu (upstream #7955): an IDR continued into the next
 * PES (append), and a start code whose zero run began in the previous PES
 * (subarray trim on the previous unit). The leading AUD sets audFound so the
 * sample stays pending with `track.samples` empty — the flush then recycles
 * the buffers, so the detach of the pending units is load-bearing.
 */
function scenarioSplitNal(): Uint8Array[] {
  const idrPartial = new Uint8Array(IDR.slice(0, 168));
  const idrRest = new Uint8Array(IDR.slice(168));
  const slice1 = concat(fakeSlice(0x41, 64), num(0, 0)); // ends with a start
  // code's zero run
  // Sizes are engineered so the flush is forced to recycle the very buffer
  // slice1 aliases AND overwrite its aliased region: the free pool holds
  // AUD=2 / PES1=168 / PES2=219 payload bytes, and PES3 needs exactly 219,
  // so best-fit can only take PES2's buffer; slice1's view sits at offset
  // 153..219 of that buffer, fully inside the 219 bytes PES3 writes.
  const chunk1 = concat(
    pat(0),
    pmt(0),
    ...pesPackets(256, PES_VIDEO_SID, SAMPLE_PTS, avcAU(num(9, 240)), 0),
    ...pesPackets(256, PES_VIDEO_SID, SAMPLE_PTS + 90000, avcAU(idrPartial), 1),
    ...pesPackets(
      256,
      PES_VIDEO_SID,
      SAMPLE_PTS + 180000,
      concat(idrRest, num(0, 0, 1), slice1),
      3,
    ),
    ...pesPackets(
      256,
      PES_VIDEO_SID,
      SAMPLE_PTS + 270000,
      concat(num(1), fakeSlice(0x42, 107), num(0, 0, 1), fakeSlice(0x43, 108)),
      5,
    ),
  );
  return [chunk1];
}
/** Deterministic PRNG so fuzz iterations are reproducible. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function mutate(data: Uint8Array, seed: number): Uint8Array {
  const rand = lcg(seed);
  const out = data.slice();
  const flips = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < flips; i++) {
    const pos = Math.floor(rand() * out.length);
    out[pos] = out[pos] ^ (1 + Math.floor(rand() * 255));
  }
  if (seed % 2 === 0) {
    // Truncate at a random packet offset; both sides see identical input.
    const packets = Math.max(1, Math.floor(rand() * (out.length / 188)));
    const remainder = Math.floor(rand() * 188);
    return out.subarray(0, Math.min(out.length, packets * 188 + remainder));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TSDemuxer PES scratch pool', function () {
  describe('differential: pooled vs allocate-always baseline', function () {
    interface Scenario {
      name: string;
      build: () => Uint8Array[];
      videoSamples: number;
      audioSamples: number;
    }
    const scenarios: Scenario[] = [
      {
        name: 'single PES pair',
        build: () => [scenarioSingle()],
        videoSamples: 1,
        audioSamples: 1,
      },
      {
        name: 'multi-packet video PES',
        build: () => [scenarioMulti()],
        videoSamples: 1,
        audioSamples: 2,
      },
      {
        name: 'LL-HLS parts with pending video sample',
        build: scenarioParts,
        videoSamples: 2,
        audioSamples: 1,
      },
      {
        name: 'AAC frame split across PES packets',
        build: scenarioOverflow,
        videoSamples: 0,
        audioSamples: 2,
      },
      {
        name: 'HEVC parameter sets',
        build: () => [scenarioHevc()],
        videoSamples: 1,
        audioSamples: 0,
      },
      {
        name: 'NAL units split across PES packets',
        build: scenarioSplitNal,
        videoSamples: 1,
        audioSamples: 0,
      },
    ];

    for (let i = 0; i < scenarios.length; i++) {
      const scenario = scenarios[i];
      it(`matches baseline output for ${scenario.name}`, function () {
        const chunks = scenario.build();
        const pooled = demuxAndFlush(makeDemuxer(true), chunks);
        const baseline = demuxAndFlush(makeDemuxer(false), chunks);
        // Guard against both sides degenerating to empty output.
        expect(pooled.videoTrack.samples.length).to.equal(
          scenario.videoSamples,
        );
        expect(pooled.audioTrack.samples.length).to.equal(
          scenario.audioSamples,
        );
        const ps = snapshot(pooled);
        const bs = snapshot(baseline);
        expect(ps).to.deep.equal(bs);
      });
    }

    it('matches baseline output on mutated inputs', function () {
      const bases: Uint8Array[] = [
        scenarioSingle(),
        scenarioMulti(),
        ...scenarioParts(),
        ...scenarioOverflow(),
        ...scenarioSplitNal(),
      ];
      for (let seed = 1; seed <= 60; seed++) {
        const base = bases[seed % bases.length];
        const mutated = mutate(base, seed);
        const pooled = demuxAndFlush(makeDemuxer(true), [mutated]);
        const baseline = demuxAndFlush(makeDemuxer(false), [mutated]);
        expect(
          snapshot(pooled),
          `mismatch on mutated input, seed=${seed}`,
        ).to.deep.equal(snapshot(baseline));
      }
    });

    it('matches baseline output when demux is called with flush=true', function () {
      // VOD path: a single demux(flush=true) call. The pending sample must
      // survive the recycle at the top of extractRemainingSamples, which
      // parses the trailing PES into a recycled buffer before the pass end.
      const chunk1 = scenarioSplitNal()[0];
      const pooled = demuxDirect(makeDemuxer(true), chunk1);
      const baseline = demuxDirect(makeDemuxer(false), chunk1);
      expect(pooled.videoTrack.samples.length).to.equal(1);
      expect(snapshot(pooled)).to.deep.equal(snapshot(baseline));
    });
  });

  describe('retained-view sites', function () {
    it('detaches the pending video sample between parts', function () {
      const demuxer = makeDemuxer(true);
      // Two complete video PES packets in one part: the second one's PUSI
      // triggers the inline parse of the first, which stays pending because
      // the demux loop parses with endOfSegment=false.
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
          0,
        ),
        // Deliberately smaller than the first PES payload so best-fit hands
        // the same pooled buffer to this one on flush, forcing the reuse
        // hazard the detach protects against.
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x41, 64)),
          1,
        ),
      );
      demuxer.demux(
        chunk1,
        0,
        new ChunkMetadata(0, 0, 0, chunk1.length, -1, false),
        false,
        false,
      );
      const pending = (demuxer as any).videoParser.VideoSample;
      expect(pending, 'pending sample').to.exist;
      expect(videoTrack(demuxer).samples.length).to.equal(0);
      for (let i = 0; i < pending.units.length; i++) {
        expectNotAliasingPool(
          pending.units[i].data,
          demuxer,
          'pending video unit',
        );
      }
      expectNotAliasingPool(videoTrack(demuxer).sps[0], demuxer, 'track.sps');

      // The flush recycles the buffer that backed the first PES and parses
      // the second PES into it; the detached pending sample must survive
      // byte-for-byte.
      const flushed = demuxer.flush(
        20,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.videoTrack.samples.length).to.equal(2);
      const [keySample, sliceSample] = flushed.videoTrack.samples as any[];
      expect(keySample.key).to.equal(true);
      expect(sliceSample.key).to.equal(false);
      expect(Array.from(keySample.units[0].data)).to.deep.equal(
        Array.from(IDR),
      );
      expect(Array.from(sliceSample.units[0].data)).to.deep.equal(
        Array.from(new Uint8Array(64).fill(0x41)),
      );
    });

    it('detaches the overflowing AAC frame', function () {
      const demuxer = makeDemuxer(true);
      const split = 100;
      // The second PES triggers the inline parse of the first; the split
      // frame opens the overflow, which the detach copies at pass end.
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          257,
          PES_AUDIO_SID,
          SAMPLE_PTS,
          new Uint8Array(ADTS_FRAME.slice(0, split)),
          0,
        ),
        ...pesPackets(
          257,
          PES_AUDIO_SID,
          SAMPLE_PTS,
          new Uint8Array(ADTS_FRAME.slice(split)),
          1,
        ),
      );
      demuxer.demux(
        chunk1,
        0,
        new ChunkMetadata(0, 0, 0, chunk1.length, -1, false),
        false,
        false,
      );
      const overflow = (demuxer as any).aacOverFlow;
      expect(overflow, 'aacOverFlow').to.exist;
      expect(overflow.missing).to.equal(ADTS_FRAME.length - split);
      expectNotAliasingPool(overflow.sample.unit, demuxer, 'aacOverFlow unit');

      // The next part completes the frame into the detached copy, then a
      // following full frame must parse intact.
      const chunk2 = concat(
        ...pesPackets(
          257,
          PES_AUDIO_SID,
          SAMPLE_PTS + 90000,
          new Uint8Array(ADTS_FRAME),
          0,
        ),
      );
      const result = demuxer.demux(
        chunk2,
        10,
        new ChunkMetadata(0, 1, 1, chunk2.length, -1, false),
        false,
        false,
      );
      // The second part's demux already completed the split frame; the flush
      // parses the trailing full frame.
      expect(result.audioTrack.samples.length).to.equal(1);
      // ADTS samples carry the payload without the 7-byte frame header;
      // the remuxer adds it back when muxing.
      expect(Array.from(result.audioTrack.samples[0].unit)).to.deep.equal(
        Array.from(ADTS_FRAME.slice(7)),
      );
      const flushed = demuxer.flush(
        20,
        new ChunkMetadata(0, 2, 2, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.audioTrack.samples.length).to.equal(2);
      expect(Array.from(flushed.audioTrack.samples[1].unit)).to.deep.equal(
        Array.from(ADTS_FRAME.slice(7)),
      );
    });

    it('keeps avc sps/pps stable across buffer recycling', function () {
      const demuxer = makeDemuxer(true);
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk1]);
      const sps = Array.from(videoTrack(demuxer).sps![0]);
      const pps = Array.from(videoTrack(demuxer).pps![0]);
      expect(sps).to.deep.equal(SPS);
      expect(pps).to.deep.equal(PPS);
      expectNotAliasingPool(videoTrack(demuxer).sps![0], demuxer, 'track.sps');
      expectNotAliasingPool(videoTrack(demuxer).pps![0], demuxer, 'track.pps');

      // Second pass with different bytes recycles the buffers (remuxers
      // clear samples after consuming them); parameter sets must survive.
      videoTrack(demuxer).samples = [];
      const chunk2 = concat(
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x41, 300)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk2]);
      expect(Array.from(videoTrack(demuxer).sps![0])).to.deep.equal(sps);
      expect(Array.from(videoTrack(demuxer).pps![0])).to.deep.equal(pps);
      expectNotAliasingPool(videoTrack(demuxer).sps![0], demuxer, 'track.sps');
    });

    it('keeps hevc vps stable and preserves initVPS identity', function () {
      const demuxer = makeDemuxer(true);
      // Two PES packets: the second triggers the inline parse of the first,
      // which stays pending (endOfSegment=false), so the initVPS identity
      // that SPS change-detection relies on is live after the demux call.
      const chunk1 = concat(
        pat(0),
        pmt(0, 0x24),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(
            new Uint8Array(HEVC_VPS),
            new Uint8Array(HEVC_SPS),
            new Uint8Array(HEVC_PPS),
            new Uint8Array(HEVC_IDR),
          ),
          0,
        ),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x26, 40)),
          1,
        ),
      );
      demuxer.demux(
        chunk1,
        0,
        new ChunkMetadata(0, 0, 0, chunk1.length, -1, false),
        false,
        false,
      );
      const parser = (demuxer as any).videoParser;
      const vps = videoTrack(demuxer).vps[0];
      expect(vps).to.exist;
      expect(Array.from(vps)).to.deep.equal(HEVC_VPS);
      expect(parser.initVPS, 'vps[0] === initVPS identity').to.equal(vps);
      expectNotAliasingPool(vps, demuxer, 'track.vps[0]');
      expectNotAliasingPool(videoTrack(demuxer).sps[0], demuxer, 'track.sps');

      // The flush recycles the first PES buffer and parses the second PES
      // into it; the detached pending access unit must survive intact.
      const flushed = demuxer.flush(
        20,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.videoTrack.samples.length).to.equal(2);
      const keySample = flushed.videoTrack.samples[0] as any;
      expect(keySample.key).to.equal(true);
      expect(Array.from(keySample.units[0].data)).to.deep.equal(
        Array.from(HEVC_SPS),
      );

      // A later pass without parameter sets recycles buffers again; the vps
      // copy on the track must survive unchanged.
      videoTrack(demuxer).samples = [];
      const chunk2 = concat(
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 180000,
          avcAU(fakeSlice(0x26, 200)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk2]);
      expect(Array.from(videoTrack(demuxer).vps[0])).to.deep.equal(HEVC_VPS);
    });

    it('copies SEI payloads into samples', function () {
      const demuxer = makeDemuxer(true);
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(
            new Uint8Array(SPS),
            new Uint8Array(PPS),
            new Uint8Array(SEI_NAL),
            new Uint8Array(IDR),
          ),
          0,
        ),
      );
      const result = demuxAndFlush(demuxer, [chunk1]);
      const samples = result.textTrack.samples as any[];
      expect(samples.length).to.be.greaterThan(0);
      let checked = 0;
      const fields = ['bytes', 'userDataBytes'];
      for (let i = 0; i < samples.length; i++) {
        const sample = samples[i];
        for (let f = 0; f < fields.length; f++) {
          const field = fields[f];
          const data = sample[field] as Uint8Array | undefined;
          if (data) {
            checked++;
            expectNotAliasingPool(data, demuxer, `SEI ${field}`);
          }
        }
      }
      expect(checked).to.be.greaterThan(0);
    });

    it('detaches id3 metadata samples from the pooled buffers', function () {
      const demuxer = makeDemuxer(true);
      const chunk = (cc: number, fill: number) =>
        concat(
          pat(cc),
          pmtWithId3(cc + 1),
          ...pesPackets(
            ID3_PID,
            PES_ID3_SID,
            SAMPLE_PTS,
            new Uint8Array(60).fill(fill),
            cc + 2,
          ),
        );
      demuxAndFlush(demuxer, [chunk(0, 0x42)]);
      const id3Track = (demuxer as any)._id3Track;
      expect(id3Track.samples.length).to.equal(1);
      // What an application listener may keep from FRAG_PARSING_METADATA.
      const retained = id3Track.samples[0].data.slice();
      expect(retained).to.deep.equal(new Uint8Array(60).fill(0x42));
      // The remuxer clears id3Track.samples and hands these sample objects
      // out; the next pass reopens the id3 pool and reuses the buffer.
      id3Track.samples = [];
      demuxAndFlush(demuxer, [chunk(1, 0x43)]);
      expect(retained).to.deep.equal(
        new Uint8Array(60).fill(0x42),
        'sample data must not be rewritten by pool reuse',
      );
    });

    it('detaches klv metadata samples from the pooled buffers', function () {
      const demuxer = makeDemuxer(true, { enableEmsgKLVMetadata: true });
      // Two KLV PES per chunk: the first parses at the second's PUSI. The
      // trailing PES is dropped by the demuxer (upstream #8038 — trailing
      // KLV is never parsed at flush), so only one sample lands per pass.
      const chunk = (cc: number, fillA: number, fillB: number) =>
        concat(
          pat(cc),
          pmtWithKlv(cc + 1),
          ...pesPackets(
            KLV_PID,
            PES_ID3_SID,
            SAMPLE_PTS,
            klvPayload(fillA),
            cc + 2,
          ),
          ...pesPackets(
            KLV_PID,
            PES_ID3_SID,
            SAMPLE_PTS + 90000,
            klvPayload(fillB),
            cc + 3,
          ),
        );
      demuxAndFlush(demuxer, [chunk(0, 0x55, 0x66)]);
      const id3Track = (demuxer as any)._id3Track;
      expect(id3Track.samples.length).to.equal(1);
      const retained = id3Track.samples[0].data.slice();
      expect(retained).to.deep.equal(klvPayload(0x55));
      id3Track.samples = [];
      demuxAndFlush(demuxer, [chunk(1, 0x77, 0x88)]);
      expect(retained).to.deep.equal(
        klvPayload(0x55),
        'sample data must not be rewritten by pool reuse',
      );
    });
  });

  describe('pool bounds and recycle gate', function () {
    it('caps the pool at the buffer count limit', function () {
      const demuxer = makeDemuxer(true);
      // 140 audio PES packets: 139 parsed inline, 1 at flush. The count cap
      // (128) must trim the pool while all frames still parse.
      const pesList: Uint8Array[] = [];
      for (let i = 0; i < 140; i++) {
        pesList.push(
          ...pesPackets(
            257,
            PES_AUDIO_SID,
            SAMPLE_PTS + i * 90000,
            new Uint8Array(ADTS_FRAME),
            i & 0x0f,
          ),
        );
      }
      const chunk = concat(pat(0), pmt(0), ...pesList);
      const result = demuxer.demux(
        chunk,
        0,
        new ChunkMetadata(0, 0, 0, chunk.length, -1, false),
        false,
        false,
      );
      expect(result.audioTrack.samples.length).to.equal(139);
      // The remuxer consumes the samples; the flush then parses the trailing
      // PES — the gate opens and the count cap trims the recycled buffers.
      result.audioTrack.samples = [];
      const flushed = demuxer.flush(
        0,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.audioTrack.samples.length).to.equal(1);
      expect(poolArrayBuffers(demuxer).length).to.be.at.most(128);
    });

    it('caps the pool at the byte budget even below the count cap', function () {
      const demuxer = makeDemuxer(true);
      // 40 video PES packets of ~150 KB: ~5.8 MB total, but only 40 buffers
      // — well under the count cap. The 4 MB byte budget must still trim.
      const pesList: Uint8Array[] = [];
      for (let i = 0; i < 40; i++) {
        pesList.push(
          ...pesPackets(
            256,
            PES_VIDEO_SID,
            SAMPLE_PTS + i * 90000,
            avcAU(fakeSlice(0x41, 150000)),
            i & 0x0f,
          ),
        );
      }
      const chunk = concat(pat(0), pmt(0), ...pesList);
      const result = demuxer.demux(
        chunk,
        0,
        new ChunkMetadata(0, 0, 0, chunk.length, -1, false),
        false,
        false,
      );
      // 38 pushed inline; the 39th stays pending and the flush pushes it
      // together with the trailing PES.
      expect(result.videoTrack.samples.length).to.equal(38);
      // The remuxer consumes the samples; the flush then recycles the
      // buffers (~5.8 MB) and the byte budget must trim them to 4 MB.
      result.videoTrack.samples = [];
      const flushed = demuxer.flush(
        0,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.videoTrack.samples.length).to.equal(2);
      const buffers = poolArrayBuffers(demuxer);
      let bytes = 0;
      for (let i = 0; i < buffers.length; i++) {
        bytes += buffers[i].byteLength;
      }
      expect(bytes).to.be.at.most(4 * 1024 * 1024);
    });

    it('does not recycle buffers while samples still reference them', function () {
      const demuxer = makeDemuxer(true);
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk1]);
      expect(videoTrack(demuxer).samples.length).to.equal(1);
      const before = Array.from(videoTrack(demuxer).samples[0].units[0].data);
      const pooledBuffers = poolArrayBuffers(demuxer).length;
      expect(pooledBuffers).to.equal(1);

      // A second pass with the previous samples still live (the remuxer has
      // not cleared them) must not recycle the buffers backing them, and the
      // pool must stay untouched: with the gate closed, parsing degrades to
      // allocate-always.
      const chunk2 = concat(
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x41, 200)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk2]);
      expect(
        Array.from(videoTrack(demuxer).samples[0].units[0].data),
      ).to.deep.equal(before);
      expect(poolArrayBuffers(demuxer).length).to.equal(pooledBuffers);
    });
  });
});
