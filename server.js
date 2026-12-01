// Minimal HTTP server for hosting Ultraviolet (e.g. on Heroku).
// Uses only Node.js built-ins so it runs without extra dependencies.
//
// Every response carries COOP/COEP headers so the page is cross-origin
// isolated (window.crossOriginIsolated === true, SharedArrayBuffer enabled).

import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const PORT = Number(process.env.PORT) || 8080;
const HOST = "0.0.0.0";
// WebSocket path the browser-side epoxy transport connects to.
const WISP_PATH = "/wisp/";

// Wisp defaults already block private and loopback IPs, so the proxy can't
// be used to reach the dyno's internal network.
logging.set_level(logging.WARN);

export const ISOLATION_HEADERS = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "credentialless",
};

// URL prefix -> directory on disk. Checked in order; first existing file wins.
const bareMuxDist = dirname(require.resolve("@mercuryworkshop/bare-mux"));
const epoxyDist = join(
	__dirname,
	"node_modules",
	"@mercuryworkshop",
	"epoxy-transport",
	"dist"
);
const mounts = [
	{ prefix: "/baremux/", dir: bareMuxDist },
	{ prefix: "/epoxy/", dir: epoxyDist },
	{ prefix: "/", dir: join(__dirname, "public") },
	// Ultraviolet build output (uv.bundle.js, uv.sw.js, sw.js, ...), served at
	// the root to match the default paths in uv.config.js.
	{ prefix: "/", dir: join(__dirname, "dist") },
];

const mimeTypes = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".wasm": "application/wasm",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

function applyIsolationHeaders(res) {
	for (const [name, value] of Object.entries(ISOLATION_HEADERS)) {
		res.setHeader(name, value);
	}
}

async function resolveFile(pathname) {
	for (const { prefix, dir } of mounts) {
		if (!pathname.startsWith(prefix)) continue;
		let rel = pathname.slice(prefix.length);
		if (rel === "" || rel.endsWith("/")) rel += "index.html";
		const filePath = normalize(join(dir, rel));
		// Block path traversal outside the mount.
		if (filePath !== dir && !filePath.startsWith(dir + sep)) continue;
		try {
			const info = await stat(filePath);
			if (info.isFile()) return { filePath, size: info.size };
		} catch {
			// not found in this mount, try the next one
		}
	}
	return null;
}

function sendText(res, status, body) {
	res.statusCode = status;
	res.setHeader("Content-Type", "text/plain; charset=utf-8");
	res.end(body);
}

const server = createServer(async (req, res) => {
	// Set first so every response (static, 404, 405, 500) is isolated.
	applyIsolationHeaders(res);

	try {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.setHeader("Allow", "GET, HEAD");
			return sendText(res, 405, "Method Not Allowed");
		}

		let pathname;
		try {
			pathname = decodeURIComponent(
				new URL(req.url, "http://localhost").pathname
			);
		} catch {
			return sendText(res, 400, "Bad Request");
		}
		if (pathname.includes("\0")) return sendText(res, 400, "Bad Request");

		const file = await resolveFile(pathname);
		if (!file) return sendText(res, 404, "Not Found");

		const type =
			mimeTypes[extname(file.filePath).toLowerCase()] ||
			"application/octet-stream";
		res.statusCode = 200;
		res.setHeader("Content-Type", type);
		res.setHeader("Content-Length", file.size);
		// Service worker scripts and HTML must revalidate so updates roll out.
		if (/\.(html|js|mjs)$/.test(file.filePath)) {
			res.setHeader("Cache-Control", "no-cache");
		}

		if (req.method === "HEAD") return res.end();

		const stream = createReadStream(file.filePath);
		stream.on("error", (err) => {
			console.error(err);
			res.destroy(err);
		});
		stream.pipe(res);
	} catch (err) {
		console.error(err);
		if (!res.headersSent) sendText(res, 500, "Internal Server Error");
		else res.destroy(err);
	}
});

// Wisp (WebSocket) endpoint used by the epoxy bare-mux transport. Any other
// upgrade request is rejected.
server.on("upgrade", (req, socket, head) => {
	let pathname;
	try {
		pathname = new URL(req.url, "http://localhost").pathname;
	} catch {
		pathname = "";
	}
	if (pathname === WISP_PATH) {
		wisp.routeRequest(req, socket, head);
	} else {
		socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
	}
});

server.listen(PORT, HOST, () => {
	console.log(`Ultraviolet server listening on http://${HOST}:${PORT}`);
});

// Heroku sends SIGTERM on dyno restarts/shutdowns.
function shutdown(signal) {
	console.log(`${signal} received, closing server`);
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
