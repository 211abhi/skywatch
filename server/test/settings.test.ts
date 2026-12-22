import { expect, it } from 'vitest';
import { DEFAULTS, PipelineSchema } from '../src/settings.js';

it('has valid defaults that delete nothing', () => {
  expect(PipelineSchema.parse(DEFAULTS)).toEqual(DEFAULTS);
  expect([DEFAULTS.keepQuietDays, DEFAULTS.keepEventDays, DEFAULTS.keepVideoDays, DEFAULTS.keepChatDays, DEFAULTS.maxStorageGb]).toEqual([null, null, null, null, null]);
});

it('changes only what is sent and refuses nonsense', () => {
  const partial = PipelineSchema.partial();
  expect(partial.parse({ keepQuietDays: 7 })).toEqual({ keepQuietDays: 7 });
  for (const bad of [{ keepQuietDays: 0 }, { keepEventDays: -1 }, { maxStorageGb: 0 }, { fps: 0 }, { fps: 2.5 }, { timezone: 'Mars' }, { keepQuitDays: 7 }]) {
    expect(partial.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  }
});
