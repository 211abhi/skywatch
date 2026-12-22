import { expect, it } from 'vitest';
import { parseVideoInfo } from '../src/pipeline/videoinfo.js';

const video = { codec_type: 'video', codec_name: 'h264', width: 3840, height: 2160, avg_frame_rate: '30000/1001' };

it('reads size, rate, camera, place and date', () => {
  expect(parseVideoInfo({
    streams: [{ codec_type: 'audio' }, video],
    format: { duration: '7.53', size: '16864580', tags: {
      location: '+37.2418-080.4163+641.562988/', 'com.apple.quicktime.make': 'Apple', 'com.apple.quicktime.model': 'iPhone 15',
      'com.apple.quicktime.creationdate': '2026-06-01T19:30:00-0400', creation_time: '2026-06-02T00:00:00Z' } },
  })).toEqual({
    recordedAt: '2026-06-01T23:30:00.000Z', width: 3840, height: 2160, fps: 29.97, codec: 'h264', durationS: 7.53, bytes: 16864580,
    camera: 'Apple iPhone 15', lat: 37.2418, lon: -80.4163, alt: 641.562988,
  });
});

it('ignores dates from unset clocks, empty places and nonsense', () => {
  for (const creation_time of ['1904-01-01T00:00:00Z', '1970-01-01T00:00:00Z', '2999-01-01T00:00:00Z', 'soon']) {
    expect(parseVideoInfo({ format: { tags: { creation_time, location: '+00.0000+000.0000/' } } }), creation_time).toEqual({});
  }
  expect(parseVideoInfo({})).toEqual({});
});

it('turns the size of videos filmed upright', () => {
  expect(parseVideoInfo({ streams: [{ ...video, side_data_list: [{ rotation: -90 }] }] })).toMatchObject({ width: 2160, height: 3840 });
});
