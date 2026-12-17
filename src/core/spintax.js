/**
 * Expands `{option1|option2}` spintax blocks, including nested blocks.
 * @param {string} template
 * @param {() => number} [rng]
 * @returns {string}
 */
export function renderSpintax(template, rng = Math.random) {
  if (typeof template !== 'string') return '';
  let result = template;
  const pattern = /\{([^{}]+)\}/g;
  let guard = 0;
  while (pattern.test(result) && guard < 20) {
    result = result.replace(pattern, (_, inner) => {
      const choices = inner.split('|');
      const idx = Math.min(choices.length - 1, Math.floor(rng() * choices.length));
      return choices[idx];
    });
    guard += 1;
  }
  return result;
}

/**
 * Picks an enabled template avoiding `lastUsedId` when multiple enabled options exist.
 * @param {Array<{ id: string, text: string, enabled?: boolean }>} templates
 * @param {string | null} [lastUsedId]
 * @param {() => number} [rng]
 * @returns {{ id: string, renderedText: string } | null}
 */
export function pickTemplate(templates, lastUsedId = null, rng = Math.random) {
  const enabled = (templates || []).filter(
    (t) =>
      t &&
      t.enabled !== false &&
      (String(t.text || '').trim().length > 0 || (Array.isArray(t.images) && t.images.length > 0))
  );
  if (enabled.length === 0) return null;

  const pool = enabled.length > 1 && lastUsedId ? enabled.filter((t) => t.id !== lastUsedId) : enabled;
  const chosenPool = pool.length > 0 ? pool : enabled;
  const idx = Math.min(chosenPool.length - 1, Math.floor(rng() * chosenPool.length));
  const picked = chosenPool[idx];
  const images = Array.isArray(picked.images) ? picked.images.filter((f) => typeof f === 'string' && f.trim()) : [];
  return {
    id: picked.id,
    renderedText: renderSpintax(picked.text || '', rng),
    ...(images.length > 0 ? { images } : {}),
  };
}
