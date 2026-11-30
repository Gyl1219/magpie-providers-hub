// 打包完整性回归：随包发布的每个 .mjs 若相对导入了仓库里真实存在的模块，
// 该模块必须也在 package.json 的 files 里，否则 npm pack 会漏掉它（0.13.7 的
// src/lobsterai-import.mjs 就是这样漏的：src/lobsterai.mjs:34 静态 import，
// 但 files 只列了 src/lobsterai.mjs）。
// 只检查「随包文件」这一侧：本机按需、不随包的渠道（baizhi/lingxi/doubaowork/dola
// 等，见 README「本机按需、不随包」）本来就不在 files 里，也不会被随包文件导入。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const files = new Set(pkg.files)

// from/import(...) 后面紧跟的相对路径（'./x' 或 '../x'）
const RELATIVE_IMPORT = /(?:from\s*|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g

test('package.json files：随包文件相对导入的模块，本身也在 files 里', () => {
  const missing = []
  for (const f of files) {
    if (!f.endsWith('.mjs')) continue
    const abs = join(root, f)
    if (!existsSync(abs)) continue
    const text = readFileSync(abs, 'utf8')
    for (const m of text.matchAll(RELATIVE_IMPORT)) {
      // files 用正斜杠；Windows 上 join 会产出反斜杠，统一成 posix 再比较
      const target = normalize(join(dirname(f), m[1])).split('\\').join('/')
      if (!files.has(target) && existsSync(join(root, target))) {
        missing.push(`${target}  (imported by ${f})`)
      }
    }
  }
  assert.deepEqual(missing, [], '这些模块被随包文件导入，却没进 package.json files：' + missing.join('; '))
})

test('package.json files：列出的每个路径都真实存在', () => {
  const absent = [...files].filter((f) => !existsSync(join(root, f)))
  assert.deepEqual(absent, [], 'package.json files 里列了不存在的路径：' + absent.join('; '))
})
