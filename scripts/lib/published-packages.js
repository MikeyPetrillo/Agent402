// The npm packages the deploy.yml publish job ships, as the directories its
// "Publish ... to npm" steps `cd` into. Read from the workflow so a package
// added to the publish job is picked up by every check that reads this.
import { load } from "js-yaml";
import { expandedDeployWorkflow } from "./ci-workflow.js";

export function publishedPackageDirs(workflowText = expandedDeployWorkflow()) {
  const steps = load(workflowText).jobs?.publish?.steps || [];
  const dirs = [];
  for (const s of steps) {
    if (!/^Publish .+ to npm$/.test(String(s.name || ""))) continue;
    const m = /^\s*cd\s+(\S+)\s*$/m.exec(String(s.run || ""));
    if (m) dirs.push(m[1]);
  }
  return dirs;
}

// The names a package.json depends on (dependencies, peerDependencies,
// optionalDependencies) that are packages this repo publishes too.
export function siblingDependencyNames(pkg, siblingNames) {
  const names = new Set();
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = pkg && typeof pkg[field] === "object" && pkg[field] ? pkg[field] : {};
    for (const n of Object.keys(deps)) if (siblingNames.has(n)) names.add(n);
  }
  return [...names].sort();
}

// Each publish step that ships a package before a sibling it depends on (or
// a sibling the job never publishes): a buyer who installs it in that window
// cannot resolve the dependency. `readManifest(dir)` answers the package.json.
export function publishOrderProblems(dirs, readManifest) {
  const manifests = dirs.map((d) => readManifest(d));
  const at = new Map(manifests.map((p, i) => [p.name, i]));
  const problems = [];
  manifests.forEach((p, i) => {
    for (const n of siblingDependencyNames(p, new Set(at.keys()))) {
      if (at.get(n) >= i) problems.push(`${p.name} (${dirs[i]}) is published before its dependency ${n} (${dirs[at.get(n)]})`);
    }
  });
  return problems;
}
