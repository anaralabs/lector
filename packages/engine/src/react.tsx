"use client";

// React binding. The viewer is imperative; React only mounts it and passes
// options through. Nothing here re-renders while scrolling or zooming.

import { type CSSProperties, forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { CoreEvent, CoreOptions } from "./core";
import { EngineError } from "./errors";
import { createViewer, type Viewer, type ViewerOptions, type ViewerSource } from "./viewer";

export interface LectorViewProps extends Omit<ViewerOptions, "onEvent" | "signal" | keyof CoreOptions> {
	/** a URL, bytes, or a promise of either; keep a pending source's identity stable across renders */
	source: ViewerSource;
	/** live-updatable engine options (dark mode, colours, ...) */
	options?: Partial<CoreOptions>;
	onEvent?: (e: CoreEvent) => void;
	onViewer?: (viewer: Viewer | null) => void;
	className?: string;
	style?: CSSProperties;
}

export const LectorView = forwardRef<Viewer | null, LectorViewProps>(function LectorView(
	{ source, options, onEvent, onViewer, className, style, wasmUrl, modernWasmUrl, pdfiumAssets, pdfiumJsUrl, workers, offscreen, onLink, createWorker, workerUrls, password, sourceUrl, textLayer, interceptFind, rangeLoading, autoFetch, fileSize, credentials, tileCache },
	ref,
) {
	const container = useRef<HTMLDivElement>(null);
	const [viewer, setViewer] = useState<Viewer | null>(null);
	const latest = useRef({ onEvent, onViewer, onLink, options, createWorker, tileCache, sourceUrl, fileSize, pdfiumAssets });
	useLayoutEffect(() => {
		latest.current = { onEvent, onViewer, onLink, options, createWorker, tileCache, sourceUrl, fileSize, pdfiumAssets };
	});
	// compared by value: inline `{ key }` / `{ font: url }` objects must not recreate the viewer every render
	const tileCacheKey = JSON.stringify(tileCache ?? false);
	const pdfiumAssetsKey = typeof pdfiumAssets === "string" ? pdfiumAssets : pdfiumAssets ? JSON.stringify(Object.keys(pdfiumAssets).sort().map((k) => [k, pdfiumAssets[k]])) : "";

	useEffect(() => {
		const el = container.current;
		if (!el) return;
		const ac = new AbortController();
		let created: Viewer | null = null;
		createViewer(el, source, {
			wasmUrl,
			modernWasmUrl,
			pdfiumAssets: latest.current.pdfiumAssets,
			pdfiumJsUrl,
			workers,
			offscreen,
			createWorker: latest.current.createWorker,
			workerUrls,
			password,
			sourceUrl: latest.current.sourceUrl,
			textLayer,
			interceptFind,
			rangeLoading,
			autoFetch,
			fileSize: latest.current.fileSize,
			credentials,
			tileCache: latest.current.tileCache,
			signal: ac.signal,
			...latest.current.options,
			onEvent: (e) => latest.current.onEvent?.(e),
			onLink: latest.current.onLink ? (url) => latest.current.onLink?.(url) : undefined,
		}).then(
			(v) => {
				if (ac.signal.aborted) {
					v.destroy();
					return;
				}
				created = v;
				setViewer(v);
				latest.current.onViewer?.(v);
			},
			(err) => {
				if (ac.signal.aborted) return;
				latest.current.onEvent?.({
					type: "error",
					message: String(err?.message ?? err),
					code: err instanceof EngineError ? err.code : "unknown",
					phase: err instanceof EngineError ? err.phase : "document-load",
					...(err instanceof EngineError && err.status !== undefined && { status: err.status }),
				});
			},
		);
		return () => {
			ac.abort();
			created?.destroy();
			setViewer(null);
			latest.current.onViewer?.(null);
		};
		// A new password reopens the document; `viewer.unlock` retries without remounting.
	}, [source, wasmUrl, modernWasmUrl, pdfiumAssetsKey, pdfiumJsUrl, workers, offscreen, password, textLayer, interceptFind, rangeLoading, autoFetch, credentials, tileCacheKey]);

	const optionsKey = JSON.stringify(options ?? {});
	useEffect(() => {
		if (viewer && options) viewer.setOptions(options);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [viewer, optionsKey]);

	useImperativeHandle(ref, () => viewer as Viewer, [viewer]);

	return <div ref={container} className={className} style={{ position: "relative", ...style }} />;
});
