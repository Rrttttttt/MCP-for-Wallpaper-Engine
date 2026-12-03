import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parse as parseJavaScript, version } from 'acorn';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { relativeFile, type Files } from './files.js';

type Mode = 'script' | 'module' | 'script-or-module';
interface Source { file: string; mode: Mode; line: number; column: number; inline?: number }
interface Issue { code: string; file: string; message: string; line?: number; column?: number }
const jsTypes = new Set(['application/ecmascript','application/javascript','application/x-ecmascript','application/x-javascript',
  'text/ecmascript','text/javascript','text/javascript1.0','text/javascript1.1','text/javascript1.2','text/javascript1.3',
  'text/javascript1.4','text/javascript1.5','text/jscript','text/livescript','text/x-ecmascript','text/x-javascript']);

const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';
const srcElements = new Set(['audio','embed','iframe','img','input','source','track','video']);
const resourceLinkRels = new Set(['stylesheet','icon','manifest','preload','modulepreload','prefetch',
  'apple-touch-icon','apple-touch-startup-image','mask-icon']);
const svgHrefElements = new Set(['a','image','use','feImage','script','linearGradient','radialGradient',
  'pattern','filter','textPath','mpath','animate','animateMotion','animateTransform','set']);

function* elements(document: DefaultTreeAdapterTypes.Document) {
  const nodes: DefaultTreeAdapterTypes.Node[] = [document];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]!);
    // parse5 stores inert template contents in a separate document fragment.
    if ('tagName' in node) yield node;
  }
}

function resourceUrl(node: DefaultTreeAdapterTypes.Element) {
  if (node.namespaceURI === svgNamespace && svgHrefElements.has(node.tagName)) {
    // SVG2 href takes precedence over xlink:href regardless of their order.
    return (node.attrs.find(a => a.name === 'href' && !a.prefix)
      ?? node.attrs.find(a => a.name === 'href' && a.prefix === 'xlink'))?.value;
  }
  if (node.namespaceURI !== htmlNamespace) return;
  const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
  if (node.tagName === 'input' && attr('type')?.toLowerCase() !== 'image') return;
  if (node.tagName === 'iframe' && attr('srcdoc') !== undefined) return;
  if (srcElements.has(node.tagName)) return attr('src');
  if (node.tagName === 'link') {
    if (attr('rel')?.toLowerCase().split(/\s+/).some(rel => resourceLinkRels.has(rel))) return attr('href');
  } else if (node.tagName === 'a' || node.tagName === 'area') return attr('href');
}

// A local base is a project-relative file or a directory ending in "/".
// null represents an external URL. Resolution only looks up names in the in-memory snapshot.
function resolveReference(raw: string, base: string | null, forBase = false): string | null {
  const ref = raw.trim();
  if (/^(?:https?:|data:)/i.test(ref)) return null;
  if (/^[a-z][\w+.-]*:|[\\\x00-\x1f]/i.test(ref)) throw new Error('Unsupported URL');
  if (base === null) return null;
  const pathname = ref.split(/[?#]/, 1)[0]!;
  if (!pathname) return base;
  if (pathname.startsWith('/') || /%2f|%5c/i.test(pathname)) throw new Error('Absolute or encoded separator');
  const decoded = decodeURIComponent(pathname);
  const directory = base.endsWith('/') ? base : path.posix.dirname(base);
  const target = path.posix.join(directory, decoded);
  if (forBase && /(?:\/|(?:^|\/)\.{1,2})$/.test(decoded)) {
    const folder = target.replace(/\/$/, '');
    return folder === '.' ? './' : relativeFile(folder) + '/';
  }
  return relativeFile(target);
}

export function parseWebSources(files: Files, projectNames: ReadonlySet<string>) {
  const checked: Source[] = [], issues: Issue[] = [], warnings: string[] = [];
  const dependencyErrors: string[] = [], dependencyWarnings = new Set<string>();
  const referenced = new Set<string>(), seen = new Set<string>();
  let bytes = 0, stopped = false;
  function issue(value: Issue) {
    if (stopped) return;
    issues.push(value);
    if (issues.length >= 64) stopped = true;
  }
  function budget(file: string, size: number) {
    if (stopped) return false;
    bytes += size;
    if (size > 1024 * 1024 || bytes > 8 * 1024 * 1024 || checked.length >= 256) {
      issue({ code: 'JS_CHECK_LIMIT', file, message: 'Syntax inspection limit: 1 MiB per HTML/script, 8 MiB total parsed input and 256 script checks. Split large sources before validating.' });
      stopped = true; return false;
    }
    return true;
  }
  function check(source: Source, text: string) {
    const key = JSON.stringify(source);
    if (seen.has(key) || stopped) return;
    seen.add(key);
    if (!budget(source.file, Buffer.byteLength(text))) return;
    checked.push(source);
    try {
      if (source.mode === 'script-or-module') {
        try { parseJavaScript(text, { ecmaVersion: 'latest', sourceType: 'script' }); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          parseJavaScript(text, { ecmaVersion: 'latest', sourceType: 'module' });
        }
      } else parseJavaScript(text, { ecmaVersion: 'latest', sourceType: source.mode });
    } catch (error) {
      const e = error as Error & { loc?: { line: number; column: number } };
      issue({ code: error instanceof SyntaxError ? 'JS_SYNTAX' : 'JS_CHECK_FAILED', file: source.file,
        message: String(e.message).slice(0, 240), ...(e.loc ? { line: source.line + e.loc.line - 1,
          column: e.loc.column + (e.loc.line === 1 ? source.column : 1) } : {}) });
    }
  }
  for (const [file, data] of files) {
    if (!/\.html?$/i.test(file) || !budget(file, data.length)) continue;
    // HTML parsing handles comments, quoted '>' characters, raw script text and inert templates.
    const document = parseHtml(data.toString('utf8'), { sourceCodeLocationInfo: true });
    let base: string | null = file, hasBase = false;
    let inline = 0;
    for (const node of elements(document)) {
      if (stopped) break;
      if (node.namespaceURI === htmlNamespace && node.tagName === 'base') {
        const href = node.attrs.find(attr => attr.name === 'href');
        if (hasBase || !href) continue;
        hasBase = true;
        // HTML ignores data: and javascript: as document bases.
        if (/^(?:data|javascript):/i.test(href.value.trim())) continue;
        try { base = resolveReference(href.value, file, true); }
        catch { if (dependencyErrors.length < 64) dependencyErrors.push(`Unsafe base href in ${file}`); }
        continue;
      }
      if (node.namespaceURI !== htmlNamespace || node.tagName !== 'script') {
        if (dependencyErrors.length >= 64) continue;
        const ref = resourceUrl(node)?.trim();
        if (!ref || ((node.tagName === 'area' || node.tagName === 'a') && /^(?:mailto:|tel:)/i.test(ref))) continue;
        try {
          const target = resolveReference(ref, base);
          if (target === null) {
            if (!/^data:/i.test(ref) && dependencyWarnings.size < 32) dependencyWarnings.add(`External HTML dependency in ${file}; offline availability requires review.`);
          } else if (!projectNames.has(target)) {
            dependencyErrors.push(`Missing dependency ${target} referenced by ${file}`);
          }
        } catch { dependencyErrors.push(`Unsafe dependency ${ref.slice(0, 240)} in ${file}`); }
        continue;
      }
      const attrs = Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));
      const type = (attrs.type ?? '').trim().toLowerCase();
      if (type && type !== 'module' && !jsTypes.has(type)) continue;
      if (!type && attrs.language && !jsTypes.has('text/' + attrs.language.toLowerCase())) continue;
      const mode = type === 'module' ? 'module' : 'script';
      if (attrs.src !== undefined) {
        const src = attrs.src.trim();
        try {
          if (!src) throw new Error('Empty src');
          const name = resolveReference(src, base);
          if (name === null) { if (warnings.length < 32) warnings.push(`External/embedded script in ${file} was not fetched or syntax-checked.`); continue; }
          if (!/\.(?:js|mjs)$/i.test(name)) { issue({ code: 'JS_SOURCE_UNSUPPORTED', file, message: 'Local script src must use .js or .mjs for bounded syntax inspection.' }); continue; }
          const script = files.get(name);
          if (!script) { issue({ code: 'JS_SOURCE_MISSING', file, message: `Missing local script: ${name}` }); continue; }
          referenced.add(name);
          if (script.length > 1024 * 1024) { budget(name, script.length); continue; }
          check({ file: name, mode, line: 1, column: 1 }, script.toString('utf8'));
        } catch { issue({ code: 'JS_SOURCE_PATH', file, message: 'Script src must resolve to an ordinary project-relative file.' }); }
      } else {
        const location = node.sourceCodeLocation?.startTag;
        check({ file, mode, line: location?.endLine ?? 1, column: location?.endCol ?? 1, inline: ++inline },
          node.childNodes.map(child => 'value' in child ? child.value : '').join(''));
      }
    }
  }
  for (const [file, data] of files) {
    if (!/\.(?:js|mjs)$/i.test(file) || referenced.has(file) || stopped) continue;
    if (data.length > 1024 * 1024) { budget(file, data.length); continue; }
    // ponytail: unbound .js loading mode is unknown; check either grammar until module graph analysis is needed.
    check({ file, mode: /\.mjs$/i.test(file) ? 'module' : 'script-or-module', line: 1, column: 1 }, data.toString('utf8'));
  }
  return { javascript: { status: issues.length ? 'failed' as const : 'passed' as const,
    parser: `acorn@${version}`, checked, issues, warnings, runtime: 'unverified' as const },
    dependencyErrors, dependencyWarnings: [...dependencyWarnings] };
}

if (process.argv[2] === '--parse-stdin') {
  const { sources, names }: { sources: [string,string][]; names: string[] } = JSON.parse(readFileSync(0, 'utf8'));
  const files = new Map(sources.map(([file, base64]) => [file, Buffer.from(base64, 'base64')]));
  process.stdout.write(JSON.stringify(parseWebSources(files, new Set(names))));
}
