"use client";

import { useRef, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import type { SegmentedControlProps } from "./types";

/**
 * One choice out of a few, as a row of joined segments. Uses `radiogroup` semantics: arrow keys move the selection,
 * Space or Enter chooses the focused one. For the mail filter, the reading layout and the theme switch.
 *
 * @example
 * <SegmentedControl label="Filter" value={filter} onChange={setFilter} options={[{ value: "all", label: "All" }, { value: "unread", label: "Unread" }]} />
 */
export function SegmentedControl<Value extends string = string>({ label, value, onChange, options, fill = false, size = "md", className }: SegmentedControlProps<Value>) {
	const refs = useRef<Array<HTMLButtonElement | null>>([]);
	const currentIndex = options.findIndex((option) => option.value === value);
	const enabledIndexes = options.flatMap((option, index) => (option.disabled ? [] : [index]));
	const focusableIndex = currentIndex >= 0 && !options[currentIndex]?.disabled ? currentIndex : (enabledIndexes[0] ?? -1);

	function select(index: number) {
		const option = options[index];
		if (!option || option.disabled) return;
		onChange(option.value);
		refs.current[index]?.focus();
	}

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (enabledIndexes.length === 0) return;
		const current = enabledIndexes.indexOf(focusableIndex);
		let next: number | null = null;
		if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (current + 1) % enabledIndexes.length;
		else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (current - 1 + enabledIndexes.length) % enabledIndexes.length;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = enabledIndexes.length - 1;
		if (next === null) return;
		event.preventDefault();
		select(enabledIndexes[next]);
	}

	return (
		<div
			role="radiogroup"
			aria-label={label}
			onKeyDown={onKeyDown}
			className={cn("inline-flex items-center gap-0.5 rounded-[10px] bg-canvas", size === "lg" ? "h-11 p-0" : "h-8 p-0.5", fill && "flex w-full", className)}
		>
			{options.map((option, index) => {
				const checked = option.value === value;
				const iconOnly = !option.label;
				return (
					<button
						key={option.value}
						ref={(node) => { refs.current[index] = node; }}
						type="button"
						role="radio"
						aria-checked={checked}
						aria-label={option.ariaLabel ?? (iconOnly ? label : undefined)}
						disabled={option.disabled}
						tabIndex={index === focusableIndex ? 0 : -1}
						onClick={() => onChange(option.value)}
						className={cn(
							"inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap font-medium text-fg-secondary outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-40",
							size === "lg" ? "h-11 rounded-[10px] px-2.5 text-[13px]" : size === "sm" ? "h-7 rounded-lg px-2 text-xs" : "h-7 rounded-lg px-2.5 text-[13px]",
							fill && "min-w-0 flex-1",
							iconOnly && "w-[30px] px-0",
							checked && "bg-segment-active font-medium text-fg shadow-segment",
						)}
					>
						{option.icon}
						{option.label}
					</button>
				);
			})}
		</div>
	);
}
