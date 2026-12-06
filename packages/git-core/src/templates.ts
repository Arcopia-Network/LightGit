/**
 * Built-in templates for repository initialisation (.gitignore / LICENSE / README).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GITIGNORE_TEMPLATES: Record<string, string> = {
  Node: `# Dependencies
node_modules/
.pnpm-store/

# Build output
dist/
build/
.next/
out/
coverage/

# Logs
*.log
npm-debug.log*
yarn-debug.log*
pnpm-debug.log*

# Environment
.env
.env.*
!.env.example

# Editors / OS
.vscode/
.idea/
.DS_Store
`,
  Python: `__pycache__/
*.py[cod]
*.egg-info/
.eggs/
build/
dist/
.venv/
venv/
env/
.pytest_cache/
.mypy_cache/
.ruff_cache/
.coverage
htmlcov/
.env
.DS_Store
`,
  Go: `# Binaries
*.exe
*.exe~
*.dll
*.so
*.dylib
/bin/

# Test output
*.test
*.out
coverage.txt

# Workspace
go.work
go.work.sum
vendor/
.env
.DS_Store
`,
  Rust: `/target/
**/*.rs.bk
*.pdb
.env
.DS_Store
`,
  Java: `*.class
*.jar
*.war
*.ear
*.log
target/
build/
.gradle/
out/
.idea/
*.iml
.DS_Store
`,
  'C++': `*.o
*.obj
*.a
*.lib
*.so
*.dylib
*.dll
*.exe
build/
cmake-build-*/
CMakeCache.txt
CMakeFiles/
compile_commands.json
.DS_Store
`,
  Ruby: `*.gem
.bundle/
vendor/bundle/
log/
tmp/
coverage/
.env
.DS_Store
`,
  Dotnet: `bin/
obj/
*.user
*.suo
.vs/
TestResults/
*.nupkg
.DS_Store
`,
};

/**
 * License texts are the canonical SPDX texts shipped in ../licenses/<id>.txt
 * (https://github.com/spdx/license-list-data). Placeholders for year and
 * copyright holder are filled in when rendering.
 */
export const LICENSE_TEMPLATES: Record<string, { name: string; file: string }> = {
  MIT: { name: 'MIT License', file: 'MIT.txt' },
  'Apache-2.0': { name: 'Apache License 2.0', file: 'Apache-2.0.txt' },
  'GPL-3.0': { name: 'GNU General Public License v3.0', file: 'GPL-3.0-only.txt' },
  'AGPL-3.0': { name: 'GNU Affero General Public License v3.0', file: 'AGPL-3.0-only.txt' },
  'LGPL-3.0': { name: 'GNU Lesser General Public License v3.0', file: 'LGPL-3.0-only.txt' },
  'MPL-2.0': { name: 'Mozilla Public License 2.0', file: 'MPL-2.0.txt' },
  'BSD-2-Clause': { name: 'BSD 2-Clause "Simplified" License', file: 'BSD-2-Clause.txt' },
  'BSD-3-Clause': { name: 'BSD 3-Clause "New" or "Revised" License', file: 'BSD-3-Clause.txt' },
  ISC: { name: 'ISC License', file: 'ISC.txt' },
  Unlicense: { name: 'The Unlicense', file: 'Unlicense.txt' },
};

const licenseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../licenses');
const licenseCache = new Map<string, string>();

export function renderLicense(id: string, owner: string, year = new Date().getUTCFullYear()): string | null {
  const t = LICENSE_TEMPLATES[id];
  if (!t) return null;
  let text = licenseCache.get(id);
  if (text === undefined) {
    text = readFileSync(path.join(licenseDir, t.file), 'utf8');
    licenseCache.set(id, text);
  }
  const y = String(year);
  return text
    .replace(/<year>/g, y)
    .replace(/\[yyyy\]/g, y)
    .replace(/<copyright holders>/g, owner)
    .replace(/<owner>/g, owner)
    .replace(/\[name of copyright owner\]/g, owner)
    .replace(/[ \t]+$/gm, '');
}

export function renderReadme(name: string, description: string): string {
  return `# ${name}\n\n${description ? `${description}\n` : ''}`;
}
