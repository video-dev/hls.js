import { DecrypterAesMode } from '../crypt/decrypter-aes-mode';

export function isFullSegmentEncryption(method: string): boolean {
  return (
    method === 'AES-128' ||
    method === 'AES-256' ||
    method === 'AES-256-CTR' ||
    method === 'AES-256-GCM'
  );
}

// Software AES only decrypts AES-128 (CBC with a 16-byte key), and can decrypt a segment in chunks as it loads
export function canDecryptInSoftware(
  method: string,
  enableSoftwareAES: boolean,
): boolean {
  return enableSoftwareAES && method === 'AES-128';
}

export function getAesModeFromFullSegmentMethod(
  method: string,
): DecrypterAesMode {
  switch (method) {
    case 'AES-128':
    case 'AES-256':
      return DecrypterAesMode.cbc;
    case 'AES-256-CTR':
      return DecrypterAesMode.ctr;
    case 'AES-256-GCM':
      return DecrypterAesMode.gcm;
    default:
      throw new Error(`invalid full segment method ${method}`);
  }
}
