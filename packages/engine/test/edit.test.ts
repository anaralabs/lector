// End-to-end agent-first PDF content editing tests against the engine's real
// trimmed pdfium.wasm via `@anaralabs/lector-engine/node` (`src/node.ts`).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { before, test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { PdfiumText } from "../src/node.ts";

const { loadPdfium } = await import("../dist/node.js");

let pdfium: PdfiumText;

before(async () => {
	pdfium = await loadPdfium();
});

async function makeDoc(): Promise<Uint8Array> {
	const pdf = await PDFDocument.create();
	const helv = await pdf.embedFont(StandardFonts.Helvetica);
	const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
	for (let i = 0; i < 3; i++) {
		const page = pdf.addPage([612, 792]);
		page.drawText(`Page ${i + 1} heading`, { x: 72, y: 700, size: 20, font: bold });
		// Deliberately fragmented visual line (two adjacent text objects on one baseline)
		page.drawText("Alpha", { x: 72, y: 640, size: 12, font: helv });
		page.drawText("Beta Gamma", { x: 108, y: 640, size: 12, font: helv });
		// Right neighbor on the same baseline to test overflow detection
		page.drawText("Neighbor", { x: 240, y: 640, size: 12, font: helv });
		// Secret line for redaction & annotation matching
		page.drawText("Public Secret Token End", { x: 72, y: 580, size: 12, font: helv });
		page.drawRectangle({ x: 72, y: 420, width: 160, height: 80 });
	}
	return pdf.save();
}

async function makeFormDoc(): Promise<Uint8Array> {
	const pdf = await PDFDocument.create();
	const helv = await pdf.embedFont(StandardFonts.Helvetica);
	const page = pdf.addPage([612, 792]);
	page.drawText("Applicant Name:", { x: 72, y: 700, size: 12, font: helv });
	const form = pdf.getForm();
	const field = form.createTextField("applicant_name");
	field.setText("Initial");
	field.addToPage(page, { x: 180, y: 690, width: 200, height: 22 });
	return pdf.save();
}

function findTestTtf(): Uint8Array | null {
	const require = createRequire(import.meta.url);
	const candidates: string[] = [];
	try {
		candidates.push(require.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"));
	} catch {}
	candidates.push(
		"/System/Library/Fonts/Supplemental/Arial.ttf",
		"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
		"/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
	);
	for (const p of candidates) {
		if (existsSync(p)) return readFileSync(p);
	}
	return null;
}

const PNG_1X1_RED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");

test("inspectPage groups split text objects into reading-order visual lines", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const snap = doc.inspectPage(0);
		assert.equal(snap.page, 0);
		assert.equal(snap.rotation, 0);
		assert.equal(Math.round(snap.size.w), 612);
		assert.equal(Math.round(snap.size.h), 792);
		const texts = snap.lines.map((l) => l.text);
		assert.equal(texts[0], "Page 1 heading");
		assert.ok(texts.includes("Alpha Beta Gamma"), `expected split line to merge, got ${JSON.stringify(texts)}`);
		assert.ok(texts.includes("Neighbor"), "column-separated neighbor stays distinct");
		const mergedLine = snap.lines.find((l) => l.text === "Alpha Beta Gamma")!;
		assert.equal(mergedLine.objects.length, 2);
	} finally {
		doc.close();
	}
});

test("replace-text targets fragmented lines without raw object indices and supports undo/redo", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const out = doc.edit({ kind: "replace-text", page: 0, match: "Alpha Beta", replace: "Omega Delta" });
		assert.equal(out.matched, 1);
		assert.equal(out.font, "same");
		assert.ok(doc.pageText(0).text.includes("Omega Delta Gamma"));
		assert.ok(!doc.pageText(0).text.includes("Alpha Beta"));

		const undone = doc.undo();
		assert.equal(undone?.undone, true);
		assert.ok(doc.pageText(0).text.includes("Alpha"));
		assert.ok(!doc.pageText(0).text.includes("Omega Delta"));

		doc.redo();
		assert.ok(doc.pageText(0).text.includes("Omega Delta Gamma"));
	} finally {
		doc.close();
	}
});

test("dryRun validates font encoding, match resolution, and overflow without mutating document", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const before = doc.pageText(0).text;
		const preview = doc.edit(
			{
				kind: "replace-text",
				page: 0,
				match: "Alpha Beta Gamma",
				replace: "An extraordinarily long replacement line that runs past the neighbor column",
			},
			{ dryRun: true },
		);
		assert.equal(preview.dryRun, true);
		assert.ok((preview.overflow ?? 0) > 20, `expected positive overflow, got ${preview.overflow}`);
		assert.equal(doc.pageText(0).text, before, "dryRun must not mutate page text");
		assert.equal(doc.editHistory().entries.length, 0, "dryRun must not record history");
	} finally {
		doc.close();
	}
});

test("fit shrink and fit wrap keep long replacements within maxWidth", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const shrunk = doc.edit({
			kind: "replace-text",
			page: 0,
			match: "Alpha Beta Gamma",
			replace: "Longer replacement phrase fitted tightly",
			fit: "shrink",
			maxWidth: 110,
		});
		assert.ok(shrunk.box && shrunk.box[2] - shrunk.box[0] <= 112, `shrunk width ${shrunk.box ? shrunk.box[2] - shrunk.box[0] : -1} exceeds 112`);
		assert.equal(shrunk.overflow, 0);

		const wrapped = doc.edit({
			kind: "replace-text",
			page: 1,
			match: "Alpha Beta Gamma",
			replace: "First wrapped line and second wrapped line here",
			fit: "wrap",
			maxWidth: 115,
		});
		assert.ok(wrapped.box && wrapped.box[3] - wrapped.box[1] > 20, "wrapped replacement spans multiple vertical lines");
		const text1 = doc.pageText(1).text;
		assert.ok(text1.includes("First wrapped") && text1.includes("here"));
	} finally {
		doc.close();
	}
});

test("atomic editBatch commits as one undoable transaction and rolls back completely on mid-batch failure", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const before0 = doc.pageText(0).text;
		const before1 = doc.pageText(1).text;

		// Failing batch: op 0 edits text, op 1 adds rect, op 2 fails -> entire batch must roll back cleanly.
		let caught: (Error & { opIndex?: number }) | null = null;
		try {
			doc.editBatch([
				{ kind: "replace-text", page: 0, match: "Page 1 heading", replace: "Should Roll Back" },
				{ kind: "add-rect", page: 1, rect: [50, 50, 150, 90], fill: [255, 0, 0] },
				{ kind: "replace-text", page: 1, match: "NONEXISTENT PHRASE", replace: "Fail" },
			]);
		} catch (e) {
			caught = e as Error & { opIndex?: number };
		}
		assert.ok(caught, "batch must throw on failed op");
		assert.equal(caught!.opIndex, 2, "error must report failing opIndex");
		assert.equal(doc.pageText(0).text, before0, "op 0 must be rolled back");
		assert.equal(doc.pageText(1).text, before1, "op 1 must be rolled back");
		assert.equal(doc.editHistory().entries.length, 0);

		// Valid multi-page batch commits as 1 history entry and undoes in 1 step.
		const out = doc.editBatch(
			[
				{ kind: "replace-text", page: 0, match: "Page 1 heading", replace: "Batch Heading 1" },
				{ kind: "replace-text", page: 1, match: "Page 2 heading", replace: "Batch Heading 2" },
				{ kind: "add-text", page: 0, x: 72, y: 260, text: "Multi-line note\nsecond line", size: 12, maxWidth: 160, align: "left" },
			],
			{ label: "Agent turn 1" },
		);
		assert.deepEqual(out.pages, [0, 1]);
		assert.equal(out.steps?.length, 3);
		assert.equal(out.label, "Agent turn 1");
		assert.equal(doc.editHistory().cursor, 1);
		assert.ok(doc.pageText(0).text.includes("Batch Heading 1"));
		assert.ok(doc.pageText(1).text.includes("Batch Heading 2"));

		doc.undo();
		assert.equal(doc.pageText(0).text, before0);
		assert.equal(doc.pageText(1).text, before1);
		doc.redo();
		assert.ok(doc.pageText(0).text.includes("Batch Heading 1"));
		assert.ok(doc.pageText(1).text.includes("Batch Heading 2"));
	} finally {
		doc.close();
	}
});

test("registerFont enables embedded Unicode TrueType text editing and survives save/reopen", async () => {
	const ttf = findTestTtf();
	if (!ttf) return; // skip only if host has zero TTF fonts
	const doc = pdfium.open(await makeDoc());
	try {
		// Without a Unicode font, Cyrillic/Greek text is refused without mutating the page.
		assert.throws(
			() => doc.edit({ kind: "replace-text", page: 0, match: "Page 1 heading", replace: "Привет αβγ" }),
			/registerFont/,
		);
		assert.ok(doc.pageText(0).text.includes("Page 1 heading"));

		// Register custom Unicode font as fallback -> succeeds and survives save/reopen!
		doc.registerFont("LiberationSans", ttf, { fallback: true });
		const out = doc.edit({ kind: "replace-text", page: 0, match: "Page 1 heading", replace: "Привет αβγ" });
		assert.equal(out.font, "LiberationSans");
		assert.ok(doc.pageText(0).text.includes("Привет αβγ"));

		const saved = doc.save();
		const reopened = pdfium.open(saved);
		try {
			assert.ok(reopened.pageText(0).text.includes("Привет αβγ"));
		} finally {
			reopened.close();
		}
	} finally {
		doc.close();
	}
});

test("redact by match strips underlying text permanently across save/reopen and supports overlayText", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const out = doc.edit({
			kind: "redact",
			page: 0,
			match: "Secret Token",
			color: [0, 0, 0],
			overlayText: "[REDACTED]",
		});
		assert.equal(out.matched, 1);
		const reopened = pdfium.open(doc.save());
		try {
			const text = reopened.pageText(0).text;
			assert.ok(!text.includes("Secret"), `redacted text leaked: ${text}`);
			assert.ok(!text.includes("Token"), `redacted text leaked: ${text}`);
			assert.ok(text.includes("Public"), "adjacent unredacted text must survive");
			assert.ok(text.includes("[REDACTED]"), "overlay text should be present");
		} finally {
			reopened.close();
		}
	} finally {
		doc.close();
	}
});

test("add-annotation by match and delete-annotation persist across save/reopen and integrate with inspectPage", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const hl = doc.edit({
			kind: "add-annotation",
			page: 0,
			subtype: "highlight",
			match: "Secret Token",
			color: [255, 230, 0],
			opacity: 0.5,
			author: "Anara Agent",
			contents: "Needs review",
			id: "agent-hl-1",
		});
		assert.equal(hl.annotationId, "agent-hl-1");
		assert.equal(hl.matched, 1);

		const ft = doc.edit({
			kind: "add-annotation",
			page: 0,
			subtype: "freetext",
			rect: [72, 300, 260, 340],
			contents: "Agent summary callout",
			color: [30, 64, 175],
			id: "agent-ft-1",
		});
		assert.equal(ft.annotationId, "agent-ft-1");

		const snap = doc.inspectPage(0);
		assert.equal(snap.annotations.length, 2);
		const savedHl = snap.annotations.find((a) => a.id === "agent-hl-1");
		assert.ok(savedHl);
		assert.equal(savedHl!.kind, "highlight");
		assert.equal(savedHl!.author, "Anara Agent");
		assert.equal(savedHl!.contents, "Needs review");
		assert.ok(Math.abs(savedHl!.opacity - 0.5) < 0.05, `expected highlight opacity ~0.5, got ${savedHl!.opacity}`);
		assert.equal(savedHl!.color, "#ffe600");
		assert.ok(savedHl!.text?.includes("Secret Token"), `expected quad text to match, got ${JSON.stringify(savedHl!.text)}`);

		// Save and reopen: both annotations persist.
		const reopened = pdfium.open(doc.save());
		try {
			assert.equal(reopened.inspectPage(0).annotations.length, 2);
		} finally {
			reopened.close();
		}

		// Delete annotation by stable ID, then undo restores it.
		doc.edit({ kind: "delete-annotation", page: 0, id: "agent-hl-1" });
		assert.equal(doc.inspectPage(0).annotations.length, 1);
		doc.undo();
		assert.equal(doc.inspectPage(0).annotations.length, 2);
	} finally {
		doc.close();
	}
});

test("add-rect, add-image, transform-object, move-object, and delete-object have exact inverses", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		const initialCount = doc.pageObjects(0).length;
		const r = doc.edit({ kind: "add-rect", page: 0, rect: [72, 200, 172, 250], fill: [240, 240, 255], stroke: [50, 80, 200], strokeWidth: 2 });
		const img = doc.edit({ kind: "add-image", page: 0, rect: [200, 200, 280, 260], format: "png", data: PNG_1X1_RED });
		assert.equal(doc.pageObjects(0).length, initialCount + 2);
		assert.equal(doc.pageObjects(0)[img.index!]!.type, "image");

		const rectBefore = doc.pageObjects(0)[r.index!]!.box;
		doc.edit({ kind: "transform-object", page: 0, obj: r.index!, dx: 15, dy: 25, scaleX: 1.5, fillColor: [200, 50, 50] });
		const rectAfter = doc.pageObjects(0)[r.index!]!.box;
		assert.ok(rectAfter[2] - rectAfter[0] > (rectBefore[2] - rectBefore[0]) * 1.4, "rect scaled horizontally");
		assert.ok(Math.abs((rectAfter[1] + rectAfter[3]) * 0.5 - ((rectBefore[1] + rectBefore[3]) * 0.5 + 25)) < 1, "rect moved vertically");

		doc.edit({ kind: "delete-object", page: 0, obj: img.index! });
		assert.equal(doc.pageObjects(0).length, initialCount + 1);

		// Undo all 4 ops cleanly back to exact original count.
		doc.undo();
		doc.undo();
		doc.undo();
		doc.undo();
		assert.equal(doc.pageObjects(0).length, initialCount);

		// Redo image + save + reopen verifies image survives serialization.
		doc.redo();
		doc.redo();
		const reopened = pdfium.open(doc.save());
		try {
			assert.ok(reopened.pageObjects(0).some((o) => o.type === "image"));
		} finally {
			reopened.close();
		}
	} finally {
		doc.close();
	}
});

test("set-form-field fills AcroForm fields by name inside editBatch and participates in undo/save", async () => {
	const doc = pdfium.open(await makeFormDoc());
	try {
		assert.equal(doc.inspectPage(0).widgets[0]?.value, "Initial");
		doc.editBatch([
			{ kind: "set-form-field", page: 0, name: "applicant_name", value: "Ada Lovelace" },
			{ kind: "add-text", page: 0, x: 72, y: 650, text: "Verified by agent", size: 11 },
		]);
		assert.equal(doc.inspectPage(0).widgets[0]?.value, "Ada Lovelace");
		assert.ok(doc.pageText(0).text.includes("Verified by agent"));

		doc.undo();
		assert.equal(doc.inspectPage(0).widgets[0]?.value, "Initial");
		assert.ok(!doc.pageText(0).text.includes("Verified by agent"));

		doc.redo();
		const reopened = pdfium.open(doc.save());
		try {
			assert.equal(reopened.inspectPage(0).widgets[0]?.value, "Ada Lovelace");
		} finally {
			reopened.close();
		}
	} finally {
		doc.close();
	}
});

test("page ops (move-pages, crop-page, rotate-page, insert-page, delete-page) and set-metadata work end-to-end", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		// Move page 2 to index 0 -> [Page 3, Page 1, Page 2]
		doc.edit({ kind: "move-pages", pages: [2], dest: 0 });
		assert.ok(doc.pageText(0).text.includes("Page 3 heading"));
		assert.ok(doc.pageText(1).text.includes("Page 1 heading"));

		// Crop page 0 to 400x500
		doc.edit({ kind: "crop-page", page: 0, rect: [50, 50, 450, 550] });
		assert.equal(Math.round(doc.pageSize(0).w), 400);
		assert.equal(Math.round(doc.pageSize(0).h), 500);
		doc.undo();
		assert.equal(Math.round(doc.pageSize(0).w), 612);

		// Rotate page 1 (swaps w/h)
		doc.edit({ kind: "rotate-page", page: 1, quarter: 1 });
		assert.equal(Math.round(doc.pageSize(1).w), 792);
		assert.equal(Math.round(doc.pageSize(1).h), 612);

		// Insert blank page at index 1, delete last page
		doc.edit({ kind: "insert-page", at: 1, w: 500, h: 700 });
		assert.equal(doc.pageCount, 4);
		doc.edit({ kind: "delete-page", page: 3 });
		assert.equal(doc.pageCount, 3);

		// Update metadata
		doc.edit({ kind: "set-metadata", title: "Agent Report", author: "Lector" });

		// Serialize & reopen + replay editHistory onto a clean doc
		const saved = doc.save();
		const reopened = pdfium.open(saved);
		try {
			assert.equal(reopened.pageCount, 3);
			assert.ok(reopened.pageText(0).text.includes("Page 3 heading"));
		} finally {
			reopened.close();
		}

		// Replay serializable editHistory onto a fresh document produces identical page text.
		const replayOps = doc.editHistory().entries.slice(0, doc.editHistory().cursor).flatMap((e) => e.ops);
		const fresh = pdfium.open(await makeDoc());
		try {
			fresh.editBatch(replayOps);
			assert.equal(fresh.pageCount, doc.pageCount);
			assert.equal(fresh.pageText(0).text, doc.pageText(0).text);
		} finally {
			fresh.close();
		}
	} finally {
		doc.close();
	}
});

test("multiple concurrent PdfDocument instances stay isolated (no shared module state)", async () => {
	const bytes = await makeDoc();
	const a = pdfium.open(bytes);
	const b = pdfium.open(bytes);
	try {
		a.edit({ kind: "replace-text", page: 0, match: "Page 1 heading", replace: "Doc A Only" });
		assert.ok(a.pageText(0).text.includes("Doc A Only"));
		assert.ok(b.pageText(0).text.includes("Page 1 heading"));
	} finally {
		a.close();
		b.close();
	}
});

test("redact with unencodable overlayText fails atomically without removing page text (N2)", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		assert.throws(
			() => doc.edit({ kind: "redact", page: 0, match: "Secret Token", overlayText: "日本語" }),
			/registerFont/,
		);
		// Must not leave Secret Token partially redacted on the page!
		assert.ok(doc.pageText(0).text.includes("Secret Token"), "failed redact must not mutate page content");
	} finally {
		doc.close();
	}
});

test("replace-text occurrence='all' handles interleaved object indices across lines (N3)", async () => {
	const pdf = await PDFDocument.create();
	const helv = await pdf.embedFont(StandardFonts.Helvetica);
	const page = pdf.addPage([612, 792]);
	// Draw interleaved object indices:
	// obj 0 = Line A part 1, obj 1 = Line B part 1, obj 2 = Line B part 2, obj 3 = Line A part 2
	page.drawText("Foo", { x: 72, y: 700, size: 12, font: helv });
	page.drawText("Foo", { x: 72, y: 660, size: 12, font: helv });
	page.drawText("BarTwo", { x: 100, y: 660, size: 12, font: helv });
	page.drawText("BarOne", { x: 100, y: 700, size: 12, font: helv });
	const doc = pdfium.open(await pdf.save());
	try {
		const out = doc.edit({ kind: "replace-text", page: 0, match: "Foo", replace: "Baz", occurrence: "all" });
		assert.equal(out.matched, 2);
		const text = doc.pageText(0).text;
		assert.ok(text.includes("Baz BarOne"), `expected Line A updated, got ${JSON.stringify(text)}`);
		assert.ok(text.includes("Baz BarTwo"), `expected Line B updated, got ${JSON.stringify(text)}`);
		assert.ok(!text.includes("Foo"));
	} finally {
		doc.close();
	}
});

test("redact by match stays aligned after length-expanding case-fold character (N4)", async () => {
	const ttf = findTestTtf();
	if (!ttf) return;
	const pdf = await PDFDocument.create();
	const helv = await pdf.embedFont(StandardFonts.Helvetica);
	pdf.addPage([612, 792]).drawText("Placeholder", { x: 72, y: 700, size: 12, font: helv });
	const doc = pdfium.open(await pdf.save());
	try {
		doc.registerFont("LiberationSans", ttf, { fallback: true });
		doc.edit({ kind: "replace-text", page: 0, match: "Placeholder", replace: "İstanbul Secret Keep" });
		doc.edit({ kind: "redact", page: 0, match: "secret", caseSensitive: false });
		const reopened = pdfium.open(doc.save());
		try {
			const text = reopened.pageText(0).text;
			assert.ok(!text.toLowerCase().includes("secret"), `secret must be removed, got ${JSON.stringify(text)}`);
			assert.ok(text.includes("Keep"), `adjacent Keep must survive, got ${JSON.stringify(text)}`);
		} finally {
			reopened.close();
		}
	} finally {
		doc.close();
	}
});

test("rotated page transform-object scales display axes and inverted rects normalize (N13)", async () => {
	const doc = pdfium.open(await makeDoc());
	try {
		// Rotate page 0 by 90° clockwise, add an inverted rect, then scaleX: 2 (must double display width, not height).
		doc.edit({ kind: "rotate-page", page: 0, quarter: 1 });
		const added = doc.edit({ kind: "add-rect", page: 0, rect: [220, 160, 120, 120], fill: [0, 120, 240] });
		assert.deepEqual(added.box, [120, 120, 220, 160], "inverted rect must normalize to [l, t, r, b]");
		const tr = doc.edit({ kind: "transform-object", page: 0, obj: added.index!, scaleX: 2, scaleY: 1 });
		const wAfter = tr.box![2] - tr.box![0];
		const hAfter = tr.box![3] - tr.box![1];
		assert.ok(Math.abs(wAfter - 200) < 2, `expected display width ~200 on rotated page, got ${wAfter}`);
		assert.ok(Math.abs(hAfter - 40) < 2, `expected display height ~40 on rotated page, got ${hAfter}`);
	} finally {
		doc.close();
	}
});

test("set-form-field supports combo and checkbox widgets and rejects invalid options (N14)", async () => {
	const pdf = await PDFDocument.create();
	const page = pdf.addPage([612, 792]);
	const form = pdf.getForm();
	const dd = form.createDropdown("tier");
	dd.addOptions(["Free", "Pro", "Enterprise"]);
	dd.select("Free");
	dd.addToPage(page, { x: 72, y: 700, width: 150, height: 22 });
	const cb = form.createCheckBox("agree");
	cb.addToPage(page, { x: 72, y: 650, width: 20, height: 20 });
	const doc = pdfium.open(await pdf.save());
	try {
		doc.edit({ kind: "set-form-field", page: 0, name: "tier", value: "Enterprise" });
		assert.equal(doc.inspectPage(0).widgets.find((w) => w.name === "tier")?.value, "Enterprise");
		assert.throws(() => doc.edit({ kind: "set-form-field", page: 0, name: "tier", value: "Bogus" }), /not found/);

		doc.edit({ kind: "set-form-field", page: 0, name: "agree", value: "true" });
		const checkedVal = doc.inspectPage(0).widgets.find((w) => w.name === "agree")?.value;
		assert.ok(checkedVal && checkedVal !== "Off", `expected checkbox checked, got ${JSON.stringify(checkedVal)}`);
	} finally {
		doc.close();
	}
});
