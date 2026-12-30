import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { parseTimeStamp } from '../../../src/utils/vttparser';
import { parseWebVTT } from '../../../src/utils/webvtt-parser';
import type { VTTCCs } from '../../../src/types/vtt';

use(sinonChai);

describe('VTTParser', function () {
  describe('parseTimeStamp', function () {
    function assertTimeStampValue(timestamp, value) {
      expect(parseTimeStamp(timestamp)).to.eq(
        value,
        `"${timestamp}" should equal ${value}`,
      );
    }
    it('should parse fractional seconds correctly regardless of length', function () {
      assertTimeStampValue('00:00:01.5', 1.5);
      assertTimeStampValue('00:00:01.05', 1.05);
      assertTimeStampValue('00:00:01.005', 1.005);
      assertTimeStampValue('00:00:01.', 1);
    });

    it('should parse h:m:s', function () {
      assertTimeStampValue('01:01:01', 3661);
    });

    it('should parse h>59:m and h>59:m.ms', function () {
      assertTimeStampValue('60:01', 216060);
      assertTimeStampValue('60:01.55', 216060.55);
    });

    it('should parse m:s and m:s.ms', function () {
      assertTimeStampValue('01:01', 61);
      assertTimeStampValue('01:01.09', 61.09);
    });
  });
});

describe('parseWebVTT', function () {
  function toArrayBuffer(str: string): ArrayBuffer {
    return new TextEncoder().encode(str).buffer;
  }

  describe('WebVTT with X-TIMESTAMP-MAP across discontinuities', function () {
    // Subtitle playlist has 3 discontinuity sequences:
    //   cc=0: preroll1, 31.135s duration
    //   cc=1: preroll2, 31.086s duration
    //   cc=2: main content, starts at 62.221s on presentation timeline

    // X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000
    // initPTS = 900000 for all discontinuities (PTS resets at each disc)
    const initPTS = { baseTime: 900000, timescale: 90000, trackId: 0 };

    // cc=0: preroll1, starts at presentation time 0
    const preroll1Vtt = `WEBVTT
X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000

1
00:00:01.668 --> 00:00:03.961
preroll1
`;

    // cc=1: preroll2, starts at presentation time 31.135
    const preroll2Vtt = `WEBVTT
X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000

1
00:00:03.879 --> 00:00:05.547
preroll2
`;

    // cc=2: main content, starts at presentation time 62.221
    const mainContentVtt = `WEBVTT
X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000

1
00:00:09.426 --> 00:00:11.345
main content
`;

    it('should map cues correctly for cc=0 (first discontinuity, preroll1)', function () {
      const cc = 0;
      const fragStart = 0;
      const vttCCs: VTTCCs = {
        ccOffset: 0,
        presentationOffset: 0,
        0: { start: 0, prevCC: -1, new: true },
      };
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();

      parseWebVTT(
        toArrayBuffer(preroll1Vtt),
        initPTS,
        vttCCs,
        cc,
        fragStart,
        parsedCallback,
        errorCallback,
      );

      expect(errorCallback).to.not.have.been.called;
      expect(parsedCallback).to.have.been.calledOnce;
      const cues = parsedCallback.getCall(0).firstArg;
      expect(cues).to.have.lengthOf(1);
      // Cue at LOCAL 1.668s, MPEGTS:900000 maps to initPTS 900000
      // webVttMpegTsMapOffset = (900000 - 900000) / 90000 = 0
      // cueOffset = 0, startTime = 1.668
      expect(cues[0].startTime).to.be.closeTo(1.668, 0.001);
      expect(cues[0].endTime).to.be.closeTo(3.961, 0.001);
    });

    it('should map cues correctly for cc=1 (second discontinuity, preroll2)', function () {
      const cc = 1;
      const fragStart = 31.135;
      const vttCCs: VTTCCs = {
        ccOffset: 0,
        presentationOffset: 0,
        0: { start: 0, prevCC: -1, new: false },
        1: { start: fragStart, prevCC: 0, new: true },
      };
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();

      parseWebVTT(
        toArrayBuffer(preroll2Vtt),
        initPTS,
        vttCCs,
        cc,
        fragStart,
        parsedCallback,
        errorCallback,
      );

      expect(errorCallback).to.not.have.been.called;
      expect(parsedCallback).to.have.been.calledOnce;
      const cues = parsedCallback.getCall(0).firstArg;
      expect(cues).to.have.lengthOf(1);
      // Cue at LOCAL 3.879s should appear at presentation time 31.135 + 3.879 = 35.014
      // webVttMpegTsMapOffset = (900000 - 900000) / 90000 = 0
      // cueOffset = currCC.start = 31.135 (from currCC.new)
      // startTime = 3.879 + 31.135 = 35.014
      expect(cues[0].startTime).to.be.closeTo(35.014, 0.001);
      expect(cues[0].endTime).to.be.closeTo(36.682, 0.001);
    });

    it('should map cues correctly for cc=2 (main content after prerolls)', function () {
      const cc = 2;
      const fragStart = 62.221;
      const vttCCs: VTTCCs = {
        ccOffset: 0,
        presentationOffset: 0,
        0: { start: 0, prevCC: -1, new: false },
        1: { start: 31.135, prevCC: 0, new: false },
        2: { start: fragStart, prevCC: 1, new: true },
      };
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();

      parseWebVTT(
        toArrayBuffer(mainContentVtt),
        initPTS,
        vttCCs,
        cc,
        fragStart,
        parsedCallback,
        errorCallback,
      );

      expect(errorCallback).to.not.have.been.called;
      expect(parsedCallback).to.have.been.calledOnce;
      const cues = parsedCallback.getCall(0).firstArg;
      expect(cues).to.have.lengthOf(1);
      // Cue at LOCAL 9.426s should appear at presentation time 62.221 + 9.426 = 71.647
      // webVttMpegTsMapOffset = (900000 - 900000) / 90000 = 0
      // cueOffset = currCC.start = 62.221 (from currCC.new)
      // startTime = 9.426 + 62.221 = 71.647
      expect(cues[0].startTime).to.be.closeTo(71.647, 0.001);
      expect(cues[0].endTime).to.be.closeTo(73.566, 0.001);
    });
  });

  describe('WebVTT segments without X-TIMESTAMP-MAP must assume cue times map to media timestamps (#7850)', function () {
    const vttContent = `WEBVTT

1
00:22:16.000 --> 00:22:19.000
Hello after ad
`;
    // 00:22:16 = 1336 seconds (presentation time of the cue)
    const cc = 4;
    const fragStart = 1335.066;

    function makeVTTCCs(): VTTCCs {
      return {
        ccOffset: 0,
        presentationOffset: 0,
        0: { start: 0, prevCC: -1, new: false },
        [cc]: { start: fragStart, prevCC: 3, new: true },
      };
    }

    it('should not parse WEBVTT without X-TIMESTAMP-MAP when initPTS is undefined', function () {
      const vttCCs = makeVTTCCs();
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();

      parseWebVTT(
        toArrayBuffer(vttContent),
        undefined, // initPTS not yet available
        vttCCs,
        cc,
        fragStart,
        parsedCallback,
        errorCallback,
      );

      expect(parsedCallback, 'parsing callback should be deferred').to.not.have
        .been.called;
      expect(errorCallback, 'error until initPTS is known').to.have.been
        .calledOnce;
      const error = errorCallback.getCall(0).firstArg;
      expect(error, 'parsing `Error`')
        .to.have.property('message')
        .that.eqls('Missing initPTS for VTT without X-TIMESTAMP-MAP');
    });

    it('should produce correct cue timing when initPTS is available', function () {
      const vttCCs = makeVTTCCs();
      const initPTS = { baseTime: 10000, timescale: 1000, trackId: 0 };
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();

      parseWebVTT(
        toArrayBuffer(vttContent),
        initPTS,
        vttCCs,
        cc,
        fragStart,
        parsedCallback,
        errorCallback,
      );

      expect(errorCallback, 'parsed without error').to.not.have.been.called;
      expect(parsedCallback, 'parsed cue').to.have.been.calledOnce;
      const cues = parsedCallback.getCall(0).firstArg;

      expect(cues).to.have.lengthOf(1);
      // Cue presentation time close to fragStart
      const mediaTimestamp = initPTS.baseTime / initPTS.timescale;
      expect(cues[0].startTime).to.be.closeTo(fragStart - mediaTimestamp, 1);
      expect(cues[0].endTime).to.be.closeTo(fragStart + 3 - mediaTimestamp, 1);
    });
  });

  describe('cue text whitespace (#5337)', function () {
    const initPTS = { baseTime: 0, timescale: 90000, trackId: 0 };
    const vttCCs: VTTCCs = {
      ccOffset: 0,
      presentationOffset: 0,
      0: { start: 0, prevCC: -1, new: false },
    };

    function parseCues(vtt: string): VTTCue[] {
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();
      parseWebVTT(
        toArrayBuffer(vtt),
        initPTS,
        vttCCs,
        0,
        0,
        parsedCallback,
        errorCallback,
      );
      expect(errorCallback, 'parsed without error').to.not.have.been.called;
      return parsedCallback.getCall(0).firstArg;
    }

    it('keeps no-break space lines used to position a cue', function () {
      const text = '\u00a0\n\u00a0\nHello';
      const cues = parseCues(
        `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\n${text}\n`,
      );

      expect(cues).to.have.lengthOf(1);
      expect(cues[0].text).to.equal(text);
    });

    it('still trims ordinary whitespace around the cue text', function () {
      const cues = parseCues(
        'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nHello\n   \n\n00:00:03.000 --> 00:00:05.000\nNext\n',
      );

      expect(cues[0].text).to.equal('Hello');
    });

    it('gives the same id to the same cue with different surrounding whitespace', function () {
      const [a] = parseCues(
        'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nHello \n',
      );
      const [b] = parseCues(
        'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nHello\n',
      );

      expect(a.id).to.equal(b.id);
    });
  });

  describe('cues that are not separated by a blank line', function () {
    const initPTS = { baseTime: 0, timescale: 90000, trackId: 0 };
    const vttCCs: VTTCCs = {
      ccOffset: 0,
      presentationOffset: 0,
      0: { start: 0, prevCC: -1, new: false },
    };

    function parseCues(vtt: string) {
      const parsedCallback = sinon.spy();
      const errorCallback = sinon.spy();
      parseWebVTT(
        toArrayBuffer(vtt),
        initPTS,
        vttCCs,
        0,
        0,
        parsedCallback,
        errorCallback,
      );
      expect(errorCallback, 'parsed without error').to.not.have.been.called;
      return parsedCallback
        .getCall(0)
        .firstArg.map(({ startTime, endTime, text }) => [
          startTime,
          endTime,
          text,
        ]);
    }

    it('starts a new cue at a timing line that follows cue text', function () {
      const cues = parseCues(`WEBVTT

00:00:01.000 --> 00:00:02.000
one
00:00:02.000 --> 00:00:03.000
two
00:00:03.000 --> 00:00:04.000
three

00:00:04.000 --> 00:00:05.000
four
`);

      expect(cues).to.deep.equal([
        [1, 2, 'one'],
        [2, 3, 'two'],
        [3, 4, 'three'],
        [4, 5, 'four'],
      ]);
    });

    it('starts a new cue at a timing line that follows a cue without text', function () {
      const cues = parseCues(`WEBVTT

00:00:01.000 --> 00:00:02.000
00:00:02.000 --> 00:00:03.000
two

00:00:03.000 --> 00:00:04.000
three
`);

      expect(cues).to.deep.equal([
        [1, 2, ''],
        [2, 3, 'two'],
        [3, 4, 'three'],
      ]);
    });

    it('starts a new cue at a timing line that follows a cue with invalid timings', function () {
      const cues = parseCues(`WEBVTT

00:00:01.000 --> 00:00:02.000
one
00:00:02.000 -->
two
00:00:03.000 --> 00:00:04.000
three
00:00:04.000 --> 00:00:05.000
four
`);

      expect(cues).to.deep.equal([
        [1, 2, 'one'],
        [3, 4, 'three'],
        [4, 5, 'four'],
      ]);
    });

    it('starts a new cue at a timing line that follows a text line with NOTE and an arrow', function () {
      const cues = parseCues(`WEBVTT

00:00:01.000 --> 00:00:02.000
NOTE a --> b
00:00:02.000 --> 00:00:03.000
two

00:00:03.000 --> 00:00:04.000
three
`);

      expect(cues).to.deep.equal([
        [1, 2, ''],
        [2, 3, 'two'],
        [3, 4, 'three'],
      ]);
    });
  });
});
