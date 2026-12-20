'use strict';
const root = 'https://odysseia-forum-webpage.pages.dev/search';
function build(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('query options required');
  for (const k of Object.keys(options))
    if (!['keyword','minLikes','tag','authorId'].includes(k))
      throw new Error('unsupported filter: '+k);
  const clean = (value, limit) => {
    if (typeof value !== 'string' || !value.trim() || value.length > limit ||
        Array.from(value.normalize('NFKC')).some(c => c === '$' || c.codePointAt(0) < 32 || c.codePointAt(0) === 127))
      throw new Error('invalid query text');
    return value.trim();
  };
  const keyword = clean(options.keyword, 180);
  const tokens = [];
  if (options.minLikes !== undefined) {
    if (!Number.isSafeInteger(options.minLikes) || options.minLikes < 1)
      throw new Error('invalid likes threshold');
    tokens.push('$likes:'+options.minLikes+'+$');
  }
  if (options.tag !== undefined) tokens.push('$tag:'+clean(options.tag, 60)+'$');
  if (options.authorId !== undefined) {
    if (typeof options.authorId !== 'string' || !/^\d{17,20}$/.test(options.authorId))
      throw new Error('author ID must be a decimal string');
    tokens.push('$author:'+options.authorId+'$');
  }
  const q = [...tokens,keyword].join(' ');
  const url = new URL(root);
  url.searchParams.set('q',q);
  url.searchParams.set('sort','relevance');
  return {keyword,q,queryEncoded:encodeURIComponent(q),url:url.href};
}
function check(options, href, input) {
  const expected = build(options);
  const u = new URL(href);
  if (u.origin+u.pathname !== root || u.username || u.password || u.hash ||
      [...u.searchParams.keys()].sort().join(',') !== 'q,sort' ||
      u.searchParams.get('q') !== expected.q || u.searchParams.get('sort') !== 'relevance')
    return 'wrong_query';
  return typeof input === 'string' && input.trim() === expected.keyword ? 'matched' : 'not_ready';
}
module.exports={build,check};
if(require.main===module){
  const input=require('node:fs').readFileSync(0,'utf8').replace(/^\uFEFF/,'');
  console.log(JSON.stringify(build(JSON.parse(input))));
}