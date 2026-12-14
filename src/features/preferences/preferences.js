import { DEFAULT_PAPERS, NEW_RESEARCH_SOURCE_IDS, DEFAULT_AI_SOURCE_IDS, SOURCES, CATEGORIES } from '../news/newsSources.js';
import { storage } from '../../shared/storage.js';

const PREFERENCES_KEY = 'inh_prefs';

export const FONT_STYLES = [
  { id: 'default', name: 'Classic', hint: 'Serif articles, clean interface' },
  { id: 'sans', name: 'Modern Sans', hint: 'Clean sans-serif everywhere' },
  { id: 'reading', name: 'Reading Serif', hint: 'Book-style serif for long reads' },
  { id: 'humanist', name: 'Humanist', hint: 'Warm, rounded sans-serif' },
  { id: 'mono', name: 'Monospace', hint: 'Fixed-width, technical feel' }
];

export const SIZE_STYLES = [
  { id: 'small', name: 'Small', hint: 'Compact text' },
  { id: 'default', name: 'Default', hint: 'Standard text size' },
  { id: 'large', name: 'Large', hint: 'Larger, easier to read' },
  { id: 'xlarge', name: 'Extra large', hint: 'Maximum text size' }
];

export function loadPreferences() {
  const stored = storage.get(PREFERENCES_KEY, {}) || {};
  const papers = Array.isArray(stored.papers)
    ? stored.papers.filter(id => SOURCES.some(source => source.id === id))
    : DEFAULT_PAPERS.slice();

  if (!storage.get('inh_research_sources_added_v1', false)) {
    if (Array.isArray(stored.papers)) {
      for (const id of NEW_RESEARCH_SOURCE_IDS) {
        if (!papers.includes(id)) papers.push(id);
      }
      storage.set(PREFERENCES_KEY, { ...stored, papers });
    }
    storage.set('inh_research_sources_added_v1', true);
  }

  // VentureBeat was added after the research-source migration ran, so existing
  // users need their own one-time flag to get it enabled in their source list.
  if (!storage.get('inh_venturebeat_source_added_v1', false)) {
    if (!papers.includes('venturebeat')) {
      papers.push('venturebeat');
      storage.set(PREFERENCES_KEY, { ...stored, papers });
    }
    storage.set('inh_venturebeat_source_added_v1', true);
  }

  // The AI Hub sources moved into the main news feed, so existing users need their
  // own one-time flag to get the default subset enabled in their source list.
  if (!storage.get('inh_ai_sources_added_v1', false)) {
    if (Array.isArray(stored.papers)) {
      for (const id of DEFAULT_AI_SOURCE_IDS) {
        if (!papers.includes(id)) papers.push(id);
      }
      storage.set(PREFERENCES_KEY, { ...stored, papers });
    }
    storage.set('inh_ai_sources_added_v1', true);
  }

  const cats = Array.isArray(stored.cats) ? stored.cats.filter(category => CATEGORIES.includes(category)) : ['All News'];
  const themePreference = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';

  return {
    papers,
    cats: cats.length ? cats : ['All News'],
    range: ['latest', '24', '48', '168'].includes(String(stored.range)) ? String(stored.range) : 'latest',
    theme: ['dark', 'light'].includes(stored.theme) ? stored.theme : themePreference,
    font: FONT_STYLES.some(style => style.id === stored.font) ? stored.font : 'default',
    size: SIZE_STYLES.some(style => style.id === stored.size) ? stored.size : 'default'
  };
}

export function savePreferences(preferences) {
  storage.set(PREFERENCES_KEY, preferences);
}
