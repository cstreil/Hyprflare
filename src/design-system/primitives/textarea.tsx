import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Multi-line text field.
 *
 * @example
 * <Textarea id="template-content" rows={8} />
 */
export const Textarea = React.forwardRef<HTMLTextAreaElement, React.ComponentProps<"textarea">>(
	({ className, ...props }, ref) => (
		<textarea
			className={cn(
				"flex min-h-[80px] w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-fg shadow-field placeholder:text-fg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50",
				className,
			)}
			ref={ref}
			{...props}
		/>
	),
);
Textarea.displayName = "Textarea";
