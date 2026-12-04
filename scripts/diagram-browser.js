// Loaded by assets/app.js when the reader's values change a diagram's layout
// or heading (Ubuntu VM left out or renamed, named workloads, an identity
// provider, system name and summary).
import { render } from "./diagram-kit.js";
import { buildDiagrams } from "./diagrams.js";
import { icons } from "./diagram-icons.js";
import { logos } from "./diagram-logos.js";

// target: "aws/architecture", "gcp/public-edge"...; theme: "light" or "dark".
export function renderDiagram(target, theme, options) {
  const found = buildDiagrams(options).find(([, name]) => name === target);
  if (!found) throw new Error(`Unknown diagram: ${target}`);
  return render(found[2], theme, icons, logos);
}
