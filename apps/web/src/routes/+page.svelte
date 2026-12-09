<script lang="ts">
  import { onDestroy } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import {
    filtersToParams,
    parseFilters,
    PLATFORM_BY_ID,
    type Song,
    type SpinFilters,
    type SpinResponse,
  } from '@randomify/shared';
  import { spin } from '#lib/api.js';
  import { checkPreview, MAX_PREVIEW_FAILURES, PREVIEWS_DOWN_MESSAGE } from '#lib/preview.js';
  import { RecentArtists } from '#lib/recent.js';
  import FilterBar from '#lib/FilterBar.svelte';

  // Covers already decoded this session; not reactive, read through `coverShown`.
  const decodedCovers = new Set<string>();
  let coverLoadedUrl = $state<string | null>(null);

  // A deck of spun songs: you walk back through ones you heard (left) and
  // forward to discover new ones (right). `index` is the current position.
  let history = $state<SpinResponse[]>([]);
  let index = $state(-1);
  let loading = $state(false);
  let error = $state<string | null>(null);
  // Set when active filters match no song; distinct from an error so the UI can
  // prompt to loosen filters rather than show a failure.
  let noMatch = $state(false);

  // Active filters come from the URL query string, so a filtered shuffle is
  // shareable and bookmarkable. The FilterBar writes them via goto(); here we
  // only read them and react.
  const filters = $derived(parseFilters((key) => page.url.searchParams.get(key)));
  const filterKey = $derived(JSON.stringify(filters));
  let lastFilterKey: string | undefined;
  // Monotonic id so a superseded discover (filters changed mid-flight) can detect
  // it is stale and neither commit its song nor clear the loading flag.
  let runToken = 0;
  let playing = $state(false);
  let playerError = $state(false);
  let audioEl = $state<HTMLAudioElement>();

  // Safari blocks a play() that is not inside a user gesture, so the first
  // gesture primes the element (a muted play/pause) to bless later autoplay.
  let primed = false;

  // Bumped on every song change / pause so a late play()/fade promise from a
  // previous track can detect it is stale and bail instead of fighting volume.
  let playToken = 0;
  // Cap the deck so a long session does not grow history unbounded.
  const HISTORY_CAP = 60;

  const recent = new RecentArtists();
  let prefetched: Promise<SpinResponse | null> | null = null;

  const current = $derived(index >= 0 ? (history[index] ?? null) : null);
  const song = $derived(current?.song ?? null);
  const coverShown = $derived(
    !!song?.coverArtUrl &&
      (decodedCovers.has(song.coverArtUrl) || coverLoadedUrl === song.coverArtUrl),
  );
  const canPrev = $derived(index > 0);

  // Concise screen-reader status: announced on song change / error, instead of
  // making the whole card a live region (which re-reads everything each spin).
  const status = $derived(
    song ? `${song.title} by ${song.artist}${playerError ? ', preview unavailable' : ''}` : '',
  );

  let fadeTimer: ReturnType<typeof setInterval> | undefined;

  function prefersReducedMotion(): boolean {
    return (
      typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  /** Ramp the audio volume toward `target`; pause once it reaches silence. */
  function fadeTo(target: number, ms = 300): void {
    const el = audioEl;
    if (!el) return;
    clearInterval(fadeTimer);
    if (prefersReducedMotion()) {
      el.volume = target;
      if (target === 0) el.pause();
      return;
    }
    const start = el.volume;
    const steps = 15;
    let i = 0;
    fadeTimer = setInterval(() => {
      i += 1;
      el.volume = Math.max(0, Math.min(1, start + (target - start) * (i / steps)));
      if (i >= steps) {
        clearInterval(fadeTimer);
        if (target === 0) el.pause();
      }
    }, ms / steps);
  }

  /** Play from silence and fade in; restore volume if autoplay is blocked.
   * Captures the current token so a late resolve on a superseded track no-ops. */
  function playFadeIn(): void {
    const el = audioEl;
    if (!el) return;
    const token = playToken;
    el.volume = 0;
    el.play().then(
      () => {
        if (token === playToken) fadeTo(1);
      },
      () => {
        if (token !== playToken) return;
        el.volume = 1;
        playing = false;
      },
    );
  }

  /**
   * Prime the audio element inside a user gesture (a silent play/pause) so that
   * later script-initiated autoplay is permitted, notably on Safari. No-op once
   * primed or once any real playback has started.
   */
  function unlockAudio(): void {
    const el = audioEl;
    if (primed || !el) return;
    primed = true;
    const wasMuted = el.muted;
    el.muted = true;
    Promise.resolve(el.play())
      .then(() => {
        el.pause();
        el.muted = wasMuted;
      })
      .catch(() => {
        el.muted = wasMuted;
        primed = false;
      });
  }

  /** Run a navigation action from a user gesture, priming audio first. */
  function go(action: () => void): void {
    unlockAudio();
    action();
  }

  /** A committed (preflighted) preview failed at play time - rare, e.g. it went
   * unavailable since. Hide the player; never flash/skip. */
  function onPreviewError(): void {
    playing = false;
    if (song?.previewUrl) playerError = true;
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Fetch and decode a cover in the background; failures are ignored. */
  async function primeCover(url: string | null): Promise<void> {
    if (!url || typeof Image === 'undefined') return;
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
      decodedCovers.add(url);
    } catch {
      // A failed cover stays out of decodedCovers; the initial shows instead.
    }
  }

  /**
   * Discover a fresh song: drop any forward history, append, move to it. A
   * candidate whose preview won't play is skipped before it is ever shown (no
   * flash, no entry in history), trying a few more before giving up.
   */
  async function discover(restart = false): Promise<void> {
    // A restart (filter change) supersedes an in-flight discover rather than
    // bailing on the loading guard; a normal shuffle still no-ops while loading.
    if (loading && !restart) return;
    const token = ++runToken;
    // If a resolved request belongs to a superseded run (e.g. filters changed
    // mid-flight), drop it instead of committing a stale, wrong-filter song.
    const stale = (): boolean => token !== runToken;
    loading = true;
    error = null;
    noMatch = false;
    try {
      let result: SpinResponse | null = null;
      let failures = 0;
      for (let attempt = 0; attempt < 6 && !result; attempt += 1) {
        const candidate = await (prefetched ?? spin(recent, filters));
        if (stale()) return;
        prefetched = null;
        // A null candidate means the active filters match nothing: a legitimate
        // empty result, so stop retrying and prompt to loosen filters.
        if (!candidate) {
          noMatch = true;
          return;
        }
        const url = candidate.song.previewUrl;
        // Only commit a song we can actually play: it must have a preview and it
        // must load. The cover loads alongside but never gates the card.
        const priming = primeCover(candidate.song.coverArtUrl);
        const preview = url ? await checkPreview(url) : 'dead';
        const playable = preview === 'live';
        if (playable) await Promise.race([priming, delay(80)]);
        if (stale()) return;
        if (playable) {
          result = candidate;
        } else {
          if (preview === 'failed') {
            failures += 1;
            if (failures >= MAX_PREVIEW_FAILURES) {
              error = PREVIEWS_DOWN_MESSAGE;
              return;
            }
          } else {
            recent.add(candidate.song.artistId);
          }
          prefetched = spin(recent, filters);
        }
      }
      if (!result) {
        error = 'Could not find a playable song. Try shuffling again.';
        return;
      }
      const deck = [...history.slice(0, index + 1), result];
      history = deck.length > HISTORY_CAP ? deck.slice(deck.length - HISTORY_CAP) : deck;
      index = history.length - 1;
      recent.add(result.song.artistId);
      // Warm the next spin and preload its cover so the next discover is instant.
      const warm = spin(recent, filters);
      prefetched = warm;
      void warm.then((r) => r && primeCover(r.song.coverArtUrl));
    } catch (e) {
      if (!stale()) error = e instanceof Error ? e.message : 'Something went wrong.';
    } finally {
      // Only the current run owns the loading flag; a superseded run leaves it set
      // for the run that replaced it.
      if (!stale()) loading = false;
    }
  }

  /** Reset the deck and discover under the current filters. Runs on first mount
   * and whenever the URL filters change, so switching filters starts a fresh
   * deck (the old songs may not match) and a stale prefetch is discarded. */
  function restartForFilters(): void {
    history = [];
    index = -1;
    prefetched = null;
    void discover(true);
  }

  /** Clear all filters (used from the no-match prompt), which restarts discovery.
   * The prompt (and its button) is about to unmount, so move focus somewhere
   * stable instead of losing it to the body. */
  function clearFilters(): void {
    void goto(page.url.pathname, { reset: false });
    if (typeof document !== 'undefined') {
      (document.querySelector('[data-testid="shuffle"]') as HTMLElement | null)?.focus();
    }
  }

  /** Write the filter set into the URL; the filter effect then re-discovers. */
  function applyFilters(next: SpinFilters): void {
    const query = new URLSearchParams(filtersToParams(next)).toString();
    void goto(query ? `?${query}` : page.url.pathname, { reset: false });
  }

  /** Forward in the deck, or discover a fresh song when at the front. */
  function next(): void {
    if (index < history.length - 1) {
      error = null;
      index += 1;
    } else void discover();
  }

  function prev(): void {
    if (!canPrev) return;
    error = null;
    index -= 1;
  }

  function togglePlay(): void {
    if (!audioEl || !song?.previewUrl || playerError) return;
    if (audioEl.paused) playFadeIn();
    else {
      playToken += 1; // a pending play() must not re-start after a manual pause
      fadeTo(0, 200);
    }
  }

  // Autoplay each new song's preview with a short fade-in. Re-runs when the song
  // changes. The first page load has no user gesture, so autoplay may be blocked
  // by the browser; that is fine: it stays paused with the play affordance shown.
  $effect(() => {
    const url = song?.previewUrl ?? null;
    song?.recordingId;
    if (!audioEl) return;
    playToken += 1; // new track: supersede any in-flight play()/fade
    playerError = false;
    if (url) playFadeIn();
    else audioEl.pause();
  });

  onDestroy(() => clearInterval(fadeTimer));

  let touchX = 0;
  let touchY = 0;
  let touchAt = 0;
  function onTouchStart(event: TouchEvent): void {
    const t = event.changedTouches[0];
    touchX = t.clientX;
    touchY = t.clientY;
    touchAt = event.timeStamp;
  }
  function onTouchEnd(event: TouchEvent): void {
    const t = event.changedTouches[0];
    const dx = t.clientX - touchX;
    const dy = t.clientY - touchY;
    const dt = event.timeStamp - touchAt;
    // A deliberate horizontal flick: far enough, mostly horizontal, and quick
    // enough that a slow drag / text-selection / press does not navigate.
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
      unlockAudio();
      if (dx < 0) next();
      else prev();
    }
  }

  function onKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable)
      return;
    // When a control (a filter button, chip, or player control) is focused, let
    // its native behavior handle the key: Space/Enter activate it, and arrows are
    // for moving within the controls, not shuffling the song out from under them.
    if (target?.tagName === 'BUTTON') return;
    if (event.code === 'Space') {
      event.preventDefault();
      unlockAudio();
      togglePlay();
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      go(next);
    } else if (event.code === 'ArrowLeft') {
      event.preventDefault();
      go(prev);
    }
  }

  // Genres are intentionally not surfaced yet: MusicBrainz only tags ~half the
  // release groups, so the line was blank too often. Show just the year until
  // there is a better genre source. Genre data is still stored on the song.
  function meta(s: Song): string {
    return s.year ? String(s.year) : '';
  }

  function initial(s: Song): string {
    return s.artist.trim().charAt(0).toUpperCase() || '?';
  }

  /** Defense-in-depth: never render a non-https link href from corpus data. */
  function safeUrl(url: string): string {
    return url.startsWith('https://') ? url : '#';
  }

  // Drives the first discovery and re-discovery on any filter change. Reading
  // filterKey registers the dependency; the guard makes it fire once per change.
  $effect(() => {
    if (filterKey === lastFilterKey) return;
    lastFilterKey = filterKey;
    restartForFilters();
  });
</script>

<svelte:window onkeydown={onKeydown} />

<main>
  <header>
    <h1>randomify</h1>
    <p class="tagline">Shuffle everything.</p>
  </header>

  {#snippet playIcon()}
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
  {/snippet}
  {#snippet pauseIcon()}
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 5h4v14H6zM14 5h4v14h-4z" fill="currentColor" />
    </svg>
  {/snippet}
  {#snippet prevIcon()}
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M15 5l-7 7 7 7"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  {/snippet}
  {#snippet nextIcon()}
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M9 5l7 7-7 7"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  {/snippet}

  {#snippet errorNotice(message: string)}
    <p class="error" role="alert" data-testid="error">{message}</p>
  {/snippet}

  {#snippet coverArt(song: Song)}
    {#key song.recordingId}
      <span>{initial(song)}</span>
      {#if song.coverThumbUrl}
        <img
          class="cover-thumb"
          src={song.coverThumbUrl}
          alt=""
          aria-hidden="true"
          data-testid="cover-thumb"
        />
      {/if}
      {#if song.coverArtUrl}
        <img
          class="cover-full"
          class:loaded={coverShown}
          src={song.coverArtUrl}
          alt=""
          data-testid="cover-img"
          onload={() => (coverLoadedUrl = song.coverArtUrl)}
        />
      {/if}
    {/key}
  {/snippet}

  <p class="sr-only" aria-live="polite" data-testid="status">{status}</p>

  <section class="stage">
    {#if current}
      {@const song = current.song}
      <article
        class="card"
        data-testid="result"
        ontouchstart={onTouchStart}
        ontouchend={onTouchEnd}
      >
        {#if song.previewUrl}
          <button
            class="cover cover-btn"
            onclick={togglePlay}
            aria-pressed={playing}
            aria-label={playing ? 'Pause preview' : 'Play preview'}
            data-testid="cover-toggle"
          >
            {@render coverArt(song)}
            <span class="play-overlay" class:playing aria-hidden="true">
              {@render (playing ? pauseIcon : playIcon)()}
            </span>
          </button>
        {:else}
          <div class="cover" aria-hidden="true">
            {@render coverArt(song)}
          </div>
        {/if}

        <h2 class="title" data-testid="title">{song.title}</h2>
        <p class="artist">{song.artist}</p>
        {#if meta(song)}
          <p class="meta">{meta(song)}</p>
        {/if}

        <div class="controls" data-testid="controls">
          <button
            class="ctrl"
            onclick={() => go(prev)}
            disabled={!canPrev}
            aria-label="Previous song"
            data-testid="prev"
          >
            {@render prevIcon()}
          </button>
          <button
            class="ctrl play"
            onclick={togglePlay}
            disabled={!song.previewUrl || playerError}
            aria-label={playing ? 'Pause' : 'Play'}
            data-testid="playpause"
          >
            {@render (playing ? pauseIcon : playIcon)()}
          </button>
          <button class="ctrl" onclick={() => go(next)} aria-label="Next song" data-testid="next">
            {@render nextIcon()}
          </button>
        </div>

        <ul class="links" data-testid="links">
          {#each current.links as link (link.platform)}
            <li>
              <a
                href={safeUrl(link.url)}
                target="_blank"
                rel="noopener noreferrer"
                title={link.kind === 'search_fallback'
                  ? `Search on ${PLATFORM_BY_ID[link.platform].name}`
                  : `Play on ${PLATFORM_BY_ID[link.platform].name}`}
              >
                {PLATFORM_BY_ID[link.platform].name}
              </a>
            </li>
          {/each}
        </ul>
      </article>
      {#if error}
        {@render errorNotice(error)}
      {/if}
    {:else if noMatch}
      <div class="notice" role="status" data-testid="no-match">
        <p>No songs match these filters.</p>
        <button class="linklike" onclick={clearFilters}>Clear filters</button>
      </div>
    {:else if error}
      {@render errorNotice(error)}
    {:else}
      <div class="card placeholder" aria-hidden="true">
        <div class="cover"></div>
        <div class="line wide"></div>
        <div class="line"></div>
      </div>
    {/if}
  </section>

  <audio
    bind:this={audioEl}
    src={song?.previewUrl ?? undefined}
    onplay={() => {
      playing = true;
      primed = true;
    }}
    onpause={() => (playing = false)}
    onended={() => {
      playing = false;
      // Advance on natural end of a real clip. Guard against a degenerate
      // finite-but-tiny source driving a runaway skip; a NaN/unknown duration
      // that still fired `ended` is treated as a real end (don't dead-end).
      const d = audioEl?.duration ?? 0;
      if (audioEl && (!Number.isFinite(d) || d >= 5)) next();
    }}
    onerror={onPreviewError}
    preload="metadata"
    data-testid="player-audio"
  ></audio>

  <FilterBar {filters} onChange={applyFilters} />

  <button
    class="shuffle"
    onclick={() => go(discover)}
    disabled={loading}
    data-testid="shuffle"
    aria-label="Shuffle to a new song"
  >
    {loading ? 'Finding a song' : 'Shuffle'}
  </button>

  <p class="hint" data-testid="hint">
    <kbd>space</kbd> play · <kbd>←</kbd> <kbd>→</kbd> browse
  </p>
</main>

<style>
  main {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.75rem;
    max-width: var(--maxw);
    margin: 0 auto;
    padding: clamp(2rem, 6vh, 4.5rem) 1.25rem 3rem;
    min-height: 100svh;
  }

  header {
    text-align: center;
  }

  h1 {
    margin: 0;
    font-family: var(--font-display);
    font-weight: 600;
    font-size: clamp(1.7rem, 6vw, 2.3rem);
    letter-spacing: -0.02em;
  }

  .tagline {
    margin: 0.4rem 0 0;
    color: var(--ink-soft);
    font-size: 0.98rem;
  }

  .stage {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  /* Visually hidden but available to screen readers (the live status node). */
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .card {
    width: 100%;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 1.75rem 1.5rem 1.5rem;
    text-align: center;
    box-shadow: 0 1px 2px rgba(20, 20, 20, 0.04);
    /* Allow vertical scroll; horizontal is our swipe-to-navigate gesture. */
    touch-action: pan-y;
  }

  .cover {
    width: 132px;
    height: 132px;
    margin: 0 auto 1.25rem;
    border-radius: 10px;
    background: var(--bg);
    border: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    position: relative;
  }

  .cover-thumb {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    filter: blur(6px);
    transform: scale(1.12);
  }

  .cover-full {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity 0.15s ease;
  }

  .cover-full.loaded {
    opacity: 1;
  }

  .cover span {
    font-family: var(--font-display);
    font-size: 3rem;
    color: var(--ink-soft);
  }

  .cover-btn {
    appearance: none;
    padding: 0;
    position: relative;
    cursor: pointer;
  }

  .play-overlay {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #fafafa;
    background: rgba(20, 20, 20, 0.28);
    opacity: 0;
    transition: opacity 0.15s ease;
  }

  .play-overlay :global(svg) {
    width: 40px;
    height: 40px;
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45));
  }

  /* Paused: keep the play triangle visible so it reads as playable. */
  .play-overlay:not(.playing) {
    opacity: 1;
    background: rgba(20, 20, 20, 0.16);
  }

  .cover-btn:hover .play-overlay,
  .cover-btn:focus-visible .play-overlay {
    opacity: 1;
  }

  .cover-btn:focus-visible {
    outline: 2px solid var(--ink);
    outline-offset: 3px;
  }

  .controls {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.85rem;
    margin-top: 1.4rem;
  }

  .ctrl {
    appearance: none;
    background: transparent;
    border: 1px solid var(--line);
    border-radius: 999px;
    width: 2.5rem;
    height: 2.5rem;
    color: var(--ink);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition:
      border-color 0.15s ease,
      background 0.15s ease,
      opacity 0.15s ease;
  }

  .ctrl :global(svg) {
    width: 18px;
    height: 18px;
  }

  .ctrl:hover:not(:disabled) {
    border-color: var(--ink);
    background: var(--bg);
  }

  .ctrl:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .ctrl:focus-visible {
    outline: 2px solid var(--ink);
    outline-offset: 2px;
  }

  .ctrl.play {
    width: 3rem;
    height: 3rem;
    background: var(--accent);
    border-color: var(--accent);
    color: #fafafa;
  }

  .ctrl.play :global(svg) {
    width: 22px;
    height: 22px;
  }

  audio {
    display: none;
  }

  .title {
    margin: 0;
    font-size: 1.5rem;
    font-weight: 600;
    letter-spacing: -0.01em;
    line-height: 1.2;
  }

  .artist {
    margin: 0.35rem 0 0;
    font-size: 1.05rem;
    color: var(--ink);
  }

  .meta {
    margin: 0.3rem 0 0;
    font-size: 0.85rem;
    color: var(--ink-soft);
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .links {
    list-style: none;
    margin: 1.5rem 0 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.5rem;
  }

  .links a {
    display: inline-block;
    padding: 0.45rem 0.8rem;
    border: 1px solid var(--line);
    border-radius: 999px;
    font-size: 0.85rem;
    color: var(--ink);
    text-decoration: none;
    transition:
      border-color 0.15s ease,
      background 0.15s ease;
  }

  .links a:hover {
    border-color: var(--ink);
    background: var(--bg);
  }

  .placeholder .line {
    height: 0.95rem;
    border-radius: 6px;
    background: var(--bg);
    margin: 0.6rem auto 0;
    width: 45%;
  }

  .placeholder .line.wide {
    width: 70%;
    height: 1.3rem;
  }

  .error {
    color: #8a2b2b;
    font-size: 0.95rem;
    text-align: center;
  }

  .notice {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    color: var(--ink-soft);
    font-size: 0.95rem;
    text-align: center;
  }

  .linklike {
    appearance: none;
    border: none;
    background: none;
    padding: 0;
    color: var(--ink);
    font: inherit;
    text-decoration: underline;
    cursor: pointer;
  }
  .linklike:hover {
    color: var(--ink-soft);
  }

  .shuffle {
    appearance: none;
    border: none;
    background: var(--accent);
    color: #fafafa;
    font-size: 1.05rem;
    font-weight: 500;
    padding: 0.85rem 2.4rem;
    border-radius: 999px;
    cursor: pointer;
    transition:
      transform 0.12s ease,
      opacity 0.15s ease;
  }

  .shuffle:hover:not(:disabled) {
    transform: translateY(-1px);
  }

  .shuffle:active:not(:disabled) {
    transform: translateY(0);
  }

  .shuffle:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .shuffle:focus-visible {
    outline: 2px solid var(--ink);
    outline-offset: 3px;
  }

  .hint {
    margin: 0;
    color: var(--ink-soft);
    font-size: 0.85rem;
  }

  /* No physical keyboard on touch devices, so the space-key hint is noise. */
  @media (hover: none) and (pointer: coarse) {
    .hint {
      display: none;
    }
  }
</style>
