import { expect } from 'chai';
import { isMSESupported, isSupported } from '../../src/is-supported';
import {
  getMediaSource,
  isManagedMediaSource,
} from '../../src/utils/mediasource-helper';

const GLOBAL_PROPS = [
  'MediaSource',
  'ManagedMediaSource',
  'WebKitMediaSource',
  'SourceBuffer',
  'WebKitSourceBuffer',
] as const;

describe('is-supported and mediasource-helper', function () {
  const originalDescriptors: Partial<
    Record<(typeof GLOBAL_PROPS)[number], PropertyDescriptor>
  > = {};

  function setGlobal(name: (typeof GLOBAL_PROPS)[number], value: unknown) {
    Object.defineProperty(self, name, {
      value,
      writable: true,
      configurable: true,
    });
  }

  beforeEach(function () {
    for (let i = 0; i < GLOBAL_PROPS.length; i++) {
      const prop = GLOBAL_PROPS[i];
      originalDescriptors[prop] = Object.getOwnPropertyDescriptor(self, prop);
    }
  });

  afterEach(function () {
    for (let i = 0; i < GLOBAL_PROPS.length; i++) {
      const prop = GLOBAL_PROPS[i];
      const descriptor = originalDescriptors[prop];
      if (descriptor) {
        Object.defineProperty(self, prop, descriptor);
      } else {
        delete (self as any)[prop];
      }
    }
  });

  describe('getMediaSource', function () {
    it('prefers MediaSource over ManagedMediaSource by default', function () {
      const fakeMediaSource = { isTypeSupported: () => true };
      const fakeManagedMediaSource = { isTypeSupported: () => true };
      setGlobal('MediaSource', fakeMediaSource);
      setGlobal('ManagedMediaSource', fakeManagedMediaSource);

      expect(getMediaSource()).to.equal(fakeMediaSource);
      expect(getMediaSource(true)).to.equal(fakeManagedMediaSource);
    });

    it('falls back to ManagedMediaSource when MediaSource is missing or null', function () {
      const fakeManagedMediaSource = { isTypeSupported: () => true };
      setGlobal('MediaSource', undefined);
      setGlobal('ManagedMediaSource', fakeManagedMediaSource);
      expect(getMediaSource()).to.equal(fakeManagedMediaSource);

      setGlobal('MediaSource', null);
      expect(getMediaSource()).to.equal(fakeManagedMediaSource);
    });

    it('falls back to WebKitMediaSource and returns undefined when none are available', function () {
      const fakeWebKitMediaSource = { isTypeSupported: () => true };
      setGlobal('MediaSource', undefined);
      setGlobal('ManagedMediaSource', undefined);
      setGlobal('WebKitMediaSource', fakeWebKitMediaSource);
      expect(getMediaSource()).to.equal(fakeWebKitMediaSource);

      setGlobal('MediaSource', null);
      setGlobal('WebKitMediaSource', null);
      expect(getMediaSource()).to.equal(undefined);
    });
  });

  describe('isManagedMediaSource', function () {
    it('returns false when source and ManagedMediaSource are undefined', function () {
      setGlobal('ManagedMediaSource', undefined);
      expect(isManagedMediaSource(undefined)).to.equal(false);
    });

    it('returns true only for self.ManagedMediaSource', function () {
      const fakeMediaSource = { isTypeSupported: () => true } as any;
      const fakeManagedMediaSource = { isTypeSupported: () => true } as any;
      setGlobal('ManagedMediaSource', fakeManagedMediaSource);

      expect(isManagedMediaSource(fakeManagedMediaSource)).to.equal(true);
      expect(isManagedMediaSource(fakeMediaSource)).to.equal(false);
    });
  });

  describe('isMSESupported', function () {
    it('returns false when no MediaSource is available', function () {
      setGlobal('MediaSource', null);
      setGlobal('ManagedMediaSource', undefined);
      setGlobal('WebKitMediaSource', undefined);
      expect(isMSESupported()).to.equal(false);
    });

    it('returns boolean false when SourceBuffer lacks prototype or required methods', function () {
      setGlobal('MediaSource', { isTypeSupported: () => true });
      setGlobal('WebKitSourceBuffer', undefined);

      setGlobal('SourceBuffer', {});
      expect(isMSESupported()).to.equal(false);

      setGlobal('SourceBuffer', { prototype: { appendBuffer() {} } });
      expect(isMSESupported()).to.equal(false);

      setGlobal('SourceBuffer', {
        prototype: { appendBuffer() {}, remove() {} },
      });
      expect(isMSESupported()).to.equal(true);
    });

    it('returns true when SourceBuffer is not globally exposed', function () {
      setGlobal('MediaSource', undefined);
      setGlobal('ManagedMediaSource', { isTypeSupported: () => true });
      setGlobal('SourceBuffer', undefined);
      setGlobal('WebKitSourceBuffer', undefined);

      expect(isMSESupported()).to.equal(true);
    });
  });

  describe('isSupported', function () {
    it('returns false instead of throwing when ManagedMediaSource.isTypeSupported throws', function () {
      setGlobal('MediaSource', undefined);
      setGlobal('ManagedMediaSource', {
        isTypeSupported() {
          throw new TypeError('Not enough arguments');
        },
      });
      setGlobal('SourceBuffer', undefined);
      setGlobal('WebKitSourceBuffer', undefined);

      expect(isSupported()).to.equal(false);
    });

    it('returns true when MediaSource works even if ManagedMediaSource.isTypeSupported throws', function () {
      setGlobal('MediaSource', { isTypeSupported: () => true });
      setGlobal('ManagedMediaSource', {
        isTypeSupported() {
          throw new TypeError('Not enough arguments');
        },
      });

      expect(isSupported()).to.equal(true);
    });

    it('returns false instead of throwing when MediaSource.isTypeSupported throws', function () {
      setGlobal('MediaSource', {
        isTypeSupported() {
          throw new TypeError('Not enough arguments');
        },
      });

      expect(isSupported()).to.equal(false);
    });

    it('keeps probing remaining baseline codecs if an earlier probe throws', function () {
      setGlobal('MediaSource', {
        isTypeSupported(mimeType: string) {
          if (mimeType.indexOf('avc1') !== -1) {
            throw new TypeError('Unsupported codec check');
          }
          return mimeType.indexOf('av01') !== -1;
        },
      });

      expect(isSupported()).to.equal(true);
    });

    it('returns false when isTypeSupported is not a function', function () {
      setGlobal('MediaSource', {});
      expect(isSupported()).to.equal(false);
    });
  });
});
