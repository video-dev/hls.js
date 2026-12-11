import { expect } from 'chai';
import ID3TrackController from '../../../src/controller/id3-track-controller';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { MetadataSchema } from '../../../src/types/demuxer';

// ID3v2.4 tag holding one TXXX frame with `description` and an empty value
function txxxTag(description) {
  const body = [0x00];
  for (let i = 0; i < description.length; i++) {
    body.push(description.charCodeAt(i));
  }
  body.push(0x00);
  const frame = [0x54, 0x58, 0x58, 0x58, 0, 0, 0, body.length, 0, 0].concat(
    body,
  );
  return new Uint8Array(
    [0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, frame.length].concat(frame),
  );
}

function metadataSample(pts, duration, type = MetadataSchema.audioId3) {
  return { type, pts, dts: pts, duration, data: txxxTag(`ID3-${pts}`) };
}

describe('ID3TrackController', function () {
  let id3TrackController;
  let hls;
  let videoElement;

  beforeEach(function () {
    videoElement = document.createElement('video');
    hls = new Hls({ enableID3MetadataCues: true });
    id3TrackController = new ID3TrackController(hls);
    id3TrackController.media = videoElement;
  });

  afterEach(function () {
    id3TrackController.destroy();
    hls.destroy();
  });

  function parseSamples(samples) {
    id3TrackController.onFragParsingMetadata(Events.FRAG_PARSING_METADATA, {
      samples,
    });
  }

  function flush(startOffset, endOffset, type) {
    id3TrackController.onBufferFlushing(Events.BUFFER_FLUSHING, {
      startOffset,
      endOffset,
      type,
    });
  }

  function trackCues() {
    return Array.prototype.slice.call(id3TrackController.id3Track.track.cues);
  }

  function cueStartTimes(cues) {
    return cues.map((cue) => cue.startTime);
  }

  describe('createCaptionsTrack', function () {
    it('should create new TextTrack in onFragParsingMetadata() and remove it in onMediaDetaching()', function () {
      expect(videoElement.textTracks.length).to.equal(0);
      id3TrackController.onFragParsingMetadata(Events.FRAG_PARSING_METADATA, {
        samples: [],
      });
      expect(videoElement.textTracks.length).to.equal(1);
      id3TrackController.onMediaDetaching(Events.MEDIA_DETACHING, {});
      expect(videoElement.textTracks.length).to.equal(0);
    });
  });

  describe('ID3 cues', function () {
    it('holds a reference to each cue added to the track', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      const cues = trackCues();
      expect(cues).to.have.lengthOf(2);
      expect(id3TrackController.id3Cues).to.have.ordered.members(cues);
      expect(cues[0].type).to.equal(MetadataSchema.audioId3);
      expect(cues[0].value.info).to.equal('ID3-1');
      expect(cues[1].value.info).to.equal('ID3-2');
    });

    it('keeps cues sorted by start time when samples are parsed out of order', function () {
      parseSamples([metadataSample(3, 1), metadataSample(4, 1)]);
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      expect(cueStartTimes(id3TrackController.id3Cues)).to.deep.equal([
        1, 2, 3, 4,
      ]);
    });

    it('ends an unbounded cue at the start of the next cue of the same type', function () {
      parseSamples([
        metadataSample(1, Infinity),
        metadataSample(2, Infinity, MetadataSchema.emsg),
        metadataSample(3, Infinity),
      ]);
      const cues = id3TrackController.id3Cues;
      expect(cueStartTimes(cues)).to.deep.equal([1, 2, 3]);
      expect(cues[0].endTime).to.equal(3);
      expect(cues[1].endTime).to.equal(Infinity);
      expect(cues[2].endTime).to.equal(Infinity);
    });

    it('removes flushed cues from the track and releases them', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1),
        metadataSample(3, 1),
        metadataSample(4, 1),
      ]);
      flush(0, 3, 'audio');
      expect(cueStartTimes(trackCues())).to.deep.equal([3, 4]);
      expect(id3TrackController.id3Cues).to.have.ordered.members(trackCues());
    });

    it('removes and releases cues in the middle of the flushed range only', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1),
        metadataSample(3, 1),
        metadataSample(4, 1),
      ]);
      flush(2, 4, null);
      expect(cueStartTimes(trackCues())).to.deep.equal([1, 4]);
      expect(id3TrackController.id3Cues).to.have.ordered.members(trackCues());
    });

    it('removes and releases every cue that starts at the beginning of the flushed range', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1),
        metadataSample(2, 1),
        metadataSample(2, 1),
        metadataSample(4, 1),
      ]);
      flush(2, 3, null);
      expect(cueStartTimes(trackCues())).to.deep.equal([1, 4]);
      expect(id3TrackController.id3Cues).to.have.ordered.members(trackCues());
    });

    it('removes and releases cues that were parsed out of order', function () {
      parseSamples([metadataSample(3, 1), metadataSample(4, 1)]);
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      flush(0, 3, null);
      expect(cueStartTimes(trackCues())).to.deep.equal([3, 4]);
      expect(id3TrackController.id3Cues).to.have.ordered.members(trackCues());
    });

    it('keeps emsg cues when the audio buffer is flushed', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(1, 1, MetadataSchema.emsg),
      ]);
      flush(0, 10, 'audio');
      const cues = trackCues();
      expect(cues).to.have.lengthOf(1);
      expect(cues[0].type).to.equal(MetadataSchema.emsg);
      expect(id3TrackController.id3Cues).to.have.ordered.members(cues);
    });

    it('keeps ID3 cues when the video buffer is flushed', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(1, 1, MetadataSchema.emsg),
      ]);
      flush(0, 10, 'video');
      const cues = trackCues();
      expect(cues).to.have.lengthOf(1);
      expect(cues[0].type).to.equal(MetadataSchema.audioId3);
      expect(id3TrackController.id3Cues).to.have.ordered.members(cues);
    });

    it('releases a flushed cue that was already removed from the track', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      const track = id3TrackController.id3Track.track;
      track.removeCue(track.cues[0]);
      flush(0, 10, null);
      expect(track.cues.length).to.equal(0);
      expect(id3TrackController.id3Cues).to.have.lengthOf(0);
    });

    it('releases all cues when media is detached', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      id3TrackController.onMediaDetaching(Events.MEDIA_DETACHING, {});
      expect(id3TrackController.id3Cues).to.have.lengthOf(0);
    });

    it('keeps cues when media is transferred', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      id3TrackController.onMediaDetaching(Events.MEDIA_DETACHING, {
        transferMedia: {},
      });
      expect(id3TrackController.id3Cues).to.have.lengthOf(2);
    });
  });
});
