import Phaser from 'phaser';
import type { Brain } from './brain/brain';
import { RemoteBrain } from './brain/remote';
import { RogueBrain } from './brain/rogue';
import { StubBrain } from './brain/stub';
import { HqScene } from './scene/HqScene';

const brains: Record<string, Brain> = {
  stub: new StubBrain(),
  rogue: new RogueBrain(),
  remote: new RemoteBrain(import.meta.env.VITE_BRAIN_URL ?? '/brain/decide'),
};

const requested = new URLSearchParams(location.search).get('brain') ?? 'stub';
const brainId = requested in brains ? requested : 'stub';

new Phaser.Game({
  type: Phaser.AUTO,
  parent: 'game',
  width: 960,
  height: 540,
  backgroundColor: '#0b0f14',
  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
  scene: new HqScene(brains, brainId),
});
