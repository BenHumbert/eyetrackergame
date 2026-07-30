/**
 * exercises/index.js — The 7 exercises the child sees, mapped onto the 4 engines,
 * plus a factory that builds a configured exercise instance.
 */

import { EXERCISES } from '../config.js';
import { SmoothPursuit } from './smoothPursuit.js';
import { Saccades } from './saccades.js';
import { FourSquare } from './fourSquare.js';
import { PencilPushups } from './pencilPushups.js';

export const MENU = [
  { key: 'pursuit-h', engine: 'smoothPursuit', variant: 'horizontal', label: 'Horizontal Smooth Pursuit', sprite: 'butterfly', icon: '↔️', blurb: 'Track the butterfly side to side' },
  { key: 'pursuit-v', engine: 'smoothPursuit', variant: 'vertical', label: 'Vertical Smooth Pursuit', sprite: 'balloon', icon: '↕️', blurb: 'Follow the balloon up and down' },
  { key: 'pursuit-d', engine: 'smoothPursuit', variant: 'diagonal', label: 'Diagonal Smooth Pursuit', sprite: 'comet', icon: '⤢', blurb: 'Chase the comet across the sky' },
  { key: 'sacc-h', engine: 'saccades', variant: 'horizontal', label: 'Horizontal Saccades', sprite: 'star', icon: '⇄', blurb: 'Snap between two stars, left & right' },
  { key: 'sacc-v', engine: 'saccades', variant: 'vertical', label: 'Vertical Saccades', sprite: 'star', icon: '⇅', blurb: 'Snap between two stars, up & down' },
  { key: 'foursquare', engine: 'fourSquare', variant: 'default', label: '4-Square Saccades', sprite: 'frog', icon: '⬛', blurb: 'Jump to whichever corner lights up' },
  { key: 'pencil', engine: 'pencilPushups', variant: 'default', label: 'Pencil Pushups', sprite: 'fish', icon: '✏️', blurb: 'Bring a real pencil toward your nose' },
];

const ENGINES = {
  smoothPursuit: SmoothPursuit,
  saccades: Saccades,
  fourSquare: FourSquare,
  pencilPushups: PencilPushups,
};

export function menuItem(key) {
  return MENU.find((m) => m.key === key) || null;
}

/** Unique leaderboard/grouping key for an exercise (engine + variant). */
export function exerciseKey(engine, variant) {
  return variant && variant !== 'default' ? `${engine}:${variant}` : engine;
}

export function createExercise(item, { geom, difficulty, viewport }) {
  const Engine = ENGINES[item.engine];
  if (!Engine) throw new Error(`No engine for ${item.engine}`);
  const settings = { ...EXERCISES[item.engine].difficulty[difficulty] };
  return new Engine({
    engine: item.engine,
    variant: item.variant,
    sprite: item.sprite,
    geom,
    difficulty,
    settings,
    viewport,
  });
}
