// Finds the options that save the most on the given pages without changing them: Each candidate
// is measured and checked on its own, then the accepted ones are rendered together, isolating
// options that break rendering on their own or only in combination

import { presets as PRESETS } from 'html-minifier';
import { CANDIDATES, checkCandidates, FALLBACKS, readSchema, unclassified } from './catalog.js';
import { analyzePage, findHazards } from './hazards.js';
import { byMetric, sizeOf, sumSizes } from './measure.js';
import { tracesOf } from './traces.js';
import { minifyInWorkers } from './workers.js';

/**
 * @typedef {object} Reason
 * @prop {'risk' | 'check' | 'note' | 'render' | 'equivalence' | 'error' | 'info'} level
 * @prop {string} message
 * @prop {string} [page]
 * @prop {number} [shift] Pixels elements move by, where that is all the page’s render check found
 * @prop {string} [mode] Document mode the page switches to
 */

/**
 * @typedef {object} Evaluation
 * @prop {string} name
 * @prop {Record<string, unknown>} options
 * @prop {'accepted' | 'kept' | 'rejected' | 'in-effect' | 'no-gain' | 'no-effect' | 'skipped'} status
 * @prop {string} [variant] Fallback in use, if any
 * @prop {number} savings Bytes saved on its own (on top of what it requires, or with it where that saves nothing alone), by the metric
 * @prop {number} [contribution] Bytes the final configuration would lose without it, by the metric
 * @prop {Reason[]} reasons
 */

/**
 * @typedef {object} Result
 * @prop {import('./measure.js').Metric} metric
 * @prop {Record<string, unknown>} options Configuration found, including carried options
 * @prop {import('./measure.js').Sizes} baseline
 * @prop {import('./measure.js').Sizes} final
 * @prop {Evaluation[]} evaluations
 * @prop {string[]} pages
 * @prop {number | null} pagesFound Pages the sample was taken from, where it left any out
 * @prop {boolean} rendered
 * @prop {string | null} equivalence Source of the equivalence check, if used (in development)
 * @prop {string[]} notes
 * @prop {PresetComparison[]} presets
 * @prop {boolean} renderedSame Whether the configuration was found to look the same as the original pages on load, with every file they requested, and every check completed
 * @prop {boolean} renderedSameInChecks Whether the configuration was found to look the same as far as checks were completed, which, on `pagesPartial`, left out screenshots or text
 * @prop {string[]} pagesPartial Pages where the render check compared only screenshots or only text, as the other differs between loads (not where neither could be compared)
 * @prop {string[]} blocked Files pages requested but the render check didn’t get, as symbolic links lead them outside the site
 * @prop {string[]} failed Style sheets, scripts, and fonts that didn’t load in the render check
 * @prop {number} allowShift Pixels elements were allowed to move by in the render check
 * @prop {string[]} viewports Viewports rendered at, if known
 * @prop {string | null} browser Browser rendered in, if known
 */

/**
 * @typedef {object} PresetComparison
 * @prop {string} name
 * @prop {number} size Over the pages the preset could minify, by the metric
 * @prop {number | null} failing Pages rendering differently, if render-checked
 * @prop {number | null} inconclusive Pages whose render check was inconclusive, if render-checked
 * @prop {number | null} partial Pages whose render check compared only screenshots or text, if render-checked
 * @prop {number | null} shift Pixels elements move by at most, where that is all that differs on the pages rendering differently
 * @prop {number} errors Pages the preset couldn’t minify
 * @prop {string[]} rejected Options the preset includes that were rejected
 */

/**
 * @typedef {object} Settings
 * @prop {Record<string, unknown>} [base] Options carried into every run
 * @prop {Record<string, unknown>} [values] Candidate values to evaluate instead of `true`
 * @prop {import('./measure.js').Metric} [metric]
 * @prop {string[]} [keep] Candidates to accept regardless of risks and gains
 * @prop {string[]} [skip] Candidates not to evaluate
 * @prop {import('./render.js').Renderer | null} [renderer]
 * @prop {import('./equivalence.js').Equivalence | null} [equivalence] HTML Minifier’s check, in development
 * @prop {(html: string, options: Record<string, unknown>) => Promise<string>} [minify]
 * @prop {number} [pagesFound] Pages the given ones were sampled from
 * @prop {boolean} [presets] Whether to compare the result with HTML Minifier’s presets
 * @prop {{version: string, options: string[]} | null} [schema] HTML Minifier’s options, by default the installed version’s
 * @prop {(event: import('./progress.js').ProgressEvent) => void} [onProgress]
 */

const MAX_RENDER_ROUNDS = 12;
const MAX_REASONS_PER_PAGE = 2;
export const MESSAGE_RENDERS_SAME = 'Looks the same where checks were needed';
const MESSAGE_IN_EFFECT = 'What it acts on is in the form it produces already; as it changes nothing, checks can’t vouch for it';

// Lets timers run, such as a progress indicator’s, between stretches of synchronous work
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));

/** @param {unknown} value */
const stableKey = (value) => JSON.stringify(value, (_, inner) => inner && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
  : inner instanceof RegExp || typeof inner === 'function' ? String(inner) : inner);

/** @param {unknown} err */
const messageOf = (err) => (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';

/**
 * @param {import('./pages.js').Page[]} pagesGiven
 * @param {Settings} [settings]
 * @returns {Promise<Result>}
 */
export async function customize(pagesGiven, settings = {}) {
  const {
    base = {},
    values = {},
    metric = 'gzip',
    keep = [],
    skip = [],
    renderer = null,
    equivalence = null,
    minify = minifyInWorkers,
    pagesFound,
    presets = true,
    schema = readSchema(),
    onProgress = () => {}
  } = settings;

  checkCandidates([...keep, ...skip]);

  // By page rather than by ID, as pages from different roots may share one
  /** @type {Map<import('./pages.js').Page, Map<string, Promise<string>>>} */
  const outputs = new Map();
  /**
   * @param {import('./pages.js').Page} page
   * @param {Record<string, unknown>} options
   */
  const run = (page, options) => {
    const byOptions = outputs.get(page) ?? new Map();
    outputs.set(page, byOptions);
    const key = stableKey(options);
    let output = byOptions.get(key);
    if (!output) {
      output = minify(page.html, { ...options, log: () => {} });
      byOptions.set(key, output);
    }
    return output;
  };

  // Measured by the metric alone but for baseline and final sizes, as compression takes its time
  /** @type {Map<import('./measure.js').Metric, Map<string, Promise<number>>>} */
  const sizes = new Map();
  /**
   * @param {string} text
   * @param {import('./measure.js').Metric} [by]
   */
  const sizeCached = (text, by = metric) => {
    const cache = sizes.get(by) ?? new Map();
    sizes.set(by, cache);
    let size = cache.get(text);
    if (!size) {
      size = sizeOf(text, by);
      cache.set(text, size);
    }
    return size;
  };
  /** @param {string[]} texts */
  const totalSize = async (texts) => (await Promise.all(texts.map((text) => sizeCached(text)))).reduce((sum, size) => sum + size, 0);
  /** @param {Record<string, unknown>} options */
  const totalOf = async (options) => totalSize(await Promise.all(pages.map((page) => run(page, options))));
  /** @param {Record<string, unknown>} options */
  const sizesOf = async (options) => sumSizes(await Promise.all(pages.map(async (page) => {
    const text = await run(page, options);
    const [raw, gzip, brotli] = await Promise.all([sizeCached(text, 'raw'), sizeCached(text, 'gzip'), sizeCached(text, 'brotli')]);
    return { raw, gzip, brotli };
  })));

  /** @type {Set<string>} */
  const notes = new Set();
  const optionsNew = unclassified(schema?.options ?? []);
  if (optionsNew.length) notes.add(`HTML Minifier ${schema?.version} has options this version of HTML Minifier Setup doesn’t evaluate yet: ${optionsNew.map((name) => `\`${name}\``).join(', ')}`);

  // Pages the minifier can’t read with the carried options are left out
  /** @type {import('./pages.js').Page[]} */
  const pages = [];
  const readable = await Promise.allSettled(pagesGiven.map((page) => run(page, base)));
  for (const [index, page] of pagesGiven.entries()) {
    const outcome = readable[index];
    if (outcome?.status === 'fulfilled') {
      pages.push(page);
    } else {
      notes.add(`Left out ${page.id}, which the minifier can’t read: ${messageOf(outcome?.reason)}`);
    }
  }
  if (!pages.length) throw new Error(`The minifier can read none of the pages (${[...notes].join('; ')})—\`continueOnParseError\` in a starting configuration may help`);

  const contexts = new Map(await Promise.all(pages.map(async (page) => /** @type {const} */ ([page, await analyzePage(page)]))));
  /** @type {Map<import('./pages.js').Page, Set<string>>} */
  const traces = new Map();
  /** @param {import('./pages.js').Page} page */
  const tracesCached = (page) => {
    let found = traces.get(page);
    if (!found) {
      found = tracesOf(page.html);
      traces.set(page, found);
    }
    return found;
  };

  /** @type {Map<string, Evaluation>} */
  const evaluations = new Map();
  /** @type {Map<string, number>} */
  const variantIndex = new Map();
  let renderLimitReached = false;
  // Pages the last render of the options in use couldn’t settle (inconclusive, or kept options
  // changed them)
  /** @type {Set<string>} */
  let pagesUnchecked = new Set();
  // Pages the last render of the options in use compared only partly (screenshots or text alone),
  // by page, as pages from different roots may share IDs
  /** @type {Set<import('./pages.js').Page>} */
  let pagesPartial = new Set();
  // Pages whose output without options was compared with the original only partly
  /** @type {Set<import('./pages.js').Page>} */
  const referencesPartial = new Set();
  // Pages kept options alone make look different, where other options can’t be render-checked
  /** @type {Set<import('./pages.js').Page>} */
  let pagesKeptDiffer = new Set();

  /** @param {string} name */
  const requirementsOf = (name) => (CANDIDATES.find((candidate) => candidate.name === name)?.requires ?? [])
    .map((requirement) => /** @type {Evaluation} */ (evaluations.get(requirement)));
  /** @param {Evaluation | undefined} evaluation */
  const isInUse = (evaluation) => evaluation?.status === 'accepted' || evaluation?.status === 'kept';
  // Requirements not in use are part of their dependents’ options instead
  /** @param {string} name */
  const contextOptions = (name) => combine(requirementsOf(name).filter(isInUse));
  /**
   * Whether an evaluation needs another one, with nothing else it requires in use or brought in
   * @param {Evaluation} evaluation
   * @param {Evaluation} other
   */
  const dependsOn = (evaluation, other) => {
    const requirements = requirementsOf(evaluation.name);
    return requirements.includes(other) && !requirements.some((requirement) => requirement !== other && (isInUse(requirement) || requirement.name in evaluation.options));
  };
  /** @param {Evaluation[]} list */
  const combine = (list) => Object.assign({}, base, ...list.map((evaluation) => evaluation.options));
  const inUse = () => [...evaluations.values()].filter(isInUse);
  /** @type {Set<string>} */
  const blocked = new Set();
  /** @type {Set<string>} */
  const failed = new Set();
  /**
   * Compares with the renderer, taking a comparison that fails as inconclusive
   * @param {import('./pages.js').Page} page
   * @param {string} html
   * @returns {Promise<import('./render.js').Verdict>}
   */
  const compareWith = async (page, html) => {
    try {
      const verdict = await /** @type {import('./render.js').Renderer} */ (renderer).compare(page, html);
      for (const file of verdict.blocked ?? []) blocked.add(file);
      for (const file of verdict.failed ?? []) failed.add(file);
      return verdict;
    } catch (err) {
      return { equal: false, inconclusive: true, partial: true, reasons: [], notes: [`Couldn’t be render-checked: ${messageOf(err)}`] };
    }
  };
  // Pages as minified with the carried options alone, which every configuration builds on, so
  // that options aren’t taken for what HTML Minifier does anyway (e.g., removing `htmlmin:ignore`
  // comments)
  /** @type {Map<import('./pages.js').Page, import('./pages.js').Page>} */
  const references = new Map();
  // Whether any page looks different, or may, minified without options
  let referencesDiffer = false;
  if (renderer) {
    await Promise.all(pages.map(async (page) => {
      const html = await run(page, base);
      if (html === page.html) return;
      references.set(page, { ...page, html });
      const verdict = await compareWith(page, html);
      for (const note of verdict.notes) notes.add(`${page.id}: ${note}`);
      if (verdict.partial && !verdict.inconclusive) referencesPartial.add(page);
      if (verdict.equal) return;
      referencesDiffer = true;
      if (verdict.inconclusive) {
        notes.add(`${page.id}: Couldn’t tell whether HTML Minifier changes it even without options; options were render-checked against its output without them`);
        return;
      }
      const cause = page.html.includes('htmlmin:ignore') ? ' (e.g., by removing `htmlmin:ignore` comments)' : '';
      notes.add(`${page.id}: HTML Minifier changes it even without options${cause}—${verdict.reasons[0]}; options were render-checked against that`);
    }));
  }
  /**
   * @param {import('./pages.js').Page} page
   * @param {string} html
   */
  const compare = (page, html) => compareWith(references.get(page) ?? page, html);
  /** @param {Reason[]} reasons */
  const isBlocking = (reasons) => reasons.some((reason) => reason.level === 'risk' || reason.level === 'equivalence' || reason.level === 'error' || (reason.level === 'check' && !renderer));

  /**
   * Measures and checks a candidate without rendering
   * @param {string} name
   * @param {Record<string, unknown>} options
   * @param {(index: number, page: import('./pages.js').Page) => Promise<void>} [onPage]
   * @returns {Promise<Omit<Evaluation, 'name' | 'options'>>}
   */
  async function evaluateStatic(name, options, onPage = async () => {}) {
    const ctx = contextOptions(name);
    const full = { ...ctx, ...options };
    /** @type {Reason[]} */
    const reasons = [];
    let changed = false;
    let savings = 0;
    // Started at once, to minify pages in parallel
    const pairs = pages.map((page) => Promise.all([run(page, ctx), run(page, full)]));
    for (const pair of pairs) pair.catch(() => {});
    for (const [index, page] of pages.entries()) {
      await onPage(index, page);
      let outBefore;
      let outAfter;
      try {
        [outBefore, outAfter] = await /** @type {Promise<[string, string]>} */ (pairs[index]);
      } catch (err) {
        reasons.push({ level: 'error', page: page.id, message: `Minification failed: ${messageOf(err)}` });
        continue;
      }
      const [sizeBefore, sizeAfter] = await Promise.all([sizeCached(outBefore), sizeCached(outAfter)]);
      savings += sizeBefore - sizeAfter;
      if (outBefore === outAfter) continue;
      changed = true;
      const context = /** @type {import('./hazards.js').PageContext} */ (contexts.get(page));
      for (const hazard of findHazards(name, context, outBefore, outAfter)) reasons.push({ ...hazard, page: page.id });
      if (equivalence?.supports(name)) {
        try {
          const [difference] = equivalence.compare(page.html, outAfter, full);
          if (difference) reasons.push({ level: 'equivalence', page: page.id, message: `Output differs from the source, likely an HTML Minifier bug worth reporting (${difference})` });
        } catch (err) {
          notes.add(`Equivalence check failed on ${page.id}: ${messageOf(err)}`);
        }
      }
    }

    if (reasons.some((reason) => reason.level === 'error')) return { status: 'rejected', savings, reasons };
    if (keep.includes(name)) return { status: 'kept', savings, reasons };
    if (!changed) {
      const traced = pages.filter((page) => tracesCached(page).has(name));
      return traced.length
        ? { status: 'in-effect', savings, reasons: traced.map((page) => ({ level: 'info', page: page.id, message: MESSAGE_IN_EFFECT })) }
        : { status: 'no-effect', savings, reasons: [{ level: 'info', message: 'No effect on these pages' }] };
    }
    if (savings <= 0) return { status: 'no-gain', savings, reasons: [{ level: 'info', message: `Saves nothing ${byMetric(metric)}` }, ...reasons] };
    return { status: isBlocking(reasons) ? 'rejected' : 'accepted', savings, reasons };
  }

  /**
   * Moves a candidate to its next fallback, or rejects it
   * @param {Evaluation} evaluation
   * @param {Reason[]} reasons
   */
  async function demote(evaluation, reasons) {
    const variants = FALLBACKS[evaluation.name] ?? [];
    evaluation.reasons.push(...reasons);
    for (let index = (variantIndex.get(evaluation.name) ?? -1) + 1; index < variants.length; index++) {
      const { variant, options } = /** @type {{variant: string, options: Record<string, unknown>}} */ (variants[index]);
      const outcome = await evaluateStatic(evaluation.name, options);
      variantIndex.set(evaluation.name, index);
      if (outcome.status === 'accepted') {
        Object.assign(evaluation, { options, variant, savings: outcome.savings, status: 'accepted' });
        const known = new Set(evaluation.reasons.map((reason) => `${reason.level}${reason.page}${reason.message}`));
        evaluation.reasons.push({ level: 'info', message: `Falls back to \`${variant}\`` }, ...outcome.reasons.filter((reason) => !known.has(`${reason.level}${reason.page}${reason.message}`)));
        return;
      }
      evaluation.reasons.push({ level: 'info', message: `Fallback \`${variant}\` ${['in-effect', 'no-gain', 'no-effect'].includes(outcome.status) ? 'saves nothing' : 'doesn’t fit, either'}` });
    }
    evaluation.status = 'rejected';
    dropDependents(evaluation);
  }

  /**
   * Takes what requires an evaluation that is no longer in use out of use, too
   * @param {Evaluation} evaluation
   */
  function dropDependents(evaluation) {
    for (const dependent of evaluations.values()) {
      if (isInUse(dependent) && dependsOn(dependent, evaluation)) {
        dependent.status = evaluation.status;
        delete dependent.contribution;
        dependent.reasons.push({ level: 'info', message: `Needs \`${evaluation.name}\`, which is no longer in use` });
      }
    }
  }

  // 1. Each candidate on its own
  for (const [index, candidate] of CANDIDATES.entries()) {
    const total = CANDIDATES.length * pages.length;
    onProgress({ phase: 'evaluate', detail: candidate.name, current: index * pages.length, total });
    const own = candidate.name in values ? { [candidate.name]: values[candidate.name] } : candidate.options;
    /** @type {Evaluation} */
    const evaluation = { name: candidate.name, options: own, status: 'skipped', savings: 0, reasons: [] };
    evaluations.set(candidate.name, evaluation);
    const requirements = requirementsOf(candidate.name);
    const usable = requirements.some(isInUse);
    // Safe requirements that save nothing alone may still pay off along with what needs them
    const idle = requirements.filter((requirement) => ['in-effect', 'no-gain', 'no-effect'].includes(requirement.status) && !isBlocking(requirement.reasons));
    if (skip.includes(candidate.name)) {
      evaluation.reasons.push({ level: 'info', message: 'Skipped as asked' });
    } else if (requirements.length && !usable && !idle.length) {
      const [requirement] = requirements;
      const why = requirements.length > 1 ? 'none of which can be used' : `which ${requirement?.status === 'skipped' ? 'was skipped' : 'doesn’t fit'}`;
      evaluation.reasons.push({ level: 'info', message: `Not evaluated, as it needs ${requirements.map(({ name }) => `\`${name}\``).join(' or ')}, ${why}` });
    } else {
      let brought = usable ? [] : idle;
      if (requirements.length > 1 && idle.length) {
        // Where any of several will do, only those that pay off
        const savingsWithout = usable ? (await evaluateStatic(candidate.name, own)).savings : 0;
        const outcomes = await Promise.all(idle.map((requirement) => evaluateStatic(candidate.name, { ...requirement.options, ...own })));
        const paying = idle.filter((_, position) => {
          const outcome = outcomes[position];
          return outcome && ['accepted', 'kept'].includes(outcome.status) && outcome.savings > savingsWithout;
        });
        if (usable || paying.length) brought = paying;
      }
      evaluation.options = Object.assign({}, ...brought.map((requirement) => requirement.options), own);
      Object.assign(evaluation, await evaluateStatic(candidate.name, evaluation.options, async (step, page) => {
        onProgress({ phase: 'evaluate', detail: `${candidate.name} · ${page.id}`, current: index * pages.length + step, total });
        await yieldTurn();
      }));
      if (brought.length && isInUse(evaluation)) {
        evaluation.reasons.unshift({ level: 'info', message: `Brings in ${brought.map(({ name }) => `\`${name}\``).join(' and ')}, which ${brought.length === 1 ? 'saves' : 'save'} nothing alone` });
      }
      if (evaluation.status === 'rejected' && FALLBACKS[candidate.name]) {
        const reasons = evaluation.reasons;
        evaluation.reasons = [];
        await demote(evaluation, reasons);
      }
    }
  }

  /**
   * Renders all options in use together, isolating those that break rendering on their own or
   * only in combination, until rendering holds
   */
  async function settleRendering() {
    if (!renderer) return;
    /**
     * @param {import('./pages.js').Page[]} subset
     * @param {Record<string, unknown>} options
     * @param {{detail: string, counter?: {done: number}, total?: number}} step Where this is in the current stage, whose renders `counter` counts
     * @returns {Promise<{failures: {page: import('./pages.js').Page, verdict: import('./render.js').Verdict}[], inconclusive: Set<string>, partial: Set<import('./pages.js').Page>}>}
     */
    const failingPages = async (subset, options, { detail, counter = { done: 0 }, total = subset.length }) => {
      onProgress({ phase: 'render', detail, current: counter.done, total });
      // All at once, as the renderer limits how many render
      const verdicts = await Promise.all(subset.map(async (page) => {
        const verdict = await compare(page, await run(page, options));
        for (const note of verdict.notes) notes.add(`${page.id}: ${note}`);
        onProgress({ phase: 'render', detail, current: ++counter.done, total });
        return { page, verdict };
      }));
      return {
        failures: verdicts.filter(({ verdict }) => !verdict.equal && !verdict.inconclusive),
        inconclusive: new Set(verdicts.filter(({ verdict }) => verdict.inconclusive).map(({ page }) => page.id)),
        partial: new Set(verdicts.filter(({ verdict }) => verdict.partial && !verdict.inconclusive).map(({ page }) => page))
      };
    };
    /** @param {{page: import('./pages.js').Page, verdict: import('./render.js').Verdict}[]} failures */
    const renderReasons = (failures) => failures.flatMap(({ page, verdict }) => verdict.reasons.slice(0, MAX_REASONS_PER_PAGE).map((message) => /** @type {Reason} */ ({ level: 'render', page: page.id, message, ...typeof verdict.shift === 'number' ? { shift: verdict.shift } : {} })));

    let round = 0;
    for (; round < MAX_RENDER_ROUNDS; round++) {
      const { failures: failuresAll, inconclusive, partial } = await failingPages(pages, combine(inUse()), { detail: `${inUse().length} options together${round ? ` (round ${round + 1})` : ''}` });
      const kept = inUse().filter((evaluation) => evaluation.status === 'kept');
      pagesKeptDiffer = new Set();
      if (failuresAll.length && kept.length) {
        const { failures: failuresKept } = await failingPages(failuresAll.map(({ page }) => page), combine(kept), { detail: `${kept.length} kept options` });
        for (const { page } of failuresKept) pagesKeptDiffer.add(page);
      }
      const failures = failuresAll.filter(({ page }) => !pagesKeptDiffer.has(page));
      pagesUnchecked = new Set([...inconclusive, ...[...pagesKeptDiffer].map((page) => page.id)]);
      pagesPartial = new Set([...referencesPartial, ...partial]);
      if (!failures.length) break;
      const subset = failures.map(({ page }) => page);
      const testable = inUse().filter((evaluation) => evaluation.status === 'accepted');

      const alone = { detail: `${testable.length} options alone`, counter: { done: 0 }, total: testable.length * subset.length };
      const owns = await Promise.all(testable.map((evaluation) => failingPages(subset, { ...contextOptions(evaluation.name), ...evaluation.options }, alone)));
      /** @type {[Evaluation, Reason[]][]} */
      const culprits = testable.flatMap((evaluation, index) => {
        const own = owns[index]?.failures ?? [];
        return own.length ? [/** @type {[Evaluation, Reason[]]} */ ([evaluation, renderReasons(own)])] : [];
      });
      const failing = new Set(culprits.map(([evaluation]) => evaluation));
      for (const [evaluation, reasons] of culprits) {
        const requirements = requirementsOf(evaluation.name);
        // Rendered again without the requirement that failed, where another will do
        if (requirements.length > 1 && requirements.some((requirement) => failing.has(requirement))) continue;
        await demote(evaluation, reasons);
      }
      if (culprits.length) continue;

      // Options that only break rendering together: Keep those saving most while rendering holds,
      // which depends on order
      /** @type {Evaluation[]} */
      const together = [];
      const counter = { done: 0 };
      for (const evaluation of testable.sort((a, b) => b.savings - a.savings)) {
        const { failures: own } = await failingPages(subset, combine([...kept, ...together, ...requirementsOf(evaluation.name).filter(isInUse), evaluation]), { detail: `${evaluation.name} added`, counter, total: testable.length * subset.length });
        if (own.length) {
          const others = together.map((other) => `\`${other.name}\``).join(', ');
          await demote(evaluation, renderReasons(own).map((reason) => ({ ...reason, message: `${reason.message}, together with ${others || 'kept options'}` })));
        } else {
          together.push(evaluation);
        }
      }
    }
    if (round === MAX_RENDER_ROUNDS) {
      renderLimitReached = true;
      notes.add(`Pages still rendered differently after ${MAX_RENDER_ROUNDS} rounds of setting options aside, so the configuration may not look the same`);
    }
    const idsPartial = new Set([...pagesPartial].map((page) => page.id));
    for (const evaluation of inUse()) {
      const checks = evaluation.reasons.filter((reason) => reason.level === 'check');
      const settled = checks.length && !checks.some((reason) => reason.page !== undefined && (pagesUnchecked.has(reason.page) || idsPartial.has(reason.page)));
      if (settled && !evaluation.reasons.some((reason) => reason.message === MESSAGE_RENDERS_SAME)) {
        evaluation.reasons.push({ level: 'info', message: MESSAGE_RENDERS_SAME });
      }
    }
  }

  // 2. All accepted candidates together, rendered
  await settleRendering();

  /**
   * Measures what each option in use contributes, dropping those that gain nothing alongside
   * the others
   * @returns {Promise<boolean>} Whether any were dropped
   */
  async function settleContributions() {
    let dropped = false;
    // After a drop, only options that gained nothing are measured again, as a drop rarely makes
    // others gain nothing; a full round then confirms
    /** @type {Set<Evaluation> | null} */
    let suspects = null;
    for (;;) {
      const used = inUse();
      const measured = suspects ? used.filter((evaluation) => suspects?.has(evaluation)) : used;
      const final = await totalOf(combine(used));
      let done = 0;
      onProgress({ phase: 'contribute', detail: `${measured.length} options`, current: 0, total: measured.length });
      await Promise.all(measured.map(async (evaluation) => {
        const without = used.filter((other) => other !== evaluation && !dependsOn(other, evaluation));
        evaluation.contribution = await totalOf(combine(without)) - final;
        onProgress({ phase: 'contribute', detail: evaluation.name, current: ++done, total: measured.length });
      }));
      const [weakest] = measured
        .filter((evaluation) => evaluation.status === 'accepted' && (evaluation.contribution ?? 0) <= 0)
        .sort((a, b) => (a.contribution ?? 0) - (b.contribution ?? 0));
      if (weakest) {
        weakest.status = 'no-gain';
        weakest.reasons.push({ level: 'info', message: `Saves nothing alongside the other options (${weakest.contribution} B ${byMetric(metric)})` });
        delete weakest.contribution;
        dropDependents(weakest);
        dropped = true;
        const remaining = inUse().filter((evaluation) => evaluation.status === 'accepted' && (evaluation.contribution ?? 0) <= 0);
        suspects = remaining.length ? new Set(remaining) : null;
      } else if (suspects) {
        suspects = null;
      } else {
        return dropped;
      }
    }
  }

  // 3. What each option contributes; as fewer options may render differently, too, rendering
  // is settled again until no more are dropped
  while (await settleContributions() && renderer) await settleRendering();
  const options = combine(inUse());
  // Measured while presets render
  const measuring = Promise.all([sizesOf(base), sizesOf(options)]);

  // 4. HTML Minifier’s presets for comparison
  const presetsCompared = presets ? Object.entries(PRESETS) : [];
  let presetsDone = 0;
  onProgress({ phase: 'presets', detail: presetsCompared.map(([name]) => name).join(', '), current: 0, total: presetsCompared.length });
  /** @type {PresetComparison[]} */
  const comparisons = await Promise.all(presetsCompared.map(async ([name, preset]) => {
    /** @type {Record<string, unknown>} */
    const optionsPreset = { ...base, ...preset };
    /** @type {{page: import('./pages.js').Page, html: string}[]} */
    const minified = [];
    const outcomes = await Promise.allSettled(pages.map((page) => run(page, optionsPreset)));
    for (const [index, page] of pages.entries()) {
      const outcome = outcomes[index];
      if (outcome?.status === 'fulfilled') minified.push({ page, html: outcome.value });
    }
    const errors = pages.length - minified.length;
    const verdicts = renderer ? await Promise.all(minified.map(async ({ page, html }) => {
      const verdict = await compare(page, html);
      for (const note of verdict.notes) notes.add(`${page.id}: ${note}`);
      // Partial, too, where the output without options was compared with the original only partly
      return referencesPartial.has(page) ? { ...verdict, partial: true } : verdict;
    })) : null;
    onProgress({ phase: 'presets', detail: name, current: ++presetsDone, total: presetsCompared.length });
    const failing = verdicts?.filter((verdict) => !verdict.equal && !verdict.inconclusive) ?? [];
    return {
      name,
      size: await totalSize(minified.map(({ html }) => html)),
      failing: verdicts ? failing.length : null,
      shift: failing.length && failing.every((verdict) => typeof verdict.shift === 'number') ? Math.max(...failing.map((verdict) => /** @type {number} */ (verdict.shift))) : null,
      inconclusive: verdicts ? verdicts.filter((verdict) => verdict.inconclusive).length : null,
      partial: verdicts ? verdicts.filter((verdict) => verdict.partial && !verdict.inconclusive).length : null,
      errors,
      rejected: Object.keys(preset).filter((key) => {
        const evaluation = evaluations.get(key);
        // Or in use only as a gentler variant than the preset’s
        return optionsPreset[key] && (evaluation?.status === 'rejected' || (evaluation?.variant && Object.keys(evaluation.options).some((option) => !optionsPreset[option])));
      })
    };
  }));
  const [baseline, final] = await measuring;
  const renderedSameInChecks = Boolean(renderer) && !renderLimitReached && !pagesUnchecked.size && !blocked.size && !failed.size && !referencesDiffer;

  return {
    metric,
    options,
    baseline,
    final,
    evaluations: [...evaluations.values()],
    pages: pages.map((page) => page.id),
    pagesFound: pagesFound !== undefined && pagesFound > pagesGiven.length ? pagesFound : null,
    rendered: Boolean(renderer),
    equivalence: equivalence?.source ?? null,
    notes: [...notes, ...[...pagesKeptDiffer].map((page) => `${page.id}: Looks different with the kept options alone, so other options weren’t render-checked on it`)],
    presets: comparisons,
    renderedSame: renderedSameInChecks && !pagesPartial.size,
    renderedSameInChecks,
    pagesPartial: [...pagesPartial].map((page) => page.id).sort(),
    blocked: [...blocked].sort(),
    failed: [...failed].sort(),
    allowShift: renderer?.allowShift ?? 0,
    viewports: (renderer?.viewports ?? []).map(({ width, height }) => `${width}×${height}`),
    browser: renderer?.browser ?? null
  };
}