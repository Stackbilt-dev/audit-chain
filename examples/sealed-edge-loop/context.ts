import { bundleModules, formatAdf, parseAdf, parseManifest, resolveModules } from '@stackbilt/adf';

/** A Worker has no filesystem, so the .ai/ modules ship inside the bundle. */
const MODULES: Record<string, string> = {
  'manifest.adf': `ADF: 0.1

🎯 ROLE: Edge writer context router

📦 DEFAULT_LOAD:
  - core.adf

📂 ON_DEMAND:
  - pricing.adf (Triggers on: price, pricing, cost)

💰 BUDGET:
  MAX_TOKENS: 1000
`,
  'core.adf': `ADF: 0.1

📐 RULES:
  - Cite only the sources supplied with the task, as markdown links.
  - Attribute each sourced claim with "According to".
  - Never claim first-hand experience.
`,
  'pricing.adf': `ADF: 0.1

📐 RULES:
  - State the currency and the date for every price.
`,
};

function readModule(path: string): string {
  const source = MODULES[path.split('/').pop() ?? ''];
  if (source === undefined) throw new Error(`ADF module not bundled: ${path}`);
  return source;
}

/** Load only the modules this prompt triggers, and refuse to exceed the budget. */
export function compileBrief(prompt: string): { brief: string; modules: string[]; tokens: number } {
  const keywords = prompt.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const manifest = parseManifest(parseAdf(readModule('manifest.adf')));
  const modules = resolveModules(manifest, keywords);
  const bundle = bundleModules('.ai', modules, readModule, keywords);

  if (bundle.tokenBudget !== null && bundle.tokenEstimate > bundle.tokenBudget) {
    throw new Error(`context is ${bundle.tokenEstimate} tokens, over the ${bundle.tokenBudget} budget`);
  }
  return { brief: formatAdf(bundle.mergedDocument), modules, tokens: bundle.tokenEstimate };
}
