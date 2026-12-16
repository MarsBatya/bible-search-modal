import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';

it('scopes modal rules across themes and media queries while preserving shared setup styles', () => {
	const css = readFileSync('styles.css', 'utf8');
	const { window } = new JSDOM(`<style>${css}</style>`);
	const selectors: string[] = [];
	function collect(rules: CSSRuleList): void {
		for (const rule of Array.from(rules)) {
			if (rule instanceof window.CSSMediaRule) collect(rule.cssRules);
			if (rule instanceof window.CSSStyleRule) selectors.push(...rule.selectorText.split(',').map(s => s.trim()));
		}
	}
	collect(window.document.styleSheets[0]!.cssRules);
	window.close();
	expect(selectors).toContain('.bible-db-setup .is-hidden');
	expect(selectors).toContain('.bible-search-settings .is-hidden');
	expect(selectors).toContain('.bible-search-modal .modal-content');
	for (const selector of selectors) {
		expect(selector).toMatch(/^(?:\.theme-(?:dark|light) )?\.bible-(?:search-modal|db-setup|db-status|search-settings|search-file-input|search-logo)\b/);
	}
});
