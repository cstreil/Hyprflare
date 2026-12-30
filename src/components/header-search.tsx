"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Search } from "@/components/icons";
import { IconButton, Input } from "@/design-system";
import type { HeaderSearchProps } from "./header-search-types";

// The header search shared by every layout. On phones it is an icon beside the menu button
// until tapped, then covers the header at full width; the wrapper still fills the row so
// whatever follows it stays pushed to the right.
export function HeaderSearch({ value, onChange, label, placeholder, onSubmit, trailing, inputProps, mobileEnd, inlineOnMobile, formClassName }: HeaderSearchProps) {
	const [expanded, setExpanded] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (expanded) inputRef.current?.focus();
	}, [expanded]);

	return (
		<div className={clsx("flex min-w-0 flex-1 items-center", mobileEnd && !expanded && "max-md:justify-end")}>
			{!inlineOnMobile && <IconButton
				type="button"
				onClick={() => setExpanded(true)}
				aria-label={label}
				className={clsx("flex h-10 w-10 shrink-0 items-center justify-center rounded-control p-0 hover:bg-surface-muted md:hidden", value ? "bg-accent-selected text-accent-strong" : "text-fg-secondary", expanded && "hidden")}
			>
				<Search className="h-5 w-5" />
			</IconButton>}
			<form
				role="search"
				onSubmit={(event) => { event.preventDefault(); onSubmit?.(); }}
				className={clsx("h-11 min-w-0 flex-1 items-center gap-2.5 rounded-field bg-surface px-3.5 text-fg-secondary shadow-field transition-all focus-within:ring-2 focus-within:ring-focus md:flex", inlineOnMobile && "flex", !inlineOnMobile && (expanded ? "flex max-md:fixed max-md:inset-x-2 max-md:top-2 max-md:z-[60] max-md:shadow-flyout" : "max-md:hidden"), formClassName)}
			>
				<Search className="h-[18px] w-[18px] shrink-0 text-fg-muted" />
				<Input
					ref={inputRef}
					{...inputProps}
					onBlur={() => setExpanded(false)}
					value={value}
					onChange={(event) => onChange(event.target.value)}
					aria-label={label}
					placeholder={placeholder ?? label}
					className="h-full min-w-0 flex-1 border-none! bg-transparent px-0 py-0 text-sm text-fg shadow-none! outline-none! placeholder:text-fg-muted focus-visible:ring-0"
				/>
				{trailing}
			</form>
		</div>
	);
}
