"use client";

import * as React from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown } from "@/components/icons";
import { cn } from "@/lib/utils";
import type { SelectProps } from "./select-types";
import { StickyContext } from "./sticky-context";

/** `variant="pill"`. */
const pillContainer = "rounded-field border-0 bg-surface px-0 shadow-field transition-colors hover:bg-surface-muted has-data-[state=open]:bg-accent-tint has-data-[state=open]:text-accent-strong has-[:active]:bg-accent-tint";

// Radix does not allow an empty-string item value (it means "no selection"), but <option value="">
// is common for "None" / "Choose…" rows, so those rows use this stand-in internally.
const EMPTY_VALUE = "__select_empty__";

type ParsedOption = {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
  lang?: string;
};

function textOf(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

// Reads <option> children (also inside fragments, arrays and conditionals) so call sites keep the native API.
function parseOptions(children: React.ReactNode): ParsedOption[] {
  const options: ParsedOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement<{
      value?: string | number;
      disabled?: boolean;
      lang?: string;
      children?: React.ReactNode;
    }>(child)) return;
    if (child.type === React.Fragment || child.type === "optgroup") {
      options.push(...parseOptions(child.props.children));
      return;
    }
    if (child.type !== "option") return;
    options.push({
      value: String(child.props.value ?? textOf(child.props.children)),
      label: child.props.children,
      disabled: child.props.disabled,
      lang: child.props.lang,
    });
  });
  return options;
}

/**
 * Dropdown that keeps the native `<option>` API.
 *
 * @example
 * <Select value={value} onChange={(event) => setValue(event.target.value)}><option value="a">A</option></Select>
 */
export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      className,
      containerClassName,
      density,
      chevronClassName,
      chevronBold,
      chevronFill,
      variant,
      children,
      value,
      defaultValue,
      onChange,
      placeholder,
      valuePrefix,
      plain = false,
      disabled,
      required,
      name,
      id,
      lang,
      form,
      "aria-label": ariaLabel,
      "aria-labelledby": ariaLabelledBy,
      "aria-describedby": ariaDescribedBy,
    },
    ref,
  ) => {
    const pill = variant === "pill";
    const stuck = React.useContext(StickyContext);
    const options = parseOptions(children);
    const hasEmptyOption = options.some((option) => option.value === "");
    const toInternal = (raw: string) => (raw === "" && hasEmptyOption ? EMPTY_VALUE : raw);
    const [uncontrolled, setUncontrolled] = React.useState(String(defaultValue ?? ""));
    const current = value === undefined ? uncontrolled : String(value);

    function handleValueChange(next: string) {
      const raw = next === EMPTY_VALUE ? "" : next;
      if (value === undefined) setUncontrolled(raw);
      onChange?.({ target: { value: raw, name }, currentTarget: { value: raw, name } });
    }

    return (
      <span className={cn("relative inline-flex", plain ? "max-w-full" : "rounded-field border border-line bg-surface px-2 shadow-field", density === "compact" && "rounded-lg border-line shadow-none", pill && pillContainer, containerClassName)}>
        <SelectPrimitive.Root
          value={toInternal(current)}
          onValueChange={handleValueChange}
          disabled={disabled}
        >
          <SelectPrimitive.Trigger
            ref={ref}
            id={id}
            lang={lang}
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-describedby={ariaDescribedBy}
            className={cn(
              "flex w-full min-w-0 items-center gap-2 rounded-field bg-transparent text-sm text-fg outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-fg-muted",
              plain ? "justify-end gap-1 text-right" : "justify-between text-left",
              density === "compact" && "min-h-7 text-sm focus-visible:outline-focus data-[placeholder]:text-fg-muted",
              pill && cn("cursor-pointer px-3 py-2 text-sm", stuck && "md:py-1"),
              className,
            )}
          >
            <span className={cn("min-w-0 truncate", plain ? "text-right" : "flex-1")}>
              {valuePrefix}
              <SelectPrimitive.Value placeholder={placeholder} />
            </span>
            <SelectPrimitive.Icon asChild>
              <ChevronDown aria-hidden="true" size={16} weight={chevronFill || pill ? "fill" : chevronBold ? "bold" : undefined} className={cn("shrink-0 text-fg-muted", density === "compact" && "size-3 text-fg-muted", pill && "size-3", chevronClassName)} />
            </SelectPrimitive.Icon>
          </SelectPrimitive.Trigger>
          <SelectPrimitive.Portal>
            <SelectPrimitive.Content
              position="popper"
              align="end"
              sideOffset={4}
              collisionPadding={8}
              className={cn("z-[300] max-h-(--radix-select-content-available-height) min-w-(--radix-select-trigger-width) overflow-hidden rounded-panel border border-line bg-surface text-sm text-fg shadow-flyout", density === "compact" && "border-line bg-surface text-fg-body")}
            >
              <SelectPrimitive.Viewport className="max-h-[inherit] overflow-y-auto p-1">
                {options.map((option) => (
                  <SelectPrimitive.Item
                    key={option.value}
                    value={toInternal(option.value)}
                    disabled={option.disabled}
                    lang={option.lang}
                    className={cn("relative flex min-h-9 cursor-pointer select-none items-center rounded-control py-1.5 pr-8 pl-2.5 text-[13.5px] outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-surface-muted", density === "compact" && "min-h-8 pl-2 data-[highlighted]:bg-accent-tint data-[state=checked]:text-accent-strong")}
                  >
                    <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                    <SelectPrimitive.ItemIndicator className="absolute right-2 inline-flex">
                      <Check size={16} />
                    </SelectPrimitive.ItemIndicator>
                  </SelectPrimitive.Item>
                ))}
              </SelectPrimitive.Viewport>
            </SelectPrimitive.Content>
          </SelectPrimitive.Portal>
        </SelectPrimitive.Root>
        {(name || required) && (
          // Radix renders no form control of its own; this one carries the name/value into FormData
          // and makes `required` block submit while nothing is chosen.
          <input
            tabIndex={-1}
            aria-hidden="true"
            name={name}
            form={form}
            required={required}
            value={current}
            onChange={() => {}}
            className="pointer-events-none absolute h-0 w-0 opacity-0"
          />
        )}
      </span>
    );
  },
);
Select.displayName = "Select";
