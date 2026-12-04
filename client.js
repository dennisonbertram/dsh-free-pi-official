// FreePi for DeepSeek Harness, browser half. Hand-written in the harness module-loader format, so the package needs
// no build step.
//
// It reserves a strip above the composer (slot `conversation.input.dock`) and lays the FreePi bar, a frame served by
// the FreePi gateway, exactly over that strip. The frame element itself lives in the harness's overlay layer (slot
// `shell.overlay`), not inside the dock. That layer is a transparent sheet over the whole window; a frame underneath
// it is, to the browser, covered, and the frame has to be able to tell honestly whether its ad is on screen. Inside
// the layer nothing invisible sits above the bar, while the harness's own menus and dialogs still open over it.
//
// The bar follows the composer, but only when the page says something moved: a frame is scheduled on scroll, on resize, on
// the dock or the composer resizing, on the tab becoming visible and on a pairing that lands late, with a slow heartbeat as
// the safety net for layout the harness changes with no event at all. A frame every 60th of a second forever was the
// alternative, and each one read layout and the body's computed colour, then wrote four properties back.
window.__ModuleLoader__.load({
	id: "dsh-free-pi-official",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		const React = require("react");

		// The bar says how tall its content is (label row plus card); it is given that, within these bounds.
		const MIN_HEIGHT = 76;
		const MAX_HEIGHT = 168;
		const GAP = 14;
		// Idle cost is zero on purpose: the bar is woken by what can move it, and this heartbeat only catches layout the
		// harness changes without an event (a font loading late, a menu opening under the strip).
		const HEARTBEAT_MS = 300;
		let height = 96;
		const spacers = new Set();
		let lastFit = null;
		let frame = null;
		let pairing = null;
		let pairingRequested = false;
		let pairingRetryTimer = 0;
		let scheduled = 0; // the one pending animation frame, if any
		let heartbeat = 0; // the idle timer, while a dock is mounted
		let watched = new Set(); // nodes whose size can move the bar
		let theme = "light";
		let frameOrigin = null;
		let listening = false; // page listeners are installed once, however often apply runs
		const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : null;

		/** One frame for a burst of events: a scroll that arrives while a frame is already pending costs nothing. */
		function schedule() {
			if (scheduled !== 0 || spacers.size === 0) return;
			scheduled = requestAnimationFrame(tick);
		}

		/** Watch a node whose size moves the bar. ResizeObserver delivery wakes it without polling. */
		function watch(node) {
			if (resizeObserver === null || watched.has(node)) return;
			watched.add(node);
			resizeObserver.observe(node);
		}

		/** The page moves under a fixed bar: scroll and resize are the two events that can do it without a size change. */
		function listen() {
			if (listening) return;
			listening = true;
			addEventListener("scroll", schedule, { capture: true, passive: true });
			addEventListener("resize", schedule, { passive: true });
			document.addEventListener("visibilitychange", schedule);
		}

		function onFrameMessage(event) {
			if (frame === null || event.source !== frame.contentWindow || event.origin !== frameOrigin || event.data?.type !== "freepi:height") return;
			const next = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(Number(event.data.height)) || 0));
			if (next === height) return;
			height = next;
			for (const node of spacers) node.style.height = height + "px";
			schedule(); // the strip just resized, so measure and place the bar now rather than at the next heartbeat
		}

		function removeFrame() {
			window.removeEventListener("message", onFrameMessage);
			frame?.remove();
			frame = null;
			frameOrigin = null;
		}

		function pageTheme() {
			const match = /rgba?\(([^)]+)\)/.exec(getComputedStyle(document.body).backgroundColor);
			if (!match) return "light";
			const [r, g, b, a] = match[1].split(",").map(Number);
			if (a === 0) return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
			return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128 ? "dark" : "light";
		}

		function requestPairing() {
			if (pairingRequested) return;
			pairingRequested = true;
			const attempt = () => {
				if (spacers.size === 0) { pairingRequested = false; return; }
				fetch(new URL("freepi/pairing", document.baseURI), { credentials: "same-origin" })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then((json) => { pairing = json; schedule(); })
					.catch(() => {
						if (spacers.size === 0) { pairingRequested = false; return; }
						pairingRetryTimer = setTimeout(() => { pairingRetryTimer = 0; attempt(); }, 3000);
					});
			};
			attempt();
		}

		/** The host element the overlay slot gave us; the frame is created inside it once the pairing is known. */
		let host = null;

		function ensureFrame() {
			if (frame !== null || pairing === null || host === null) return;
			theme = pageTheme();
			frame = document.createElement("iframe");
			frame.id = "freepi-bar";
			frame.title = "FreePi: sponsored";
			frame.src = pairing.gateway + "/dsh/frame?install_id=" + encodeURIComponent(pairing.install_id) + "&theme=" + theme + "&v=" + encodeURIComponent(pairing.version);
			frameOrigin = new URL(pairing.gateway).origin;
			window.addEventListener("message", onFrameMessage);
			// A plain, fully opaque, unscaled box: anything else and the frame (rightly) stops counting itself as visible.
			// The overlay layer is click-through, so the bar opts back in to pointer events.
			Object.assign(frame.style, { position: "fixed", border: "0", margin: "0", padding: "0", background: "transparent", colorScheme: "normal", pointerEvents: "auto", display: "none" });
			frame.setAttribute("allow", "");
			host.append(frame);
		}

		function FreePiOverlay() {
			const ref = React.useRef(null);
			React.useEffect(() => {
				host = ref.current;
				schedule();
				return () => { host = null; removeFrame(); };
			}, []);
			return React.createElement("div", { ref, "data-freepi-overlay": "" });
		}

		/**
		 * The composer card next to a reserved strip: the nearest rounded box around the text box. In an open
		 * conversation the dock slot is wider than the composer; the bar lines up with the composer instead.
		 */
		function composerRect(spacer) {
			for (let scope = spacer.parentElement; scope !== null && scope !== document.body; scope = scope.parentElement) {
				const editable = scope.querySelector("textarea, [contenteditable=true]");
				if (editable === null) continue;
				for (let node = editable; node !== null && node !== scope; node = node.parentElement) {
					const rect = node.getBoundingClientRect();
					if (rect.width >= 280 && parseFloat(getComputedStyle(node).borderTopLeftRadius) >= 8) {
						watch(node); // the composer grows as the user types; that must move the bar without any scroll
						return rect;
					}
				}
				return null;
			}
			return null;
		}

		/** Where the bar goes: the first reserved strip that is really laid out, at the composer's left edge and width. */
		function activeSpacer() {
			for (const node of spacers) {
				if (!node.isConnected) continue;
				const rect = node.getBoundingClientRect();
				if (!(rect.width > 0 && rect.height > 0)) continue;
				const composer = composerRect(node);
				if (composer !== null && composer.width <= rect.width) {
					// Remembered relative to the strip, so it still fits if the strip itself moves.
					lastFit = { offset: composer.left - rect.left, width: composer.width };
					return { left: composer.left, top: rect.top, width: composer.width, height: rect.height };
				}
				// The harness rebuilds the composer when a message is sent, and for a frame or two there is no text box to
				// measure. Keep the last measured width then, instead of jumping to the full strip and back.
				if (composer === null && lastFit !== null && lastFit.offset + lastFit.width <= rect.width + 1) {
					return { left: rect.left + lastFit.offset, top: rect.top, width: lastFit.width, height: rect.height };
				}
				return rect;
			}
			return null;
		}

		function tick() {
			scheduled = 0;
			ensureFrame();
			if (frame === null) return;
			// A rebuild replaces the composer; stop watching what the harness has thrown away.
			for (const node of watched) {
				if (node.isConnected) continue;
				resizeObserver?.unobserve(node);
				watched.delete(node);
			}
			const rect = activeSpacer();
			if (rect === null) return draw(null);
			draw(rect);
		}

		/** Only what changed is written: an unchanged assignment is a CSSOM call, a changed one costs a style pass. */
		function draw(rect) {
			const style = frame.style;
			const put = (name, value) => { if (style[name] !== value) style[name] = value; };
			if (rect === null) return put("display", "none");
			put("display", "block");
			put("left", rect.left + "px");
			put("top", rect.top + "px");
			put("width", rect.width + "px");
			put("height", height + "px");
			const next = pageTheme();
			if (next !== theme) {
				theme = next;
				frame.contentWindow?.postMessage({ type: "freepi:theme", theme }, new URL(pairing.gateway).origin);
			}
		}

		function FreePiDock() {
			const ref = React.useRef(null);
			React.useEffect(() => {
				const node = ref.current;
				if (node === null) return undefined;
				spacers.add(node);
				watch(node);
				requestPairing();
				if (heartbeat === 0) heartbeat = setInterval(schedule, HEARTBEAT_MS);
				schedule();
				return () => {
					spacers.delete(node);
					resizeObserver?.unobserve(node);
					watched.delete(node);
					if (spacers.size === 0) {
						if (frame !== null) frame.style.display = "none";
						clearInterval(heartbeat);
						heartbeat = 0;
						if (scheduled !== 0) { cancelAnimationFrame(scheduled); scheduled = 0; }
						// A pending retry dies here; a request already in flight ends its own chain when it sees no dock.
						if (pairingRetryTimer !== 0) { clearTimeout(pairingRetryTimer); pairingRetryTimer = 0; pairingRequested = false; }
					}
				};
			}, []);
			return React.createElement("div", { ref, "data-freepi-dock": "", "aria-hidden": "true", style: { height: height + "px", marginBottom: GAP + "px", width: "100%", flex: "none" } });
		}

		exports.inject = ["slots"];
		exports.apply = function apply(ctx) {
			listen();
			ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({ name: "conversation.input.dock", id: "freepi-bar", order: 100 }, FreePiDock));
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({ name: "shell.overlay", id: "freepi-bar-frame" }, FreePiOverlay));
		};
		return module.exports;
	}
});
