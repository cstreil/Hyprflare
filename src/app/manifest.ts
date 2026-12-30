import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
	return {
		name: "Hyprflare",
		short_name: "Hyprflare",
		description: "Email, anywhere.",
		id: "/",
		scope: "/",
		start_url: "/",
		display: "standalone",
		background_color: "#ffffff",
		theme_color: "#f4f5f7",
		icons: [
			{ src: "/icon-192.png", sizes: "192x192", type: "image/png" },
			{ src: "/icon-512.png", sizes: "512x512", type: "image/png" },
			{ src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
		],
	};
}
