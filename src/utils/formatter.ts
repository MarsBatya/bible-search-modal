import { Verse } from '../types';

/**
 * Verse formatting and markup stripping utilities
 */

/**
 * Strip markup from verse text
 *
 * Handles the following markup tags found in Bible databases:
 * 1. <pb/> - Page break marker (self-closing)
 * 2. <S>NUMBER</S> - Strong's concordance reference numbers
 * 3. <i>TEXT</i> - Italics formatting (removes tags, keeps text)
 *
 * @param text The verse text potentially containing markup
 * @returns Clean text with all markup removed
 */
export function stripMarkup(text: string | null | undefined): string {
	if (!text) return '';

	return text
		// Remove page break markers (self-closing tags)
		.replace(/<pb\s*\/>/gi, '')

		// Remove Strong's concordance numbers (e.g., <S>7225</S>)
		// Handles: uppercase/lowercase variants, spaces, and any content in tags
		.replace(/<[Ss]>[^<]*<\/[Ss]>/g, '')

		// Remove/unwrap italic tags but keep the text content
		// Handles: <i>text</i> → text, preserves nested content
		.replace(/<i>(.*?)<\/i>/gi, '$1')

		// Clean up any remaining/malformed tags (safety fallback)
		.replace(/<[^>]*>/g, '')

		// Normalize whitespace (multiple spaces to single space)
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Validate format template for valid variables
 */
export function validateTemplate(template: string): { valid: boolean; error?: string } {
	if (typeof template !== 'string' || !template.trim()) {
		return { valid: false, error: 'Verse format cannot be blank.' };
	}

	const validVariables = [
		'{short_name}',
		'{long_name}',
		'{chapter}',
		'{verse}',
		'{translation}',
		'{text}',
		'{raw_text}',
	];

	// Extract all variables from template
	const variableRegex = /\{[^}]+\}/g;
	const variables = template.match(variableRegex) || [];

	// Check if all variables are valid
	const invalidVariables = variables.filter((v) => !validVariables.includes(v));

	if (invalidVariables.length > 0) {
		return {
			valid: false,
			error: `Invalid template variables: ${invalidVariables.join(', ')}. Valid variables: ${validVariables.join(', ')}`,
		};
	}

	return { valid: true };
}

const TEMPLATE_TOKEN_PATTERN = /\{(short_name|long_name|chapter|verse|translation|text|raw_text)\}/g;

function applyTemplate(template: string, values: Record<string, string>): string {
	return template.replace(TEMPLATE_TOKEN_PATTERN, (token) => values[token] ?? token);
}

/**
 * Format verse using template
 */
export function formatVerse(verse: Verse, template: string): string {
	const rawText = verse.text || '';
	const text = stripMarkup(rawText);

	return applyTemplate(template, {
		'{short_name}': verse.book_name_short,
		'{long_name}': verse.book_name_long,
		'{chapter}': String(verse.chapter),
		'{verse}': String(verse.verse),
		'{translation}': verse.translation,
		'{text}': text,
		'{raw_text}': rawText,
	});
}

/** Format selected verses, combining consecutive verses from one chapter. */
export function formatVerses(verses: Verse[], template: string, groupAdjacent = true): string[] {
	const lines: string[] = [];
	for (let i = 0; i < verses.length;) {
		const first = verses[i];
		if (!first) break;
		let end = i + 1;
		while (groupAdjacent && end < verses.length) {
			const previous = verses[end - 1];
			const next = verses[end];
			if (!previous || !next || next.translation !== first.translation ||
				next.book_number !== first.book_number || next.chapter !== first.chapter ||
				next.verse !== previous.verse + 1) break;
			end++;
		}

		const group = verses.slice(i, end);
		if (group.length === 1) {
			lines.push(formatVerse(first, template));
		} else {
			const last = group[group.length - 1]!;
			const rawText = group.map((verse) => verse.text || '').join(' ');
			const text = group.map((verse) => stripMarkup(verse.text)).filter(Boolean).join(' ');
			lines.push(applyTemplate(template, {
				'{short_name}': first.book_name_short,
				'{long_name}': first.book_name_long,
				'{chapter}': String(first.chapter),
				'{verse}': `${first.verse}-${last.verse}`,
				'{translation}': first.translation,
				'{text}': text,
				'{raw_text}': rawText,
			}));
		}
		i = end;
	}
	return lines;
}

export interface HighlightSegment {
	text: string;
	highlighted: boolean;
}

/**
 * Compute non-overlapping highlighted and plain segments over `text` without
 * placeholder tokens or Markdown delimiters.
 */
export function getHighlightSegments(
	text: string | null | undefined,
	keywords: string[]
): HighlightSegment[] {
	if (!text) return [];

	const uniqueKeywords = Array.from(
		new Set(keywords.filter((k) => k.trim().length > 0))
	).sort((a, b) => b.length - a.length);

	if (uniqueKeywords.length === 0) {
		return [{ text, highlighted: false }];
	}

	const claimed = new Uint8Array(text.length);
	const spans: Array<[number, number]> = [];

	for (const keyword of uniqueKeywords) {
		const escapedKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const regex = new RegExp(escapedKeyword, 'giu');
		let match: RegExpExecArray | null;
		while ((match = regex.exec(text)) !== null) {
			const start = match.index;
			const end = start + match[0].length;

			let overlaps = false;
			for (let idx = start; idx < end; idx++) {
				if (claimed[idx]) {
					// A rejected match may overlap the next valid start ("xxaaa", "xxa" + "aa").
					let next = idx + 1;
					while (claimed[next]) next++;
					regex.lastIndex = next;
					overlaps = true;
					break;
				}
			}
			if (!overlaps) {
				claimed.fill(1, start, end);
				spans.push([start, end]);
			}
		}
	}

	if (spans.length === 0) {
		return [{ text, highlighted: false }];
	}

	spans.sort((a, b) => a[0] - b[0]);

	const segments: HighlightSegment[] = [];
	let cursor = 0;
	for (const [start, end] of spans) {
		if (start > cursor) {
			segments.push({ text: text.slice(cursor, start), highlighted: false });
		}
		segments.push({ text: text.slice(start, end), highlighted: true });
		cursor = end;
	}
	if (cursor < text.length) {
		segments.push({ text: text.slice(cursor), highlighted: false });
	}
	return segments;
}

/**
 * Highlight matching keywords in text (case-insensitive)
 * Works with both Latin and Cyrillic text
 *
 * Features:
 * - Removes duplicate keywords to prevent double-highlighting
 * - Highlights substring matches (e.g., "или" in "стыдились")
 * - Avoids double-wrapping overlapping matches
 */
export function highlightKeywords(text: string | null | undefined, keywords: string[]): string {
	if (!text) return '';
	return getHighlightSegments(text, keywords)
		.map((segment) => (segment.highlighted ? `**${segment.text}**` : segment.text))
		.join('');
}

/**
 * Generate default verse format
 */
export function getDefaultVerseFormat(): string {
	return '{short_name} {chapter}:{verse} ({translation}) — {text}';
}

/**
 * Generate preview of formatted verse
 */
export function getVersePreview(verse: Verse, stripMarkupFlag: boolean = true): string {
	const text = stripMarkupFlag ? stripMarkup(verse.text) : verse.text;
	const truncated = text.length > 100 ? text.substring(0, 100) + '...' : text;

	return `${verse.book_name_short} ${verse.chapter}:${verse.verse} (${verse.translation}) — ${truncated}`;
}
