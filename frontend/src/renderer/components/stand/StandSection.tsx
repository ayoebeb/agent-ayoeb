import { useState, type ReactNode } from "react";
import { ChevronRight } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { Pressable } from "../ui/pressable";

/** One section of the Stand: a header that folds it, its count and its items. */
export function StandSection({ children, count, defaultOpen = true, hint, id, label }: {
	children: ReactNode;
	count: number;
	defaultOpen?: boolean;
	/** Said after the count, such as the next date. */
	hint?: string;
	/** Names the section in storage and in tests. */
	id: string;
	label: string;
}) {
	const [open, setOpen] = useSectionOpen(id, defaultOpen);
	return (
		<div data-testid={`stand-section-${id}`}>
			<h3>
				<Pressable
					aria-expanded={open}
					className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-1.5 text-left text-caption font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
					onClick={() => setOpen(!open)}
				>
					<ChevronRight aria-hidden="true" className={cn("size-icon-2xs shrink-0 transition-transform duration-(--duration-fast)", open && "rotate-90")} />
					<span className="min-w-0 truncate">{label}</span>
					<span className="tabular-nums text-passive">{count}</span>
					{hint ? <span className="min-w-0 truncate font-normal text-passive">{hint}</span> : null}
				</Pressable>
			</h3>
			{open ? <div className="flex flex-col gap-1.5 pb-1">{children}</div> : null}
		</div>
	);
}

/** A viewing preference, so it is only remembered in this window's storage. */
function useSectionOpen(id: string, defaultOpen: boolean): [boolean, (open: boolean) => void] {
	const key = `ao.stand.section.${id}`;
	const [open, setOpen] = useState(() => {
		try {
			const stored = window.localStorage.getItem(key);
			return stored === null ? defaultOpen : stored === "true";
		} catch {
			return defaultOpen;
		}
	});
	const set = (next: boolean) => {
		setOpen(next);
		try {
			window.localStorage.setItem(key, String(next));
		} catch {
			// The choice then lasts as long as this view does.
		}
	};
	return [open, set];
}
