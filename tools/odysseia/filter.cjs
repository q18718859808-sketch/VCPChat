'use strict';
const fs = require('node:fs');
const norm = x => String(x ?? '').normalize('NFKC').trim().toLowerCase();
function filter(data, opts = {}) {
  if (!data || !['ok','partial','empty'].includes(data.status))
    throw new Error('请提供已完成的 Skill 内层结果，不能筛选未就绪或受限页面');
  const forum = Array.isArray(data.threads);
  const rows = forum ? data.threads : data.results;
  if (!Array.isArray(rows)) throw new Error('缺少 results 或 threads');
  const {title='', author='', guild='', tags=[], exclude=[], mode='AND'} = opts;
  if (!Array.isArray(tags) || !Array.isArray(exclude) || !['AND','OR'].includes(mode))
    throw new Error('tags/exclude 必须为数组，mode 只支持 AND 或 OR');
  if (!forum && (tags.length || exclude.length))
    throw new Error('搜索结果不含标签；请对论坛结果使用标签条件');
  if (guild && !['1134557553011998840','1380075940285124724'].includes(guild))
    throw new Error('guild 应为双社区之一的字符串 ID');
  const matches = rows.filter(r => {
    if (guild && !(r.original || r.url || '').startsWith('https://discord.com/channels/'+guild+'/')) return false;
    if (title && !norm(r.title).includes(norm(title))) return false;
    if (author && norm(r.author) !== norm(author)) return false;
    const set = new Set((r.tags || []).map(norm));
    if (exclude.some(t => set.has(norm(t)))) return false;
    return !tags.length || tags[mode === 'AND' ? 'every' : 'some'](t => set.has(norm(t)));
  });
  return {scope:'returned_only', sourceStatus:data.status, candidates:rows.length, matched:matches.length, matches};
}
module.exports = filter;
if (require.main === module) {
  const {data, options} = JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/, ''));
  console.log(JSON.stringify(filter(data, options), null, 2));
}