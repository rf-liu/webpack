"use strict";

// An entry for `tooling/ironclad/instrument.js --run`: it builds the config
// cases `IRONCLAD_CASES` matches in one instrumented process, so what outlives
// the builds is what webpack leaks. Only builds run; bundles never execute.

const fs = require("fs");
const os = require("os");
const path = require("path");
const prepareOptions = require("./prepareOptions");

/** @import { Compiler, Configuration } from "../../" */

const casesPath = path.join(__dirname, "..", "configCases");

/**
 * @returns {string[]} each case's directory, filtered by `IRONCLAD_CASES`
 */
const caseDirectories = () => {
	const filter = process.env.IRONCLAD_CASES
		? new RegExp(process.env.IRONCLAD_CASES)
		: null;
	/** @type {string[]} */
	const directories = [];
	for (const category of fs.readdirSync(casesPath).sort()) {
		const categoryPath = path.join(casesPath, category);
		if (!fs.statSync(categoryPath).isDirectory()) continue;
		for (const name of fs.readdirSync(categoryPath).sort()) {
			const directory = path.join(categoryPath, name);
			if (!fs.existsSync(path.join(directory, "webpack.config.js"))) continue;
			if (fs.existsSync(path.join(directory, "test.filter.js"))) continue;
			if (filter && !filter.test(`${category}/${name}`)) continue;
			directories.push(directory);
		}
	}
	return directories;
};

/**
 * @param {string} directory the case
 * @param {string} outputPath where it emits
 * @returns {Promise<void>} resolves once its compiler closed, whatever the build did
 */
const build = async (directory, outputPath) => {
	const webpack = require("../..");

	const options = await prepareOptions(
		require(path.join(directory, "webpack.config.js")),
		{ testPath: outputPath }
	);
	const list = Array.isArray(options) ? options : [options];
	for (const [index, each] of list.entries()) {
		if (!each.context) each.context = directory;
		if (!each.mode) each.mode = "production";
		if (!each.entry) each.entry = "./index.js";
		if (!each.target) each.target = "async-node";
		if (!each.output) each.output = {};
		if (!each.output.path) {
			each.output.path =
				list.length === 1 ? outputPath : path.join(outputPath, `${index}`);
		}
		if (!each.infrastructureLogging) {
			each.infrastructureLogging = { level: "none" };
		}
	}
	/** @type {Compiler} */
	let compiler;
	try {
		compiler = webpack(
			/** @type {Configuration} */ (Array.isArray(options) ? list : list[0])
		);
	} catch (_err) {
		// an invalid configuration is the case's subject: nothing was built
		return;
	}
	await new Promise((resolve) => {
		compiler.run(() => {
			compiler.close(() => resolve(undefined));
		});
	});
};

module.exports.run = async () => {
	const output = fs.mkdtempSync(path.join(os.tmpdir(), "ironclad-cases-"));
	try {
		for (const directory of caseDirectories()) {
			const name = path.relative(casesPath, directory);
			try {
				await build(directory, path.join(output, name));
			} catch (err) {
				process.stderr.write(
					`${name}: ${/** @type {Error} */ (err).message}\n`
				);
			}
		}
	} finally {
		fs.rmSync(output, { recursive: true, force: true });
	}
};
