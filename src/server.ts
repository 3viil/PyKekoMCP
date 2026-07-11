#!/usr/bin/env node
// PyKekoMCP — an MCP server that drives a running PyKeko (Moorhen-based Coot) desktop app.
//
// Transport: the PyKeko Electron app runs a localhost HTTP control server
// (token-auth) and writes its {port, token} to ~/.moorhen-mcp/control-<vitePort>.json.
// Each tool here POSTs {token, verb, args} to that endpoint; the wrapper forwards to the
// in-page MoorhenControlBridge (which calls window.MoorhenControlApi) and returns the result.
// "screenshot" is served by the wrapper itself via webContents.capturePage.
//
// Target which app: MOORHEN_VITE_PORT (default 5173; 5174 = PyKekoDev).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VITE_PORT = process.env.MOORHEN_VITE_PORT || "5173";
const CONTROL_FILE =
  process.env.MOORHEN_CONTROL_FILE ||
  path.join(os.homedir(), ".moorhen-mcp", `control-${VITE_PORT}.json`);

function loadCfg(): { port: number; token: string; title?: string } {
  try {
    return JSON.parse(fs.readFileSync(CONTROL_FILE, "utf8"));
  } catch (e) {
    throw new Error(
      `Moorhen control file not found at ${CONTROL_FILE}. Is the Moorhen app (vite port ${VITE_PORT}) running with control enabled?`
    );
  }
}

async function invoke(verb: string, args: any[] = []): Promise<any> {
  const cfg = loadCfg();
  let r: Response;
  try {
    r = await fetch(`http://127.0.0.1:${cfg.port}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: cfg.token, verb, args }),
    });
  } catch (e: any) {
    throw new Error(`Cannot reach the Moorhen control server on 127.0.0.1:${cfg.port} — is the app running? (${e?.message || e})`);
  }
  const j: any = await r.json();
  if (!j.ok) throw new Error(j.error || "Moorhen control error");
  return j.result;
}

const ok = (data: any) => ({
  content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});

const server = new McpServer({ name: "moorhen-mcp", version: "0.1.0" });

server.tool("moorhen_get_state", "List loaded molecules and maps (with atom counts) and the active map.", {}, async () => ok(await invoke("getState")));

server.tool(
  "moorhen_load_coordinates",
  "Load a structure into Moorhen from a local file path or a PDB accession id.",
  {
    path: z.string().optional().describe("Local path to a .pdb/.cif/.ent file"),
    pdbId: z.string().optional().describe("4-character PDB id, e.g. 1crn (fetched from RCSB)"),
    name: z.string().optional().describe("Display name for the molecule"),
  },
  async ({ path: p, pdbId, name }) => {
    let content: string;
    let nm = name;
    if (p) {
      content = fs.readFileSync(p, "utf8");
      nm = nm || path.basename(p);
    } else if (pdbId) {
      const res = await fetch(`https://files.rcsb.org/download/${pdbId}.pdb`);
      if (!res.ok) throw new Error(`Fetching PDB ${pdbId} failed: HTTP ${res.status}`);
      content = await res.text();
      nm = nm || pdbId;
    } else {
      throw new Error("Provide either 'path' or 'pdbId'.");
    }
    return ok(await invoke("loadCoordsFromString", [content, nm]));
  }
);

server.tool(
  "moorhen_load_map",
  "Load a map from a local .mtz (reflections; auto structure factors) or .ccp4/.map/.mrc file, and set it as the active (refinement) map.",
  {
    path: z.string().describe("Local path to a .mtz/.ccp4/.map/.mrc file"),
    name: z.string().optional(),
    isDifference: z.boolean().optional().describe("For .ccp4/.map/.mrc: treat as a difference map"),
    columns: z
      .object({ F: z.string().optional(), PHI: z.string().optional(), isDifference: z.boolean().optional() })
      .optional()
      .describe("For .mtz: column labels (default FWT/PHWT)"),
  },
  async ({ path: p, name, isDifference, columns }) => {
    const b64 = fs.readFileSync(p).toString("base64");
    const nm = name || path.basename(p);
    if (p.toLowerCase().endsWith(".mtz")) return ok(await invoke("loadMapFromMtz", [b64, nm, columns]));
    return ok(await invoke("loadMapFromCcp4", [b64, nm, !!isDifference]));
  }
);

server.tool("moorhen_go_to_residue", "Recenter the 3D view on a residue/atom CID (e.g. //A/45 or /1/A/45/CA).", { cid: z.string(), molNo: z.number().optional() }, async ({ cid, molNo }) => ok(await invoke("goToResidue", [cid, molNo])));

server.tool(
  "moorhen_refine",
  "Real-space refine around a residue CID. mode: SINGLE | TRIPLE | SPHERE | CHAIN | ALL. Requires an active map.",
  { cid: z.string(), mode: z.enum(["SINGLE", "TRIPLE", "SPHERE", "CHAIN", "ALL"]).optional(), molNo: z.number().optional() },
  async ({ cid, mode, molNo }) => ok(await invoke("refine", [cid, mode || "TRIPLE", molNo]))
);

server.tool("moorhen_auto_fit_rotamer", "Auto-fit a residue's rotamer to density (CID e.g. //A/45). Requires an active map.", { cid: z.string(), molNo: z.number().optional() }, async ({ cid, molNo }) => ok(await invoke("autoFitRotamer", [cid, molNo])));

server.tool("moorhen_flip_peptide", "Flip the peptide bond at an atom CID (e.g. //A/45/CA).", { cid: z.string(), molNo: z.number().optional() }, async ({ cid, molNo }) => ok(await invoke("flipPeptide", [cid, molNo])));

server.tool("moorhen_add_terminal_residue", "Add a terminal residue at a residue CID. Requires an active map.", { cid: z.string(), molNo: z.number().optional() }, async ({ cid, molNo }) => ok(await invoke("addTerminalResidue", [cid, molNo])));

server.tool("moorhen_add_waters", "Auto-add waters into positive density peaks. Requires an active map.", { molNo: z.number().optional() }, async ({ molNo }) => ok(await invoke("addWaters", [molNo])));

server.tool("moorhen_delete", "Delete atoms matching a literal CID (e.g. /1/A/45/* deletes residue 45 of chain A).", { cid: z.string(), molNo: z.number().optional() }, async ({ cid, molNo }) => ok(await invoke("deleteCid", [cid, molNo])));

server.tool("moorhen_set_active_map", "Set which loaded map (by molNo) is active for refinement.", { mapMolNo: z.number() }, async ({ mapMolNo }) => ok(await invoke("setActiveMap", [mapMolNo])));

server.tool("moorhen_undo", "Undo the last edit on a molecule.", { molNo: z.number().optional() }, async ({ molNo }) => ok(await invoke("undo", [molNo])));
server.tool("moorhen_redo", "Redo the last undone edit on a molecule.", { molNo: z.number().optional() }, async ({ molNo }) => ok(await invoke("redo", [molNo])));

server.tool("moorhen_screenshot", "Capture a PNG screenshot of the current Moorhen 3D view.", {}, async () => {
  const r = await invoke("screenshot");
  return { content: [{ type: "image" as const, data: r.png, mimeType: "image/png" }] };
});

server.tool(
  "moorhen_run_dimple",
  "Spawn CCP4's dimple auto-pipeline (rigid-body / MR + restrained refinement + optional ligand fit) end-to-end. Inputs: model PDB path, MTZ path, optional ligand CIF path or SMILES. Refined model lands at <outDir>/final.pdb and is loaded back into PyKeko automatically. Typical runtime 2-10 minutes; progress streams to the in-app log console. Requires CCP4 installed locally.",
  {
    modelPath: z.string().describe("Absolute path to the input PDB (or mmCIF) model."),
    mtzPath: z.string().describe("Absolute path to the MTZ with observed structure factors."),
    ligandCifPath: z.string().optional().describe("Absolute path to a ligand chem_comp CIF; dimple will fit it into the strongest Fo-Fc blob."),
    smiles: z.string().optional().describe("Alternative to ligandCifPath — dimple generates the dict from this SMILES."),
    outDir: z.string().optional().describe("Output directory (default: <mtz_dir>/dimple_<model_basename>)."),
    restrCycles: z.number().optional().describe("Restrained refinement cycles (default 8)."),
    mrThreshold: z.number().optional().describe("R-factor threshold above which dimple switches to molecular replacement (default 0.4)."),
  },
  async (a) => {
    const r: any = await invoke("runDimple", [{
      modelPath: a.modelPath, mtzPath: a.mtzPath,
      ligandCifPath: a.ligandCifPath ?? null,
      smiles: a.smiles ?? null,
      outDir: a.outDir ?? null,
      restrCycles: a.restrCycles,
      mrThreshold: a.mrThreshold,
    }]);
    // Strip the giant PDB text from the returned blob — the caller can read the file.
    if (r?.finalPdbText) r.finalPdbText = `(${r.finalPdbText.length} chars — read from ${r.finalPdb})`;
    return ok(r);
  }
);

server.tool(
  "moorhen_eval",
  "Evaluate JavaScript inside the PyKeko renderer's global scope and return a printable summary of the result. " +
    "Scope is the renderer (window, document, MoorhenControlApi, all loaded React/Redux state) — same access as Chrome DevTools, " +
    "NO main-process / Node / fs access. Use this to introspect live state, test hypotheses, drive the bridge directly. " +
    "Single expressions (e.g. `MoorhenControlApi.listMolecules?.()`) and statement blocks (e.g. `const m = ...; m.atomCount`) " +
    "both work; `await` is supported. The returned `repr` is a JSON-stringified, depth- and length-capped summary " +
    "(`undefined` for void, the value itself for primitives, type-tagged + key-listed object skeleton for objects). " +
    "Errors come back as `kind: 'error'` with the stack in `error`.",
  { src: z.string().describe("JS source to evaluate") },
  async ({ src }) => {
    const r: any = await invoke("evalJs", [src]);
    if (!r?.ok) return ok({ kind: "error", error: r?.error || "unknown error" });
    return ok({ kind: r.kind, repr: r.repr });
  }
);

server.tool(
  "moorhen_set_cwd",
  "Change PyKeko's active working directory. Files saved by PyKeko's in-app save handlers (covalent link, save-text-file, save-augmented-cif, native save-dialog defaults) all route to this directory after the change. Accepts ~, $VAR, and relative paths.",
  { path: z.string().describe("Target directory. ~/foo and relative paths are resolved against the current cwd.") },
  async ({ path: p }) => {
    const r: any = await invoke("setCwd", [p]);
    if (!r?.ok) return ok({ ok: false, error: r?.error || "unknown error" });
    return ok({ ok: true, cwd: r.cwd });
  }
);

server.tool(
  "moorhen_get_cwd",
  "Get PyKeko's current active working directory and the directory it was originally launched from.",
  {},
  async () => ok(await invoke("getCwd"))
);

server.tool(
  "moorhen_declare_covalent_link",
  "Declare a covalent link between a Cys SG atom and a ligand carbon (Cβ). Loads the link CIF into Coot, writes a _struct_conn row to the augmented mmCIF, downloads it (for refmacat), and applies the mod2 to the in-viewer ligand chem_comp so bond orders reflect the post-reaction state. Registry has 14 entries across F1-F6 chemistries (e.g. CYS-YNA-post, CYS-ACR-pre-terminal, CYS-CAA-pre, CYS-EPX-pre, CYS-MAL-pre, CYS-RVC-pre).",
  {
    sgCid: z.string().describe("Short-form CID of the Cys SG atom (e.g. //A/481/SG)"),
    cbCid: z.string().describe("Short-form CID of the ligand Cβ atom (e.g. //A/801/C19)"),
    linkId: z.string().describe("Registry entry id from cov-links/index.json (e.g. CYS-ACR-pre-terminal, CYS-YNA-post, CYS-CAA-pre)"),
    molNo: z.number().optional().describe("Molecule molNo containing both Cys and ligand (default: first loaded molecule)"),
    download: z.boolean().optional().describe("Trigger browser download of the augmented mmCIF (default true)"),
  },
  async ({ sgCid, cbCid, linkId, molNo, download }) =>
    ok(await invoke("declareCovalentLink", [sgCid, cbCid, linkId, molNo, download ?? true]))
);

// ============================================================================
// PyKeko v0.3.x verbs — selection algebra, interactions, symmetry, saved
// selections, PyMOL/session/refmac. Previously callable only through
// `moorhen_eval`; wrapped here for typed schemas + first-class discovery.
// ============================================================================

server.tool(
  "moorhen_run_pymol",
  "Run a PyMOL-syntax script through PyKeko's in-app translator (same code path as the Interactive Scripting modal in PyMOL mode). Multi-line scripts and `;`-joined commands both work. Supports colour rules, show/hide, selection algebra as arguments, saved selections by name. Returns { ok, error? }.",
  { script: z.string().describe("PyMOL script (single line or multi-line). Example: `color red, resn 6ZN; show sticks, byres polymer within 5 of resn 6ZN`") },
  async ({ script }) => ok(await invoke("runPymol", [script]))
);

server.tool(
  "moorhen_run_js",
  "Run a JavaScript script (multi-statement supported) through the same code path as `moorhen_eval`. Kept separate so callers can distinguish 'user is scripting the app' from 'user is introspecting state'. Returns the same summary shape as moorhen_eval.",
  { script: z.string().describe("JavaScript source. `await` is supported.") },
  async ({ script }) => {
    const r: any = await invoke("runJs", [script]);
    if (!r?.ok) return ok({ kind: "error", error: r?.error || "unknown error" });
    return ok({ kind: r.kind, repr: r.repr });
  }
);

server.tool(
  "moorhen_evaluate_selection",
  "Evaluate a selection-algebra expression against loaded molecules. Grammar: chain/resi/resn/name/elem, byres/byobj, within R of, saved-name references, and/or/not/parens, chemical class predicates (polymer/organic/solvent/water/metals/hydro/protein/nucleic). Returns { ok, count, cids } — count is atom-level, cids is coalesced residue-level for scripting.",
  {
    expression: z.string().describe("Selection expression, e.g. `byres polymer within 5 of resn 6ZN` or `chain A and resi 100-200 and elem C`"),
    savedSelections: z.record(z.string()).optional().describe("Override the app's saved-selection map. Default: use the app's current saved selections."),
  },
  async ({ expression, savedSelections }) => ok(await invoke("evaluateSelection", [expression, savedSelections]))
);

server.tool(
  "moorhen_set_selection",
  "Persist a named selection (like PyMOL's `select`). Overwrites if the name already exists. Name must match `[A-Za-z_][A-Za-z0-9_]*`. Expression is validated by parsing + evaluating against the current saved-selection map (so references to other saved names resolve).",
  {
    name: z.string().describe("Bare identifier — starts with letter/underscore, contains letters/digits/underscore."),
    expression: z.string().describe("Selection expression to save."),
    note: z.string().optional().describe("Free-text note attached to the saved selection."),
  },
  async ({ name, expression, note }) => ok(await invoke("setSelection", [name, expression, note]))
);

server.tool(
  "moorhen_delete_selection",
  "Remove a named saved selection.",
  { name: z.string().describe("Saved-selection name to remove.") },
  async ({ name }) => ok(await invoke("deleteSelection", [name]))
);

server.tool(
  "moorhen_list_selections",
  "Return the current saved-selection map. Shape: { ok, selections: { name → { name, expression, note? } } }.",
  {},
  async () => ok(await invoke("listSelections"))
);

server.tool(
  "moorhen_show_interactions",
  "Draw interaction overlays (hydrogen bonds, salt bridges, disulfides, clashes) between atoms of loaded molecules. Optional `selection` restricts detection to atoms matching that selection-algebra expression (e.g. scope to a binding pocket). Returns { ok, counts: { hbond, salt, disulfide, clash } }.",
  {
    types: z.array(z.enum(["hbond", "salt", "disulfide", "clash"])).optional().describe("Which interaction types to detect. Default: all four."),
    selection: z.string().optional().describe("Selection expression scoping the detection (e.g. `byres polymer within 6 of organic`). Default: all atoms."),
  },
  async ({ types, selection }) => ok(await invoke("showInteractions", [{ types, selection }]))
);

server.tool(
  "moorhen_hide_interactions",
  "Remove interaction overlays. Pass a subset to hide only some types.",
  { types: z.array(z.enum(["hbond", "salt", "disulfide", "clash"])).optional() },
  async ({ types }) => ok(await invoke("hideInteractions", [types]))
);

server.tool(
  "moorhen_show_cell",
  "Draw the unit cell box for the active (or specified) molecule.",
  { molNo: z.number().optional() },
  async ({ molNo }) => ok(await invoke("showCell", [molNo]))
);

server.tool(
  "moorhen_hide_cell",
  "Remove the unit-cell box overlay.",
  {},
  async () => ok(await invoke("hideCell"))
);

server.tool(
  "moorhen_show_symmetry",
  "Draw sym-mate Cα traces of every spacegroup operator whose transformed model falls within `radius` Å of the rotation centre. Defaults: radius=15 (increase to ~50-100 Å for large cells — e.g. 5L0E's C 1 2 1 has nearest mates ~90 Å away). Returns { ok, spacegroup, matesShown, traceSegments, mates: [...] }.",
  {
    radius: z.number().optional().describe("Search radius in Å (default 15)."),
    molNo: z.number().optional(),
  },
  async ({ radius, molNo }) => ok(await invoke("showSymmetry", [{ radius, molNo }]))
);

server.tool(
  "moorhen_hide_symmetry",
  "Remove sym-mate trace overlays.",
  {},
  async () => ok(await invoke("hideSymmetry"))
);

server.tool(
  "moorhen_get_cell_info",
  "Return spacegroup name + unit cell parameters {a,b,c,α,β,γ} for the active (or specified) molecule.",
  { molNo: z.number().optional() },
  async ({ molNo }) => ok(await invoke("getCellInfo", [molNo]))
);

server.tool(
  "moorhen_get_session_blob",
  "Serialise the current PyKeko session (moleculeData, mapData, viewData, vectorData, overlay2dData, pykekoSavedSelections, pykekoUiState) — the same bytes a `.pykeko` file would contain, decoded to a JSON-safe object. Use for scripted inspection without triggering a native save dialog. `includeAdditionalMapData=false` (default) leaves out raw MTZ payloads for a leaner read.",
  { includeAdditionalMapData: z.boolean().optional() },
  async ({ includeAdditionalMapData }) => ok(await invoke("getSessionBlob", [includeAdditionalMapData ?? false]))
);

server.tool(
  "moorhen_round_trip_session",
  "Encode the current session to protobuf bytes and decode them back in-process — proves the save→load round-trip preserves reps, colour rules, saved selections without touching disk. Returns { ok, byteLen, pre, post } with parallel field summaries.",
  {},
  async () => ok(await invoke("roundTripSession"))
);

server.tool(
  "moorhen_run_refmacat",
  "Spawn refmac5 to refine a covalent-linked model against an MTZ. Desktop-only (uses the __moorhenControl IPC bridge). Typical use: after moorhen_declare_covalent_link, take savedCifPath + savedLinkCifPath, ask the user for their MTZ, call this. Returns refined model paths + refmac log tail.",
  {
    modelCifPath: z.string().describe("Absolute path to the input mmCIF (augmented with _struct_conn)."),
    mtzPath: z.string().describe("Absolute path to the MTZ."),
    linkCifPath: z.string().optional().describe("Absolute path to the link CIF (chem_link + mod definitions). Optional; refmac auto-detects covalent bonds via <2Å proximity if omitted, but this often misses the intended link — always pass the link CIF for covalent refinements."),
    nCycles: z.number().optional().describe("Refinement cycles (default 5)."),
    outDir: z.string().optional().describe("Output directory (default: dir of modelCifPath)."),
  },
  async ({ modelCifPath, mtzPath, linkCifPath, nCycles, outDir }) =>
    ok(await invoke("runRefmacat", [modelCifPath, mtzPath, linkCifPath, nCycles, outDir]))
);

server.tool(
  "moorhen_run_find_ligand",
  "Spawn CCP4's `findligand` (Coot 0.9 desktop's ligand-fit) to search a map for ligand-shaped density blobs. Replacement for Coot 1.x's WASM `fit_ligand` which returns empty vectors regardless of inputs (v0.2.42 diagnosis). Returns fitted-ligand PDB paths + cluster scores.",
  {
    modelPath: z.string().describe("Absolute path to the input protein PDB."),
    ligandCifPath: z.string().describe("Absolute path to the ligand chem_comp CIF."),
    mtzPath: z.string().describe("Absolute path to the difference-map MTZ."),
    outDir: z.string().optional(),
  },
  async ({ modelPath, ligandCifPath, mtzPath, outDir }) =>
    ok(await invoke("runFindLigand", [{ modelPath, ligandCifPath, mtzPath, outDir: outDir ?? null }]))
);

server.tool(
  "moorhen_pick_mtz_file",
  "Open a native MTZ picker dialog. Returns { ok, path } | { canceled } | { ok: false, error }. Pairs with moorhen_run_refmacat / moorhen_run_find_ligand.",
  {},
  async () => ok(await invoke("pickMtzFile"))
);

server.tool(
  "moorhen_run_shell",
  "Execute a shell command in PyKeko's active cwd, with ~/.zshrc (or ~/.bashrc) explicitly sourced. Same eval semantics as the in-app REPL's `!` prefix. tty-requiring commands (vim/less/ssh/htop) refused with an 'open Terminal' warning.",
  { command: z.string().describe("Shell command to run. Interpreted by $SHELL -lc.") },
  async ({ command }) => ok(await invoke("runShell", [command]))
);

server.tool(
  "moorhen_set_env",
  "Set an environment variable in PyKeko's process. Persists across subsequent shell/refmac/dimple invocations from the app.",
  {
    name: z.string(),
    value: z.string().describe("Value; $VAR expansion runs through a shell subshell first."),
  },
  async ({ name, value }) => ok(await invoke("setEnv", [name, value]))
);

server.tool(
  "moorhen_cwd_stack",
  "Return the current pushd/popd directory stack.",
  {},
  async () => ok(await invoke("cwdStack"))
);

const transport = new StdioServerTransport();
await server.connect(transport);
