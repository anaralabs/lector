import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Annotation } from "../hooks/useAnnotations";
import { useAnnotationTooltip } from "../hooks/useAnnotationTooltip";
import { usePdf } from "../internal";

export type AnnotationTooltipContentProps = {
	annotation: Annotation;
	onClose: () => void;
	setPosition?: (position: "top" | "bottom" | undefined) => void;
};

interface AnnotationTooltipProps {
	annotation: Annotation;
	children: React.ReactNode;
	renderTooltipContent: (
		props: AnnotationTooltipContentProps,
	) => React.ReactNode;
	hoverTooltipContent?: React.ReactNode;
	onOpenChange?: (open: boolean) => void;
	isOpen?: boolean;
	focusedOpenId?: string;
	focusedHoverOpenId?: string;
	className?: string;
	hoverClassName?: string;
	hoverIsOpen?: boolean;
	renderHoverTooltipContent?: (props: {
		annotation: Annotation;
		onClose: () => void;
	}) => React.ReactNode;
}

interface TooltipPortalProps {
	annotation: Annotation;
	position?: "top" | "bottom" | "left" | "right";
	isOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
	className?: string;
	kind: "click" | "hover";
	zIndex: number;
	triggerRef: React.RefObject<HTMLDivElement | null>;
	onMouseEnter?: () => void;
	onMouseLeave?: () => void;
	renderContent: (onClose: () => void) => React.ReactNode;
}

const TooltipPortal = ({
	annotation,
	position,
	isOpen,
	onOpenChange,
	className,
	kind,
	zIndex,
	triggerRef,
	onMouseEnter,
	onMouseLeave,
	renderContent,
}: TooltipPortalProps) => {
	const viewportRef = usePdf((state) => state.viewportRef);
	const {
		isOpen: effectiveIsOpen,
		isPositioned,
		setIsOpen,
		refs,
		floatingStyles,
		getFloatingProps,
	} = useAnnotationTooltip({
		annotation,
		onOpenChange,
		position,
		isOpen,
	});

	// Attach the trigger DOM element so Floating UI's useDismiss recognizes clicks
	// on the highlight itself (and does not dismiss-before-click and immediately reopen).
	useEffect(() => {
		const el = triggerRef.current;
		if (el) refs.setReference(el);
	}, [refs, triggerRef]);

	if (!effectiveIsOpen || !viewportRef.current) return null;
	const content = renderContent(() => {
		setIsOpen(false);
		onOpenChange?.(false);
	});
	if (!content) return null;

	return createPortal(
		<div
			ref={refs.setFloating}
			className={className}
			data-annotation-tooltip={kind}
			style={{
				...floatingStyles,
				position: "absolute",
				pointerEvents: isPositioned ? "auto" : "none",
				visibility: isPositioned ? "visible" : "hidden",
				zIndex,
			}}
			onMouseEnter={onMouseEnter}
			onMouseLeave={onMouseLeave}
			{...getFloatingProps()}
		>
			{content}
		</div>,
		viewportRef.current,
	);
};

export const AnnotationTooltip = ({
	annotation,
	children,
	renderTooltipContent,
	hoverTooltipContent,
	renderHoverTooltipContent,
	onOpenChange,
	className,
	focusedOpenId,
	focusedHoverOpenId,
	hoverClassName,
	isOpen: controlledIsOpen,
	hoverIsOpen: controlledHoverIsOpen,
}: AnnotationTooltipProps) => {
	const triggerRef = useRef<HTMLDivElement | null>(null);
	const closeTimeoutRef = useRef<NodeJS.Timeout | null>(null);
	const isMouseInTooltipRef = useRef(false);
	const [triggeredPosition, setTriggeredPosition] = useState<
		"top" | "bottom" | undefined
	>();
	const [uncontrolledIsOpen, setUncontrolledIsOpen] = useState(
		() => Date.now() - new Date(annotation.createdAt).getTime() < 1000,
	);
	const [uncontrolledHoverIsOpen, setUncontrolledHoverIsOpen] = useState(false);

	useEffect(() => {
		return () => {
			if (closeTimeoutRef.current) {
				clearTimeout(closeTimeoutRef.current);
				closeTimeoutRef.current = null;
			}
		};
	}, []);

	const isOpen = controlledIsOpen ?? uncontrolledIsOpen;
	const hoverIsOpen = Boolean(controlledHoverIsOpen || uncontrolledHoverIsOpen);
	const hasHoverTooltip = Boolean(
		hoverTooltipContent || renderHoverTooltipContent,
	);

	const handleClickOpenChange = useCallback(
		(open: boolean) => {
			setUncontrolledIsOpen(open);
			setUncontrolledHoverIsOpen(false);
			isMouseInTooltipRef.current = false;
			onOpenChange?.(open);
		},
		[onOpenChange],
	);

	const handleHoverOpenChange = useCallback((open: boolean) => {
		if (!open) {
			isMouseInTooltipRef.current = false;
		}
		setUncontrolledHoverIsOpen(open);
	}, []);

	const handleClick = useCallback(() => {
		if (controlledIsOpen === undefined) {
			handleClickOpenChange(!isOpen);
		}
	}, [controlledIsOpen, isOpen, handleClickOpenChange]);

	const handleMouseEnter = useCallback(() => {
		if (focusedOpenId && focusedOpenId !== annotation.id) return;
		if (focusedHoverOpenId && focusedHoverOpenId !== annotation.id) return;

		if (hasHoverTooltip) {
			if (closeTimeoutRef.current) {
				clearTimeout(closeTimeoutRef.current);
				closeTimeoutRef.current = null;
			}
			setUncontrolledHoverIsOpen(true);
		}
	}, [hasHoverTooltip, annotation.id, focusedHoverOpenId, focusedOpenId]);

	const closeTooltip = useCallback(() => {
		if (!isMouseInTooltipRef.current) {
			setUncontrolledHoverIsOpen(false);
		}
	}, []);

	const handleMouseLeave = useCallback(() => {
		if (!hasHoverTooltip) return;

		// Set a timeout to close the tooltip, giving time to move to it
		closeTimeoutRef.current = setTimeout(closeTooltip, 100);
	}, [hasHoverTooltip, closeTooltip]);

	const handleTooltipMouseEnter = useCallback(() => {
		if (focusedOpenId && focusedOpenId !== annotation.id) return;
		if (focusedHoverOpenId && focusedHoverOpenId !== annotation.id) return;

		isMouseInTooltipRef.current = true;
		if (closeTimeoutRef.current) {
			clearTimeout(closeTimeoutRef.current);
			closeTimeoutRef.current = null;
		}
	}, [annotation.id, focusedOpenId, focusedHoverOpenId]);

	const handleTooltipMouseLeave = useCallback(() => {
		isMouseInTooltipRef.current = false;
		setUncontrolledHoverIsOpen(false);
	}, []);

	return (
		<>
			<div
				ref={triggerRef}
				onClick={handleClick}
				onMouseEnter={handleMouseEnter}
				onMouseLeave={handleMouseLeave}
			>
				{children}
			</div>
			{/* Click tooltip — mounts floating-ui only while open */}
			{isOpen && (
				<TooltipPortal
					annotation={annotation}
					position={triggeredPosition}
					isOpen={isOpen}
					onOpenChange={handleClickOpenChange}
					className={className}
					kind="click"
					zIndex={50}
					triggerRef={triggerRef}
					renderContent={(onClose) =>
						renderTooltipContent({
							annotation,
							onClose,
							setPosition: setTriggeredPosition,
						})
					}
				/>
			)}
			{/* Hover tooltip — mounts floating-ui only while hovered */}
			{!isOpen && hoverIsOpen && annotation.comment && hasHoverTooltip && (
				<TooltipPortal
					annotation={annotation}
					position="bottom"
					isOpen={hoverIsOpen}
					onOpenChange={handleHoverOpenChange}
					className={hoverClassName}
					kind="hover"
					zIndex={51}
					triggerRef={triggerRef}
					onMouseEnter={handleTooltipMouseEnter}
					onMouseLeave={handleTooltipMouseLeave}
					renderContent={(onClose) =>
						hoverTooltipContent ??
						renderHoverTooltipContent?.({
							annotation,
							onClose,
						})
					}
				/>
			)}
		</>
	);
};
