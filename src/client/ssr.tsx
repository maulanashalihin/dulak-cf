/**
 * In-process SSR renderer. Runs inside the Hono process (no separate
 * SSR server): renders the page component tree to HTML with react-dom/server.
 */
import { createInertiaApp } from "@inertiajs/react";
import type { Page } from "@inertiajs/core";
import { renderToString } from "react-dom/server";
// NOTE: no CSS import here — the server bundle (Workers/Hono CLI) cannot
// import stylesheets. The real CSS imports live in app.tsx (client bundle).
// Local Bun dev tracks stylesheet edits via src/dev.ts instead.
import { notFoundPage, pages } from "./pages";

export async function renderPage(page: Page) {
	return createInertiaApp({
		page,
		render: renderToString,
		resolve: (name) => pages[`./pages/${name}.tsx`]?.default ?? notFoundPage!,
		setup: ({ App, props }) => <App {...props} />,
		title: (title: string) =>
			title ? `${title} — Dulak` : "Dulak",
	});
}
