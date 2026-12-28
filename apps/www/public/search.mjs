export function searchDocs(entries, input) {
  const query = input.trim().toLowerCase();
  if (!query) return [];
  const matches = entries.filter(item =>
    `${item.guide ?? ''} ${item.title} ${item.text}`.toLowerCase().includes(query));
  return matches.sort((a,b) => Number(b.title.toLowerCase() === query) - Number(a.title.toLowerCase() === query));
}
