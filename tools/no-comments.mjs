import { parse as parseScript } from '@babel/parser';
import { parse as parseHtml } from 'parse5';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sqlTokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|(--|\/\*)/g;
const cssTokens = /"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|url\(\s*(?:\\[^]|[^"'()\\])*\)|(\/\*)/gi;

function firstComment(text, tokens) {
  for (const match of text.matchAll(tokens)) if (match[1]) return match.index;
}

function scriptComment(text, typescript = false) {
  const plugins = typescript ? ['typescript'] : [];
  return parseScript(text, { sourceType: 'unambiguous', plugins }).comments[0]?.start;
}

function htmlComment(text) {
  function visit(node) {
    const location = node.sourceCodeLocation;
    if (node.nodeName === '#comment') return location.startOffset;
    if (node.tagName === 'script' || node.tagName === 'style') {
      const start = location.startTag.endOffset;
      const body = text.slice(start, location.endTag?.startOffset);
      const offset = node.tagName === 'script' ? scriptComment(body) : firstComment(body, cssTokens);
      if (offset !== undefined) return start + offset;
    }
    for (const child of node.content?.childNodes ?? node.childNodes ?? []) {
      const offset = visit(child);
      if (offset !== undefined) return offset;
    }
  }
  return visit(parseHtml(text, { sourceCodeLocationInfo: true }));
}

const ignored = new Set(['node_modules', 'work', 'media', 'data']);

export function lint(directory, report = console.error) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name)) lint(file, report);
    if (!entry.isFile() || !/\.(?:[cm]?[jt]s|html|css|sql)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    let offset;
    try {
      switch (extname(file)) {
        case '.html': offset = htmlComment(text); break;
        case '.sql': offset = firstComment(text, sqlTokens); break;
        case '.css': offset = firstComment(text, cssTokens); break;
        default: offset = scriptComment(text, file.endsWith('ts'));
      }
    } catch (error) {
      report(file + ' ' + error.message);
      continue;
    }
    if (offset !== undefined) {
      const line = text.slice(0, offset).split('\n').length;
      report(file + ':' + line + ' Comments are not allowed');
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  lint('.', (message) => {
    console.error(message);
    process.exitCode = 1;
  });
}
