import { MessageTranslationObserver } from './message-observer';
import { DraftTranslator } from './draft-translator';
import { getSettings } from '@/lib/utils/settings';
import { findAllTranslatableElements } from './message-utils';
import { clearTranslationView } from '@/lib/utils/bilingual-units';
import './basa-content.css';

export default defineContentScript({
  matches: ['https://discord.com/*', 'https://*.discord.com/*'],
  runAt: 'document_end',
  main() {
    let observer: MessageTranslationObserver | null = null;
    const draft = new DraftTranslator();
    draft.start();

    // Start monitoring when extension launches
    function initializeObserver() {
      if (observer) {
        observer.stop();
      }

      observer = new MessageTranslationObserver();
      observer.start();
    }

    // Do not start observers when automatic translation is disabled.
    let observerRevision = 0;
    async function initializeIfEnabled() {
      const revision = ++observerRevision;
      const settings = await getSettings();
      if (revision === observerRevision && settings.autoTranslate) initializeObserver();
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { void initializeIfEnabled(); }, { once: true });
    } else {
      void initializeIfEnabled();
    }

    function clearMessageViews() {
      const containers = document.querySelectorAll<HTMLElement>('[id^="chat-messages-"], [id^="message-content-"]');
      const roots = new Set<HTMLElement>();
      for (const container of containers) {
        if (container.id.startsWith('message-content-') && container.closest('[id^="chat-messages-"]')) continue;
        for (const item of findAllTranslatableElements(container)) roots.add(item.element);
      }
      for (const root of roots) {
        if (root.querySelector('.discord-translator-translation, .basa-bilingual-preview')) clearTranslationView(root);
      }
    }

    // Engine/prompt changes must remove already-rendered results as well as
    // cancel pending work; otherwise switching to AI still displays Chrome text.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.draftEnabled) void draft.configure();
      const requestChanged = [
        'targetLanguage', 'translationProvider', 'activeOpenaiPresetId', 'openaiPresets',
        'apiKeys', 'skipTargetLanguage', 'incomingTranslationPrompt', 'incomingContext',
        'translationMode', 'bilingualGranularity'
      ].some(key => key in changes);
      if (requestChanged || changes.autoTranslate) {
        observerRevision++;
        observer?.stop();
        observer = null;
        clearMessageViews();
        void initializeIfEnabled();
      } else if (['translateNavigation', 'translateForum', 'translateSearch'].some(key => key in changes)) {
        void observer?.refreshSurfaceSettings();
      }
    });

    console.log('[Discord Translator] Content script loaded');
  },
});
