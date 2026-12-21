import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, ChevronDown, Copy, Ellipsis, ExternalLink, FolderOpen, MoreVertical, Pencil, Pin, PinOff, Share, SquareTerminal, Trash2 } from "@/components/app-icons";
import type { OpenArtifactsTargetId } from "../../shared/editor-handoff";
import { isBrowserArtifactPath } from "../../shared/editor-handoff";
import { useOpenArtifactInBrowser, useOpenSessionArtifacts } from "../hooks/useEditorHandoff";
import { deleteSessionArtifactFile, sessionArtifactFileQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { artifactKey } from "../lib/artifacts";
import { fileMediaKind } from "../lib/file-media";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import type { SessionArtifact, WorkspaceSession } from "../types/workspace";
import { ConfirmDialog } from "./ConfirmDialog";
import { Button } from "./ui/button";
import { ShareArtifactMenuPopover, VIDEO_FILE, useShareAvailable } from "./ShareArtifactPopover";
import type { CloudShareFile } from "../../shared/cloud-share";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const ERROR_CLEAR_MS = 5_000;

export function fileManagerName(): string {
	return isMacPlatform() ? "Finder" : isWindowsPlatform() ? "File Explorer" : "File Manager";
}

export function terminalName(): string {
	return isWindowsPlatform() ? "Command Prompt" : "Terminal";
}

/**
 * The open artifact's name, as a menu: show it in the file manager or a
 * terminal (local sessions only), copy its contents, or delete it.
 */
export function ArtifactActionsMenu({
	artifact,
	hostId,
	session,
	iconOnly = false,
	verticalDots = false,
	share,
	variant = "default",
	onEdit,
	pinInMenu = false,
	pinned = false,
	onTogglePin,
	onOpenInSession,
	onDeleted,
	errorClassName,
	className,
	children,
}: {
	artifact: Pick<SessionArtifact, "name" | "path" | "rawUrl" | "updatedAt">;
	hostId?: string;
	session: Pick<WorkspaceSession, "id">;
	iconOnly?: boolean;
	/** Draws the icon-only trigger as a vertical ellipsis. */
	verticalDots?: boolean;
	/** Adds a Share item to an icon-only menu; it opens the share panel under the trigger. */
	share?: Omit<CloudShareFile, "baseUrl" | "shareId">;
	variant?: "default" | "sidebar";
	onEdit?: () => void;
	pinInMenu?: boolean;
	pinned?: boolean;
	onTogglePin?: () => void;
	onOpenInSession?: () => void;
	onDeleted?: () => void;
	errorClassName?: string;
	className?: string;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const open = useOpenSessionArtifacts();
	const browser = useOpenArtifactInBrowser();
	const [copyError, setCopyError] = useState("");
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [shareOpen, setShareOpen] = useState(false);
	const sharing = useRef(false);
	const shareAvailable = useShareAvailable();
	const canShare = Boolean(share) && iconOnly && shareAvailable && !VIDEO_FILE.test(artifact.path);
	const actionClassName = cn(className, (menuOpen || shareOpen) && "opacity-100 [@media(hover:hover)]:opacity-100");
	// The artifact directory is on this machine only for a local session.
	const local = !hostId;
	const sidebar = variant === "sidebar";
	// The deleted file leaves the session's artifact list on the next read.
	const remove = useMutation({
		mutationFn: () => deleteSessionArtifactFile({ path: artifact.path, sessionId: session.id, hostId }),
		onSuccess: async () => {
			setConfirmingDelete(false);
			if (!hostId) useArtifactsViewStore.getState().unpinArtifact(artifactKey({ sessionId: session.id, path: artifact.path }));
			onDeleted?.();
			await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
		},
	});
	const markdown = /\.(md|markdown)$/i.test(artifact.path);
	const confirmDelete = () => {
		remove.reset();
		setConfirmingDelete(true);
	};
	const reveal = (targetId: OpenArtifactsTargetId) => {
		browser.reset();
		setCopyError("");
		open.mutate({ sessionId: session.id, targetId, path: artifact.path });
	};
	// The main process resolves the path inside the session's artifact
	// directory.
	const openInBrowser = () => {
		open.reset();
		setCopyError("");
		browser.mutate({ sessionId: session.id, path: artifact.path });
	};
	const browserOpening = browser.isPending;
	const browserReadable = isBrowserArtifactPath(artifact.path);
	const copy = async () => {
		open.reset();
		setCopyError("");
		try {
			const detail = await queryClient.fetchQuery(sessionArtifactFileQueryOptions(session.id, artifact.path, artifact.rawUrl, t("files.error.loadArtifact")));
			await aoBridge.clipboard.writeText(detail.content);
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};
	const copyable = !fileMediaKind(artifact.path);

	const error = open.error?.message || browser.error?.message || copyError;
	const resetOpen = open.reset;
	const resetBrowser = browser.reset;
	useEffect(() => {
		if (!error) return;
		const timer = setTimeout(() => {
			resetOpen();
			resetBrowser();
			setCopyError("");
		}, ERROR_CLEAR_MS);
		return () => clearTimeout(timer);
	}, [error, resetBrowser, resetOpen]);
	const menuTrigger = (
		<DropdownMenuTrigger asChild>
			<Button
				aria-label={iconOnly ? `${t("files.moreFileActions")}: ${artifact.name}` : undefined}
				className={cn(!iconOnly && "min-w-0 gap-1 px-1.5", actionClassName)}
				size={iconOnly ? "icon-sm" : "sm"}
				title={iconOnly ? undefined : artifact.path}
				type="button"
				variant={iconOnly ? "quiet" : "ghost"}
			>
				{iconOnly ? (verticalDots ? <MoreVertical aria-hidden="true" className="size-icon-sm" /> : <Ellipsis aria-hidden="true" className="size-icon-sm" />) : (
					<>
						<span className="truncate">{artifact.name}</span>
						<ChevronDown aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
					</>
				)}
			</Button>
		</DropdownMenuTrigger>
	);
	return (
		<>
			{sidebar ? (
				<>
					{onEdit && !fileMediaKind(artifact.path) ? (
						<Button aria-label={`${t("files.editFile")}: ${artifact.name}`} className={actionClassName} onClick={onEdit} size="icon-sm" type="button" variant="quiet">
							<Pencil aria-hidden="true" className="size-icon-sm" />
						</Button>
					) : null}
					<Button aria-label={`${t("artifacts.delete")}: ${artifact.name}`} className={actionClassName} onClick={confirmDelete} size="icon-sm" type="button" variant="destructive-ghost">
						<Trash2 aria-hidden="true" className="size-icon-sm" />
					</Button>
				</>
			) : null}
			{onTogglePin && !pinInMenu ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={`${t(pinned ? "artifacts.unpin" : "artifacts.pin")}: ${artifact.name}`}
							aria-pressed={pinned}
							className={actionClassName}
							onClick={onTogglePin}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							{pinned ? <PinOff aria-hidden="true" className="size-icon-sm" /> : <Pin aria-hidden="true" className="size-icon-sm" />}
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t(pinned ? "artifacts.unpin" : "artifacts.pin")}</TooltipContent>
				</Tooltip>
			) : null}
			{onOpenInSession ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={`${t("artifacts.openInSession")}: ${artifact.name}`}
							className={actionClassName}
							onClick={onOpenInSession}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							<ArrowUpRight aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("artifacts.openInSession")}</TooltipContent>
				</Tooltip>
			) : null}
			{!sidebar || local ? <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
				{iconOnly ? (
					canShare && share ? (
						<ShareArtifactMenuPopover file={share} name={artifact.name} onOpenChange={setShareOpen} open={shareOpen}>
							<span className="inline-flex">{menuTrigger}</span>
						</ShareArtifactMenuPopover>
					) : <span className="inline-flex">{menuTrigger}</span>
				) : menuTrigger}
				<DropdownMenuContent
					align={iconOnly ? "end" : "start"}
					className="min-w-44"
					data-browser-native-overlay="true"
					// Focus goes to the share panel, not back to the trigger, which would close it.
					onCloseAutoFocus={(event) => {
						if (!sharing.current) return;
						sharing.current = false;
						event.preventDefault();
					}}
				>
					{/* The caller's rows come first and end with their own separator, if any render. */}
					{children}
					{onTogglePin || onOpenInSession || canShare ? (
						<>
							{canShare ? (
								<DropdownMenuItem onSelect={() => { sharing.current = true; setShareOpen(true); }}>
									<Share aria-hidden="true" />
									{t("artifacts.share.menu")}
								</DropdownMenuItem>
							) : null}
							{onTogglePin ? (
								<DropdownMenuItem onSelect={onTogglePin}>
									{pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
									{t(pinned ? "artifacts.unpin" : "artifacts.pin")}
								</DropdownMenuItem>
							) : null}
							{onOpenInSession ? (
								<DropdownMenuItem onSelect={onOpenInSession}>
									<ArrowUpRight aria-hidden="true" />
									{t("artifacts.openInSession")}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuSeparator />
						</>
					) : null}
					{local ? (
						<>
							<DropdownMenuItem onSelect={() => reveal("file-manager")}>
								<FolderOpen aria-hidden="true" />
								{t("artifacts.showIn", { name: fileManagerName() })}
							</DropdownMenuItem>
							{!sidebar ? (
								<>
									<DropdownMenuItem onSelect={() => reveal("terminal")}>
										<SquareTerminal aria-hidden="true" />
										{t("artifacts.showIn", { name: terminalName() })}
									</DropdownMenuItem>
									{browserReadable ? (
										<DropdownMenuItem disabled={browserOpening} onSelect={openInBrowser}>
											<ExternalLink aria-hidden="true" />
											{t("artifacts.openInBrowser")}
										</DropdownMenuItem>
									) : null}
									{copyable ? <DropdownMenuSeparator /> : null}
								</>
							) : null}
						</>
					) : null}
					{!sidebar && copyable ? (
						<DropdownMenuItem onSelect={() => void copy()}>
							<Copy aria-hidden="true" />
							{t(markdown ? "artifacts.copyMarkdown" : "artifacts.copyContents")}
						</DropdownMenuItem>
					) : null}
					{!sidebar ? (
						<>
							{local || copyable ? <DropdownMenuSeparator /> : null}
							<DropdownMenuItem
								className="text-destructive focus:text-destructive [&_svg]:text-destructive focus:[&_svg]:text-destructive"
								onSelect={confirmDelete}
							>
								<Trash2 aria-hidden="true" />
								{t("artifacts.delete")}
							</DropdownMenuItem>
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu> : null}
			<ConfirmDialog
				busy={remove.isPending}
				confirmLabel={t("artifacts.delete")}
				description={t("artifacts.deleteDescription", { name: artifact.name })}
				destructive
				error={remove.error?.message ?? null}
				onConfirm={() => remove.mutate()}
				onOpenChange={setConfirmingDelete}
				open={confirmingDelete}
				title={t("artifacts.deleteTitle")}
			/>
			{error ? (
				<span className={cn(
					"text-caption text-destructive",
					iconOnly
						? "absolute bottom-full right-0 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-md bg-popover p-2 shadow-md"
						: "min-w-0 truncate",
					errorClassName,
				)} role="alert" title={error}>
					{error}
				</span>
			) : null}
		</>
	);
}

