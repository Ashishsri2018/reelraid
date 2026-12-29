import test from 'node:test';
import assert from 'node:assert/strict';
import { epCode, fmtDate, progressLabel, resumeTarget, watchTargetFor } from '../public/js/ui.js';

test('fmtDate treats YYYY-MM-DD as a local calendar date and rejects impossible dates', () => {
  const expected = new Date(2024, 0, 15).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
  assert.equal(fmtDate('2024-01-15'), expected);
  assert.equal(fmtDate('2024-02-30'), '');
  assert.equal(fmtDate('2024-13-01'), '');
  assert.equal(fmtDate('not a date'), '');
  assert.equal(fmtDate(''), '');
  assert.ok(fmtDate('2024-01-15T10:20:30Z').includes('2024'));
});

test('season 0 specials are preserved in resume targets and labels', () => {
  const special = {
    type: 'series',
    progress: { season: 0, episode: 2, position: 10, percent: 10, duration: 100 },
  };
  assert.deepEqual(resumeTarget(special), {
    season: 0,
    episode: 2,
    position: 10,
    percent: 10,
  });
  assert.equal(progressLabel(special), 'Special 2');
  const target = watchTargetFor(special);
  assert.equal(target.season, 0);
  assert.equal(target.episode, 2);
  assert.equal(target.label, `Resume · ${epCode(0, 2)}`);
  assert.equal(target.label, 'Resume · Special 2');

  // Series with no progress prefers a regular season over specials.
  const withSpecials = {
    type: 'series',
    seasons: [
      { season: 0, episodeCount: 3 },
      { season: 1, episodeCount: 8 },
    ],
    episodes: [{ episode: 1 }],
  };
  assert.deepEqual(watchTargetFor(withSpecials), {
    season: 1,
    episode: 1,
    label: 'Watch S1 E1',
  });

  // A specials-only series still opens its specials instead of inventing season 1.
  const specialsOnly = {
    type: 'series',
    seasons: [{ season: 0, episodeCount: 3 }],
    episodes: [{ episode: 5 }],
  };
  assert.deepEqual(watchTargetFor(specialsOnly), {
    season: 0,
    episode: 5,
    label: 'Watch Special 5',
  });
});
