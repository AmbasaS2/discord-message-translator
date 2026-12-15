import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslationClient } from '@/lib/api/factory';
import { DEFAULT_SETTINGS } from '@/types/settings';
import { surfaceText, isSearchSurface, SurfaceTranslator, canUseCompactText } from './surface-translator';

vi.mock('@/lib/api/factory', () => ({ createTranslationClient: vi.fn() }));

describe('surface translation helpers', () => {
  it('reads only DOM source text, not translation data attributes', () => {
    const element = document.createElement('div');
    element.textContent = 'General  discussion';
    element.setAttribute('data-basa-translation', '일반 토론');
    expect(surfaceText(element)).toBe('General discussion');
  });

  it('identifies search result content independently of ordinary messages', () => {
    const search = document.createElement('div');
    search.className = 'searchResult__fixture';
    const message = document.createElement('div');
    message.id = 'message-content-123';
    search.appendChild(message);
    expect(isSearchSurface(message)).toBe(true);
    expect(isSearchSurface(document.createElement('div'))).toBe(false);
  });
});


describe('compact surface translation', () => {
  const observe = vi.fn();
  const unobserve = vi.fn();
  const translateBatch = vi.fn();
  const settings = { ...DEFAULT_SETTINGS, targetLanguage: 'ko' };
  let surfaces: SurfaceTranslator;

  function visible(element: HTMLElement) {
    surfaces.handleIntersection({ target: element, isIntersecting: true } as unknown as IntersectionObserverEntry);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    translateBatch.mockImplementation(async (texts: string[]) => texts.map(text => '번역 ' + text));
    vi.mocked(createTranslationClient).mockReturnValue({ translateBatch } as unknown as ReturnType<typeof createTranslationClient>);
    surfaces = new SurfaceTranslator({ observe, unobserve } as unknown as IntersectionObserver);
  });
  afterEach(() => {
    surfaces.clear();
    document.body.replaceChildren();
  });

  it('registers individual safe surfaces, never the forum card, combined tag panel, or controls', async () => {
    document.body.innerHTML = `
      <div id="channels"><div class="name_abc" id="nav">General discussion</div></div>
      <section class="titleWrapper_xyz"><h1>Characters<span class="hiddenVisually_xyz">Server</span></h1></section>
      <article class="mainCard_xyz">
        <h3>Bar Simulator</h3>
        <div class="postBody_xyz">
          <div class="messageContent_xyz"><p>First paragraph.</p><p>Second paragraph.</p></div>
          <div class="tagContainer_xyz"><button class="tagPill_xyz"><svg aria-hidden="true"></svg><span id="tag">Simulator</span></button><button class="tagPill_xyz">Human</button></div>
          <img src="image.png"><button id="votes">13</button>
        </div>
      </article>
      <div class="searchResult_xyz"><div id="message-content-1">Search preview</div></div>`;
    surfaces.configure(settings);
    const selected = [...document.querySelectorAll<HTMLElement>('[data-basa-surface]')];
    expect(selected.map(node => [node.getAttribute('data-basa-surface'), surfaceText(node)])).toEqual([
      ['nav', 'General discussion'], ['header', 'Characters'], ['forum-title', 'Bar Simulator'],
      ['forum-body', 'First paragraph. Second paragraph.'], ['tag', 'Simulator'], ['tag', 'Human'], ['search', 'Search preview'],
    ]);
    expect(canUseCompactText(document.querySelector('.postBody_xyz')!)).toBe(false);
    expect(canUseCompactText(document.querySelector('.tagPill_xyz')!)).toBe(false);
    const original = document.body.textContent;
    const images = [...document.querySelectorAll('img, svg, #votes')];
    selected.forEach(visible);
    while (surfaces.hasPending()) await surfaces.process(settings);
    expect(document.body.textContent).toBe(original);
    expect(document.querySelectorAll('[data-basa-translation]')).toHaveLength(selected.length);
    expect([...document.querySelectorAll('img, svg, #votes')]).toEqual(images);
    expect(document.querySelector('.postBody_xyz')?.hasAttribute('data-basa-translation')).toBe(false);
    surfaces.clear();
    expect(document.querySelectorAll('[data-basa-translation], [data-basa-anchor]')).toHaveLength(0);
    expect(document.body.textContent).toBe(original);
  });

  it('keeps linked/media previews intact and rechecks when a previously unsafe wrapper becomes plain text', async () => {
    document.body.innerHTML = '<div class="searchResult_xyz"><div id="message-content-1"><a href="/help">Help</a><img src="emoji.png"></div></div>';
    const node = document.querySelector<HTMLElement>('#message-content-1')!;
    surfaces.configure(settings);
    expect(observe).not.toHaveBeenCalled();
    node.textContent = 'New plain preview';
    surfaces.refreshParent(node);
    visible(node);
    await surfaces.process(settings);
    expect(node.getAttribute('data-basa-translation')).toBe('번역 New plain preview');
  });

  it('cancels obsolete auxiliary requests and re-observes retained previews after a route change', async () => {
    document.body.innerHTML = '<article class="mainCard_xyz"><h3>Old title</h3></article>';
    const node = document.querySelector<HTMLElement>('h3')!;
    let resolveOld!: (value: string[]) => void;
    translateBatch.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    surfaces.configure(settings);
    visible(node);
    const old = surfaces.process(settings);
    await vi.waitFor(() => expect(translateBatch).toHaveBeenCalledTimes(1));
    const signal = translateBatch.mock.calls[0]![4] as AbortSignal;
    surfaces.refreshRoute();
    expect(signal.aborted).toBe(true);
    expect(observe).toHaveBeenCalledTimes(2);
    resolveOld(['오래된 번역']);
    await old;
    expect(node.hasAttribute('data-basa-translation')).toBe(false);
    visible(node);
    await surfaces.process(settings);
    expect(node.getAttribute('data-basa-translation')).toBe('번역 Old title');
  });

  it('handles all visible labels in bounded batches rather than abandoning the overflow', async () => {
    const container = document.createElement('div');
    container.id = 'channels';
    for (let index = 0; index < 70; index++) {
      const name = document.createElement('span');
      name.className = 'name_fixture';
      name.textContent = 'Channel ' + index;
      container.appendChild(name);
    }
    document.body.append(container);
    surfaces.configure(settings);
    [...container.children].forEach(node => visible(node as HTMLElement));
    while (surfaces.hasPending()) await surfaces.process(settings);
    expect(container.querySelectorAll('[data-basa-translation]')).toHaveLength(70);
    expect(translateBatch.mock.calls.every(([texts]) => texts.length <= 6)).toBe(true);
  });
});
