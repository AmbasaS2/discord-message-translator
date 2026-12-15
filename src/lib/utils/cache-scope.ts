import type { Settings } from '@/types/settings';
import { getActiveOpenaiPreset } from './openai-presets';
import { DEFAULT_INCOMING_TRANSLATION_PROMPT } from '@/lib/api/translation-prompts';

// Legacy unscoped records cannot establish which engine produced their text.
// Scope the storage key, not just the value, to retain each engine's cache.
export async function incomingCacheScope(settings: Settings): Promise<string> {
  const provider = settings.translationProvider;
  if (provider !== 'openai') return `v2:${provider}`;
  const preset = getActiveOpenaiPreset(settings);
  const identity = JSON.stringify([
    preset?.id, preset?.baseUrl.trim(), preset?.model.trim(), preset?.extraBody?.trim(),
    settings.incomingTranslationPrompt?.trim() || DEFAULT_INCOMING_TRANSLATION_PROMPT,
    Boolean(settings.incomingContext),
  ]);
  // Never place connection details or prompt text in storage keys.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return 'v2:openai:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function scopedMessageId(scope: string, id: string): string {
  return `${scope}:${id}`;
}
