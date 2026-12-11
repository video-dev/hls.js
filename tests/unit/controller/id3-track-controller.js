import { expect } from 'chai';
import ID3TrackController from '../../../src/controller/id3-track-controller';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { MetadataSchema } from '../../../src/types/demuxer';

function bytes(text) {
  return text.split('').map((char) => char.charCodeAt(0));
}

// ID3v2.4 tag holding one frame (body length < 128)
function id3Tag(frameId, body) {
  const frame = bytes(frameId).concat([0, 0, 0, body.length, 0, 0], body);
  return new Uint8Array(
    [0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, frame.length].concat(frame),
  );
}

function txxxTag(description) {
  return id3Tag('TXXX', [0].concat(bytes(description), [0]));
}

function privTag(owner, data) {
  return id3Tag('PRIV', bytes(owner).concat([0], data));
}

function metadataSample(
  pts,
  duration,
  type = MetadataSchema.audioId3,
  data = txxxTag(`ID3-${pts}`),
) {
  return { type, pts, dts: pts, duration, data };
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

  function parseSamples(samples, sourceBufferName = 'audio') {
    const elementaryStreams = { audio: null, video: null, audiovideo: null };
    elementaryStreams[sourceBufferName] = {};
    id3TrackController.onFragParsingMetadata(Events.FRAG_PARSING_METADATA, {
      frag: { elementaryStreams },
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

  function append(type, bufferedStart, currentTime) {
    videoElement.currentTime = currentTime;
    const timeRanges = {};
    timeRanges[type] = {
      length: 1,
      start: () => bufferedStart,
      end: () => bufferedStart + 30,
    };
    id3TrackController.onBufferAppended(Events.BUFFER_APPENDED, {
      type,
      timeRanges,
    });
  }

  function trackCues() {
    return Array.prototype.slice.call(id3TrackController.id3Track.track.cues);
  }

  function retainedCues(sourceBufferName = 'audio') {
    return id3TrackController.id3Cues[sourceBufferName] || [];
  }

  function cueStartTimes(cues) {
    return cues.map((cue) => cue.startTime);
  }

  describe('createCaptionsTrack', function () {
    it('should create new TextTrack in onFragParsingMetadata() and remove it in onMediaDetaching()', function () {
      expect(videoElement.textTracks.length).to.equal(0);
      parseSamples([]);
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
      expect(retainedCues()).to.have.ordered.members(cues);
      expect(cues[0].type).to.equal(MetadataSchema.audioId3);
      expect(cues[0].value.info).to.equal('ID3-1');
      expect(cues[1].value.info).to.equal('ID3-2');
    });

    it('keeps cues sorted by start time when samples are parsed out of order', function () {
      parseSamples([metadataSample(3, 1), metadataSample(4, 1)]);
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      expect(cueStartTimes(retainedCues())).to.deep.equal([1, 2, 3, 4]);
    });

    it('ends an unbounded cue at the start of the next cue of the same type', function () {
      parseSamples([
        metadataSample(1, Infinity),
        metadataSample(2, Infinity, MetadataSchema.emsg),
        metadataSample(3, Infinity),
      ]);
      const cues = retainedCues();
      expect(cueStartTimes(cues)).to.deep.equal([1, 2, 3]);
      expect(cues[0].endTime).to.equal(3);
      expect(cues[1].endTime).to.equal(Infinity);
      expect(cues[2].endTime).to.equal(Infinity);
    });

    it('does not end an unbounded cue with a cue from another SourceBuffer', function () {
      parseSamples([metadataSample(1, Infinity, MetadataSchema.emsg)], 'video');
      parseSamples([metadataSample(2, Infinity, MetadataSchema.emsg)], 'audio');
      expect(retainedCues('video')[0].endTime).to.equal(Infinity);
    });

    it('ends a cue parsed before a later cue at the start of the later cue', function () {
      parseSamples([metadataSample(3, Infinity)]);
      parseSamples([metadataSample(1, Infinity)]);
      const cues = trackCues();
      expect(cues[0].endTime).to.equal(3);
      expect(cues[1].endTime).to.equal(Infinity);
    });

    it('ends the previous cue at the start of a cue parsed between it and the next cue', function () {
      parseSamples([metadataSample(1, Infinity)]);
      parseSamples([metadataSample(3, Infinity)]);
      parseSamples([metadataSample(2, Infinity)]);
      expect(trackCues().map((cue) => cue.endTime)).to.deep.equal([
        2,
        3,
        Infinity,
      ]);
    });

    it('ends every cue of the previous tag at the start of a cue parsed between tags', function () {
      parseSamples([
        metadataSample(1, Infinity, MetadataSchema.audioId3, txxxTag('a')),
        metadataSample(1, Infinity, MetadataSchema.audioId3, txxxTag('b')),
      ]);
      parseSamples([metadataSample(3, Infinity)]);
      parseSamples([metadataSample(2, Infinity)]);
      const cues = trackCues();
      expect(cues[0].endTime).to.equal(2);
      expect(cues[1].endTime).to.equal(2);
    });

    it('does not end a cue at the start of a cue of another type parsed between cues', function () {
      parseSamples([metadataSample(1, Infinity)]);
      parseSamples([metadataSample(3, Infinity)]);
      parseSamples([metadataSample(2, Infinity, MetadataSchema.emsg)]);
      const cues = trackCues();
      expect(cues[0].endTime).to.equal(3);
      expect(cues[1].endTime).to.equal(Infinity);
    });

    it('does not end a cue with a known duration at the start of a cue parsed inside it', function () {
      parseSamples([metadataSample(1, 5)]);
      parseSamples([metadataSample(10, Infinity)]);
      parseSamples([metadataSample(3, Infinity)]);
      expect(trackCues()[0].endTime).to.equal(6);
    });

    it('skips a cue matching one already added at the same time', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      parseSamples([metadataSample(2, 1), metadataSample(3, 1)]);
      expect(cueStartTimes(trackCues())).to.deep.equal([1, 2, 3]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('skips a PRIV cue with matching data at the same time', function () {
      const data = privTag('test', [1, 2, 3]);
      parseSamples([metadataSample(1, 1, MetadataSchema.audioId3, data)]);
      parseSamples([metadataSample(1, 1, MetadataSchema.audioId3, data)]);
      expect(trackCues()).to.have.lengthOf(1);
      expect(retainedCues()).to.have.lengthOf(1);
    });

    it('adds PRIV cues with different data at the same time', function () {
      parseSamples([
        metadataSample(1, 1, MetadataSchema.audioId3, privTag('test', [1, 2])),
        metadataSample(1, 1, MetadataSchema.audioId3, privTag('test', [1, 3])),
      ]);
      expect(trackCues()).to.have.lengthOf(2);
      expect(retainedCues()).to.have.lengthOf(2);
    });

    it('adds cues with different values at the same time', function () {
      parseSamples([
        metadataSample(1, 1, MetadataSchema.audioId3, txxxTag('a')),
        metadataSample(1, 1, MetadataSchema.audioId3, txxxTag('b')),
      ]);
      expect(trackCues()).to.have.lengthOf(2);
      expect(retainedCues()).to.have.lengthOf(2);
    });
  });

  describe('onBufferFlushing', function () {
    it('removes flushed cues from the track and releases them', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1),
        metadataSample(3, 1),
        metadataSample(4, 1),
      ]);
      flush(0, 3, 'audio');
      expect(cueStartTimes(trackCues())).to.deep.equal([3, 4]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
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
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('removes and releases every cue that starts at the beginning of the flushed range', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1, MetadataSchema.audioId3, txxxTag('a')),
        metadataSample(2, 1, MetadataSchema.audioId3, txxxTag('b')),
        metadataSample(2, 1, MetadataSchema.audioId3, txxxTag('c')),
        metadataSample(4, 1),
      ]);
      flush(2, 3, null);
      expect(cueStartTimes(trackCues())).to.deep.equal([1, 4]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('removes and releases cues that were parsed out of order', function () {
      parseSamples([metadataSample(3, 1), metadataSample(4, 1)]);
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      flush(0, 3, null);
      expect(cueStartTimes(trackCues())).to.deep.equal([3, 4]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('keeps cues of video media when the audio buffer is flushed', function () {
      parseSamples([metadataSample(1, 1, MetadataSchema.emsg)], 'video');
      parseSamples([metadataSample(2, 1)], 'audio');
      flush(0, 10, 'audio');
      expect(cueStartTimes(trackCues())).to.deep.equal([1]);
      expect(retainedCues('video')).to.have.ordered.members(trackCues());
      expect(retainedCues('audio')).to.have.lengthOf(0);
    });

    it('removes emsg cues of audio-only media when the audio buffer is flushed', function () {
      parseSamples([metadataSample(1, 1, MetadataSchema.emsg)], 'audio');
      flush(0, 10, 'audio');
      expect(trackCues()).to.have.lengthOf(0);
      expect(retainedCues('audio')).to.have.lengthOf(0);
    });

    it('removes cues of every SourceBuffer when all buffers are flushed', function () {
      parseSamples([metadataSample(1, 1, MetadataSchema.emsg)], 'video');
      parseSamples([metadataSample(2, 1)], 'audio');
      flush(0, Infinity, null);
      expect(trackCues()).to.have.lengthOf(0);
      expect(retainedCues('video')).to.have.lengthOf(0);
      expect(retainedCues('audio')).to.have.lengthOf(0);
    });

    it('releases a flushed cue that was already removed from the track', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      const track = id3TrackController.id3Track.track;
      track.removeCue(track.cues[0]);
      flush(0, 10, null);
      expect(track.cues.length).to.equal(0);
      expect(retainedCues()).to.have.lengthOf(0);
    });

    it('removes flushed cues while the track is disabled', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      const track = id3TrackController.id3Track.track;
      track.mode = 'disabled';
      flush(0, 10, null);
      track.mode = 'hidden';
      expect(track.cues.length).to.equal(0);
      expect(retainedCues()).to.have.lengthOf(0);
    });
  });

  describe('cues evicted by the browser', function () {
    it('does not remove cues when media is appended', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      append('audio', 3, 5);
      expect(cueStartTimes(trackCues())).to.deep.equal([1, 2]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('removes cues before the start of the buffer when new cues are added', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1),
        metadataSample(3, 1),
        metadataSample(4, 1),
      ]);
      append('audio', 3, 5);
      parseSamples([metadataSample(5, 1)]);
      expect(cueStartTimes(trackCues())).to.deep.equal([3, 4, 5]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('keeps cues after the playhead when the buffer starts ahead of it', function () {
      parseSamples([
        metadataSample(1, 1),
        metadataSample(2, 1),
        metadataSample(3, 1),
        metadataSample(4, 1),
      ]);
      append('audio', 4, 2);
      parseSamples([metadataSample(5, 1)]);
      expect(cueStartTimes(trackCues())).to.deep.equal([2, 3, 4, 5]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('keeps new cues that start before the buffer', function () {
      append('audio', 70, 61);
      parseSamples([metadataSample(60, 0.5)]);
      expect(cueStartTimes(trackCues())).to.deep.equal([60]);
      expect(retainedCues()).to.have.ordered.members(trackCues());
    });

    it('keeps cues of other SourceBuffers when new cues are added', function () {
      parseSamples([metadataSample(1, 1, MetadataSchema.emsg)], 'video');
      append('audio', 3, 5);
      parseSamples([metadataSample(5, 1)], 'audio');
      expect(retainedCues('video')).to.have.lengthOf(1);
      expect(cueStartTimes(trackCues())).to.deep.equal([1, 5]);
    });
  });

  describe('onMediaDetaching', function () {
    it('releases all cues when media is detached', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      id3TrackController.onMediaDetaching(Events.MEDIA_DETACHING, {});
      expect(id3TrackController.id3Cues).to.deep.equal({});
    });

    it('keeps cues when media is transferred', function () {
      parseSamples([metadataSample(1, 1), metadataSample(2, 1)]);
      id3TrackController.onMediaDetaching(Events.MEDIA_DETACHING, {
        transferMedia: {},
      });
      expect(retainedCues()).to.have.lengthOf(2);
    });
  });
});
