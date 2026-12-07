/**
 * Wiring for the editor page: toolbar, sketch library, compile, output panel.
 *
 * Everything that has real logic in it lives in a neighbouring module; this
 * file is the boring part that connects them to the buttons in index.html.
 */

import "./style.css";

import {
	hexProgramBytes,
	newCompileToken,
	requestBoards,
	requestCompile,
	requestQueueLength,
} from "./compile.ts";
import { decodeImage, uploadEsp32 } from "./flash/esp32.ts";
import { createEditor, type Editor } from "./editor.ts";
import { hintFor } from "./error-hints.ts";
import { initThemeButton } from "./theme.ts";
import { errorLines, firstErrorSummary, parseCompileErrors, type CompileError } from "./errors.ts";
import { formatEdit, requestFormat } from "./format.ts";
import { HexParseError, parseIntelHex } from "./flash/intel-hex.ts";
import { findIncludeLine, insertInclude, LIBRARIES } from "./libraries.ts";
import { REFERENCE, type ReferenceEntry } from "./reference.ts";
import { addLibrary, LibraryProblem, libraryBytes, parseStoredLibraries, readLibrary, type UserLibrary } from "./user-libraries.ts";
import { initMenus } from "./menus.ts";
import {
	findGrantedBoardPort,
	isWebSerialAvailable,
	NO_WEB_SERIAL_MESSAGE,
	openTransport,
	requestPort,
	type BoardKind,
	type OpenPort,
	type SerialPortLike,
} from "./flash/serial.ts";
import { FlashError, PAGE_SIZE, uploadImage } from "./flash/stk500v1.ts";
import { clearPhrase, loadPhrase, savePhrase } from "./phrase.ts";
import { parsePlotLine, PlotData } from "./plotter.ts";
import { createPlotView } from "./plotter-view.ts";
import {
	BAUD_RATES,
	DEFAULT_BAUD_RATE,
	LINE_ENDING_LABELS,
	SerialMonitor,
	type LineEnding,
} from "./monitor.ts";
import { createPanelResize, MONITOR_LOG_MIN_REM, OUTPUT_MIN_REM } from "./resize.ts";
import { appState, clearCompiledHex, hasFreshHex, setCompiledBin, setCompiledHex, type Status } from "./state.ts";
import {
	BLANK_SKETCH,
	cleanName,
	clearPanelHeight,
	DEFAULT_SKETCH_NAME,
	isStorageBroken,
	loadAutocompleteEnabled,
	loadCurrentName,
	loadMonitorBaud,
	loadMonitorOpen,
	loadMonitorView,
	loadPanelHeight,
	loadSketches,
	loadUserLibrariesRaw,
	saveAutocompleteEnabled,
	saveCurrentName,
	saveMonitorBaud,
	saveMonitorOpen,
	saveMonitorView,
	savePanelHeight,
	saveSketches,
	saveUserLibrariesRaw,
	starterLibrary,
	uniqueName,
	type MonitorView,
	type Sketch,
} from "./storage.ts";

/** Usable flash on an Uno: 32 KB minus the bootloader. */
const UNO_FLASH_BYTES = 32256;
/** Autosave delay. Long enough not to write on every keystroke. */
const SAVE_DELAY_MS = 400;
/** How long a passing remark stays up: long enough to read its sentence. */
const NOTICE_MS = 5000;
/** The Library dropdown's own first entry: a label, never a choice. */
const LIBRARY_PLACEHOLDER = "Library…";
/** What the output panel says when it has nothing to report. */
const IDLE_OUTPUT = "Click Compile to check your sketch.";

function el<T extends HTMLElement>(id: string): T {
	const found = document.getElementById(id);
	if (!found) throw new Error(`Missing element #${id}`);
	return found as T;
}

const editorHost = el<HTMLElement>("editor");
const outputPanel = el<HTMLElement>("output");
const outputResizeHandle = el<HTMLElement>("output-resize");
const sketchSelect = el<HTMLSelectElement>("sketch-select");
const importInput = el<HTMLInputElement>("import-input");
const librarySelect = el<HTMLSelectElement>("library-select");
const autocompleteToggle = el<HTMLInputElement>("autocomplete-toggle");
const compileButton = el<HTMLButtonElement>("compile");
const formatButton = el<HTMLButtonElement>("format");
const findButton = el<HTMLButtonElement>("find");
const uploadButton = el<HTMLButtonElement>("upload");
const statusPill = el<HTMLSpanElement>("status");
const errorList = el<HTMLDivElement>("error-list");
const outputText = el<HTMLPreElement>("output-text");
const uploadProgress = el<HTMLDivElement>("upload-progress");
const uploadBar = el<HTMLProgressElement>("upload-bar");
const uploadCount = el<HTMLSpanElement>("upload-count");
const serialHelp = el<HTMLAnchorElement>("serial-help");
const phraseForm = el<HTMLFormElement>("phrase-form");
const phraseInput = el<HTMLInputElement>("phrase-input");
const phraseSet = el<HTMLDivElement>("phrase-set");
const phraseChange = el<HTMLButtonElement>("phrase-change");

// ------------------------------------------------------------- sketch library

let sketches: Sketch[] = loadSketches();
if (sketches.length === 0) sketches = starterLibrary();

let currentName = pickCurrentName();
let saveTimer: number | undefined;
let compiling = false;
let formatting = false;

function pickCurrentName(): string {
	const remembered = loadCurrentName();
	if (remembered && sketches.some((s) => s.name === remembered)) return remembered;
	return sketches[0]?.name ?? DEFAULT_SKETCH_NAME;
}

function currentSketch(): Sketch {
	const found = sketches.find((s) => s.name === currentName);
	if (found) return found;
	// Should not happen, but never leave the editor without a sketch to write to.
	const replacement: Sketch = { name: currentName, code: BLANK_SKETCH };
	sketches.push(replacement);
	return replacement;
}

function persist(): void {
	saveSketches(sketches);
	saveCurrentName(currentName);
	appState.sketchName = currentName;
}

/** Autosave, coalesced so a fast typist does not write localStorage per key. */
function persistSoon(): void {
	window.clearTimeout(saveTimer);
	saveTimer = window.setTimeout(persist, SAVE_DELAY_MS);
}

function renderSketchList(): void {
	sketchSelect.replaceChildren(
		...sketches.map((s) => new Option(s.name, s.name, false, s.name === currentName)),
	);
}

/** Open a sketch in the editor. The caller has already put it in `sketches`. */
function openSketch(nameToOpen: string): void {
	currentName = nameToOpen;
	renderSketchList();
	persist();
	clearCompiledHex();
	editor.setCode(currentSketch().code);
	refreshRunButtons();
	setStatus("idle", "Ready");
	showOutput(IDLE_OUTPUT, "plain");
	editor.focus();
}

/** Add a sketch under a name nobody is using yet, and open it. */
function addSketch(baseName: string, code: string): void {
	const created: Sketch = { name: uniqueName(baseName, sketches), code };
	sketches.push(created);
	openSketch(created.name);
}

// -------------------------------------------------------------------- status

function setStatus(state: Status, text: string): void {
	appState.status = state;
	statusPill.dataset.state = state;
	statusPill.textContent = text;
}

type Tone = "plain" | "success" | "error";

function showOutput(text: string, tone: Tone): void {
	outputText.textContent = text;
	outputText.dataset.tone = tone;
}

let noticeTimer: number | undefined;

/** What the pill and the panel said before a notice covered them. */
interface Underneath {
	state: Status;
	pill: string;
	text: string;
	tone: Tone;
	code: string;
}

/** The notice on screen now, and what to put back when it goes. */
let notice: { pill: string; back: Underneath | null } | null = null;

/** The pill and the panel as they are now. Under a notice, what it covered. */
function whatIsShowing(): Underneath | null {
	if (notice !== null && statusPill.textContent === notice.pill) return notice.back;
	return {
		state: appState.status,
		pill: statusPill.textContent ?? "",
		text: outputText.textContent ?? "",
		tone: (outputText.dataset.tone as Tone | undefined) ?? "plain",
		code: editor.getCode(),
	};
}

/**
 * Say something small that takes itself back down again — nothing has gone
 * wrong and nothing is running, so neither the red pill nor a permanent line in
 * the output panel would be honest. The guard is what keeps a compile started
 * in the meantime from being wiped: the panel is only reset if the notice is
 * still the last thing that wrote to it.
 *
 * When it goes, what it covered comes back if the sketch is unchanged, so
 * "Already tidy" after a failed compile leaves "Errors" and the compiler's
 * text next to the red rows, not "Ready". `back` is what to put back: by
 * default whatever is showing now (Auto indent passes what showed before its
 * "Tidying…"), null for nothing (the board changed, so the old result is
 * stale). If the sketch changed in the meantime it goes to idle.
 */
function showNotice(pillText: string, detail: string, back: Underneath | null = whatIsShowing()): void {
	window.clearTimeout(noticeTimer);
	notice = { pill: pillText, back };
	setStatus("idle", pillText);
	showOutput(detail, "plain");
	noticeTimer = window.setTimeout(() => {
		const shown = notice;
		notice = null;
		if (statusPill.textContent !== pillText) return;
		const back = shown?.back;
		if (back && back.code === editor.getCode() && back.state !== "compiling" && back.state !== "uploading") {
			setStatus(back.state, back.pill);
			showOutput(back.text, back.tone);
			return;
		}
		setStatus("idle", "Ready");
		showOutput(IDLE_OUTPUT, "plain");
	}, NOTICE_MS);
}

function showErrorRows(errors: CompileError[]): void {
	errorList.replaceChildren(
		...errors.map((error) => {
			// A div acting as a button, not a <button>: Chrome will not let a drag
			// select text inside a real button, and students copy these lines to
			// paste into a search or show the teacher (reported 2026-12-03: "red
			// text can't be highlighted, you have to select above it").
			const row = document.createElement("div");
			row.setAttribute("role", "button");
			row.tabIndex = 0;
			row.className = "error-row";
			row.dataset.severity = error.severity;

			const where = document.createElement("span");
			where.className = "where";
			where.textContent =
				error.column > 0 ? `Line ${error.line}:${error.column}` : `Line ${error.line}`;

			// The compiler's own words on the first line, so nothing is hidden.
			const said = document.createElement("span");
			said.className = "error-said";
			said.append(where, document.createTextNode(`${error.severity}: ${error.message}`));
			row.append(said);

			// Then the translation, when there is one we trust. It is part of the
			// row rather than a thing of its own, so clicking anywhere still jumps
			// to the line; the styling is what keeps it from reading as a button.
			const hint = hintFor(error.message);
			if (hint !== null) {
				const hintLine = document.createElement("span");
				hintLine.className = "error-hint";
				hintLine.textContent = `💡 ${hint}`;
				row.append(hintLine);
			}

			const jump = (): void => {
				editor.goToLine(error.line, error.column);
				editor.focus();
			};
			row.addEventListener("click", () => {
				// The end of a drag to highlight text is also a click. Jumping
				// then would move focus into the editor and wipe the highlight.
				const picked = window.getSelection();
				if (picked !== null && !picked.isCollapsed && row.contains(picked.anchorNode)) return;
				jump();
			});
			// What a real button gives for free: Enter and Space press it.
			row.addEventListener("keydown", (event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				jump();
			});
			return row;
		}),
	);
}

function clearErrorRows(): void {
	errorList.replaceChildren();
}

// ----------------------------------------------------- the three work buttons

/**
 * Compile, Auto indent and Upload, decided in one place.
 *
 * Any one of the three running switches all three off: they share the class
 * phrase, the editor's text, and — in Upload's case — the board itself, so two
 * at once has no sensible meaning. Upload then has one condition of its own on
 * top: it is only ever legal when the hex on hand was built from the text
 * currently on screen.
 *
 * `uploading`, `compiling` and `formatting` are declared further down; this is
 * a function declaration, so it is hoisted and every caller runs after them.
 */
function refreshRunButtons(): void {
	const busy = compiling || formatting || uploading;
	compileButton.disabled = busy;
	formatButton.disabled = busy;

	const ready = !busy && hasFreshHex(editor.getCode());
	uploadButton.disabled = !ready;
	uploadButton.title = ready
		? "Send this sketch to the Uno over USB."
		: "Compile first. The board can only be sent a sketch that has just compiled.";
}

// --------------------------------------------------------------- class phrase

/**
 * The phrase row has three looks: nothing at all until a phrase is first asked
 * for, the field while one is wanted, and one small line once this tab has one.
 * Only the middle look is tall, and it is only up while a student is typing.
 */
function renderPhraseRow(asking: boolean): void {
	phraseForm.hidden = !asking;
	phraseSet.hidden = asking || loadPhrase() === "";
	// Never leave a turned-down phrase sitting in the box, opening or closing.
	phraseInput.value = "";
}

/** Which button is waiting on the phrase, so Save runs that one and not the other. */
let phraseWantedFor: "compile" | "format" = "compile";

/**
 * Ask for today's phrase, in the page rather than in a browser dialog.
 *
 * The message is whatever the Worker said, word for word: "No class phrase is
 * active" and "Wrong class phrase" send a student to two different places, and
 * paraphrasing them here would lose that.
 */
function askForPhrase(message: string, wantedFor: "compile" | "format"): void {
	phraseWantedFor = wantedFor;
	renderPhraseRow(true);
	setStatus("error", "Phrase needed");
	showOutput(message, "error");
	phraseInput.focus();
}

function hidePhraseForm(): void {
	renderPhraseRow(false);
}

/**
 * Today's phrase, or "" after having put the field up and said why.
 *
 * Both Compile and Auto indent need it before they send anything, so a class
 * with no phrase set never wakes the container at all. Pressing either one with
 * the field already open and filled in means the same thing as pressing Save,
 * and must not throw away what was typed.
 */
function phraseOrAsk(wantedFor: "compile" | "format", askMessage: string): string {
	let phrase = loadPhrase();
	if (phrase === "" && !phraseForm.hidden && phraseInput.value.trim() !== "") {
		phrase = phraseInput.value.trim();
		savePhrase(phrase);
		hidePhraseForm();
	}
	if (phrase === "") askForPhrase(askMessage, wantedFor);
	return phrase;
}

phraseForm.addEventListener("submit", (event) => {
	event.preventDefault();
	const typed = phraseInput.value.trim();
	if (typed === "") return;
	// The Worker does the real normalizing; this only has to carry the text.
	savePhrase(typed);
	hidePhraseForm();
	// Carry on with whatever was interrupted, so a student who pressed Auto
	// indent is not handed a compile they never asked for.
	void (phraseWantedFor === "format" ? formatSketch() : compileSketch());
});

// Nothing is wrong when this one is clicked — the student simply wants to type
// a different phrase — so it opens the field without the error status.
phraseChange.addEventListener("click", () => {
	renderPhraseRow(true);
	phraseInput.focus();
});

// ------------------------------------------------------------------- compiling

/**
 * How long the compile took, as a sentence fragment: "4.2 seconds".
 *
 * Measured in the page, from the click to the answer, which is deliberately the
 * whole wait and not just avr-gcc: waking a sleeping compiler and queueing
 * behind another student are part of what the student sat through, and a number
 * that left them out would disagree with the clock on the wall. One decimal up
 * to ten seconds, whole seconds after that — nobody needs a tenth of a minute.
 */
/** How often the page asks where it is in the line. */
const QUEUE_POLL_MS = 3000;
/**
 * How long to wait before asking at all. A compile that is not queued answers
 * in a couple of seconds, and telling a student about a queue they are at the
 * front of is noise.
 */
const QUEUE_FIRST_POLL_MS = 2500;

/**
 * What the output window says while a compile is on the server.
 *
 * `inLine` is how many sketches are in the line, this one included, so it only
 * has something to say from two upwards. It is the length of the line and not a
 * place in it, because the order the Worker sees is not the order avr-gcc sees
 * and a personal position would sometimes be a lie — see src/queue.ts.
 *
 * Nothing is claimed about a queue until the server has said there is one. A
 * poll that fails, a Durable Object that has forgotten the line, an older
 * deployment without the endpoint — all of them land on the plain sentence,
 * which is exactly what the page used to say on its own.
 */
function waitingMessage(inLine: number | null): string {
	if (inLine === null || inLine < 2) {
		return "Compiling on the server. The first compile after a quiet spell can take half a minute.";
	}
	return `Waiting for the compiler. ${inLine} sketches are in the line, including yours.`;
}

/**
 * Ask where we are in the line, every few seconds, until the compile answers.
 *
 * Returns the function that stops it, which the caller MUST call — in a
 * `finally`, so that a thrown compile cannot leave the page polling forever.
 * After it is called, a poll already in flight is ignored rather than raced
 * against the result being rendered.
 */
function pollQueueWhileWaiting(token: string, show: (inLine: number | null) => void): () => void {
	let stopped = false;
	let timer = 0;

	const ask = async (): Promise<void> => {
		const inLine = await requestQueueLength(token);
		if (stopped) return;
		show(inLine);
		timer = window.setTimeout(() => void ask(), QUEUE_POLL_MS);
	};

	timer = window.setTimeout(() => void ask(), QUEUE_FIRST_POLL_MS);

	return () => {
		stopped = true;
		window.clearTimeout(timer);
	};
}

function elapsedSince(startedAt: number): string {
	const seconds = (performance.now() - startedAt) / 1000;
	const shown = seconds < 10 ? seconds.toFixed(1) : String(Math.round(seconds));
	return `${shown} second${shown === "1.0" ? "" : "s"}`;
}

async function compileSketch(): Promise<void> {
	if (compiling || formatting || uploading) return;

	const phrase = phraseOrAsk(
		"compile",
		"Type today's class phrase to compile. Your teacher has it on the board.",
	);
	if (phrase === "") return;

	compiling = true;

	const code = editor.getCode();
	clearCompiledHex();
	refreshRunButtons();
	clearErrorRows();
	editor.clearErrorLines();
	statusPill.title = "";
	setStatus("compiling", "Compiling…");
	showOutput(waitingMessage(null), "plain");

	const token = newCompileToken();
	const stopPolling = pollQueueWhileWaiting(token, (inLine) => {
		setStatus("compiling", inLine !== null && inLine >= 2 ? "In line…" : "Compiling…");
		showOutput(waitingMessage(inLine), "plain");
	});

	const startedAt = performance.now();
	try {
		const outcome = await requestCompile(code, phrase, token, userLibraries, currentBoard);
		stopPolling();

		if (outcome.kind === "success-esp32") {
			setCompiledBin(outcome.bin, outcome.address, code);
			// Base64 is 4/3 of the image (bootloader, partition table and sketch together).
			const bytes = Math.floor((outcome.bin.length * 3) / 4);
			setStatus("success", "Compiled");
			showOutput(
				`Compiled for ESP32 with no errors.\nProgram image: ${bytes} bytes.\nTook ${elapsedSince(startedAt)}.`,
				"success",
			);
			return;
		}

		if (outcome.kind === "success") {
			setCompiledHex(outcome.hex, code);
			const bytes = hexProgramBytes(outcome.hex);
			const percent = Math.round((bytes / UNO_FLASH_BYTES) * 100);
			setStatus("success", "Compiled");
			showOutput(
				`Compiled with no errors.\nProgram size: ${bytes} bytes of ${UNO_FLASH_BYTES} (${percent}%).\nTook ${elapsedSince(startedAt)}.`,
				"success",
			);
			return;
		}

		if (outcome.kind === "phrase-required") {
			// Missing, wrong, or expired. Whichever it was, this tab's copy is no
			// good, so drop it and ask again with the Worker's own sentence.
			clearPhrase();
			askForPhrase(outcome.message, "compile");
			return;
		}

		if (outcome.kind === "busy") {
			setStatus("compiler-busy", "Compiler busy");
			showOutput(outcome.message, "error");
			return;
		}

		if (outcome.kind === "service-error") {
			setStatus("error", "Failed");
			showOutput(outcome.message, "error");
			return;
		}

		// A real compile that the sketch failed.
		const errors = parseCompileErrors(outcome.stderr);
		setStatus("error", "Errors");
		showErrorRows(errors);
		showOutput(
			`${outcome.stderr.trim() || "Compile failed."}\n\nTook ${elapsedSince(startedAt)}.`,
			"error",
		);
		if (errors.length > 0) {
			editor.showErrorLines(errorLines(errors));
			const summary = firstErrorSummary(errors);
			if (summary) statusPill.title = summary;
		}
	} finally {
		// Belt as well as braces: stopPolling() already ran on the happy path, and
		// this is what catches a throw on the way there.
		stopPolling();
		compiling = false;
		refreshRunButtons();
	}
}

// ------------------------------------------------------------------ tidying up

/**
 * Auto indent: hand the sketch to clang-format on the server and put the tidied
 * version back.
 *
 * It goes back in ONE transaction, so a single Ctrl-Z undoes the whole thing —
 * that is what makes the button safe to press out of curiosity. The caret stays
 * on the line number it was on, because the line a student is reading is what
 * they are holding in their head; the column cannot survive re-indenting and is
 * not promised.
 *
 * The compiled hex goes stale the moment the text changes, exactly as it does
 * for a typed edit, and Upload greys out until the next Compile. That is
 * correct: the hex really was built from different text.
 */
async function formatSketch(): Promise<void> {
	if (compiling || formatting || uploading) return;

	const phrase = phraseOrAsk(
		"format",
		"Type today's class phrase to tidy your sketch. Your teacher has it on the board.",
	);
	if (phrase === "") return;

	formatting = true;
	refreshRunButtons();

	const before = editor.getCode();
	const caretLine = editor.caretLine();
	// What "Already tidy" and "Not tidied" hand back to: not "Tidying…".
	const shownBefore = whatIsShowing();
	setStatus("compiling", "Tidying…");
	showOutput("Tidying your sketch on the server.", "plain");

	try {
		const outcome = await requestFormat(before, phrase);

		if (outcome.kind === "phrase-required") {
			clearPhrase();
			askForPhrase(outcome.message, "format");
			return;
		}

		if (outcome.kind === "busy") {
			setStatus("compiler-busy", "Compiler busy");
			showOutput(outcome.message, "error");
			return;
		}

		if (outcome.kind === "service-error") {
			// 413 and 429 land here, and the server's sentence is shown as written.
			setStatus("error", "Failed");
			showOutput(outcome.message, "error");
			return;
		}

		// The editor stays typeable while the request is in the air, so check that
		// the answer still describes what is on screen. Putting a tidy of the older
		// text back would silently throw away whatever was typed in the meantime.
		if (editor.getCode() !== before) {
			showNotice("Not tidied", "You kept typing, so nothing was changed. Press Auto indent again.", shownBefore);
			return;
		}

		const edit = formatEdit(before, outcome.code, caretLine);
		if (edit.code === null) {
			showNotice("Already tidy", "Already tidy. Nothing needed changing.", shownBefore);
			editor.focus();
			return;
		}

		// One transaction, so one Ctrl-Z takes the whole tidy back out again.
		editor.replaceCode(edit.code, edit.caretLine);
		clearErrorRows();
		showNotice("Tidied", "Tidied. Press Ctrl+Z to put it back the way it was.");
		editor.focus();
	} finally {
		formatting = false;
		refreshRunButtons();
	}
}

// ------------------------------------------------------------------ uploading

/**
 * The board the student picked, shared by Upload and by the serial monitor.
 * Chrome remembers the permission per device, so after the first Upload the
 * chooser never appears again — which is what makes "upload a second sketch
 * without replugging" a single click, and what lets the monitor hand the same
 * board to the flasher and take it back afterwards.
 */
let sharedPort: SerialPortLike | null = null;
/**
 * Set after a filtered chooser came back with nothing. The next click lists
 * every serial port, so a board with an unusual USB chip is still reachable.
 * Each request happens inside its own click, so Chrome still sees a gesture.
 */
let showAllPorts = false;
let uploading = false;

function showUploadProgress(pagesDone: number, pagesTotal: number): void {
	uploadProgress.hidden = false;
	uploadBar.max = pagesTotal;
	uploadBar.value = pagesDone;
	uploadCount.textContent =
		pagesDone === 0 ? `${pagesTotal} pages to write` : `page ${pagesDone} of ${pagesTotal}`;
}

function hideUploadProgress(): void {
	uploadProgress.hidden = true;
	uploadBar.value = 0;
	uploadCount.textContent = "";
}

async function uploadSketch(): Promise<void> {
	if (uploading || compiling || formatting) return;

	const code = editor.getCode();
	if (!hasFreshHex(code) || (appState.hex === null && appState.bin === null)) {
		setStatus("error", "Compile first");
		showOutput(
			"This sketch has changed since it was last compiled. Click Compile, then Upload.",
			"error",
		);
		return;
	}

	if (!isWebSerialAvailable()) {
		serialHelp.hidden = false;
		setStatus("error", "No Web Serial");
		showOutput(NO_WEB_SERIAL_MESSAGE, "error");
		return;
	}

	if (appState.bin !== null) {
		await uploadEsp32Sketch(appState.bin, appState.binAddress);
		return;
	}
	if (appState.hex === null) return;

	// Do the parsing before touching the port: a bad hex should never leave a
	// board sitting in the bootloader.
	let image: Uint8Array;
	try {
		image = parseIntelHex(appState.hex);
	} catch (cause) {
		setStatus("error", "Bad hex");
		showOutput(
			cause instanceof HexParseError
				? cause.message
				: "The compiled sketch could not be read. Compile again.",
			"error",
		);
		return;
	}

	uploading = true;
	refreshRunButtons();
	clearErrorRows();
	statusPill.title = "";
	setStatus("uploading", "Uploading…");
	showOutput("Resetting the board and starting the upload…", "plain");
	showUploadProgress(0, Math.ceil(image.length / PAGE_SIZE));

	let transport: OpenPort | null = null;
	let usedPort: SerialPortLike | null = null;
	let resumeMonitor = false;
	try {
		// The monitor and the flasher cannot both hold the port. Pausing gives
		// it back and keeps the same SerialPort object, so nobody is asked to
		// pick the board again and the monitor can carry on afterwards.
		resumeMonitor = await monitor.pauseForUpload();
		refreshMonitorControls();

		const port = sharedPort ?? (await findGrantedBoardPort("uno")) ?? (await requestPort(showAllPorts, "upload", "uno"));
		sharedPort = port;
		usedPort = port;
		showAllPorts = false;

		transport = await openTransport(port);
		const result = await uploadImage(transport, image, { onProgress: showUploadProgress });

		setStatus("success", "Uploaded");
		showOutput(
			`Uploaded ${result.bytesWritten} bytes in ${result.elapsedMs} ms (${result.pagesWritten} pages).\nThe board is running your sketch now.`,
			"success",
		);
	} catch (cause) {
		// Whatever went wrong, do not keep holding the old port: after an unplug
		// Chrome hands out a new one, and the next click should find it.
		sharedPort = null;

		const kind = cause instanceof FlashError ? cause.kind : "port";
		if (kind === "no-port" && !showAllPorts) showAllPorts = true;
		if (kind === "unsupported") serialHelp.hidden = false;

		setStatus("error", kind === "no-port" ? "No board" : "Upload failed");
		showOutput(
			cause instanceof FlashError
				? cause.message
				: `The upload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			"error",
		);
	} finally {
		// Always hand the port back, so the serial monitor can open it and so a
		// second Upload is not blocked by the first one's lock.
		if (transport) await transport.close();

		if (resumeMonitor) {
			await monitor.resumeAfterUpload();
			// The monitor has the same port open again, so Upload may reuse it.
			if (monitor.getState() === "connected") sharedPort = usedPort;
		}

		uploading = false;
		hideUploadProgress();
		refreshRunButtons();
		refreshMonitorControls();
	}
}

/**
 * Upload an ESP32 program with esptool-js (flash/esp32.ts). Same shape as the
 * UNO path above: pause the monitor, find or pick the port, write, give the
 * port back, and resume the monitor.
 */
async function uploadEsp32Sketch(bin: string, address: number): Promise<void> {
	const image = decodeImage(bin);

	uploading = true;
	refreshRunButtons();
	clearErrorRows();
	statusPill.title = "";
	setStatus("uploading", "Uploading…");
	showOutput("Connecting to the ESP32… If nothing happens, hold the BOOT button on the board.", "plain");
	uploadProgress.hidden = false;
	uploadBar.max = image.length;
	uploadBar.value = 0;
	uploadCount.textContent = "connecting";

	let usedPort: SerialPortLike | null = null;
	let resumeMonitor = false;
	try {
		resumeMonitor = await monitor.pauseForUpload();
		refreshMonitorControls();

		const port = sharedPort ?? (await findGrantedBoardPort("esp32")) ?? (await requestPort(showAllPorts, "upload", "esp32"));
		sharedPort = port;
		usedPort = port;
		showAllPorts = false;

		const result = await uploadEsp32(port, image, address, (written, total) => {
			uploadBar.max = total;
			uploadBar.value = written;
			uploadCount.textContent = `${Math.round((written / Math.max(1, total)) * 100)}%`;
		});

		setStatus("success", "Uploaded");
		showOutput(
			`Uploaded ${result.bytesWritten} bytes to the ${result.chip} in ${(result.elapsedMs / 1000).toFixed(1)} s.\nThe board is running your sketch now.`,
			"success",
		);
	} catch (cause) {
		sharedPort = null;
		const kind = cause instanceof FlashError ? cause.kind : "port";
		if (kind === "no-port" && !showAllPorts) showAllPorts = true;
		if (kind === "unsupported") serialHelp.hidden = false;
		setStatus("error", kind === "no-port" ? "No board" : "Upload failed");
		showOutput(
			cause instanceof FlashError
				? cause.message
				: `The upload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			"error",
		);
	} finally {
		if (resumeMonitor) {
			await monitor.resumeAfterUpload();
			if (monitor.getState() === "connected") sharedPort = usedPort;
		}
		uploading = false;
		hideUploadProgress();
		refreshRunButtons();
		refreshMonitorControls();
	}
}

// ------------------------------------------------------------- board picker

/**
 * Which board the student is compiling for. Arduino UNO unless the teacher has
 * switched ESP32 on (GET /api/boards); only then does the picker appear. The
 * choice is remembered on this computer, but is never trusted: the server
 * refuses an ESP32 compile while ESP32 is off.
 */
const BOARD_KEY = "uno-ide.v1.board";
const boardSelect = el<HTMLSelectElement>("board-select");
let currentBoard: BoardKind = "uno";

function setBoard(board: BoardKind): void {
	if (board === currentBoard) return;
	currentBoard = board;
	boardSelect.value = board;
	try {
		localStorage.setItem(BOARD_KEY, board);
	} catch {
		// Site data blocked: the choice lasts for this page only.
	}
	// The compiled program was for the other board, and the port may be too.
	clearCompiledHex();
	if (monitor.getState() !== "connected") sharedPort = null;
	refreshRunButtons();
	showNotice(board === "esp32" ? "ESP32" : "Arduino UNO", "Board changed. Compile again before you upload.", null);
}

boardSelect.addEventListener("change", () => {
	setBoard(boardSelect.value === "esp32" ? "esp32" : "uno");
});

void requestBoards().then((boards) => {
	const esp32 = boards.includes("esp32");
	boardSelect.hidden = !esp32;
	el<HTMLDivElement>("reference-esp32").hidden = !esp32;
	if (!esp32) {
		if (currentBoard !== "uno") setBoard("uno");
		return;
	}
	let remembered: string | null = null;
	try {
		remembered = localStorage.getItem(BOARD_KEY);
	} catch {
		// Fine: start on the UNO.
	}
	if (remembered === "esp32") setBoard("esp32");
});

// ------------------------------------------------------------ serial monitor

const monitorPanel = el<HTMLElement>("monitor");
const monitorResizeHandle = el<HTMLElement>("monitor-resize");
const monitorStatePill = el<HTMLSpanElement>("monitor-state");
const monitorShowButton = el<HTMLButtonElement>("monitor-show");
const monitorBody = el<HTMLDivElement>("monitor-body");
const monitorConnectButton = el<HTMLButtonElement>("monitor-connect");
const monitorBaudSelect = el<HTMLSelectElement>("monitor-baud");
const monitorAutoscroll = el<HTMLInputElement>("monitor-autoscroll");
const monitorTimestamps = el<HTMLInputElement>("monitor-timestamps");
const monitorOutput = el<HTMLPreElement>("monitor-output");
const monitorSendForm = el<HTMLFormElement>("monitor-send");
const monitorInput = el<HTMLInputElement>("monitor-input");
const monitorSendButton = el<HTMLButtonElement>("monitor-send-button");
const monitorEndingSelect = el<HTMLSelectElement>("monitor-ending");

// The plot view's own widgets.
const monitorViewTextButton = el<HTMLButtonElement>("monitor-view-text");
const monitorViewPlotButton = el<HTMLButtonElement>("monitor-view-plot");
const monitorAutoscrollField = el<HTMLLabelElement>("monitor-autoscroll-field");
const monitorTimestampsField = el<HTMLLabelElement>("monitor-timestamps-field");
const monitorPlotPanel = el<HTMLDivElement>("monitor-plot");
const monitorPlotCanvas = el<HTMLCanvasElement>("monitor-plot-canvas");
const monitorPlotPause = el<HTMLButtonElement>("monitor-plot-pause");

let monitorRenderQueued = false;
/** Set while the code moves the scrollbar, so that move is not read as the student scrolling. */
let monitorScrollingItself = false;
let monitorConnecting = false;

/**
 * The graph. The buffers are filled from the monitor's own line callback, so
 * the plot is a second view of one connection rather than a second reader:
 * there is nothing to reconnect when the toggle is pressed, and nothing that
 * can disagree with the text.
 */
const plotData = new PlotData();
const plotView = createPlotView(monitorPlotCanvas, plotData);
let monitorView: MonitorView = "text";
/**
 * Pause freezes the picture and nothing else — the samples keep arriving and
 * keep going into the ring, so resuming shows what happened while it was
 * frozen rather than a gap. That is what makes it usable for "hold still and
 * read the number off the graph".
 */
let plotPaused = false;

const monitor = new SerialMonitor({
	onChange: scheduleMonitorRender,
	onLine(line) {
		// Only what the board said. Sent lines and the monitor's own notices are
		// not readings, however numeric they look.
		if (line.kind !== "in") return;
		const values = parsePlotLine(line.text);
		if (values === null) return;
		// Always into the buffer, even while paused — Pause holds the picture,
		// not the recording. The view drops the redraw when it is frozen.
		plotData.ingest(values);
		plotView.requestDraw();
	},
	onState(state) {
		// A monitor that lost the board is holding a dead SerialPort; the next
		// Upload should look the board up again instead of reusing it. A pause
		// for an upload is not a disconnect, so the port survives that.
		if (state === "disconnected") sharedPort = null;
		refreshMonitorControls();
		scheduleMonitorRender();
	},
});

/**
 * A sketch printing flat out changes the buffer far more often than a screen
 * can show it, so redraws are coalesced to one a frame.
 */
function scheduleMonitorRender(): void {
	if (monitorRenderQueued) return;
	monitorRenderQueued = true;
	window.requestAnimationFrame(() => {
		monitorRenderQueued = false;
		renderMonitor();
	});
}

function renderMonitor(): void {
	// Nothing to draw when the panel is shut, and nothing to draw when the graph
	// is up: a hidden <pre> has no scroll height, so autoscroll would be working
	// off zeroes. The text is rebuilt from the buffer on the way back anyway.
	if (monitorBody.hidden || monitorView !== "text") return;
	monitorOutput.textContent = monitor.text({ timestamps: monitorTimestamps.checked });
	if (monitorAutoscroll.checked) {
		monitorScrollingItself = true;
		monitorOutput.scrollTop = monitorOutput.scrollHeight;
	}
}

/**
 * Show one of the two views. Everything else — the connection, the line
 * buffer, the plot buffers, the message box — is untouched, which is the whole
 * promise of the toggle: a student can flip to the graph and back mid-lesson
 * without losing a line.
 */
function setMonitorView(view: MonitorView, remember: boolean): void {
	monitorView = view;
	const plotting = view === "plot";

	monitorOutput.hidden = plotting;
	monitorPlotPanel.hidden = !plotting;

	// Autoscroll and Timestamps are about a scrolling wall of text and mean
	// nothing on a graph; Pause is the reverse.
	monitorAutoscrollField.hidden = plotting;
	monitorTimestampsField.hidden = plotting;
	monitorPlotPause.hidden = !plotting;

	monitorViewTextButton.setAttribute("aria-pressed", plotting ? "false" : "true");
	monitorViewPlotButton.setAttribute("aria-pressed", plotting ? "true" : "false");

	if (remember) saveMonitorView(view);

	// The canvas only has a size once it is on screen, so this order matters:
	// unhide first, then let the view measure itself.
	plotView.setVisible(plotting && !monitorBody.hidden);
	if (plotting) plotView.requestDraw();
	else renderMonitor();
}

/** Pause and Resume. Only the picture stops; `plotData` keeps filling. */
function setPlotPaused(paused: boolean): void {
	plotPaused = paused;
	monitorPlotPause.textContent = paused ? "▶️ Resume" : "⏸️ Pause";
	monitorPlotPause.setAttribute("aria-pressed", paused ? "true" : "false");
	monitorPlotPause.title = paused
		? "Start following the numbers again. Nothing was missed while it was paused."
		: "Hold the graph still so you can read it. The numbers keep being recorded.";
	plotView.setFrozen(paused);
}

function refreshMonitorControls(): void {
	const state = monitor.getState();
	const connected = state === "connected";
	const busy = monitorConnecting || state === "connecting" || uploading;

	monitorStatePill.dataset.state = state;
	monitorStatePill.textContent =
		state === "connected"
			? `Connected at ${monitor.getBaudRate()} baud`
			: state === "connecting"
				? "Connecting…"
				: state === "paused"
					? "Paused for upload"
					: "Not connected";

	monitorConnectButton.textContent = state === "disconnected" ? "Connect" : "Disconnect";
	monitorConnectButton.disabled = busy || !isWebSerialAvailable();
	monitorBaudSelect.disabled = busy;
	monitorInput.disabled = !connected;
	monitorSendButton.disabled = !connected;
}

function setMonitorOpen(open: boolean, remember: boolean): void {
	monitorBody.hidden = !open;
	// Nothing to resize behind a collapsed panel, so the handle goes with it.
	monitorResizeHandle.hidden = !open;
	monitorShowButton.textContent = open ? "🔍 Hide" : "🔍 Show";
	monitorShowButton.setAttribute("aria-expanded", open ? "true" : "false");
	if (remember) saveMonitorOpen(open);
	// A collapsed panel must not cost a frame per line: the canvas stops
	// drawing entirely until it is back on screen.
	plotView.setVisible(open && monitorView === "plot");
	if (open) renderMonitor();
	// Opening the monitor takes rows off the editor and closing gives them back,
	// so whatever heights were dragged have to be measured against the column
	// that exists now.
	reclampPanels();
}

function selectedBaud(): number {
	const parsed = Number.parseInt(monitorBaudSelect.value, 10);
	return Number.isFinite(parsed) ? parsed : DEFAULT_BAUD_RATE;
}

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** Take the port — the one Upload already has, if there is one — and listen. */
async function connectMonitor(): Promise<void> {
	if (monitorConnecting || uploading) return;

	if (!isWebSerialAvailable()) {
		serialHelp.hidden = false;
		monitor.notice(NO_WEB_SERIAL_MESSAGE);
		return;
	}

	monitorConnecting = true;
	refreshMonitorControls();
	try {
		const port =
			sharedPort ?? (await findGrantedBoardPort(currentBoard)) ?? (await requestPort(showAllPorts, "monitor", currentBoard));
		sharedPort = port;
		showAllPorts = false;
		await monitor.connect(port, selectedBaud());
	} catch (cause) {
		sharedPort = null;
		// Same fallback the Upload button uses: a board with an unusual USB chip
		// is invisible under the filters, so the next click lists every port.
		if (cause instanceof FlashError && cause.kind === "no-port" && !showAllPorts) {
			showAllPorts = true;
		}
		if (cause instanceof FlashError && cause.kind === "unsupported") serialHelp.hidden = false;
		monitor.notice(errorMessage(cause));
	} finally {
		monitorConnecting = false;
		refreshMonitorControls();
	}
}

monitorShowButton.addEventListener("click", () => {
	setMonitorOpen(monitorBody.hidden, true);
});

monitorConnectButton.addEventListener("click", () => {
	if (monitor.getState() === "disconnected") {
		// Connecting from a collapsed panel would hide the very output it opens.
		if (monitorBody.hidden) setMonitorOpen(true, true);
		void connectMonitor();
	} else {
		void monitor.disconnect();
	}
});

monitorBaudSelect.addEventListener("change", () => {
	const rate = selectedBaud();
	saveMonitorBaud(rate);
	void monitor.setBaudRate(rate);
});

monitorEndingSelect.addEventListener("change", () => {
	monitor.setLineEnding(monitorEndingSelect.value as LineEnding);
});

monitorTimestamps.addEventListener("change", renderMonitor);

monitorAutoscroll.addEventListener("change", () => {
	if (monitorAutoscroll.checked) renderMonitor();
});

// Scrolling up IS the scroll lock: the view stops chasing the bottom until the
// student scrolls back down, or ticks Autoscroll again.
monitorOutput.addEventListener("scroll", () => {
	if (monitorScrollingItself) {
		monitorScrollingItself = false;
		return;
	}
	const fromBottom =
		monitorOutput.scrollHeight - monitorOutput.scrollTop - monitorOutput.clientHeight;
	monitorAutoscroll.checked = fromBottom < 8;
});

monitorViewTextButton.addEventListener("click", () => setMonitorView("text", true));
monitorViewPlotButton.addEventListener("click", () => setMonitorView("plot", true));

monitorPlotPause.addEventListener("click", () => setPlotPaused(!plotPaused));

// One Clear for the panel, whichever view is up: a student who wipes the
// monitor means "start again", and leaving half the history behind on the other
// view is the kind of surprise that costs a lesson five minutes.
//
// Clearing also un-pauses, because a frozen picture of samples that no longer
// exist is worse than either — pressing Clear and watching nothing happen is
// how a student decides the button is broken.
el<HTMLButtonElement>("monitor-clear").addEventListener("click", () => {
	monitor.clear();
	plotData.clear();
	setPlotPaused(false);
	plotView.requestDraw();
	renderMonitor();
});

// The input is inside a form, so Enter submits and this is the send key.
monitorSendForm.addEventListener("submit", (event) => {
	event.preventDefault();
	if (monitor.getState() !== "connected") return;
	const text = monitorInput.value;
	monitorInput.value = "";
	void monitor.send(text).catch((cause: unknown) => monitor.notice(errorMessage(cause)));
});

// ---------------------------------------------------------------- the editor

const editor: Editor = createEditor({
	parent: editorHost,
	doc: currentSketch().code,
	autocomplete: loadAutocompleteEnabled(),
	onChange(code) {
		currentSketch().code = code;
		persistSoon();
		// The hex describes the old text now.
		clearCompiledHex();
		refreshRunButtons();
		if (appState.status === "success") setStatus("idle", "Ready");
	},
	// Ctrl+F, Escape and the panel's own close button all open or shut it too,
	// so the button follows the panel rather than keeping its own count.
	onFindToggle(open) {
		findButton.setAttribute("aria-expanded", String(open));
	},
});

// ----------------------------------------------------------- panel resizing

/*
 * Two handles, one model: each one writes a pixel height for the box below it,
 * and the editor — the only flexing row in the column — pays for it or is paid
 * back. resize.ts holds the clamping and the pointer handling; this is the part
 * that says which boxes, and where the numbers are kept.
 *
 * The Output handle sizes the whole .output section. The Serial Monitor handle
 * sizes the monitor's log box rather than the whole section, because the
 * control rows and the message box are chrome a student needs at every size —
 * the section still grows and shrinks pixel for pixel with the drag, since that
 * chrome does not change height.
 */
const outputResize = createPanelResize({
	handle: outputResizeHandle,
	styleTarget: outputPanel,
	property: "--output-height",
	measure: () => outputPanel.offsetHeight,
	editor: editorHost,
	minRem: OUTPUT_MIN_REM,
	onChange(height) {
		if (height === null) clearPanelHeight("output");
		else savePanelHeight("output", height);
	},
	onResized() {
		// The editor changed size, and CodeMirror handles that itself. Nothing
		// below this panel moved, so there is nothing else to tell.
	},
});

const monitorResize = createPanelResize({
	handle: monitorResizeHandle,
	// The property goes on the section, so the text box and the graph that
	// replaces it inherit the same height and switching views never jumps.
	styleTarget: monitorPanel,
	property: "--monitor-log-height",
	measure: () => (monitorView === "plot" ? monitorPlotPanel : monitorOutput).offsetHeight,
	editor: editorHost,
	minRem: MONITOR_LOG_MIN_REM,
	onChange(height) {
		if (height === null) clearPanelHeight("monitor");
		else savePanelHeight("monitor", height);
	},
	onResized() {
		// The graph learns its new box from its own ResizeObserver; this is for the
		// text view, which has to chase the bottom again now that the box is a
		// different number of lines tall. Both coalesce to one frame.
		scheduleMonitorRender();
	},
});

/** Both panels against the column as it is right now. Output first: it is above
 *  the monitor, so what it takes decides what is left for the monitor to take. */
function reclampPanels(): void {
	outputResize.reclamp();
	monitorResize.reclamp();
}

// A window that got shorter, a Chromebook rotated, the on-screen keyboard
// opening: a height that was fine a moment ago may now be burying the editor.
// The stored wish is left alone, so growing the window puts the panel back.
window.addEventListener("resize", reclampPanels);

// ------------------------------------------------------------------- toolbar

sketchSelect.addEventListener("change", () => {
	openSketch(sketchSelect.value);
});

el<HTMLButtonElement>("new-sketch").addEventListener("click", () => {
	const asked = cleanName(window.prompt("Name for the new sketch:", uniqueName("sketch", sketches)));
	if (asked === null) return;
	addSketch(asked, BLANK_SKETCH);
});

el<HTMLButtonElement>("rename-sketch").addEventListener("click", () => {
	const asked = cleanName(window.prompt("New name for this sketch:", currentName));
	if (asked === null || asked === currentName) return;

	const clash = sketches.some(
		(s) => s.name !== currentName && s.name.toLowerCase() === asked.toLowerCase(),
	);
	if (clash) {
		window.alert(`There is already a sketch called "${asked}".`);
		return;
	}

	currentSketch().name = asked;
	currentName = asked;
	renderSketchList();
	persist();
});

el<HTMLButtonElement>("delete-sketch").addEventListener("click", () => {
	if (!window.confirm(`Delete "${currentName}"? This cannot be undone.`)) return;

	sketches = sketches.filter((s) => s.name !== currentName);
	if (sketches.length === 0) sketches = starterLibrary();
	openSketch(sketches[0]!.name);
});

el<HTMLButtonElement>("download-sketch").addEventListener("click", () => {
	// Windows and ChromeOS both refuse these characters in a file name.
	const fileName = `${currentName.replace(/[\\/:*?"<>|]+/g, "_")}.ino`;
	const blob = new Blob([editor.getCode()], { type: "text/plain;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	link.click();
	URL.revokeObjectURL(url);
});

el<HTMLButtonElement>("import-sketch").addEventListener("click", () => {
	importInput.click();
});

importInput.addEventListener("change", async () => {
	const file = importInput.files?.[0];
	// Reset first, so choosing the same file twice fires this again.
	importInput.value = "";
	if (!file) return;

	try {
		const text = await file.text();
		addSketch(file.name.replace(/\.(ino|pde|txt)$/i, "") || "uploaded", text);
	} catch {
		window.alert("Could not read that file.");
	}
});

/**
 * The Library menu. The first entry is the menu's own name rather than a choice,
 * so it is disabled, and every pick puts it back — the dropdown is a button that
 * happens to have eight faces, not a setting that remembers one.
 */
function renderLibraryList(): void {
	const placeholder = new Option(LIBRARY_PLACEHOLDER, "", true, true);
	placeholder.disabled = true;
	const own = document.createElement("optgroup");
	own.label = "Your own libraries";
	own.append(
		...userLibraries.map((lib) => new Option(`${lib.name} - your library`, lib.header)),
		new Option("➕ Add your own library (.zip)…", ADD_LIBRARY),
	);
	if (userLibraries.length) own.append(new Option("Manage your libraries…", MANAGE_LIBRARIES));
	librarySelect.replaceChildren(
		placeholder,
		...LIBRARIES.map((library) => new Option(`${library.label} - ${library.note}`, library.header)),
		own,
		new Option("📖 What do these do? Reference…", SHOW_REFERENCE),
	);
}

// ---------------------------------------------------- the student's own libraries

const ADD_LIBRARY = ":add"; // a colon is never in a header name
const MANAGE_LIBRARIES = ":manage";
const SHOW_REFERENCE = ":reference";
let userLibraries: UserLibrary[] = parseStoredLibraries(loadUserLibrariesRaw());
const userLibFile = el<HTMLInputElement>("userlib-file");
const userLibsDialog = el<HTMLDialogElement>("userlibs-dialog");

function saveUserLibraries(next: UserLibrary[]): void {
	userLibraries = next;
	saveUserLibrariesRaw(JSON.stringify(next));
	clearCompiledHex(); // the program on hand was built with the old libraries
	renderLibraryList();
	renderUserLibs();
}

function renderUserLibs(): void {
	const list = el<HTMLUListElement>("userlibs-list");
	if (!userLibraries.length) {
		list.replaceChildren(Object.assign(document.createElement("li"), { className: "empty", textContent: "None yet." }));
		return;
	}
	list.replaceChildren(...userLibraries.map((lib) => {
		const li = document.createElement("li");
		const words = document.createElement("span");
		words.append(Object.assign(document.createElement("strong"), { textContent: lib.name }));
		words.append(Object.assign(document.createElement("small"), {
			textContent: `#include <${lib.header}> · ${lib.files.length} file${lib.files.length === 1 ? "" : "s"} · ${Math.max(1, Math.round(libraryBytes(lib) / 1024))} KB`,
		}));
		const remove = Object.assign(document.createElement("button"), { type: "button", textContent: "Remove" });
		remove.addEventListener("click", () => saveUserLibraries(userLibraries.filter((l) => l !== lib)));
		li.append(words, remove);
		return li;
	}));
}

userLibFile.addEventListener("change", async () => {
	const picked = [...(userLibFile.files ?? [])];
	userLibFile.value = ""; // picking the same file again still fires this
	if (!picked.length) return;
	try {
		const lib = await readLibrary(picked);
		const { list, replaced } = addLibrary(userLibraries, lib);
		saveUserLibraries(list);
		if (userLibsDialog.open) return;
		includeHeader(lib.header, `${replaced ? "Updated" : "Added"} your library ${lib.name}.`);
	} catch (error) {
		const message = error instanceof LibraryProblem ? error.message : "That file could not be read as a library.";
		// Stays up, not a passing notice: it says why, and the student may be
		// in the Your libraries window when it lands.
		window.clearTimeout(noticeTimer);
		notice = null;
		setStatus("error", "Library not added");
		showOutput(message, "error");
	}
});

el<HTMLButtonElement>("userlibs-add").addEventListener("click", () => userLibFile.click());

librarySelect.addEventListener("change", () => {
	const header = librarySelect.value;
	// Back to the placeholder first, whatever happens next, so picking the same
	// library twice in a row still fires this.
	librarySelect.selectedIndex = 0;
	if (header === "") return;
	if (header === ADD_LIBRARY) return userLibFile.click();
	if (header === SHOW_REFERENCE) return openReference();
	if (header === MANAGE_LIBRARIES) {
		renderUserLibs();
		userLibsDialog.showModal();
		return;
	}
	includeHeader(header);
});

/** Put `#include <header>` in the sketch, or point at the line that has it. */
function includeHeader(header: string, done?: string): void {
	const code = editor.getCode();
	const added = insertInclude(code, header);

	if (added === null) {
		// Already there. Put the caret on the line that has it — the active-line
		// highlight is then doing the pointing, with no new machinery for it.
		const existing = findIncludeLine(code, header);
		showNotice(
			done ? "Library added" : "Already included",
			`${done ? `${done} ` : ""}This sketch already has #include <${header}> on line ${existing}.`,
		);
		editor.goToLine(existing, 0);
		editor.focus();
		return;
	}

	// One transaction, so one Ctrl-Z takes the line back out again.
	editor.replaceCode(added.code, added.line);
	clearErrorRows();
	if (done) showNotice("Library added", `${done} Its #include <${header}> is on line ${added.line}.`);
	editor.focus();
}

initMenus();
initThemeButton(el<HTMLButtonElement>("theme-toggle"));

autocompleteToggle.checked = loadAutocompleteEnabled();
autocompleteToggle.addEventListener("change", () => {
	saveAutocompleteEnabled(autocompleteToggle.checked);
	editor.setAutocomplete(autocompleteToggle.checked);
	editor.focus();
});

compileButton.addEventListener("click", () => {
	void compileSketch();
});

formatButton.addEventListener("click", () => {
	void formatSketch();
});

findButton.addEventListener("click", () => editor.toggleFind());

uploadButton.addEventListener("click", () => {
	void uploadSketch();
});

el<HTMLButtonElement>("clear-output").addEventListener("click", () => {
	clearErrorRows();
	editor.clearErrorLines();
	showOutput(IDLE_OUTPUT, "plain");
	setStatus("idle", "Ready");
});

// The autosave is delayed, so flush it when the tab goes away. Closing the lid
// on a Chromebook mid-sentence should not lose the sentence.
window.addEventListener("pagehide", () => persist());
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "hidden") persist();
});

const helpDialog = document.getElementById("help-dialog") as HTMLDialogElement;
document.getElementById("help")?.addEventListener("click", () => {
	helpDialog.showModal();
	helpDialog.scrollTop = 0; // focus lands on Got it, at the bottom; start reading at the top
});

// Where to read about the language and each bundled library (Dalton,
// 2026-10-29). Drawn once from src/reference.ts; the ESP32 list is unhidden
// with the board picker, in the requestBoards() handler above.
const referenceDialog = el<HTMLDialogElement>("reference-dialog");

function referenceItem(entry: ReferenceEntry): HTMLLIElement {
	const li = document.createElement("li");
	li.append(Object.assign(document.createElement("strong"), { textContent: entry.name }));
	if (entry.header) li.append(" ", Object.assign(document.createElement("code"), { textContent: `#include <${entry.header}>` }));
	li.append(Object.assign(document.createElement("span"), { className: "reference-about", textContent: entry.about }));
	const links = Object.assign(document.createElement("span"), { className: "reference-links" });
	links.append(...entry.links.map((link) =>
		Object.assign(document.createElement("a"), { href: link.url, textContent: link.label, target: "_blank", rel: "noopener" }),
	));
	li.append(links);
	return li;
}

for (const board of ["any", "uno", "esp32"] as const) {
	const list = el<HTMLUListElement>(board === "esp32" ? "reference-esp32-list" : `reference-${board}`);
	list.replaceChildren(...REFERENCE.filter((entry) => entry.board === board).map(referenceItem));
}

function openReference(): void {
	referenceDialog.showModal();
	referenceDialog.scrollTop = 0;
}
el<HTMLButtonElement>("reference").addEventListener("click", openReference);

// What the site is for, next to Help (Dalton, 2026-10-28).
const aboutDialog = document.getElementById("about-dialog") as HTMLDialogElement;
document.getElementById("about")?.addEventListener("click", () => aboutDialog.showModal());

// Ctrl-Enter (Cmd-Enter on a Mac) compiles, like the Arduino IDE's verify.
window.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
		event.preventDefault();
		void compileSketch();
	}
});

// ----------------------------------------------------------------------- boot

renderSketchList();
renderLibraryList();
persist();
setStatus("idle", "Ready");
refreshRunButtons();
// A reloaded tab still has its phrase in sessionStorage, so say so in one line
// instead of leaving a student wondering whether it will be asked for again.
renderPhraseRow(false);

// The two monitor pickers are built from the module's own lists, so the page
// and the code can never disagree about what a baud rate or an ending is.
const rememberedBaud = loadMonitorBaud();
const startingBaud =
	rememberedBaud !== null && (BAUD_RATES as readonly number[]).includes(rememberedBaud)
		? rememberedBaud
		: DEFAULT_BAUD_RATE;

monitorBaudSelect.replaceChildren(
	...BAUD_RATES.map((rate) => new Option(String(rate), String(rate), false, rate === startingBaud)),
);
monitorEndingSelect.replaceChildren(
	...(Object.keys(LINE_ENDING_LABELS) as LineEnding[]).map(
		(ending) =>
			new Option(LINE_ENDING_LABELS[ending], ending, false, ending === monitor.getLineEnding()),
	),
);

monitor.notice(
	"Click Connect and pick the board. Whatever the sketch prints with Serial.println shows up here.",
);
// The view goes on before the panel opens: setMonitorOpen is what finally tells
// the canvas whether it is on screen, and it can only be right once it knows
// which of the two views it is opening onto.
setPlotPaused(false);
setMonitorView(loadMonitorView(), false);
setMonitorOpen(loadMonitorOpen(), false);
refreshMonitorControls();

// Panel heights go on last, once every other row is the size it is going to be:
// the clamp inside each restore is measured against the column on screen, which
// is how a height dragged on a big monitor comes back smaller on a Chromebook
// instead of swallowing it. The number itself is kept as it was saved.
outputResize.restore(loadPanelHeight("output"));
monitorResize.restore(loadPanelHeight("monitor"));

// Two things a student needs to hear before they hit a wall, not after.
const bootWarnings: string[] = [];
if (isStorageBroken()) {
	bootWarnings.push(
		"This browser is not letting the page save sketches. Your work will be lost when you close the tab. Download the .ino before you leave.",
	);
}
if (!isWebSerialAvailable()) {
	serialHelp.hidden = false;
	bootWarnings.push(NO_WEB_SERIAL_MESSAGE);
	monitor.notice("The Serial Monitor needs Chrome too. Connect is switched off in this browser.");
}
if (bootWarnings.length > 0) showOutput(bootWarnings.join("\n\n"), "error");

/**
 * A handle for the browser console, and for checking the compile result by hand
 * during testing. T3 imports state.ts directly rather than using this.
 */
declare global {
	interface Window {
		uploadmycode: { state: typeof appState };
	}
}
window.uploadmycode = { state: appState };
