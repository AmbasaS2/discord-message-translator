import { planBatchRanges } from '@/lib/api/batch-plan';
import { createStorage } from '@/lib/cache/factory';
import type { ITranslationStorage } from '@/lib/cache/types';
import { createTranslationClient } from '@/lib/api/factory';
import type { TranslationCacheEntry } from '@/types/cache';
import type { Settings } from '@/types/settings';
import { getSettings } from './settings';
import { validateTranslation } from './translation-validation';
import { incomingCacheScope, scopedMessageId } from './cache-scope';

export async function translateMessage(
  messageId: string,
  text: string,
  targetLang: string,
  signal?: AbortSignal,
  snapshot?: Settings,
): Promise<string> {
  signal?.throwIfAborted();
  const settings = snapshot ?? await getSettings();
  const cacheId = scopedMessageId(await incomingCacheScope(settings), messageId);
  const storage = await createStorage();

  // Check cache
  const cached = await storage.get(cacheId);
  signal?.throwIfAborted();
  const hit = cached?.source === text ? validateTranslation(text, cached.translations[targetLang], targetLang) : null;
  if (hit) {
    console.log(`[Translator] Cache hit for message ${messageId}`);
    return hit;
  }

  // Get settings and create client
  signal?.throwIfAborted();
  const client = createTranslationClient(settings);

  // Call API
  const raw = await (signal ? client.translate(text, targetLang, undefined, signal) : client.translate(text, targetLang));
  signal?.throwIfAborted();
  const translation = validateTranslation(text, raw, targetLang);
  if (translation === null) return text;

  // chrome-builtin returns the original text when it cannot translate (unsupported
  // pair, missing language pack, etc). Caching that would pin the message as
  // untranslated even after the pack becomes available.
  if (settings.translationProvider === 'chrome-builtin' && translation === text) {
    return translation;
  }

  // Save to cache
  const latest = await storage.get(cacheId);
  const entry: TranslationCacheEntry = {
    source: text,
    translations: {
      ...(latest?.source === text ? latest.translations : {}),
      [targetLang]: translation,
    },
    timestamp: Date.now(),
  };
  signal?.throwIfAborted();
  await storage.set(cacheId, entry);

  console.log(`[Translator] Translated and cached message ${messageId}`);
  return translation;
}

async function readCachedEntries(storage: ITranslationStorage, ids: string[]): Promise<Map<string, TranslationCacheEntry>> {
  if (storage.getMany) return storage.getMany(ids);
  const entries = new Map<string, TranslationCacheEntry>();
  for (const id of ids) {
    const entry = await storage.get(id);
    if (entry) entries.set(id, entry);
  }
  return entries;
}

/**
 * Translate visible units together, reading and writing their cache entries in bulk.
 */
export async function translateMessageBatch(
  messages: Array<{ id: string; content: string; groupId?: string }>,
  targetLang: string,
  signal?: AbortSignal,
  snapshot?: Settings,
  onResult?: (id: string, translation: string | null) => void,
): Promise<Map<string, string>> {
  signal?.throwIfAborted();
  const storage = await createStorage();
  const settings = snapshot ?? await getSettings();
  const results = new Map<string, string>();

  const scope = await incomingCacheScope(settings);
  const key = (id: string) => scopedMessageId(scope, id);
  const cachedEntries = await readCachedEntries(storage, messages.map(message => key(message.id)));
  signal?.throwIfAborted();
  const uncachedMessages: typeof messages = [];
  const uncachedTexts: string[] = [];

  for (const message of messages) {
    const cached = cachedEntries.get(key(message.id));
    const hit = cached?.source === message.content
      ? validateTranslation(message.content, cached.translations[targetLang], targetLang) : null;
    if (hit) { results.set(message.id, hit); onResult?.(message.id, hit); }
    else {
      uncachedMessages.push(message);
      uncachedTexts.push(message.content);
    }
  }

  // If all messages are cached, return immediately
  if (uncachedMessages.length === 0) {
    return results;
  }

  // Call batch translation API
  const client = createTranslationClient(settings);
  let translations: string[];
  const cacheable = new Map<string, { source: string; translation: string }>();
  const completed = new Set<number>();
  const publish = (index: number, raw: string | undefined) => {
    if (signal?.aborted || completed.has(index)) return;
    const message = uncachedMessages[index];
    if (!message) return;
    const translation = validateTranslation(message.content, raw, targetLang);
    // Wait for the final response before declaring a missing/invalid result.
    if (translation === null) return;
    completed.add(index);
    results.set(message.id, translation);
    if (settings.translationProvider !== 'chrome-builtin' || translation !== message.content) {
      cacheable.set(key(message.id), { source: message.content, translation });
    }
    onResult?.(message.id, translation);
  };
  const callBatch = (texts: string[], groups?: string[], offset = 0) => {
    const progress = onResult ? (index: number, value: string) => publish(offset + index, value) : undefined;
    return progress ? client.translateBatch(texts, targetLang, undefined, groups, signal, progress)
      : signal ? client.translateBatch(texts, targetLang, undefined, groups, signal)
      : groups ? client.translateBatch(texts, targetLang, undefined, groups) : client.translateBatch(texts, targetLang);
  };

  try {
    if (settings.translationProvider === 'openai' && uncachedMessages.some(message => message.groupId !== undefined)) {
      translations = await callBatch(uncachedTexts, uncachedMessages.map(message => message.groupId ?? message.id));
    } else if (settings.translationProvider === 'google' || settings.translationProvider === 'deepl') {
      const encoder = new TextEncoder();
      const ranges = planBatchRanges(uncachedTexts.map(text => encoder.encode(JSON.stringify(text)).length + 1),
        90 * 1024, settings.translationProvider === 'deepl' ? 50 : 128);
      translations = [];
      for (const range of ranges) {
        signal?.throwIfAborted();
        const part = await callBatch(uncachedTexts.slice(range.start, range.end), undefined, range.start);
        if (part.length !== range.end - range.start) throw new Error('Translation batch result count mismatch');
        part.forEach((value, index) => publish(range.start + index, value));
        translations.push(...part);
      }
    } else {
      translations = await callBatch(uncachedTexts);
    }
  } catch (error) {
    signal?.throwIfAborted();
    console.error('[Translator] Batch translation failed:', error);
    throw error;
  }

  signal?.throwIfAborted();
  if (translations.length !== uncachedMessages.length) {
    throw new Error('[Translator] translateBatch returned a mismatched number of results');
  }

  translations.forEach((value, index) => publish(index, value));
  for (let index = 0; index < uncachedMessages.length; index++) {
    if (!completed.has(index)) onResult?.(uncachedMessages[index]!.id, null);
  }

  if (cacheable.size) {
    // Read fresh entries before merging: another completed request may have
    // saved a different target language during the API call.
    const latest = await readCachedEntries(storage, [...cacheable.keys()]);
    const entries = new Map<string, TranslationCacheEntry>();
    const timestamp = Date.now();
    for (const [id, { source, translation }] of cacheable) {
      const prior = latest.get(id);
      entries.set(id, {
        source,
        translations: { ...(prior?.source === source ? prior.translations : {}), [targetLang]: translation },
        timestamp,
      });
    }
    signal?.throwIfAborted();
    if (storage.setMany) await storage.setMany(entries);
    else for (const [id, entry] of entries) {
      signal?.throwIfAborted();
      await storage.set(id, entry);
    }
  }
  console.log(`[Translator] Batch cache: ${results.size} usable, ${cacheable.size} saved`);
  return results;
}
