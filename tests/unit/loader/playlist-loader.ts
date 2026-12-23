import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import LevelController from '../../../src/controller/level-controller';
import { Events } from '../../../src/events';
import { LoadStats } from '../../../src/loader/load-stats';
import PlaylistLoader from '../../../src/loader/playlist-loader';
import HlsMock from '../../mocks/hls.mock';
import { multivariantPlaylistWithPathways } from '../controller/level-controller';
import type Hls from '../../../src/hls';
import type { LevelDetails } from '../../../src/loader/level-details';
import type {
  LoaderCallbacks,
  LoaderConfiguration,
  PlaylistLoaderContext,
} from '../../../src/types/loader';

use(sinonChai);

describe('PlaylistLoader tests', function () {
  const sandbox = sinon.createSandbox();
  let hls: Hls; // HlsMock
  let playlistLoader: PlaylistLoader;
  let levelController: LevelController; // level-controller finishes manifest parsing
  let response;

  beforeEach(function () {
    hls = new HlsMock({}) as unknown as Hls;
    playlistLoader = new PlaylistLoader(hls);
    levelController = new LevelController(hls, null);
  });

  afterEach(function () {
    sandbox.restore();
    playlistLoader.destroy();
    levelController.destroy();
  });

  it('handles multivariant playlist loading and parsing (with level-controller) on MANIFEST_LOADING', function () {
    return new Promise<void>((resolve, reject) => {
      const stats = new LoadStats();
      const networkDetails = new Response('ok');
      sinon.stub(playlistLoader as any, 'createInternalLoader').returns({
        load: (
          context: PlaylistLoaderContext,
          config: LoaderConfiguration,
          callback: LoaderCallbacks<PlaylistLoaderContext>,
        ) => {
          expect(context.type).eq('manifest');
          Promise.resolve()
            .then(() => {
              response = { data: multivariantPlaylistWithPathways };
              callback.onSuccess(response, stats, context, networkDetails);
            })
            .catch(reject);
        },
        abort: () => {},
      });

      hls.on(Events.MANIFEST_LOADED, (type, data) => {
        expect(data).includes({
          url: 'http://example.cpm/program.m3u8',
          stats,
          networkDetails,
          captions: undefined,
          sessionData: null,
          sessionKeys: null,
          startTimeOffset: null,
          variableList: null,
        });
        expect(data.levels, 'levels.length').to.have.lengthOf(30);
        expect(data.audioTracks, 'audioTracks.length').to.have.lengthOf(6);
        expect(data.subtitles, 'subtitles.length').to.have.lengthOf(6);
        expect(data.contentSteering, 'contentSteering').to.includes({
          uri: 'http://example.com/manifest.json',
          pathwayId: 'Bar',
        });
        expect(stats.parsing.start, 'parsing.start').to.be.greaterThan(0);
        expect(stats.parsing.end, 'parsing.end').to.be.greaterThanOrEqual(
          stats.parsing.start,
        );

        resolve();
      });

      hls.trigger(Events.MANIFEST_LOADING, {
        url: 'http://example.cpm/program.m3u8',
      });
    });
  });

  it('gives the details of each playlist type one change counter per player', function () {
    const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:1
#EXTINF:6,
segment1.m4s
`;
    const otherLoader = new PlaylistLoader(new HlsMock({}) as unknown as Hls);
    const loaded: LevelDetails[] = [];
    [playlistLoader, otherLoader].forEach((loader) => {
      sandbox
        .stub(loader as any, 'handlePlaylistLoaded')
        .callsFake((details: LevelDetails) => {
          loaded.push(details);
        });
    });
    const load = (loader: PlaylistLoader, type: string, data = media) => {
      (loader as any).handleTrackOrLevelPlaylist(
        { data, url: 'http://example.com/media.m3u8' },
        new LoadStats(),
        { type, url: 'http://example.com/media.m3u8', id: 0, level: 0 },
        null,
        undefined,
      );
      return loaded[loaded.length - 1];
    };
    const level = load(playlistLoader, 'level');
    const otherLevel = load(playlistLoader, 'level');
    const audio = load(playlistLoader, 'audioTrack');
    // A playlist that turns I-frames only keeps the counter of its type
    const iframesLevel = load(
      playlistLoader,
      'level',
      media.replace('#EXTM3U', '#EXTM3U\n#EXT-X-I-FRAMES-ONLY'),
    );
    const otherPlayerLevel = load(otherLoader, 'level');
    otherLoader.destroy();
    expect(level.fragmentTiming).to.be.an('object');
    expect(otherLevel.fragmentTiming).to.equal(level.fragmentTiming);
    expect(iframesLevel.iframesOnly).to.equal(true);
    expect(iframesLevel.fragmentTiming).to.equal(level.fragmentTiming);
    expect(audio.fragmentTiming).to.be.an('object');
    expect(audio.fragmentTiming).to.not.equal(level.fragmentTiming);
    expect(otherPlayerLevel.fragmentTiming).to.be.an('object');
    expect(otherPlayerLevel.fragmentTiming).to.not.equal(level.fragmentTiming);
  });
});
