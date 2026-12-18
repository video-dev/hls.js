import { expect } from 'chai';
import sinon from 'sinon';
import { ElementaryStreamTypes } from '../../../src/loader/fragment';
import MP4 from '../../../src/remux/mp4-generator';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import { logger } from '../../../src/utils/logger';
import {
  appendUint8Array,
  discardEPB,
  findBox,
  getSampleData,
  parseEmsg,
  parseInitSegment,
  parseSamplesAndTiming,
  parseSEIMessageFromNALu,
  remuxVideoOnlyIFrameMoof,
  types,
  videoOnlyInitSegment,
} from '../../../src/utils/mp4-tools';
import type { TrackFragmentSample } from '../../../src/remux/mp4-generator';
import type { UserdataSample } from '../../../src/types/demuxer';
import type { IEmsgParsingData, InitData } from '../../../src/utils/mp4-tools';

describe('mp4-tools', function () {
  it('preserves SEI user-data event fields and raw bytes', function () {
    const uuid = new Uint8Array(16);
    for (let i = 0; i < uuid.length; i++) {
      uuid[i] = i;
    }
    const userDataBytes = new Uint8Array([0x68, 0xc3, 0xa9, 0x00, 0x21]);
    const nalu = appendBytes(
      new Uint8Array([0x06, 0x05, uuid.length + userDataBytes.length]),
      uuid,
      userDataBytes,
      new Uint8Array([0x80]),
    );
    const samples: UserdataSample[] = [];

    parseSEIMessageFromNALu(nalu, 1, 12.5, samples);

    expect(samples).to.have.lengthOf(1);
    expect(samples[0]).to.deep.equal({
      payloadType: 5,
      pts: 12.5,
      uuid: '00010203-0405-0607-0809-0a0b0c0d0e0f',
      userData: 'hé!',
      userDataBytes,
    });
  });

  it('removes emulation-prevention bytes without copying clear NAL units', function () {
    const clear = new Uint8Array([0x06, 0x01, 0x02, 0x03]);
    expect(discardEPB(clear)).to.equal(clear);

    const escaped = new Uint8Array([
      0x06, 0x00, 0x00, 0x03, 0x01, 0x00, 0x00, 0x03, 0x02,
    ]);
    expect(discardEPB(escaped)).to.deep.equal(
      new Uint8Array([0x06, 0x00, 0x00, 0x01, 0x00, 0x00, 0x02]),
    );
  });

  it('reads tfhd default sample duration and size in declaration order', function () {
    const sampleData = getSampleData(
      fragmentWithTfhdDefaults(
        0x000019,
        appendBytes(uint64(0), uint32(3003), uint32(1234)),
        1234,
      ),
      initData(),
      new ChunkMetadata(0, 0, 0),
      logger,
    );

    expect(sampleData[1].duration).to.equal(3003);
    expect(sampleData[1].trun[0].samples[0].size).to.equal(1234);
  });

  it('does not treat trex default sample flags as tfhd field flags', function () {
    const data = initData();
    data[1]!.default!.flags = 0x00010001;

    const sampleData = getSampleData(
      fragmentWithTfhdDefaults(
        0x000018,
        appendBytes(uint32(3003), uint32(1234)),
        1234,
      ),
      data,
      new ChunkMetadata(0, 0, 0),
      logger,
    );

    expect(sampleData[1].duration).to.equal(3003);
    expect(sampleData[1].trun[0].samples[0].size).to.equal(1234);
  });

  it('parses trun entries beyond a truncated mdat without losing alignment', function () {
    // A byte-range addressed I-Frame request loads a moof declaring the whole
    // GOP with only the first sample's data present in the mdat slice.
    const fragment = gopFragment();
    const truncated = fragment.subarray(0, fragment.byteLength - 50);

    const sampleData = getSampleData(
      truncated,
      initData(),
      new ChunkMetadata(0, 0, 0),
      logger,
    );

    const track = sampleData[1];
    // All declared sample durations parse correctly (per-sample flags and
    // composition offsets of out-of-range samples must be skipped)
    expect(track.duration).to.equal(1001 + 2002 + 3003);
    expect(track.sampleCount).to.equal(3);
    // Only the sample whose data is within the loaded range is captured
    expect(track.trun[0].samples).to.have.lengthOf(1);
    expect(track.trun[0].samples[0]).to.deep.include({
      duration: 1001,
      size: 10,
      cts: 500,
    });
    expect(track.ptsMax).to.equal(500 + 1001);
  });

  it('reads samples relative to the moof when tfhd sets neither base flag', function () {
    const sample = seiSample(1);
    const fragment = appendBytes(
      segmentTypeBox(),
      fragmentWithMdat(
        (mdatPayloadOffset) =>
          movieFragment(
            trackFragment(1, 0, [trackRun(mdatPayloadOffset, [sample])]),
          ),
        sample,
      ),
    );

    expect(seiUuids(fragment, initData())).to.deep.equal([seiUuid(1)]);
  });

  it('reads each moof relative to its own start when tfhd sets neither base flag', function () {
    const first = seiSample(1);
    const second = seiSample(2);
    const fragment = appendBytes(
      segmentTypeBox(),
      fragmentWithMdat(
        (mdatPayloadOffset) =>
          movieFragment(
            trackFragment(1, 0, [trackRun(mdatPayloadOffset, [first])]),
          ),
        first,
      ),
      fragmentWithMdat(
        (mdatPayloadOffset) =>
          movieFragment(
            trackFragment(1, 0, [trackRun(mdatPayloadOffset, [second])]),
          ),
        second,
      ),
    );

    expect(seiUuids(fragment, initData())).to.deep.equal([
      seiUuid(1),
      seiUuid(2),
    ]);
  });

  it('reads a later traf relative to the moof when tfhd sets default-base-is-moof', function () {
    const audio = new Uint8Array(30).fill(0xff);
    const video = seiSample(3);
    const fragment = appendBytes(
      segmentTypeBox(),
      fragmentWithMdat(
        (mdatPayloadOffset) =>
          movieFragment(
            trackFragment(2, 0x020000, [trackRun(mdatPayloadOffset, [audio])]),
            trackFragment(1, 0x020000, [
              trackRun(mdatPayloadOffset + audio.byteLength, [video]),
            ]),
          ),
        appendBytes(audio, video),
      ),
    );

    expect(seiUuids(fragment, muxedInitData())).to.deep.equal([seiUuid(3)]);
  });

  it('reads a later traf relative to the moof when its trun has sample flags and tfhd sets default-base-is-moof', function () {
    const audio = new Uint8Array(30).fill(0xff);
    const video = seiSample(3);
    const fragment = appendBytes(
      segmentTypeBox(),
      fragmentWithMdat(
        (mdatPayloadOffset) =>
          movieFragment(
            trackFragment(2, 0x020000, [
              trackRun(mdatPayloadOffset, [audio], true),
            ]),
            trackFragment(1, 0x020000, [
              trackRun(mdatPayloadOffset + audio.byteLength, [video], true),
            ]),
          ),
        appendBytes(audio, video),
      ),
    );

    expect(seiUuids(fragment, muxedInitData())).to.deep.equal([seiUuid(3)]);
  });

  it('starts a trun without a data offset at the end of the previous run', function () {
    const first = seiSample(1);
    const second = seiSample(2);
    const fragment = fragmentWithMdat(
      (mdatPayloadOffset) =>
        movieFragment(
          trackFragment(1, 0x020000, [
            trackRun(mdatPayloadOffset, [first]),
            trackRun(undefined, [second]),
          ]),
        ),
      appendBytes(first, second),
    );

    expect(seiUuids(fragment, initData())).to.deep.equal([
      seiUuid(1),
      seiUuid(2),
    ]);
  });

  it('reads samples relative to the moof when tfhd has a base data offset', function () {
    // A byte range of a file whose moof is at file position 50000
    const sample = seiSample(1);
    const fragment = fragmentWithMdat(
      (mdatPayloadOffset) =>
        movieFragment(
          trackFragment(1, 0x000001, [trackRun(mdatPayloadOffset, [sample])], {
            baseDataOffset: 50000,
          }),
        ),
      sample,
    );

    expect(seiUuids(fragment, initData())).to.deep.equal([seiUuid(1)]);
  });

  it('reads samples relative to the moof when tfhd sets default-base-is-moof', function () {
    const sample = seiSample(1);
    const fragment = appendBytes(
      segmentTypeBox(),
      fragmentWithMdat(
        (mdatPayloadOffset) =>
          movieFragment(
            trackFragment(1, 0x020000, [trackRun(mdatPayloadOffset, [sample])]),
          ),
        sample,
      ),
    );

    expect(seiUuids(fragment, initData())).to.deep.equal([seiUuid(1)]);
  });

  it('reports sample offsets relative to the start of the data it is given', function () {
    const sample = seiSample(1);
    const prefix = segmentTypeBox();
    let mdatOffset = 0;
    const fragment = appendBytes(
      prefix,
      fragmentWithMdat((mdatPayloadOffset) => {
        mdatOffset = mdatPayloadOffset;
        return movieFragment(
          trackFragment(1, 0x020000, [trackRun(mdatPayloadOffset, [sample])]),
        );
      }, sample),
    );
    const data = appendBytes(new Uint8Array(100), fragment).subarray(100);

    const sampleData = getSampleData(
      data,
      initData(),
      new ChunkMetadata(0, 0, 0),
      logger,
    );

    expect(sampleData[1].trun[0].sampleOffset).to.equal(
      prefix.byteLength + mdatOffset,
    );
    expect(seiUuids(data, initData())).to.deep.equal([seiUuid(1)]);
  });

  it('remuxVideoOnlyIFrameMoof truncates a partial mdat to the kept samples', function () {
    const fragment = gopFragment();
    const mdatPayloadOffset = fragment.byteLength - 60;

    const result = remuxVideoOnlyIFrameMoof(
      fragment,
      1,
      1,
      mdatPayloadOffset + 10,
      undefined,
    );

    expect(result, 'result').to.not.equal(null);
    // The kept stream ends on the rewritten mdat box boundary
    expect(result!.byteLength, 'kept length').to.equal(mdatPayloadOffset + 10);
    const trun = findBox(fragment, ['moof', 'traf', 'trun'])[0];
    expect(readUint32(trun, 4), 'trun sample_count').to.equal(1);
    expect(
      readUint32(fragment, mdatPayloadOffset - 8),
      'mdat box size',
    ).to.equal(18);
  });

  it('remuxVideoOnlyIFrameMoof distributes the kept count across runs', function () {
    const fragment = multiRunIFrameMoof();
    const mdatPayloadOffset = fragment.byteLength - 60;

    const result = remuxVideoOnlyIFrameMoof(
      fragment,
      1,
      3,
      mdatPayloadOffset + 25,
      undefined,
    );

    expect(result!.byteLength, 'kept length').to.equal(mdatPayloadOffset + 25);
    const truns = findBox(fragment, ['moof', 'traf', 'trun']);
    expect(readUint32(truns[0], 4), 'first run count').to.equal(2);
    expect(readUint32(truns[1], 4), 'second run count').to.equal(1);
    // Boxes shrink to their kept count (Safari rejects oversized truns);
    // the tail bytes become a nested 'free' box
    expect(truns[0].byteLength, 'first run size').to.equal(20);
    expect(truns[1].byteLength, 'second run shrunk').to.equal(16);
    expect(indexOfFourcc(fragment, 'free')).to.be.greaterThan(0);
    const senc = findBox(fragment, ['moof', 'traf', 'senc'])[0];
    expect(readUint32(senc, 4), 'senc sample_count').to.equal(3);
    expect(
      readUint32(fragment, mdatPayloadOffset - 8),
      'mdat box size',
    ).to.equal(33);
  });

  it('remuxVideoOnlyIFrameMoof frees runs left without samples', function () {
    const fragment = multiRunIFrameMoof();
    const mdatPayloadOffset = fragment.byteLength - 60;

    remuxVideoOnlyIFrameMoof(fragment, 1, 1, mdatPayloadOffset + 10, undefined);

    // Parsers reject zero-sample truns, so the emptied run becomes 'free'
    const truns = findBox(fragment, ['moof', 'traf', 'trun']);
    expect(truns, 'remaining truns').to.have.lengthOf(1);
    expect(readUint32(truns[0], 4), 'first run count').to.equal(1);
    expect(indexOfFourcc(fragment, 'free')).to.be.greaterThan(0);
  });

  it('videoOnlyInitSegment removes non-video tracks and patches box sizes', function () {
    const muxed = MP4.initSegment([
      videoInitTrack(1),
      audioInitTrack(2),
    ] as any);
    const muxedParsed = parseInitSegment(muxed);
    expect(muxedParsed.audio, 'muxed audio').to.exist;
    expect(muxedParsed.video, 'muxed video').to.exist;

    const filtered = videoOnlyInitSegment(muxed);
    expect(filtered, 'filtered').to.not.equal(null);
    expect(filtered!.byteLength).to.be.lessThan(muxed.byteLength);
    const parsed = parseInitSegment(filtered!);
    expect(parsed.video, 'video track').to.exist;
    expect(parsed.audio, 'audio track').to.equal(undefined);
    expect(findBox(filtered!, ['moov', 'trak'])).to.have.lengthOf(1);
    expect(findBox(filtered!, ['moov', 'mvex', 'trex'])).to.have.lengthOf(1);

    // Nothing to remove from a video-only init
    expect(videoOnlyInitSegment(filtered!)).to.equal(null);
  });

  it('remuxVideoOnlyIFrameMoof removes non-video track fragments and patches offsets', function () {
    const fragment = muxedIFrameMoof(1, 2);
    const audioTrafSize = trafSize(fragment, 2);
    const sencOffset = indexOfFourcc(fragment, 'senc');
    const moofSize = readUint32(fragment, 0);

    const result = remuxVideoOnlyIFrameMoof(
      fragment,
      1,
      2,
      undefined,
      undefined,
    );

    expect(result, 'result').to.not.equal(null);
    expect(result!.byteLength).to.equal(fragment.byteLength - audioTrafSize);
    expect(findBox(result!, ['moof', 'traf'])).to.have.lengthOf(1);
    expect(readUint32(result!, 0), 'moof size').to.equal(
      moofSize - audioTrafSize,
    );
    const trun = findBox(result!, ['moof', 'traf', 'trun'])[0];
    expect(readUint32(trun, 8), 'trun data_offset').to.equal(
      1000 - audioTrafSize,
    );
    // The video traf did not move, so its interior is untouched
    expect(indexOfFourcc(result!, 'senc')).to.equal(sencOffset);
    const saio = findBox(result!, ['moof', 'traf', 'saio'])[0];
    expect(readUint32(saio, 8), 'saio offset').to.equal(0x99);
    expect(indexOfFourcc(result!, 'mdat')).to.be.greaterThan(0);
  });

  it('remuxVideoOnlyIFrameMoof shifts video traf offsets when it follows a dropped traf', function () {
    const fragment = muxedIFrameMoof(2, 1);
    const audioTrafSize = trafSize(fragment, 2);

    const result = remuxVideoOnlyIFrameMoof(
      fragment,
      1,
      2,
      undefined,
      undefined,
    );

    expect(result, 'result').to.not.equal(null);
    expect(findBox(result!, ['moof', 'traf'])).to.have.lengthOf(1);
    const trun = findBox(result!, ['moof', 'traf', 'trun'])[0];
    expect(readUint32(trun, 8), 'trun data_offset').to.equal(
      1030 - audioTrafSize,
    );
    // saio points at the senc payload, which moved up with the traf
    const saio = findBox(result!, ['moof', 'traf', 'saio'])[0];
    expect(readUint32(saio, 8), 'saio offset').to.equal(0x99 - audioTrafSize);
  });

  it('remuxVideoOnlyIFrameMoof drops non-video trafs and truncates in one pass', function () {
    const fragment = muxedIFrameMoof(1, 2);
    const audioTrafSize = trafSize(fragment, 2);
    const mdatPayloadOffset = fragment.byteLength - 60;

    // Keep 1 of the video traf's 2 samples while excising the audio traf
    const result = remuxVideoOnlyIFrameMoof(
      fragment,
      1,
      1,
      mdatPayloadOffset + 10,
      undefined,
    );

    expect(result, 'result').to.not.equal(null);
    // Length reflects both the excised audio traf and the truncated mdat tail
    expect(result!.byteLength).to.equal(mdatPayloadOffset + 10 - audioTrafSize);
    expect(findBox(result!, ['moof', 'traf']), 'trafs').to.have.lengthOf(1);
    const trun = findBox(result!, ['moof', 'traf', 'trun'])[0];
    expect(readUint32(trun, 4), 'trun sample_count').to.equal(1);
    const senc = findBox(result!, ['moof', 'traf', 'senc'])[0];
    expect(readUint32(senc, 4), 'senc sample_count').to.equal(1);
  });

  it('remuxVideoOnlyIFrameMoof stretches the last sample duration', function () {
    const fragment = gopFragment();
    const trun = findBox(fragment, ['moof', 'traf', 'trun'])[0];
    // Per-sample layout is data-offset + duration/size/flags/cts (4 words each);
    // the third sample's duration sits after 2 samples of 16 bytes
    const durationOffset =
      trun.byteOffset - fragment.byteOffset + 4 + 4 + 4 + 2 * 16;

    const result = remuxVideoOnlyIFrameMoof(fragment, 1, 3, undefined, {
      durationOffset,
      value: 5005,
    });

    expect(result, 'result').to.not.equal(null);
    expect(readUint32(fragment, durationOffset), 'last duration').to.equal(
      5005,
    );
  });

  it('remuxVideoOnlyIFrameMoof returns null without moof-relative data offsets', function () {
    expect(
      remuxVideoOnlyIFrameMoof(
        muxedIFrameMoof(1, 2, false),
        1,
        2,
        undefined,
        undefined,
      ),
    ).to.equal(null);
  });

  it('parseEmsg reads a version 1 box', function () {
    const emsg = parseEmsg(
      appendBytes(
        emsgHeader(1),
        uint32(90000),
        uint64(900000),
        uint32(180000),
        uint32(7),
        cString('https://aomedia.org/emsg/ID3'),
        cString(''),
        new Uint8Array([0x49, 0x44, 0x33]),
      ),
    );
    expect(emsg.schemeIdUri).to.equal('https://aomedia.org/emsg/ID3\0');
    expect(emsg.value).to.equal('\0');
    expect(emsg.timeScale).to.equal(90000);
    expect(emsg.presentationTime).to.equal(900000);
    expect(emsg.eventDuration).to.equal(180000);
    expect(emsg.id).to.equal(7);
    expect(emsg.payload).to.deep.equal(new Uint8Array([0x49, 0x44, 0x33]));
  });

  it('parseEmsg reads a version 0 box after the version and flags', function () {
    const emsg = parseEmsg(
      appendBytes(
        emsgHeader(0),
        cString('https://aomedia.org/emsg/ID3'),
        cString('1'),
        uint32(90000),
        uint32(4500),
        uint32(180000),
        uint32(7),
        new Uint8Array([0x49, 0x44, 0x33]),
      ),
    );
    expect(emsg.schemeIdUri).to.equal('https://aomedia.org/emsg/ID3\0');
    expect(emsg.value).to.equal('1\0');
    expect(emsg.timeScale).to.equal(90000);
    // Version 0 carries a delta rather than an absolute presentation time
    expect(emsg.presentationTime).to.equal(undefined);
    expect(emsg.presentationTimeDelta).to.equal(4500);
    expect(emsg.eventDuration).to.equal(180000);
    expect(emsg.id).to.equal(7);
    expect(emsg.payload).to.deep.equal(new Uint8Array([0x49, 0x44, 0x33]));
  });

  it('parseEmsg returns on a box truncated before its scheme id uri', function () {
    const emsg = parseEmsg(
      appendBytes(
        emsgHeader(1),
        uint32(90000),
        uint64(900000),
        uint32(180000),
        uint32(7),
      ),
    );
    expect(emsg.schemeIdUri).to.equal('');
    expect(emsg.value).to.equal('');
    expect(emsg.timeScale).to.equal(90000);
    expect(emsg.payload).to.have.lengthOf(0);
  });

  it('parseEmsg returns on an unterminated scheme id uri', function () {
    const emsg = parseEmsg(
      appendBytes(
        emsgHeader(1),
        uint32(90000),
        uint64(900000),
        uint32(180000),
        uint32(7),
        new Uint8Array([0x75, 0x72, 0x6e, 0x3a, 0x61]),
      ),
    );
    expect(emsg.schemeIdUri).to.equal('');
    expect(emsg.value).to.equal('');
  });

  it('parseEmsg returns on a version 1 box whose value is unterminated', function () {
    const warn = sinon.stub(logger, 'warn');
    let emsg: IEmsgParsingData;
    try {
      emsg = parseEmsg(
        appendBytes(
          emsgHeader(1),
          uint32(90000),
          uint64(900000),
          uint32(180000),
          uint32(7),
          cString('https://aomedia.org/emsg/ID3'),
          // The value runs to the last byte of the box without a terminator
          new Uint8Array([0x31]),
        ),
      );
    } finally {
      warn.restore();
    }
    // The fields the box did carry are kept, the unterminated value is not
    expect(emsg.schemeIdUri).to.equal('https://aomedia.org/emsg/ID3\0');
    expect(emsg.value).to.equal('');
    expect(emsg.timeScale).to.equal(90000);
    expect(emsg.presentationTime).to.equal(900000);
    expect(emsg.eventDuration).to.equal(180000);
    expect(emsg.id).to.equal(7);
    expect(emsg.payload).to.have.lengthOf(0);
    // The stream is broken, so say so rather than dropping the value silently
    expect(warn.callCount, 'logger.warn call count').to.equal(1);
    expect(warn.firstCall.args[0]).to.contain('Unterminated value');
  });

  it('parseEmsg returns on a version 0 box whose value is unterminated', function () {
    const warn = sinon.stub(logger, 'warn');
    let emsg: IEmsgParsingData;
    try {
      emsg = parseEmsg(
        appendBytes(
          emsgHeader(0),
          cString('https://aomedia.org/emsg/ID3'),
          // The value runs to the last byte of the box without a terminator, so
          // none of the fields that follow it are present either
          new Uint8Array([0x31]),
        ),
      );
    } finally {
      warn.restore();
    }
    // Nothing in a version 0 box precedes its strings, so nothing is usable
    expect(emsg.schemeIdUri).to.equal('');
    expect(emsg.value).to.equal('');
    expect(emsg.timeScale).to.equal(0);
    expect(emsg.presentationTimeDelta).to.equal(0);
    expect(emsg.eventDuration).to.equal(0);
    expect(emsg.id).to.equal(0);
    expect(emsg.payload).to.have.lengthOf(0);
    expect(warn.callCount, 'logger.warn call count').to.equal(1);
    expect(warn.firstCall.args[0]).to.contain('Unterminated value');
  });

  it('parseEmsg returns on an emsg box that findBox truncated to the bytes received', function () {
    const body = appendBytes(
      emsgHeader(1),
      uint32(90000),
      uint64(900000),
      uint32(180000),
      uint32(7),
      cString('urn:a'),
    );
    const box = appendBytes(
      uint32(8 + body.length),
      new Uint8Array([0x65, 0x6d, 0x73, 0x67]),
      body,
    );
    // Segment delivery stopped before the scheme id uri arrived, so findBox
    // clamps the box to the bytes that are actually present.
    const [truncated] = findBox(box.subarray(0, box.length - 6), ['emsg']);
    expect(parseEmsg(truncated).schemeIdUri).to.equal('');
  });

  describe('parseInitSegment edit list (elst)', function () {
    it('reads a version-0 elst media_time offset on audio tracks', function () {
      const init = withEditList(
        MP4.initSegment([audioInitTrack(2)] as any),
        0,
        elstV0([{ segmentDuration: 0, mediaTime: 2048 }]),
      );

      const parsed = parseInitSegment(init);
      expect(parsed.audio?.mediaTime).to.equal(2048);
      expect(parsed[2]?.mediaTime).to.equal(2048);
    });

    it('reads a version-1 64-bit elst media_time offset', function () {
      const mediaTime = 2 ** 32 + 2048;
      const init = withEditList(
        MP4.initSegment([audioInitTrack(2)] as any),
        0,
        elstV1([{ segmentDuration: 0, mediaTime }]),
      );

      const parsed = parseInitSegment(init);
      expect(parsed.audio?.mediaTime).to.equal(mediaTime);
      expect(parsed[2]?.mediaTime).to.equal(mediaTime);
    });

    it('ignores leading empty edits (including multi-entry B-frame edit lists)', function () {
      const init = withEditList(
        MP4.initSegment([videoInitTrack(1)] as any),
        0,
        elstV0([
          { segmentDuration: 80, mediaTime: -1 },
          { segmentDuration: 0, mediaTime: 1024 },
        ]),
      );

      const parsed = parseInitSegment(init);
      expect(parsed.video?.mediaTime).to.equal(undefined);
      expect(parsed[1]?.mediaTime).to.equal(undefined);
    });

    it('ignores zero media_time, non-1 media_rate, empty, and truncated elst boxes', function () {
      const base = MP4.initSegment([audioInitTrack(2)] as any);

      expect(
        parseInitSegment(
          withEditList(base, 0, elstV0([{ segmentDuration: 0, mediaTime: 0 }])),
        ).audio?.mediaTime,
        'zero media_time',
      ).to.equal(undefined);

      expect(
        parseInitSegment(
          withEditList(
            base,
            0,
            elstV0([{ segmentDuration: 0, mediaTime: 2048, mediaRateInt: 0 }]),
          ),
        ).audio?.mediaTime,
        'dwell rate',
      ).to.equal(undefined);

      expect(
        parseInitSegment(
          withEditList(
            base,
            0,
            elstV0([
              {
                segmentDuration: 0,
                mediaTime: 2048,
                mediaRateInt: 1,
                mediaRateFrac: 1,
              },
            ]),
          ),
        ).audio?.mediaTime,
        'fractional rate',
      ).to.equal(undefined);

      expect(
        parseInitSegment(withEditList(base, 0, elstV0([]))).audio?.mediaTime,
        'empty entry_count',
      ).to.equal(undefined);

      expect(
        parseInitSegment(
          withEditList(base, 0, new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1, 0, 0])),
        ).audio?.mediaTime,
        'truncated elst',
      ).to.equal(undefined);
    });
  });
});

// Track fragment with per-sample sizes and senc/saio (one aux info offset)
function cryptoTraf(
  trackId: number,
  tfhdFlags: number,
  dataOffset: number,
): Uint8Array {
  return MP4.box(
    types.traf,
    MP4.box(
      types.tfhd,
      appendBytes(fullBoxHeader(tfhdFlags), uint32(trackId), uint32(1001)),
    ),
    MP4.box(
      types.trun,
      appendBytes(
        fullBoxHeader(0x201),
        uint32(2),
        uint32(dataOffset),
        uint32(10),
        uint32(20),
      ),
    ),
    MP4.box(
      0x73656e63, // 'senc'
      appendBytes(fullBoxHeader(0), uint32(2), uint32(0x11223344)),
    ),
    MP4.box(
      0x7361696f, // 'saio'
      appendBytes(fullBoxHeader(0), uint32(1), uint32(0x99)),
    ),
  );
}

// moof with two encrypted track fragments followed by an mdat
function muxedIFrameMoof(
  firstTrackId: number,
  secondTrackId: number,
  baseIsMoof: boolean = true,
): Uint8Array<ArrayBuffer> {
  const tfhdFlags = (baseIsMoof ? 0x020000 : 0) | 0x000008;
  const moof = MP4.box(
    types.moof,
    MP4.box(types.mfhd, appendBytes(fullBoxHeader(0), uint32(1))),
    cryptoTraf(firstTrackId, tfhdFlags, 1000),
    cryptoTraf(secondTrackId, tfhdFlags, 1030),
  );
  return appendUint8Array(moof, MP4.mdat(new Uint8Array(60)));
}

// moof with one track fragment holding two runs (2 + 3 samples) and a senc
function multiRunIFrameMoof(): Uint8Array<ArrayBuffer> {
  const traf = MP4.box(
    types.traf,
    MP4.box(
      types.tfhd,
      appendBytes(fullBoxHeader(0x020008), uint32(1), uint32(1001)),
    ),
    MP4.box(
      types.trun,
      appendBytes(
        fullBoxHeader(0x201),
        uint32(2),
        uint32(1000),
        uint32(10),
        uint32(15),
      ),
    ),
    MP4.box(
      types.trun,
      appendBytes(
        fullBoxHeader(0x201),
        uint32(3),
        uint32(1050),
        uint32(5),
        uint32(5),
        uint32(5),
      ),
    ),
    MP4.box(
      0x73656e63, // 'senc'
      appendBytes(fullBoxHeader(0), uint32(5), uint32(0x11223344)),
    ),
  );
  const moof = MP4.box(
    types.moof,
    MP4.box(types.mfhd, appendBytes(fullBoxHeader(0), uint32(1))),
    traf,
  );
  return appendUint8Array(moof, MP4.mdat(new Uint8Array(60)));
}

function trafSize(fragment: Uint8Array, trackId: number): number {
  const trafs = findBox(fragment, ['moof', 'traf']);
  for (let i = 0; i < trafs.length; i++) {
    const tfhd = findBox(trafs[i], ['tfhd'])[0];
    if (readUint32(tfhd, 4) === trackId) {
      return trafs[i].byteLength + 8;
    }
  }
  return 0;
}

function indexOfFourcc(data: Uint8Array, fourcc: string): number {
  for (let i = 0; i < data.byteLength - 3; i++) {
    if (
      data[i] === fourcc.charCodeAt(0) &&
      data[i + 1] === fourcc.charCodeAt(1) &&
      data[i + 2] === fourcc.charCodeAt(2) &&
      data[i + 3] === fourcc.charCodeAt(3)
    ) {
      return i;
    }
  }
  return -1;
}

function videoInitTrack(id: number): any {
  return {
    codec: 'avc1.42001e',
    segmentCodec: 'avc',
    duration: 4,
    id,
    pixelRatio: [1, 1],
    pps: [new Uint8Array([0x68, 0xce, 0x06, 0xe2])],
    sps: [new Uint8Array([0x67, 0x42, 0x00, 0x1e, 0xab, 0x40])],
    timescale: 90000,
    type: 'video',
    width: 16,
    height: 16,
  };
}

function audioInitTrack(id: number): any {
  return {
    codec: 'mp4a.40.2',
    segmentCodec: 'aac',
    channelCount: 2,
    samplerate: 48000,
    config: [0x11, 0x90],
    duration: 4,
    id,
    timescale: 48000,
    type: 'audio',
  };
}

// moof + mdat with three samples (per-sample duration, size, flags and cts)
// of sizes 10/20/30
function gopFragment(): Uint8Array<ArrayBuffer> {
  const samples: TrackFragmentSample[] = [
    gopSample(1001, 10, 500),
    gopSample(2002, 20, 0),
    gopSample(3003, 30, 250),
  ];
  return appendUint8Array(
    MP4.moof(0, 0, { type: 'video', id: 1, samples }),
    MP4.mdat(new Uint8Array(60)),
  );
}

function gopSample(
  duration: number,
  size: number,
  cts: number,
): TrackFragmentSample {
  return {
    cts,
    duration,
    size,
    flags: {
      degradPrio: 0,
      dependsOn: 2,
      hasRedundancy: 0,
      isDependedOn: 0,
      isLeading: 0,
      isNonSync: 0,
      paddingValue: 0,
    },
  };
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

function initData(): InitData {
  const data = [] as unknown as InitData;
  data[1] = {
    timescale: 90000,
    type: ElementaryStreamTypes.VIDEO,
    stsd: {
      codec: 'avc1.42001e',
      encrypted: false,
      supplemental: undefined,
    },
    default: {
      duration: 1001,
      sampleSize: 0,
      flags: 0,
    },
  };
  return data;
}

function muxedInitData(): InitData {
  const data = initData();
  data[2] = {
    timescale: 48000,
    type: ElementaryStreamTypes.AUDIO,
    stsd: {
      codec: 'mp4a.40.2',
      encrypted: false,
      supplemental: undefined,
    },
    default: {
      duration: 1024,
      sampleSize: 0,
      flags: 0,
    },
  };
  return data;
}

function segmentTypeBox(): Uint8Array {
  return MP4.box(
    0x73747970, // 'styp'
    new Uint8Array([0x6d, 0x73, 0x64, 0x68]),
    uint32(0),
  );
}

// Length-prefixed AVC SEI NAL unit holding one unregistered user data message
// whose UUID bytes are all `id`
function seiSample(id: number): Uint8Array {
  const nalu = appendBytes(
    new Uint8Array([0x06, 0x05, 17]),
    new Uint8Array(16).fill(id),
    new Uint8Array([id, 0x80]),
  );
  return appendBytes(uint32(nalu.length), nalu);
}

function seiUuid(id: number): string {
  const byte = id.toString(16).padStart(2, '0');
  return [4, 2, 2, 2, 6].map((length) => byte.repeat(length)).join('-');
}

function seiUuids(data: Uint8Array<ArrayBuffer>, init: InitData): string[] {
  const { samples } = parseSamplesAndTiming(
    0,
    {
      codec: 'avc1.42001e',
      id: 1,
      samples: data,
      timescale: 90000,
    } as any,
    init,
    logger,
  );
  return samples.map((sample) => sample.uuid!);
}

// moof built from the moof-relative offset of the mdat payload, then the mdat
function fragmentWithMdat(
  buildMoof: (mdatPayloadOffset: number) => Uint8Array,
  mdatPayload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const moofSize = buildMoof(0).byteLength;
  return appendBytes(buildMoof(moofSize + 8), MP4.mdat(mdatPayload));
}

function movieFragment(...trafs: Uint8Array[]): Uint8Array {
  return MP4.box(
    types.moof,
    MP4.box(types.mfhd, appendBytes(fullBoxHeader(0), uint32(1))),
    ...trafs,
  );
}

function trackFragment(
  trackId: number,
  tfhdFlags: number,
  runs: Uint8Array[],
  { baseDataOffset = 0 } = {},
): Uint8Array {
  return MP4.box(
    types.traf,
    MP4.box(
      types.tfhd,
      appendBytes(
        fullBoxHeader(tfhdFlags),
        uint32(trackId),
        tfhdFlags & 0x000001 ? uint64(baseDataOffset) : new Uint8Array(0),
      ),
    ),
    MP4.box(types.tfdt, appendBytes(uint32(0), uint32(0))),
    ...runs,
  );
}

function trackRun(
  dataOffset: number | undefined,
  samples: Uint8Array[],
  withSampleFlags = false,
): Uint8Array {
  const flags =
    0x000200 |
    (dataOffset === undefined ? 0 : 0x000001) |
    (withSampleFlags ? 0x000400 : 0);
  return MP4.box(
    types.trun,
    appendBytes(
      fullBoxHeader(flags),
      uint32(samples.length),
      dataOffset === undefined ? new Uint8Array(0) : uint32(dataOffset),
      ...samples.map((sample) =>
        withSampleFlags
          ? appendBytes(uint32(sample.byteLength), uint32(0))
          : uint32(sample.byteLength),
      ),
    ),
  );
}

function fragmentWithTfhdDefaults(
  tfhdFlags: number,
  tfhdFields: Uint8Array,
  mdatSize: number,
): Uint8Array<ArrayBuffer> {
  const moof = MP4.box(
    types.moof,
    MP4.box(types.mfhd, appendBytes(uint32(0), uint32(1))),
    MP4.box(
      types.traf,
      MP4.box(
        types.tfhd,
        appendBytes(fullBoxHeader(tfhdFlags), uint32(1), tfhdFields),
      ),
      MP4.box(types.tfdt, appendBytes(uint32(0), uint32(0))),
      MP4.box(types.trun, appendBytes(fullBoxHeader(0), uint32(1))),
    ),
  );
  return appendUint8Array(moof, MP4.mdat(new Uint8Array(mdatSize)));
}

function fullBoxHeader(flags: number): Uint8Array {
  return new Uint8Array([
    0,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
}

function uint32(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

// emsg box body header: the FullBox version followed by three flag bytes
function emsgHeader(version: number): Uint8Array {
  return new Uint8Array([version, 0, 0, 0]);
}

function cString(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length + 1);
  for (let i = 0; i < value.length; i++) {
    bytes[i] = value.charCodeAt(i);
  }
  return bytes;
}

function uint64(value: number): Uint8Array {
  return appendBytes(uint32(Math.floor(value / 2 ** 32)), uint32(value));
}

function appendBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  return arrays.reduce(
    (result, data) => appendUint8Array(result, data),
    new Uint8Array(0),
  ) as Uint8Array<ArrayBuffer>;
}

function uint16(value: number): Uint8Array {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function elstV0(
  entries: Array<{
    segmentDuration: number;
    mediaTime: number;
    mediaRateInt?: number;
    mediaRateFrac?: number;
  }>,
): Uint8Array {
  return appendBytes(
    fullBoxHeader(0),
    uint32(entries.length),
    ...entries.map((entry) =>
      appendBytes(
        uint32(entry.segmentDuration),
        uint32(entry.mediaTime >>> 0),
        uint16(entry.mediaRateInt ?? 1),
        uint16(entry.mediaRateFrac ?? 0),
      ),
    ),
  );
}

function elstV1(
  entries: Array<{
    segmentDuration: number;
    mediaTime: number;
    mediaRateInt?: number;
    mediaRateFrac?: number;
  }>,
): Uint8Array {
  return appendBytes(
    new Uint8Array([1, 0, 0, 0]),
    uint32(entries.length),
    ...entries.map((entry) =>
      appendBytes(
        uint64(entry.segmentDuration),
        uint64(entry.mediaTime),
        uint16(entry.mediaRateInt ?? 1),
        uint16(entry.mediaRateFrac ?? 0),
      ),
    ),
  );
}

function withEditList(
  initSegment: Uint8Array,
  trackIndex: number,
  elstBody: Uint8Array,
): Uint8Array<ArrayBuffer> {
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

  const patchSize = (offset: number, size: number) => {
    out[offset] = (size >>> 24) & 0xff;
    out[offset + 1] = (size >>> 16) & 0xff;
    out[offset + 2] = (size >>> 8) & 0xff;
    out[offset + 3] = size & 0xff;
  };
  patchSize(moovStart, moov.byteLength + 8 + edts.byteLength);
  patchSize(trakStart, trak.byteLength + 8 + edts.byteLength);
  return out;
}
