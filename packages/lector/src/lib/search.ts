import type { SearchResult, SearchResults } from "../hooks/search/useSearch";

import {
	type NormalizedText,
	normalizeSearchText,
	originalTextRange,
	type PageText,
	type TextNormalizationOptions,
} from "./text-normalization";

export interface SearchOptions extends TextNormalizationOptions {
	threshold?: number;
	limit?: number;
	textSize?: number;
}

type SearchPage = PageText;
// Share lazily built variants between hooks; releasing the document releases
// every variant. Immutable line-break metadata is part of the cache identity.
const normalizedPages = new WeakMap<
	SearchPage,
	{
		text: string;
		lineBreaks?: readonly number[];
		variants: Map<number, NormalizedText>;
	}
>();
function normalize(page: SearchPage, options: SearchOptions): NormalizedText {
	let cached = normalizedPages.get(page);
	if (cached?.text !== page.text || cached.lineBreaks !== page.lineBreaks) {
		cached = {
			text: page.text,
			lineBreaks: page.lineBreaks,
			variants: new Map(),
		};
		normalizedPages.set(page, cached);
	}
	const key =
		(options.matchDiacritics === false ? 1 : 0) |
		(options.ignoreHyphenation ? 2 : 0);
	let result = cached.variants.get(key);
	if (!result) {
		result = normalizeSearchText(page.text, options, page.lineBreaks);
		cached.variants.set(key, result);
	}
	return result;
}

function createMatch(
	page: SearchPage,
	normalized: NormalizedText,
	start: number,
	length: number,
	searchText: string,
	textSize: number,
	score: number,
): SearchResult {
	const end = Math.min(normalized.text.length, start + length);
	const { start: matchIndex, end: matchEnd } = originalTextRange(
		normalized,
		start,
		end,
	);
	const matchLength = matchEnd - matchIndex;
	return {
		pageNumber: page.pageNumber,
		text: page.text.slice(matchIndex, matchEnd + textSize),
		score,
		matchIndex,
		isExactMatch: score === 1,
		searchText,
		...(matchLength !== searchText.length ? { matchLength } : {}),
	};
}

/**
 * Exact bounded Levenshtein distance between `query` and
 * `text.slice(offset, offset + query.length)`.
 * Uses Myers' bit-parallel algorithm for queries up to 32 UTF-16 code units,
 * and a banded Int32Array DP for longer queries.
 */
export function createBoundedDistance(query: string, maxDistance: number) {
	const length = query.length;
	const exceeded = maxDistance + 1;
	if (length === 0) return () => 0;

	if (length <= 32) {
		const peqAscii = new Int32Array(128);
		let peqWide: Map<number, number> | null = null;
		for (let j = 0; j < length; j++) {
			const code = query.charCodeAt(j);
			const bit = 1 << j;
			if (code < 128) {
				peqAscii[code] = peqAscii[code]! | bit;
			} else {
				peqWide ??= new Map();
				peqWide.set(code, (peqWide.get(code) ?? 0) | bit);
			}
		}
		const highBit = 1 << (length - 1);
		return (text: string, offset: number): number => {
			const size = Math.min(length, text.length - offset);
			if (length - size > maxDistance) return exceeded;
			let pv = -1;
			let mv = 0;
			let score = length;
			for (let i = 0; i < size; i++) {
				const code = text.charCodeAt(offset + i);
				const eq =
					code < 128
						? peqAscii[code]!
						: peqWide !== null
							? (peqWide.get(code) ?? 0)
							: 0;
				const xv = eq | mv;
				const xh = ((((eq & pv) >>> 0) + (pv >>> 0)) ^ pv) | eq;
				let ph = mv | ~(xh | pv);
				let mh = pv & xh;
				if ((ph & highBit) !== 0) score++;
				else if ((mh & highBit) !== 0) score--;
				// Remaining characters can reduce score by at most 1 each.
				if (score - (size - 1 - i) > maxDistance) return exceeded;
				ph = (ph << 1) | 1;
				mh = mh << 1;
				pv = mh | ~(xv | ph);
				mv = ph & xv;
			}
			return score <= maxDistance ? score : exceeded;
		};
	}

	const queryCodes = new Uint16Array(length);
	for (let j = 0; j < length; j++) queryCodes[j] = query.charCodeAt(j);
	let previous = new Int32Array(length + 1);
	let current = new Int32Array(length + 1);
	const initEnd = Math.min(length, maxDistance + 1);
	return (text: string, offset: number): number => {
		const size = Math.min(length, text.length - offset);
		if (length - size > maxDistance) return exceeded;
		for (let j = 0; j <= initEnd; j++) previous[j] = j;
		for (let i = 1; i <= size; i++) {
			const start = i > maxDistance ? i - maxDistance : 1;
			const end = i + maxDistance < length ? i + maxDistance : length;
			current[0] = i;
			if (start > 1) current[start - 1] = exceeded;
			let minimum = exceeded;
			const code = text.charCodeAt(offset + i - 1);
			for (let j = start; j <= end; j++) {
				const del = previous[j]! + 1;
				const ins = current[j - 1]! + 1;
				const sub = previous[j - 1]! + (queryCodes[j - 1] === code ? 0 : 1);
				let value = del < ins ? del : ins;
				if (sub < value) value = sub;
				current[j] = value;
				if (value < minimum) minimum = value;
			}
			if (end < length) current[end + 1] = exceeded;
			if (minimum > maxDistance) return exceeded;
			const tmp = previous;
			previous = current;
			current = tmp;
		}
		return previous[length]!;
	};
}

const NON_QUERY_BIGRAM = -0x3fffffff;

interface SlidingFilter {
	charToIdAscii: Uint16Array;
	charToIdWide: Map<number, number> | null;
	qCharCount: Int32Array;
	uRem: Int32Array;
	useBigrams: boolean;
	stride: number;
	qBiInit: Int32Array | null;
	bRem: Int32Array | null;
	maxBiDef: number;
}

/**
 * Builds an exact lossless character + bigram multiset prefilter.
 * Any edit reduces unigram deficiency by at most 1 and bigram deficiency by at
 * most 2, so windows failing either bound cannot have edit distance <= maxDistance.
 */
function createSlidingFilter(
	query: string,
	maxDistance: number,
): SlidingFilter | null {
	const m = query.length;
	if (maxDistance <= 0 || maxDistance >= m) return null;

	const charToIdAscii = new Uint16Array(128);
	let charToIdWide: Map<number, number> | null = null;
	const queryIds = new Int32Array(m);
	let uniqueCount = 0;

	for (let i = 0; i < m; i++) {
		const code = query.charCodeAt(i);
		let id: number;
		if (code < 128) {
			id = charToIdAscii[code]!;
			if (id === 0) {
				id = ++uniqueCount;
				charToIdAscii[code] = id;
			}
		} else {
			charToIdWide ??= new Map();
			id = charToIdWide.get(code) ?? 0;
			if (id === 0) {
				id = ++uniqueCount;
				charToIdWide.set(code, id);
			}
		}
		queryIds[i] = id;
	}

	const qCharCount = new Int32Array(uniqueCount + 1);
	for (let i = 0; i < m; i++) qCharCount[queryIds[i]!]!++;
	const uRem = new Int32Array(uniqueCount + 1);

	const maxBiDef = maxDistance * 2;
	const useBigrams = m >= 12 && maxBiDef < m - 1 && uniqueCount <= 64;
	let stride = 0;
	let qBiInit: Int32Array | null = null;
	let bRem: Int32Array | null = null;

	if (useBigrams) {
		stride = uniqueCount + 1;
		const tableSize = stride * stride;
		qBiInit = new Int32Array(tableSize);
		qBiInit.fill(NON_QUERY_BIGRAM);
		for (let i = 0; i < m - 1; i++) {
			const slot = queryIds[i]! * stride + queryIds[i + 1]!;
			qBiInit[slot] =
				qBiInit[slot] === NON_QUERY_BIGRAM ? 1 : qBiInit[slot]! + 1;
		}
		bRem = new Int32Array(tableSize);
	}

	return {
		charToIdAscii,
		charToIdWide,
		qCharCount,
		uRem,
		useBigrams,
		stride,
		qBiInit,
		bRem,
		maxBiDef,
	};
}

// Keep only the best `limit` candidates; ties retain document order.
function insertMatch(
	matches: SearchResult[],
	match: SearchResult,
	limit: number,
) {
	if (
		!limit ||
		(matches.length === limit && matches[limit - 1]!.score >= match.score)
	)
		return;
	let low = 0;
	let high = matches.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (matches[mid]!.score >= match.score) low = mid + 1;
		else high = mid;
	}
	matches.splice(low, 0, match);
	if (matches.length > limit) matches.pop();
}

function* runSearch(
	pages: SearchPage[],
	searchText: string,
	options: SearchOptions = {},
	cooperative = false,
	budget = 8,
): Generator<void, SearchResults> {
	const empty = { exactMatches: [], fuzzyMatches: [], hasMoreResults: false };
	if (!searchText.trim()) return empty;
	const threshold = Math.max(0, Math.min(1, options.threshold ?? 0.7));
	const limit = Number.isFinite(options.limit)
		? Math.max(0, Math.floor(options.limit!))
		: 10;
	const textSize = options.textSize ?? 100;
	const query = normalizeSearchText(searchText, options).text;
	if (!query.trim()) return empty;
	const maxDistance = Math.floor(query.length * (1 - threshold));
	const distance =
		maxDistance > 0 ? createBoundedDistance(query, maxDistance) : null;
	const filter =
		maxDistance > 0 ? createSlidingFilter(query, maxDistance) : null;
	const minExactForEarlyExit = Math.ceil(limit / 2);
	const minFuzzyForEarlyExit = limit - minExactForEarlyExit;
	const bestFuzzyScore = 1 - 1 / query.length;
	const exactMatches: SearchResult[] = [];
	const fuzzyMatches: SearchResult[] = [];
	let exactCount = 0;
	let fuzzyCount = 0;
	let steps = 0;
	let deadline = cooperative ? performance.now() + budget : 0;

	const canEarlyExit = () =>
		exactCount >= minExactForEarlyExit &&
		fuzzyCount >= minFuzzyForEarlyExit &&
		exactCount + fuzzyCount > limit &&
		(minFuzzyForEarlyExit === 0 ||
			fuzzyMatches[minFuzzyForEarlyExit - 1]!.score === bestFuzzyScore);

	const buildResult = (): SearchResults => {
		// Preserve the exact/fuzzy split when both are available, then fill unused
		// slots. Previously exact-only queries returned half the requested limit.
		const exactLimit = Math.min(
			exactCount,
			Math.max(minExactForEarlyExit, limit - fuzzyCount),
		);
		return {
			exactMatches: exactMatches.slice(0, exactLimit),
			fuzzyMatches: fuzzyMatches.slice(0, limit - exactLimit),
			hasMoreResults: exactCount + fuzzyCount > limit,
		};
	};

	for (const page of pages) {
		// A page with no matches still spends time normalizing and scanning.
		// Check its budget even when neither matching loop reaches 128 steps.
		if (cooperative && performance.now() >= deadline) {
			yield;
			deadline = performance.now() + budget;
		}
		const normalized = normalize(page, options);
		const lower = normalized.text;
		// Ranges belong to this page. Storing every covered character wastes
		// memory and sharing offsets across pages hides legitimate matches.
		const exactStarts: number[] = [];
		let index = 0;
		let lastStart = -1;
		let lastEnd = -1;
		while (true) {
			if (
				cooperative &&
				(++steps & 127) === 0 &&
				performance.now() >= deadline
			) {
				yield;
				deadline = performance.now() + budget;
			}
			const matchIndex = lower.indexOf(query, index);
			if (matchIndex === -1) break;
			const span = originalTextRange(
				normalized,
				matchIndex,
				matchIndex + query.length,
			);
			index = matchIndex + query.length;
			if (maxDistance > 0) exactStarts.push(matchIndex);
			// A query for "f" in the single glyph ﬀ should yield one highlight.
			if (span.start === lastStart && span.end === lastEnd) continue;
			lastStart = span.start;
			lastEnd = span.end;
			exactCount++;
			// Exact results are already in their final document order. One extra
			// distinct hit proves hasMoreResults; further pages cannot change it.
			if (maxDistance === 0 && exactCount > limit) {
				return { exactMatches, fuzzyMatches, hasMoreResults: true };
			}
			if (exactMatches.length < limit) {
				exactMatches.push(
					createMatch(
						page,
						normalized,
						matchIndex,
						query.length,
						searchText,
						textSize,
						1,
					),
				);
			}
			if (maxDistance > 0 && canEarlyExit()) {
				return buildResult();
			}
			index = matchIndex + query.length;
		}

		if (!(maxDistance > 0)) continue;
		const qLen = query.length;
		const maxFuzzyIndex = Math.min(
			lower.length - 1,
			lower.length - qLen + maxDistance,
		);
		if (maxFuzzyIndex < 0) continue;

		const fullWindowLimit = lower.length - qLen;
		index = 0;
		let exactIndex = 0;

		const recordFuzzyHit = (pos: number, edits: number): boolean => {
			fuzzyCount++;
			const score = 1 - edits / qLen;
			if (
				fuzzyMatches.length < limit ||
				score > (fuzzyMatches[limit - 1]?.score ?? Infinity)
			) {
				insertMatch(
					fuzzyMatches,
					createMatch(page, normalized, pos, qLen, searchText, textSize, score),
					limit,
				);
			}
			return canEarlyExit();
		};

		if (filter !== null) {
			const {
				charToIdAscii,
				charToIdWide,
				qCharCount,
				uRem,
				useBigrams,
				stride,
				qBiInit,
				bRem,
				maxBiDef,
			} = filter;

			let windowSynced = false;
			let uDef = qLen;
			let bDef = qLen - 1;
			let out0 = 0;
			let inPrev = 0;

			while (index <= maxFuzzyIndex) {
				if (
					cooperative &&
					(++steps & 127) === 0 &&
					performance.now() >= deadline
				) {
					yield;
					deadline = performance.now() + budget;
				}
				while (
					exactIndex < exactStarts.length &&
					exactStarts[exactIndex]! + qLen <= index
				)
					exactIndex++;
				const exactStart = exactStarts[exactIndex];
				if (exactStart !== undefined && index >= exactStart) {
					index = exactStart + qLen;
					windowSynced = false;
					continue;
				}

				if (index <= fullWindowLimit) {
					if (!windowSynced) {
						uRem.set(qCharCount);
						uDef = qLen;
						if (useBigrams) {
							bRem!.set(qBiInit!);
							bDef = qLen - 1;
						}
						let prevId = 0;
						for (let k = 0; k < qLen; k++) {
							const c = lower.charCodeAt(index + k);
							const cid =
								c < 128
									? charToIdAscii[c]!
									: charToIdWide !== null
										? (charToIdWide.get(c) ?? 0)
										: 0;
							if (k === 0) out0 = cid;
							if (cid !== 0) {
								if (uRem[cid]!-- > 0) uDef--;
								if (
									useBigrams &&
									prevId !== 0 &&
									bRem![prevId * stride + cid]!-- > 0
								) {
									bDef--;
								}
							}
							prevId = cid;
						}
						inPrev = prevId;
						windowSynced = true;
					}

					if (uDef <= maxDistance && (!useBigrams || bDef <= maxBiDef)) {
						const edits = distance!(lower, index);
						if (edits > 0 && edits <= maxDistance) {
							if (recordFuzzyHit(index, edits)) return buildResult();
							index += qLen;
							windowSynced = false;
							continue;
						}
					}

					// Advance sliding window by 1 character if next position is still a full window.
					if (index < fullWindowLimit) {
						if (useBigrams) {
							const cOut1 = lower.charCodeAt(index + 1);
							const out1 =
								cOut1 < 128
									? charToIdAscii[cOut1]!
									: charToIdWide !== null
										? (charToIdWide.get(cOut1) ?? 0)
										: 0;
							if (out0 !== 0) {
								if (++uRem[out0]! > 0) uDef++;
								if (out1 !== 0 && ++bRem![out0 * stride + out1]! > 0) {
									bDef++;
								}
							}
							const cIn = lower.charCodeAt(index + qLen);
							const inNew =
								cIn < 128
									? charToIdAscii[cIn]!
									: charToIdWide !== null
										? (charToIdWide.get(cIn) ?? 0)
										: 0;
							if (inNew !== 0) {
								if (uRem[inNew]!-- > 0) uDef--;
								if (inPrev !== 0 && bRem![inPrev * stride + inNew]!-- > 0) {
									bDef--;
								}
							}
							out0 = out1;
							inPrev = inNew;
						} else {
							const cOut = lower.charCodeAt(index);
							const outId =
								cOut < 128
									? charToIdAscii[cOut]!
									: charToIdWide !== null
										? (charToIdWide.get(cOut) ?? 0)
										: 0;
							if (outId !== 0 && ++uRem[outId]! > 0) uDef++;
							const cIn = lower.charCodeAt(index + qLen);
							const inNew =
								cIn < 128
									? charToIdAscii[cIn]!
									: charToIdWide !== null
										? (charToIdWide.get(cIn) ?? 0)
										: 0;
							if (inNew !== 0 && uRem[inNew]!-- > 0) uDef--;
						}
					} else {
						windowSynced = false;
					}
					index++;
				} else {
					const edits = distance!(lower, index);
					if (edits > 0 && edits <= maxDistance) {
						if (recordFuzzyHit(index, edits)) return buildResult();
						index += qLen;
					} else index++;
				}
			}
		} else {
			while (index <= maxFuzzyIndex) {
				if (
					cooperative &&
					(++steps & 127) === 0 &&
					performance.now() >= deadline
				) {
					yield;
					deadline = performance.now() + budget;
				}
				while (
					exactIndex < exactStarts.length &&
					exactStarts[exactIndex]! + qLen <= index
				)
					exactIndex++;
				const exactStart = exactStarts[exactIndex];
				if (exactStart !== undefined && index >= exactStart) {
					index = exactStart + qLen;
					continue;
				}
				const edits = distance!(lower, index);
				if (edits > 0 && edits <= maxDistance) {
					if (recordFuzzyHit(index, edits)) return buildResult();
					index += qLen;
				} else index++;
			}
		}
	}
	return buildResult();
}

export function searchDocument(
	pages: SearchPage[],
	searchText: string,
	options: SearchOptions = {},
): SearchResults {
	// The synchronous iterator never yields; both APIs use identical ranking.
	return runSearch(pages, searchText, options).next().value as SearchResults;
}

export interface AsyncSearchOptions extends SearchOptions {
	/** Cancelling rejects with AbortError and never publishes partial results. */
	signal?: AbortSignal;
	/** Approximate work budget between yields; defaults to 8 ms. */
	timeSliceMs?: number;
}

export async function searchDocumentAsync(
	pages: SearchPage[],
	searchText: string,
	options: AsyncSearchOptions = {},
): Promise<SearchResults> {
	const budget = Number.isFinite(options.timeSliceMs)
		? Math.max(1, options.timeSliceMs!)
		: 8;
	const iterator = runSearch(pages, searchText, options, true, budget);
	let channel: MessageChannel | null = null;
	try {
		while (true) {
			if (options.signal?.aborted)
				throw new DOMException("Search aborted", "AbortError");
			const result = iterator.next();
			if (result.done) return result.value;
			// Message tasks yield to input/rendering without the nested setTimeout
			// clamp. Reuse one channel across slices and close both ports on exit.
			if (typeof MessageChannel === "undefined") {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 0);
				});
			} else {
				if (channel === null) channel = new MessageChannel();
				const ch = channel;
				await new Promise<void>((resolve) => {
					ch.port1.onmessage = () => resolve();
					ch.port2.postMessage(null);
				});
			}
		}
	} finally {
		if (channel !== null) {
			channel.port1.onmessage = null;
			channel.port1.close();
			channel.port2.close();
		}
	}
}
