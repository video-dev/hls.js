import { expect } from 'chai';
import { hlsDefaultConfig } from '../../src/config';
import * as namedExports from '../../src/exports-named';
import type { HlsConfig } from '../../src/config';

describe('Named exports (hls.mjs)', function () {
  // Controllers that can be replaced with config options, and the named export
  // of the default class, so that it can be extended
  const defaultControllers: {
    [K in keyof HlsConfig]?: keyof typeof namedExports;
  } = {
    abrController: 'AbrController',
    audioStreamController: 'AudioStreamController',
    audioTrackController: 'AudioTrackController',
    bufferController: 'BufferController',
    capLevelController: 'CapLevelController',
    cmcdController: 'CMCDController',
    contentSteeringController: 'ContentSteeringController',
    emeController: 'EMEController',
    errorController: 'ErrorController',
    fpsController: 'FPSController',
    gapController: 'GapController',
    id3TrackController: 'ID3TrackController',
    iframeController: 'IFrameController',
    interstitialsController: 'InterstitialsController',
    latencyController: 'LatencyController',
    streamController: 'StreamController',
    subtitleStreamController: 'SubtitleStreamController',
    subtitleTrackController: 'SubtitleTrackController',
    timelineController: 'TimelineController',
  };

  Object.keys(defaultControllers).forEach((configKey) => {
    const exportName = defaultControllers[configKey];
    it(`exports the default ${configKey} class as ${exportName}`, function () {
      expect(namedExports[exportName]).to.be.a('function');
      expect(namedExports[exportName]).to.equal(hlsDefaultConfig[configKey]);
    });
  });
});
