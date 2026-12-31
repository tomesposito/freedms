import articles from '#help-articles';

export const HELP_ARTICLE_LIMIT = 100;
export const HELP_RESULT_LIMIT = 3;
export const HELP_SECTION_CHARS = 1600;
export const HELP_RESPONSE_CHARS = 8000;

const stopWords = new Set('how do does can i we you my our a an the to for in on of with and or is it what where from freeDMS'.toLowerCase().split(' '));
function words(text: string) {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter(word => !stopWords.has(word))
    .map(word => word.replace(/s$/, '').replace(/^invitation$/, 'invite')));
}

export function searchHelp(query: string, source = articles) {
  const terms = [...words(query)];
  const hits = (tokens: Set<string>) => terms.filter(term => tokens.has(term)).length;
  const matches = [];
  for (const {slug, title, url, body, route} of source.slice(0, HELP_ARTICLE_LIMIT)) {
    const titleWords = words(title);
    let best;
    for (const section of body.split(/^## /m).map(part => part.trim()).filter(Boolean)) {
      const heading = words(section.split('\n', 1)[0]);
      const sectionWords = words(section);
      const total = hits(new Set([...titleWords, ...sectionWords]));
      const score = hits(new Set([...titleWords, ...heading]));
      // A partial body-only hit on generic words like "enable" and
      // "authentication" is weak evidence for a procedure.
      if (total * 2 <= terms.length || (!score && total < terms.length)) continue;
      const detail = hits(heading) + hits(sectionWords);
      if (!best || score > best.score || (score === best.score && detail > best.detail))
        best = {score, detail, section};
    }
    if (best) matches.push({slug, title, url, route, ...best});
  }
  matches.sort((a, b) => b.score - a.score || b.detail - a.detail);
  const data = [];
  for (const {slug, title, url, route, section} of matches.slice(0, HELP_RESULT_LIMIT)) {
    const result = {slug, title, url, ...(route && {route}), section: section.slice(0, HELP_SECTION_CHARS)};
    if (JSON.stringify({data: [...data, result]}).length <= HELP_RESPONSE_CHARS) data.push(result);
  }
  return data;
}
