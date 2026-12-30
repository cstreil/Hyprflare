export type MessageNavigationEntry = {
	id: string;
	unread: boolean;
};

export type MessageNavigationResponse = {
	messages: MessageNavigationEntry[];
	hasNewer?: boolean;
	hasOlder?: boolean;
	/** Number of entries in the whole list, even when `messages` is only a window around `around`. */
	total?: number;
	/** 1-based position of the `around` message in the whole list. */
	position?: number;
};
