import { describe, test } from 'node:test';
import assert from 'node:assert';
import { analyzePage, blockAt, findHazards } from '../src/hazards.js';
import { createPage } from '../src/pages.js';

/**
 * @param {string} html
 * @param {Record<string, string>} [files]
 */
const analyze = (html, files = {}) => analyzePage(createPage({ id: 'test.html', html, resources: files }));

/**
 * @param {import('../src/hazards.js').Hazard[]} hazards
 * @param {string} level
 */
const levels = (hazards, level) => hazards.filter((hazard) => hazard.level === level);

describe('`analyzePage`', () => {
  test('Collects strings from inline and linked scripts, and notes scripts it can’t read', async () => {
    const context = await analyze('<script>x("is-open")</script><script src="a.js"></script><script src="https://cdn.example/b.js"></script><button onclick="y(\'on-click\')">', { 'a.js': 'z(`from-file`)' });
    assert.ok(context.scriptStrings.has('is-open'));
    assert.ok(context.scriptStrings.has('from-file'));
    assert.ok(context.scriptStrings.has('on-click'));
    assert.deepStrictEqual(context.scriptsUnread, ['https://cdn.example/b.js']);
  });

  test('Collects attribute references from style sheets and scripts', async () => {
    const context = await analyze('<link rel="stylesheet" href="a.css"><style>[data-x] {}</style><script>el.getAttribute("method"); q("[type=text]")</script>', { 'a.css': 'input[ type = "text" ] {}' });
    assert.deepStrictEqual([...context.attributeRefs].sort(), ['data-x', 'method', 'type']);
  });

  test('Collects attribute references that scripts write with escapes', async () => {
    const context = await analyze('<script>q("style[\\u0069d]"); q("[\\\\74 ype=text]"); q("[data-x]"); el.hasAttribute("m\\u0065dia")</script>');
    assert.deepStrictEqual([...context.attributeRefs].sort(), ['data-x', 'id', 'media', 'type']);
  });

  test('Collects names with non-ASCII characters from selectors and markup in scripts', async () => {
    const context = await analyze('<script>q("#主题"); q("p.größe-1:hover"); x("<b class=\'émoji\'>"); y("“quoted”")</script>');
    for (const name of ['主题', 'größe-1', 'émoji', 'quoted']) assert.ok(context.scriptStrings.has(name), name);
  });

  test('Collects style sheets that style sheets import, relative to the importing sheet', async () => {
    const context = await analyze('<link rel="stylesheet" href="css/a.css"><style>@import "/inline.css";</style>', {
      'css/a.css': '/* @import "skipped.css"; */ @import "b.css" screen; @import url(\'/c.css\');',
      '/css/b.css': '.poem { white-space: pre-line } @import "a.css";',
      '/css/a.css': '@import url(b.css);',
      '/c.css': '[data-c] {}',
      '/inline.css': '[data-inline] {}'
    });
    assert.deepStrictEqual(context.whitespaceRules.map((rule) => rule.text), ['.poem { white-space: pre-line }']);
    assert.deepStrictEqual([...context.attributeRefs].sort(), ['data-c', 'data-inline']);
  });

  test('Resolves imports relative to where a redirected style sheet ends', async () => {
    const page = createPage({ id: 'test.html', html: '<link rel="stylesheet" href="style.css">', resources: { '/v2/b.css': '.poem { white-space: pre-line }' } });
    const load = page.load;
    page.load = async (ref) => ref === 'style.css' ? { text: '@import "b.css";', ref: '/v2/style.css' } : load(ref);
    const context = await analyzePage(page);
    assert.deepStrictEqual(context.whitespaceRules.map((rule) => rule.text), ['.poem { white-space: pre-line }']);
  });

  test('Skips imports it can’t resolve, collecting the others', async () => {
    const context = await analyze('<link rel="stylesheet" href="a.css">', { 'a.css': '@import "http://[x"; @import "b.css";', '/b.css': '[data-b] {}' });
    assert.deepStrictEqual([...context.attributeRefs], ['data-b']);
  });

  test('Keeps statements with quoted semicolons and braces out of selectors', async () => {
    const context = await analyze(`<style>@import url("a;b{c.css") screen; @namespace x 'd\\'e;'; @charset "f\\";g"; .poem { white-space: pre-line }</style>`);
    assert.deepStrictEqual(context.whitespaceRules.map((rule) => rule.text), ['.poem { white-space: pre-line }']);
  });

  test('Collects rules that keep whitespace, except for `pre` and `textarea` elements', async () => {
    const context = await analyze('<style>@charset "utf-8"; pre, textarea { white-space: pre } /* Verse */ .poem { white-space: pre-line }</style><p style="white-space: break-spaces">', {});
    assert.deepStrictEqual(context.whitespaceRules.map((rule) => rule.text), ['.poem { white-space: pre-line }', '[style] { white-space: break-spaces }']);
  });

  test('Collects rules that keep whitespace by any value that does', async () => {
    const context = await analyze('<style>.a { white-space: nowrap preserve !important } .b { WHITE-SPACE-COLLAPSE: preserve-breaks } .c { white-space: nowrap } .d { white-space: var(--w) }</style>');
    assert.deepStrictEqual(context.whitespaceRules.map((rule) => rule.text), ['.a { white-space: nowrap preserve }', '.b { white-space-collapse: preserve-breaks }']);
  });

  test('Collects rules that keep whitespace from nested rules and conditional group rules', async () => {
    const context = await analyze('<style>@media print { .a { white-space: pre } } @layer x { @supports (display: grid) { .b { white-space: pre } } } .c { color: red; & .d { white-space: pre } .e { white-space: pre } white-space: pre-line } .g { @nest .h & { white-space: pre } } @keyframes f { from { white-space: pre } }</style>');
    assert.deepStrictEqual(context.whitespaceRules.map((rule) => rule.text), ['.a { white-space: pre }', '.b { white-space: pre }', '& .d { white-space: pre }', '.e { white-space: pre }', '.c { white-space: pre-line }']);
  });

  test('Ignores imports that follow other rules, as browsers do', async () => {
    const context = await analyze('<style>.a {} @import "b.css";</style>', { 'b.css': '[data-b] {}' });
    assert.deepStrictEqual([...context.attributeRefs], []);
  });

  test('Collects attribute references from nested rules and selector arguments', async () => {
    const context = await analyze('<style>.a { &[data-x] {} } :is([data-y]) {} p:has(> [DATA-Z]) {}</style>');
    assert.deepStrictEqual([...context.attributeRefs].sort(), ['data-x', 'data-y', 'data-z']);
  });

  test('Collects attribute references from scope boundaries', async () => {
    const context = await analyze('<style>@scope ([data-theme]) to ([data-end]) { p {} }</style>');
    assert.deepStrictEqual([...context.attributeRefs].sort(), ['data-end', 'data-theme']);
  });

  test('Leaves inline styles out of attribute references', async () => {
    const context = await analyze('<p style="color: red">');
    assert.deepStrictEqual([...context.attributeRefs], []);
  });
});

describe('`findHazards`', () => {
  test('Asks for a check of whitespace collapsing where CSS keeps whitespace', async () => {
    const context = await analyze('<style>.poem { white-space: pre-line }</style><div class="poem">a\nb</div>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<div class="poem">a\nb</div>', '<div class="poem">a b</div>'), 'check').length, 1);
  });

  test('Matches whitespace rules by the selector outside nested parentheses', async () => {
    const context = await analyze('<style>div:has(> .poem:not(.x)) { white-space: pre-line }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<div><p>a\nb</p></div>', '<div><p>a b</p></div>'), 'check').length, 1);
  });

  test('Keeps commas in parentheses from splitting whitespace rules', async () => {
    const context = await analyze('<style>span:is(.a, .b) { white-space: pre-line }</style>');
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="b">a\nb</p>', '<p class="b">a b</p>'), []);
  });

  test('Ignores parentheses in quotes when matching whitespace rules', async () => {
    const context = await analyze('<style>[title="("], .poem { white-space: pre-line }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<p class="poem">a\nb</p>', '<p class="poem">a b</p>'), 'check').length, 1);
  });

  test('Ignores escaped parentheses when matching whitespace rules', async () => {
    const context = await analyze('<style>div:has(.poem\\).missing) { white-space: pre-line }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<div>a\nb</div>', '<div>a b</div>'), 'check').length, 1);
  });

  test('Matches whitespace rules by escaped class names', async () => {
    for (const [selector, classes] of [['.md\\:whitespace-pre-line', 'md:whitespace-pre-line'], ['.\\32xl\\:whitespace-pre', '2xl:whitespace-pre'], ['.w-1\\/2', 'w-1/2']]) {
      const context = await analyze(`<style>${selector} { white-space: pre-line }</style>`);
      assert.strictEqual(levels(findHazards('collapseWhitespace', context, `<p class="${classes}">a\nb</p>`, `<p class="${classes}">a b</p>`), 'check').length, 1, selector);
    }
  });

  test('Ends escapes only at CSS whitespace', async () => {
    const context = await analyze('<style>#\\61\u00A0z { white-space: pre-line }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<p id="a\u00A0z">a\nb</p>', '<p id="a\u00A0z">a b</p>'), 'check').length, 1);
  });

  test('Matches whitespace rules by class names and IDs regardless of case in quirks mode only', async () => {
    for (const selector of ['.Poem', '#Verse']) {
      const context = await analyze(`<style>${selector} { white-space: pre-line }</style>`);
      const [before, after] = ['<p class="poem" id="verse">a\nb</p>', '<p class="poem" id="verse">a b</p>'];
      assert.strictEqual(levels(findHazards('collapseWhitespace', context, before, after), 'check').length, 1, selector);
      assert.deepStrictEqual(findHazards('collapseWhitespace', context, `<!doctype html>${before}`, `<!doctype html>${after}`), [], selector);
    }
  });

  test('Flags removed elements and style rules that scripts name regardless of case in quirks mode only', async () => {
    const context = await analyze('<script>document.querySelector(".Menu"); document.querySelector("#Main")</script>');
    for (const [name, before, after] of /** @type {const} */ ([
      ['removeEmptyElements', '<div class="menu"></div><p id="main"></p><p>a</p>', '<p>a</p>'],
      ['removeUnusedCSS', '<style>.menu{color:red}#main{color:red}</style>', '<style></style>']
    ])) {
      const messages = levels(findHazards(name, context, before, after), 'risk').map((hazard) => hazard.message).join();
      assert.match(messages, /menu/, name);
      assert.match(messages, /main/, name);
      assert.deepStrictEqual(findHazards(name, context, `<!doctype html>${before}`, `<!doctype html>${after}`), [], name);
    }
  });

  test('Matches whitespace rules by attribute selectors whatever their values hold', async () => {
    for (const [selector, element] of [['a[href$=".txt"]', '<a href="x.txt">'], ['[title="a b"]', '<p title="a b">'], ['p[class~=x]', '<p class="x">'], ['a[href=\\#main]', '<a href="#main">']]) {
      const context = await analyze(`<style>${selector} { white-space: pre-line }</style>`);
      assert.strictEqual(levels(findHazards('collapseWhitespace', context, `${element}a\nb`, `${element}a b`), 'check').length, 1, selector);
    }
    for (const selector of ['span[title="a, .b"]', 'span[class~=b]']) {
      const context = await analyze(`<style>${selector} { white-space: pre-line }</style>`);
      assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="b">a\nb</p>', '<p class="b">a b</p>'), [], selector);
    }
  });

  test('Matches nested whitespace rules by their parent rules', async () => {
    const context = await analyze('<style>.poem { &:hover { white-space: pre-line } }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<p class="poem">a\nb</p>', '<p class="poem">a b</p>'), 'check').length, 1);
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="prose">a\nb</p>', '<p class="prose">a b</p>'), []);
  });

  test('Matches whitespace rules nested in scopes by the scope root', async () => {
    const context = await analyze('<style>.x { @scope (.card) { & { white-space: pre } } } @scope (.list) { & { white-space: pre-line } }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<p class="card">a\nb</p>', '<p class="card">a b</p>'), 'check').length, 1);
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<ul class="list">a\nb</ul>', '<ul class="list">a b</ul>'), 'check').length, 1);
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="x">a\nb</p>', '<p class="x">a b</p>'), []);
  });

  test('Matches whitespace rules declared directly in top-level scopes by the scope root, which Lightning CSS drops', async () => {
    for (const css of ['@scope (.list) { white-space: pre-line }', '@media screen { @scope (.list) { color: red; white-space: pre-line; li { color: blue } } }', '@scope (.list) to (.end) { white-space: pre-line }']) {
      const context = await analyze(`<style>${css}</style>`);
      assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<ul class="list">a\nb</ul>', '<ul class="list">a b</ul>'), 'check').length, 1, css);
      assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="x">a\nb</p>', '<p class="x">a b</p>'), [], css);
    }
  });

  test('Matches whitespace rules nested in top-level scopes by their selectors', async () => {
    const context = await analyze('<style>@scope (.card) { color: red; .poem { white-space: pre-line } }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<div class="card"><p class="poem">a\nb</p></div>', '<div class="card"><p class="poem">a b</p></div>'), 'check').length, 1);
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<div class="card"><p class="x">a\nb</p></div>', '<div class="card"><p class="x">a b</p></div>'), []);
  });

  test('Matches whitespace rules for each element on its own', async () => {
    const context = await analyze('<style>.poem { &.verse { white-space: pre-line } }</style>');
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="poem">a\nb</p><p class="verse">c</p>', '<p class="poem">a b</p><p class="verse">c</p>'), []);
  });

  test('Matches whitespace rules by class names with no-break spaces, which don’t separate classes', async () => {
    const context = await analyze('<style>.a\u00A0b { white-space: pre-line }</style>');
    assert.strictEqual(levels(findHazards('collapseWhitespace', context, '<p class="a\u00A0b">a\nb</p>', '<p class="a\u00A0b">a b</p>'), 'check').length, 1);
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="a b">a\nb</p>', '<p class="a b">a b</p>'), []);
  });

  test('Finds no whitespace hazard for invalid rules, which browsers drop', async () => {
    const context = await analyze('<style>p, .poem:nth-child(x) { white-space: pre-line }</style>');
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="poem">a\nb</p>', '<p class="poem">a b</p>'), []);
  });

  test('Finds no whitespace hazard where no element matches the rule', async () => {
    const context = await analyze('<style>.poem { white-space: pre-line }</style>');
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p class="prose">a\nb</p>', '<p class="prose">a b</p>'), []);
  });

  test('Finds no whitespace hazard where output is unchanged', async () => {
    const context = await analyze('<style>.poem { white-space: pre-line }</style>');
    assert.deepStrictEqual(findHazards('collapseWhitespace', context, '<p>a', '<p>a'), []);
  });

  test('Flags removed comments that look meaningful', async () => {
    const context = await analyze('');
    const hazards = findHazards('removeComments', context, '<!-- ko text: a --><!-- /ko --><!-- plain -->', '');
    assert.strictEqual(levels(hazards, 'risk').length, 2);
    assert.match(hazards[0]?.message ?? '', /Knockout/);
  });

  test('Only notes removed conditional comments, which only old Internet Explorer reads', async () => {
    const context = await analyze('');
    const hazards = findHazards('removeComments', context, '<!--[if lt IE 9]><script src="a.js"></script><![endif]-->', '');
    assert.deepStrictEqual(hazards.map((hazard) => hazard.level), ['note']);
  });

  test('Flags removed comments where scripts read comments', async () => {
    const context = await analyze('<script>walker = document.createTreeWalker(document, NodeFilter.SHOW_COMMENT)</script>');
    assert.strictEqual(levels(findHazards('removeComments', context, '<!-- data -->', ''), 'risk').length, 1);
  });

  test('Flags removed empty elements whose class scripts name', async () => {
    const context = await analyze('<script>document.querySelector(".slot")</script>');
    const hazards = findHazards('removeEmptyElements', context, '<div class="slot"></div><span class="other"></span>', '');
    assert.strictEqual(levels(hazards, 'risk').length, 1);
    assert.match(hazards[0]?.message ?? '', /slot/);
  });

  test('Flags IDs removed from merged elements that scripts name or select on', async () => {
    const before = '<style id="a-css">a{}</style><style id="b-css">b{}</style>';
    const after = '<style>a{}b{}</style>';
    const named = findHazards('mergeRemovingIDs', await analyze('<script>document.getElementById("b-css").remove()</script>'), before, after);
    assert.match(levels(named, 'risk')[0]?.message ?? '', /`b-css`/);
    assert.doesNotMatch(levels(named, 'risk')[0]?.message ?? '', /a-css/);
    const selected = findHazards('mergeRemovingIDs', await analyze('<script>document.querySelectorAll("style[id$=css]")</script>'), before, after);
    assert.match(levels(selected, 'risk')[0]?.message ?? '', /`id`/);
    assert.deepStrictEqual(findHazards('mergeRemovingIDs', await analyze('<script>document.getElementById("main")</script>'), before, after), []);
  });

  test('Flags empty IDs removed from merged elements where `id` attributes are selected on', async () => {
    const context = await analyze('<script>document.querySelectorAll("style[id]")</script>');
    assert.strictEqual(levels(findHazards('mergeRemovingIDs', context, '<style id="">a{}</style><style id="">b{}</style>', '<style>a{}b{}</style>'), 'risk').length, 1);
  });

  test('Flags IDs removed from merged elements that style sheets select on, including linked and imported ones', async () => {
    const before = '<style id="a-css">a{}</style><style id="b-css">b{}</style>';
    const after = '<style>a{}b{}</style>';
    const resources = { 'main.css': '@import "more.css";', '/more.css': '#b-css ~ p { color: red }' };
    for (const context of [await analyze('<style>#b-css ~ p { color: red }</style>'), await analyze('<link rel=stylesheet href=main.css>', resources)]) {
      const hazards = levels(findHazards('mergeRemovingIDs', context, before, after), 'risk');
      assert.strictEqual(hazards.length, 1);
      assert.match(hazards[0]?.message ?? '', /`b-css`/);
      assert.doesNotMatch(hazards[0]?.message ?? '', /a-css/);
    }
  });

  test('Notes IDs removed from merged elements where linked or imported style sheets cannot be read', async () => {
    const before = '<style id="a-css">a{}</style><style id="b-css">b{}</style>';
    const context = await analyze('<link rel=stylesheet href=https://cdn.example/a.css><link rel=stylesheet href=main.css>', { 'main.css': '@import "gone.css";' });
    const hazards = findHazards('mergeRemovingIDs', context, before, '<style>a{}b{}</style>');
    assert.deepStrictEqual(hazards, [{ level: 'note', message: 'Removes IDs that unread style sheets may select on (/gone.css, https://cdn.example/a.css)' }]);
    assert.deepStrictEqual(findHazards('mergeRemovingIDs', context, before, before.replace('a{}', 'a{color:red}')), []);
  });

  test('Flags IDs removed from merged elements regardless of case in quirks mode only', async () => {
    const before = '<body><style id="b-css">a{}</style><style>#B-CSS ~ button:hover{color:red}</style><button>Go</button></body>';
    const after = '<body><style>a{}#B-CSS ~ button:hover{color:red}</style><button>Go</button></body>';
    for (const context of [await analyze(before), await analyze('<script>document.querySelector("#B-CSS")</script>')]) {
      assert.match(levels(findHazards('mergeRemovingIDs', context, before, after), 'risk')[0]?.message ?? '', /`b-css`/);
      assert.deepStrictEqual(findHazards('mergeRemovingIDs', context, `<!doctype html>${before}`, `<!doctype html>${after}`), []);
    }
  });

  test('Ignores case of ASCII letters only when matching removed IDs in quirks mode', async () => {
    const before = '<style id="ä-css">a{}</style><style>#Ä-css ~ p{color:red}</style>';
    assert.deepStrictEqual(findHazards('mergeRemovingIDs', await analyze(before), before, '<style>a{}#Ä-css ~ p{color:red}</style>'), []);
  });

  test('Flags IDs removed from merged elements that scripts name with escapes', async () => {
    const context = await analyze('<script>document.getElementById("\\u0062-css")</script>');
    assert.match(levels(findHazards('mergeRemovingIDs', context, '<style id="b-css">b{}</style>', '<style>b{}</style>'), 'risk')[0]?.message ?? '', /`b-css`/);
  });

  test('Flags scripts merged by removing IDs where scripts use `document.currentScript`, but not style sheets', async () => {
    const context = await analyze('<script>document.currentScript.remove()</script>');
    assert.strictEqual(levels(findHazards('mergeRemovingIDs', context, '<script id=a>a()</script><script id=b>b()</script>', '<script>a();b()</script>'), 'check').length, 1);
    assert.deepStrictEqual(findHazards('mergeRemovingIDs', context, '<style id=a>a{}</style><style id=b>b{}</style>', '<style>a{}b{}</style>'), []);
  });

  test('Flags style rules removed for classes that scripts name', async () => {
    const context = await analyze('', {});
    context.scriptStrings.add('is-open');
    const hazards = findHazards('removeUnusedCSS', context, '<style>.is-open{color:red}.gone{color:red}</style>', '<style></style>');
    assert.strictEqual(levels(hazards, 'risk').length, 1);
    assert.match(hazards[0]?.message ?? '', /is-open/);
  });

  test('Flags style rules removed for escaped and nested classes that scripts name', async () => {
    const context = await analyze('<script>el.classList.add("md:open", "is-active")</script>');
    const hazards = findHazards('removeUnusedCSS', context, '<style>.md\\:open{color:red}.menu{&.is-active{color:red}}</style>', '<style></style>');
    assert.match(levels(hazards, 'risk')[0]?.message ?? '', /`\.md:open`, `\.is-active`/);
  });

  test('Flags style rules removed for escaped classes that script selectors name', async () => {
    const context = await analyze('<script>document.querySelector(".md\\\\:open")</script>');
    const hazards = findHazards('removeUnusedCSS', context, '<style>.md\\:open{color:red}</style>', '<style></style>');
    assert.match(levels(hazards, 'risk')[0]?.message ?? '', /`\.md:open`/);
  });

  test('Notes removed style rules where scripts can’t be read', async () => {
    const context = await analyze('<script src="https://cdn.example/a.js"></script>');
    assert.strictEqual(levels(findHazards('removeUnusedCSS', context, '<style>.a{color:red}</style>', '<style></style>'), 'note').length, 1);
  });

  test('Flags attributes changed that style sheets or scripts select on', async () => {
    const context = await analyze('<link rel="stylesheet" href="a.css">', { 'a.css': 'input[type="text"] {}' });
    const hazards = findHazards('removeRedundantAttributes', context, '<input type="text"><form method="get">', '<input><form>');
    assert.strictEqual(levels(hazards, 'risk').length, 1);
    assert.match(hazards[0]?.message ?? '', /`type`/);
  });

  test('Flags reordered classes where CSS matches class prefixes', async () => {
    const context = await analyze('<style>[class^="icon-"] {}</style>');
    assert.strictEqual(levels(findHazards('sortClassNames', context, '<i class="icon-a b">', '<i class="b icon-a">'), 'risk').length, 1);
  });

  test('Ignores changed inline styles where no style sheet selects on them', async () => {
    const context = await analyze('<p style=" color: red ">');
    assert.deepStrictEqual(findHazards('collapseAttributeWhitespace', context, '<p style=" color: red ">', '<p style="color: red">'), []);
  });

  test('Ignores attribute changes for options that keep the DOM the same', async () => {
    const context = await analyze('<style>[type] {}</style>');
    assert.deepStrictEqual(findHazards('removeAttributeQuotes', context, '<input type="text">', '<input type=text>'), []);
  });

  test('Asks for a check where the doctype switches the document mode', async () => {
    const context = await analyze('<p>x');
    const quirks = findHazards('useShortDoctype', context, '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"><p>x', '<!doctype html><p>x');
    assert.match(levels(quirks, 'check')[0]?.message ?? '', /from quirks mode to standards mode/);
    assert.strictEqual(levels(quirks, 'check')[0]?.mode, 'standards mode');
    const almost = findHazards('useShortDoctype', context, '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd"><p>x', '<!doctype html><p>x');
    assert.match(levels(almost, 'check')[0]?.message ?? '', /from almost standards mode to standards mode/);
    const strict = findHazards('useShortDoctype', context, '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><p>x', '<!doctype html><p>x');
    assert.strictEqual(strict.length, 0);
  });
});

describe('`blockAt`', () => {
  test('Returns the contents of the first block from the offset, skipping braces in strings, comments, and escapes', () => {
    assert.strictEqual(blockAt('a { b } @scope ([x="}"]) { /* } */ c: "{"; d { e } \\} }', 8), ' /* } */ c: "{"; d { e } \\} ');
  });

  test('Skips braces in unquoted URLs, which are part of them', () => {
    assert.strictEqual(blockAt('@scope (.a) { b: url(x}y{.png); c: d } e { }', 0), ' b: url(x}y{.png); c: d ');
    assert.strictEqual(blockAt('@scope (.a) { b: myurl(x); c: "}" }', 0), ' b: myurl(x); c: "}" ');
    assert.strictEqual(blockAt('@scope (.a) { b: éurl(x} c: d }', 0), ' b: éurl(x');
  });

  test('Returns the rest where the block isn’t closed, and null where there is none', () => {
    assert.strictEqual(blockAt('@scope (.a) { b { c }', 0), ' b { c }');
    assert.strictEqual(blockAt('@scope (.a);', 0), null);
  });
});