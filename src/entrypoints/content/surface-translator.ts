import { createTranslationClient } from '@/lib/api/factory';
import type { Settings } from '@/types/settings';
import { incomingCacheScope } from '@/lib/utils/cache-scope';
import { validateTranslation } from '@/lib/utils/translation-validation';

const NAV = '#channels [class*="name_"], [data-list-item-id^="channels___"] [class*="name_"], [data-list-id*="channels"] [class*="name_"]';
const FORUM_TITLE = '[class*="mainCard"] h3, [class*="mainCard"] [class*="postTitleText"], [class*="mainCard"] [class*="threadTitle"]';
const FORUM_BODY = '[class*="mainCard"] [class*="postBody"] [class*="messageContent"], [class*="mainCard"] [class*="postBody"] [class*="markup"], [class*="mainCard"] [class*="contentPreview"] [class*="messageContent"], [class*="mainCard"] [class*="contentPreview"] [class*="markup"], [class*="mainCard"] [class*="postBody"]';
const FORUM_TAG = '[class*="tagPill"] [class*="tagLabel"], [class*="tagPill"] [class*="tagText"], [class*="tagPill"] [class*="tagName"], [class*="tagPill"] span, [class*="tagPill"], [class*="mainCard"] [class*="tags"] [class*="pill_"] span, [class*="mainCard"] [class*="tags"] [class*="pill_"]';
const HEADER = '[class*="titleWrapper"] h1, [class*="titleWrapper"] h1 span, [class*="titleWrapper"] [class*="channelName"], section[class*="title"][class*="container"] [class*="topic"]';
const SEARCH = '[class*="searchResult"] [id^="message-content-"], [class*="searchResult"] [class*="messageContent"]';
const MARK = 'data-basa-surface';
const TRANSLATION = 'data-basa-translation';
const BATCH_SIZE = 6;
const CACHE_LIMIT = 256;
const HIDDEN = '[hidden], [class*="hiddenVisually"], [class*="visuallyHidden"], [class*="srOnly"]';
const MIXED_CONTENT = 'a, button, input, textarea, select, [role="button"], [role="link"], [role="checkbox"], [role="menuitem"], img, svg, video, audio, canvas, iframe, pre, code, [class*="tagPill"], [class*="tagContainer"], [class*="tagsContainer"], [class*="tags_"], [class*="tagList"], [class*="pill_"], [class*="reaction"], [class*="footer"], [class*="attachment"], [contenteditable="true"]';
const BLOCK = 'p, div, li, h1, h2, h3, h4, h5, h6, br, blockquote';

type SurfaceKind = 'nav' | 'forum-title' | 'forum-body' | 'tag' | 'header' | 'search';
type SurfaceStatus = 'waiting' | 'pending' | 'running' | 'done' | 'failed';
interface SurfaceState { source: string; kind: SurfaceKind; status: SurfaceStatus }

export function isSearchSurface(element: Element): boolean {
  return element.closest('[class*="searchResult"]') !== null;
}

export function isCompactPreview(element: Element): boolean {
  return isSearchSurface(element) || element.closest('[class*="mainCard"]') !== null;
}

function isOwnContent(element: Element): boolean {
  return element.closest('.discord-translator-translation, .discord-translator-original, .basa-draft-tools, .basa-draft-feedback') !== null;
}

export function surfaceText(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(HIDDEN).forEach(node => node.remove());
  clone.querySelectorAll(BLOCK).forEach(node => {
    if (node.tagName === 'BR') node.replaceWith(' ');
    else node.append(' ');
  });
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Only the text region can be obscured; controls, media and rich links must remain visible. */
export function canUseCompactText(element: HTMLElement): boolean {
  if (element.matches(HIDDEN) || element.closest(HIDDEN) || element.isContentEditable) return false;
  return !Array.from(element.querySelectorAll(MIXED_CONTENT)).some(node => !node.closest(HIDDEN));
}

export function setCompactAnchor(element: HTMLElement): void {
  const position = getComputedStyle(element).position;
  if (!position || position === 'static') element.setAttribute('data-basa-anchor', '');
}

function shouldTranslate(source: string, language: string): boolean {
  if (!/\p{L}/u.test(source)) return false;
  if (language === 'ko' && /^[\p{Script=Hangul}\p{N}\p{P}\p{S}\s]+$/u.test(source)) return false;
  return true;
}

/** Shares the message observer's IntersectionObserver and request queue. */
export class SurfaceTranslator {
  private states = new WeakMap<HTMLElement, SurfaceState>();
  private pending = new Map<HTMLElement, SurfaceState>();
  private cache = new Map<string, string>();
  private selector = '';
  private settings: Settings | null = null;
  private epoch = 0;
  private activeRequest: { controller: AbortController; needed: () => boolean } | null = null;

  constructor(private readonly intersection: IntersectionObserver) {}

  configure(settings: Settings): void {
    this.clear();
    this.settings = settings;
    if (!settings.autoTranslate) return;
    this.selector = [
      settings.translateNavigation ? NAV : '',
      settings.translateForum ? [FORUM_TITLE, FORUM_BODY, FORUM_TAG].join(', ') : '',
      settings.translateForum || settings.translateNavigation ? HEADER : '',
      settings.translateSearch ? SEARCH : '',
    ].filter(Boolean).join(', ');
    if (this.selector && document.body) this.scan(document.body);
  }

  private kind(element: HTMLElement): SurfaceKind | null {
    if (this.settings?.translateSearch && element.matches(SEARCH)) return 'search';
    if (this.settings?.translateNavigation && element.matches(NAV)) return 'nav';
    if (this.settings?.translateForum && element.matches(FORUM_TAG)) return 'tag';
    if (this.settings?.translateForum && element.matches(FORUM_TITLE)) return 'forum-title';
    if (this.settings?.translateForum && element.matches(FORUM_BODY)) return 'forum-body';
    if ((this.settings?.translateForum || this.settings?.translateNavigation) && element.matches(HEADER)) return 'header';
    return null;
  }

  scan(root: Element): void {
    if (!this.selector || !root.isConnected || isOwnContent(root)) return;
    if (root.closest('[id^="chat-messages-"]') && !isCompactPreview(root)) return;
    if (root instanceof HTMLElement && root.matches(this.selector)) this.register(root);
    if (root.childElementCount) root.querySelectorAll<HTMLElement>(this.selector).forEach((element) => this.register(element));
  }

  refreshParent(root: Element): void {
    if (!this.selector || isOwnContent(root)) return;
    let parent = root.closest<HTMLElement>(this.selector);
    while (parent) {
      this.register(parent);
      parent = parent.parentElement?.closest<HTMLElement>(this.selector) ?? null;
    }
  }

  private register(element: HTMLElement): void {
    if (!element.isConnected || isOwnContent(element) || !this.settings || !this.selector) return;
    const settings = this.settings;
    const kind = this.kind(element);
    if (!kind) return;
    const previous = this.states.get(element);
    // A parent spanning several labels (especially forum tags/footers) would
    // mask unrelated UI. Only register an isolated text region.
    if (!canUseCompactText(element) || Array.from(element.querySelectorAll<HTMLElement>(this.selector)).some(child =>
      canUseCompactText(child) && shouldTranslate(surfaceText(child), settings.targetLanguage))) {
      if (previous) this.release(element);
      return;
    }
    const source = surfaceText(element);
    if (previous?.source === source && previous.kind === kind) return;
    if (previous) this.release(element);
    const compact = kind !== 'forum-body' && kind !== 'search';
    if (!source || source.length > (compact ? 240 : 1600) ||
        !shouldTranslate(source, settings.targetLanguage)) return;
    const state: SurfaceState = { source, kind, status: 'waiting' };
    this.states.set(element, state);
    element.setAttribute(MARK, kind);
    this.intersection.observe(element);
  }

  /** Re-arm incomplete previews on client-side navigation, without clearing useful cache. */
  refreshRoute(): void {
    this.epoch++;
    this.activeRequest?.controller.abort();
    this.pending.clear();
    if (!this.selector || !document.body) return;
    this.scan(document.body);
    document.querySelectorAll<HTMLElement>('[data-basa-surface]').forEach(element => {
      const state = this.states.get(element);
      if (!state || state.status === 'done') return;
      // Running work will be ignored by the aborted request and can be queued again.
      state.status = 'waiting';
      this.intersection.unobserve(element);
      this.intersection.observe(element);
    });
  }

  handleIntersection(entry: IntersectionObserverEntry): boolean {
    const element = entry.target;
    if (!(element instanceof HTMLElement)) return false;
    const state = this.states.get(element);
    if (!state) return false;
    if (!element.isConnected) {
      this.release(element);
      return true;
    }
    if (entry.isIntersecting && state.status === 'waiting') {
      state.status = 'pending';
      this.intersection.unobserve(element);
      this.pending.set(element, state);
    }
    return true;
  }

  hasPending(): boolean { return this.pending.size > 0; }

  releaseSubtree(root: Element): void {
    if (!this.selector || root.isConnected) return;
    if (root instanceof HTMLElement && this.states.has(root)) this.release(root);
    if (root.childElementCount) root.querySelectorAll<HTMLElement>('[data-basa-surface]').forEach((element) => this.release(element));
  }

  cancelObsoleteRequest(): void {
    if (this.activeRequest && !this.activeRequest.needed()) this.activeRequest.controller.abort();
  }

  private release(element: HTMLElement): void {
    this.intersection.unobserve(element);
    this.pending.delete(element);
    this.states.delete(element);
    element.removeAttribute(MARK);
    element.removeAttribute(TRANSLATION);
    element.removeAttribute('data-basa-anchor');
    element.removeAttribute('data-basa-label-mode');
    element.removeAttribute('data-basa-original');
    this.cancelObsoleteRequest();
  }

  private remember(key: string, translated: string): void {
    this.cache.delete(key);
    this.cache.set(key, translated);
    if (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  async process(settings: Settings): Promise<void> {
    if (!settings.autoTranslate || !this.settings) { this.pending.clear(); return; }
    const epoch = this.epoch;
    const scope = await incomingCacheScope(settings);
    if (epoch !== this.epoch) return;
    const work: Array<{ element: HTMLElement; state: SurfaceState; text: string; key: string }> = [];
    for (const [element, state] of this.pending) {
      this.pending.delete(element);
      if (!element.isConnected || this.states.get(element) !== state) continue;
      if (surfaceText(element) !== state.source || !canUseCompactText(element)) {
        this.register(element);
        continue;
      }
      state.status = 'running';
      const text = state.kind === 'nav' ? state.source.replace(/(?<=\p{L})-(?=\p{L})/gu, ' ') : state.source;
      const key = JSON.stringify([scope, settings.targetLanguage, text]);
      work.push({ element, state, text, key });
      if (work.length >= BATCH_SIZE) break;
    }
    if (!work.length) return;
    const results = new Map<string, string>();
    const missing = new Map<string, string>();
    for (const item of work) {
      const hit = this.cache.get(item.key);
      if (hit !== undefined) results.set(item.key, hit);
      else missing.set(item.key, item.text);
    }
    if (missing.size) {
      const client = createTranslationClient(settings);
      const entries = [...missing];
      const controller = new AbortController();
      const request = {
        controller,
        needed: () => epoch === this.epoch && work.some(item => missing.has(item.key) &&
          item.element.isConnected && this.states.get(item.element) === item.state),
      };
      this.activeRequest = request;
      let translated: string[];
      try {
        if (!request.needed()) return;
        translated = await client.translateBatch(entries.map(([, text]) => text), settings.targetLanguage, undefined, undefined, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        for (const item of work) if (this.states.get(item.element) === item.state && item.state.status === 'running') item.state.status = 'failed';
        throw error;
      } finally {
        if (this.activeRequest === request) this.activeRequest = null;
      }
      if (controller.signal.aborted || epoch !== this.epoch) return;
      entries.forEach(([key, source], index) => {
        const result = validateTranslation(source, translated[index], settings.targetLanguage);
        if (!result) return;
        results.set(key, result);
        if (result !== source) this.remember(key, result);
      });
    }
    if (epoch !== this.epoch) return;
    for (const item of work) {
      const translation = results.get(item.key);
      if (!item.element.isConnected || this.states.get(item.element) !== item.state ||
          surfaceText(item.element) !== item.state.source || !canUseCompactText(item.element)) continue;
      item.state.status = translation ? 'done' : 'failed';
      if (!translation || translation === item.text || translation === item.state.source) continue;
      setCompactAnchor(item.element);
      // Absolute text overlays use the existing box instead of increasing its height.
      item.element.setAttribute(TRANSLATION, translation);
    }
  }

  clear(): void {
    this.epoch++;
    this.activeRequest?.controller.abort();
    this.activeRequest = null;
    document.querySelectorAll<HTMLElement>('[data-basa-surface]').forEach((element) => this.release(element));
    this.pending.clear();
    this.cache.clear();
    this.states = new WeakMap();
    this.selector = '';
    this.settings = null;
  }
}
