import { expect } from 'chai';
import { canDecryptInSoftware } from '../../../src/utils/encryption-methods-util';

describe('encryption-methods-util', function () {
  describe('canDecryptInSoftware', function () {
    it('is true for AES-128 when enableSoftwareAES is on', function () {
      expect(canDecryptInSoftware('AES-128', true)).to.be.true;
    });

    it('is false for AES-128 when enableSoftwareAES is off', function () {
      expect(canDecryptInSoftware('AES-128', false)).to.be.false;
    });

    it('is false for methods software AES cannot decrypt', function () {
      expect(canDecryptInSoftware('AES-256', true)).to.be.false;
      expect(canDecryptInSoftware('AES-256-CTR', true)).to.be.false;
    });
  });
});
