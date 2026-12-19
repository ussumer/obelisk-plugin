// unicode61 groups continuous Han text into one token. On a miss, keep
// short nouns intact (ICU can split 数据库 into 数据 and 库).
export function hanFragments(terms: string[]) {
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
  const fragments = new Set<string>();
  for (const term of terms) {
    if (!/\p{Script=Han}/u.test(term)) continue;
    if (term.length <= 4) {
      fragments.add(term);
      continue;
    }
    for (const part of segmenter.segment(term)) {
      if (part.isWordLike && part.segment.length > 1) fragments.add(part.segment);
      if (fragments.size >= 32) break;
    }
  }
  return [...fragments].slice(0, 32);
}
