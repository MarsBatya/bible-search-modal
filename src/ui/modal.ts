import { App, Modal, Notice, Editor, EditorPosition, Platform } from 'obsidian';
import type BibleSearchPlugin from '../main';
import {
	Verse,
	Translation,
	TranslationSelection,
	ChapterReference,
} from '../types';
import { getParallelVerses, search } from '../search/engine';
import { coordinateSearch, MissingDatabaseError } from '../search/coordinator';
import { formatVerse, formatVerses } from '../utils/formatter';
import { splitKeywords } from '../search/parser';
import { verseKey } from '../utils/verse-key';
import { chapterReferenceForVerse, formatChapterQuery } from '../utils/verse-reference';
import {
	createSearchInput,
	createMultiSelectToggle,
	renderMultiSelectBar,
	renderResultsList,
	appendResultsList,
	attachParallelResults,
	scrollSelectionIntoView,
	updateSelection,
	updateVerseSelection,
	resultBlockId,
	showError,
	showNoResults,
} from './results-view';
import type { ResultsViewOptions, ActiveColumn } from './results-view';
import { createTranslationControls } from './translation-controls';
import type { TranslationControls } from './translation-controls';
import { renderDatabaseSetupPanel } from './database-setup';
import type { DatabaseSetupPanel } from './database-setup';
import type { DatabaseStatus } from '../database/status';

/**
 * Everything needed to return from chapter navigation to the keyword/address
 * results the user was browsing, including pagination and selection state.
 */
interface ResultsSnapshot {
	query: string;
	translationSelection: TranslationSelection;
	showParallel: boolean;
	resultSource: Translation | undefined;
	results: Verse[];
	parallelResults: (Verse | undefined)[] | undefined;
	truncated: boolean;
	keywords: string[];
	selectedIndex: number;
	activeColumn: ActiveColumn;
	selectedVerseKeys: string[];
	multiSelectMode: boolean;
	scrollTop: number;
}

// A second modal can insert while the previous modal's mobile timers still run.
const pendingFocus = new WeakMap<BibleSearchPlugin, () => void>();

/**
 * Bible Search Modal - Main UI component for searching and inserting verses
 */
export class BibleSearchModal extends Modal {
	private plugin: BibleSearchPlugin;
	private searchInput!: HTMLInputElement;
	private multiSelectToggleButton!: HTMLButtonElement;
	private multiSelectBar!: HTMLElement;
	private resultsContainer!: HTMLElement;
	private statusContainer!: HTMLElement;
	private sourceContainer!: HTMLElement;
	private resultSource: Translation | undefined;
	private currentResults: Verse[] = [];
	private currentResultsTruncated = false;
	private isLoadingMore = false;
	private parallelResults: (Verse | undefined)[] | undefined;
	private currentKeywords: string[] = [];
	private selectedIndex: number = -1;
	private activeColumn: ActiveColumn = 'main';
	private searchQuery: string = '';
	private translationSelection: TranslationSelection = 'Auto';
	private showParallel = true;
	private requestId = 0;
	private displayedRequestId = -1;
	private closed = false;
	private initialQuery: string = '';

	// Translation/parallel controls and the state needed to return from a
	// chapter lookup to the results the user opened it from.
	private translationControls: TranslationControls | null = null;
	private navigationContainer!: HTMLElement;
	private backToResultsButton: HTMLButtonElement | null = null;
	private navigation: { reference: ChapterReference; snapshot: ResultsSnapshot } | null = null;
	private pendingReference: ChapterReference | undefined = undefined;

	// The editor and selection/cursor to insert into, captured when the
	// modal opens rather than looked up fresh at insert time. On mobile the
	// on-screen keyboard closing when the modal opens can leave the note
	// editor's *live* selection reset to the start of the file by the time a
	// verse is tapped, which was inserting verses at the top of the note
	// instead of where the cursor actually was. Pinning it down up front
	// sidesteps that regardless of what the live selection does in between.
	private targetEditor: Editor | null = null;
	private insertRange: { from: EditorPosition; to: EditorPosition } | null = null;

	// Multi-select mode: pick several verses, then insert them all at once,
	// each on its own line. Picks are keyed by "translation|book|chapter|verse"
	// since Verse objects aren't guaranteed to be the same reference across
	// re-renders of the same result set.
	private multiSelectMode: boolean = false;
	private selectedVerseKeys: Set<string> = new Set();

	// Debouncing and cancellation
	private searchDebounceTimer: number | null = null;
	private indicatorTimer: number | null = null;
	private currentSearchAbortController: AbortController | null = null;
	private currentPrimaryPromise: Promise<void> = Promise.resolve();
	private databaseSetupPanel: DatabaseSetupPanel | null = null;
	private expandScrollAnchor: { requestId: number; verse: Verse } | null = null;
	private expandScrollRafId: number | null = null;
	private expandScrollSettleTimer: number | null = null;
	private expandScrollResizeObserver: ResizeObserver | null = null;

	// Debounce delay (ms) - adjust for mobile responsiveness
	private readonly DEBOUNCE_DELAY = 150;

	constructor(app: App, plugin: BibleSearchPlugin, private readonly onClosed?: () => void) {
		super(app);
		this.plugin = plugin;
		this.modalEl.classList.add('bible-search-modal');

		// Obsidian's own Modal has built-in logic to restore the editor's
		// selection on close (shouldRestoreSelection, on by default) - it
		// doesn't know we've just inserted text, so it was very likely
		// fighting our own restoreEditorFocus() and sometimes winning,
		// reapplying whatever it captured at open-time regardless of the
		// edit we just made. We do our own restore deliberately (see
		// insertTextAtEditor/restoreEditorFocus), so opt out of Obsidian's.
		this.shouldRestoreSelection = false;
	}

	/**
	 * Set initial query for the search
	 */
	setInitialQuery(query: string): void {
		this.initialQuery = query;
	}

	/** Synchronize modal translation state, optional plugin session state, and control UI. */
	private syncTranslationSelection(
		selection: TranslationSelection,
		persist = true
	): void {
		this.translationSelection = selection;
		if (persist) {
			this.plugin.setTranslationSelection(selection);
		}
		this.translationControls?.setSelection(selection);
	}

	/** Roll translation selection back to Auto across modal, session, and UI controls. */
	private resetTranslationSelection(): void {
		this.syncTranslationSelection('Auto', true);
	}

	/** Used by translation controls and external callers. */
	setTranslationSelection(selection: TranslationSelection): void {
		if (this.translationSelection === selection || this.closed) return;

		// While browsing a chapter, keep the structured reference (and the
		// back target) intact. Auto has no structured equivalent, so keep
		// the chapter pinned to its source translation.
		const reference = this.navigation?.reference;
		if (reference) {
			if (selection === 'Auto') {
				this.syncTranslationSelection(reference.translation, false);
				return;
			}
			this.syncTranslationSelection(selection, true);
			const next = { ...reference, translation: selection };
			this.navigation!.reference = next;
			this.handleSearch(formatChapterQuery(next), true, next);
			return;
		}

		this.syncTranslationSelection(selection, true);
		if (this.searchInput.value.trim()) {
			this.handleSearch(this.searchInput.value, true);
		}
	}

	/** Change whether counterpart verses are shown, re-querying immediately. */
	setShowParallel(show: boolean): void {
		if (this.showParallel === show || this.closed) return;
		this.showParallel = show;
		this.plugin.setShowParallel(show);
		this.translationControls?.setShowParallel(show);
		if (this.searchQuery.trim()) {
			this.handleSearch(this.searchInput.value, true, this.navigation?.reference);
		}
	}

	onOpen(): void {
		this.closed = false;
		this.translationSelection = this.plugin.getTranslationSelection();
		this.showParallel = this.plugin.getShowParallel();
		// Capture the target editor and its selection/cursor now, before the
		// modal takes over focus - see the comment on targetEditor above.
		const activeEditor = this.app.workspace.activeEditor?.editor ?? null;
		this.targetEditor = activeEditor;
		this.insertRange = activeEditor
			? { from: activeEditor.getCursor('from'), to: activeEditor.getCursor('to') }
			: null;

		const { contentEl } = this;
		contentEl.empty();

		// Create search input
		const inputContainer = contentEl.createDiv({ cls: 'bible-search-bar' });
		this.searchInput = createSearchInput(
			inputContainer,
			(value) => this.handleSearch(value),
			(event) => this.handleKeyDown(event),
			() => this.handleClear(),
			'Search Bible (e.g., "John 3:16" or "grace faith")'
		);
		this.multiSelectToggleButton = createMultiSelectToggle(inputContainer, () =>
			this.toggleMultiSelectMode()
		);

		// Translation source + parallel display controls, session-only.
		this.translationControls = createTranslationControls(contentEl, {
			selection: this.translationSelection,
			showParallel: this.showParallel,
			onSelectionChange: (selection) => this.setTranslationSelection(selection),
			onParallelChange: (show) => this.setShowParallel(show),
		});

		// "Back to results" appears only after opening a chapter from results.
		this.navigationContainer = contentEl.createDiv({ cls: 'bible-search-navigation' });

		// Multi-select bar (selection count + Insert/Cancel), hidden until enabled
		this.multiSelectBar = contentEl.createDiv({ cls: 'bible-multiselect-bar is-hidden' });

		// Create results container
		this.resultsContainer = contentEl.createDiv({
			cls: 'results-container',
			attr: {
				id: 'bible-search-results',
				role: 'grid',
				'aria-label': 'Bible search results',
			},
		});
		const cancelExpandAnchor = () => this.clearExpandScrollAnchor();
		this.resultsContainer.addEventListener('wheel', cancelExpandAnchor, { passive: true });
		this.resultsContainer.addEventListener('touchstart', cancelExpandAnchor, { passive: true });
		this.resultsContainer.addEventListener('pointerdown', cancelExpandAnchor, { passive: true });
		this.statusContainer = contentEl.createDiv({
			cls: 'search-status',
			attr: { role: 'status', 'aria-live': 'polite' },
		});
		this.sourceContainer = contentEl.createDiv({
			cls: 'search-source',
			attr: { role: 'status', 'aria-live': 'polite' },
		});
		this.searchInput.setAttribute('aria-controls', 'bible-search-results');
		this.updateNavigationControls();

		// Focus input
		this.searchInput.focus();

		// Pre-fill with an explicit initial query (e.g. "search selected text"),
		// falling back to the last query from this session - handy for inserting
		// another verse from the same search, or the parallel verse in the
		// other language
		const prefillQuery = this.initialQuery || this.plugin.getLastSearchQuery();
		if (prefillQuery) {
			this.searchInput.value = prefillQuery;
			this.searchInput.select();
			this.handleSearch(prefillQuery, true);
		} else {
			this.checkEmptySetup();
		}
	}

	private checkEmptySetup(): void {
		const requestId = this.requestId;
		const engine = this.plugin.getDbEngine();
		void Promise.all([
			engine.ensureDb('KJV').catch(() => null),
			engine.ensureDb('RST').catch(() => null),
		]).then((databases) => {
			if (this.isCurrent(requestId) && !this.searchQuery.trim()
				&& !databases.some((database) => database?.isLoaded)) this.showDatabaseSetup();
		});
	}

	/**
	 * Handle search input with debouncing
	 * Waits for user to stop typing before performing expensive database search
	 */
	private handleSearch(
		query: string,
		immediate = false,
		reference?: ChapterReference,
		focusVerse?: Verse
	): void {
		const requestId = ++this.requestId;
		this.searchQuery = query;
		this.pendingReference = reference;
		this.selectedIndex = -1;
		this.activeColumn = 'main';
		this.clearExpandScrollAnchor();
		this.clearResultData();
		this.currentSearchAbortController?.abort();
		this.clearTimers();
		if (focusVerse) {
			this.expandScrollAnchor = { requestId, verse: focusVerse };
			this.observeExpandContainerResize(requestId);
		}

		// Clear previous debounce timer
		if (!query.trim()) {
			this.pendingReference = undefined;
			this.clearNavigation(false);
			this.resetTranslationSelection();
			this.resultsContainer.empty();
			this.statusContainer.empty();
			this.sourceContainer.empty();
			this.resultsContainer.removeAttribute('aria-busy');
			this.checkEmptySetup();
			return;
		}

		// Any ordinary search leaves chapter navigation; a structured
		// chapter lookup replaces the snapshot only when a new one was taken.
		if (!reference) this.clearNavigation();

		// Old rows remain visible, but their callbacks are guarded by request ID.
		this.resultsContainer.setAttribute('aria-busy', 'true');
		this.statusContainer.empty();
		this.indicatorTimer = window.setTimeout(() => {
			this.indicatorTimer = null;
			if (this.isCurrent(requestId)) this.statusContainer.setText('Searching…');
		}, 150);

		if (immediate) {
			void this.performSearch(query, requestId, reference);
			return;
		}
		this.searchDebounceTimer = window.setTimeout(() => {
			this.searchDebounceTimer = null;
			void this.performSearch(query, requestId, reference);
		}, this.DEBOUNCE_DELAY);
	}

	private clearTimers(): void {
		if (this.searchDebounceTimer !== null) window.clearTimeout(this.searchDebounceTimer);
		if (this.indicatorTimer !== null) window.clearTimeout(this.indicatorTimer);
		this.searchDebounceTimer = null;
		this.indicatorTimer = null;
	}

	private finishPending(requestId: number): void {
		if (!this.isCurrent(requestId)) return;
		if (this.indicatorTimer !== null) window.clearTimeout(this.indicatorTimer);
		this.indicatorTimer = null;
		this.statusContainer.empty();
		this.resultsContainer.removeAttribute('aria-busy');
	}

	private isCurrent(requestId: number): boolean {
		return !this.closed && requestId === this.requestId;
	}

	private hasCurrentResults(): boolean {
		return this.isCurrent(this.displayedRequestId) && this.searchQuery.trim().length > 0;
	}

	private clearResultData(): void {
		this.databaseSetupPanel?.destroy();
		this.databaseSetupPanel = null;
		this.displayedRequestId = -1;
		this.resultSource = undefined;
		this.currentResults = [];
		this.currentResultsTruncated = false;
		this.parallelResults = undefined;
		this.currentKeywords = [];
		this.isLoadingMore = false;
		this.selectedVerseKeys.clear();
		this.searchInput?.removeAttribute('aria-activedescendant');
		this.updateMultiSelectBar();
	}

	/** Capture everything needed to return from a chapter lookup. */
	private captureSnapshot(): ResultsSnapshot {
		return {
			query: this.searchQuery,
			translationSelection: this.translationSelection,
			showParallel: this.showParallel,
			resultSource: this.resultSource,
			results: [...this.currentResults],
			parallelResults: this.parallelResults ? [...this.parallelResults] : undefined,
			truncated: this.currentResultsTruncated,
			keywords: [...this.currentKeywords],
			selectedIndex: this.selectedIndex,
			activeColumn: this.activeColumn,
			selectedVerseKeys: [...this.selectedVerseKeys],
			multiSelectMode: this.multiSelectMode,
			scrollTop: this.resultsContainer.scrollTop,
		};
	}

	/** Drop chapter-navigation history (ordinary searches start a new trail). */
	private clearNavigation(restoreSessionSelection = true): void {
		if (!this.navigation && this.backToResultsButton === null) return;
		const hadNavigation = this.navigation !== null;
		this.navigation = null;
		if (hadNavigation && restoreSessionSelection) {
			const sessionSelection = this.plugin.getTranslationSelection();
			if (this.translationSelection !== sessionSelection) {
				this.syncTranslationSelection(sessionSelection, false);
			}
		}
		this.updateNavigationControls();
	}

	/** Show/hide the "Back to results" control for chapter navigation. */
	private updateNavigationControls(): void {
		if (!this.navigationContainer) return;
		if (!this.navigation) {
			this.navigationContainer.empty();
			this.navigationContainer.addClass('is-hidden');
			this.backToResultsButton = null;
			return;
		}

		this.navigationContainer.removeClass('is-hidden');
		if (!this.backToResultsButton) {
			this.backToResultsButton = this.navigationContainer.createEl('button', {
				cls: 'bible-search-back',
				text: 'Back to results',
				attr: { type: 'button', 'aria-label': 'Back to search results' },
			});
			this.backToResultsButton.addEventListener('click', () => {
				this.restoreNavigationSnapshot();
			});
		}
	}

	/**
	 * Restore the query, controls, loaded pages, selections, active row, and
	 * scroll position captured before opening a chapter. This renders the
	 * saved pages directly rather than re-running the search, so selections
	 * and pagination survive.
	 */
	private restoreNavigationSnapshot(): void {
		const navigation = this.navigation;
		if (!navigation || this.closed) return;

		const { snapshot } = navigation;
		const requestId = ++this.requestId;
		this.clearTimers();
		this.clearExpandScrollAnchor();
		this.currentSearchAbortController?.abort();
		this.currentSearchAbortController = null;
		this.pendingReference = undefined;
		this.navigation = null;
		this.databaseSetupPanel?.destroy();
		this.databaseSetupPanel = null;

		this.searchInput.value = snapshot.query;
		this.searchQuery = snapshot.query;
		this.syncTranslationSelection(snapshot.translationSelection, true);
		this.showParallel = snapshot.showParallel;
		this.plugin.setShowParallel(snapshot.showParallel);
		this.translationControls?.setShowParallel(snapshot.showParallel);

		this.resultSource = snapshot.resultSource;
		this.currentResults = snapshot.results;
		this.parallelResults = snapshot.parallelResults;
		this.currentResultsTruncated = snapshot.truncated;
		this.currentKeywords = snapshot.keywords;
		this.selectedVerseKeys = new Set(snapshot.selectedVerseKeys);
		this.multiSelectMode = snapshot.multiSelectMode;
		this.multiSelectToggleButton.classList.toggle('is-active', this.multiSelectMode);
		this.multiSelectToggleButton.setAttribute('aria-pressed', String(this.multiSelectMode));
		this.selectedIndex = snapshot.selectedIndex;
		this.activeColumn = snapshot.activeColumn;
		this.displayedRequestId = requestId;

		this.statusContainer.empty();
		this.sourceContainer.setText(
			snapshot.resultSource ? `Showing ${snapshot.resultSource}` : ''
		);
		this.resultsContainer.removeAttribute('aria-busy');
		this.renderResults();
		this.updateMultiSelectBar();
		this.updateResultsSelection();
		this.resultsContainer.scrollTop = snapshot.scrollTop;
		this.searchInput.focus();
		this.updateNavigationControls();
		// Opening a chapter cancels enrichment of the saved results. Resume
		// any missing counterparts without re-querying or losing loaded pages.
		if (this.showParallel && this.resultSource
			&& this.currentResults.some((_verse, index) => !this.parallelResults?.[index])) {
			void this.restoreParallelResults(requestId, this.resultSource);
		}
	}

	private async restoreParallelResults(requestId: number, source: Translation): Promise<void> {
		try {
			const engine = this.plugin.getDbEngine();
			const [primary, other] = await Promise.all([
				engine.ensureDb(source, 5000),
				engine.ensureDb(source === 'KJV' ? 'RST' : 'KJV', 5000),
			]);
			if (!this.isCurrent(requestId) || !primary?.isLoaded || !other?.isLoaded) return;
			this.parallelResults = getParallelVerses(this.currentResults, primary, other);
			this.attachParallelResults();
		} catch (error) {
			console.debug('Parallel lookup failed:', error);
		}
	}

	/**
	 * Perform the actual search (after debounce)
	 */
	private async performSearch(
		query: string,
		requestId: number,
		reference?: ChapterReference
	) {
		if (!this.isCurrent(requestId)) return;
		let primaryDone!: () => void;
		this.currentPrimaryPromise = new Promise<void>((resolve) => { primaryDone = resolve; });
		this.currentSearchAbortController?.abort();
		const controller = new AbortController();
		this.currentSearchAbortController = controller;
		const isCurrent = () => !controller.signal.aborted && this.isCurrent(requestId);
		try {
			await coordinateSearch(query, this.translationSelection,
				this.showParallel, this.plugin.getDbEngine(), isCurrent,
				(result) => {
					this.currentResults = result.results;
					this.resultSource = result.sourceDb;
					this.displayedRequestId = requestId;
					this.currentResultsTruncated = result.isTruncated ?? false;
					this.parallelResults = result.parallelResults;
					this.currentKeywords = result.isAddressSearch ? [] : splitKeywords(query);
					this.sourceContainer.setText(`Showing ${result.sourceDb}`);
					this.finishPending(requestId);
					this.updateNavigationControls();
					if (result.results.length === 0) {
						showNoResults(this.resultsContainer, query);
						this.clearExpandScrollAnchor();
					} else {
						if (this.isExpandAnchorActive(requestId)) {
							const targetIndex = this.findVerseIndex(this.expandScrollAnchor!.verse);
							if (targetIndex !== -1) {
								this.selectedIndex = targetIndex;
								this.activeColumn = 'main';
							} else {
								this.clearExpandScrollAnchor();
							}
						}
						this.resultsContainer.scrollTop = 0;
						this.renderResults();
						if (this.isExpandAnchorActive(requestId) && this.selectedIndex !== -1) {
							this.alignExpandedVerse(requestId);
						}
					}
					primaryDone();
				},
				(result) => {
					// Counterparts arrived after the primary rows rendered -
					// attach them in place instead of rebuilding the list.
					if (!this.hasCurrentResults()) return;
					this.parallelResults = result.parallelResults;
					this.attachParallelResults();
					if (this.isExpandAnchorActive(requestId) && this.selectedIndex !== -1) {
						this.alignExpandedVerse(requestId);
					}
				}, () => this.currentResults, { reference });
		} catch (error) {
			if (isCurrent()) {
				this.finishPending(requestId);
				this.sourceContainer.empty();
				if (error instanceof MissingDatabaseError) {
					this.showDatabaseSetup();
				} else {
					console.error('Search error:', error);
					showError(this.resultsContainer, error instanceof Error ? error.message : String(error));
				}
			}
		} finally {
			primaryDone();
			if (this.isExpandAnchorActive(requestId)) {
				this.scheduleExpandAnchorSettle(requestId);
			}
		}
	}

	/**
	 * Replace the result area with actionable database setup controls. Shown
	 * when a search can't run because no source database is available.
	 */
	private showDatabaseSetup(): void {
		this.databaseSetupPanel?.destroy();
		this.resultsContainer.empty();
		this.databaseSetupPanel = renderDatabaseSetupPanel(
			this.resultsContainer,
			{
				getDatabaseStatus: (translation) => this.plugin.getDatabaseStatus(translation),
				isDatabaseDownloadConfigured: (translation) =>
					this.plugin.isDatabaseDownloadConfigured(translation),
				importDatabaseFromPicker: async (translation) => {
					const imported = await this.plugin.importDatabaseFromPicker(translation);
					if (imported) this.retrySearchAfterSetup();
					return imported;
				},
				downloadDatabase: async (translation) => {
					await this.plugin.downloadDatabase(translation);
					this.retrySearchAfterSetup();
				},
				retryDatabase: async (translation) => {
					await this.plugin.retryDatabase(translation);
					this.retrySearchAfterSetup();
				},
				onDatabaseStatusChange: (listener: (translation: Translation, status: DatabaseStatus) => void) =>
					this.plugin.onDatabaseStatusChange(listener),
			},
			{
				heading: 'Bible database setup',
				intro: 'Search needs a local KJV or RST database. Import a .sqlite3 file, or configure a download URL in plugin settings.',
			},
		);
	}

	private retrySearchAfterSetup(): void {
		if (this.closed || !this.searchQuery.trim()) return;
		this.handleSearch(this.searchQuery, true, this.navigation?.reference);
	}

	/**
	 * Clear the search query, results, and any pending/in-flight search
	 */
	private handleClear() {
		++this.requestId;
		this.clearTimers();
		this.clearExpandScrollAnchor();
		if (this.currentSearchAbortController) {
			this.currentSearchAbortController.abort();
			this.currentSearchAbortController = null;
		}

		this.searchQuery = '';
		this.pendingReference = undefined;
		this.selectedIndex = -1;
		this.activeColumn = 'main';
		this.clearNavigation(false);
		this.resetTranslationSelection();
		this.clearResultData();
		this.resultsContainer.empty();
		this.statusContainer.empty();
		this.sourceContainer.empty();
		this.resultsContainer.removeAttribute('aria-busy');
		this.checkEmptySetup();
	}

	/**
	 * Handle keyboard navigation
	 */
	private handleKeyDown(event: KeyboardEvent) {
		if (event.key === 'Enter' && this.searchDebounceTimer !== null) {
			event.preventDefault();
			window.clearTimeout(this.searchDebounceTimer);
			this.searchDebounceTimer = null;
			void this.performSearch(this.searchQuery, this.requestId, this.pendingReference);
			if (Platform.isMobile) {
				this.searchInput.blur();
			}
			return;
		}
		// On mobile, tapping Enter/Search finishes the query and dismisses the
		// on-screen keyboard so the user can browse and tap a result, rather
		// than immediately inserting the first verse. If a verse was explicitly
		// highlighted (e.g. via an external keyboard), Enter still acts on it.
		if (event.key === 'Enter' && Platform.isMobile && this.selectedIndex < 0) {
			event.preventDefault();
			this.searchInput.blur();
			return;
		}
		if (!this.hasCurrentResults() || this.currentResults.length === 0) {
			return;
		}

		switch (event.key) {
			case 'ArrowDown':
				event.preventDefault();
				this.selectNext();
				break;

			case 'ArrowUp':
				event.preventDefault();
				this.selectPrevious();
				break;

			case 'Enter': {
				event.preventDefault();
				const verse = this.getActiveVerse();
				if (verse) {
					if (this.multiSelectMode) {
						this.handleToggleSelect(verse);
					} else {
						this.insertVerse(verse);
					}
				}
				break;
			}

			case 'Escape':
				event.preventDefault();
				this.close();
				break;
		}
	}

	/**
	 * Flattened primary/parallel verse order used by arrow-key navigation.
	 * Counterpart slots without a verse are skipped.
	 */
	private navigationSteps(): Array<{ row: number; column: ActiveColumn }> {
		const steps: Array<{ row: number; column: ActiveColumn }> = [];
		this.currentResults.forEach((_verse, row) => {
			steps.push({ row, column: 'main' });
			if (this.parallelResults?.[row]) steps.push({ row, column: 'parallel' });
		});
		return steps;
	}

	/** The verse that Enter acts on (defaults to the first primary result). */
	private getActiveVerse(): Verse | undefined {
		if (this.currentResults.length === 0) return undefined;
		const row = this.selectedIndex >= 0 ? this.selectedIndex : 0;
		if (this.activeColumn === 'parallel') {
			const parallel = this.parallelResults?.[row];
			if (parallel) return parallel;
		}
		return this.currentResults[row];
	}

	/**
	 * Select next result, moving through the primary verse and its parallel
	 * counterpart before advancing to the next row.
	 */
	private selectNext() {
		const steps = this.navigationSteps();
		if (steps.length === 0) return;
		const current = steps.findIndex(
			(step) => step.row === this.selectedIndex && step.column === this.activeColumn
		);
		const next = current < 0 ? 0 : (current + 1) % steps.length;
		const step = steps[next]!;
		this.selectedIndex = step.row;
		this.activeColumn = step.column;
		this.clearExpandScrollAnchor();
		this.updateResultsSelection();
	}

	/**
	 * Select the previous result, wrapping through both translation columns.
	 */
	private selectPrevious() {
		const steps = this.navigationSteps();
		if (steps.length === 0) return;
		const current = steps.findIndex(
			(step) => step.row === this.selectedIndex && step.column === this.activeColumn
		);
		const previous = current < 0 ? steps.length - 1 : (current - 1 + steps.length) % steps.length;
		const step = steps[previous]!;
		this.selectedIndex = step.row;
		this.activeColumn = step.column;
		this.clearExpandScrollAnchor();
		this.updateResultsSelection();
	}

	/**
	 * Update the visual selection and expose the active block to assistive
	 * technology through aria-activedescendant.
	 */
	private updateResultsSelection(block: ScrollLogicalPosition = 'nearest') {
		updateSelection(this.resultsContainer, this.selectedIndex, this.activeColumn, block);
		if (this.selectedIndex >= 0) {
			this.searchInput.setAttribute(
				'aria-activedescendant',
				resultBlockId(this.selectedIndex, this.activeColumn)
			);
		} else {
			this.searchInput.removeAttribute('aria-activedescendant');
		}
	}

	private findVerseIndex(verse: Verse): number {
		return this.currentResults.findIndex(
			(v) =>
				v.translation === verse.translation &&
				v.book_number === verse.book_number &&
				v.chapter === verse.chapter &&
				v.verse === verse.verse
		);
	}

	private isExpandAnchorActive(requestId: number): boolean {
		return this.isCurrent(requestId) && this.expandScrollAnchor?.requestId === requestId;
	}

	private clearExpandScrollAnchor(): void {
		this.expandScrollAnchor = null;
		if (this.expandScrollRafId !== null && typeof window.cancelAnimationFrame === 'function') {
			window.cancelAnimationFrame(this.expandScrollRafId);
		}
		this.expandScrollRafId = null;
		if (this.expandScrollSettleTimer !== null) {
			window.clearTimeout(this.expandScrollSettleTimer);
		}
		this.expandScrollSettleTimer = null;
		this.expandScrollResizeObserver?.disconnect();
		this.expandScrollResizeObserver = null;
	}

	private observeExpandContainerResize(requestId: number): void {
		if (typeof ResizeObserver !== 'function') return;
		this.expandScrollResizeObserver?.disconnect();
		this.expandScrollResizeObserver = new ResizeObserver(() => {
			if (this.isExpandAnchorActive(requestId) && this.selectedIndex !== -1) {
				this.alignExpandedVerse(requestId);
			}
		});
		this.expandScrollResizeObserver.observe(this.resultsContainer);
	}

	private alignExpandedVerse(requestId: number): void {
		this.updateResultsSelection('center');
		if (this.expandScrollRafId !== null && typeof window.cancelAnimationFrame === 'function') {
			window.cancelAnimationFrame(this.expandScrollRafId);
			this.expandScrollRafId = null;
		}
		if (typeof window.requestAnimationFrame === 'function') {
			this.expandScrollRafId = window.requestAnimationFrame(() => {
				this.expandScrollRafId = null;
				if (this.isExpandAnchorActive(requestId) && this.selectedIndex !== -1) {
					scrollSelectionIntoView(
						this.resultsContainer,
						this.selectedIndex,
						this.activeColumn,
						'center'
					);
				}
			});
		}
	}

	private scheduleExpandAnchorSettle(requestId: number): void {
		if (this.expandScrollSettleTimer !== null) {
			window.clearTimeout(this.expandScrollSettleTimer);
		}
		this.expandScrollSettleTimer = window.setTimeout(() => {
			this.expandScrollSettleTimer = null;
			if (this.expandScrollAnchor?.requestId === requestId) {
				this.clearExpandScrollAnchor();
			}
		}, 350);
	}

	/**
	 * Replace the captured insert range (see targetEditor/insertRange) with
	 * `text`, falling back to the editor's live cursor if the modal somehow
	 * opened without one captured. Leaves the model's selection at the end
	 * of the inserted text; call restoreEditorFocus() after closing the
	 * modal to hand focus back and scroll there.
	 */
	private insertTextAtEditor(text: string): { editor: Editor; endPos: EditorPosition } | null {
		if (!text.trim()) {
			new Notice('Nothing to insert. Check the verse format in settings.');
			return null;
		}
		const editor = this.targetEditor ?? this.app.workspace.activeEditor?.editor;
		if (!editor) {
			new Notice('No active editor');
			return null;
		}

		const range = this.insertRange ?? { from: editor.getCursor(), to: editor.getCursor() };
		editor.replaceRange(text, range.from, range.to);

		const endPos = editor.offsetToPos(editor.posToOffset(range.from) + text.length);
		editor.setSelection(endPos);

		return { editor, endPos };
	}

	/**
	 * Hand focus back to the note editor and scroll to `pos`. On desktop one
	 * immediate restore suffices; on mobile, closing the modal and dismissing
	 * the on-screen keyboard can reset focus asynchronously, so schedule
	 * short fallback retries that cancel immediately on user interaction,
	 * pane/editor switch, explicit cursor movement, or plugin unload.
	 */
	private restoreEditorFocus(editor: Editor, pos: EditorPosition) {
		pendingFocus.get(this.plugin)?.();
		const apply = () => {
			editor.focus();
			editor.scrollIntoView({ from: pos, to: pos }, true);
		};
		editor.setSelection(pos);
		apply();
		if (!Platform.isMobile) return;

		let cancelled = false;
		const timers: number[] = [];
		const interactionEvents = ['pointerdown', 'touchstart', 'keydown', 'input'] as const;
		let unregisterUnload: (() => void) | undefined;

		const cancel = () => {
			if (cancelled) return;
			cancelled = true;
			pendingFocus.delete(this.plugin);
			for (const timer of timers) {
				window.clearTimeout(timer);
			}
			timers.length = 0;
			for (const eventName of interactionEvents) {
				window.removeEventListener(eventName, cancel, true);
			}
			unregisterUnload?.();
			unregisterUnload = undefined;
		};

		pendingFocus.set(this.plugin, cancel);
		unregisterUnload = this.plugin.registerUnloadCallback?.(cancel);
		for (const eventName of interactionEvents) {
			window.addEventListener(eventName, cancel, true);
		}

		const retry = (isLast: boolean) => {
			if (cancelled) return;
			if (this.app.workspace.activeEditor?.editor !== editor) {
				cancel();
				return;
			}
			const cursor = editor.getCursor();
			if (cursor.line !== pos.line || cursor.ch !== pos.ch || editor.somethingSelected()) {
				cancel();
				return;
			}
			apply();
			if (isLast) {
				cancel();
			}
		};

		timers.push(window.setTimeout(() => retry(false), 50));
		timers.push(window.setTimeout(() => retry(true), 250));
	}

	/**
	 * Blur the search input, close the modal, and hand focus back to the
	 * note editor. Blurring first (rather than leaving it as a side effect
	 * of the modal tearing down) lets the on-screen keyboard start hiding
	 * immediately, in parallel with the modal's own close transition,
	 * instead of only starting once that transition finishes - on mobile
	 * that serialization is most of what reads as "lag" between tapping a
	 * verse and seeing it land in the note.
	 */
	private closeAndRestoreFocus(inserted: { editor: Editor; endPos: EditorPosition }) {
		this.searchInput.blur();
		this.close();
		this.restoreEditorFocus(inserted.editor, inserted.endPos);
	}

	/**
	 * Insert verse into active editor
	 */
	private insertVerse(verse: Verse) {
		if (!this.hasCurrentResults()) return;
		try {
			// Format verse using template
			const formattedVerse = formatVerse(
				verse,
				this.plugin.settings.verseFormat
			);

			const inserted = this.insertTextAtEditor(formattedVerse);
			if (!inserted) return;

			this.plugin.markRecentlyInserted(verseKey(verse));
			this.closeAndRestoreFocus(inserted);

			new Notice(`Inserted: ${verse.book_name_short} ${verse.chapter}:${verse.verse}`);
		} catch (error) {
			console.error('Failed to insert verse:', error);
			new Notice('Failed to insert verse');
		}
	}

	/**
	 * Copy a single verse to the clipboard, formatted using the configured
	 * template. Unlike inserting, this doesn't require an active editor and
	 * doesn't close the modal - handy for browsing several verses and
	 * copying each one out to paste elsewhere.
	 */
	private async copyVerse(verse: Verse) {
		if (!this.hasCurrentResults()) return;
		const formatted = formatVerse(verse, this.plugin.settings.verseFormat);
		if (!formatted.trim()) {
			new Notice('Nothing to copy. Check the verse format in settings.');
			return;
		}
		const copied = await this.writeToClipboard(formatted);
		if (copied) {
			new Notice(`Copied: ${verse.book_name_short} ${verse.chapter}:${verse.verse}`);
		}
	}

	/**
	 * Copy all multi-selected verses to the clipboard, each on its own line -
	 * same formatting and ordering as insertSelectedVerses(), but doesn't
	 * clear the selection or close the modal
	 */
	private async copySelectedVerses() {
		if (!this.hasCurrentResults()) return;
		const verses = this.getOrderedSelectedVerses();
		if (verses.length === 0) {
			return;
		}

		const formatted = formatVerses(
			verses,
			this.plugin.settings.verseFormat,
			this.plugin.settings.groupAdjacentVerses,
		).join('\n');
		if (!formatted.trim()) {
			new Notice('Nothing to copy. Check the verse format in settings.');
			return;
		}

		const copied = await this.writeToClipboard(formatted);
		if (copied) {
			new Notice(`Copied ${verses.length} verse${verses.length === 1 ? '' : 's'}`);
		}
	}

	/**
	 * Write text to the system clipboard, showing a Notice on failure.
	 * Returns whether it succeeded, so callers can skip their own success
	 * Notice without duplicating the try/catch.
	 */
	private async writeToClipboard(text: string): Promise<boolean> {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch (error) {
			console.error('Failed to copy to clipboard:', error);
			new Notice('Failed to copy to clipboard');
			return false;
		}
	}

	/**
	 * Re-run the search as a full-chapter lookup for this verse's book and
	 * chapter (reusing the address-search chapter path - typing e.g. "John 3"
	 * already returns the whole chapter), then scroll to and highlight the
	 * verse that was expanded from, so it opens in context instead of at the
	 * top of the chapter.
	 */
	private async expandToChapter(verse: Verse) {
		if (!this.hasCurrentResults()) return;

		// Capture the browsing state once. Expanding again from inside a
		// chapter keeps the original results as the back target.
		const reference = chapterReferenceForVerse(verse);
		if (!this.navigation) {
			this.navigation = { reference, snapshot: this.captureSnapshot() };
		} else {
			this.navigation.reference = reference;
		}
		this.updateNavigationControls();

		// Pin the chapter locally to the translation the verse came from
		// without persisting the temporary chapter lock to the plugin session
		// or letting the generic "translation changed" re-search run first.
		this.syncTranslationSelection(reference.translation, false);

		const query = formatChapterQuery(reference);
		this.searchInput.value = query;
		if (Platform.isMobile) {
			this.searchInput.blur();
		} else {
			this.searchInput.focus({ preventScroll: true });
		}
		this.handleSearch(query, true, reference, verse);
		const requestId = this.requestId;
		// The immediate search is already running; wait for its primary result.
		await this.currentPrimaryPromise;
		if (!this.isCurrent(requestId) || !this.hasCurrentResults()) return;

		this.updateNavigationControls();
	}

	/**
	 * Build the results-view options for the currently displayed result set.
	 * The callbacks guard on the request that produced the rows, so rows left
	 * over from an older query can't act once a newer one is displayed.
	 */
	private createResultsOptions(): ResultsViewOptions {
		const renderedRequestId = this.displayedRequestId;
		const isActionCurrent = () => this.isCurrent(renderedRequestId) && this.hasCurrentResults();

		return {
			highlightMatches: this.plugin.settings.highlightMatches,
			keywords: this.currentKeywords,
			onSelect: (verse) => { if (isActionCurrent()) this.insertVerse(verse); },
			parallelResults: this.parallelResults,
			multiSelectMode: this.multiSelectMode,
			isSelected: (verse) => this.selectedVerseKeys.has(verseKey(verse)),
			onToggleSelect: (verse) => { if (isActionCurrent()) this.handleToggleSelect(verse); },
			onCopy: (verse) => { if (isActionCurrent()) void this.copyVerse(verse); },
			onExpand: (verse) => { if (isActionCurrent()) void this.expandToChapter(verse); },
			isRecentlyPasted: (verse) => this.plugin.isRecentlyInserted(verseKey(verse)),
		};
	}

	/**
	 * Render the current results, reflecting multi-select state
	 */
	private renderResults() {
		if (!this.hasCurrentResults() || this.currentResults.length === 0) {
			return;
		}

		renderResultsList(
			this.resultsContainer,
			this.currentResults,
			this.createResultsOptions(),
			this.selectedIndex,
			this.activeColumn
		);

		this.updateTruncationControls();
	}

	/**
	 * Append only the newly loaded page, leaving existing rows (and their
	 * scroll position/focus) untouched.
	 */
	private appendResults(verses: Verse[], startIndex: number) {
		if (!this.hasCurrentResults() || verses.length === 0) return;
		appendResultsList(this.resultsContainer, verses, this.createResultsOptions(), startIndex);
	}

	/**
	 * Attach counterpart blocks to existing primary rows in place.
	 */
	private attachParallelResults() {
		if (!this.hasCurrentResults()) return;
		attachParallelResults(
			this.resultsContainer,
			this.currentResults,
			this.parallelResults,
			this.createResultsOptions()
		);
	}

	/**
	 * Create or update the truncation notice / "Load more" control without
	 * recreating it, so a focused button keeps focus across pagination.
	 */
	private updateTruncationControls() {
		const existing = this.resultsContainer.querySelector<HTMLElement>('.search-more-results');

		if (!this.currentResultsTruncated || this.currentResults.length === 0) {
			existing?.remove();
			return;
		}

		const moreResultsEl = existing ?? this.resultsContainer.createDiv({ cls: 'search-more-results' });
		let messageEl = moreResultsEl.querySelector<HTMLElement>('.search-truncation-message');
		if (!messageEl) {
			messageEl = moreResultsEl.createDiv({ cls: 'search-truncation-message' });
		}
		messageEl.setText(
			`Showing ${this.currentResults.length} results. More matches are available.`
		);

		let loadMoreButton = moreResultsEl.querySelector<HTMLButtonElement>('button');
		if (!loadMoreButton) {
			loadMoreButton = moreResultsEl.createEl('button');
			loadMoreButton.addEventListener('click', () => {
				if (this.hasCurrentResults()) void this.loadMoreResults();
			});
		}
		loadMoreButton.setText(this.isLoadingMore ? 'Loading…' : 'Load more results');
		loadMoreButton.disabled = this.isLoadingMore;
	}

	/** Append the next keyword result page without discarding current selections. */
	private async loadMoreResults() {
		if (!this.hasCurrentResults() || this.isLoadingMore || !this.currentResultsTruncated) return;
		const requestId = this.requestId;
		const query = this.searchQuery;
		const priorCount = this.currentResults.length;
		this.isLoadingMore = true;
		this.updateTruncationControls();

		try {
			const engine = this.plugin.getDbEngine();
			const result = await search(
				query,
				engine.getDb('KJV'),
				engine.getDb('RST'),
				this.showParallel,
				priorCount,
				{ translation: this.resultSource }
			);
			if (!this.isCurrent(requestId) || !this.hasCurrentResults()) return;
			const appended = result.results;
			this.currentResults = this.currentResults.concat(appended);
			this.parallelResults = this.parallelResults || result.parallelResults
				? (this.parallelResults ?? Array<Verse | undefined>(priorCount).fill(undefined))
					.concat(result.parallelResults ?? Array<Verse | undefined>(appended.length).fill(undefined))
				: undefined;
			this.currentResultsTruncated = result.isTruncated ?? false;
			this.appendResults(appended, priorCount);
		} catch (error) {
			if (this.isCurrent(requestId)) {
				console.error('Failed to load more search results:', error);
				new Notice('Failed to load more results');
			}
		} finally {
			if (this.isCurrent(requestId)) {
				this.isLoadingMore = false;
				this.updateTruncationControls();
			}
		}
	}

	/**
	 * Turn multi-select mode on/off. Turning it off discards any picks -
	 * picks don't persist once you're back to single-tap-to-insert.
	 */
	private toggleMultiSelectMode() {
		this.multiSelectMode = !this.multiSelectMode;
		if (!this.multiSelectMode) {
			this.selectedVerseKeys.clear();
		}
		this.multiSelectToggleButton.classList.toggle('is-active', this.multiSelectMode);
		this.multiSelectToggleButton.setAttribute('aria-pressed', String(this.multiSelectMode));
		this.renderResults();
		this.updateMultiSelectBar();
	}

	/**
	 * Show/hide and refresh the selection-count / Insert / Cancel bar
	 */
	private updateMultiSelectBar() {
		if (!this.multiSelectMode) {
			this.multiSelectBar.addClass('is-hidden');
			this.multiSelectBar.empty();
			return;
		}

		this.multiSelectBar.removeClass('is-hidden');
		renderMultiSelectBar(
			this.multiSelectBar,
			this.selectedVerseKeys.size,
			() => this.insertSelectedVerses(),
			() => this.toggleMultiSelectMode(),
			() => void this.copySelectedVerses()
		);
	}

	/**
	 * Toggle a verse's selected state in multi-select mode. Only the affected
	 * row and the selection counter are updated - the rest of the list is
	 * left in place so scroll position and focus survive.
	 */
	private handleToggleSelect(verse: Verse) {
		if (!this.hasCurrentResults()) return;
		const key = verseKey(verse);
		const selected = !this.selectedVerseKeys.has(key);
		if (selected) {
			this.selectedVerseKeys.add(key);
		} else {
			this.selectedVerseKeys.delete(key);
		}
		updateVerseSelection(this.resultsContainer, verse, selected);
		this.updateMultiSelectBar();
	}

	/**
	 * Selected verses in the order they appear in the results list -
	 * interleaving each main verse with its parallel translation when both
	 * are selected, matching the on-screen reading order
	 */
	private getOrderedSelectedVerses(): Verse[] {
		const ordered: Verse[] = [];
		// Multiple primary rows can share a merged counterpart (e.g. Ps 13:5–6).
		// Consume a copy so a key is emitted only at its first visible position.
		const remaining = new Set(this.selectedVerseKeys);

		this.currentResults.forEach((verse, index) => {
			if (remaining.delete(verseKey(verse))) {
				ordered.push(verse);
			}

			// parallelResults is index-aligned with currentResults - see
			// SearchResult.parallelResults
			const parallel = this.parallelResults?.[index];
			if (parallel && remaining.delete(verseKey(parallel))) {
				ordered.push(parallel);
			}
		});

		return ordered;
	}

	/**
	 * Insert all selected verses into the active editor, each on its own line
	 */
	private insertSelectedVerses() {
		if (!this.hasCurrentResults()) return;
		const verses = this.getOrderedSelectedVerses();
		if (verses.length === 0) {
			return;
		}

		try {
			const formatted = formatVerses(
				verses,
				this.plugin.settings.verseFormat,
				this.plugin.settings.groupAdjacentVerses,
			).join('\n');

			const inserted = this.insertTextAtEditor(formatted);
			if (!inserted) return;

			verses.forEach((verse) => this.plugin.markRecentlyInserted(verseKey(verse)));
			this.closeAndRestoreFocus(inserted);

			new Notice(`Inserted ${verses.length} verse${verses.length === 1 ? '' : 's'}`);
		} catch (error) {
			console.error('Failed to insert verses:', error);
			new Notice('Failed to insert verses');
		}
	}

	onClose(): void {
		this.closed = true;
		++this.requestId;
		this.clearTimers();
		this.clearExpandScrollAnchor();
		this.currentSearchAbortController?.abort();
		this.currentSearchAbortController = null;
		this.pendingReference = undefined;
		this.navigation = null;
		this.clearResultData();
		// Remember whatever is in the search box so the next time the modal
		// opens it's pre-filled (empty if the user cleared it before closing)
		this.plugin.setLastSearchQuery(this.searchInput.value);

		const { contentEl } = this;
		contentEl.empty();
		this.onClosed?.();
	}
}
