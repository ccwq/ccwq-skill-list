/**
 * PSM 产品版本（唯一来源：skills/psm/SKILL.md 的 metadata.version）。
 *
 * Skill、npm 包与运行时产物都跟随此值：
 * - 构建运行时产物时内联（见 scripts/build-runtime.mjs）
 * - 打包 npm 包时与 clients/psm/package.json 的 version 核对
 *
 * 升级版本只改 SKILL.md 的 metadata.version 一处；marketplace.json 的 version
 * 由 scripts/bump-version.py 同步并由 validate-skill.mjs 校验一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillMd = path.join(here, '..', 'SKILL.md');

/** 读取 SKILL.md frontmatter 中 metadata.version。 */
function readMetadataVersion(file) {
  const text = fs.readFileSync(file, 'utf8');
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fmMatch) throw new Error(`SKILL.md 缺少 frontmatter：${file}`);
  let inMetadata = false;
  for (const line of fmMatch[1].split(/\r?\n/)) {
    if (/^metadata:\s*$/.test(line)) { inMetadata = true; continue; }
    if (!inMetadata) continue;
    if (/^\S/.test(line)) { inMetadata = false; continue; }
    const m = /^\s+version:\s*"?([^"\s#]+)"?\s*$/.exec(line);
    if (m) return m[1];
  }
  throw new Error(`SKILL.md 缺少 metadata.version：${file}`);
}

export const VERSION = readMetadataVersion(skillMd);
