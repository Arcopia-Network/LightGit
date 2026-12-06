/**
 * LightGit Markdown renderer (GitHub-flavoured).
 *
 * Pipeline: remark-parse -> remark-gfm (tables, task lists, strikethrough,
 * autolinks, footnotes) -> LightGit references (@user, #123, owner/repo#123,
 * commit SHAs) -> remark-rehype (raw HTML allowed) -> rehype-raw ->
 * rehype-sanitize (GitHub-like schema, so user HTML can never run scripts)
 * -> rehype-slug (heading anchors) -> Shiki highlighting of fenced code ->
 * HTML string.
 *
 * Highlighting happens after sanitizing, on the already-cleaned tree, and
 * emits dual-theme CSS variables (light / dark) so the same HTML works in
 * both color schemes. Shiki runs with the JavaScript regex engine (no WASM),
 * which works in Node and in the browser.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';
import rehypeSlug from 'rehype-slug';
import rehypeStringify from 'rehype-stringify';
import { visit, SKIP } from 'unist-util-visit';
import type { Root as MdRoot, PhrasingContent, Text as MdText, Parent as MdParent } from 'mdast';
import type { Element, Root as HastRoot, ElementContent } from 'hast';
import { createHighlighter, createJavaScriptRegexEngine, bundledLanguages, type Highlighter, type BundledLanguage } from 'shiki';

export interface RenderContext {
  /** Owner of the repository the text belongs to (for #123 links) */
  owner?: string;
  /** Repository name (for #123 links) */
  repo?: string;
  /** Base URL for relative links/images inside a repository (e.g. /owner/repo/src/branch/main) */
  baseUrl?: string;
  /** Base URL for raw files (images), e.g. /api/v1/repos/owner/repo/raw/<path>?ref=main */
  rawBaseUrl?: string;
  /** Disable code highlighting (faster, e.g. for previews) */
  highlight?: boolean;
  /** Task-list checkboxes become interactive (data-task-index attributes) */
  interactiveTasks?: boolean;
}

export interface CodeThemes {
  light: string;
  dark: string;
}

const DEFAULT_THEMES: CodeThemes = { light: 'github-light', dark: 'github-dark-dimmed' };

/* --------------------------- highlighter cache --------------------------- */

let highlighterPromise: Promise<Highlighter> | null = null;
let highlighterThemes: CodeThemes = DEFAULT_THEMES;
const loadedLangs = new Set<string>();

function getHighlighter(themes: CodeThemes): Promise<Highlighter> {
  if (!highlighterPromise || themes.light !== highlighterThemes.light || themes.dark !== highlighterThemes.dark) {
    highlighterThemes = themes;
    loadedLangs.clear();
    highlighterPromise = createHighlighter({
      themes: [themes.light, themes.dark],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  }
  return highlighterPromise;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  py: 'python',
  rb: 'ruby',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  'c++': 'cpp',
  cs: 'csharp',
  kt: 'kotlin',
  ps1: 'powershell',
  dockerfile: 'docker',
  tf: 'terraform',
  gql: 'graphql',
  text: 'plaintext',
  txt: 'plaintext',
};

export function normalizeLanguage(lang: string | undefined | null): string | null {
  if (!lang) return null;
  const l = lang.toLowerCase().trim();
  const resolved = LANGUAGE_ALIASES[l] ?? l;
  if (resolved === 'plaintext') return null;
  return resolved in bundledLanguages ? resolved : null;
}

async function ensureLanguage(hl: Highlighter, lang: string): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;
  try {
    await hl.loadLanguage(lang as BundledLanguage);
    loadedLangs.add(lang);
    return true;
  } catch {
    return false;
  }
}

/**
 * Highlight a whole file / snippet to per-line HTML (used by the blob view,
 * blame and diffs). Lines are returned without the trailing newline.
 */
export async function highlightLines(code: string, language: string | null, themes: CodeThemes = DEFAULT_THEMES): Promise<string[]> {
  const lang = normalizeLanguage(language);
  const plain = () => code.split('\n').map(escapeHtml);
  if (!lang || code.length > 512 * 1024) return plain();
  const hl = await getHighlighter(themes);
  if (!(await ensureLanguage(hl, lang))) return plain();
  const tokens = hl.codeToTokens(code, { lang: lang as BundledLanguage, themes: { light: themes.light, dark: themes.dark }, defaultColor: false });
  return tokens.tokens.map((line) =>
    line
      .map((t) => {
        const style = t.htmlStyle ? Object.entries(t.htmlStyle).map(([k, v]) => `${k}:${v}`).join(';') : '';
        return style ? `<span style="${escapeAttr(style)}">${escapeHtml(t.content)}</span>` : escapeHtml(t.content);
      })
      .join(''),
  );
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

/* ------------------------------- references ------------------------------ */

const REF_PATTERN =
  /(^|[^\w/@#`])(?:(@)([A-Za-z0-9][A-Za-z0-9._-]{0,98})|([A-Za-z0-9][A-Za-z0-9._-]{0,98})\/([A-Za-z0-9][A-Za-z0-9._-]{0,98})#(\d+)|#(\d+)|\b([0-9a-f]{7,40})\b)(?=$|[^\w-])/g;

/** Turn @user, #123, owner/repo#123 and commit SHAs into links (outside code and links) */
function remarkReferences(ctx: RenderContext) {
  return (tree: MdRoot) => {
    visit(tree, 'text', (node: MdText, index, parent: MdParent | undefined) => {
      if (!parent || index === undefined) return;
      if (parent.type === 'link' || parent.type === 'linkReference') return;
      const value = node.value;
      REF_PATTERN.lastIndex = 0;
      if (!REF_PATTERN.test(value)) return;
      REF_PATTERN.lastIndex = 0;
      const out: PhrasingContent[] = [];
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = REF_PATTERN.exec(value))) {
        const lead = m[1] ?? '';
        const start = m.index + lead.length;
        const token = m[0].slice(lead.length);
        let url: string | null = null;
        let className = '';
        if (m[2] && m[3]) {
          url = `/${m[3]}`;
          className = 'mention';
        } else if (m[4] && m[5] && m[6]) {
          url = `/${m[4]}/${m[5]}/issues/${m[6]}`;
          className = 'issue-ref';
        } else if (m[7] && ctx.owner && ctx.repo) {
          url = `/${ctx.owner}/${ctx.repo}/issues/${m[7]}`;
          className = 'issue-ref';
        } else if (m[8] && ctx.owner && ctx.repo && /[a-f]/.test(m[8]) && /\d/.test(m[8])) {
          url = `/${ctx.owner}/${ctx.repo}/commit/${m[8]}`;
          className = 'commit-ref';
        }
        if (!url) continue;
        if (start > last) out.push({ type: 'text', value: value.slice(last, start) });
        const label = className === 'commit-ref' ? token.slice(0, 7) : token;
        out.push({ type: 'link', url, data: { hProperties: { className: [className] } }, children: [{ type: className === 'commit-ref' ? 'inlineCode' : 'text', value: label } as PhrasingContent] });
        last = start + token.length;
      }
      if (out.length === 0) return;
      if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
      parent.children.splice(index, 1, ...(out as typeof parent.children));
      return [SKIP, index + out.length];
    });
  };
}

/* -------------------------- link / image rewriting ------------------------ */

function isRelative(url: string): boolean {
  return !/^([a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(url);
}

function joinUrl(base: string, rel: string): string {
  const [path = '', query = ''] = base.split('?');
  const segments = `${path.replace(/\/+$/, '')}/${rel.replace(/^\.\//, '')}`.split('/');
  const out: string[] = [];
  for (const s of segments) {
    if (s === '..') out.pop();
    else if (s !== '.') out.push(s);
  }
  return `${out.join('/')}${query ? `?${query}` : ''}`;
}

/** Rewrite relative links / images, harden external links, number task-list checkboxes */
function rehypeRepoLinks(ctx: RenderContext) {
  return (tree: HastRoot) => {
    let taskIndex = 0;
    visit(tree, 'element', (node: Element) => {
      if (node.tagName === 'a') {
        const href = String(node.properties.href ?? '');
        if (href && isRelative(href) && ctx.baseUrl) node.properties.href = joinUrl(ctx.baseUrl, href);
        if (/^https?:\/\//i.test(href)) {
          node.properties.rel = ['nofollow', 'noopener', 'noreferrer'];
          node.properties.target = '_blank';
        }
      } else if (node.tagName === 'img') {
        const src = String(node.properties.src ?? '');
        if (src && isRelative(src) && ctx.rawBaseUrl) {
          const [base = '', query = ''] = ctx.rawBaseUrl.split('?');
          node.properties.src = `${joinUrl(base, src)}${query ? `?${query}` : ''}`;
        }
        node.properties.loading = 'lazy';
      } else if (node.tagName === 'input' && node.properties.type === 'checkbox') {
        node.properties.dataTaskIndex = String(taskIndex);
        taskIndex += 1;
        if (ctx.interactiveTasks) delete node.properties.disabled;
      } else if (node.tagName === 'table') {
        node.properties.className = ['md-table'];
      }
    });
  };
}

/* ------------------------------ code blocks ------------------------------ */

function rehypeHighlight(themes: CodeThemes) {
  return async (tree: HastRoot) => {
    const blocks: Array<{ pre: Element; code: Element; lang: string | null; text: string }> = [];
    visit(tree, 'element', (node: Element) => {
      if (node.tagName !== 'pre') return;
      const code = node.children.find((c): c is Element => c.type === 'element' && c.tagName === 'code');
      if (!code) return;
      const classes = (code.properties.className as string[] | undefined) ?? [];
      const langClass = classes.find((c) => String(c).startsWith('language-'));
      const lang = langClass ? String(langClass).slice('language-'.length) : null;
      const text = textOf(code);
      blocks.push({ pre: node, code, lang, text });
    });
    if (blocks.length === 0) return;
    const hl = await getHighlighter(themes);
    for (const b of blocks) {
      const lang = normalizeLanguage(b.lang);
      b.pre.properties.className = ['code-block'];
      b.pre.properties.dataLanguage = b.lang ?? 'text';
      if (!lang || !(await ensureLanguage(hl, lang))) continue;
      const hast = hl.codeToHast(b.text.replace(/\n$/, ''), { lang: lang as BundledLanguage, themes: { light: themes.light, dark: themes.dark }, defaultColor: false });
      const pre = hast.children.find((c): c is Element => c.type === 'element' && c.tagName === 'pre');
      const code = pre?.children.find((c): c is Element => c.type === 'element' && c.tagName === 'code');
      if (!pre || !code) continue;
      const { class: shikiClass, className: _ignored, ...rest } = pre.properties as Record<string, unknown>;
      void _ignored;
      const extra = typeof shikiClass === 'string' ? shikiClass.split(/\s+/).filter(Boolean) : [];
      b.pre.properties = { ...(rest as Element['properties']), className: ['code-block', ...new Set(['shiki', ...extra])], dataLanguage: b.lang ?? lang };
      b.pre.children = [code as ElementContent];
    }
  };
}

function textOf(node: Element | ElementContent): string {
  if (node.type === 'text') return node.value;
  if (node.type === 'element') return node.children.map((c) => textOf(c)).join('');
  return '';
}

/* --------------------------------- schema --------------------------------- */

const schema: SanitizeSchema = {
  ...defaultSchema,
  // Keep heading ids generated by rehype-slug unprefixed ("user-content-" is applied by default)
  clobberPrefix: '',
  attributes: {
    ...defaultSchema.attributes,
    // The default schema already has a className rule for footnotes; sanitize uses the first
    // matching rule, so it is replaced by one that allows both
    a: [
      ...(defaultSchema.attributes?.a ?? []).filter((d) => !(Array.isArray(d) && d[0] === 'className')),
      ['className', 'mention', 'issue-ref', 'commit-ref', 'anchor', 'data-footnote-backref'] as [string, ...string[]],
    ],
    code: [...(defaultSchema.attributes?.code ?? []), ['className', /^language-./] as [string, RegExp]],
    input: [...(defaultSchema.attributes?.input ?? []), ['dataTaskIndex']],
    div: [...(defaultSchema.attributes?.div ?? []), ['align']],
    p: [...(defaultSchema.attributes?.p ?? []), ['align']],
    img: [...(defaultSchema.attributes?.img ?? []), 'width', 'height', 'align'],
    '*': [...(defaultSchema.attributes?.['*'] ?? []), 'title'],
  },
  tagNames: [...(defaultSchema.tagNames ?? []), 'details', 'summary', 'kbd', 'sup', 'sub', 'mark'],
};

/* ---------------------------------- API ---------------------------------- */

/** Render Markdown to sanitized HTML */
export async function renderMarkdown(markdown: string, ctx: RenderContext = {}, themes: CodeThemes = DEFAULT_THEMES): Promise<string> {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkReferences, ctx)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeSanitize, schema)
    .use(rehypeSlug)
    .use(rehypeRepoLinks, ctx);
  if (ctx.highlight !== false) processor.use(rehypeHighlight, themes);
  processor.use(rehypeStringify);
  const file = await processor.process(markdown);
  return String(file);
}

/** Count GitHub task-list items: [done, total] */
export function taskProgress(markdown: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const m of markdown.matchAll(/^\s*[-*+] \[( |x|X)\] /gm)) {
    total += 1;
    if (m[1] !== ' ') done += 1;
  }
  return { done, total };
}

/** Toggle the n-th task-list checkbox in the Markdown source */
export function toggleTask(markdown: string, index: number, checked: boolean): string {
  let i = -1;
  return markdown.replace(/^(\s*[-*+] \[)( |x|X)(\] )/gm, (all, a: string, _b: string, c: string) => {
    i += 1;
    return i === index ? `${a}${checked ? 'x' : ' '}${c}` : all;
  });
}
