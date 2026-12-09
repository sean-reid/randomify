import { expect, test } from '@playwright/test';
import { SAMPLE_COVER_BYTES, SAMPLE_FACETS, SAMPLE_SPIN } from './fixtures.js';

test.beforeEach(async ({ page }) => {
  await page.route('**/images/cover/**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/png', body: SAMPLE_COVER_BYTES });
  });
  // Stand in for the API so the UI is exercised deterministically.
  await page.route('**/spin*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(SAMPLE_SPIN),
    });
  });
});

test('shows a song with player and links on load', async ({ page }, testInfo) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'randomify' })).toBeVisible();
  await expect(page.getByTestId('title')).toHaveText(SAMPLE_SPIN.song.title);
  // exact: the artist line, not the visually-hidden "<title> by <artist>" status.
  await expect(page.getByText(SAMPLE_SPIN.song.artist, { exact: true })).toBeVisible();

  // Player surfaces when the song has a preview.
  await expect(page.getByTestId('controls')).toBeVisible();
  await expect(page.getByTestId('playpause')).toBeVisible();
  await expect(page.getByTestId('player-audio')).toBeAttached();
  // Screen-reader status announces the current song.
  await expect(page.getByTestId('status')).toHaveText(
    `${SAMPLE_SPIN.song.title} by ${SAMPLE_SPIN.song.artist}`,
  );

  const links = page.getByTestId('links').getByRole('link');
  await expect(links).toHaveCount(SAMPLE_SPIN.links.length);

  await page.screenshot({
    path: testInfo.outputPath(`result-${testInfo.project.name}.png`),
    fullPage: true,
  });
});

test('shuffle discovers another song', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('title')).toBeVisible();

  let spins = 0;
  await page.route('**/spin*', async (route) => {
    spins += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(SAMPLE_SPIN),
    });
  });

  await page.getByTestId('shuffle').click();
  await expect(page.getByTestId('title')).toBeVisible();
  await expect.poll(() => spins).toBeGreaterThan(0);
});

test('hides the keyboard hint on touch devices', async ({ page }, testInfo) => {
  await page.goto('/');
  await expect(page.getByTestId('title')).toBeVisible();
  const hint = page.getByTestId('hint');
  if (testInfo.project.name === 'mobile') {
    await expect(hint).toBeHidden();
  } else {
    await expect(hint).toBeVisible();
  }
});

test('space toggles play/pause without shuffling', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('title')).toBeVisible();

  let spins = 0;
  await page.route('**/spin*', async (route) => {
    spins += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(SAMPLE_SPIN),
    });
  });

  const paused = () =>
    page.evaluate(() => (document.querySelector('audio') as HTMLAudioElement).paused);

  const before = await paused();
  await page.keyboard.press('Space');
  // Play state flips, and no new song was fetched.
  await expect.poll(paused).toBe(!before);
  expect(spins).toBe(0);
});

test('skips a song with no preview and shows the next playable one', async ({ page }) => {
  // The app is player-first, so a song with no preview is skipped, never shown.
  let n = 0;
  await page.route('**/spin*', async (route) => {
    n += 1;
    const noPreview = n === 1;
    const body = {
      ...SAMPLE_SPIN,
      song: {
        ...SAMPLE_SPIN.song,
        recordingId: noPreview ? 'no-prev-1' : 'good-1',
        title: noPreview ? 'No Preview Song' : 'Good Song',
        previewUrl: noPreview ? null : SAMPLE_SPIN.song.previewUrl,
      },
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });

  await page.goto('/');
  await expect(page.getByTestId('title')).toHaveText('Good Song');
  await expect(page.getByTestId('playpause')).toBeEnabled();
});

test('skips several songs whose previews are dead and shows the next playable one', async ({
  page,
}) => {
  // More 404s than the failed-lookup limit: a missing clip must not count as one.
  await page.route('**/dead-preview*', (route) =>
    route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' }),
  );

  let n = 0;
  await page.route('**/spin*', async (route) => {
    n += 1;
    const dead = n <= 4;
    const body = {
      ...SAMPLE_SPIN,
      song: {
        ...SAMPLE_SPIN.song,
        recordingId: dead ? 'dead-1' : 'good-1',
        title: dead ? 'Dead Song' : 'Good Song',
        previewUrl: dead ? 'https://example.test/dead-preview.mp3' : SAMPLE_SPIN.song.previewUrl,
      },
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });

  await page.goto('/');
  await expect(page.getByTestId('title')).toHaveText('Good Song');
});

test('filtering by genre updates the URL, shows a chip, and refetches filtered', async ({
  page,
}) => {
  await page.route('**/facets*', (route) => route.fulfill({ json: SAMPLE_FACETS }));
  const spinUrls: string[] = [];
  await page.route('**/spin*', async (route) => {
    spinUrls.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(SAMPLE_SPIN),
    });
  });

  await page.goto('/');
  await expect(page.getByTestId('title')).toBeVisible();

  await page.getByTestId('filter-toggle').click();
  await page.getByRole('button', { name: /^Genre/ }).click();
  await page.locator('[data-testid="values-genre"] button', { hasText: 'rock' }).first().click();

  // URL carries the filter (shareable), a chip appears, and a spin ran filtered.
  await expect(page).toHaveURL(/genres=rock/);
  await expect(page.getByTestId('filter-chips')).toContainText('rock');
  await expect.poll(() => spinUrls.some((u) => u.includes('genres=rock'))).toBe(true);
});

test('multi-select ORs within a dimension and ANDs across dimensions', async ({ page }) => {
  await page.route('**/facets*', (route) => route.fulfill({ json: SAMPLE_FACETS }));
  const spinUrls: string[] = [];
  await page.route('**/spin*', async (route) => {
    spinUrls.push(decodeURIComponent(route.request().url()));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(SAMPLE_SPIN),
    });
  });

  await page.goto('/');
  await expect(page.getByTestId('title')).toBeVisible();
  await page.getByTestId('filter-toggle').click();

  await page.getByRole('button', { name: /^Genre/ }).click();
  await page.locator('[data-testid="values-genre"] button', { hasText: 'rock' }).first().click();
  await page.locator('[data-testid="values-genre"] button', { hasText: 'jazz' }).first().click();

  await page.getByRole('button', { name: /^Decade/ }).click();
  await page.locator('[data-testid="values-decade"] button', { hasText: '1980s' }).first().click();

  // Two genres OR'd in one dimension, ANDed with a decade; all in the URL + chips.
  await expect(page).toHaveURL(/genres=rock(%2C|,)jazz/);
  await expect(page).toHaveURL(/decades=1980/);
  await expect(page.getByTestId('filter-chips')).toContainText('jazz');
  await expect(page.getByTestId('filter-chips')).toContainText('1980s');
  await expect
    .poll(() => spinUrls.some((u) => u.includes('genres=rock,jazz') && u.includes('decades=1980')))
    .toBe(true);
});

test('shows a no-match prompt when a filter matches nothing', async ({ page }) => {
  await page.route('**/facets*', (route) => route.fulfill({ json: SAMPLE_FACETS }));
  await page.route('**/spin*', async (route) => {
    // A filtered request matches nothing; an unfiltered one returns the sample.
    const filtered = new URL(route.request().url()).searchParams.has('genres');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(filtered ? { song: null, links: [] } : SAMPLE_SPIN),
    });
  });

  await page.goto('/');
  await expect(page.getByTestId('title')).toBeVisible();

  await page.getByTestId('filter-toggle').click();
  await page.getByRole('button', { name: /^Genre/ }).click();
  await page.locator('[data-testid="values-genre"] button', { hasText: 'rock' }).first().click();

  await expect(page.getByTestId('no-match')).toBeVisible();
  // Clearing filters recovers a normal (unfiltered) song.
  await page.getByTestId('filter-clear').click();
  await expect(page.getByTestId('title')).toBeVisible();
});

test('browse backward and forward through the deck', async ({ page }) => {
  // Distinct songs per spin so navigation is observable.
  let n = 0;
  await page.route('**/spin*', async (route) => {
    n += 1;
    const body = {
      ...SAMPLE_SPIN,
      song: { ...SAMPLE_SPIN.song, recordingId: `rec-${n}`, title: `Song ${n}` },
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });

  await page.goto('/');
  await expect(page.getByTestId('title')).toHaveText('Song 1');
  await expect(page.getByTestId('prev')).toBeDisabled();

  // Next at the front of the deck discovers a fresh song.
  await page.getByTestId('next').click();
  await expect(page.getByTestId('title')).toHaveText('Song 2');

  // Back replays the previous song; forward returns to it (no new fetch).
  await page.getByTestId('prev').click();
  await expect(page.getByTestId('title')).toHaveText('Song 1');
  await page.getByTestId('next').click();
  await expect(page.getByTestId('title')).toHaveText('Song 2');
});

test('shows the card before the cover has loaded', async ({ page }, testInfo) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/images/cover/**', async (route) => {
    await gate;
    await route.fulfill({ status: 200, contentType: 'image/png', body: SAMPLE_COVER_BYTES });
  });
  try {
    await page.goto('/');
    await expect(page.getByTestId('title')).toBeVisible();
    const cover = page.getByTestId('cover-img');
    await expect(cover).toBeAttached();
    await expect(cover).not.toHaveClass(/loaded/);
    await expect(page.getByTestId('cover-thumb')).toBeVisible();
    await expect
      .poll(() =>
        page.getByTestId('cover-thumb').evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await page.screenshot({ path: testInfo.outputPath('cover-pending.png') });
  } finally {
    release();
  }
  await expect(page.getByTestId('cover-img')).toHaveClass(/loaded/);
  const thumbBelowCover = await page
    .getByTestId('cover-thumb')
    .evaluate(
      (el) =>
        !!(
          el.compareDocumentPosition(document.querySelector('[data-testid="cover-img"]')!) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ),
    );
  expect(thumbBelowCover).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('cover-loaded.png') });
});

test('draws no thumb and keeps the initial when the song has none', async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/images/cover/**', async (route) => {
    await gate;
    await route.fulfill({ status: 200, contentType: 'image/png', body: SAMPLE_COVER_BYTES });
  });
  await page.route('**/spin*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...SAMPLE_SPIN, song: { ...SAMPLE_SPIN.song, coverThumbUrl: null } }),
    });
  });
  try {
    await page.goto('/');
    await expect(page.getByTestId('title')).toHaveText(SAMPLE_SPIN.song.title);
    await expect(page.getByTestId('cover-img')).not.toHaveClass(/loaded/);
    await expect(page.getByTestId('cover-thumb')).toHaveCount(0);
    await expect(page.getByTestId('result').getByText('R', { exact: true })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByTestId('cover-img')).toHaveClass(/loaded/);
});

test('preconnects to the API and the Deezer CDNs', async ({ page }) => {
  await page.goto('/');
  const links = page.locator('head link[rel="preconnect"]');
  await expect(links).toHaveCount(3);
  await expect(links.nth(1)).toHaveAttribute('href', 'https://cdn-images.dzcdn.net');
  await expect(links.nth(2)).toHaveAttribute('href', 'https://cdnt-preview.dzcdn.net');
  await expect(links.nth(0)).toHaveAttribute('crossorigin', /.*/);
  await expect(links.nth(0)).toHaveAttribute('href', /^https?:\/\/[^/]+\/?$/);
});

test('shows the initial when the cover fails to load', async ({ page }, testInfo) => {
  await page.route('**/images/cover/**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('/');
  await expect(page.getByTestId('title')).toHaveText(SAMPLE_SPIN.song.title);
  await expect(page.getByTestId('result').getByText('R', { exact: true })).toBeVisible();
  await expect(page.getByTestId('cover-img')).not.toHaveClass(/loaded/);
  await page.waitForTimeout(400);
  await page.screenshot({ path: testInfo.outputPath('cover-failed.png') });
});

test('retries a spin that fails at the network and still shows a song', async ({ page }) => {
  let spins = 0;
  await page.route('**/spin*', (route) => {
    spins += 1;
    return spins === 1 ? route.abort('internetdisconnected') : route.fallback();
  });
  await page.goto('/?genres=rock');
  await expect(page.getByTestId('title')).toHaveText(SAMPLE_SPIN.song.title);
  await expect(page.getByTestId('error')).toHaveCount(0);
  expect(spins).toBeGreaterThan(1);
});

test('shows a readable message when the network stays down', async ({ page }, testInfo) => {
  await page.route('**/spin*', (route) => route.abort('internetdisconnected'));
  await page.goto('/?genres=rock');
  await expect(page.getByTestId('error')).toHaveText(
    'Could not reach randomify. Check your connection and try again.',
  );
  await page.screenshot({
    path: testInfo.outputPath(`network-error-${testInfo.project.name}.png`),
    fullPage: true,
  });
});

test('stops after three failed preview lookups and recovers on the next shuffle', async ({
  page,
}, testInfo) => {
  await page.goto('/');
  await expect(page.getByTestId('title')).toHaveText(SAMPLE_SPIN.song.title);

  let down = true;
  let lookups = 0;
  await page.route('**/preview/*', (route) => {
    lookups += 1;
    return route.fulfill({
      status: down ? 502 : 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '',
    });
  });
  await page.route('**/spin*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...SAMPLE_SPIN,
        song: {
          ...SAMPLE_SPIN.song,
          recordingId: 'proxied-1',
          title: 'Proxied Song',
          previewUrl: 'https://example.test/preview/1',
        },
      }),
    }),
  );

  // The first shuffle plays the song prefetched before the outage.
  await page.getByTestId('shuffle').click();
  await expect(page.getByTestId('prev')).toBeEnabled();
  await expect(page.getByTestId('shuffle')).toBeEnabled();

  await page.getByTestId('shuffle').click();
  await expect(page.getByTestId('error')).toHaveText(
    'Song previews are unavailable right now. Try again in a few minutes.',
  );
  await expect(page.getByTestId('title')).toHaveText(SAMPLE_SPIN.song.title);
  expect(lookups).toBe(3);
  const links = await page.getByTestId('links').boundingBox();
  const notice = await page.getByTestId('error').boundingBox();
  expect(notice!.y).toBeGreaterThan(links!.y + links!.height);
  await page.screenshot({
    path: testInfo.outputPath(`previews-down-${testInfo.project.name}.png`),
    fullPage: true,
  });

  await page.getByTestId('prev').click();
  await expect(page.getByTestId('error')).toHaveCount(0);
  await page.getByTestId('next').click();
  await page.getByTestId('shuffle').click();
  await expect(page.getByTestId('error')).toBeVisible();

  down = false;
  await page.getByTestId('shuffle').click();
  await expect(page.getByTestId('title')).toHaveText('Proxied Song');
  await expect(page.getByTestId('error')).toHaveCount(0);
});
