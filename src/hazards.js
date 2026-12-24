// What a page’s own style sheets and scripts rely on that an option may change—found by comparing
// output with and without the option, and matching what changed against what the page references

import { transform, transformStyleAttribute } from 'lightningcss';
import { parse } from 'parse5';

/**
 * `risk`: likely breaks the page; `check`: may break it, which a render check can settle;
 * `note`: can’t be ruled out
 * @typedef {{level: 'risk' | 'check' | 'note', message: string, mode?: string}} Hazard
 */

/**
 * @typedef {object} PageContext
 * @prop {Set<string>} scriptStrings Words in string literals of scripts and event handlers
 * @prop {string} scriptText
 * @prop {string[]} scriptsUnread Script URLs that couldn’t be read
 * @prop {string[]} stylesUnread Style sheet URLs that couldn’t be read, including imported ones
 * @prop {Set<string>} attributeRefs Attribute names that style sheets select on or scripts query
 * @prop {Set<string>} idRefs IDs that style sheets select on
 * @prop {(CssRule & {text: string})[]} whitespaceRules Rules that keep whitespace, outside `pre` and `textarea`
 */

/**
 * A style rule, with its selector as written and, if nested, its parent
 * @typedef {{selectors: Selector[], parent: CssRule | null, declarations: Declaration[], selector: string}} CssRule
 */

/** @typedef {import('lightningcss').Declaration} Declaration */
/** @typedef {import('lightningcss').Rule} Rule */
/** @typedef {import('lightningcss').Selector} Selector */
/** @typedef {import('lightningcss').SelectorComponent} SelectorComponent */
/** @typedef {import('parse5').DefaultTreeAdapterMap['node']} Node */
/** @typedef {import('parse5').DefaultTreeAdapterMap['element']} Element */

const MAX_PER_KIND = 3;

/** @type {Record<string, string>} */
const MODES = { 'quirks': 'quirks mode', 'limited-quirks': 'almost standards mode', 'no-quirks': 'standards mode' };
const RE_STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const RE_WORD = /[\w-]+/g;
// Names as CSS allows them, including non-ASCII characters
const RE_NAME = /[\w\u0080-\uFFFF-]+/g;
// What separates classes in HTML, unlike JavaScript’s `\s`, which includes no-break spaces
const RE_WHITESPACE_ASCII = /[ \t\n\f\r]+/;
// URLs that, unquoted, may hold braces
const RE_URL_UNQUOTED = /url\(\s*(?=[^\s"')])/iy;
const RE_ESCAPE_JS = /\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([\s\S]))/gi;
/** @type {Record<string, string>} */
const ESCAPES_JS = { 'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t', 'v': '\v', '0': '\0' };
const RE_ATTRIBUTE_SELECTOR = /\[\s*([\w-]+)\s*(?=[~|^$*]?=|\])/g;
const RE_ATTRIBUTE_CALL = /\b(?:get|has|remove|set|toggle)Attribute(?:NS)?\(\s*(?:[^,()]*,\s*)?["'`]([\w-]+)/g;
const RE_READS_COMMENTS = /SHOW_COMMENT|COMMENT_NODE|nodeType\s*[!=]==?\s*8\b|\.childNodes\b[^;]*\.data\b/;
const RE_SCRIPT_JS = /^(?:|module|(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/javascript1\.[0-5]|text\/jscript|text\/livescript)$/i;
const KEYWORDS_WHITESPACE_KEPT = new Set(['break-spaces', 'pre', 'pre-line', 'pre-wrap', 'preserve', 'preserve-breaks', 'preserve-spaces']);
const PROPERTIES_WHITESPACE = new Set(['white-space', 'white-space-collapse']);
const SELECTORS_PREFORMATTED = new Set(['pre', 'textarea']);

// Conditional comments only matter to Internet Explorer 9 and older
const RE_COMMENT_CONDITIONAL = /^\[if\b|<!\[endif\]$/i;
/** @type {[RegExp, string][]} */
const COMMENTS_MEANINGFUL = [
  [/^\s*\/?ko(?:\s|$)/, 'Knockout binding'],
  [/^\s*google(?:off|on)\s*:/i, 'search appliance directive'],
  [/^\s*\/?esi\b|^\s*<\/?esi:/i, 'Edge Side Includes'],
  [/^\?lit\$|^\s*lit-part\b/, 'Lit marker'],
  [/^\s*\/?\$[!?]?\s*$|^\s*[[\]]\s*$|^\s*(?:teleport|v-if)\b/, 'hydration marker'],
  [/^\s*\/?noindex\s*$/i, 'indexing directive'],
  [/^\s*\/?wp:/, 'WordPress block delimiter'],
  [/^\s*(?:Instance|Template)(?:Begin|End)\b|^\s*#(?:Begin|End)(?:Library|Template)/, 'template editor region']
];

const OPTIONS_ATTRIBUTES = new Set(['collapseAttributeWhitespace', 'collapseBooleanAttributes', 'removeDefaultTypeAttributes', 'removeEmptyAttributes', 'removeRedundantAttributes', 'sortClassNames']);
const OPTIONS_WHITESPACE = new Set(['collapseInlineTagWhitespace', 'collapseNoBreakSpaces', 'collapseWhitespace', 'trimCustomFragments']);

/** @param {string} text */
const clip = (text, length = 60) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

/**
 * Visits a parse5 node and all nodes within it, depth first, including the contents
 * of `template` elements
 * @param {Node} node
 * @param {(node: Node) => void} visit
 */
export function walk(node, visit) {
  visit(node);
  const content = /** @type {{content?: Node}} */ (node).content;
  for (const child of [...('childNodes' in node ? node.childNodes : []), ...(content ? [content] : [])]) {
    walk(/** @type {Node} */ (child), visit);
  }
}

/** @param {string} html */
function elementsOf(html) {
  /** @type {Element[]} */
  const elements = [];
  walk(parse(html), (node) => {
    if ('tagName' in node) elements.push(node);
  });
  return elements;
}

/**
 * @param {Element} element
 * @param {string} name
 */
const attr = (element, name) => element.attrs.find((item) => item.name === name)?.value;

/** @param {Element} element */
const textOf = (element) => element.childNodes.map((child) => 'value' in child ? child.value : '').join('');

/**
 * Keys counted more often in `before` than in `after`
 * @param {string[]} before
 * @param {string[]} after
 */
function removed(before, after) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const key of before) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of after) counts.set(key, (counts.get(key) ?? 0) - 1);
  return [...counts].filter(([, count]) => count > 0).map(([key]) => key);
}

/**
 * Turns class names and IDs into what selectors tell them apart by: in quirks mode, regardless of
 * the case of ASCII letters
 * @param {string} html Page whose mode counts
 * @returns {(name: string) => string}
 */
const foldFor = (html) => String(parse(html).mode) === 'quirks'
  ? (name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
  : (name) => name;

/**
 * Text of a JavaScript string literal, with escapes decoded
 * @param {string} text
 */
const unescapeJs = (text) => text.replace(RE_ESCAPE_JS, (_, braced, unicode, hex, char) => {
  if (char !== undefined) return ESCAPES_JS[char] ?? char;
  const code = parseInt(braced ?? unicode ?? hex, 16);
  return code <= 0x10FFFF ? String.fromCodePoint(code) : '\uFFFD';
});

/**
 * Components of selectors, including those in arguments like `:is()`, however deeply nested
 * @param {unknown} value
 */
function componentsOf(value) {
  /** @type {{type?: unknown, name?: unknown}[]} */
  const components = [];
  for (const stack = [value]; stack.length;) {
    const item = stack.pop();
    if (!item || typeof item !== 'object') continue;
    if (!Array.isArray(item) && 'type' in item) components.push(item);
    stack.push(...Object.values(item).reverse());
  }
  return components;
}

/**
 * Names of the classes (`.name`), IDs (`#name`), and attributes (`[name]`) rules select on
 * @param {CssRule[]} rules
 */
const namesOf = (rules) => rules.flatMap((rule) => componentsOf(rule.selectors).flatMap(({ type, name }) => {
  const prefix = { class: '.', id: '#', attribute: '[' }[String(type)];
  return prefix && typeof name === 'string' ? [prefix + name] : [];
}));

/**
 * A declaration that keeps whitespace, as text
 * @param {Declaration} declaration
 */
function keepingWhitespace(declaration) {
  const [name, values] = declaration.property === 'custom' ? [declaration.value.name, declaration.value.value]
    : declaration.property === 'unparsed' ? [declaration.value.propertyId.property, declaration.value.value]
    : [declaration.property, [declaration.value]];
  if (!PROPERTIES_WHITESPACE.has(name.toLowerCase())) return;
  const keywords = /** @type {unknown[]} */ (values).flatMap((value) => {
    if (typeof value === 'string') return value.split(' ');
    const token = /** @type {{type?: unknown, value?: {type?: unknown, value?: unknown}}} */ (value);
    return token.type === 'token' && token.value?.type === 'ident' ? [String(token.value.value)] : [];
  }).map((keyword) => keyword.toLowerCase());
  return keywords.some((keyword) => KEYWORDS_WHITESPACE_KEPT.has(keyword)) ? `${name.toLowerCase()}: ${keywords.join(' ')}` : undefined;
}

/**
 * Whether an unquoted URL, which may hold braces, starts at `index`
 * @param {string} code
 * @param {number} index
 */
function startsUnquotedUrl(code, index) {
  // Not where `url` ends a longer identifier, which may include non-ASCII characters
  if (/[\w\u0080-\uFFFF-]/.test(code[index - 1] ?? '')) return false;
  RE_URL_UNQUOTED.lastIndex = index;
  return RE_URL_UNQUOTED.test(code);
}

/**
 * The contents of the first block at or after `offset`, up to the end where it isn’t closed,
 * skipping comments, strings, and unquoted URLs
 * @param {string} code
 * @param {number} offset
 */
export function blockAt(code, offset) {
  let depth = 0;
  let start = -1;
  for (let index = offset; index < code.length; index++) {
    const char = code[index];
    if (char === '\\') {
      index++;
    } else if (char === '/' && code[index + 1] === '*') {
      const end = code.indexOf('*/', index + 2);
      if (end < 0) break;
      index = end + 1;
    } else if (char === '"' || char === "'") {
      for (index++; index < code.length && code[index] !== char && code[index] !== '\n'; index++) if (code[index] === '\\') index++;
    } else if (startsUnquotedUrl(code, index)) {
      for (index = code.indexOf('(', index) + 1; index < code.length && code[index] !== ')'; index++) if (code[index] === '\\') index++;
    } else if (char === '{') {
      if (depth++ === 0) start = index + 1;
    } else if (char === '}' && depth && --depth === 0) {
      return code.slice(start, index);
    }
  }
  return start < 0 ? null : code.slice(start);
}

/**
 * Style rules of a style sheet, including nested ones, and what it imports; as in browsers,
 * invalid rules are dropped
 * @param {string} css
 */
function readStyles(css) {
  /** @type {CssRule[]} */
  const rules = [];
  /** @type {string[]} */
  const imports = [];
  /**
   * @param {string} code
   * @param {CssRule | null} parentTop Parent of top-level rules
   * @param {string} [selectorTop] Selector to show for top-level rules
   */
  const read = (code, parentTop, selectorTop) => {
    const lineStarts = [0, ...[...code.matchAll(/\r\n|[\n\r\f]/g)].map((match) => match.index + match[0].length)];
    /** @param {{line: number, column: number}} loc */
    const offsetAt = ({ line, column }) => (lineStarts[line] ?? 0) + column - 1;
    /** @param {{line: number, column: number}} loc */
    const selectorAt = (loc) => {
      const offset = offsetAt(loc);
      const end = code.indexOf('{', offset);
      return code.slice(offset, end < 0 ? undefined : end).trim();
    };
    /**
     * @param {Rule[]} children
     * @param {CssRule | null} parent
     */
    const collect = (children, parent) => {
      for (const child of children) {
        if (child.type === 'import') {
          imports.push(child.value.url);
        } else if (child.type === 'style') {
          const { declarations = [], importantDeclarations = [] } = child.value.declarations ?? {};
          const selector = selectorTop && parent === parentTop ? selectorTop : selectorAt(child.value.loc);
          const rule = { selectors: child.value.selectors, parent, declarations: [...declarations, ...importantDeclarations], selector };
          rules.push(rule);
          collect(child.value.rules ?? [], rule);
        } else if (child.type === 'scope') {
          // `&` in a scope stands for its root, which, without a selector, may be any element
          const { scopeStart, scopeEnd, rules: scoped, loc } = child.value;
          const scope = { selectors: scopeStart ?? [[]], parent, declarations: [], selector: selectorAt(loc) };
          rules.push(scope);
          if (scopeEnd) rules.push({ ...scope, selectors: scopeEnd, parent: scope });
          // Read again as nested in the root, as Lightning CSS drops what top-level scopes
          // declare directly (https://github.com/parcel-bundler/lightningcss/issues/1165)
          const body = blockAt(code, offsetAt(loc));
          if (body === null) {
            collect(scoped, scope);
          } else {
            read(`&{${body}}`, scope, scope.selector);
          }
        } else if (child.type === 'nested-declarations' && parent) {
          const { declarations = [], importantDeclarations = [] } = child.value.declarations ?? {};
          rules.push({ ...parent, selectors: [[{ type: 'nesting' }]], parent, declarations: [...declarations, ...importantDeclarations] });
        } else if ('value' in child && child.value && 'rules' in child.value && Array.isArray(child.value.rules)) {
          collect(/** @type {Rule[]} */ (child.value.rules), parent);
        }
      }
    };
    /** @type {Rule[]} */
    let sheetRules = [];
    try {
      transform({ filename: 'style.css', code: Buffer.from(code), errorRecovery: true, visitor: { StyleSheet: (sheet) => { sheetRules = sheet.rules; } } });
    } catch {
      // Errors aren’t recovered from in every case, and a style sheet that can’t be read has no
      // rules
    }
    collect(sheetRules, parentTop);
  };
  read(css, null);
  return { rules, imports };
}

/**
 * Rules that some element may match, judged by the tag, classes, IDs, and attributes of the last
 * compound of each selector—erring toward a match
 * @template {CssRule} T
 * @param {T[]} rules
 * @param {string} html
 */
function rulesMatching(rules, html) {
  const elements = elementsOf(html);
  const fold = foldFor(html);
  /** @type {Map<CssRule, Set<Element>>} */
  const matched = new Map();
  /**
   * @param {CssRule} rule
   * @returns {Set<Element>}
   */
  const matching = (rule) => {
    const known = matched.get(rule);
    if (known) return known;
    const compounds = rule.selectors.map((selector) => selector.slice(selector.findLastIndex((component) => component.type === 'combinator') + 1));
    /**
     * @param {SelectorComponent} component
     * @param {Element} element
     */
    const fits = (component, element) => {
      switch (component.type) {
        case 'type': return element.tagName.toLowerCase() === component.name.toLowerCase();
        case 'class': return fold(attr(element, 'class') ?? '').split(RE_WHITESPACE_ASCII).includes(fold(component.name));
        case 'id': return fold(attr(element, 'id') ?? '') === fold(component.name);
        case 'attribute': return element.attrs.some((item) => item.name === component.name.toLowerCase());
        case 'nesting': return !rule.parent || matching(rule.parent).has(element);
        default: return true;
      }
    };
    const found = new Set(elements.filter((element) => compounds.some((compound) => compound.every((component) => fits(component, element)))));
    matched.set(rule, found);
    return found;
  };
  return rules.filter((rule) => matching(rule).size);
}

/**
 * Collects what a page’s style sheets and scripts reference
 * @param {import('./pages.js').Page} page
 * @returns {Promise<PageContext>}
 */
export async function analyzePage(page) {
  /** @type {string[]} */
  const scripts = [];
  /** @type {string[]} */
  const scriptsUnread = [];
  /** @type {Set<string>} */
  const stylesUnread = new Set();
  /** @type {CssRule[]} */
  const rules = [];
  /** @type {Set<string>} */
  const attributeRefs = new Set();
  /** @type {Set<string>} */
  const idRefs = new Set();
  /** @type {Promise<void>[]} */
  const pending = [];
  /** @type {Set<string>} */
  const imported = new Set();

  /**
   * Adds a style sheet and, where local or same-origin, what it imports
   * @param {string} css
   * @param {string | null} base Reference of the style sheet, if not in the page
   */
  const addStyles = (css, base) => {
    const styles = readStyles(css);
    rules.push(...styles.rules);
    for (const name of namesOf(styles.rules)) {
      if (name.startsWith('[')) attributeRefs.add(name.slice(1).toLowerCase());
      if (name.startsWith('#')) idRefs.add(name.slice(1));
    }
    for (const ref of styles.imports) {
      let target;
      try {
        target = base === null ? ref : page.resolve(ref, base);
      } catch {
        continue;
      }
      if (imported.has(target)) continue;
      imported.add(target);
      loadStyles(target);
    }
  };

  /** @param {string} ref */
  const loadStyles = (ref) => {
    pending.push(page.load(ref).then((sheet) => { sheet ? addStyles(sheet.text, sheet.ref) : stylesUnread.add(ref); }));
  };

  for (const element of elementsOf(page.html)) {
    for (const { name, value } of element.attrs) {
      if (/^on[a-z]{3,}$/.test(name)) scripts.push(value);
      if (name === 'style') {
        /** @type {Declaration[]} */
        const declarations = [];
        try {
          transformStyleAttribute({ code: Buffer.from(value), errorRecovery: true, visitor: { Declaration: (declaration) => { declarations.push(declaration); } } });
        } catch {
          // As with style sheets
        }
        rules.push({ selectors: [[{ type: 'attribute', name: 'style', namespace: null, operation: null }]], parent: null, declarations, selector: '[style]' });
      }
    }
    if (element.tagName === 'script' && RE_SCRIPT_JS.test((attr(element, 'type') ?? '').trim())) {
      const src = attr(element, 'src');
      if (src === undefined) {
        scripts.push(textOf(element));
      } else {
        pending.push(page.load(src).then((script) => { script === null ? scriptsUnread.push(src) : scripts.push(script.text); }));
      }
    } else if (element.tagName === 'style') {
      addStyles(textOf(element), null);
    } else if (element.tagName === 'link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(attr(element, 'rel') ?? '')) {
      const href = attr(element, 'href');
      if (href) loadStyles(href);
    }
  }
  // Imports add to what is pending while it settles
  while (pending.length) await Promise.all(pending.splice(0));

  const scriptText = scripts.join('\n;\n');
  /** @type {Set<string>} */
  const scriptStrings = new Set();
  for (const literal of scriptText.matchAll(RE_STRING_LITERAL)) {
    const content = literal[2] ?? '';
    // Words, and what whitespace separates, for names like `md:open`, as written and decoded
    for (const text of new Set([content, unescapeJs(content)])) {
      for (const word of [...text.match(RE_WORD) ?? [], ...text.match(RE_NAME) ?? [], ...text.split(RE_WHITESPACE_ASCII)]) if (word) scriptStrings.add(word);
      for (const match of text.matchAll(RE_ATTRIBUTE_SELECTOR)) attributeRefs.add((match[1] ?? '').toLowerCase());
    }
    // Names in selectors, as in `querySelector('.md\\:open')`, decoded as in style sheets
    if (content.includes('\\')) {
      for (const name of namesOf(readStyles(`${unescapeJs(content)}{}`).rules)) {
        if (name.startsWith('[')) attributeRefs.add(name.slice(1).toLowerCase());
        else scriptStrings.add(name.slice(1));
      }
    }
  }
  for (const match of unescapeJs(scriptText).matchAll(RE_ATTRIBUTE_CALL)) attributeRefs.add((match[1] ?? '').toLowerCase());

  /** @type {(CssRule & {text: string})[]} */
  const whitespaceRules = [];
  for (const rule of rules) {
    const kept = rule.declarations.map(keepingWhitespace).find(Boolean);
    if (!kept || rule.selectors.every(([component, ...rest]) => !rest.length && component?.type === 'type' && SELECTORS_PREFORMATTED.has(component.name.toLowerCase()))) continue;
    whitespaceRules.push({ ...rule, text: `${clip(rule.selector, 40)} { ${kept} }` });
  }

  return { scriptStrings, scriptText, scriptsUnread: scriptsUnread.sort(), stylesUnread: [...stylesUnread].sort(), attributeRefs, idRefs, whitespaceRules };
}

/**
 * What may break when an option turns `before` into `after`
 * @param {string} name Candidate name
 * @param {PageContext} context
 * @param {string} before Output without the option
 * @param {string} after Output with the option
 * @returns {Hazard[]}
 */
export function findHazards(name, context, before, after) {
  if (before === after) return [];
  /** @type {Hazard[]} */
  const hazards = [];

  if (OPTIONS_WHITESPACE.has(name) && context.whitespaceRules.length) {
    const applying = rulesMatching(context.whitespaceRules, before);
    if (applying.length) {
      hazards.push({ level: 'check', message: `Collapses whitespace that CSS keeps (${applying.slice(0, 2).map((rule) => rule.text).join('; ')})` });
    }
  }

  if (name === 'removeComments') {
    /** @param {string} html */
    const comments = (html) => {
      /** @type {string[]} */
      const data = [];
      walk(parse(html), (node) => { if (node.nodeName === '#comment' && 'data' in node) data.push(node.data); });
      return data;
    };
    const gone = removed(comments(before), comments(after));
    /** @type {Map<string, number>} */
    const perLabel = new Map();
    for (const data of gone) {
      const conditional = RE_COMMENT_CONDITIONAL.test(data);
      const label = conditional ? 'conditional comment' : COMMENTS_MEANINGFUL.find(([re]) => re.test(data))?.[1];
      if (!label || (perLabel.get(label) ?? 0) >= MAX_PER_KIND) continue;
      perLabel.set(label, (perLabel.get(label) ?? 0) + 1);
      hazards.push(conditional
        ? { level: 'note', message: `Removes a conditional comment, which only Internet Explorer 9 and older read: <!--${clip(data, 40)}-->` }
        : { level: 'risk', message: `Removes a comment that looks meaningful (${label}): <!--${clip(data, 40)}-->` });
    }
    if (gone.length && RE_READS_COMMENTS.test(context.scriptText)) {
      hazards.push({ level: 'risk', message: 'Removes comments, and scripts read comments' });
    }
  }

  if (name === 'removeEmptyElements') {
    /** @param {string} html */
    const signatures = (html) => elementsOf(html).map((element) => JSON.stringify([element.tagName, attr(element, 'id') ?? '', attr(element, 'class') ?? '']));
    const gone = removed(signatures(before), signatures(after));
    const fold = foldFor(before);
    const known = new Set([...context.scriptStrings].map(fold));
    let count = 0;
    for (const signature of gone) {
      const [tag, id, classes] = /** @type {[string, string, string]} */ (JSON.parse(signature));
      const named = [id, ...classes.split(RE_WHITESPACE_ASCII)].filter((token) => token && known.has(fold(token)));
      if (named.length && count++ < MAX_PER_KIND) {
        const shown = `<${tag}${id ? ` id="${id}"` : ''}${classes ? ` class="${clip(classes, 30)}"` : ''}>`;
        hazards.push({ level: 'risk', message: `Removes empty ${shown}, which scripts may fill (${named.map((token) => `\`${token}\``).join(', ')})` });
      }
    }
    if (gone.length && context.scriptsUnread.length) {
      hazards.push({ level: 'note', message: `Removes empty elements that unread scripts may fill (${clip(context.scriptsUnread.join(', '))})` });
    }
  }

  if (name === 'removeUnusedCSS') {
    /** @param {string} html */
    const tokens = (html) => [...new Set(elementsOf(html).filter((element) => element.tagName === 'style').flatMap((element) => namesOf(readStyles(textOf(element)).rules).filter((token) => !token.startsWith('['))))];
    const gone = removed(tokens(before), tokens(after));
    const fold = foldFor(before);
    const known = new Set([...context.scriptStrings].map(fold));
    const named = gone.filter((token) => known.has(fold(token.slice(1))));
    if (named.length) {
      hazards.push({ level: 'risk', message: `Removes rules for ${named.slice(0, MAX_PER_KIND).map((token) => `\`${token}\``).join(', ')}, which scripts name and may add` });
    }
    if (gone.length && context.scriptsUnread.length) {
      hazards.push({ level: 'note', message: `Removes rules that unread scripts may need (${clip(context.scriptsUnread.join(', '))})` });
    }
  }

  if (OPTIONS_ATTRIBUTES.has(name)) {
    /** @param {string} html */
    const attributes = (html) => elementsOf(html).flatMap((element) => element.attrs.map(({ name: attrName, value }) => JSON.stringify([attrName, value])));
    const changed = new Set(removed(attributes(before), attributes(after)).map((key) => /** @type {string} */ (JSON.parse(key)[0])));
    const referenced = [...changed].filter((attrName) => context.attributeRefs.has(attrName)).sort();
    if (referenced.length) {
      hazards.push({ level: 'risk', message: `Changes ${referenced.map((attrName) => `\`${attrName}\``).join(', ')} attributes, which style sheets or scripts select on` });
    }
  }

  if (name === 'useShortDoctype') {
    const [modeBefore = '', modeAfter = ''] = [before, after].map((html) => String(parse(html).mode));
    if (modeBefore !== modeAfter) {
      const mode = MODES[modeAfter] ?? modeAfter;
      hazards.push({ level: 'check', message: `Switches the page from ${MODES[modeBefore] ?? modeBefore} to ${mode}, which can change layout`, mode });
    }
  }

  if (name === 'mergeRemovingIDs') {
    /** @param {string} html */
    const ids = (html) => elementsOf(html).flatMap((element) => element.tagName === 'script' || element.tagName === 'style' ? attr(element, 'id') ?? [] : []);
    const gone = removed(ids(before), ids(after));
    const fold = foldFor(before);
    for (const [refs, use] of /** @type {const} */ ([[context.scriptStrings, 'scripts name and may look up'], [context.idRefs, 'style sheets select on']])) {
      const known = new Set([...refs].map(fold));
      const named = gone.filter((id) => known.has(fold(id)));
      if (named.length) {
        hazards.push({ level: 'risk', message: `Removes the ID${named.length === 1 ? '' : 's'} ${named.slice(0, MAX_PER_KIND).map((id) => `\`${id}\``).join(', ')}, which ${use}` });
      }
    }
    if (gone.length && context.attributeRefs.has('id')) {
      hazards.push({ level: 'risk', message: 'Removes `id` attributes, which style sheets or scripts select on' });
    }
    if (gone.length && context.scriptsUnread.length) {
      hazards.push({ level: 'note', message: `Removes IDs that unread scripts may look up (${clip(context.scriptsUnread.join(', '))})` });
    }
    if (gone.length && context.stylesUnread.length) {
      hazards.push({ level: 'note', message: `Removes IDs that unread style sheets may select on (${clip(context.stylesUnread.join(', '))})` });
    }
  }

  /** @param {string} html */
  const countScripts = (html) => elementsOf(html).filter((element) => element.tagName === 'script').length;
  if ((name === 'mergeScripts' || name === 'mergeRemovingIDs') && /\bcurrentScript\b/.test(context.scriptText) && countScripts(after) < countScripts(before)) {
    hazards.push({ level: 'check', message: 'Scripts use `document.currentScript`, which merging changes' });
  }

  return hazards;
}