'use strict';

const HOST = ['odysseia-forum-webpage', 'pages', 'dev'].join('.');
const root = 'https' + '://' + HOST + '/search';

const SUPPORTED_KEYS = new Set([
  'keyword', 'minLikes', 'minReplies',
  'tag', 'tags', 'excludeTags',
  'tagIds', 'excludeTagIds',
  'authorId', 'authorIds', 'excludeAuthorIds',
  'dateFrom', 'dateTo',
  'sort', 'order', 'tagLogic', 'type', 'channel'
]);

const VALID_SORTS = new Set([
  'relevance', 'last_active_desc', 'created_desc', 'reply_desc', 'reaction_desc'
]);
const VALID_ORDERS = new Set(['desc', 'asc']);
const VALID_TAG_LOGIC = new Set(['and', 'or']);
const VALID_TYPES = new Set(['thread', 'booklist', 'tournament']);

function cleanText(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      Array.from(value.normalize('NFKC')).some(c => {
        const cp = c.codePointAt(0);
        return c === '$' || cp < 32 || cp === 127;
      })) {
    throw new Error('invalid query text');
  }
  return value.trim();
}

function cleanDecimalId(value, label) {
  if (typeof value !== 'string' || !/^\d{17,20}$/.test(value)) {
    throw new Error(label + ' must be a decimal string');
  }
  return value;
}

function cleanTagId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) {
    throw new Error('invalid tag id');
  }
  return value;
}

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function cleanList(list, maxItems, mapper, label) {
  if (!Array.isArray(list) || list.length > maxItems) {
    throw new Error('invalid ' + label);
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const mapped = mapper(item);
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

function build(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('query options required');
  }
  for (const k of Object.keys(options)) {
    if (!SUPPORTED_KEYS.has(k)) throw new Error('unsupported filter: ' + k);
  }

  let keyword = '';
  if (options.keyword !== undefined) {
    keyword = cleanText(options.keyword, 180);
  }

  const tokens = [];

  if (options.minLikes !== undefined) {
    if (!Number.isSafeInteger(options.minLikes) || options.minLikes < 1 || options.minLikes >= 1e7) {
      throw new Error('invalid likes threshold');
    }
    tokens.push('$likes:' + options.minLikes + '+$');
  }

  if (options.minReplies !== undefined) {
    if (!Number.isSafeInteger(options.minReplies) || options.minReplies < 1 || options.minReplies >= 1e7) {
      throw new Error('invalid replies threshold');
    }
    tokens.push('$replies:' + options.minReplies + '+$');
  }

  const includeTags = [];
  const includeTagSet = new Set();
  const pushIncludeTag = (t) => {
    const cleaned = cleanText(t, 60);
    if (!includeTagSet.has(cleaned)) {
      includeTagSet.add(cleaned);
      includeTags.push(cleaned);
    }
  };
  if (options.tag !== undefined) pushIncludeTag(options.tag);
  if (options.tags !== undefined) {
    if (!Array.isArray(options.tags) || options.tags.length > 16) throw new Error('invalid tags');
    for (const t of options.tags) pushIncludeTag(t);
  }
  for (const t of includeTags) tokens.push('$tag:' + t + '$');

  if (options.excludeTags !== undefined) {
    for (const t of cleanList(options.excludeTags, 16, v => cleanText(v, 60), 'excludeTags')) {
      tokens.push('-$tag:' + t + '$');
    }
  }

  if (options.tagIds !== undefined) {
    for (const id of cleanList(options.tagIds, 16, cleanTagId, 'tagIds')) {
      tokens.push('$tagid:' + id + '$');
    }
  }

  if (options.excludeTagIds !== undefined) {
    for (const id of cleanList(options.excludeTagIds, 16, cleanTagId, 'excludeTagIds')) {
      tokens.push('-$tagid:' + id + '$');
    }
  }

  const includeAuthors = [];
  const includeAuthorSet = new Set();
  const pushIncludeAuthor = (a) => {
    const cleaned = cleanDecimalId(a, 'author ID');
    if (!includeAuthorSet.has(cleaned)) {
      includeAuthorSet.add(cleaned);
      includeAuthors.push(cleaned);
    }
  };
  if (options.authorId !== undefined) pushIncludeAuthor(options.authorId);
  if (options.authorIds !== undefined) {
    if (!Array.isArray(options.authorIds) || options.authorIds.length > 8) throw new Error('invalid authorIds');
    for (const a of options.authorIds) pushIncludeAuthor(a);
  }
  for (const a of includeAuthors) tokens.push('$author:' + a + '$');

  if (options.excludeAuthorIds !== undefined) {
    for (const a of cleanList(options.excludeAuthorIds, 8, v => cleanDecimalId(v, 'exclude author ID'), 'excludeAuthorIds')) {
      tokens.push('-$author:' + a + '$');
    }
  }

  if (options.dateFrom !== undefined || options.dateTo !== undefined) {
    const from = options.dateFrom ?? '';
    const to = options.dateTo ?? '';
    if (from !== '' && !isValidIsoDate(from)) throw new Error('invalid dateFrom');
    if (to !== '' && !isValidIsoDate(to)) throw new Error('invalid dateTo');
    if (!from && !to) throw new Error('invalid date range');
    if (from && to && from >= to) throw new Error('dateFrom must be earlier than dateTo');
    tokens.push('$date:' + from + '..' + to + '$');
  }

  let channel = null;
  if (options.channel !== undefined) {
    channel = cleanDecimalId(options.channel, 'channel ID');
  }

  if (!keyword && !tokens.length && !channel) {
    throw new Error('invalid query text');
  }

  const sort = options.sort !== undefined
    ? options.sort
    : (keyword ? 'relevance' : 'last_active_desc');
  if (typeof sort !== 'string' || !VALID_SORTS.has(sort)) {
    throw new Error('invalid sort');
  }

  const order = options.order !== undefined ? options.order : 'desc';
  if (typeof order !== 'string' || !VALID_ORDERS.has(order)) {
    throw new Error('invalid order');
  }

  const tagLogic = options.tagLogic !== undefined ? options.tagLogic : 'and';
  if (typeof tagLogic !== 'string' || !VALID_TAG_LOGIC.has(tagLogic)) {
    throw new Error('invalid tagLogic');
  }

  const type = options.type !== undefined ? options.type : 'thread';
  if (typeof type !== 'string' || !VALID_TYPES.has(type)) {
    throw new Error('invalid type');
  }

  const q = keyword ? [...tokens, keyword].join(' ') : tokens.join(' ');
  const url = new URL(root);
  if (q) url.searchParams.set('q', q);
  if (channel) url.searchParams.set('channel', channel);
  if (type !== 'thread') url.searchParams.set('type', type);
  url.searchParams.set('sort', sort);
  if (order !== 'desc') url.searchParams.set('order', order);
  if (tagLogic !== 'and') url.searchParams.set('tag_logic', tagLogic);

  return {
    keyword,
    q,
    queryEncoded: encodeURIComponent(q),
    sort,
    order,
    tagLogic,
    type,
    channel,
    url: url.href
  };
}

function check(options, href, input) {
  const expected = build(options);
  const expUrl = new URL(expected.url);
  const u = new URL(href);
  if (u.origin + u.pathname !== root || u.username || u.password || u.hash) {
    return 'wrong_query';
  }
  const actualEntries = [...u.searchParams.entries()];
  const expectedEntries = [...expUrl.searchParams.entries()];
  if (actualEntries.length !== expectedEntries.length) return 'wrong_query';
  const actualKeys = actualEntries.map(([k]) => k).sort().join(',');
  const expectedKeys = expectedEntries.map(([k]) => k).sort().join(',');
  if (actualKeys !== expectedKeys) return 'wrong_query';
  for (const [k, v] of expectedEntries) {
    if (u.searchParams.get(k) !== v) return 'wrong_query';
  }
  return typeof input === 'string' && input.trim() === expected.keyword ? 'matched' : 'not_ready';
}

module.exports = {
  build,
  check,
  VALID_SORTS,
  VALID_ORDERS,
  VALID_TAG_LOGIC,
  VALID_TYPES
};

if (require.main === module) {
  const input = require('node:fs').readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
  console.log(JSON.stringify(build(JSON.parse(input))));
}