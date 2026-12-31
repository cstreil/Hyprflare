import type { TranslationKey } from "@/lib/i18n/types";
import type { LucideIcon } from "@/components/icons";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { Message, MessageFolder, MessageListFilter } from "@/hooks/types";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";

export type MessageFolderConfig = {
	folder: MessageFolder;
	title: string;
	/** Translation keys for built-in folders; custom folders show `title` as typed by the user. */
	titleKey?: TranslationKey;
	emptyText: string;
	emptyTextKey?: TranslationKey;
	hrefPrefix: string;
	folderId?: string;
	/** When set, the list is all mail of the conversations carrying this label, except Trash, Spam and drafts. */
	labelId?: string;
	/** On a folder page: the parent folder, for the link back up the tree. */
	parentId?: string | null;
	/** Full path of the parent folder, shown in the parent link. */
	parentPath?: string;
	/** On a folder page: the direct subfolders, listed as links when the folder is empty. */
	subfolders?: Array<{ id: string; name: string }>;
	icon: LucideIcon;
	/** Colour of the icon beside the title; labels only. */
	iconColor?: string;
	headerIcons?: LucideIcon[];
	badgeVariant?: "default" | "secondary" | "outline";
	showRowBadge?: boolean;
};

export type MessageListRowProps = {
	message: Message;
	config: MessageFolderConfig;
	selected: boolean;
	active?: boolean;
	opening?: boolean;
	compact?: boolean;
	currentAccountName?: string;
	/** `range` also applies to every row back to the last one clicked (shift-click). */
	onSelectedChange: (messageId: string, selected: boolean, range?: boolean) => void;
	onMessageAction: (messageId: string, action: RowMessageAction) => Promise<void>;
	onOpening?: (messageId: string) => void;
	onSnoozeChange?: (messageId: string, snoozed: boolean) => void;
	showCompactRowActions?: boolean;
	dragMessageIds?: string[];
	todayKey: string;
	/** The row mailbox's Promotions mode when it is on; undefined means off. */
	promotionMode?: "show" | "separate";
	/** Offer "Move to Promotions / Inbox" on this row. */
	canMovePromotions?: boolean;
	/** Another row (or this one) is selected, so every row shows its checkbox in place of the avatar. */
	selecting?: boolean;
	/** The Alle / Ungelesen / Markiert filter of the list, kept in detail hrefs. */
	filter?: MessageListFilter;
	/** Folder name or path shown on this row where mail can be in several folders (search, label, starred). */
	folderPlace?: string;
	/** Opens the move dialog for the messages the row stands for. */
	onMoveTo?: (messageIds: string[]) => void;
	/** Opens the labels dialog for the messages the row stands for. */
	onOpenLabels?: (messageIds: string[]) => void;
	/** Full access to the mailbox: move, archive, trash, snooze and delete. Defaults to true. */
	canManage?: boolean;
	/** send_on_behalf or more: labels and star. Defaults to true. */
	canLabel?: boolean;
};

export type RowMessageAction = "archive" | "trash" | "read" | "unread" | "inbox" | "delete";

export type MessageListRowActionsProps = {
	message: Message;
	/** Folder being listed; archived, spam and trash use a different primary action. */
	folder: MessageFolder;
	folderId?: string;
	onAction: (action: RowMessageAction) => Promise<void>;
	/** Tighter rail for the split-view message list. */
	compact?: boolean;
	onSnoozeChange?: (messageId: string, snoozed: boolean) => void;
	/** Where "Move to ..." would send this message; undefined hides the action (Promotions off, no full access, wrong folder). */
	promotionTarget?: "promotions" | "inbox";
	onPromotionMove?: () => void;
	/** Opens the move dialog for this row's messages. */
	onMoveTo?: (messageIds: string[]) => void;
	/** Opens the labels dialog for this row's messages. */
	onOpenLabels?: (messageIds: string[]) => void;
};

export type MessageFolderPageProps = {
	config: MessageFolderConfig;
	compact?: boolean;
	selectedMessageId?: string;
};

export type MessageSplitLayoutProps = {
	children: ReactNode;
	config: MessageFolderConfig;
};

export type EmptyMessagePaneProps = {
	folder: MessageFolder;
};

export type MessageListVisibility = {
	visible: boolean;
	singleColumn: boolean;
	backHref: string;
	backLabel: string;
};

export type BulkMessageToolbarProps = {
	selectedCount: number;
	hasUnreadSelection: boolean;
	hideSelectedCount?: boolean;
	onAction: (action: BulkMessageAction, folderId?: string) => void;
	onClearSelection: () => void;
	pending: boolean;
	/** Folder being listed; archived, spam and trash offer a way back instead of the same move. */
	folder?: MessageFolder;
	/** The messages the selection stands for; the move and label dialogs act on them. */
	selectedIds?: string[];
	/** Opens the move dialog instead of a plain folder submenu. */
	onOpenMove?: (messageIds: string[]) => void;
	/** Opens the labels dialog for the selection. */
	onOpenLabels?: (messageIds: string[]) => void;
};

export type SelectedMessage = Pick<Message, "id" | "read" | "threadMessageIds" | "inboundMessageIds">;

export type MessageListStateControl = {
	selectedMessages: SelectedMessage[];
	setSelectedMessages: Dispatch<SetStateAction<SelectedMessage[]>>;
	offset: number;
	setOffset: Dispatch<SetStateAction<number>>;
	unreadOnly: boolean;
	setUnreadOnly: Dispatch<SetStateAction<boolean>>;
};

export type BulkMessageActionBarProps = {
	folder?: MessageFolder;
	selectedMessages: SelectedMessage[];
	onClearSelection: () => void;
};

export type EmailPageTitleInput = {
	location: string;
	total: number;
	unread: number;
	emailAddress: string | null;
	/** Set for the Inbox, which shows only the unread count. */
	inbox?: boolean;
};
