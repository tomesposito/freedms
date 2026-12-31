// Source runs read the public articles directly. The Lambda build aliases
// this module to the JSON generated here, so it needs no site files at runtime.
import {mkdirSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {readHelpArticles} from '../../ops/releases/help.mjs';

const root = fileURLToPath(new URL('../../site/help', import.meta.url));
const articles = readHelpArticles(root).map(({slug, title, group, who, body, route, href}) => ({
  slug, title, group, who, ...(route && {route}), url: `https://freedms.co${href}`,
  body: body.replace(/^ *!\[.*$/gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'),
}));
export default articles;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync('dist', {recursive: true});
  writeFileSync('dist/help-articles.json', JSON.stringify(articles));
}
