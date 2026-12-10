// Patches @github/copilot-sdk/dist/session.js to use 'vscode-jsonrpc/node.js'
// instead of 'vscode-jsonrpc/node' only when vscode-jsonrpc has no package
// exports map (v8.x). Starting in v10.0.0, vscode-jsonrpc defines an exports
// map exposing './node' (and not './node.js'), where rewriting breaks ESM.
const fs = require("fs");
const path = require("path");

const target = path.resolve(
  process.cwd(),
  "node_modules/@github/copilot-sdk/dist/session.js"
);

function vscodeJsonrpcHasExports(startDir) {
  let dir = startDir;
  while (true) {
    const pkgPath = path.join(
      dir,
      "node_modules",
      "vscode-jsonrpc",
      "package.json"
    );
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      return Boolean(pkg.exports);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

try {
  if (!vscodeJsonrpcHasExports(path.dirname(target))) {
    const original = fs.readFileSync(target, "utf8");
    const patched = original.replace(
      'from "vscode-jsonrpc/node"',
      'from "vscode-jsonrpc/node.js"'
    );
    if (original !== patched) {
      fs.writeFileSync(target, patched);
      console.log(
        "Patched @github/copilot-sdk/dist/session.js (vscode-jsonrpc ESM fix)"
      );
    }
  }
} catch (_) {
  // Non-fatal: file may not exist in all environments
}

// Heals @github/copilot/definitions/ when it is missing after an
// `npm install -g --install-links` run. That flag uses a stricter tar
// extractor that fails to create the directory before writing files into it,
// producing TAR_ENTRY_ERROR ENOENT warnings and leaving the dir absent.
const copilotPkg = path.resolve(
  process.cwd(),
  "node_modules/@github/copilot/package.json"
);
const defsDir = path.resolve(
  process.cwd(),
  "node_modules/@github/copilot/definitions"
);

try {
  // SDK 1.0.13+ embeds the native server in platform-specific SDK packages and
  // no longer installs @github/copilot. The healing path only applies to the
  // older package layout.
  if (fs.existsSync(copilotPkg) && !fs.existsSync(defsDir)) {
    const { execSync } = require("child_process");
    const version = JSON.parse(fs.readFileSync(copilotPkg, "utf8")).version;
    console.log(
      `@github/copilot/definitions/ missing - healing (v${version}).`
    );
    execSync(
      `npm install --no-save --no-install-links --no-fund --no-audit --prefix="${process.cwd()}" "@github/copilot@${version}"`,
      { stdio: "pipe" }
    );
    console.log("Healed @github/copilot/definitions/");
  }
} catch (_) {
  // Non-fatal: warn and move on; user can re-run without --install-links
  console.warn(
    "Could not heal @github/copilot/definitions/. Re-install without --install-links:\n" +
      "   npm install -g github:Rubiss-Projects/ai-assistant"
  );
}
