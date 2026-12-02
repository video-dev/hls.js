import { expect } from 'chai';
import { AttrList } from '../../../src/utils/attr-list';
import {
  type CodecSetTier,
  getStartCodecTier,
  matchesOption,
} from '../../../src/utils/rendition-helper';
import type {
  AudioSelectionOption,
  MediaAttributes,
  MediaPlaylist,
} from '../../../src/types/media-playlist';

function makeTrack(overrides: Partial<MediaPlaylist>): MediaPlaylist {
  const track: MediaPlaylist = {
    attrs: new AttrList({}) as MediaAttributes,
    bitrate: 0,
    autoselect: false,
    default: false,
    forced: false,
    groupId: 'g',
    id: 0,
    name: 'n',
    type: 'AUDIO',
    url: '',
  };

  return { ...track, ...overrides };
}

describe('matchesOption', function () {
  it('only enforces assocLang when the option specifies it', function () {
    const track = makeTrack({ lang: 'en', assocLang: 'fr' });

    // An option requesting a different assocLang must not match, even when it
    // does not constrain lang.
    const differentAssoc: AudioSelectionOption = { assocLang: 'de' };
    expect(matchesOption(differentAssoc, track)).to.equal(false);

    // An option that constrains lang but not assocLang must still match a
    // track that happens to carry an assocLang.
    const langOnly: AudioSelectionOption = { lang: 'en' };
    expect(matchesOption(langOnly, track)).to.equal(true);

    // A matching assocLang still matches.
    const sameAssoc: AudioSelectionOption = { assocLang: 'fr' };
    expect(matchesOption(sameAssoc, track)).to.equal(true);
  });
});

describe('getStartCodecTier', function () {
  // Stereo HE-AAC tier, listed first so it is the initial candidate
  const stereoTier: CodecSetTier = {
    minBitrate: 267463,
    minHeight: 1080,
    minFramerate: 25,
    minIndex: 2,
    maxScore: 0.01,
    videoRanges: { SDR: 1 },
    channels: { '2': 1 },
    hasDefaultAudio: true,
    fragmentError: 0,
  };
  // DD+ 5.1 / DD+JOC tier: no stereo rendition
  const surroundTier: CodecSetTier = {
    minBitrate: 586519,
    minHeight: 1080,
    minFramerate: 25,
    minIndex: 0,
    maxScore: 1,
    videoRanges: { SDR: 2 },
    channels: { '2': 0, '6': 1, '12': 1 },
    hasDefaultAudio: true,
    fragmentError: 0,
  };
  const codecTiers = {
    'hvc1,mp4a': stereoTier,
    'hvc1,ec-3': surroundTier,
  };

  it('does not reject a codec set without stereo when no audio preference is set', function () {
    const result = getStartCodecTier(
      codecTiers,
      'SDR',
      1_000_000,
      undefined,
      undefined,
    );
    expect(result.codecSet).to.equal('hvc1,ec-3');
  });

  it('still selects the stereo codec set when stereo is preferred', function () {
    const result = getStartCodecTier(
      codecTiers,
      'SDR',
      1_000_000,
      { channels: '2' },
      undefined,
    );
    expect(result.codecSet).to.equal('hvc1,mp4a');
  });

  it('keeps the stereo default when no codec set has SCORE', function () {
    const unscoredTiers = {
      'hvc1,mp4a': { ...stereoTier, maxScore: 0 },
      'hvc1,ec-3': { ...surroundTier, maxScore: 0 },
    };
    const result = getStartCodecTier(
      unscoredTiers,
      'SDR',
      1_000_000,
      undefined,
      undefined,
    );
    expect(result.codecSet).to.equal('hvc1,mp4a');
  });
});
