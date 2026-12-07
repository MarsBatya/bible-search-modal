// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchResult, Verse } from '../src/types';
import { verseKey } from '../src/utils/verse-key';
import { installObsidianDomHelpers } from './dom';

const { coordinateMock, searchMock, parallelMock, platformMock } = vi.hoisted(() => ({
	coordinateMock: vi.fn(),
	searchMock: vi.fn(),
	parallelMock: vi.fn(),
	platformMock: { isMobile: false },
}));

vi.mock('obsidian', () => ({
	Modal: class {
		modalEl = document.createElement('div');
		contentEl = document.createElement('div');
		shouldRestoreSelection = true;
		constructor(public app: unknown) {
			this.modalEl.appendChild(this.contentEl);
			document.body.appendChild(this.modalEl);
		}
		close(): void {
			(this as unknown as { onClose?: () => void }).onClose?.();
		}
	},
	Notice: vi.fn(),
	Platform: platformMock,
	setIcon: vi.fn(),
}));

vi.mock('../src/search/coordinator', () => ({
	coordinateSearch: (...args: unknown[]) => coordinateMock(...args),
	MissingDatabaseError: class MissingDatabaseError extends Error {},
}));
vi.mock('../src/search/engine', () => ({ search: searchMock, getParallelVerses: parallelMock }));

import { BibleSearchModal } from '../src/ui/modal';

function verse(
	number: number,
	overrides: Partial<Verse> = {}
): Verse {
	return {
		book_number: 430,
		book_name_short: 'John',
		book_name_long: 'John',
		chapter: 3,
		verse: number,
		text: `Verse ${number}`,
		translation: 'KJV',
		...overrides,
	};
}

function keyEvent(key: string): KeyboardEvent {
	return { key, preventDefault: vi.fn() } as unknown as KeyboardEvent;
}

async function settle(): Promise<void> {
	for (let index = 0; index < 20; index++) await Promise.resolve();
}

interface FakePluginOptions {
	lastQuery?: string;
	translation?: 'Auto' | 'KJV' | 'RST';
	showParallel?: boolean;
}

function createPlugin(options: FakePluginOptions = {}) {
	const session = {
		translation: options.translation ?? ('Auto' as const),
		showParallel: options.showParallel ?? false,
	};
	return {
		settings: {
			showParallelByDefault: session.showParallel,
			highlightMatches: false,
			verseFormat: '{text}',
			groupAdjacentVerses: false,
		},
		getDbEngine: () => ({
			ensureDb: vi.fn().mockResolvedValue({ isLoaded: true }),
			getDb: vi.fn(),
		}),
		getLastSearchQuery: () => options.lastQuery ?? '',
		setLastSearchQuery: vi.fn(),
		getTranslationSelection: () => session.translation,
		setTranslationSelection: vi.fn((selection: typeof session.translation) => {
			session.translation = selection;
		}),
		getShowParallel: () => session.showParallel,
		setShowParallel: vi.fn((show: boolean) => {
			session.showParallel = show;
		}),
		isRecentlyInserted: () => false,
		markRecentlyInserted: vi.fn(),
		getDatabaseStatus: () => ({ state: 'not-configured' }),
		isDatabaseDownloadConfigured: () => false,
		importDatabaseFromPicker: vi.fn().mockResolvedValue(false),
		downloadDatabase: vi.fn().mockResolvedValue(undefined),
		retryDatabase: vi.fn().mockResolvedValue(undefined),
		onDatabaseStatusChange: vi.fn(() => () => undefined),
	};
}

function createModal(plugin: ReturnType<typeof createPlugin>): BibleSearchModal {
	const app = { workspace: { activeEditor: null } };
	const modal = new BibleSearchModal(app as never, plugin as never);
	modal.onOpen();
	return modal;
}

function primaryResult(overrides: Partial<SearchResult> = {}): SearchResult {
	return {
		results: [verse(16)],
		sourceDb: 'KJV',
		query: 'John 3:16',
		isAddressSearch: true,
		...overrides,
	};
}

describe('modal phase 5 interaction', () => {
	beforeAll(() => installObsidianDomHelpers());

	beforeEach(() => {
		document.body.textContent = '';
		Element.prototype.scrollIntoView = vi.fn();
		coordinateMock.mockReset();
		searchMock.mockReset();
		parallelMock.mockReset();
		platformMock.isMobile = false;
	});

	afterEach(() => {
		document.body.textContent = '';
	});

	it('navigates from the primary to the parallel verse with arrow keys', async () => {
		const primary = verse(16);
		const parallel = verse(16, { translation: 'RST', book_name_short: 'Ин' });
		coordinateMock.mockImplementation(
			(
				_query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void
			) => {
				onPrimary(primaryResult({ results: [primary], parallelResults: [parallel] }));
				return Promise.resolve();
			}
		);

		const modal = createModal(createPlugin({ lastQuery: 'John 3:16' }));
		await settle();

		const input = modal['searchInput'];
		modal['handleKeyDown'](keyEvent('ArrowDown'));
		expect(input.getAttribute('aria-activedescendant')).toBe('bible-search-result-0-main');
		expect(
			modal['resultsContainer'].querySelector('[data-block-column="main"]')?.getAttribute(
				'aria-selected'
			)
		).toBe('true');

		modal['handleKeyDown'](keyEvent('ArrowDown'));
		expect(input.getAttribute('aria-activedescendant')).toBe('bible-search-result-0-parallel');
		expect(
			modal['resultsContainer'].querySelector('[data-block-column="parallel"]')?.getAttribute(
				'aria-selected'
			)
		).toBe('true');

		const insert = vi
			.spyOn(modal as never, 'insertVerse' as never)
			.mockImplementation(() => undefined);
		modal['handleKeyDown'](keyEvent('Enter'));
		expect(insert).toHaveBeenCalledWith(parallel);
		modal.onClose();
	});

	it('opens a structured chapter and restores results, selection, and scroll', async () => {
		const first = verse(16);
		const second = verse(17);
		const calls: Array<{ query: string; selection: string; showParallel: boolean; options: any }> = [];
		coordinateMock.mockImplementation(
			(
				query: string,
				selection: string,
				showParallel: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void,
				_onParallel: unknown,
				_getCurrent: unknown,
				options: any
			) => {
				calls.push({ query, selection, showParallel, options });
				if (calls.length === 1) {
					onPrimary(
						primaryResult({
							results: [first, second],
							query,
							isAddressSearch: false,
						})
					);
				} else {
					onPrimary(
						primaryResult({
							results: [first],
							query,
							isAddressSearch: true,
						})
					);
				}
				return Promise.resolve();
			}
		);

		const plugin = createPlugin({ lastQuery: 'grace' });
		const modal = createModal(plugin);
		await settle();

		modal['toggleMultiSelectMode']();
		modal['selectedIndex'] = 1;
		modal['activeColumn'] = 'main';
		modal['selectedVerseKeys'].add(verseKey(second));
		modal['updateResultsSelection']();
		const resultsContainer = modal['resultsContainer'];
		resultsContainer.scrollTop = 180;

		await modal['expandToChapter'](first);

		expect(calls[1]?.options.reference).toEqual({
			book_number: 430,
			chapter: 3,
			translation: 'KJV',
			book_name_short: 'John',
		});
		expect(calls[1]?.selection).toBe('KJV');
		expect(document.activeElement).toBe(modal['searchInput']);
		modal['toggleMultiSelectMode']();
		expect(modal['navigationContainer'].classList.contains('is-hidden')).toBe(false);
		expect(modal['backToResultsButton']?.textContent).toBe('Back to results');

		modal['backToResultsButton']!.click();
		await settle();

		expect(modal['searchInput'].value).toBe('grace');
		expect(modal['currentResults']).toEqual([first, second]);
		expect(modal['selectedIndex']).toBe(1);
		expect(modal['activeColumn']).toBe('main');
		expect(modal['selectedVerseKeys'].has(verseKey(second))).toBe(true);
		expect(modal['multiSelectMode']).toBe(true);
		expect(modal['multiSelectToggleButton'].getAttribute('aria-pressed')).toBe('true');
		expect(resultsContainer.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(1);
		expect(modal['searchInput'].getAttribute('aria-activedescendant')).toBe(
			'bible-search-result-1-main'
		);
		expect(resultsContainer.scrollTop).toBe(180);
		expect(modal['navigationContainer'].classList.contains('is-hidden')).toBe(true);
		expect(
			modal['resultsContainer'].querySelectorAll('.bible-verse-result')
		).toHaveLength(2);
		expect(
			modal.contentEl.querySelector<HTMLInputElement>('input[type="radio"][value="Auto"]')
				?.checked
		).toBe(true);
		modal.onClose();
	});

	it('preserves the structured chapter and back target after database setup', async () => {
		coordinateMock.mockImplementation((
			_query: string, _selection: unknown, _show: boolean, _provider: unknown,
			_isCurrent: () => boolean, onPrimary: (result: SearchResult) => void
		) => {
			onPrimary(primaryResult());
			return Promise.resolve();
		});
		const modal = createModal(createPlugin({ lastQuery: 'grace' }));
		await settle();
		await modal['expandToChapter'](verse(16, { book_name_short: 'Unparseable' }));
		const navigation = modal['navigation'];
		modal['retrySearchAfterSetup']();
		await settle();
		expect(coordinateMock.mock.lastCall?.[8]).toEqual({ reference: navigation?.reference });
		expect(modal['navigation']).toBe(navigation);
		modal.onClose();
	});

	it('resumes missing counterparts on Back and ignores enrichment after another search', async () => {
		coordinateMock.mockImplementation((
			_query: string, _selection: unknown, _show: boolean, _provider: unknown,
			_isCurrent: () => boolean, onPrimary: (result: SearchResult) => void
		) => {
			onPrimary(primaryResult());
			return Promise.resolve();
		});
		const parallel = verse(16, { translation: 'RST' });
		parallelMock.mockReturnValue([parallel]);
		const modal = createModal(createPlugin({ lastQuery: 'grace', showParallel: true }));
		await settle();
		await modal['expandToChapter'](verse(16));
		modal['backToResultsButton']!.click();
		await settle();
		expect(modal['parallelResults']).toEqual([parallel]);
		expect(modal['resultsContainer'].querySelectorAll('.parallel-verse')).toHaveLength(1);

		// A new search must invalidate the asynchronous enrichment on Back.
		modal['parallelResults'] = undefined;
		await modal['expandToChapter'](verse(16));
		parallelMock.mockClear();
		modal['backToResultsButton']!.click();
		modal['handleSearch']('faith', true);
		await settle();
		expect(parallelMock).not.toHaveBeenCalled();
		expect(modal['parallelResults']).toBeUndefined();
		modal.onClose();
	});

	it('re-queries immediately when the parallel control changes', async () => {
		coordinateMock.mockResolvedValue(undefined);
		const plugin = createPlugin({ lastQuery: 'grace', showParallel: false });
		coordinateMock.mockImplementation(
			(
				_query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void
			) => {
				onPrimary(primaryResult({ results: [verse(16)], isAddressSearch: false }));
				return Promise.resolve();
			}
		);
		const modal = createModal(plugin);
		await settle();
		coordinateMock.mockClear();

		modal.setShowParallel(true);
		await settle();

		expect(plugin.setShowParallel).toHaveBeenCalledWith(true);
		expect(coordinateMock).toHaveBeenCalledOnce();
		expect(coordinateMock.mock.calls[0]?.[2]).toBe(true);
		modal.onClose();
	});

	it('blurs the search input on Enter on mobile unless a verse is highlighted', async () => {
		platformMock.isMobile = true;
		const first = verse(16);
		coordinateMock.mockImplementation(
			(
				_query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void
			) => {
				onPrimary(primaryResult({ results: [first] }));
				return Promise.resolve();
			}
		);

		const modal = createModal(createPlugin({ lastQuery: 'John 3:16' }));
		await settle();

		const input = modal['searchInput'];
		expect(input.getAttribute('enterkeyhint')).toBe('search');
		const blur = vi.spyOn(input, 'blur');
		const insert = vi
			.spyOn(modal as never, 'insertVerse' as never)
			.mockImplementation(() => undefined);

		// Without arrow-key selection, Enter on mobile hides the keyboard instead of inserting.
		const preventDefault = vi.fn();
		modal['handleKeyDown']({ key: 'Enter', preventDefault } as unknown as KeyboardEvent);
		expect(preventDefault).toHaveBeenCalledOnce();
		expect(blur).toHaveBeenCalledOnce();
		expect(insert).not.toHaveBeenCalled();

		// With an explicit arrow-key selection (e.g. tablet hardware keyboard), Enter still inserts.
		modal['handleKeyDown'](keyEvent('ArrowDown'));
		modal['handleKeyDown'](keyEvent('Enter'));
		expect(insert).toHaveBeenCalledWith(first);
		modal.onClose();
	});

	it('flushes a pending debounced search and blurs on Enter on mobile', async () => {
		platformMock.isMobile = true;
		coordinateMock.mockResolvedValue(undefined);

		const modal = createModal(createPlugin());
		modal['handleSearch']('grace');
		const blur = vi.spyOn(modal['searchInput'], 'blur');

		const preventDefault = vi.fn();
		modal['handleKeyDown']({ key: 'Enter', preventDefault } as unknown as KeyboardEvent);
		await settle();

		expect(preventDefault).toHaveBeenCalledOnce();
		expect(coordinateMock).toHaveBeenCalledOnce();
		expect(blur).toHaveBeenCalledOnce();
		modal.onClose();
	});

	it('centers expanded verse on primary render and re-centers after parallel rows attach', async () => {
		const chapter = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => verse(n));
		const parallelChapter = chapter.map((v) => verse(v.verse, { translation: 'RST' }));
		let resolveParallel!: () => void;
		const parallelReady = new Promise<void>((resolve) => {
			resolveParallel = resolve;
		});

		let callCount = 0;
		coordinateMock.mockImplementation(
			async (
				query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void,
				onParallel: (result: SearchResult) => void
			) => {
				callCount++;
				if (callCount === 1) {
					onPrimary(
						primaryResult({
							results: [chapter[4]!],
							query,
							isAddressSearch: false,
						})
					);
					return;
				}
				onPrimary(
					primaryResult({
						results: chapter,
						query,
						isAddressSearch: true,
					})
				);
				await parallelReady;
				onParallel(
					primaryResult({
						results: chapter,
						parallelResults: parallelChapter,
						query,
						isAddressSearch: true,
					})
				);
			}
		);

		const modal = createModal(createPlugin({ lastQuery: 'grace', showParallel: true }));
		await settle();

		const container = modal['resultsContainer'];
		const installDynamicLayout = () => {
			Object.defineProperty(container, 'clientHeight', { value: 200, configurable: true });
			Object.defineProperty(container, 'scrollHeight', {
				get: () => {
					const rows = Array.from(container.querySelectorAll('.bible-verse-result'));
					return rows.reduce((sum, row) => sum + (row.querySelector('.parallel-verse') ? 140 : 80), 0);
				},
				configurable: true,
			});
			container.getBoundingClientRect = () => ({ top: 0, height: 200 }) as DOMRect;
			const rows = Array.from(container.querySelectorAll<HTMLElement>('.bible-verse-result'));
			rows.forEach((row, index) => {
				row.getBoundingClientRect = () => {
					let top = 0;
					for (let i = 0; i < index; i++) {
						top += rows[i]?.querySelector('.parallel-verse') ? 140 : 80;
					}
					const height = row.querySelector('.parallel-verse') ? 140 : 80;
					return { top: top - container.scrollTop, height } as DOMRect;
				};
			});
		};

		const origRenderResults = modal['renderResults'].bind(modal);
		vi.spyOn(modal as never, 'renderResults' as never).mockImplementation(() => {
			origRenderResults();
			installDynamicLayout();
		});

		await modal['expandToChapter'](chapter[4]!);
		// Primary render: row 4 at top 320, height 80 -> offset (200 - 80)/2 = 60 -> scrollTop 260.
		expect(modal['selectedIndex']).toBe(4);
		expect(container.scrollTop).toBe(260);

		resolveParallel();
		await settle();
		// After parallel rows attach: rows 0..3 grow to 140px each, row 4 moves to 560px, height 140 -> offset 30 -> scrollTop 530.
		expect(container.scrollTop).toBe(530);
		modal.onClose();
	});

	it('stops re-centering after user interaction on results container', async () => {
		const chapter = [verse(1), verse(2), verse(3)];
		const parallelChapter = [
			verse(1, { translation: 'RST' }),
			verse(2, { translation: 'RST' }),
			verse(3, { translation: 'RST' }),
		];
		let resolveParallel!: () => void;
		const parallelReady = new Promise<void>((resolve) => {
			resolveParallel = resolve;
		});

		let callCount = 0;
		coordinateMock.mockImplementation(
			async (
				query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void,
				onParallel: (result: SearchResult) => void
			) => {
				callCount++;
				if (callCount === 1) {
					onPrimary(primaryResult({ results: [chapter[2]!], query, isAddressSearch: false }));
					return;
				}
				onPrimary(primaryResult({ results: chapter, query, isAddressSearch: true }));
				await parallelReady;
				onParallel(
					primaryResult({
						results: chapter,
						parallelResults: parallelChapter,
						query,
						isAddressSearch: true,
					})
				);
			}
		);

		const modal = createModal(createPlugin({ lastQuery: 'grace', showParallel: true }));
		await settle();

		const container = modal['resultsContainer'];
		const installDynamicLayout = () => {
			Object.defineProperty(container, 'clientHeight', { value: 200, configurable: true });
			Object.defineProperty(container, 'scrollHeight', { value: 600, configurable: true });
			container.getBoundingClientRect = () => ({ top: 0, height: 200 }) as DOMRect;
			const rows = Array.from(container.querySelectorAll<HTMLElement>('.bible-verse-result'));
			rows.forEach((row, index) => {
				row.getBoundingClientRect = () => {
					let top = 0;
					for (let i = 0; i < index; i++) {
						top += rows[i]?.querySelector('.parallel-verse') ? 140 : 80;
					}
					const height = row.querySelector('.parallel-verse') ? 140 : 80;
					return { top: top - container.scrollTop, height } as DOMRect;
				};
			});
		};
		const origRenderResults = modal['renderResults'].bind(modal);
		vi.spyOn(modal as never, 'renderResults' as never).mockImplementation(() => {
			origRenderResults();
			installDynamicLayout();
		});

		await modal['expandToChapter'](chapter[2]!);
		expect(container.scrollTop).toBe(100);

		container.scrollTop = 40;
		container.dispatchEvent(new Event('wheel'));

		resolveParallel();
		await settle();
		expect(container.scrollTop).toBe(40);
		modal.onClose();
	});

	it('blurs input on mobile and focuses with preventScroll on desktop when expanding', async () => {
		coordinateMock.mockImplementation(
			(
				query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void
			) => {
				onPrimary(primaryResult({ results: [verse(16)], query }));
				return Promise.resolve();
			}
		);

		platformMock.isMobile = true;
		const mobileModal = createModal(createPlugin({ lastQuery: 'grace' }));
		await settle();
		const mobileBlur = vi.spyOn(mobileModal['searchInput'], 'blur');
		const mobileFocus = vi.spyOn(mobileModal['searchInput'], 'focus');
		await mobileModal['expandToChapter'](verse(16));
		expect(mobileBlur).toHaveBeenCalledOnce();
		expect(mobileFocus).not.toHaveBeenCalled();
		mobileModal.onClose();

		platformMock.isMobile = false;
		const desktopModal = createModal(createPlugin({ lastQuery: 'grace' }));
		await settle();
		const desktopFocus = vi.spyOn(desktopModal['searchInput'], 'focus');
		await desktopModal['expandToChapter'](verse(16));
		expect(desktopFocus).toHaveBeenCalledWith({ preventScroll: true });
		desktopModal.onClose();
	});

	it('re-centers on container ResizeObserver and disconnects on close', async () => {
		const chapter = [verse(1), verse(2), verse(3)];
		coordinateMock.mockImplementation(
			(
				query: string,
				_selection: unknown,
				_show: boolean,
				_provider: unknown,
				_isCurrent: () => boolean,
				onPrimary: (result: SearchResult) => void
			) => {
				onPrimary(primaryResult({ results: chapter, query, isAddressSearch: true }));
				return Promise.resolve();
			}
		);

		let observerCallback: (() => void) | null = null;
		const disconnectMock = vi.fn();
		const observeMock = vi.fn();
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(cb: ResizeObserverCallback) {
					observerCallback = () => cb([], this);
				}
				observe = observeMock;
				unobserve = vi.fn();
				disconnect = disconnectMock;
			}
		);

		try {
			const modal = createModal(createPlugin({ lastQuery: 'grace' }));
			await settle();

			const container = modal['resultsContainer'];
			let containerHeight = 200;
			const origRenderResults = modal['renderResults'].bind(modal);
			vi.spyOn(modal as never, 'renderResults' as never).mockImplementation(() => {
				origRenderResults();
				Object.defineProperty(container, 'clientHeight', {
					get: () => containerHeight,
					configurable: true,
				});
				Object.defineProperty(container, 'scrollHeight', { value: 600, configurable: true });
				container.getBoundingClientRect = () =>
					({ top: 0, height: containerHeight }) as DOMRect;
				const rows = Array.from(container.querySelectorAll<HTMLElement>('.bible-verse-result'));
				rows.forEach((row, index) => {
					row.getBoundingClientRect = () =>
						({ top: index * 100 - container.scrollTop, height: 100 }) as DOMRect;
				});
			});

			await modal['expandToChapter'](chapter[2]!);
			expect(observeMock).toHaveBeenCalledWith(container);
			// row 2 top = 200, height = 100, clientHeight = 200 -> offset 50 -> scrollTop 150
			expect(container.scrollTop).toBe(150);

			containerHeight = 300;
			observerCallback?.();
			// row 2 top = 200, height = 100, clientHeight = 300 -> offset 100 -> scrollTop 100
			expect(container.scrollTop).toBe(100);

			modal.onClose();
			expect(disconnectMock).toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
