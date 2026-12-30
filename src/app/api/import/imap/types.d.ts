export type ImapImportRequest = {
	mailboxId?: string;
	host?: string;
	port?: number;
	secure?: boolean;
	username?: string;
	password?: string;
	/** Messages per batch, or the cap per folder when importAll is off. */
	limit?: number;
	importAll?: boolean;
	/** Folder path delimiter announced by the server's LIST. */
	delimiter?: string | null;
	/** Folders to read, each with the Mailflare destination it lands in. */
	sources?: { folder?: string; destination?: string }[];
};
