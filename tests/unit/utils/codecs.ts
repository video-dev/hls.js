import { expect } from 'chai';
import {
  areCodecsMediaSourceSupported,
  convertAVC1ToAVCOTI,
  fillInMissingAV01Params,
  getM2TSSupportedAudioTypes,
} from '../../../src/utils/codecs';

describe('codecs', function () {
  describe('convertAVC1ToAVCOTI', function () {
    it('convert codec string from AVC1 to AVCOTI', function () {
      expect(convertAVC1ToAVCOTI('avc1.66.30')).to.equal('avc1.42001e');
    });

    it('convert list of codecs string from AVC1 to AVCOTI', function () {
      expect(convertAVC1ToAVCOTI('avc1.77.30,avc1.66.30')).to.equal(
        'avc1.4d001e,avc1.42001e',
      );
    });

    it('does not convert string if it is already converted', function () {
      expect(convertAVC1ToAVCOTI('avc1.64001E')).to.equal('avc1.64001E');
    });

    it('does not convert list of codecs string if it is already converted', function () {
      expect(convertAVC1ToAVCOTI('avc1.64001E,avc1.64001f')).to.equal(
        'avc1.64001E,avc1.64001f',
      );
    });

    it('only converts avc1 codec strings in mixed video codecs', function () {
      expect(convertAVC1ToAVCOTI('avc1.66.30,dvh1.05.07')).to.equal(
        'avc1.42001e,dvh1.05.07',
      );
      expect(convertAVC1ToAVCOTI('dvh1.05.07,avc1.77.30')).to.equal(
        'dvh1.05.07,avc1.4d001e',
      );
    });
  });

  describe('fillInMissingAV01Params', function () {
    it('fills in incomplete AV1 CODECS strings 6-10', function () {
      expect(fillInMissingAV01Params('av01.0.08M.10.0')).to.equal(
        'av01.0.08M.10.0.111.01.01.01.0',
      );
    });

    it('fills in incomplete AV1 CODECS strings 7-10', function () {
      expect(fillInMissingAV01Params('av01.0.08M.10.0.111')).to.equal(
        'av01.0.08M.10.0.111.01.01.01.0',
      );
    });

    it('fills in incomplete AV1 CODECS strings 8-10', function () {
      expect(fillInMissingAV01Params('av01.0.08M.10.0.111.01')).to.equal(
        'av01.0.08M.10.0.111.01.01.01.0',
      );
    });

    it('fills in incomplete AV1 CODECS strings 9-10', function () {
      expect(fillInMissingAV01Params('av01.0.08M.10.0.111.01.01')).to.equal(
        'av01.0.08M.10.0.111.01.01.01.0',
      );
    });

    it('fills in incomplete AV1 CODECS strings 10', function () {
      expect(fillInMissingAV01Params('av01.0.08M.10.0.111.01.01.01')).to.equal(
        'av01.0.08M.10.0.111.01.01.01.0',
      );
    });

    it('does not modify four part AV1 CODECS', function () {
      expect(fillInMissingAV01Params('av01.0.08M.10')).to.equal(
        'av01.0.08M.10',
      );
    });

    it('does not modify invalid AV1 CODECS with less than four parts', function () {
      expect(fillInMissingAV01Params('av01.0.08M')).to.equal('av01.0.08M');
    });

    it('does not modify complete AV1 CODECS', function () {
      expect(
        fillInMissingAV01Params('av01.0.08M.10.0.112.09.09.09.0'),
      ).to.equal('av01.0.08M.10.0.112.09.09.09.0');
    });

    it('does not modify other CODECS', function () {
      expect(fillInMissingAV01Params('hvc1.2.20000000.L93.B0')).to.equal(
        'hvc1.2.20000000.L93.B0',
      );
      expect(fillInMissingAV01Params('avc1.4d001e')).to.equal('avc1.4d001e');
      expect(fillInMissingAV01Params('mp4a.40.2')).to.equal('mp4a.40.2');
    });
  });

  describe('MediaSource isTypeSupported error handling', function () {
    let originalMediaSource: PropertyDescriptor | undefined;
    let originalManagedMediaSource: PropertyDescriptor | undefined;

    beforeEach(function () {
      originalMediaSource = Object.getOwnPropertyDescriptor(
        self,
        'MediaSource',
      );
      originalManagedMediaSource = Object.getOwnPropertyDescriptor(
        self,
        'ManagedMediaSource',
      );
    });

    afterEach(function () {
      if (originalMediaSource) {
        Object.defineProperty(self, 'MediaSource', originalMediaSource);
      } else {
        delete (self as any).MediaSource;
      }
      if (originalManagedMediaSource) {
        Object.defineProperty(
          self,
          'ManagedMediaSource',
          originalManagedMediaSource,
        );
      } else {
        delete (self as any).ManagedMediaSource;
      }
    });

    it('returns false when MediaSource.isTypeSupported throws', function () {
      Object.defineProperty(self, 'MediaSource', {
        value: {
          isTypeSupported() {
            throw new TypeError('Not enough arguments');
          },
        },
        writable: true,
        configurable: true,
      });

      expect(areCodecsMediaSourceSupported('avc1.42E01E', 'video')).to.equal(
        false,
      );
      expect(getM2TSSupportedAudioTypes(false)).to.deep.equal({
        mpeg: false,
        mp3: false,
        ac3: false,
      });
    });

    it('returns false when MediaSource.isTypeSupported is missing', function () {
      Object.defineProperty(self, 'MediaSource', {
        value: {},
        writable: true,
        configurable: true,
      });

      expect(areCodecsMediaSourceSupported('avc1.42E01E', 'video')).to.equal(
        false,
      );
      expect(getM2TSSupportedAudioTypes(false)).to.deep.equal({
        mpeg: false,
        mp3: false,
        ac3: false,
      });
    });
  });
});
