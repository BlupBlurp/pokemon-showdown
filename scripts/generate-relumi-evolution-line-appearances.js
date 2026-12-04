#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { Dex, toID } = require("../dist/sim/dex");
const { getRelumiRepoRoot } = require("./lib/relumi-paths");
const { readYaml, extractIndexedNames } = require("./lib/relumi-game-files");
const { buildSpeciesIdByMonsForm } = require("./lib/relumi-species-mapping");
const { FORM_NUMBER_SPECIES_OVERRIDES } = require("./lib/relumi-pokedex-overrides");

const ROOT = getRelumiRepoRoot();
const GAME_FILES_DIR = path.join(ROOT, "game-files");
const OUTPUT_PATH = path.join(
	ROOT,
	"scripts",
	"dev-utility",
	"relumi-evolution-line-trainer-appearances.csv"
);
// Compiled map data (sibling pkmnmap4-relumi checkout) records which teams are
// alternatives rather than separate trainers.
const GAME_DATA_PATH = process.env.RELUMI_GAME_DATA || path.join(
	ROOT,
	"..",
	"..",
	"pkmnmap4-relumi",
	"gamedata",
	"compiled",
	"game-data.json"
);
// The asset ships three stacked revisions of the same 2,000 row table and pads
// the first one with repeated Volkner rows; only the mod's trainer rows fight.
const LIVE_TRAINER_ROWS = 1110;

const dex = Dex.mod("gen8relumi");

const PIKACHU_CAP_FORMES = new Set([
	"original",
	"hoenn",
	"sinnoh",
	"unova",
	"kalos",
	"alola",
	"partner",
	"world",
]);

const ITEM_FORME_BASES = new Set(["Arceus", "Silvally", "Genesect"]);
const UNFLAGGED_BATTLE_FORMES = new Set(["eternatuseternamax"]);

function readFormatBanlist(source, name) {
	const start = source.indexOf(`const ${name} = [`);
	const end = source.indexOf("] as const;", start);
	if (start < 0 || end < 0) {
		throw new Error(`Could not find ${name} in config/formats.ts`);
	}
	const block = source.slice(start, end);
	return new Set([...block.matchAll(/"([^"]+)"/g)].map(match => toID(match[1])));
}

function isBattleForm(species) {
	if (!species.forme) return false;
	if (species.isMega || species.isPrimal || species.battleOnly) return true;
	if (species.forme === "Gmax") return true;
	if (ITEM_FORME_BASES.has(species.baseSpecies)) return true;
	return UNFLAGGED_BATTLE_FORMES.has(species.id);
}

function isCosmeticForm(species) {
	if (!species.forme || species.baseSpecies === species.name) return false;
	if (isBattleForm(species)) return false;
	const base = dex.species.get(species.baseSpecies);
	if (!base.exists) return false;
	if (species.types.join() !== base.types.join()) return false;
	const stats = Object.keys(base.baseStats).map(stat => species.baseStats[stat]).join();
	if (stats !== Object.values(base.baseStats).join()) return false;
	const abilities = value => JSON.stringify(Object.entries(value.abilities).sort());
	return abilities(species) === abilities(base);
}

// Battle only and cosmetic formes count towards their base species
function entrySpecies(species) {
	if (isBattleForm(species) || isCosmeticForm(species)) {
		const base = dex.species.get(species.baseSpecies);
		if (base.exists) return base;
	}
	return species;
}

function isRelumiLegal(species, baseBanlist, gen9Unban) {
	if (species.isNonstandard === "CAP" || species.isNonstandard === "Custom") return false;
	if (species.isNonstandard === "Future" && !gen9Unban.has(species.id)) return false;
	if (species.isNonstandard && !["Past", "Future"].includes(species.isNonstandard)) return false;
	if (baseBanlist.has(species.id)) return false;
	if (species.isMega || species.placeholderFor) return false;
	if (/(?:Tera|Terastal|Stellar)$/.test(species.forme || "")) return false;
	if (species.baseSpecies === "Pikachu" &&
		PIKACHU_CAP_FORMES.has((species.forme || "").toLowerCase())) return false;
	return true;
}

function lineRoot(species) {
	let root = species;
	const seen = new Set([root.id]);
	while (root.prevo) {
		const prevo = dex.species.get(root.prevo);
		if (!prevo.exists || seen.has(prevo.id)) break;
		seen.add(prevo.id);
		root = prevo;
	}
	return root.id;
}

function resolveSpecies(monsNo, formNo, speciesIdByMonsForm) {
	const overrides = FORM_NUMBER_SPECIES_OVERRIDES[monsNo];
	if (overrides && overrides[formNo]) {
		const species = dex.species.get(overrides[formNo]);
		return species.exists ? species : null;
	}
	const id = speciesIdByMonsForm.get(`${monsNo}_${formNo}`) ||
		speciesIdByMonsForm.get(`${monsNo}_0`);
	return id ? dex.species.get(id) : null;
}

// Maps each trainer team entry (`ID`) to its six-slot team signature. Two rows
// with the same roster still count as two teams; they are separate battles.
function collectTeams(trainerRows) {
	const teams = new Map();
	for (const row of trainerRows) {
		const id = Number(row.ID);
		if (!id || id >= LIVE_TRAINER_ROWS) continue;
		const slots = [];
		for (let slot = 1; slot <= 6; slot++) {
			const monsNo = Number(row[`P${slot}MonsNo`] || 0);
			const formNo = Number(row[`P${slot}FormNo`] || 0);
			slots.push(monsNo ? `${monsNo}.${formNo}` : "");
		}
		const signature = slots.join(",");
		if (!signature.replace(/,/g, "")) continue;
		teams.set(id, signature);
	}
	return teams;
}

/**
 * Trainer rows the player can go a whole run without meeting: Dawn/Lucas
 * teams picked from the player's gender and starter, the rival's starter
 * teams, and the pools a boss draws one team from.
 */
function loadConditionalTeamIds() {
	let data;
	try {
		data = JSON.parse(fs.readFileSync(GAME_DATA_PATH, "utf8"));
	} catch (err) {
		throw new Error(`Could not read ${GAME_DATA_PATH}: ${err.message}`);
	}
	const conditionalById = new Map();
	const stray = [];
	for (const group of data.trainerGroups || []) {
		const chosenByPlayer = group.rivalFamily === "dawn-lucas" || group.rivalFamily === "cedric";
		const randomPool = group.teams.length > 1 &&
			group.teams.every(team => /^Random Team \d+$/.test(team.label || ""));
		const conditional = chosenByPlayer || randomPool;
		for (const team of group.teams) {
			if (team.id >= LIVE_TRAINER_ROWS) stray.push(team.id);
			// A team some fixed battle also fields is never missable.
			conditionalById.set(team.id, (conditionalById.get(team.id) ?? true) && conditional);
		}
	}
	if (stray.length) {
		throw new Error(
			`Trainer ids past LIVE_TRAINER_ROWS (${LIVE_TRAINER_ROWS}): ${stray.slice(0, 5).join(", ")}`
		);
	}
	return new Set([...conditionalById].filter(([, conditional]) => conditional).map(([id]) => id));
}

function indexTeams(teams, speciesIdByMonsForm) {
	const teamsByEntry = new Map();
	for (const [teamId, signature] of teams) {
		const entryIds = new Set();
		for (const slot of signature.split(",")) {
			if (!slot) continue;
			const [monsNo, formNo] = slot.split(".").map(Number);
			const species = resolveSpecies(monsNo, formNo, speciesIdByMonsForm);
			if (species) entryIds.add(entrySpecies(species).id);
		}
		for (const id of entryIds) {
			if (!teamsByEntry.has(id)) teamsByEntry.set(id, new Set());
			teamsByEntry.get(id).add(teamId);
		}
	}
	return teamsByEntry;
}

function csvField(value) {
	const text = String(value);
	return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function main() {
	const formatsSource = fs.readFileSync(path.join(ROOT, "config", "formats.ts"), "utf8");
	const baseBanlist = readFormatBanlist(formatsSource, "RELUMI_BASE_BANLIST");
	const gen9Unban = readFormatBanlist(formatsSource, "RELUMI_GEN9_UNBANLIST");

	const personalRows = readYaml(path.join(GAME_FILES_DIR, "PersonalTable.asset")).Personal || [];
	const monsNames = extractIndexedNames(
		readYaml(path.join(GAME_FILES_DIR, "english_ss_monsname.asset")).labelDataArray || []
	);
	const speciesIdByMonsForm = buildSpeciesIdByMonsForm(personalRows, monsNames, dex);

	const trainerRows = readYaml(path.join(GAME_FILES_DIR, "TrainerTable.asset")).TrainerPoke || [];
	const teams = collectTeams(trainerRows);
	const missableTeams = loadConditionalTeamIds();
	const teamsByEntry = indexTeams(teams, speciesIdByMonsForm);

	const families = new Map();
	for (const species of dex.species.all()) {
		if (!species.exists) continue;
		if (!species.gen) continue;
		const entry = entrySpecies(species);
		const root = lineRoot(entry);
		if (!families.has(root)) families.set(root, new Map());
		families.get(root).set(entry.id, entry);
	}

	const entries = [];
	for (const [root, memberMap] of families) {
		const members = [...memberMap.values()]
			.sort((a, b) => a.num - b.num || a.name.localeCompare(b.name));
		if (!members.some(member => isRelumiLegal(member, baseBanlist, gen9Unban))) continue;
		const lineTeams = new Set();
		for (const member of members) {
			for (const team of teamsByEntry.get(member.id) || []) lineTeams.add(team);
		}
		const missable = [...lineTeams].filter(teamId => missableTeams.has(teamId)).length;
		entries.push({
			name: dex.species.get(root).name,
			count: lineTeams.size,
			missable,
			perSpecies: members.length > 1
				? members.map(member =>
					`${member.name} (${(teamsByEntry.get(member.id) || new Set()).size})`
				).join("; ")
				: "",
		});
	}
	// A team the player can miss shouldn't lift a line in the ranking, so order
	// by appearances that any playthrough is guaranteed to meet.
	entries.sort((a, b) =>
		(a.count - a.missable) - (b.count - b.missable) ||
		a.count - b.count ||
		a.name.localeCompare(b.name)
	);

	const lines = ["Evolution Line,Distinct Teams,Missable Teams,Species Counts"];
	for (const entry of entries) {
		lines.push([
			csvField(entry.name),
			entry.count,
			entry.missable,
			csvField(entry.perSpecies),
		].join(","));
	}
	fs.writeFileSync(OUTPUT_PATH, `${lines.join("\n")}\n`, "utf8");

	const missing = entries.filter(entry => entry.count === 0).length;
	const onlyMissable = entries.filter(entry => entry.count > 0 && entry.count === entry.missable).length;
	console.log(`Wrote ${path.relative(ROOT, OUTPUT_PATH)}`);
	console.log(`${entries.length} lines (${missing} with no appearances), ${teams.size} distinct teams`);
	console.log(`${missableTeams.size} missable teams, ${onlyMissable} lines only appear in missable teams`);
}

try {
	main();
} catch (err) {
	console.error(err);
	process.exit(1);
}
