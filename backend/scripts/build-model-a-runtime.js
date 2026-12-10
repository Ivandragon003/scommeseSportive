'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parsePatch, applyPatch } = require('diff');
const ts = require('typescript');
const { runtimeManifest } = require('./calibration-preflight');

// These are the only mixed A/C entry points. Load their ordinary dependencies from the physical incumbent
// installation (including C model/selector fingerprints and singletons). Select only the corrected A calls.
const candidateImports = {
  'index.js': new Set(['./services/PredictionService', './research/ModelAProspectiveShutdown']),
  'research/ResearchRecommendationNightly.js': new Set(['./ResearchRecommendationRuntime']),
  // Its price feed also reads double chance, which only the corrected engine can price.
  'research/ResearchRecommendationRuntime.js': new Set(['./NightlyAppPredictionService', './NightlyAStageCapture', '../services/AppPredictionOddsService']),
};

function bindIncumbentModules(built) {
  // Both predictors can run in one process. Share the recorder's queue, timer, spool and shutdown state.
  fs.writeFileSync(path.join(built, 'research/ModelAProspectiveRecorder.js'),
    "module.exports = require('../../dist/research/ModelAProspectiveRecorder');\n");
  for (const [file, keep] of Object.entries(candidateImports)) {
    const target = path.join(built, file);
    let content = fs.readFileSync(target, 'utf8');
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.ES2020, true, ts.ScriptKind.JS);
    const replacements = [];
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require'
        && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
        const arg = node.arguments[0], specifier = arg.text;
        if (specifier.startsWith('.') && !specifier.split('/').includes('dist') && !keep.has(specifier)) {
          const legacy = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
          const next = path.posix.relative(path.posix.join('dist-model-a', path.posix.dirname(file)), path.posix.join('dist', legacy));
          replacements.push([arg.getStart(source), arg.end, JSON.stringify(next)]);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    for (const [start, end, value] of replacements.reverse()) content = content.slice(0, start) + value + content.slice(end);
    fs.writeFileSync(target, content);
  }
}

// Keep the default runtime physically intact. Its recursive calibration fingerprint includes every emitted JS file.
function buildModelARuntime() {
  const root = path.resolve(__dirname, '..');
  const overlay = path.join(root, 'model-a-runtime');
  const stage = fs.mkdtempSync(path.join(root, '.model-a-build-'));
  const src = path.join(stage, 'src');
  const output = path.join(root, 'dist-model-a');
  const marker = '.generated-model-a';
  try {
    fs.cpSync(path.join(root, 'src'), src, { recursive: true });
    fs.cpSync(path.join(overlay, 'services'), path.join(src, 'services'), { recursive: true });
    fs.copyFileSync(path.join(root, 'tsconfig.json'), path.join(stage, 'tsconfig.json'));
    for (const name of fs.readdirSync(path.join(overlay, 'patches')).filter(name => name.endsWith('.patch')).sort()) {
      for (const patch of parsePatch(fs.readFileSync(path.join(overlay, 'patches', name), 'utf8').replace(/\r\n/g, '\n'))) {
        const relative = patch.oldFileName.replace(/^a\//, '');
        const target = path.resolve(src, relative);
        if (!target.startsWith(src + path.sep) || relative !== patch.newFileName.replace(/^b\//, '')) throw new Error('Invalid overlay path');
        const result = applyPatch(fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n'), patch, { fuzzFactor: 0 });
        if (result === false) throw new Error(`Model A overlay no longer applies: ${name} / ${relative}`);
        fs.writeFileSync(target, result);
      }
    }
    const compilation = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', stage], { stdio: 'inherit' });
    if (compilation.status !== 0) throw new Error('Model A runtime compilation failed');
    const built = path.join(stage, 'dist');
    bindIncumbentModules(built);
    const receipt = { schema: 'model-a-paired-build-v1', incumbent: runtimeManifest(path.join(root, 'dist')).codeRevision,
      candidate: runtimeManifest(built).codeRevision };
    fs.writeFileSync(path.join(built, marker), JSON.stringify(receipt) + '\n');
    if (fs.existsSync(output)) {
      if (fs.lstatSync(output).isSymbolicLink() || !fs.existsSync(path.join(output, marker))) throw new Error('Unexpected candidate output directory');
      fs.rmSync(output, { recursive: true });
    }
    fs.renameSync(built, output);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
if (require.main === module) buildModelARuntime();
module.exports = { buildModelARuntime };
