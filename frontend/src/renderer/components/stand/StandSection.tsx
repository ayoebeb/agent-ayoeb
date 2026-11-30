import type { ReactNode } from "react";

/** One of the two groups of the Stand: its name, its count and its items. */
export function StandSection({ children, count, label, testId }: {
	children: ReactNode;
	count: number;
	label: string;
	testId: string;
}) {
	return (
		<div className="pt-1.5" data-testid={testId}>
			<h3 className="flex items-center gap-1.5 px-3 py-1 text-caption font-medium text-muted-foreground">
				<span className="min-w-0 truncate">{label}</span>
				<span className="tabular-nums text-passive">{count}</span>
			</h3>
			{children}
		</div>
	);
}
