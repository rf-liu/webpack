"use strict";

require("./helpers/warmup-webpack");

const fs = require("fs");
const path = require("path");
const rimraf = require("rimraf");
const prepareOptions = require("./helpers/prepareOptions");

/** @import { Compilation, Compiler, Configuration, MultiCompiler } from ".." */

const casesPath = path.join(__dirname, "configCases");

// Cases matching `LEAK_CASES` (`category/name`), to check a few by hand.
const filter = process.env.LEAK_CASES
	? new RegExp(process.env.LEAK_CASES)
	: null;

/**
 * @param {WeakRef<object>[]} refs what should be collected
 * @returns {Promise<void>} once each is collected, or after ten collections
 */
const collect = async (refs) => {
	for (let round = 0; round < 10; round++) {
		// A `WeakRef` keeps its target alive until the job that made or read it ends,
		// and what a finalizer or weak callback frees needs another collection.
		await new Promise((resolve) => {
			setImmediate(resolve);
		});
		/** @type {() => void} */ (global.gc)();
		if (refs.every((ref) => ref.deref() === undefined)) return;
	}
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
};

/**
 * @param {Compiler | MultiCompiler} compiler what to run
 * @returns {Promise<void>} resolves once it ran, whether the build failed or not
 */
const run = (compiler) =>
	new Promise((resolve) => {
		compiler.run(() => resolve());
	});

/**
 * @param {Compiler | MultiCompiler} compiler what to close
 * @returns {Promise<void>} resolves once it closed
 */
const close = (compiler) =>
	new Promise((resolve) => {
		compiler.close(() => resolve());
	});

/**
 * @param {string} testDirectory the case
 * @param {string} outputDirectory where it emits
 * @returns {Promise<{ previous: WeakRef<Compilation>[], all: WeakRef<Compiler | Compilation>[] }>} what the first build made, and everything both builds made
 */
const buildTwice = async (testDirectory, outputDirectory) => {
	const webpack = require("..");

	/** @type {ReturnType<typeof prepareOptions> | undefined} */
	let loaded;
	// each case gets fresh modules, so nothing of its config outlives the test
	jest.isolateModules(() => {
		loaded = prepareOptions(
			require(path.join(testDirectory, "webpack.config.js")),
			{ testPath: outputDirectory }
		);
	});
	const options = await loaded;
	const list = /** @type {Configuration[]} */ (
		Array.isArray(options) ? options : [options]
	);
	for (const [index, each] of list.entries()) {
		if (!each.context) each.context = testDirectory;
		if (!each.mode) each.mode = "production";
		if (!each.entry) each.entry = "./index.js";
		if (!each.target) each.target = "async-node";
		if (!each.output) each.output = {};
		if (!each.output.path) {
			each.output.path =
				list.length === 1
					? outputDirectory
					: path.join(outputDirectory, `${index}`);
		}
		each.infrastructureLogging = { level: "none" };
	}
	/** @type {WeakRef<Compiler | Compilation>[]} */
	const all = [];
	/** @type {WeakRef<Compilation>[]} */
	const previous = [];
	/** @type {WeakRef<Compilation>[]} */
	const current = [];
	/** @type {Compiler | MultiCompiler} */
	let compiler;
	try {
		if (list.length === 1) compiler = webpack(list[0]);
		else compiler = webpack(list);
	} catch (_err) {
		// an invalid configuration is the case's subject: nothing was built
		return { previous, all };
	}
	/**
	 * @param {Compilation} compilation a build's compilation
	 */
	const track = (compilation) => {
		const ref = new WeakRef(compilation);
		all.push(ref);
		current.push(ref);
	};
	for (const each of "compilers" in compiler
		? compiler.compilers
		: [compiler]) {
		all.push(new WeakRef(each));
		each.hooks.thisCompilation.tap("LeakConfigCases", track);
	}
	await run(compiler);
	previous.push(...current.splice(0));
	await run(compiler);
	await close(compiler);
	return { previous, all };
};

describe("LeakConfigCases", () => {
	if (typeof global.gc !== "function") {
		it("needs --expose-gc", () => {
			throw new Error("run with node --expose-gc, as `yarn test:base` does");
		});

		return;
	}
	for (const category of fs.readdirSync(casesPath).sort()) {
		const categoryDirectory = path.join(casesPath, category);
		if (!fs.statSync(categoryDirectory).isDirectory()) continue;

		describe(category, () => {
			for (const testName of fs.readdirSync(categoryDirectory).sort()) {
				const testDirectory = path.join(categoryDirectory, testName);
				if (!fs.existsSync(path.join(testDirectory, "webpack.config.js"))) {
					continue;
				}
				if (filter && !filter.test(`${category}/${testName}`)) continue;
				const filterPath = path.join(testDirectory, "test.filter.js");
				if (
					fs.existsSync(filterPath) &&
					!require(filterPath)({ name: "LeakConfigCases" })
				) {
					continue;
				}

				it(`${testName} frees every compiler and compilation`, async () => {
					const outputDirectory = path.join(
						__dirname,
						"js",
						"LeakConfigCases",
						category,
						testName
					);
					rimraf.sync(outputDirectory);
					const { previous, all } = await buildTwice(
						testDirectory,
						outputDirectory
					);
					await collect(all);
					// `LEAK_SNAPSHOTS=<dir>` keeps a heap snapshot of each case that leaks;
					// it is taken before any `deref()`, which keeps its target for the job
					const snapshot =
						process.env.LEAK_SNAPSHOTS &&
						require("v8").writeHeapSnapshot(
							path.join(
								process.env.LEAK_SNAPSHOTS,
								`${category}-${testName}.heapsnapshot`
							)
						);
					if (snapshot && all.every((ref) => ref.deref() === undefined)) {
						fs.unlinkSync(snapshot);
					}
					// A rebuild must not keep the build before it.
					expect(
						previous.filter((ref) => ref.deref() !== undefined)
					).toHaveLength(0);
					// Once closed, nothing of the compiler is kept.
					expect(all.filter((ref) => ref.deref() !== undefined)).toHaveLength(
						0
					);
				}, 120000);
			}
		});
	}
});
