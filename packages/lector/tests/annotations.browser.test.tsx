import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { AnnotationTooltip } from "../src/components/annotation-tooltip";
import { AnnotationHighlightLayer } from "../src/components/layers/annotation-highlight-layer";
import {
	type Annotation,
	AnnotationsStoreProvider,
	useAnnotations,
	usePageAnnotations,
} from "../src/hooks/useAnnotations";
import { PDFPageNumberContext } from "../src/hooks/usePdfPageNumber";
import { PDFStore } from "../src/internal";
import { wrapperFor } from "./helpers";

afterEach(cleanup);
test("editing an offscreen annotation does not render visible annotation layers", () => {
	let annotations!: ReturnType<typeof useAnnotations>;
	let pdf!: ReturnType<typeof PDFStore.useContext>;
	function Probe() {
		annotations = useAnnotations();
		pdf = PDFStore.useContext();
		return null;
	}
	const hover = vi.fn(() => null);
	const pages = Array.from({ length: 20 }, (_, i) => i + 1);
	render(
		<AnnotationsStoreProvider>
			<Probe />
			{pages.map((pageNumber) => (
				<PDFPageNumberContext.Provider value={pageNumber} key={pageNumber}>
					<AnnotationHighlightLayer
						renderTooltipContent={() => null}
						renderHoverTooltipContent={hover}
					/>
				</PDFPageNumberContext.Provider>
			))}
		</AnnotationsStoreProvider>,
		{ wrapper: wrapperFor() },
	);
	const items = Array.from(
		{ length: 10000 },
		(_, i): Annotation => ({
			id: String(i),
			pageNumber: Math.floor(i / 10) + 1,
			highlights: [
				{
					pageNumber: Math.floor(i / 10) + 1,
					top: 10,
					left: 10,
					width: 10,
					height: 10,
				},
			],
			color: "yellow",
			borderColor: "orange",
			createdAt: new Date(0),
			updatedAt: new Date(0),
		}),
	);
	act(() => {
		for (const page of pages) pdf.getState().markPageRendered(page);
		annotations.setAnnotations(items);
	});
	hover.mockClear();
	const start = performance.now();
	act(() =>
		annotations.updateAnnotation("9999", { comment: "edited offscreen" }),
	);
	console.info(
		`AUDIT annotations 10000/20-visible-pages: offscreenEditMs=${(performance.now() - start).toFixed(1)}, visibleTooltipRenders=${hover.mock.calls.length}`,
	);
	expect(hover.mock.calls.length).toBe(0);
});

test("measure repeated annotation edits with a warm page index", () => {
	let store!: ReturnType<typeof useAnnotations>;
	function Probe() {
		store = useAnnotations();
		return null;
	}
	function PageProbe({ pageNumber }: { pageNumber: number }) {
		usePageAnnotations(pageNumber);
		return null;
	}
	render(
		<AnnotationsStoreProvider>
			<Probe />
			{Array.from({ length: 20 }, (_, i) => i + 1).map((pageNumber) => (
				<PageProbe key={pageNumber} pageNumber={pageNumber} />
			))}
		</AnnotationsStoreProvider>,
	);
	const items = Array.from(
		{ length: 10000 },
		(_, i): Annotation => ({
			id: String(i),
			pageNumber: Math.floor(i / 10) + 1,
			highlights: [
				{
					pageNumber: Math.floor(i / 10) + 1,
					top: 10,
					left: 10,
					width: 10,
					height: 10,
				},
			],
			color: "yellow",
			borderColor: "orange",
			createdAt: new Date(0),
			updatedAt: new Date(0),
		}),
	);
	act(() => store.setAnnotations(items));
	const samples: number[] = [];
	for (let round = 0; round < 8; round++) {
		const start = performance.now();
		for (let i = 0; i < 100; i++)
			act(() => store.updateAnnotation("9999", { comment: `${round}:${i}` }));
		if (round > 0) samples.push(performance.now() - start);
	}
	console.info(`QUALITY annotation-100-edits-ms: ${JSON.stringify(samples)}`);
	expect(store.annotations[9999]?.comment).toBe("7:99");
});

test("closed annotation tooltips attach no scroll/resize listeners and render hover content lazily", async () => {
	let annotations!: ReturnType<typeof useAnnotations>;
	let pdf!: ReturnType<typeof PDFStore.useContext>;
	const hover = vi.fn(({ annotation }: { annotation: Annotation }) => (
		<span>{annotation.comment}</span>
	));
	const clickContent = vi.fn(({ annotation }: { annotation: Annotation }) => (
		<span>click-{annotation.id}</span>
	));

	function Host({ focusedId }: { focusedId?: string }) {
		annotations = useAnnotations();
		pdf = PDFStore.useContext();
		return (
			<div
				ref={(el) => {
					pdf.getState().viewportRef.current = el;
				}}
				data-testid="vp"
				style={{
					width: 600,
					height: 400,
					overflow: "auto",
					position: "relative",
				}}
			>
				<div
					data-page-number="1"
					style={{ position: "relative", width: 600, height: 800 }}
				>
					<PDFPageNumberContext.Provider value={1}>
						<AnnotationHighlightLayer
							focusedAnnotationId={focusedId}
							renderTooltipContent={clickContent}
							renderHoverTooltipContent={hover}
						/>
					</PDFPageNumberContext.Provider>
				</div>
			</div>
		);
	}

	const Wrapper = wrapperFor();
	const view = render(
		<Wrapper>
			<AnnotationsStoreProvider>
				<Host />
			</AnnotationsStoreProvider>
		</Wrapper>,
	);

	const vp = view.getByTestId("vp");
	let scrollListeners = 0;
	let resizeListeners = 0;
	const origVpAdd = vp.addEventListener.bind(vp);
	const origVpRem = vp.removeEventListener.bind(vp);
	const origWinAdd = window.addEventListener.bind(window);
	const origWinRem = window.removeEventListener.bind(window);
	vp.addEventListener = ((type: string, ...args: unknown[]) => {
		if (type === "scroll") scrollListeners++;
		return (origVpAdd as (...a: unknown[]) => unknown)(type, ...args);
	}) as typeof vp.addEventListener;
	vp.removeEventListener = ((type: string, ...args: unknown[]) => {
		if (type === "scroll") scrollListeners--;
		return (origVpRem as (...a: unknown[]) => unknown)(type, ...args);
	}) as typeof vp.removeEventListener;
	window.addEventListener = ((type: string, ...args: unknown[]) => {
		if (type === "resize") resizeListeners++;
		return (origWinAdd as (...a: unknown[]) => unknown)(type, ...args);
	}) as typeof window.addEventListener;
	window.removeEventListener = ((type: string, ...args: unknown[]) => {
		if (type === "resize") resizeListeners--;
		return (origWinRem as (...a: unknown[]) => unknown)(type, ...args);
	}) as typeof window.removeEventListener;

	try {
		const items = Array.from(
			{ length: 20 },
			(_, i): Annotation => ({
				id: `a-${i}`,
				pageNumber: 1,
				comment: `note ${i}`,
				highlights: [
					{ pageNumber: 1, top: 20 + i * 25, left: 20, width: 100, height: 14 },
				],
				color: "yellow",
				borderColor: "orange",
				createdAt: new Date(0),
				updatedAt: new Date(0),
			}),
		);
		act(() => {
			pdf.getState().markPageRendered(1);
			annotations.setAnnotations(items);
		});

		// Zero listeners and zero eager hover content renders while closed
		expect(scrollListeners).toBe(0);
		expect(resizeListeners).toBe(0);
		expect(hover).toHaveBeenCalledTimes(0);

		// Hovering a single annotation lazily mounts its hover tooltip
		const first = vp.querySelector('[data-highlight-id="a-0"]') as HTMLElement;
		act(() => {
			first.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		});
		await act(async () => {
			await new Promise((r) => requestAnimationFrame(() => r(undefined)));
		});
		expect(
			vp.querySelector('[data-annotation-tooltip="hover"]'),
		).not.toBeNull();
		expect(hover).toHaveBeenCalled();

		// Focusing an annotation opens its click tooltip
		view.rerender(
			<Wrapper>
				<AnnotationsStoreProvider>
					<Host focusedId="a-0" />
				</AnnotationsStoreProvider>
			</Wrapper>,
		);
		act(() => {
			pdf.getState().markPageRendered(1);
			annotations.setAnnotations(items);
		});
		await act(async () => {
			await new Promise((r) => requestAnimationFrame(() => r(undefined)));
		});
		expect(
			vp.querySelector('[data-annotation-tooltip="click"]'),
		).not.toBeNull();
	} finally {
		window.addEventListener = origWinAdd;
		window.removeEventListener = origWinRem;
	}
});

test("uncontrolled AnnotationTooltip opens on first click and closes on second click", async () => {
	let pdf!: ReturnType<typeof PDFStore.useContext>;
	const annotation: Annotation = {
		id: "uncontrolled-1",
		pageNumber: 1,
		comment: "hello",
		highlights: [{ pageNumber: 1, top: 20, left: 20, width: 100, height: 14 }],
		color: "yellow",
		borderColor: "orange",
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};

	function Host() {
		pdf = PDFStore.useContext();
		return (
			<div
				ref={(el) => {
					pdf.getState().viewportRef.current = el;
				}}
				data-testid="vp-uncontrolled"
				style={{
					width: 600,
					height: 400,
					overflow: "auto",
					position: "relative",
				}}
			>
				<div
					data-page-number="1"
					style={{ position: "relative", width: 600, height: 800 }}
				>
					<AnnotationTooltip
						annotation={annotation}
						renderTooltipContent={() => <span>uncontrolled-tip</span>}
					>
						<span data-testid="trigger">highlight</span>
					</AnnotationTooltip>
				</div>
			</div>
		);
	}

	const Wrapper = wrapperFor();
	const view = render(
		<Wrapper>
			<Host />
		</Wrapper>,
	);
	const vp = view.getByTestId("vp-uncontrolled");
	const trigger = view.getByTestId("trigger");

	// Click 1: opens tooltip
	await userEvent.click(trigger);
	await act(async () => {
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
	});
	expect(vp.querySelector('[data-annotation-tooltip="click"]')).not.toBeNull();

	// Click 2 on trigger: must toggle closed (not dismiss-on-pointerdown then immediately reopen on click)
	await userEvent.click(trigger);
	await act(async () => {
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
	});
	expect(vp.querySelector('[data-annotation-tooltip="click"]')).toBeNull();
});

test("closing a just-created annotation tooltip does not pop up the hover tooltip", async () => {
	let pdf!: ReturnType<typeof PDFStore.useContext>;
	const createdAt = new Date();
	const annotation: Annotation = {
		id: "new-1",
		pageNumber: 1,
		comment: "fresh note",
		highlights: [{ pageNumber: 1, top: 20, left: 20, width: 100, height: 14 }],
		color: "yellow",
		borderColor: "orange",
		createdAt,
		updatedAt: createdAt,
	};

	function Host() {
		pdf = PDFStore.useContext();
		const [focused, setFocused] = useState(true);
		return (
			<div
				ref={(el) => {
					pdf.getState().viewportRef.current = el;
				}}
				data-testid="vp-new"
				style={{ width: 600, height: 400, position: "relative" }}
			>
				<div
					data-page-number="1"
					style={{
						position: "relative",
						width: 600,
						height: 800,
						paddingTop: 220,
					}}
				>
					<AnnotationTooltip
						annotation={annotation}
						isOpen={focused}
						onOpenChange={(open) => setFocused(open)}
						renderTooltipContent={({ onClose }) => (
							<button type="button" data-testid="close-click" onClick={onClose}>
								close
							</button>
						)}
						renderHoverTooltipContent={() => <span>hover-tip</span>}
					>
						<span>highlight</span>
					</AnnotationTooltip>
				</div>
			</div>
		);
	}

	const Wrapper = wrapperFor();
	const view = render(
		<Wrapper>
			<Host />
		</Wrapper>,
	);
	const vp = view.getByTestId("vp-new");
	await act(async () => {
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
	});
	expect(vp.querySelector('[data-annotation-tooltip="click"]')).not.toBeNull();
	expect(vp.querySelector('[data-annotation-tooltip="hover"]')).toBeNull();

	// Closing the click tooltip via its button must leave no stale hover tooltip open
	act(() => {
		view.getByTestId("close-click").click();
	});
	await act(async () => {
		await new Promise((r) => requestAnimationFrame(() => r(undefined)));
	});
	expect(vp.querySelector('[data-annotation-tooltip="click"]')).toBeNull();
	expect(vp.querySelector('[data-annotation-tooltip="hover"]')).toBeNull();
});

test("hover tooltip still closes on mouse leave after being closed from inside via onClose", async () => {
	let pdf!: ReturnType<typeof PDFStore.useContext>;
	const annotation: Annotation = {
		id: "hover-close-1",
		pageNumber: 1,
		comment: "note",
		highlights: [{ pageNumber: 1, top: 20, left: 20, width: 100, height: 14 }],
		color: "yellow",
		borderColor: "orange",
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};

	function Host() {
		pdf = PDFStore.useContext();
		return (
			<div
				ref={(el) => {
					pdf.getState().viewportRef.current = el;
				}}
				data-testid="vp-hover-close"
				style={{ width: 600, height: 400, position: "relative" }}
			>
				<div
					data-page-number="1"
					style={{ position: "relative", width: 600, height: 800 }}
				>
					<AnnotationTooltip
						annotation={annotation}
						isOpen={false}
						renderTooltipContent={() => <span>click-tip</span>}
						renderHoverTooltipContent={({ onClose }) => (
							<button type="button" data-testid="close-hover" onClick={onClose}>
								cancel
							</button>
						)}
					>
						<span data-testid="hover-trigger">highlight</span>
					</AnnotationTooltip>
				</div>
			</div>
		);
	}

	const Wrapper = wrapperFor();
	const view = render(
		<Wrapper>
			<Host />
		</Wrapper>,
	);
	const vp = view.getByTestId("vp-hover-close");
	const trigger = view.getByTestId("hover-trigger");

	// Open hover tooltip, enter it, and close from inside (unmounts without mouseleave)
	await userEvent.hover(trigger);
	const hoverPortal = vp.querySelector(
		'[data-annotation-tooltip="hover"]',
	) as HTMLElement;
	expect(hoverPortal).not.toBeNull();
	await userEvent.hover(hoverPortal);
	await userEvent.click(view.getByTestId("close-hover"));
	expect(vp.querySelector('[data-annotation-tooltip="hover"]')).toBeNull();

	// Hover again and move pointer away: tooltip must close after the 100ms grace period
	await userEvent.hover(trigger);
	expect(vp.querySelector('[data-annotation-tooltip="hover"]')).not.toBeNull();
	await userEvent.unhover(trigger);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 180));
	});
	expect(vp.querySelector('[data-annotation-tooltip="hover"]')).toBeNull();
});
