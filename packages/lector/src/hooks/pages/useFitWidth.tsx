import type React from "react";
import { useLayoutEffect, useRef } from "react";

import { PDFStore, usePdf } from "../../internal";
import { getFitWidthZoom } from "../../lib/zoom";

interface UseFitWidth {
	viewportRef: React.RefObject<HTMLDivElement | null>;
}

const RESIZE_QUIET_MS = 200;

export const useFitWidth = ({ viewportRef }: UseFitWidth) => {
	const updateZoom = usePdf((state) => state.updateZoom);
	const setIsResizing = usePdf((state) => state.setIsResizing);
	const store = PDFStore.useContext();

	const pendingFrameRef = useRef<number | null>(null);
	const latestWidthRef = useRef<number | null>(null);

	useLayoutEffect(() => {
		if (viewportRef.current === null) return;
		let quietTimer: ReturnType<typeof setTimeout> | null = null;
		const resizeObserver = new ResizeObserver((entries) => {
			for (const entry of entries) {
				if (entry.target !== viewportRef.current) continue;
				const prevWidth = latestWidthRef.current;
				latestWidthRef.current = entry.contentRect.width;

				// Enter resizing mode only when a real width change will actually
				// re-render pages: fit-width mode, where the resize drives zoom.
				// Outside fit-width — and on the initial observe() / height-only
				// resizes — flipping isResizing is pure churn, since useCanvasLayer
				// re-runs every visible canvas effect on the change. Cleared once
				// the observer has been quiet for RESIZE_QUIET_MS.
				if (
					store.getState().isZoomFitWidth &&
					prevWidth !== null &&
					prevWidth !== entry.contentRect.width
				) {
					if (!store.getState().isResizing) setIsResizing(true);
					if (quietTimer) clearTimeout(quietTimer);
					quietTimer = setTimeout(() => {
						setIsResizing(false);
						quietTimer = null;
					}, RESIZE_QUIET_MS);
				}

				// rAF-coalesce the zoom update: any number of ResizeObserver
				// entries that land in the same frame produce one updateZoom.
				if (pendingFrameRef.current !== null) continue;
				pendingFrameRef.current = requestAnimationFrame(() => {
					pendingFrameRef.current = null;
					const containerWidth = latestWidthRef.current;
					if (containerWidth === null) return;
					const state = store.getState();
					if (!state.isZoomFitWidth || state.viewports.length === 0) return;
					const newZoom = getFitWidthZoom(
						containerWidth,
						state.viewports,
						state.zoomOptions,
					);
					updateZoom(newZoom, true);
				});
			}
		});

		resizeObserver.observe(viewportRef.current);

		// Recompute fit-width zoom if progressive page batches or zoom options
		// update while fit-width is active, without recreating the ResizeObserver.
		let prevViewports = store.getState().viewports;
		let prevZoomOptions = store.getState().zoomOptions;
		const unsubscribe = store.subscribe((state) => {
			if (
				state.viewports === prevViewports &&
				state.zoomOptions === prevZoomOptions
			) {
				return;
			}
			prevViewports = state.viewports;
			prevZoomOptions = state.zoomOptions;
			const containerWidth = latestWidthRef.current;
			if (
				containerWidth === null ||
				!state.isZoomFitWidth ||
				state.viewports.length === 0
			) {
				return;
			}
			const newZoom = getFitWidthZoom(
				containerWidth,
				state.viewports,
				state.zoomOptions,
			);
			updateZoom(newZoom, true);
		});

		return () => {
			unsubscribe();
			if (quietTimer) clearTimeout(quietTimer);
			resizeObserver.disconnect();
			if (pendingFrameRef.current !== null) {
				cancelAnimationFrame(pendingFrameRef.current);
				pendingFrameRef.current = null;
			}
			// Clear isResizing on unmount — otherwise tearing down mid-drag
			// leaves the store stuck in resizing mode and useCanvasLayer
			// keeps skipping render() for pages that already have a bitmap.
			if (store.getState().isResizing) setIsResizing(false);
		};
	}, [store, updateZoom, setIsResizing, viewportRef]);

	return null;
};
